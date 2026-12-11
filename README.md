# snaplink

A tiny, self-hosted link shortener. Turn

```
https://freelysta.com/invite/h1EuEhA6e1cZvCGw7MSqiCAGgqA2/WLyv8a97GqTDGjZmKVOz
```

into

```
https://freelysta.com/i/Frfd6Rj
```

and keep it on your own server, on your own domain, with no third party in the middle.

- **Zero dependencies.** Node 20 or newer, nothing to install but the package.
- **One file of data.** Links are stored in a single append-only file you can read, back up with `cp` and `grep`.
- **Redirects never wait for the disk.** Everything is served from memory; visit counts are written in batches.
- **Same link for the same URL.** Re-sharing never creates duplicates. Custom aliases (`/summer-sale`) and expiry dates are supported.
- **Hard to misuse.** Only `http(s)` destinations, no `user:pass@`, no private addresses, and an allow-list of hosts so nobody can use your domain to disguise a phishing link.
- **Server, CLI or library.** Run it as its own process, call it from scripts, or mount it inside an Express app.
- **Private by design.** It counts visits and remembers when the last one was. It stores no IP addresses, no user agents, no cookies.

It was written for [Freelysta](https://freelysta.com), where every client invite link carried two long database IDs and was awkward to paste into WhatsApp and SMS.

## Quick start

```bash
git clone https://github.com/myainor/snaplink.git && cd snaplink

export SNAPLINK_BASE_URL=http://localhost:8787
export SNAPLINK_API_KEY=$(openssl rand -hex 24)
export SNAPLINK_ALLOWED_HOSTS=example.com,*.example.com
npm start                          # in this terminal

# in another terminal (same SNAPLINK_API_KEY exported)
export SNAPLINK_URL=http://localhost:8787
node bin/snaplink.js add https://example.com/a/very/long/path?with=params
# -> http://localhost:8787/Frfd6Rj
```

Open that address and you are redirected. Or install it as a command: `npm install -g snaplink`, then use `snaplink serve`, `snaplink add <url>`, `snaplink list`, `snaplink stats <code>`, `snaplink rm <code>`.

## Settings

All settings are environment variables.

| Variable | Default | What it does |
| --- | --- | --- |
| `SNAPLINK_BASE_URL` | (required) | The public address short links are served from: `https://go.example.com`, or with a path, `https://example.com/s`. |
| `SNAPLINK_API_KEY` | (none) | Secret for creating, listing and deleting links. 16 characters or more. Without it the API is off and only redirects work. |
| `SNAPLINK_ALLOWED_HOSTS` | (any public host) | Comma list of hosts a link may point to: `example.com,*.example.com`. **Set this.** `*.example.com` matches subdomains, not `example.com` itself. |
| `SNAPLINK_DATA_DIR` | `./data` | Where `links.jsonl` lives. |
| `SNAPLINK_PORT` / `SNAPLINK_HOST` | `8787` / `127.0.0.1` | Where it listens. Put nginx (or any proxy) in front for HTTPS. |
| `SNAPLINK_CODE_LENGTH` | `7` | Length of generated codes. 7 characters from a 56-letter alphabet is about 1.7 trillion combinations. |
| `SNAPLINK_REDIRECT_STATUS` | `302` | `302` (default, every visit reaches the server and is counted), `301` (browsers cache it), `307` or `308`. |

Codes avoid look-alike characters (`0 O o 1 l I`) so they survive being read out loud or typed from a screenshot.

## HTTP API

Send `Authorization: Bearer <SNAPLINK_API_KEY>` on every `/api` call.

```bash
# Create (201 for a new link, 200 if that URL already had one)
curl -X POST https://go.example.com/api/links \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/offer?utm_source=mail"}'
# {"code":"Frfd6Rj","shortUrl":"https://go.example.com/Frfd6Rj","url":"https://example.com/offer?utm_source=mail",
#  "createdAt":"...","expiresAt":null,"hits":0,"lastHitAt":null,"alias":false,"created":true}

# Options: "alias": "summer-sale", "ttlSeconds": 86400, "expiresAt": "2027-01-01T00:00:00Z", "unique": true
curl ... -d '{"url":"https://example.com/sale","alias":"summer-sale","ttlSeconds":604800}'

curl -H "Authorization: Bearer $KEY" "https://go.example.com/api/links?limit=20&q=offer"   # list, newest first
curl -H "Authorization: Bearer $KEY" https://go.example.com/api/links/Frfd6Rj              # one link, with visit count
curl -X DELETE -H "Authorization: Bearer $KEY" https://go.example.com/api/links/Frfd6Rj
```

Errors are JSON: `{"error":"host_not_allowed","message":"..."}`. Status codes: `400` bad input (`invalid_url`, `host_not_allowed`, `invalid_alias`, `invalid_expiry`), `401` wrong or missing key, `403` API disabled, `409` alias taken, `413` body too large.

Visiting `/{code}`: `302` to the destination; `404` unknown; `410` expired. `HEAD` requests and browser prefetches are not counted.

## Use it as a library

```js
import { createShortener, FileStore } from 'snaplink';

const links = createShortener({
  baseUrl: 'https://go.example.com',
  store: new FileStore({ dir: './data' }),
  allowedHosts: ['example.com', '*.example.com'],
});
await links.open();

const { shortUrl } = await links.create({ url: 'https://example.com/a/very/long/path' });
await links.close();   // flushes visit counts; call it on shutdown
```

To serve redirects from your own Express app, see [`examples/express.js`](examples/express.js): `app.use('/s', createHandler({ shortener, apiKey, basePath: '/s' }))`.

### Bring your own database

`FileStore` is comfortable up to a few hundred thousand links. Beyond that, or if you already run Postgres, Redis or Mongo, pass your own store: an object with `open, get, findByUrl, put, delete, hit, list, count, close`. The contract is documented at the top of [`src/store.js`](src/store.js), and [`examples/custom-store.js`](examples/custom-store.js) is a complete skeleton.

## Deploying

You need a process manager and a reverse proxy for HTTPS. Ready-to-copy files are in [`examples/`](examples):

- [`snaplink.service`](examples/snaplink.service) + [`snaplink.env`](examples/snaplink.env): systemd.
- [`docker-compose.yml`](examples/docker-compose.yml) and the [`Dockerfile`](Dockerfile).
- [`nginx-own-domain.conf`](examples/nginx-own-domain.conf): `https://go.example.com/Ab3xK9q`.
- [`nginx-path-prefix.conf`](examples/nginx-path-prefix.conf): `https://example.com/s/Ab3xK9q`, on the domain you already have. This is what Freelysta uses.

With pm2: `SNAPLINK_BASE_URL=... SNAPLINK_API_KEY=... pm2 start bin/snaplink.js --name snaplink -- serve`.

Back up `links.jsonl` with a plain `cp`; it is safe to copy while the server runs, because every change is a single appended line. Restore by putting the file back and restarting.

## Safe to expose?

What it does for you:

- The destination must be `http` or `https`. `javascript:`, `data:`, `file:` and friends are refused.
- With `SNAPLINK_ALLOWED_HOSTS` set, anything else is refused, so your domain cannot be used to launder links to other sites. Without it, private and local addresses (`localhost`, `10.x`, `169.254.x`, ...) are still refused.
- The API key is compared in constant time. Request bodies are capped at 8 KB.
- Redirect responses are `no-store` and `noindex`.

What it leaves to you: HTTPS (use nginx or Caddy), rate limiting of the public redirect route if you expect abuse (`limit_req` in nginx), and keeping the API key secret. The API key belongs on your server, never in browser code: create links from your backend.

## Honest limits

- One process, one data file. No clustering and no multi-writer.
- No web dashboard, no user accounts, no per-visit analytics (by choice). There is a visit count and a last-visit time per link.
- Only one process may write to a `FileStore` directory. To run several servers behind a load balancer, give them a shared database store.

## Development

```bash
npm test      # Node's built-in test runner, no dependencies
```

Issues and pull requests are welcome. Please add a test with a fix.

## License

Apache-2.0. See [LICENSE](LICENSE).
