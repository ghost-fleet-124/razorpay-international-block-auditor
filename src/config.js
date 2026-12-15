'use strict';

/**
 * Runtime configuration built from `process.env` on every call.
 *
 * `loadConfig()` never caches so tests can change environment variables between
 * calls. Relative `DB_PATH` / `ARTIFACTS_DIR` values are resolved against the
 * project root. Numeric values are clamped to documented sane ranges; invalid
 * (non-numeric / empty) values fall back to their defaults.
 *
 * `PROXY_URL` is intentionally NOT part of the returned object: proxy handling
 * lives in `validation.js` (and the worker's in-memory run options) so the
 * config object never carries credentials.
 */

const path = require('node:path');
const { projectRoot } = require('./env');
const { isRailwayEnv } = require('./auth');

/**
 * Default values and clamp ranges for every numeric setting. Exported so the
 * server, UI-facing validation, and tests can share the same limits.
 */
const CONFIG_LIMITS = Object.freeze({
  port: Object.freeze({ fallback: 3000, min: 0, max: 65535 }),
  concurrency: Object.freeze({ fallback: 2, min: 1, max: 5 }),
  navigationTimeoutMs: Object.freeze({ fallback: 30000, min: 1000, max: 300000 }),
  entryNetworkidleTimeoutMs: Object.freeze({ fallback: 10000, min: 500, max: 120000 }),
  razorpayWaitTimeoutMs: Object.freeze({ fallback: 15000, min: 1000, max: 120000 }),
  cardFieldTimeoutMs: Object.freeze({ fallback: 15000, min: 1000, max: 120000 }),
  captureTimeoutMs: Object.freeze({ fallback: 45000, min: 1000, max: 180000 }),
  responseSettleMs: Object.freeze({ fallback: 2000, min: 0, max: 30000 }),
  pollIntervalMs: Object.freeze({ fallback: 300, min: 50, max: 10000 }),
  typeMinDelayMs: Object.freeze({ fallback: 50, min: 0, max: 1000 }),
  typeMaxDelayMs: Object.freeze({ fallback: 120, min: 0, max: 1000 }),
  maxUrls: Object.freeze({ fallback: 2000, min: 1, max: 50000 }),
});

/** Default values for non-numeric settings, mirroring `.env.example`. */
const CONFIG_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  dbPath: './data/audit.sqlite3',
  artifactsDir: './artifacts',
  headless: true,
  ignoreHttpsErrors: false,
  userAgent: null,
});

/**
 * Parse an integer environment value and clamp it to `[min, max]`.
 *
 * - `undefined`, `null`, empty/whitespace → `fallback`.
 * - Non-numeric strings and non-finite numbers → `fallback`.
 * - Fractions are truncated toward zero before clamping.
 *
 * @param {unknown} raw Raw environment value.
 * @param {{ fallback: number, min: number, max: number }} limits Range + fallback.
 * @returns {number}
 */
function toClampedInt(raw, limits) {
  if (raw === undefined || raw === null) return limits.fallback;
  const text = String(raw).trim();
  if (text === '') return limits.fallback;
  const numeric = Number(text);
  if (!Number.isFinite(numeric)) return limits.fallback;
  const truncated = Math.trunc(numeric);
  return Math.min(limits.max, Math.max(limits.min, truncated));
}

/**
 * Parse a boolean environment value. Accepts the common truthy/falsy spellings;
 * anything unrecognised falls back to the supplied default.
 *
 * @param {unknown} raw Raw environment value.
 * @param {boolean} fallback Value used when unset or unrecognised.
 * @returns {boolean}
 */
function toBool(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim().toLowerCase();
  if (text === '') return fallback;
  if (['true', '1', 'yes', 'y', 'on'].includes(text)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(text)) return false;
  return fallback;
}

/**
 * Resolve a filesystem path from an environment variable.
 *
 * Relative paths resolve against `projectRoot`; absolute paths are preserved.
 * `allowMemory` keeps the literal `:memory:` sentinel intact (useful for tests
 * and the SQLite path).
 *
 * @param {unknown} raw Raw environment value.
 * @param {string} fallback Relative default path.
 * @param {{ allowMemory?: boolean }} [options]
 * @returns {string} Absolute path (or `:memory:` when allowed).
 */
function resolveConfigPath(raw, fallback, options = {}) {
  let text = '';
  if (raw !== undefined && raw !== null) text = String(raw).trim();
  const chosen = text === '' ? fallback : text;
  if (options.allowMemory && chosen === ':memory:') return ':memory:';
  return path.resolve(projectRoot, chosen);
}

