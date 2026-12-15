'use strict';

/**
 * SQLite persistence layer for the International-Block Auditor.
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) — no native addons and no
 * external dependencies. The connection is a module-level singleton opened by
 * `initDb()`; every function here is synchronous.
 *
 * Durability / concurrency settings applied on open:
 *   - `PRAGMA journal_mode = WAL` (file databases) so readers are not blocked
 *   - `PRAGMA foreign_keys = ON`
 *   - `PRAGMA busy_timeout = 5000` (milliseconds)
 *   - `PRAGMA synchronous = NORMAL` (WAL-appropriate; durable against crashes)
 *
 * Tables:
 *   runs       — one audit run (status, timestamps, denormalised counters)
 *   sites      — unique target URL, first/last seen, last status
 *   run_sites  — run ↔ site join with target position and per-site status
 *   results    — one result per (run_id, site_id): bucket, sub-label, raw
 *                response, artifact paths (relative to the artifacts dir), etc.
 *
 * Artifact paths are stored relative to `ARTIFACTS_DIR` whenever possible
 * (absolute paths inside the artifacts dir are converted; relative paths are
 * normalised to forward slashes). `getRunResults`, `getResult`, `getManualQueue`
 * and `getRunExportRows` expose relative paths plus the exact artifact URLs:
 *   /api/results/:id/screenshot
 *   /api/results/:id/screenshot?kind=checkout
 *   /api/results/:id/log
 *   /api/results/:id/dom
 *
 * Card data and proxy credentials are never accepted or stored by this module.
 */

const fs = require('node:fs');
const path = require('node:path');

const { DatabaseSync } = require('node:sqlite');
const { MANUAL_QUEUE_LABELS } = require('./classify');
const { loadConfig } = require('./config');

const BUSY_TIMEOUT_MS = 5000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const DEFAULT_MANUAL_LIMIT = 200;
const MAX_MANUAL_LIMIT = 500;
const DEFAULT_CONCURRENCY = 2;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 5;
const DEFAULT_CAPTURE_TIMEOUT_MS = 45000;
const MIN_CAPTURE_TIMEOUT_MS = 1000;
const MAX_CAPTURE_TIMEOUT_MS = 180000;

/** Exact rawResponse written to results recovered after a server restart. */
const RECOVERY_RAW_RESPONSE = 'Run interrupted by server restart before this site was tested.';
const RECOVERY_SUBLABEL = 'MANUAL_REQUIRED';
const RECOVERY_BUCKET = 'ERROR';

