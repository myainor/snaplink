import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createShortener, MemoryStore, FileStore, generateCode, isValidAlias, ALPHABET, normalizeTarget, hostAllowed, SnaplinkError } from '../src/index.js';

const BASE = 'https://go.example.com';
const mk = (opts = {}) => createShortener({ baseUrl: BASE, ...opts });

test('codes use the safe alphabet and the requested length', () => {
  for (let i = 0; i < 200; i += 1) {
    const c = generateCode(7);
    assert.equal(c.length, 7);
    for (const ch of c) assert.ok(ALPHABET.includes(ch), `unexpected ${ch}`);
  }
  assert.ok(!/[0O1lI]/.test(ALPHABET));
});

test('aliases are checked', () => {
  assert.ok(isValidAlias('summer-sale'));
  assert.ok(!isValidAlias('ab'));
  assert.ok(!isValidAlias('has space'));
  assert.ok(!isValidAlias('api'));
  assert.ok(!isValidAlias('healthz'));
});

test('hostAllowed: exact and wildcard', () => {
  assert.ok(hostAllowed('freelysta.com', ['freelysta.com']));
  assert.ok(!hostAllowed('evil.com', ['freelysta.com']));
  assert.ok(!hostAllowed('freelysta.com.evil.com', ['freelysta.com']));
  assert.ok(hostAllowed('a.freelysta.com', ['*.freelysta.com']));
  assert.ok(!hostAllowed('freelysta.com', ['*.freelysta.com']));
  assert.ok(!hostAllowed('xfreelysta.com', ['*.freelysta.com']));
  assert.ok(hostAllowed('anything.dev', []));
});

test('normalizeTarget rejects what it should', () => {
  const bad = (u, opts) => assert.throws(() => normalizeTarget(u, opts), SnaplinkError);
  bad('');
  bad('not a url');
  bad('javascript:alert(1)');
  bad('ftp://example.com/x');
  bad('https://user:pass@example.com/');
  bad('http://localhost:3000/');
  bad('http://127.0.0.1/');
  bad('http://10.1.2.3/');
  bad('http://192.168.1.5/');
  bad('http://[::1]/');
  bad('http://169.254.169.254/latest/meta-data');
  bad('https://evil.com/', { allowedHosts: ['example.com'] });
  bad(`https://example.com/${'a'.repeat(5000)}`);
  assert.equal(normalizeTarget('https://example.com'), 'https://example.com/');
  assert.equal(normalizeTarget('  https://example.com/a?b=1#c  '), 'https://example.com/a?b=1#c');
  assert.equal(normalizeTarget('http://localhost:3000/', { allowPrivate: true }), 'http://localhost:3000/');
});

test('create returns a short url and the same link for the same url', async () => {
  const s = mk();
  await s.open();
  const a = await s.create({ url: 'https://example.com/a/long/path' });
  assert.equal(a.created, true);
  assert.match(a.shortUrl, /^https:\/\/go\.example\.com\/[A-Za-z0-9]{7}$/);
  const b = await s.create({ url: 'https://example.com/a/long/path' });
  assert.equal(b.created, false);
  assert.equal(b.code, a.code);
  const c = await s.create({ url: 'https://example.com/a/long/path', unique: true });
  assert.notEqual(c.code, a.code);
});

test('a trailing slash on baseUrl is harmless', async () => {
  const s = createShortener({ baseUrl: `${BASE}/s/` });
  const a = await s.create({ url: 'https://example.com/x' });
  assert.ok(a.shortUrl.startsWith(`${BASE}/s/`));
  assert.ok(!a.shortUrl.includes('//s'));
});

test('aliases: created once, conflict afterwards, never deduplicated', async () => {
  const s = mk();
  const a = await s.create({ url: 'https://example.com/sale', alias: 'summer-sale' });
  assert.equal(a.code, 'summer-sale');
  await assert.rejects(() => s.create({ url: 'https://example.com/other', alias: 'summer-sale' }), (e) => e.status === 409 && e.code === 'alias_taken');
  await assert.rejects(() => s.create({ url: 'https://example.com/other', alias: 'no way' }), (e) => e.code === 'invalid_alias');
  // An alias does not take over the plain link for the same url.
  const plain = await s.create({ url: 'https://example.com/sale' });
  assert.notEqual(plain.code, 'summer-sale');
});

test('expiry: lookup reports expired links and an expired alias can be reused', async () => {
  let t = 1_000_000;
  const s = mk({ now: () => t });
  const a = await s.create({ url: 'https://example.com/promo', alias: 'promo', ttlSeconds: 60 });
  assert.ok(a.expiresAt);
  assert.ok((await s.lookup('promo')).record);
  t += 61_000;
  const gone = await s.lookup('promo');
  assert.equal(gone.record, null);
  assert.equal(gone.expired, true);
  const again = await s.create({ url: 'https://example.com/promo-2', alias: 'promo' });
  assert.equal(again.code, 'promo');
  assert.ok((await s.lookup('promo')).record);
  await assert.rejects(() => s.create({ url: 'https://example.com/x', expiresAt: new Date(t - 1000).toISOString() }), (e) => e.code === 'invalid_expiry');
  await assert.rejects(() => s.create({ url: 'https://example.com/x', ttlSeconds: -5 }), (e) => e.code === 'invalid_expiry');
});

