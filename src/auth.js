'use strict';

/**
 * Deployment authentication for the operator console.
 *
 * Local `npm start` stays open (no login) for a frictionless localhost run.
 * Container and Railway deployments are protected by HTTP Basic auth:
 *
 *   - `APP_PASSWORD` set  → Basic auth with `APP_USERNAME` (default "operator").
 *   - No `APP_PASSWORD`, but Railway/`REQUIRE_AUTH=true` → a random password is
 *     generated for that process and printed once in the startup log.
 *   - `ALLOW_PUBLIC_ACCESS=true` → explicitly disables auth (e.g. when an
 *     authenticated reverse proxy is placed in front).
 *
 * `GET /api/health` is intentionally public so Railway's healthcheck works;
 * when auth is enabled its response omits internal details (executable path,
 * active run ids). Every other route — UI, API, exports and artifacts — is
 * protected by the middleware below.
 */

const crypto = require('node:crypto');

const DEFAULT_USERNAME = 'operator';
const AUTH_REALM = 'Razorpay International-Block Auditor';

function isTruthy(value) {
  const text = value === undefined || value === null ? '' : String(value).trim().toLowerCase();
  return ['true', '1', 'yes', 'y', 'on'].includes(text);
}

/**
 * Railway injects `RAILWAY_*` variables into every service. Detecting any of
 * them lets the app switch to a public bind address and persistent `/data`
 * defaults without requiring an extra flag.
 */
function isRailwayEnv(env = process.env) {
  return Object.keys(env || {}).some((key) => key.startsWith('RAILWAY_'));
}

function generatePassword() {
  // 18 random bytes → 24 URL-safe characters; easy to copy from deploy logs.
  return crypto.randomBytes(18).toString('base64url');
}

/**
 * Resolve the effective auth configuration from environment variables.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ enabled: boolean, username: string|null, password: string|null, generated: boolean, reason: string }}
 */
function resolveAuth(env = process.env) {
  const rawPassword = env.APP_PASSWORD === undefined || env.APP_PASSWORD === null ? '' : String(env.APP_PASSWORD).trim();
  const rawUsername = env.APP_USERNAME === undefined || env.APP_USERNAME === null ? '' : String(env.APP_USERNAME).trim();
  const username = rawUsername || DEFAULT_USERNAME;
  const allowPublic = isTruthy(env.ALLOW_PUBLIC_ACCESS);
  const mustProtect = !allowPublic && (isRailwayEnv(env) || isTruthy(env.REQUIRE_AUTH));

  if (rawPassword !== '') {
    return { enabled: true, username, password: rawPassword, generated: false, reason: 'explicit' };
  }
  if (mustProtect) {
    return { enabled: true, username, password: generatePassword(), generated: true, reason: 'generated' };
  }
  return {
    enabled: false,
    username: null,
    password: null,
    generated: false,
    reason: allowPublic ? 'public' : 'local',
  };
}

function safeEqual(left, right) {
  const a = crypto.createHash('sha256').update(String(left)).digest();
  const b = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Validate an HTTP `Authorization: Basic ...` header against a resolved auth
 * configuration. Timing is constant for both username and password checks.
 *
 * @param {string|undefined} header
 * @param {{ enabled: boolean, username: string|null, password: string|null }} auth
 * @returns {boolean}
 */
function checkBasicAuth(header, auth) {
  if (!auth || !auth.enabled) return true;
  if (typeof header !== 'string') return false;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header.trim());
  if (!match) return false;
  let decoded;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return false;
  }
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;
  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  const userOk = safeEqual(username, auth.username);
  const passOk = safeEqual(password, auth.password);
  return userOk && passOk;
}

/**
 * Express middleware enforcing Basic auth. `/api/health` remains public for
 * platform healthchecks. API requests get JSON 401s; browser/static requests
 * get a plain 401 with `WWW-Authenticate` so the browser prompts natively.
 *
 * @param {{ enabled: boolean, username: string|null, password: string|null }} auth
 */
function authMiddleware(auth) {
  return function requireAuth(req, res, next) {
    if (!auth || !auth.enabled) return next();
    if (req.path === '/api/health') return next();
    if (checkBasicAuth(req.headers.authorization, auth)) return next();
    res.setHeader('WWW-Authenticate', `Basic realm="${AUTH_REALM}", charset="UTF-8"`);
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    return res.status(401).type('text/plain').send('Authentication required.');
  };
}

module.exports = {
  DEFAULT_USERNAME,
  AUTH_REALM,
  isTruthy,
  isRailwayEnv,
  generatePassword,
  resolveAuth,
  checkBasicAuth,
  authMiddleware,
};
