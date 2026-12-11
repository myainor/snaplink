import net from 'node:net';
import { SnaplinkError } from './errors.js';

/** `*.example.com` matches any subdomain (not example.com itself); `example.com` matches only itself. */
export function hostAllowed(hostname, patterns) {
  if (!patterns || patterns.length === 0) return true;
  const h = hostname.toLowerCase();
  return patterns.some((raw) => {
    const p = raw.toLowerCase();
    if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
    return h === p;
  });
}

function isPrivateIPv4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function isPrivateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const kind = net.isIP(h);
  if (kind === 4) return isPrivateIPv4(h);
  if (kind === 6) {
    if (h === '::1' || h === '::') return true;
    if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateIPv4(mapped[1]) : false;
  }
  return false;
}

/**
 * Parses and checks a destination. Returns the normalised absolute URL.
 * Only http(s); no user:password@; optionally only hosts you list; no private addresses unless allowed.
 */
export function normalizeTarget(input, { allowedHosts = [], maxLength = 4096, allowPrivate = false } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new SnaplinkError(400, 'invalid_url', 'A url is required');
  const raw = input.trim();
  if (raw.length > maxLength) throw new SnaplinkError(400, 'url_too_long', `The url is longer than ${maxLength} characters`);
  let u;
  try { u = new URL(raw); } catch { throw new SnaplinkError(400, 'invalid_url', 'That is not a valid absolute url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new SnaplinkError(400, 'invalid_url', 'Only http and https urls can be shortened');
  if (u.username || u.password) throw new SnaplinkError(400, 'invalid_url', 'Urls with a username or password are not allowed');
  if (!hostAllowed(u.hostname, allowedHosts)) throw new SnaplinkError(400, 'host_not_allowed', `The host ${u.hostname} is not on the allowed list`);
  if (!allowPrivate && allowedHosts.length === 0 && isPrivateHost(u.hostname)) throw new SnaplinkError(400, 'host_not_allowed', 'Private and local addresses are not allowed');
  return u.href;
}
