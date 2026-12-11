import { generateCode, isValidAlias } from './code.js';
import { SnaplinkError } from './errors.js';
import { normalizeTarget } from './url.js';
import { MemoryStore } from './store.js';

/**
 * The core: create, look up and count short links. No HTTP in here (see server.js), so it can sit behind
 * your own routes.
 *
 *   const s = createShortener({ store, baseUrl: 'https://example.com/i', allowedHosts: ['example.com'] });
 *   await s.open();
 *   const { shortUrl } = await s.create({ url: 'https://example.com/a/very/long/path' });
 */
export function createShortener({
  store = new MemoryStore(),
  baseUrl,
  codeLength = 7,
  allowedHosts = [],
  allowPrivateTargets = false,
  maxUrlLength = 4096,
  now = () => Date.now(),
} = {}) {
  if (!baseUrl) throw new Error('createShortener needs a baseUrl, the public address short links are served from');
  const base = baseUrl.replace(/\/+$/, '');
  const targetOpts = { allowedHosts, maxLength: maxUrlLength, allowPrivate: allowPrivateTargets };

  const isExpired = (rec) => Boolean(rec.expiresAt && rec.expiresAt <= now());
  const view = (rec, extra = {}) => ({
    code: rec.code,
    shortUrl: `${base}/${rec.code}`,
    url: rec.url,
    createdAt: new Date(rec.createdAt).toISOString(),
    expiresAt: rec.expiresAt ? new Date(rec.expiresAt).toISOString() : null,
    hits: rec.hits,
    lastHitAt: rec.lastHitAt ? new Date(rec.lastHitAt).toISOString() : null,
    alias: Boolean(rec.alias),
    ...extra,
  });

  function resolveExpiry({ expiresAt, ttlSeconds }) {
    if (expiresAt != null) {
      const t = new Date(expiresAt).getTime();
      if (!Number.isFinite(t) || t <= now()) throw new SnaplinkError(400, 'invalid_expiry', 'expiresAt must be a date in the future');
      return t;
    }
    if (ttlSeconds != null) {
      const n = Number(ttlSeconds);
      if (!Number.isFinite(n) || n <= 0) throw new SnaplinkError(400, 'invalid_expiry', 'ttlSeconds must be a positive number');
      return now() + n * 1000;
    }
    return null;
  }

  return {
    store,
    baseUrl: base,

    open: () => store.open(),
    close: () => store.close(),

    /**
     * Makes a short link. Asking again for the same url returns the same link (so re-sharing never spawns
     * duplicates); pass `unique: true` for a fresh one. An `alias` (for example "summer-sale") is always its own link.
     */
    async create({ url, alias, expiresAt, ttlSeconds, unique = false, meta } = {}) {
      const target = normalizeTarget(url, targetOpts);
      const expires = resolveExpiry({ expiresAt, ttlSeconds });

      if (alias != null && alias !== '') {
        if (!isValidAlias(alias)) throw new SnaplinkError(400, 'invalid_alias', 'An alias is 3 to 40 letters, digits, "-" or "_"');
        const taken = await store.get(alias);
        if (taken && !isExpired(taken)) throw new SnaplinkError(409, 'alias_taken', 'That alias is already used');
        if (taken) await store.delete(alias);
        const rec = { code: alias, url: target, createdAt: now(), expiresAt: expires, hits: 0, lastHitAt: null, alias: true, meta: meta ?? null };
        await store.put(rec);
        return view(rec, { created: true });
      }

      if (!unique) {
        const existing = await store.findByUrl(target);
        if (existing && !isExpired(existing)) return view(existing, { created: false });
      }

      for (let attempt = 0; attempt < 12; attempt += 1) {
        const code = generateCode(codeLength + (attempt >= 6 ? 1 : 0));
        if (await store.get(code)) continue;
        const rec = { code, url: target, createdAt: now(), expiresAt: expires, hits: 0, lastHitAt: null, alias: false, meta: meta ?? null };
        await store.put(rec);
        return view(rec, { created: true });
      }
      throw new SnaplinkError(500, 'code_space_exhausted', 'Could not find a free code, try a longer codeLength');
    },

    /** The live record for a code, or null when it does not exist. `expired` is true for links past their date. */
    async lookup(code) {
      if (typeof code !== 'string' || code.length === 0 || code.length > 64) return { record: null, expired: false };
      const rec = await store.get(code);
      if (!rec) return { record: null, expired: false };
      return isExpired(rec) ? { record: null, expired: true } : { record: rec, expired: false };
    },

    hit: (code) => store.hit(code, now()),

    async get(code) {
      const rec = await store.get(code);
      return rec ? view(rec, { expired: isExpired(rec) }) : null;
    },

    async remove(code) { return store.delete(code); },

    async list(opts) {
      const { items, total } = await store.list(opts);
      return { total, items: items.map((r) => view(r, { expired: isExpired(r) })) };
    },
  };
}
