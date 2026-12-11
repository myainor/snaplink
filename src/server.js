import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { SnaplinkError } from './errors.js';

const sha = (s) => createHash('sha256').update(String(s)).digest();
const decode = (s) => { try { return decodeURIComponent(s); } catch { return ''; } };
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};

function page(title, message) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e8eaf0;font:16px/1.5 system-ui,sans-serif}main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.4rem;margin:0 0 .5rem}p{margin:0;color:#9aa3b2}</style>
<main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></html>`;
}

async function readJson(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new SnaplinkError(413, 'body_too_large', 'The request body is too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new SnaplinkError(400, 'invalid_json', 'The body must be valid JSON'); }
}

/**
 * A (req, res) handler for node:http, or for Express as `app.use(handler)`.
 *
 *   GET  {basePath}/{code}              redirect (HEAD does not count a visit)
 *   GET  /healthz (also {basePath}/healthz)   { ok: true }
 *   POST {basePath}/api/links           create          { url, alias?, expiresAt?, ttlSeconds?, unique? }
 *   GET  {basePath}/api/links           list            ?limit=&offset=&q=
 *   GET  {basePath}/api/links/{code}    one link with its visit count
 *   DELETE {basePath}/api/links/{code}  remove
 *
 * The /api routes need `Authorization: Bearer <apiKey>`. With no apiKey they answer 403: redirects still work.
 */
export function createHandler({ shortener, apiKey = '', basePath = '', redirectStatus = 302, onError, maxBodyBytes = 8 * 1024 } = {}) {
  if (!shortener) throw new Error('createHandler needs a shortener');
  const prefix = basePath.replace(/\/+$/, '');
  const keyHash = apiKey ? sha(apiKey) : null;

  const send = (res, status, body, headers = {}) => {
    const isJson = typeof body === 'object' && body !== null;
    res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', ...headers });
    res.end(isJson ? JSON.stringify(body) : body);
  };
  const fail = (res, err) => {
    if (err instanceof SnaplinkError) return send(res, err.status, { error: err.code, message: err.message });
    onError?.(err);
    return send(res, 500, { error: 'internal_error', message: 'Something went wrong' });
  };

  function authorised(req) {
    if (!keyHash) return false;
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    return Boolean(m) && timingSafeEqual(sha(m[1].trim()), keyHash);
  }

  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      let pathname = url.pathname;
      if (prefix && pathname === '/healthz') return send(res, 200, { ok: true });   // load balancers and Docker ask here
      if (prefix) {
        if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return send(res, 404, page('Not found', 'There is nothing here.'));
        pathname = pathname.slice(prefix.length) || '/';
      }
      const method = req.method;

      if (pathname === '/healthz') return send(res, 200, { ok: true });

      if (pathname === '/api/links' || pathname.startsWith('/api/links/')) {
        if (!keyHash) return send(res, 403, { error: 'api_disabled', message: 'No API key is configured on this server' });
        if (!authorised(req)) return send(res, 401, { error: 'unauthorised', message: 'Send the API key as a Bearer token' }, { 'WWW-Authenticate': 'Bearer' });
        const code = decode(pathname.slice('/api/links/'.length));

        if (pathname === '/api/links' && method === 'POST') {
          const body = await readJson(req, maxBodyBytes);
          const out = await shortener.create(body);
          return send(res, out.created ? 201 : 200, out);
        }
        if (pathname === '/api/links' && method === 'GET') {
          const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 200);
          const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
          return send(res, 200, await shortener.list({ limit, offset, q: url.searchParams.get('q') || '' }));
        }
        if (pathname.startsWith('/api/links/') && method === 'GET') {
          const one = await shortener.get(code);
          return one ? send(res, 200, one) : send(res, 404, { error: 'not_found', message: 'No such link' });
        }
        if (pathname.startsWith('/api/links/') && method === 'DELETE') {
          return (await shortener.remove(code)) ? send(res, 200, { deleted: true }) : send(res, 404, { error: 'not_found', message: 'No such link' });
        }
        return send(res, 405, { error: 'method_not_allowed', message: 'Method not allowed' }, { Allow: 'GET, POST, DELETE' });
      }

      if (method !== 'GET' && method !== 'HEAD') return send(res, 405, page('Not allowed', 'Use GET.'), { Allow: 'GET, HEAD' });

      const code = decode(pathname.slice(1));
      if (!code || code.includes('/')) return send(res, 404, page('Not found', 'This link does not exist.'));
      const { record, expired } = await shortener.lookup(code);
      if (!record) return expired ? send(res, 410, page('Link expired', 'This link is no longer active.')) : send(res, 404, page('Link not found', 'This link does not exist or was removed.'));

      const prefetch = /prefetch|prerender/i.test(`${req.headers.purpose || ''} ${req.headers['sec-purpose'] || ''}`);
      if (method === 'GET' && !prefetch) await shortener.hit(code);
      const target = record.url;
      return send(res, redirectStatus, method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><title>Redirecting</title><a href="${escapeHtml(target)}">Continue</a>`, { Location: target });
    } catch (err) {
      return fail(res, err);
    }
  };
}

/** Starts an http.Server around a handler. Resolves once it is listening. */
export function startServer({ handler, port = 8787, host = '127.0.0.1' }) {
  const server = http.createServer(handler);
  server.headersTimeout = 15_000;
  server.requestTimeout = 15_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