/**
 * Build the configuration object from the current `process.env`.
 *
 * Keys (exact order is stable for logging/snapshots):
 * `host, port, dbPath, artifactsDir, headless, concurrency, navigationTimeoutMs,
 * entryNetworkidleTimeoutMs, razorpayWaitTimeoutMs, cardFieldTimeoutMs,
 * captureTimeoutMs, responseSettleMs, pollIntervalMs, typeMinDelayMs,
 * typeMaxDelayMs, ignoreHttpsErrors, userAgent, maxUrls`.
 *
 * Notes:
 * - `port` accepts `0` (OS-assigned ephemeral port) and clamps to 0–65535.
 * - `typeMaxDelayMs` is never allowed below `typeMinDelayMs`.
 * - `userAgent` is `null` when unset (the session derives one from Chromium).
 * - `dbPath` keeps the literal `:memory:` sentinel (SQLite in-memory database).
 * - `PROXY_URL` is read by validation only and never returned here.
 * - On Railway (any `RAILWAY_*` variable present) the default bind address is
 *   `0.0.0.0`, and DB/artifacts default under the mounted volume
 *   (`RAILWAY_VOLUME_MOUNT_PATH`, fallback `/data`). Explicit `HOST`,
 *   `DB_PATH` and `ARTIFACTS_DIR` always win.
 *
 * @returns {{
 *   host: string, port: number, dbPath: string, artifactsDir: string,
 *   headless: boolean, concurrency: number, navigationTimeoutMs: number,
 *   entryNetworkidleTimeoutMs: number, razorpayWaitTimeoutMs: number,
 *   cardFieldTimeoutMs: number, captureTimeoutMs: number,
 *   responseSettleMs: number, pollIntervalMs: number, typeMinDelayMs: number,
 *   typeMaxDelayMs: number, ignoreHttpsErrors: boolean,
 *   userAgent: string | null, maxUrls: number
 * }}
 */
function loadConfig() {
  const env = process.env;
  const railway = isRailwayEnv(env);
  const volumeRoot =
    env.RAILWAY_VOLUME_MOUNT_PATH !== undefined && env.RAILWAY_VOLUME_MOUNT_PATH !== null
      ? String(env.RAILWAY_VOLUME_MOUNT_PATH).trim()
      : '';
  const railwayDataRoot = railway ? volumeRoot || '/data' : null;
  const defaultDbPath = railwayDataRoot ? path.join(railwayDataRoot, 'audit.sqlite3') : CONFIG_DEFAULTS.dbPath;
  const defaultArtifactsDir = railwayDataRoot ? path.join(railwayDataRoot, 'artifacts') : CONFIG_DEFAULTS.artifactsDir;

  let host = railway ? '0.0.0.0' : CONFIG_DEFAULTS.host;
  if (env.HOST !== undefined && env.HOST !== null) {
    const trimmedHost = String(env.HOST).trim();
    if (trimmedHost !== '') host = trimmedHost;
  }

  let userAgent = CONFIG_DEFAULTS.userAgent;
  if (env.USER_AGENT !== undefined && env.USER_AGENT !== null) {
    const trimmedUa = String(env.USER_AGENT).trim();
    userAgent = trimmedUa === '' ? null : trimmedUa;
  }

  const typeMinDelayMs = toClampedInt(env.TYPE_MIN_DELAY_MS, CONFIG_LIMITS.typeMinDelayMs);
  const rawTypeMaxDelayMs = toClampedInt(env.TYPE_MAX_DELAY_MS, CONFIG_LIMITS.typeMaxDelayMs);
  // A reversed delay range would make the typing jitter negative.
  const typeMaxDelayMs = Math.max(typeMinDelayMs, rawTypeMaxDelayMs);

  return {
    host,
    port: toClampedInt(env.PORT, CONFIG_LIMITS.port),
    dbPath: resolveConfigPath(env.DB_PATH, defaultDbPath, { allowMemory: true }),
    artifactsDir: resolveConfigPath(env.ARTIFACTS_DIR, defaultArtifactsDir),
    headless: toBool(env.HEADLESS, CONFIG_DEFAULTS.headless),
    concurrency: toClampedInt(env.CONCURRENCY, CONFIG_LIMITS.concurrency),
    navigationTimeoutMs: toClampedInt(env.NAVIGATION_TIMEOUT_MS, CONFIG_LIMITS.navigationTimeoutMs),
    entryNetworkidleTimeoutMs: toClampedInt(
      env.ENTRY_NETWORKIDLE_TIMEOUT_MS,
      CONFIG_LIMITS.entryNetworkidleTimeoutMs,
    ),
    razorpayWaitTimeoutMs: toClampedInt(env.RAZORPAY_WAIT_TIMEOUT_MS, CONFIG_LIMITS.razorpayWaitTimeoutMs),
    cardFieldTimeoutMs: toClampedInt(env.CARD_FIELD_TIMEOUT_MS, CONFIG_LIMITS.cardFieldTimeoutMs),
    captureTimeoutMs: toClampedInt(env.CAPTURE_TIMEOUT_MS, CONFIG_LIMITS.captureTimeoutMs),
    responseSettleMs: toClampedInt(env.RESPONSE_SETTLE_MS, CONFIG_LIMITS.responseSettleMs),
    pollIntervalMs: toClampedInt(env.POLL_INTERVAL_MS, CONFIG_LIMITS.pollIntervalMs),
    typeMinDelayMs,
    typeMaxDelayMs,
    ignoreHttpsErrors: toBool(env.IGNORE_HTTPS_ERRORS, CONFIG_DEFAULTS.ignoreHttpsErrors),
    userAgent,
    maxUrls: toClampedInt(env.MAX_URLS, CONFIG_LIMITS.maxUrls),
  };
}

module.exports = {
  loadConfig,
  CONFIG_LIMITS,
  CONFIG_DEFAULTS,
};
