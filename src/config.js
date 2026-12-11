/** Reads settings from environment variables (all prefixed SNAPLINK_). */
export function configFromEnv(env = process.env) {
  const baseUrl = env.SNAPLINK_BASE_URL || '';
  const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  let basePath = '';
  if (baseUrl) {
    try { basePath = new URL(baseUrl).pathname.replace(/\/+$/, ''); } catch { /* validated by the caller */ }
  }
  return {
    baseUrl,
    basePath,
    port: Number(env.SNAPLINK_PORT || 8787),
    host: env.SNAPLINK_HOST || '127.0.0.1',
    dataDir: env.SNAPLINK_DATA_DIR || './data',
    apiKey: env.SNAPLINK_API_KEY || '',
    allowedHosts: list(env.SNAPLINK_ALLOWED_HOSTS),
    codeLength: Number(env.SNAPLINK_CODE_LENGTH || 7),
    redirectStatus: Number(env.SNAPLINK_REDIRECT_STATUS || 302),
  };
}

/** Throws a readable error for settings that would make the server unsafe or useless. */
export function validateConfig(c) {
  const problems = [];
  try { new URL(c.baseUrl); } catch { problems.push('SNAPLINK_BASE_URL must be the public address short links are served from, e.g. https://go.example.com or https://example.com/s'); }
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) problems.push('SNAPLINK_PORT must be a port number');
  if (!Number.isInteger(c.codeLength) || c.codeLength < 4 || c.codeLength > 32) problems.push('SNAPLINK_CODE_LENGTH must be between 4 and 32');
  if (![301, 302, 307, 308].includes(c.redirectStatus)) problems.push('SNAPLINK_REDIRECT_STATUS must be 301, 302, 307 or 308');
  if (c.apiKey && c.apiKey.length < 16) problems.push('SNAPLINK_API_KEY is too short: use at least 16 characters (openssl rand -hex 24)');
  if (problems.length) throw new Error(problems.map((p) => `- ${p}`).join('\n'));
}