test('an expired automatic link is replaced by a new one for the same url', async () => {
  let t = 5_000;
  const s = mk({ now: () => t });
  const a = await s.create({ url: 'https://example.com/z', ttlSeconds: 10 });
  t += 11_000;
  const b = await s.create({ url: 'https://example.com/z' });
  assert.equal(b.created, true);
  assert.notEqual(b.code, a.code);
});

test('hits are counted', async () => {
  const s = mk();
  const a = await s.create({ url: 'https://example.com/h' });
  await s.hit(a.code);
  await s.hit(a.code);
  const got = await s.get(a.code);
  assert.equal(got.hits, 2);
  assert.ok(got.lastHitAt);
});

test('list: newest first, searchable, paged', async () => {
  let t = 1;
  const s = mk({ now: () => (t += 1000) });
  await s.create({ url: 'https://example.com/one' });
  await s.create({ url: 'https://example.com/two' });
  await s.create({ url: 'https://example.com/three' });
  const all = await s.list({ limit: 2, offset: 0 });
  assert.equal(all.total, 3);
  assert.equal(all.items.length, 2);
  assert.ok(all.items[0].url.endsWith('/three'));
  const q = await s.list({ q: 'two' });
  assert.equal(q.total, 1);
});

test('FileStore keeps links, aliases, deletions and visit counts across restarts', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'snaplink-'));
  const open = async () => { const s = createShortener({ baseUrl: BASE, store: new FileStore({ dir, flushMs: 20 }) }); await s.open(); return s; };

  let s = await open();
  const a = await s.create({ url: 'https://example.com/a' });
  const b = await s.create({ url: 'https://example.com/b', alias: 'bee' });
  const c = await s.create({ url: 'https://example.com/c' });
  await s.remove(c.code);
  await s.hit(a.code);
  await s.hit(a.code);
  await s.hit('bee');
  await s.close();

  s = await open();
  assert.equal((await s.get(a.code)).hits, 2);
  assert.equal((await s.get('bee')).hits, 1);
  assert.equal(await s.get(c.code), null);
  assert.equal((await s.create({ url: 'https://example.com/a' })).code, a.code, 'dedup index survives a restart');
  assert.equal((await s.list()).total, 2);
  await s.close();
  assert.ok(b);
});

test('FileStore ignores a line cut short by a crash and keeps appending cleanly', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'snaplink-'));
  const file = path.join(dir, 'links.jsonl');
  const good = { t: 'c', code: 'good123', url: 'https://example.com/g', createdAt: 1, expiresAt: null, hits: 0, lastHitAt: null, alias: false, meta: null };
  await writeFile(file, `${JSON.stringify(good)}\n{"t":"c","code":"cut`);
  const s = createShortener({ baseUrl: BASE, store: new FileStore({ dir }) });
  await s.open();
  assert.ok(await s.get('good123'));
  const made = await s.create({ url: 'https://example.com/new' });
  await s.close();
  const s2 = createShortener({ baseUrl: BASE, store: new FileStore({ dir }) });
  await s2.open();
  assert.ok(await s2.get('good123'));
  assert.ok(await s2.get(made.code), 'the link written after the damaged line must load');
  await s2.close();
});

test('FileStore compacts a bloated file on open and drops long-expired links', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'snaplink-'));
  const file = path.join(dir, 'links.jsonl');
  const rec = (code, extra = {}) => ({ t: 'c', code, url: `https://example.com/${code}`, createdAt: 1, expiresAt: null, hits: 0, lastHitAt: null, alias: false, meta: null, ...extra });
  const lines = [JSON.stringify(rec('keepme1')), JSON.stringify(rec('oldgone', { expiresAt: 1000 }))];
  for (let i = 0; i < 900; i += 1) lines.push(JSON.stringify({ t: 'h', code: 'keepme1', hits: i, lastHitAt: i }));
  await writeFile(file, `${lines.join('\n')}\n`);
  const store = new FileStore({ dir });
  await store.open();
  assert.equal(await store.get('oldgone'), null);
  assert.equal((await store.get('keepme1')).hits, 899);
  await store.close();
  const after = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(after.length, 1, 'rewritten to one line per live link');
});

test('deleting a url\'s newest link falls back to the older one instead of minting another', async () => {
  const s = createShortener({ store: new MemoryStore(), baseUrl: 'https://s.test' });
  const a = await s.create({ url: 'https://example.com/page' });
  const b = await s.create({ url: 'https://example.com/page', unique: true });
  assert.notEqual(a.code, b.code);
  assert.equal((await s.create({ url: 'https://example.com/page' })).code, b.code);
  await s.remove(b.code);
  const again = await s.create({ url: 'https://example.com/page' });
  assert.equal(again.code, a.code);
  assert.equal(again.created, false);
});

test('MemoryStore and FileStore agree on the contract', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'snaplink-'));
  for (const store of [new MemoryStore(), new FileStore({ dir, flushMs: 10 })]) {
    await store.open();
    await store.put({ code: 'abc2345', url: 'https://example.com/x', createdAt: 1, expiresAt: null, hits: 0, lastHitAt: null, alias: false, meta: null });
    assert.equal((await store.findByUrl('https://example.com/x')).code, 'abc2345');
    assert.equal(await store.count(), 1);
    assert.equal(await store.delete('abc2345'), true);
    assert.equal(await store.delete('abc2345'), false);
    assert.equal(await store.findByUrl('https://example.com/x'), null);
    await store.close();
  }
  await appendFile(path.join(dir, 'links.jsonl'), '');
});