/** SQL placeholders for `MANUAL_QUEUE_LABELS` (from classify.js). */
const MANUAL_LABELS_SQL = MANUAL_QUEUE_LABELS.map(() => '?').join(', ');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL DEFAULT 'queued',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  tested INTEGER NOT NULL DEFAULT 0,
  bucket_a INTEGER NOT NULL DEFAULT 0,
  bucket_b INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  manual INTEGER NOT NULL DEFAULT 0,
  concurrency INTEGER NOT NULL DEFAULT ${DEFAULT_CONCURRENCY},
  capture_timeout_ms INTEGER NOT NULL DEFAULT ${DEFAULT_CAPTURE_TIMEOUT_MS},
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  domain TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  last_run_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (last_run_id) REFERENCES runs(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_sites_domain ON sites(domain);
CREATE INDEX IF NOT EXISTS idx_sites_status ON sites(status);
CREATE INDEX IF NOT EXISTS idx_sites_last_run ON sites(last_run_id);

CREATE TABLE IF NOT EXISTS run_sites (
  run_id INTEGER NOT NULL,
  site_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, site_id),
  UNIQUE (run_id, position),
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_run_sites_run_position ON run_sites(run_id, position);
CREATE INDEX IF NOT EXISTS idx_run_sites_site ON run_sites(site_id, run_id);
CREATE INDEX IF NOT EXISTS idx_run_sites_status ON run_sites(status);

CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  site_id INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  sub_label TEXT NOT NULL,
  raw_response TEXT NOT NULL DEFAULT '',
  screenshot_path TEXT,
  checkout_screenshot_path TEXT,
  log_path TEXT,
  dom_snapshot_path TEXT,
  tested_at TEXT NOT NULL,
  duration_ms INTEGER,
  matched_selectors TEXT,
  response_candidates TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, site_id),
  FOREIGN KEY (run_id, site_id) REFERENCES run_sites(run_id, site_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_results_run ON results(run_id);
CREATE INDEX IF NOT EXISTS idx_results_site ON results(site_id);
CREATE INDEX IF NOT EXISTS idx_results_bucket ON results(bucket);
CREATE INDEX IF NOT EXISTS idx_results_sub_label ON results(sub_label);
CREATE INDEX IF NOT EXISTS idx_results_tested_at ON results(tested_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_results_manual ON results(bucket, sub_label, tested_at DESC, id DESC);
`;

/** @type {DatabaseSync | null} */
let db = null;
/** @type {string | null} */
let databasePath = null;
/** Re-entrancy depth for `withTransaction()` (used only if `isTransaction` is unavailable). */
let transactionDepth = 0;

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

/** @returns {string} Current time as an ISO-8601 UTC string. */
function nowIso() {
  return new Date().toISOString();
}

/**
 * Parse a run/site/result id from a number or numeric string.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
function parseId(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^-?\d+$/.test(text)) return null;
    const numeric = Number(text);
    return Number.isSafeInteger(numeric) ? numeric : null;
  }
  return null;
}

/**
 * Coerce a timestamp to an ISO-8601 UTC string, falling back to `fallback` when
 * the value is missing or unparseable.
 *
 * @param {unknown} value
 * @param {string} fallback
 * @returns {string}
 */
function normalizeTimestamp(value, fallback) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? fallback : value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return fallback;
}

/**
 * Coerce a duration to a non-negative integer number of milliseconds.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
function normalizeDuration(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return null;
  return Math.max(0, Math.round(numeric));
}

/**
 * Clamp an integer setting to `[min, max]`, falling back when missing/invalid.
 *
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function normalizeIntRange(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

/**
 * Serialise a list-valued field (`matchedSelectors`, `responseCandidates`) to a
 * JSON array string. `null`/`undefined` → `'[]'`; a JSON array string is kept;
 * a non-array value is wrapped in a single-element array so no data is lost.
 *
 * @param {unknown} value
 * @returns {string}
 */
function serializeJsonList(value) {
  if (value === undefined || value === null) return '[]';
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return '[]';
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return JSON.stringify(parsed);
    } catch {
      /* fall through: store as a single string element */
    }
    return JSON.stringify([value]);
  }
  return JSON.stringify([value]);
}

/**
 * Parse a JSON array column back into an array (never throws).
 *
 * @param {unknown} text
 * @returns {Array<unknown>}
 */
function parseJsonList(text) {
  if (text === undefined || text === null || text === '') return [];
  if (Array.isArray(text)) return text;
  try {
    const parsed = JSON.parse(String(text));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * A row belongs in the manual queue iff its bucket is `ERROR` and its sub-label
 * is one of `MANUAL_QUEUE_LABELS` (from classify.js).
 *
 * @param {unknown} bucket
 * @param {unknown} subLabel
 * @returns {boolean}
 */
function isManual(bucket, subLabel) {
  return bucket === 'ERROR' && MANUAL_QUEUE_LABELS.includes(subLabel);
}

/**
 * Resolve the artifacts directory used to relativise absolute artifact paths.
 * Read from the current config so tests that set `ARTIFACTS_DIR` before calling
 * `initDb()`/`saveResult()` are honoured.
 *
 * @returns {string}
 */
function getArtifactsDir() {
  try {
    return loadConfig().artifactsDir;
  } catch {
    // Extremely defensive: config loading should never fail, but path handling
    // must not take a run down.
    return path.resolve(__dirname, '..', 'artifacts');
  }
}

/**
 * Normalise an artifact path for storage: relative to the artifacts directory
 * where possible, forward slashes, no `..` escape. Returns `null` for empty
 * values and for relative paths that try to escape the artifacts directory.
 *
 * Absolute paths are converted to a relative path when they live under
 * `ARTIFACTS_DIR`; absolute paths outside it are preserved (forward slashes) so
 * the artifact remains addressable.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeArtifactPath(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && !(value instanceof String)) return null;
  let text = String(value).trim();
  if (text === '') return null;

  const artifactsDir = getArtifactsDir();
  const looksAbsolute =
    path.isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\') || text.startsWith('/');

  if (looksAbsolute) {
    const resolved = path.resolve(text);
    const relative = path.relative(artifactsDir, resolved);
    if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      return relative.replace(/\\/g, '/');
    }
    return text.replace(/\\/g, '/');
  }

  let normalized = text.replace(/\\/g, '/').replace(/^\.\/+/, '');
  normalized = normalized.replace(/\/{2,}/g, '/');
  if (normalized === '' || normalized.startsWith('/')) return null;
  if (normalized.split('/').some((segment) => segment === '..')) return null;
  return normalized;
}

/**
 * Build the four artifact URLs for a result. Each URL is `null` when the
 * corresponding artifact path is absent.
 *
 * @param {number | null} resultId
 * @param {{ screenshotPath?: string | null, checkoutScreenshotPath?: string | null, logPath?: string | null, domSnapshotPath?: string | null }} paths
 * @returns {{ screenshotUrl: string | null, checkoutScreenshotUrl: string | null, logUrl: string | null, domUrl: string | null }}
 */
function buildArtifactUrls(resultId, paths) {
  const id = resultId === null || resultId === undefined ? null : Number(resultId);
  const has = (candidate) => typeof candidate === 'string' && candidate !== '';
  const base = id === null || !Number.isFinite(id) ? null : `/api/results/${id}`;
  return {
    screenshotUrl: base !== null && has(paths.screenshotPath) ? `${base}/screenshot` : null,
    checkoutScreenshotUrl:
      base !== null && has(paths.checkoutScreenshotPath) ? `${base}/screenshot?kind=checkout` : null,
    logUrl: base !== null && has(paths.logPath) ? `${base}/log` : null,
    domUrl: base !== null && has(paths.domSnapshotPath) ? `${base}/dom` : null,
  };
}

/**
 * Compute an approximate per-site start timestamp from `testedAt`/`durationMs`
 * for run_sites rows that were never explicitly marked RUNNING.
 *
 * @param {string} testedAt ISO timestamp.
 * @param {number | null} durationMs
 * @returns {string}
 */
function computeSiteStartedAt(testedAt, durationMs) {
  if (durationMs === null || durationMs === undefined) return testedAt;
  const testedMs = Date.parse(testedAt);
  if (!Number.isFinite(testedMs)) return testedAt;
  return new Date(testedMs - durationMs).toISOString();
}

/* -------------------------------------------------------------------------- */
/* Connection management                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Open (or re-open) the SQLite database, applying pragmas and creating the
 * schema. Any previously open connection is closed first. Parent directories of
 * `dbPath` are created as needed.
 *
 * @param {string} [dbPath] Path to the SQLite file, `:memory:`, or omitted to use `loadConfig().dbPath`.
 * @returns {DatabaseSync} The open connection.
 */
function initDb(dbPath) {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore close errors on a stale handle */
    }
    db = null;
    databasePath = null;
  }
  transactionDepth = 0;

  let target = dbPath;
  if (target === undefined || target === null || typeof target !== 'string' || target.trim() === '') {
    target = loadConfig().dbPath;
  }
  target = String(target).trim();

  const isMemory = target === ':memory:';
  if (!isMemory) {
    const absolute = path.resolve(target);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    target = absolute;
  }

  const connection = new DatabaseSync(target);
  try {
    connection.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    connection.exec('PRAGMA foreign_keys = ON');
    if (!isMemory) {
      connection.exec('PRAGMA journal_mode = WAL');
      connection.exec('PRAGMA synchronous = NORMAL');
    }
    connection.exec(SCHEMA_SQL);
  } catch (err) {
    try {
      connection.close();
    } catch {
      /* ignore */
    }
    throw err;
  }

  db = connection;
  databasePath = target;
  return db;
}

/**
 * Return the open database connection.
 *
 * @returns {DatabaseSync}
 * @throws {Error} When `initDb()` has not been called (or the database was closed).
 */
function getDb() {
  if (!db) {
    throw new Error('Database is not initialised. Call initDb(dbPath) before using the data layer.');
  }
  return db;
}

/**
 * Close the database connection (idempotent). Safe to call on shutdown and in
 * test teardown.
 */
function closeDb() {
  if (!db) return;
  const connection = db;
  db = null;
  databasePath = null;
  transactionDepth = 0;
  try {
    connection.close();
  } catch {
    /* already closed */
  }
}

/**
 * Run `fn` inside a single write transaction (`BEGIN IMMEDIATE` … `COMMIT`),
 * rolling back on any thrown error. Nested calls join the outer transaction.
 *
 * @template T
 * @param {(connection: DatabaseSync) => T} fn
 * @returns {T}
 */
function withTransaction(fn) {
  const connection = getDb();
  const alreadyInTransaction = connection.isTransaction === true || transactionDepth > 0;
  if (alreadyInTransaction) {
    transactionDepth += 1;
    try {
      return fn(connection);
    } finally {
      transactionDepth -= 1;
    }
  }

  connection.exec('BEGIN IMMEDIATE');
  transactionDepth = 1;
  try {
    const value = fn(connection);
    connection.exec('COMMIT');
    return value;
  } catch (err) {
    try {
      connection.exec('ROLLBACK');
    } catch {
      /* transaction may already be gone */
    }
    throw err;
  } finally {
    transactionDepth = 0;
  }
}

/* -------------------------------------------------------------------------- */
/* Counts                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Recompute and persist a run's denormalised counters from `results`:
 *   tested  = bucket A + bucket B + ERROR
 *   bucketA = count(bucket = 'A'), bucketB = count(bucket = 'B')
 *   errors  = count(bucket = 'ERROR')
 *   manual  = count(bucket = 'ERROR' AND sub_label IN MANUAL_QUEUE_LABELS)
 *
 * @param {number} runId
 * @param {DatabaseSync} [connection] Optional connection (defaults to the open one).
 * @returns {{ tested: number, bucketA: number, bucketB: number, errors: number, manual: number }}
 */
function refreshRunCounts(runId, connection) {
  const conn = connection || getDb();
  const row = conn
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN bucket = 'A' THEN 1 ELSE 0 END), 0) AS bucket_a,
         COALESCE(SUM(CASE WHEN bucket = 'B' THEN 1 ELSE 0 END), 0) AS bucket_b,
         COALESCE(SUM(CASE WHEN bucket = 'ERROR' THEN 1 ELSE 0 END), 0) AS errors,
         COALESCE(SUM(CASE WHEN bucket = 'ERROR' AND sub_label IN (${MANUAL_LABELS_SQL}) THEN 1 ELSE 0 END), 0) AS manual
       FROM results
       WHERE run_id = ?`,
    )
    .get(...MANUAL_QUEUE_LABELS, runId);

  const bucketA = Number(row && row.bucket_a) || 0;
  const bucketB = Number(row && row.bucket_b) || 0;
  const errors = Number(row && row.errors) || 0;
  const manual = Number(row && row.manual) || 0;
  const tested = bucketA + bucketB + errors;

  conn
    .prepare(
      `UPDATE runs
       SET tested = ?, bucket_a = ?, bucket_b = ?, errors = ?, manual = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(tested, bucketA, bucketB, errors, manual, nowIso(), runId);

  return { tested, bucketA, bucketB, errors, manual };
}

/* -------------------------------------------------------------------------- */
/* Row mappers                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Map a `runs` row to the API-shaped run object (docs/API_CONTRACT.md).
 * `durationMs` is finished-minus-started for a finished run, or
 * now-minus-started for a live run.
 *
 * @param {Record<string, any>} row
 * @returns {{
 *   id: number, status: string, startedAt: string, finishedAt: string | null,
 *   total: number, tested: number, bucketA: number, bucketB: number,
 *   errors: number, manual: number, concurrency: number,
 *   captureTimeoutMs: number, durationMs: number | null, isActive: boolean
 * }}
 */
function mapRunRow(row) {
  const startedAt = row.started_at || null;
  const finishedAt = row.finished_at || null;
  const status = row.status;
  const isActive = status === 'queued' || status === 'running';

  let durationMs = null;
  const startedMs = startedAt ? Date.parse(startedAt) : NaN;
  if (Number.isFinite(startedMs)) {
    const endMs = finishedAt ? Date.parse(finishedAt) : Date.now();
    if (Number.isFinite(endMs)) durationMs = Math.max(0, endMs - startedMs);
  }

  return {
    id: Number(row.id),
    status,
    startedAt,
    finishedAt,
    total: Number(row.total) || 0,
    tested: Number(row.tested) || 0,
    bucketA: Number(row.bucket_a) || 0,
    bucketB: Number(row.bucket_b) || 0,
    errors: Number(row.errors) || 0,
    manual: Number(row.manual) || 0,
    concurrency: Number(row.concurrency) || 0,
    captureTimeoutMs: Number(row.capture_timeout_ms) || 0,
    durationMs,
    isActive,
  };
}

/**
 * Map a joined run_sites/sites/results row to the API-shaped result row used by
 * `GET /api/runs/:id` (`getRunResults`). Pending rows (no result) carry `null`
 * for result fields and `status` from `run_sites`.
 *
 * @param {Record<string, any>} row
 * @returns {object}
 */
function mapRunResultRow(row) {
  const resultId = row.result_id === null || row.result_id === undefined ? null : Number(row.result_id);
  const pending = resultId === null;
  const screenshotPath = pending ? null : row.screenshot_path || null;
  const checkoutScreenshotPath = pending ? null : row.checkout_screenshot_path || null;
  const logPath = pending ? null : row.log_path || null;
  const domSnapshotPath = pending ? null : row.dom_snapshot_path || null;
  const bucket = pending ? null : row.bucket || null;
  const subLabel = pending ? null : row.sub_label || null;
  const urls = buildArtifactUrls(resultId, {
    screenshotPath,
    checkoutScreenshotPath,
    logPath,
    domSnapshotPath,
  });

  return {
    siteId: Number(row.site_id),
    position: Number(row.position),
    url: row.url,
    domain: row.domain,
    status: row.status,
    resultId,
    bucket,
    subLabel,
    rawResponse: pending ? null : row.raw_response === null || row.raw_response === undefined ? '' : row.raw_response,
    error: pending ? null : row.error || null,
    testedAt: pending ? null : row.tested_at || null,
    durationMs: pending || row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    screenshotPath,
    checkoutScreenshotPath,
    logPath,
    domSnapshotPath,
    manual: pending ? false : isManual(bucket, subLabel),
    screenshotUrl: urls.screenshotUrl,
    checkoutScreenshotUrl: urls.checkoutScreenshotUrl,
    logUrl: urls.logUrl,
    domUrl: urls.domUrl,
    matchedSelectors: pending ? null : parseJsonList(row.matched_selectors),
    responseCandidates: pending ? null : parseJsonList(row.response_candidates),
  };
}

/* -------------------------------------------------------------------------- */
/* Runs and targets                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Create a run and its target list atomically.
 *
 * - Inserts a `runs` row with `status = 'queued'`, `started_at = now`,
 *   `total = targets.length`.
 * - Upserts each target into `sites` keyed by URL, preserving `first_seen` and
 *   resetting `status = 'QUEUED'` / `last_run_id` / `last_seen`.
 * - Inserts `run_sites` rows with 0-based positions in target order.
 *
 * Proxy URLs and card data are never accepted or persisted here.
 *
 * @param {{ targets: Array<{ url: string, domain: string }>, concurrency?: number, captureTimeoutMs?: number }} input
 * @returns {{ runId: number, siteIds: Array<{ siteId: number, url: string, domain: string }> }}
 */
function createRun(input) {
  const options = input && typeof input === 'object' ? input : {};
  if (!Array.isArray(options.targets)) {
    throw new TypeError('createRun requires a targets array.');
  }
  const concurrency = normalizeIntRange(options.concurrency, DEFAULT_CONCURRENCY, MIN_CONCURRENCY, MAX_CONCURRENCY);
  const captureTimeoutMs = normalizeIntRange(
    options.captureTimeoutMs,
    DEFAULT_CAPTURE_TIMEOUT_MS,
    MIN_CAPTURE_TIMEOUT_MS,
    MAX_CAPTURE_TIMEOUT_MS,
  );

  const targets = options.targets.map((target, index) => {
    if (!target || typeof target !== 'object') {
      throw new Error(`Target at position ${index} must be an object with url and domain.`);
    }
    const url = typeof target.url === 'string' ? target.url.trim() : '';
    if (url === '') throw new Error(`Target at position ${index} is missing a url.`);
    let domain = typeof target.domain === 'string' ? target.domain.trim().toLowerCase() : '';
    if (domain === '') {
      try {
        domain = new URL(url).hostname.toLowerCase();
      } catch {
        domain = '';
      }
    }
    if (domain === '') throw new Error(`Target at position ${index} is missing a domain.`);
    return { url, domain };
  });

  const seen = new Set();
  for (let i = 0; i < targets.length; i += 1) {
    if (seen.has(targets[i].url)) {
      throw new Error(`Duplicate target URL at position ${i}: ${targets[i].url}`);
    }
    seen.add(targets[i].url);
  }

  return withTransaction((connection) => {
    const now = nowIso();

    const runInsert = connection
      .prepare(
        `INSERT INTO runs
           (status, started_at, finished_at, total, tested, bucket_a, bucket_b, errors, manual, concurrency, capture_timeout_ms, created_at, updated_at)
         VALUES ('queued', ?, NULL, ?, 0, 0, 0, 0, 0, ?, ?, ?, ?)`,
      )
      .run(now, targets.length, concurrency, captureTimeoutMs, now, now);
    const runId = Number(runInsert.lastInsertRowid);

    const upsertSite = connection.prepare(
      `INSERT INTO sites (url, domain, first_seen, last_seen, status, last_run_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?)
       ON CONFLICT(url) DO UPDATE SET
         domain = excluded.domain,
         last_seen = excluded.last_seen,
         status = 'QUEUED',
         last_run_id = excluded.last_run_id,
         updated_at = excluded.updated_at`,
    );
    const selectSite = connection.prepare('SELECT id, url, domain FROM sites WHERE url = ?');
    const insertRunSite = connection.prepare(
      `INSERT INTO run_sites (run_id, site_id, position, status, started_at, finished_at, created_at, updated_at)
       VALUES (?, ?, ?, 'QUEUED', NULL, NULL, ?, ?)`,
    );

    const siteIds = [];
    for (let position = 0; position < targets.length; position += 1) {
      const target = targets[position];
      upsertSite.run(target.url, target.domain, now, now, runId, now, now);
      const siteRow = selectSite.get(target.url);
      const siteId = Number(siteRow.id);
      insertRunSite.run(runId, siteId, position, now, now);
      siteIds.push({ siteId, url: siteRow.url, domain: siteRow.domain });
    }

    return { runId, siteIds };
  });
}

/**
 * Mark a run as `running`. Returns the refreshed API-shaped run, or `null` when
 * the run does not exist.
 *
 * @param {number} runId
 * @returns {object | null}
 */
function markRunRunning(runId) {
  const id = parseId(runId);
  if (id === null) return null;
  withTransaction((connection) => {
    connection.prepare(`UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?`).run(nowIso(), id);
  });
  return getRun(id);
}

/**
 * Mark one target within a run as `RUNNING` (both `run_sites` and `sites`).
 * Records `started_at` on first transition.
 *
 * @param {number} runId
 * @param {number} siteId
 * @returns {boolean} True when a matching run_site row was updated.
 */
function markRunSiteRunning(runId, siteId) {
  const rid = parseId(runId);
  const sid = parseId(siteId);
  if (rid === null || sid === null) return false;

  return withTransaction((connection) => {
    const now = nowIso();
    const update = connection
      .prepare(
        `UPDATE run_sites
         SET status = 'RUNNING', started_at = COALESCE(started_at, ?), finished_at = NULL, updated_at = ?
         WHERE run_id = ? AND site_id = ?`,
      )
      .run(now, now, rid, sid);
    if (Number(update.changes) === 0) return false;
    connection
      .prepare(`UPDATE sites SET status = 'RUNNING', last_seen = ?, updated_at = ? WHERE id = ?`)
      .run(now, now, sid);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* Results                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Insert or update the single result for `(runId, siteId)` and update the
 * related run/site state atomically.
 *
 * - Upserts `results` on the unique `(run_id, site_id)` key (the result id is
 *   stable across re-saves; `created_at` is preserved).
 * - Sets `run_sites` and `sites` status to `DONE`, or `ERROR` when
 *   `result.bucket === 'ERROR'`.
 * - Refreshes the run's counters.
 *
 * Artifact paths are normalised relative to the artifacts directory (see
 * `normalizeArtifactPath`). `matchedSelectors`/`responseCandidates` are stored
 * as JSON arrays. `rawResponse` is stored as a string (empty when missing).
 *
 * @param {{
 *   runId: number, siteId: number, bucket: 'A' | 'B' | 'ERROR', subLabel: string,
 *   rawResponse?: string | null, screenshotPath?: string | null,
 *   checkoutScreenshotPath?: string | null, logPath?: string | null,
 *   domSnapshotPath?: string | null, testedAt?: string | Date,
 *   durationMs?: number | null, matchedSelectors?: Array<unknown> | string | null,
 *   responseCandidates?: Array<unknown> | string | null, error?: string | null
 * }} result
 * @returns {{ resultId: number }}
 */
function saveResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new TypeError('saveResult requires a result object.');
  }
  const runId = parseId(result.runId);
  const siteId = parseId(result.siteId);
  if (runId === null) throw new Error('saveResult requires a numeric runId.');
  if (siteId === null) throw new Error('saveResult requires a numeric siteId.');

  const bucketRaw = result.bucket === undefined || result.bucket === null ? '' : String(result.bucket).trim().toUpperCase();
  if (bucketRaw !== 'A' && bucketRaw !== 'B' && bucketRaw !== 'ERROR') {
    throw new Error(`saveResult: bucket must be "A", "B", or "ERROR" (received ${JSON.stringify(result.bucket)}).`);
  }
  const bucket = bucketRaw;

  let subLabel = result.subLabel === undefined || result.subLabel === null ? '' : String(result.subLabel).trim();
  if (subLabel === '') subLabel = bucket === 'A' ? 'INTERNATIONAL_BLOCKED' : 'OTHER';

  const now = nowIso();
  const testedAt = normalizeTimestamp(result.testedAt, now);
  const durationMs = normalizeDuration(result.durationMs);
  const screenshotPath = normalizeArtifactPath(result.screenshotPath);
  const checkoutScreenshotPath = normalizeArtifactPath(result.checkoutScreenshotPath);
  const logPath = normalizeArtifactPath(result.logPath);
  const domSnapshotPath = normalizeArtifactPath(result.domSnapshotPath);
  const rawResponse = result.rawResponse === undefined || result.rawResponse === null ? '' : String(result.rawResponse);
  const matchedSelectors = serializeJsonList(result.matchedSelectors);
  const responseCandidates = serializeJsonList(result.responseCandidates);
  const errorText =
    result.error === undefined || result.error === null || String(result.error) === '' ? null : String(result.error);

  const targetStatus = bucket === 'ERROR' ? 'ERROR' : 'DONE';

  return withTransaction((connection) => {
    const link = connection
      .prepare('SELECT 1 AS ok FROM run_sites WHERE run_id = ? AND site_id = ?')
      .get(runId, siteId);
    if (!link) {
      throw new Error(`saveResult: run ${runId} does not include site ${siteId}.`);
    }

    connection
      .prepare(
        `INSERT INTO results
           (run_id, site_id, bucket, sub_label, raw_response, screenshot_path, checkout_screenshot_path,
            log_path, dom_snapshot_path, tested_at, duration_ms, matched_selectors, response_candidates,
            error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, site_id) DO UPDATE SET
           bucket = excluded.bucket,
           sub_label = excluded.sub_label,
           raw_response = excluded.raw_response,
           screenshot_path = excluded.screenshot_path,
           checkout_screenshot_path = excluded.checkout_screenshot_path,
           log_path = excluded.log_path,
           dom_snapshot_path = excluded.dom_snapshot_path,
           tested_at = excluded.tested_at,
           duration_ms = excluded.duration_ms,
           matched_selectors = excluded.matched_selectors,
           response_candidates = excluded.response_candidates,
           error = excluded.error,
           updated_at = excluded.updated_at`,
      )
      .run(
        runId,
        siteId,
        bucket,
        subLabel,
        rawResponse,
        screenshotPath,
        checkoutScreenshotPath,
        logPath,
        domSnapshotPath,
        testedAt,
        durationMs,
        matchedSelectors,
        responseCandidates,
        errorText,
        now,
        now,
      );

    const resultRow = connection
      .prepare('SELECT id FROM results WHERE run_id = ? AND site_id = ?')
      .get(runId, siteId);
    const resultId = Number(resultRow.id);

    const siteStartedAt = computeSiteStartedAt(testedAt, durationMs);
    connection
      .prepare(
        `UPDATE run_sites
         SET status = ?, started_at = COALESCE(started_at, ?), finished_at = ?, updated_at = ?
         WHERE run_id = ? AND site_id = ?`,
      )
      .run(targetStatus, siteStartedAt, testedAt, now, runId, siteId);
    connection
      .prepare(`UPDATE sites SET status = ?, last_run_id = ?, last_seen = ?, updated_at = ? WHERE id = ?`)
      .run(targetStatus, runId, testedAt, now, siteId);

    refreshRunCounts(runId, connection);
    return { resultId };
  });
}

/**
 * Finalise a run: refresh counters, set `finished_at` (first finish time is
 * preserved), and set the final status. Defaults to `'completed'`.
 *
 * @param {number} runId
 * @param {string} [status='completed']
 * @returns {object | null} The refreshed API-shaped run, or `null` if missing.
 */
function finishRun(runId, status = 'completed') {
  const id = parseId(runId);
  if (id === null) return null;
  const finalStatus = status === undefined || status === null || String(status).trim() === '' ? 'completed' : String(status).trim();

  withTransaction((connection) => {
    const now = nowIso();
    refreshRunCounts(id, connection);
    connection
      .prepare(
        `UPDATE runs
         SET status = ?, finished_at = COALESCE(finished_at, ?), updated_at = ?
         WHERE id = ?`,
      )
      .run(finalStatus, now, now, id);
  });

  return getRun(id);
}

/**
 * Recover runs left in `queued`/`running` by a server restart.
 *
 * For every such run:
 *   - each unfinished run_site (no result row, status not `DONE`/`ERROR`) gets
 *     an `ERROR` / `MANUAL_REQUIRED` result with rawResponse
 *     `'Run interrupted by server restart before this site was tested.'`;
 *   - unfinished run_sites and their sites are marked `ERROR`;
 *   - the run is marked `interrupted` with `finished_at` set;
 *   - counters are refreshed (so recovered results count as errors + manual).
 *
 * Idempotent: a second call finds no active runs and changes nothing.
 *
 * @returns {{ recoveredRuns: number, recoveredSites: number, runIds: number[] }}
 */
function recoverInterruptedRuns() {
  return withTransaction((connection) => {
    const now = nowIso();
    const activeRuns = connection
      .prepare(`SELECT id FROM runs WHERE status IN ('queued', 'running') ORDER BY id ASC`)
      .all();
    const runIds = [];
    let recoveredSites = 0;

    const selectUnfinished = connection.prepare(
      `SELECT rs.run_id, rs.site_id
       FROM run_sites rs
       LEFT JOIN results r ON r.run_id = rs.run_id AND r.site_id = rs.site_id
       WHERE rs.run_id = ?
         AND r.id IS NULL
         AND rs.status NOT IN ('DONE', 'ERROR')
       ORDER BY rs.position ASC`,
    );
    const insertRecovered = connection.prepare(
      `INSERT INTO results
         (run_id, site_id, bucket, sub_label, raw_response, screenshot_path, checkout_screenshot_path,
          log_path, dom_snapshot_path, tested_at, duration_ms, matched_selectors, response_candidates,
          error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, '[]', '[]', NULL, ?, ?)
       ON CONFLICT(run_id, site_id) DO UPDATE SET
         bucket = excluded.bucket,
         sub_label = excluded.sub_label,
         raw_response = excluded.raw_response,
         screenshot_path = excluded.screenshot_path,
         checkout_screenshot_path = excluded.checkout_screenshot_path,
         log_path = excluded.log_path,
         dom_snapshot_path = excluded.dom_snapshot_path,
         tested_at = excluded.tested_at,
         duration_ms = excluded.duration_ms,
         matched_selectors = excluded.matched_selectors,
         response_candidates = excluded.response_candidates,
         error = excluded.error,
         updated_at = excluded.updated_at`,
    );
    const markRunSiteError = connection.prepare(
      `UPDATE run_sites SET status = 'ERROR', finished_at = ?, updated_at = ? WHERE run_id = ? AND site_id = ?`,
    );
    const markSiteError = connection.prepare(
      `UPDATE sites SET status = 'ERROR', last_run_id = ?, last_seen = ?, updated_at = ? WHERE id = ?`,
    );
    const markRunInterrupted = connection.prepare(
      `UPDATE runs SET status = 'interrupted', finished_at = ?, updated_at = ? WHERE id = ?`,
    );

    for (const run of activeRuns) {
      const runId = Number(run.id);
      runIds.push(runId);

      const unfinished = selectUnfinished.all(runId);
      for (const runSite of unfinished) {
        const siteId = Number(runSite.site_id);
        insertRecovered.run(runId, siteId, RECOVERY_BUCKET, RECOVERY_SUBLABEL, RECOVERY_RAW_RESPONSE, now, now, now);
        markRunSiteError.run(now, now, runId, siteId);
        markSiteError.run(runId, now, now, siteId);
        recoveredSites += 1;
      }

      refreshRunCounts(runId, connection);
      markRunInterrupted.run(now, now, runId);
    }

    return { recoveredRuns: runIds.length, recoveredSites, runIds };
  });
}

/* -------------------------------------------------------------------------- */
/* Queries                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Fetch one run as the API-shaped run object.
 *
 * @param {number} runId
 * @returns {object | null}
 */
function getRun(runId) {
  const id = parseId(runId);
  if (id === null) return null;
  const row = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(id);
  return row ? mapRunRow(row) : null;
}

/**
 * Resolve the `limit` for `listRuns` (default 50, clamped to 1-200).
 *
 * @param {unknown} limit
 * @returns {number}
 */
function resolveListLimit(limit) {
  if (limit === undefined || limit === null || limit === '') return DEFAULT_LIST_LIMIT;
  const numeric = Number(limit);
  if (!Number.isFinite(numeric)) return DEFAULT_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(numeric)));
}

/**
 * List runs newest-first as API-shaped run objects.
 *
 * @param {number} [limit] 1-200 (default 50).
 * @returns {object[]}
 */
function listRuns(limit) {
  const resolved = resolveListLimit(limit);
  const rows = getDb()
    .prepare('SELECT * FROM runs ORDER BY started_at DESC, id DESC LIMIT ?')
    .all(resolved);
  return rows.map(mapRunRow);
}

/**
 * Fetch every target of a run in position order, joined with its result when
 * present. Pending targets (no result yet) are included with `null` result
 * fields and the `run_sites.status` (`QUEUED` / `RUNNING`).
 *
 * Row shape per docs/INTERNAL_CONTRACT.md: `siteId, position, url, domain,
 * status, resultId, bucket, subLabel, rawResponse, error, testedAt, durationMs,
 * screenshotPath, checkoutScreenshotPath, logPath, domSnapshotPath, manual,
 * screenshotUrl, checkoutScreenshotUrl, logUrl, domUrl, matchedSelectors,
 * responseCandidates`.
 *
 * @param {number} runId
 * @returns {object[]}
 */
function getRunResults(runId, options = {}) {
  const id = parseId(runId);
  if (id === null) return [];
  const light = Boolean(options && options.light);
  const auditColumns = light
    ? ''
    : `,
              r.matched_selectors AS matched_selectors,
              r.response_candidates AS response_candidates`;
  const rows = getDb()
    .prepare(
      `SELECT rs.site_id AS site_id,
              rs.position AS position,
              rs.status AS status,
              s.url AS url,
              s.domain AS domain,
              r.id AS result_id,
              r.bucket AS bucket,
              r.sub_label AS sub_label,
              r.raw_response AS raw_response,
              r.error AS error,
              r.tested_at AS tested_at,
              r.duration_ms AS duration_ms,
              r.screenshot_path AS screenshot_path,
              r.checkout_screenshot_path AS checkout_screenshot_path,
              r.log_path AS log_path,
              r.dom_snapshot_path AS dom_snapshot_path${auditColumns}
       FROM run_sites rs
       JOIN sites s ON s.id = rs.site_id
       LEFT JOIN results r ON r.run_id = rs.run_id AND r.site_id = rs.site_id
       WHERE rs.run_id = ?
       ORDER BY rs.position ASC, rs.site_id ASC`,
    )
    .all(id);
  return rows.map(mapRunResultRow);
}

/**
 * Fetch one result joined with its site/run metadata (used by the artifact
 * endpoints and any single-result view). Returns `null` when the result does not
 * exist.
 *
 * The returned object includes both `id` and `resultId` (the same value),
 * `runId`, `siteId`, `position`, `url`, `domain`, result fields, artifact paths
 * and URLs (`screenshotPath`, `checkoutScreenshotPath`, `logPath`,
 * `domSnapshotPath`, `screenshotUrl`, `checkoutScreenshotUrl`, `logUrl`,
 * `domUrl`), parsed `matchedSelectors` / `responseCandidates`, `manual`, and
 * run metadata (`runStatus`, `runStartedAt`, `runFinishedAt`, `siteStatus`).
 *
 * @param {number} resultId
 * @returns {object | null}
 */
function getResult(resultId) {
  const id = parseId(resultId);
  if (id === null) return null;
  const row = getDb()
    .prepare(
      `SELECT r.id AS id,
              r.run_id AS run_id,
              r.site_id AS site_id,
              r.bucket AS bucket,
              r.sub_label AS sub_label,
              r.raw_response AS raw_response,
              r.screenshot_path AS screenshot_path,
              r.checkout_screenshot_path AS checkout_screenshot_path,
              r.log_path AS log_path,
              r.dom_snapshot_path AS dom_snapshot_path,
              r.tested_at AS tested_at,
              r.duration_ms AS duration_ms,
              r.matched_selectors AS matched_selectors,
              r.response_candidates AS response_candidates,
              r.error AS error,
              rs.position AS position,
              rs.status AS site_status,
              s.url AS url,
              s.domain AS domain,
              runs.status AS run_status,
              runs.started_at AS run_started_at,
              runs.finished_at AS run_finished_at
       FROM results r
       JOIN run_sites rs ON rs.run_id = r.run_id AND rs.site_id = r.site_id
       JOIN sites s ON s.id = r.site_id
       JOIN runs ON runs.id = r.run_id
       WHERE r.id = ?`,
    )
    .get(id);
  if (!row) return null;

  const numericId = Number(row.id);
  const screenshotPath = row.screenshot_path || null;
  const checkoutScreenshotPath = row.checkout_screenshot_path || null;
  const logPath = row.log_path || null;
  const domSnapshotPath = row.dom_snapshot_path || null;
  const urls = buildArtifactUrls(numericId, {
    screenshotPath,
    checkoutScreenshotPath,
    logPath,
    domSnapshotPath,
  });

  return {
    id: numericId,
    resultId: numericId,
    runId: Number(row.run_id),
    siteId: Number(row.site_id),
    position: row.position === null || row.position === undefined ? null : Number(row.position),
    url: row.url,
    domain: row.domain,
    bucket: row.bucket,
    subLabel: row.sub_label,
    rawResponse: row.raw_response === null || row.raw_response === undefined ? '' : row.raw_response,
    error: row.error || null,
    testedAt: row.tested_at || null,
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    screenshotPath,
    checkoutScreenshotPath,
    logPath,
    domSnapshotPath,
    screenshotUrl: urls.screenshotUrl,
    checkoutScreenshotUrl: urls.checkoutScreenshotUrl,
    logUrl: urls.logUrl,
    domUrl: urls.domUrl,
    matchedSelectors: parseJsonList(row.matched_selectors),
    responseCandidates: parseJsonList(row.response_candidates),
    manual: isManual(row.bucket, row.sub_label),
    runStatus: row.run_status || null,
    runStartedAt: row.run_started_at || null,
    runFinishedAt: row.run_finished_at || null,
    siteStatus: row.site_status || null,
  };
}

/**
 * Resolve the `limit` for `getManualQueue` (default 200, clamped to 1-500).
 *
 * @param {unknown} limit
 * @returns {number}
 */
function resolveManualLimit(limit) {
  if (limit === undefined || limit === null || limit === '') return DEFAULT_MANUAL_LIMIT;
  const numeric = Number(limit);
  if (!Number.isFinite(numeric)) return DEFAULT_MANUAL_LIMIT;
  return Math.min(MAX_MANUAL_LIMIT, Math.max(1, Math.trunc(numeric)));
}

function resolveManualOffset(offset) {
  if (offset === undefined || offset === null || offset === '') return 0;
  const numeric = Number(offset);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(1000000, Math.max(0, Math.trunc(numeric)));
}

/**
 * Fetch manual-queue items: results with `bucket = 'ERROR'` and a sub-label in
 * `MANUAL_QUEUE_LABELS`, newest `tested_at` first.
 *
 * Each item: `resultId, runId, siteId, url, domain, bucket, subLabel, reason
 * (= subLabel), rawResponse, testedAt, durationMs, runStartedAt, screenshotUrl,
 * checkoutScreenshotUrl, logUrl, domUrl`.
 *
 * @param {{ runId?: number | string, limit?: number | string, offset?: number | string }} [options]
 * @returns {object[]}
 */
function getManualQueue(options = {}) {
  const input = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const limit = resolveManualLimit(input.limit);
  const offset = resolveManualOffset(input.offset);

  let runFilter = null;
  let where = `r.bucket = 'ERROR' AND r.sub_label IN (${MANUAL_LABELS_SQL})`;
  const params = [...MANUAL_QUEUE_LABELS];

  const hasRunFilter = input.runId !== undefined && input.runId !== null && input.runId !== '';
  if (hasRunFilter) {
    runFilter = parseId(input.runId);
    if (runFilter === null) return [];
    where += ' AND r.run_id = ?';
    params.push(runFilter);
  }
  params.push(limit, offset);

  const rows = getDb()
    .prepare(
      `SELECT r.id AS result_id,
              r.run_id AS run_id,
              r.site_id AS site_id,
              r.bucket AS bucket,
              r.sub_label AS sub_label,
              r.raw_response AS raw_response,
              r.tested_at AS tested_at,
              r.duration_ms AS duration_ms,
              r.screenshot_path AS screenshot_path,
              r.checkout_screenshot_path AS checkout_screenshot_path,
              r.log_path AS log_path,
              r.dom_snapshot_path AS dom_snapshot_path,
              s.url AS url,
              s.domain AS domain,
              runs.started_at AS run_started_at
       FROM results r
       JOIN sites s ON s.id = r.site_id
       JOIN runs ON runs.id = r.run_id
       WHERE ${where}
       ORDER BY r.tested_at DESC, r.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params);

  return rows.map((row) => {
    const resultId = Number(row.result_id);
    const screenshotPath = row.screenshot_path || null;
    const checkoutScreenshotPath = row.checkout_screenshot_path || null;
    const logPath = row.log_path || null;
    const domSnapshotPath = row.dom_snapshot_path || null;
    const urls = buildArtifactUrls(resultId, {
      screenshotPath,
      checkoutScreenshotPath,
      logPath,
      domSnapshotPath,
    });
    return {
      resultId,
      runId: Number(row.run_id),
      siteId: Number(row.site_id),
      url: row.url,
      domain: row.domain,
      bucket: row.bucket,
      subLabel: row.sub_label,
      reason: row.sub_label,
      rawResponse: row.raw_response === null || row.raw_response === undefined ? '' : row.raw_response,
      testedAt: row.tested_at || null,
      durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
      runStartedAt: row.run_started_at || null,
      screenshotUrl: urls.screenshotUrl,
      checkoutScreenshotUrl: urls.checkoutScreenshotUrl,
      logUrl: urls.logUrl,
      domUrl: urls.domUrl,
    };
  });
}

