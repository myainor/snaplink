#!/usr/bin/env node
import { createShortener, createHandler, startServer, FileStore, configFromEnv, validateConfig } from '../src/index.js';

const HELP = `snaplink: your own link shortener

  snaplink serve                          run the server (settings come from SNAPLINK_* environment variables)
  snaplink add <url> [--alias name] [--ttl 30d] [--unique]
  snaplink list [--q text] [--limit 50]
  snaplink stats <code>
  snaplink rm <code>

The last four talk to a running server. Point them at it with SNAPLINK_URL (default http://127.0.0.1:8787;
include the path if the server uses one, e.g. http://127.0.0.1:8787/s) and SNAPLINK_API_KEY.

Server settings:
  SNAPLINK_BASE_URL        public address of short links, e.g. https://go.example.com or https://example.com/s (required)
  SNAPLINK_API_KEY         secret for the create/list/delete API, 16+ characters (without it the API is off)
  SNAPLINK_ALLOWED_HOSTS   comma list of hosts links may point to, e.g. example.com,*.example.com (recommended)
  SNAPLINK_DATA_DIR        where links are stored (default ./data)
  SNAPLINK_PORT / SNAPLINK_HOST   default 8787 / 127.0.0.1
  SNAPLINK_CODE_LENGTH     default 7
  SNAPLINK_REDIRECT_STATUS 301, 302 (default), 307 or 308
`;

const UNITS = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 };
function parseTtl(v) {
  const m = /^(\d+)\s*([smhdw])$/.exec(String(v).trim());
  if (!m) throw new Error('--ttl looks like 90s, 15m, 12h, 30d or 2w');
  return Number(m[1]) * UNITS[m[2]];
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i += 1; }
    } else pos.push(a);
  }
  return { pos, flags };
}

async function serve() {
  const cfg = configFromEnv();
  try { validateConfig(cfg); } catch (e) { console.error(`snaplink: fix these settings first:\n${e.message}`); process.exit(2); }
  const store = new FileStore({ dir: cfg.dataDir });
  const shortener = createShortener({ store, baseUrl: cfg.baseUrl, codeLength: cfg.codeLength, allowedHosts: cfg.allowedHosts });
  await shortener.open();
  const handler = createHandler({
    shortener, apiKey: cfg.apiKey, basePath: cfg.basePath, redirectStatus: cfg.redirectStatus,
    onError: (err) => console.error('snaplink: unexpected error:', err),
  });
  const server = await startServer({ handler, port: cfg.port, host: cfg.host });
  console.log(`snaplink: serving ${cfg.baseUrl}/<code> on http://${cfg.host}:${cfg.port} (${await store.count()} links, data in ${cfg.dataDir})`);
  if (!cfg.apiKey) console.warn('snaplink: SNAPLINK_API_KEY is not set, so links cannot be created through the API.');
  if (cfg.allowedHosts.length === 0) console.warn('snaplink: SNAPLINK_ALLOWED_HOSTS is empty, so links may point to any public site. Set it to stop misuse.');

  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    server.close();
    await shortener.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function api(method, path, body) {
  const base = (process.env.SNAPLINK_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const key = process.env.SNAPLINK_API_KEY;
  if (!key) throw new Error('Set SNAPLINK_API_KEY to the same key the server uses');
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${json.error || res.status}: ${json.message || res.statusText}`);
  return json;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return console.log(HELP);
  if (cmd === 'serve') return serve();
  if (cmd === 'add') {
    if (!pos[0]) throw new Error('Usage: snaplink add <url> [--alias name] [--ttl 30d] [--unique]');
    const out = await api('POST', '/api/links', {
      url: pos[0], alias: typeof flags.alias === 'string' ? flags.alias : undefined,
      ttlSeconds: flags.ttl ? parseTtl(flags.ttl) : undefined, unique: flags.unique === true,
    });
    return console.log(out.shortUrl);
  }
  if (cmd === 'list') {
    const q = new URLSearchParams({ limit: String(flags.limit || 50), q: typeof flags.q === 'string' ? flags.q : '' });
    const out = await api('GET', `/api/links?${q}`);
    for (const l of out.items) console.log(`${l.shortUrl}\t${l.hits} visits\t${l.url}`);
    return console.log(`${out.items.length} of ${out.total}`);
  }
  if (cmd === 'stats') {
    if (!pos[0]) throw new Error('Usage: snaplink stats <code>');
    return console.log(JSON.stringify(await api('GET', `/api/links/${encodeURIComponent(pos[0])}`), null, 2));
  }
  if (cmd === 'rm') {
    if (!pos[0]) throw new Error('Usage: snaplink rm <code>');
    await api('DELETE', `/api/links/${encodeURIComponent(pos[0])}`);
    return console.log('deleted');
  }
  throw new Error(`Unknown command "${cmd}". Try: snaplink help`);
}

main().catch((e) => { console.error(`snaplink: ${e.message}`); process.exit(1); });
