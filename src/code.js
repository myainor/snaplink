import { randomInt } from 'node:crypto';

// No 0/O, 1/l/I: a code read aloud or typed from a screenshot should not be ambiguous.
export const ALPHABET = '23456789abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';

/** A random code from a cryptographically secure source (not guessable from the previous one). */
export function generateCode(length = 7) {
  let out = '';
  for (let i = 0; i < length; i += 1) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}

const ALIAS = /^[A-Za-z0-9_-]{3,40}$/;

/** Paths the HTTP server uses itself. They can never be a short code. */
export const RESERVED = new Set(['api', 'healthz', 'robots.txt', 'favicon.ico']);

export const isValidAlias = (s) => typeof s === 'string' && ALIAS.test(s) && !RESERVED.has(s.toLowerCase());