/**
 * Fetch one row per saved result of a run, in target position order, for the
 * CSV / JSON / evidence-ZIP export builders.
 *
 * Every row carries:
 *   - API-style camelCase fields: `resultId, runId, siteId, position, url,
 *     domain, status, bucket, subLabel, rawResponse, error, testedAt,
 *     durationMs, screenshotPath, checkoutScreenshotPath, logPath,
 *     domSnapshotPath, manual`, parsed `matchedSelectors` / `responseCandidates`
 *     arrays, and artifact URLs (`screenshotUrl`, `checkoutScreenshotUrl`,
 *     `logUrl`, `domUrl`);
 *   - raw DB column aliases for CSV/JSON builders: `result_id, run_id, site_id,
 *     sub_label, raw_response, tested_at, duration_ms, screenshot_path,
 *     checkout_screenshot_path, log_path, dom_snapshot_path,
 *     matched_selectors` (JSON text), `response_candidates` (JSON text).
 *
 * Only targets that already have a result are returned (one row per result);
 * pending targets are available via `getRunResults()`.
 *
 * @param {number} runId
 * @returns {object[]}
 */
function getRunExportRows(runId) {
  const id = parseId(runId);
  if (id === null) return [];

  const rows = getDb()
    .prepare(
      `SELECT r.id AS result_id,
              r.run_id AS run_id,
              r.site_id AS site_id,
              rs.position AS position,
              rs.status AS status,
              s.url AS url,
              s.domain AS domain,
              r.bucket AS bucket,
              r.sub_label AS sub_label,
              r.raw_response AS raw_response,
              r.tested_at AS tested_at,
              r.duration_ms AS duration_ms,
              r.screenshot_path AS screenshot_path,
              r.checkout_screenshot_path AS checkout_screenshot_path,
              r.log_path AS log_path,
              r.dom_snapshot_path AS dom_snapshot_path,
              r.matched_selectors AS matched_selectors,
              r.response_candidates AS response_candidates,
              r.error AS error
       FROM results r
       JOIN run_sites rs ON rs.run_id = r.run_id AND rs.site_id = r.site_id
       JOIN sites s ON s.id = r.site_id
       WHERE r.run_id = ?
       ORDER BY rs.position ASC, r.id ASC`,
    )
    .all(id);

  return rows.map((row) => {
    const resultId = Number(row.result_id);
    const resultRunId = Number(row.run_id);
    const siteId = Number(row.site_id);
    const matchedSelectors = parseJsonList(row.matched_selectors);
    const responseCandidates = parseJsonList(row.response_candidates);
    const matchedSelectorsText = JSON.stringify(matchedSelectors);
    const responseCandidatesText = JSON.stringify(responseCandidates);
    const rawResponse = row.raw_response === null || row.raw_response === undefined ? '' : row.raw_response;
    const screenshotPath = row.screenshot_path || null;
    const checkoutScreenshotPath = row.checkout_screenshot_path || null;
    const logPath = row.log_path || null;
    const domSnapshotPath = row.dom_snapshot_path || null;
    const durationMs = row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms);
    const error = row.error || null;
    const urls = buildArtifactUrls(resultId, {
      screenshotPath,
      checkoutScreenshotPath,
      logPath,
      domSnapshotPath,
    });

    return {
      // API-style camelCase fields
      resultId,
      runId: resultRunId,
      siteId,
      position: Number(row.position),
      url: row.url,
      domain: row.domain,
      status: row.status,
      bucket: row.bucket,
      subLabel: row.sub_label,
      rawResponse,
      error,
      testedAt: row.tested_at || null,
      durationMs,
      screenshotPath,
      checkoutScreenshotPath,
      logPath,
      domSnapshotPath,
      manual: isManual(row.bucket, row.sub_label),
      screenshotUrl: urls.screenshotUrl,
      checkoutScreenshotUrl: urls.checkoutScreenshotUrl,
      logUrl: urls.logUrl,
      domUrl: urls.domUrl,
      matchedSelectors,
      responseCandidates,
      // Raw DB column aliases (snake_case) for CSV/JSON builders
      result_id: resultId,
      run_id: resultRunId,
      site_id: siteId,
      sub_label: row.sub_label,
      raw_response: rawResponse,
      tested_at: row.tested_at || null,
      duration_ms: durationMs,
      screenshot_path: screenshotPath,
      checkout_screenshot_path: checkoutScreenshotPath,
      log_path: logPath,
      dom_snapshot_path: domSnapshotPath,
      matched_selectors: matchedSelectorsText,
      response_candidates: responseCandidatesText,
    };
  });
}

module.exports = {
  initDb,
  getDb,
  closeDb,
  createRun,
  markRunRunning,
  markRunSiteRunning,
  saveResult,
  finishRun,
  recoverInterruptedRuns,
  getRun,
  listRuns,
  getRunResults,
  getResult,
  getManualQueue,
  getRunExportRows,
};
