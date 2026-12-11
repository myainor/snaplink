import { mkdir, readFile, appendFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

/**
 * The store contract (write your own for Postgres, Redis, Mongo, ...). Every method may be async.
 *
 *   open()                      prepare the store
 *   get(code)                   -> record | null
 *   findByUrl(url)              -> record | null   (the link made automatically for this url, not an alias)
 *   put(record)                 insert a new record (the shortener has already checked the code is free)
 *   delete(code)                -> boolean
 *   hit(code, at)               count one visit
 *   list({ limit, offset, q })  -> { items, total }, newest first
 *   count()                     -> number
 *   close()                     flush and release
 *
 * A record is { code, url, createdAt, expiresAt, hits, lastHitAt, alias, meta } with times in ms since the epoch.
 */
export class MemoryStore {
  constructor() {
    this.records = new Map();
    this.byUrl = new Map();
  }

  async open() {}

  async get(code) { return this.records.get(code) || null; }

  async findByUrl(url) {
    const code = this.byUrl.get(url);
    return code ? this.records.get(code) || null : null;
  }

  async put(record) {
    this.records.set(record.code, record);
    if (!record.alias) this.byUrl.set(record.url, record.code);
  }

  async delete(code) {
    const rec = this.records.get(code);
    if (!rec) return false;
    this.records.delete(code);
    if (this.byUrl.get(rec.url) === code) {
      this.byUrl.delete(rec.url);
      // The same url can have more than one link (a "unique" one, or one made before this was deleted).
      // Point the index at the newest survivor so asking again reuses it instead of minting another.
      let next = null;
      for (const other of this.records.values()) {
        if (!other.alias && other.url === rec.url && (!next || other.createdAt > next.createdAt)) next = other;
      }
      if (next) this.byUrl.set(next.url, next.code);
    }
    return true;
  }

  async hit(code, at) {
    const rec = this.records.get(code);
    if (!rec) return;
    rec.hits += 1;
    rec.lastHitAt = at;
  }

  async list({ limit = 50, offset = 0, q = '' } = {}) {
    const needle = String(q || '').toLowerCase();
    let all = [...this.records.values()];
    if (needle) all = all.filter((r) => r.code.toLowerCase().includes(needle) || r.url.toLowerCase().includes(needle));
    all.sort((a, b) => b.createdAt - a.createdAt);
    return { items: all.slice(offset, offset + limit), total: all.length };
  }

  async count() { return this.records.size; }

  async close() {}
}

const PURGE_AFTER_MS = 30 * 86_400_000; // expired links are dropped from disk this long after they expire

/**
 * Everything lives in memory; every change is appended to one file (links.jsonl), one JSON object per line:
 *   {"t":"c", ...record}   created        {"t":"d","code":"x"}   deleted        {"t":"h","code":"x","hits":9,"lastHitAt":1}   visits
 * Visits are batched and written once a second, so a redirect never waits for the disk. On start the file is
 * replayed, and rewritten compactly when it has grown to more than twice what it needs. A line cut short by a
 * crash is ignored. Comfortable up to a few hundred thousand links; past that, use a database store.
 */
export class FileStore extends MemoryStore {
  constructor({ dir, flushMs = 1000 } = {}) {
    super();
    if (!dir) throw new Error('FileStore needs a dir');
    this.dir = dir;
    this.file = path.join(dir, 'links.jsonl');
    this.flushMs = flushMs;
    this.dirty = new Set();
    this.timer = null;
    this.chain = Promise.resolve();
    this.lines = 0;
  }

  async open() {
    await mkdir(this.dir, { recursive: true });
    let text = '';
    try { text = await readFile(this.file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      this.lines += 1;
      let op;
      try { op = JSON.parse(line); } catch { continue; }
      if (op.t === 'c') {
        const { t, ...rec } = op;
        this.records.set(rec.code, rec);
        if (!rec.alias) this.byUrl.set(rec.url, rec.code);
      } else if (op.t === 'd') {
        await super.delete(op.code);
      } else if (op.t === 'h') {
        const rec = this.records.get(op.code);
        if (rec) { rec.hits = op.hits; rec.lastHitAt = op.lastHitAt; }
      }
    }
    // Make sure the next append starts on a fresh line even if the last write was cut short.
    if (text && !text.endsWith('\n')) await this.#append('\n');
    if (this.lines > this.records.size * 2 + 500) await this.compact();
  }

  #append(text) {
    const run = () => appendFile(this.file, text);
    const p = this.chain.then(run);
    this.chain = p.catch(() => {});
    return p;
  }

  async put(record) {
    await super.put(record);
    this.lines += 1;
    await this.#append(`${JSON.stringify({ t: 'c', ...record })}\n`);
  }

  async delete(code) {
    const ok = await super.delete(code);
    if (ok) {
      this.lines += 1;
      await this.#append(`${JSON.stringify({ t: 'd', code })}\n`);
    }
    return ok;
  }

  async hit(code, at) {
    await super.hit(code, at);
    this.dirty.add(code);
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = null; this.flush().catch(() => {}); }, this.flushMs);
      this.timer.unref?.();
    }
  }

  /** Writes the pending visit counts. Called by a timer and on close(). */
  async flush() {
    if (this.dirty.size === 0) return;
    const out = [];
    for (const code of this.dirty) {
      const r = this.records.get(code);
      if (r) out.push(JSON.stringify({ t: 'h', code, hits: r.hits, lastHitAt: r.lastHitAt }));
    }
    this.dirty.clear();
    if (out.length) {
      this.lines += out.length;
      await this.#append(`${out.join('\n')}\n`);
    }
  }

  /** Rewrites the file with one line per live link. */
  async compact(now = Date.now()) {
    const keep = [];
    for (const r of [...this.records.values()]) {
      if (r.expiresAt && r.expiresAt + PURGE_AFTER_MS < now) await super.delete(r.code);
      else keep.push(r);
    }
    const body = keep.map((r) => JSON.stringify({ t: 'c', ...r })).join('\n');
    const tmp = `${this.file}.tmp`;
    const run = async () => {
      await writeFile(tmp, body ? `${body}\n` : '');
      await rename(tmp, this.file);
    };
    const p = this.chain.then(run);
    this.chain = p.catch(() => {});
    await p;
    this.lines = keep.length;
  }

  async close() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.flush();
    await this.chain;
  }
}
