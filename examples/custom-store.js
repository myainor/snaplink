// A store is any object with these methods (sync or async). This one keeps links in a plain Map; swap the
// bodies for SQL, Redis or Mongo calls. The contract is documented at the top of src/store.js.
import { createShortener } from 'snaplink';

class MyStore {
  constructor() { this.byCode = new Map(); }
  async open() {}
  async get(code) { return this.byCode.get(code) ?? null; }
  async findByUrl(url) { return [...this.byCode.values()].find((r) => r.url === url && !r.alias) ?? null; }
  async put(record) { this.byCode.set(record.code, record); }
  async delete(code) { return this.byCode.delete(code); }
  async hit(code, at) { const r = this.byCode.get(code); if (r) { r.hits += 1; r.lastHitAt = at; } }
  async list({ limit = 50, offset = 0, q = '' } = {}) {
    const all = [...this.byCode.values()].filter((r) => !q || r.code.includes(q) || r.url.includes(q)).sort((a, b) => b.createdAt - a.createdAt);
    return { items: all.slice(offset, offset + limit), total: all.length };
  }
  async count() { return this.byCode.size; }
  async close() {}
}

const s = createShortener({ store: new MyStore(), baseUrl: 'https://go.example.com' });
console.log((await s.create({ url: 'https://example.com/a/long/path' })).shortUrl);
