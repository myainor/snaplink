import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createShortener, createHandler, startServer, FileStore } from '../src/index.js';

const KEY = 'test-key-0123456789abcdef';

async function boot({ basePath = '', allowedHosts = ['example.com'], apiKey = KEY, redirectStatus = 302 } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'snaplink-srv-'));
  const shortener = createShortener({ baseUrl: `http://short.test${basePath}`, store: new FileStore({ dir, flushMs: 10 }), allowedHosts });
  await shortener.open();
  const handler = createHandler({ shortener, apiKey, basePath, redirectStatus });
  const server = await startServer({ handler, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (method, p, body, headers = {}) => fetch(`${origin}${basePath}${p}`, {
    method, redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const authed = { Authorization: `Bearer ${KEY}` };
  return { shortener, server, call, authed, close: async () => { server.close(); await shortener.close(); } };
}

test('create over the API, redirect, count the visit', async () => {
  const t = await boot();
  try {
    const res = await t.call('POST', '/api/links', { url: 'https://example.com/big/page?x=1' }, t.authed);
    assert.equal(res.status, 201);
    const made = await res.json();
    assert.equal(made.url, 'https://example.com/big/page?x=1');

    const again = await t.call('POST', '/api/links', { url: 'https://example.com/big/page?x=1' }, t.authed);
    assert.equal(again.status, 200, 'the same url answers 200, not 201');
    assert.equal((await again.json()).code, made.code);

    const go = await t.call('GET', `/${made.code}`);
    assert.equal(go.status, 302);
    assert.equal(go.headers.get('location'), 'https://example.com/big/page?x=1');
    assert.equal(go.headers.get('cache-control'), 'no-store');

    const head = await t.call('HEAD', `/${made.code}`);
    assert.equal(head.status, 302);

    const one = await (await t.call('GET', `/api/links/${made.code}`, null, t.authed)).json();
    assert.equal(one.hits, 1, 'GET counts, HEAD does not');
  } finally { await t.close(); }
});

test('the API needs the key; redirects do not', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('POST', '/api/links', { url: 'https://example.com/a' })).status, 401);
    assert.equal((await t.call('POST', '/api/links', { url: 'https://example.com/a' }, { Authorization: 'Bearer wrong-key-wrong-key-1' })).status, 401);
    assert.equal((await t.call('GET', '/api/links')).status, 401);
    assert.equal((await t.call('GET', '/healthz')).status, 200);
  } finally { await t.close(); }
});

test('with no key configured the API is off but redirects still work', async () => {
  const t = await boot({ apiKey: '' });
  try {
    assert.equal((await t.call('POST', '/api/links', { url: 'https://example.com/a' }, t.authed)).status, 403);
    const made = await t.shortener.create({ url: 'https://example.com/a' });
    assert.equal((await t.call('GET', `/${made.code}`)).status, 302);
  } finally { await t.close(); }
});

test('bad input gets a clear 400 or 409', async () => {
  const t = await boot();
  try {
    const bad = async (body) => { const r = await t.call('POST', '/api/links', body, t.authed); return { s: r.status, j: await r.json() }; };
    assert.equal((await bad({ url: 'https://evil.com/x' })).j.error, 'host_not_allowed');
    assert.equal((await bad({ url: 'javascript:alert(1)' })).s, 400);
    assert.equal((await bad({})).s, 400);
    assert.equal((await bad({ url: 'https://example.com/a', alias: 'bad alias' })).j.error, 'invalid_alias');
    assert.equal((await bad({ url: 'https://example.com/a', alias: 'taken-1' })).s, 201);
    assert.equal((await bad({ url: 'https://example.com/b', alias: 'taken-1' })).s, 409);
    const notJson = await fetch(`${t.server.address() && `http://127.0.0.1:${t.server.address().port}`}/api/links`, { method: 'POST', headers: { ...t.authed, 'Content-Type': 'application/json' }, body: '{nope' });
    assert.equal(notJson.status, 400);
    const huge = await t.call('POST', '/api/links', { url: `https://example.com/${'a'.repeat(20000)}` }, t.authed);
    assert.equal(huge.status, 413);
  } finally { await t.close(); }
});

test('unknown, expired and removed links', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('GET', '/nope123')).status, 404);
    assert.equal((await t.call('GET', '/%E0%A4%A')).status, 404, 'malformed escapes do not crash');
    assert.equal((await t.call('GET', '/a/b')).status, 404);
    assert.equal((await t.call('GET', '/')).status, 404);

    const made = await (await t.call('POST', '/api/links', { url: 'https://example.com/r' }, t.authed)).json();
    assert.equal((await t.call('DELETE', `/api/links/${made.code}`, null, t.authed)).status, 200);
    assert.equal((await t.call('GET', `/${made.code}`)).status, 404);
    assert.equal((await t.call('DELETE', `/api/links/${made.code}`, null, t.authed)).status, 404);

    const short = await (await t.call('POST', '/api/links', { url: 'https://example.com/e', ttlSeconds: 1 }, t.authed)).json();
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await t.call('GET', `/${short.code}`)).status, 410);
  } finally { await t.close(); }
});

test('works under a path prefix (for nginx location /s/)', async () => {
  const t = await boot({ basePath: '/s' });
  try {
    const made = await (await t.call('POST', '/api/links', { url: 'https://example.com/p' }, t.authed)).json();
    assert.equal(made.shortUrl, `http://short.test/s/${made.code}`);
    assert.equal((await t.call('GET', `/${made.code}`)).status, 302);
    const outside = await fetch(`http://127.0.0.1:${t.server.address().port}/${made.code}`, { redirect: 'manual' });
    assert.equal(outside.status, 404, 'outside the prefix is not served');
  } finally { await t.close(); }
});

test('list through the API', async () => {
  const t = await boot();
  try {
    for (const n of ['a', 'b', 'c']) await t.call('POST', '/api/links', { url: `https://example.com/${n}` }, t.authed);
    const out = await (await t.call('GET', '/api/links?limit=2', null, t.authed)).json();
    assert.equal(out.total, 3);
    assert.equal(out.items.length, 2);
  } finally { await t.close(); }
});

test('redirect status is configurable', async () => {
  const t = await boot({ redirectStatus: 301 });
  try {
    const made = await t.shortener.create({ url: 'https://example.com/perm' });
    assert.equal((await t.call('GET', `/${made.code}`)).status, 301);
  } finally { await t.close(); }
});

test('healthz answers at the root and under the prefix', async () => {
  const t = await boot({ basePath: '/s' });
  try {
    assert.equal((await t.call('GET', '/healthz')).status, 200);
    const root = await fetch(`http://127.0.0.1:${t.server.address().port}/healthz`);
    assert.equal(root.status, 200);
  } finally { await t.close(); }
});
