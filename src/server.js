'use strict';

/**
 * Express server + API for the Razorpay International-Block Auditor.
 *
 * Endpoints and payloads are documented in docs/API_CONTRACT.md. The process
 * binds to HOST:PORT (localhost by default); the UI is a single static file.
 * Card data is accepted only by POST /api/runs and is handed directly to the
 * in-memory worker pool; it is never written to disk or logged.
 */

const path = require('node:path');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const express = require('express');

const { loadEnvFile, projectRoot } = require('./env');
loadEnvFile();

const { loadConfig } = require('./config');
const db = require('./db');
const { parseTargets } = require('./urls');
const { validateRunRequest } = require('./validation');
const { createZip, streamZip } = require('./zip');
const { RunManager } = require('./worker');
const { browserAvailable, browserExecutablePath } = require('./session');
const { resolveAuth, authMiddleware, isRailwayEnv, isTruthy } = require('./auth');

const PUBLIC_DIR = path.join(projectRoot, 'public');
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');
const SERVICE_NAME = 'razorpay-international-block-auditor';

function nowIso() {
  return new Date().toISOString();
}

function parsePositiveInt(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1) return null;
  return numeric;
}

function parseNonNegativeInt(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > 1000000) return null;
  return numeric;
}

function safeArtifactPath(artifactsDir, relativePath) {
  if (!relativePath || typeof relativePath !== 'string') return null;
  const root = path.resolve(artifactsDir);
  const absolute = path.resolve(root, relativePath);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) return null;
  return absolute;
}

function safeZipName(prefix, relativePath) {
  if (!relativePath || typeof relativePath !== 'string') return null;
  const clean = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.split('/').some((segment) => segment === '')) return null;
  return `${prefix}/${clean}`;
}

function csvCell(value) {
  let text = value === undefined || value === null ? '' : String(value);
  // CSV formula-injection mitigation for untrusted merchant text. The raw
  // JSON/log exports remain byte-for-byte verbatim.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function buildCsv(runId, rows) {
  const headers = [
    'run_id',
    'site_id',
    'url',
    'domain',
    'bucket',
    'sub_label',
    'raw_response',
    'tested_at',
    'duration_ms',
    'screenshot_path',
    'checkout_screenshot_path',
    'log_path',
    'matched_selectors',
    'error',
  ];
  const lines = [headers.join(',')];
  for (const row of rows) {
    if (!row.resultId) continue;
    const selectors = Array.isArray(row.matchedSelectors)
      ? row.matchedSelectors.map((m) => `${m.field || ''}=${m.selector || ''}`).join('; ')
      : '';
    lines.push(
      [
        csvCell(runId),
        csvCell(row.siteId),
        csvCell(row.url),
        csvCell(row.domain),
        csvCell(row.bucket),
        csvCell(row.subLabel),
        csvCell(row.rawResponse),
        csvCell(row.testedAt),
        csvCell(row.durationMs),
        csvCell(row.screenshotPath || ''),
        csvCell(row.checkoutScreenshotPath || ''),
        csvCell(row.logPath || ''),
        csvCell(selectors),
        csvCell(row.error || ''),
      ].join(',')
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

async function readSessionLog(artifactsDir, logPath) {
  const absolute = safeArtifactPath(artifactsDir, logPath);
  if (!absolute) return null;
  try {
    const text = await fsp.readFile(absolute, 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function publicRow(row) {
  return {
    siteId: row.siteId,
    position: row.position,
    url: row.url,
    domain: row.domain,
    status: row.status,
    resultId: row.resultId,
    bucket: row.bucket,
    subLabel: row.subLabel,
    rawResponse: row.rawResponse,
    error: row.error,
    testedAt: row.testedAt,
    durationMs: row.durationMs,
    screenshotUrl: row.screenshotUrl || null,
    checkoutScreenshotUrl: row.checkoutScreenshotUrl || null,
    logUrl: row.logUrl || null,
    domUrl: row.domUrl || null,
    manual: Boolean(row.manual),
  };
}

async function buildJsonExport({ artifactsDir, runId, includeLogs = true }) {
  const run = db.getRun(runId);
  if (!run) return null;
  const rows = db.getRunResults(runId).filter((row) => row.resultId);
  const results = [];
  for (const row of rows) {
    let sessionLog = null;
    if (includeLogs && row.logPath) sessionLog = await readSessionLog(artifactsDir, row.logPath);
    results.push({
      siteId: row.siteId,
      position: row.position,
      url: row.url,
      domain: row.domain,
      bucket: row.bucket,
      subLabel: row.subLabel,
      rawResponse: row.rawResponse,
      testedAt: row.testedAt,
      durationMs: row.durationMs,
      error: row.error || null,
      screenshotPath: row.screenshotPath || null,
      checkoutScreenshotPath: row.checkoutScreenshotPath || null,
      logPath: row.logPath || null,
      domSnapshotPath: row.domSnapshotPath || null,
      screenshotUrl: row.screenshotUrl || null,
      checkoutScreenshotUrl: row.checkoutScreenshotUrl || null,
      logUrl: row.logUrl || null,
      domUrl: row.domUrl || null,
      manual: Boolean(row.manual),
      matchedSelectors: row.matchedSelectors || [],
      responseCandidates: row.responseCandidates || [],
      sessionLog,
    });
  }
  return {
    generatedAt: nowIso(),
    run,
    summary: {
      total: run.total,
      tested: run.tested,
      bucketA: run.bucketA,
      bucketB: run.bucketB,
      errors: run.errors,
      manual: run.manual,
    },
    results,
  };
}

/**
 * Build the ZIP entry list for a run. Entries are either in-memory data or
 * absolute file paths consumed one at a time by streamZip.
 */
async function buildEvidenceEntries({ artifactsDir, runId, screenshotsOnly = false }) {
  const run = db.getRun(runId);
  if (!run) return null;
  const rows = db.getRunResults(runId).filter((row) => row.resultId);
  const entries = [];
  const names = new Set();
  const missing = [];
  const addFile = (name, relativePath) => {
    if (!name || names.has(name)) return;
    const absolute = safeArtifactPath(artifactsDir, relativePath);
    if (!absolute || !fs.existsSync(absolute)) {
      missing.push(relativePath || name);
      return;
    }
    names.add(name);
    entries.push({ name, path: absolute, mtime: fs.statSync(absolute).mtime });
  };

  for (const row of rows) {
    addFile(safeZipName('screenshots', row.screenshotPath), row.screenshotPath);
    addFile(safeZipName('screenshots', row.checkoutScreenshotPath), row.checkoutScreenshotPath);
    if (!screenshotsOnly) {
      addFile(safeZipName('logs', row.logPath), row.logPath);
      addFile(safeZipName('dom', row.domSnapshotPath), row.domSnapshotPath);
    }
  }

  if (screenshotsOnly) {
    return { run, entries, missing, names: Array.from(names) };
  }

  // Non-screenshot documents are written first in the archive.
  const csv = buildCsv(runId, rows);
  const json = JSON.stringify(
    await buildJsonExport({ artifactsDir, runId, includeLogs: false }),
    null,
    2
  );
  const manifest = {
    generatedAt: nowIso(),
    service: SERVICE_NAME,
    run,
    summary: {
      total: run.total,
      tested: run.tested,
      bucketA: run.bucketA,
      bucketB: run.bucketB,
      errors: run.errors,
      manual: run.manual,
    },
    files: ['manifest.json', 'results.csv', 'results.json', ...Array.from(names)],
    missingArtifacts: missing,
    notes: [
      'results.json in this archive does not embed session logs; they are included under logs/ (and embedded in the standalone JSON export).',
      'Full PANs and inline CVV fields are redacted in evidence. Card data is never stored.',
    ],
  };
  const documents = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    { name: 'results.csv', data: Buffer.from(csv, 'utf8') },
    { name: 'results.json', data: Buffer.from(json, 'utf8') },
  ];
  return { run, entries: [...documents, ...entries], missing, names: manifest.files };
}

function csvDownloadName(runId) {
  return `run-${runId}-results.csv`;
}

function createApp(options = {}) {
  const config = options.config || loadConfig();
  const manager = options.manager || new RunManager({ config });
  const auth = options.auth || resolveAuth(process.env);
  fs.mkdirSync(config.artifactsDir, { recursive: true });
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  db.initDb(config.dbPath);
  try {
    db.recoverInterruptedRuns();
  } catch (err) {
    console.error(`[startup] interrupted-run recovery failed: ${err.message}`);
  }

  const app = express();
  app.disable('x-powered-by');
  app.locals.config = config;
  app.locals.runManager = manager;
  app.locals.auth = auth;

  // Basic hardening; the UI is same-origin and fully inline.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // HTTP Basic auth for container/Railway deployments. `/api/health` stays
  // public for platform healthchecks; every other route (UI, API, exports,
  // artifacts) requires credentials when auth is enabled.
  app.use(authMiddleware(auth));
  app.use(express.json({ limit: '8mb' }));

  app.get('/api/health', (req, res) => {
    const payload = {
      ok: true,
      service: SERVICE_NAME,
      time: nowIso(),
      version: require('../package.json').version,
      browser: {
        available: browserAvailable(),
      },
      activeRuns: manager.activeCount,
    };
    // Keep the public healthcheck minimal when the console is protected.
    if (!auth.enabled) {
      payload.browser.executablePath = browserExecutablePath();
      payload.activeRunIds = manager.activeRunIds();
    }
    res.json(payload);
  });

  app.post('/api/runs', (req, res) => {
    const validation = validateRunRequest(req.body, config);
    if (!validation.ok) {
      return res.status(400).json({
        error: 'Invalid run request.',
        details: validation.errors,
      });
    }
    const value = validation.value;

    let parsed;
    try {
      parsed = parseTargets({
        urlsText: value.urlsText,
        csvText: value.csvText,
        defaultProxy: value.options.proxy,
        maxUrls: config.maxUrls,
      });
    } catch (err) {
      return res.status(400).json({
        error: err && err.message ? err.message : 'Invalid target URLs.',
      });
    }
    if (!parsed.targets.length) {
      return res.status(400).json({
        error: 'No valid target URLs were found.',
        details: parsed.ignored,
      });
    }

    let created;
    try {
      created = db.createRun({
        targets: parsed.targets,
        concurrency: value.options.concurrency,
        captureTimeoutMs: value.options.captureTimeoutMs,
      });
    } catch (err) {
      console.error(`[runs] could not create run: ${err.message}`);
      return res.status(500).json({ error: 'Could not create the run.' });
    }

    const jobs = created.siteIds.map((site, index) => ({
      siteId: site.siteId,
      url: site.url,
      domain: site.domain,
      // Per-target proxy stays in memory only. Never written to SQLite/logs.
      proxy: parsed.targets[index] ? parsed.targets[index].proxy : null,
    }));

    try {
      manager.startRun({
        runId: created.runId,
        jobs,
        card: value.card,
        billing: value.billing,
        concurrency: value.options.concurrency,
        captureTimeoutMs: value.options.captureTimeoutMs,
      });
    } catch (err) {
      console.error(`[runs] could not start run ${created.runId}: ${err.message}`);
      return res.status(500).json({
        error: 'The run was created but could not be started. Restart the server to recover it for manual review.',
        runId: created.runId,
      });
    }

    const run = db.getRun(created.runId);
    return res.status(202).json({
      runId: created.runId,
      total: created.siteIds.length,
      ignored: parsed.ignored,
      run,
    });
  });

  app.get('/api/runs', (req, res) => {
    const rawLimit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) {
      return res.status(400).json({ error: 'limit must be an integer between 1 and 200.' });
    }
    return res.json({ runs: db.listRuns(rawLimit) });
  });

  app.get('/api/runs/:id', (req, res) => {
    const runId = parsePositiveInt(req.params.id, null);
    if (runId === null) return res.status(400).json({ error: 'Invalid run id.' });
    const run = db.getRun(runId);
    if (!run) return res.status(404).json({ error: 'Run not found.' });
    // Live polling only needs the row summary; candidate arrays and matched
    // selectors stay in the detail/export endpoints to keep 800-row polls light.
    const results = db.getRunResults(runId, { light: true }).map(publicRow);
    return res.json({ run, results });
  });

  app.get('/api/runs/:id/export.csv', (req, res) => {
    const runId = parsePositiveInt(req.params.id, null);
    if (runId === null) return res.status(400).json({ error: 'Invalid run id.' });
    const run = db.getRun(runId);
    if (!run) return res.status(404).json({ error: 'Run not found.' });
    const rows = db.getRunResults(runId);
    const csv = buildCsv(runId, rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${csvDownloadName(runId)}"`);
    return res.send(csv);
  });

  app.get('/api/runs/:id/export.json', async (req, res) => {
    const runId = parsePositiveInt(req.params.id, null);
    if (runId === null) return res.status(400).json({ error: 'Invalid run id.' });
    const payload = await buildJsonExport({ artifactsDir: config.artifactsDir, runId, includeLogs: true });
    if (!payload) return res.status(404).json({ error: 'Run not found.' });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="run-${runId}-results.json"`);
    return res.send(JSON.stringify(payload, null, 2));
  });

  app.get('/api/runs/:id/export/screenshots.zip', async (req, res) => {
    const runId = parsePositiveInt(req.params.id, null);
    if (runId === null) return res.status(400).json({ error: 'Invalid run id.' });
    const built = await buildEvidenceEntries({
      artifactsDir: config.artifactsDir,
      runId,
      screenshotsOnly: true,
    });
    if (!built) return res.status(404).json({ error: 'Run not found.' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="run-${runId}-screenshots.zip"`);
    try {
      await streamZip(built.entries, res);
    } catch (err) {
      console.error(`[export] screenshot zip failed for run ${runId}: ${err.message}`);
      if (!res.writableEnded) res.destroy(err);
    }
  });

  app.get('/api/runs/:id/export.zip', async (req, res) => {
    const runId = parsePositiveInt(req.params.id, null);
    if (runId === null) return res.status(400).json({ error: 'Invalid run id.' });
    const built = await buildEvidenceEntries({
      artifactsDir: config.artifactsDir,
      runId,
      screenshotsOnly: false,
    });
    if (!built) return res.status(404).json({ error: 'Run not found.' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="run-${runId}-evidence.zip"`);
    try {
      await streamZip(built.entries, res);
    } catch (err) {
      console.error(`[export] evidence zip failed for run ${runId}: ${err.message}`);
      if (!res.writableEnded) res.destroy(err);
    }
  });

  app.get('/api/results/:id/screenshot', (req, res) => {
    const resultId = parsePositiveInt(req.params.id, null);
    if (resultId === null) return res.status(400).json({ error: 'Invalid result id.' });
    const result = db.getResult(resultId);
    if (!result) return res.status(404).json({ error: 'Result not found.' });
    const kind = String(req.query.kind || '').toLowerCase();
    const relative = kind === 'checkout' ? result.checkoutScreenshotPath : result.screenshotPath;
    const absolute = safeArtifactPath(config.artifactsDir, relative);
    if (!absolute || !fs.existsSync(absolute)) {
      return res.status(404).json({ error: 'Screenshot not available for this result.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(absolute);
  });

  app.get('/api/results/:id/log', async (req, res) => {
    const resultId = parsePositiveInt(req.params.id, null);
    if (resultId === null) return res.status(400).json({ error: 'Invalid result id.' });
    const result = db.getResult(resultId);
    if (!result) return res.status(404).json({ error: 'Result not found.' });
    const absolute = safeArtifactPath(config.artifactsDir, result.logPath);
    if (!absolute || !fs.existsSync(absolute)) {
      return res.status(404).json({ error: 'Session log not available for this result.' });
    }
    let text;
    try {
      text = await fsp.readFile(absolute, 'utf8');
    } catch {
      return res.status(500).json({ error: 'Could not read the session log.' });
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (String(req.query.download || '') === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="result-${resultId}-session.json"`);
    }
    return res.send(text);
  });

  app.get('/api/results/:id/dom', async (req, res) => {
    const resultId = parsePositiveInt(req.params.id, null);
    if (resultId === null) return res.status(400).json({ error: 'Invalid result id.' });
    const result = db.getResult(resultId);
    if (!result) return res.status(404).json({ error: 'Result not found.' });
    const absolute = safeArtifactPath(config.artifactsDir, result.domSnapshotPath);
    if (!absolute || !fs.existsSync(absolute)) {
      return res.status(404).json({ error: 'DOM snapshot not available for this result.' });
    }
    let html;
    try {
      html = await fsp.readFile(absolute, 'utf8');
    } catch {
      return res.status(500).json({ error: 'Could not read the DOM snapshot.' });
    }
    // The snapshot is untrusted merchant HTML. Never let it execute on the
    // app origin: sandbox CSP + download disposition.
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    res.setHeader('Content-Disposition', `attachment; filename="result-${resultId}-dom-snapshot.html"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(html);
  });

  app.get('/api/manual', (req, res) => {
    let runId;
    if (req.query.runId !== undefined) {
      const parsed = parsePositiveInt(req.query.runId, null);
      if (parsed === null) return res.status(400).json({ error: 'runId must be a positive integer.' });
      runId = parsed;
    }
    let limit = 200;
    if (req.query.limit !== undefined) {
      const parsed = parsePositiveInt(req.query.limit, null);
      if (parsed === null || parsed > 500) {
        return res.status(400).json({ error: 'limit must be an integer between 1 and 500.' });
      }
      limit = parsed;
    }
    let offset = 0;
    if (req.query.offset !== undefined) {
      const parsedOffset = parseNonNegativeInt(req.query.offset, 0);
      if (parsedOffset === null) {
        return res.status(400).json({ error: 'offset must be an integer between 0 and 1000000.' });
      }
      offset = parsedOffset;
    }
    return res.json({ items: db.getManualQueue({ runId, limit, offset }) });
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Static UI + hash-route fallback (e.g., /history, /manual, /new).
  app.use(express.static(PUBLIC_DIR, { index: 'index.html', etag: true, maxAge: 0 }));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    if (path.extname(req.path)) return res.status(404).send('Not found');
    return res.sendFile(INDEX_FILE);
  });

  // Error handler: never log request bodies (they may contain card data).
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body is too large.' });
    }
    if (err && err instanceof SyntaxError && err.status === 400) {
      return res.status(400).json({ error: 'Request body must be valid JSON.' });
    }
    const status = err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status >= 500) console.error(`[server] unhandled request error: ${err && err.message ? err.message : 'unknown'}`);
    return res.status(status).json({ error: status >= 500 ? 'Internal server error.' : 'Request failed.' });
  });

  return app;
}

async function startServer(options = {}) {
  const config = options.config || loadConfig();
  const app = createApp({ config, manager: options.manager, auth: options.auth });
  const manager = app.locals.runManager;
  const auth = app.locals.auth;
  const requestedPort = options.port !== undefined ? options.port : config.port;
  const requestedHost = options.host !== undefined ? options.host : config.host;
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(requestedPort, requestedHost, () => resolve(listener));
    listener.on('error', reject);
  });
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : requestedPort;
  const displayHost =
    requestedHost === '0.0.0.0' || requestedHost === '::' || requestedHost === '' ? '127.0.0.1' : requestedHost;
  const url = `http://${displayHost}:${actualPort}`;
  server.__auditor = { manager, config, auth };
  return { server, app, manager, port: actualPort, url, config, auth };
}

async function stopServer(server) {
  if (!server) return;
  const manager = server.__auditor ? server.__auditor.manager : null;
  await new Promise((resolve) => {
    try {
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
  if (manager) {
    try {
      await manager.stop();
    } catch {
      /* ignore */
    }
  }
  try {
    db.closeDb();
  } catch {
    /* ignore */
  }
}

if (require.main === module) {
  startServer()
    .then(({ server, url, port, config, auth }) => {
      console.log(`Razorpay International-Block Auditor listening on ${url} (bind ${config.host}:${port})`);
      console.log(`SQLite database: ${config.dbPath}`);
      console.log(`Audit evidence: ${config.artifactsDir}`);
      console.log(`Chromium: ${browserAvailable() ? 'available' : 'NOT available'} (${browserExecutablePath() || 'no executable'})`);
      if (auth.enabled) {
        console.log(`Basic auth: enabled (user: ${auth.username}).`);
        if (auth.generated) {
          console.log(`Generated operator password for this deployment: ${auth.password}`);
          console.log('Set APP_PASSWORD in the service variables to pin a stable password across restarts.');
        }
      } else if (isTruthy(process.env.ALLOW_PUBLIC_ACCESS)) {
        console.warn('Authentication disabled because ALLOW_PUBLIC_ACCESS=true; protect this URL with your own proxy.');
      } else {
        console.log('Authentication: disabled (local mode). Set APP_PASSWORD to enable Basic auth.');
      }
      if (isRailwayEnv(process.env) && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DB_PATH && !process.env.ARTIFACTS_DIR) {
        console.warn(
          'No Railway volume detected: SQLite and evidence under /data are ephemeral and will be lost on redeploy. Attach a volume mounted at /data.'
        );
      }
      const shutdown = async (signal) => {
        console.log(`\n${signal} received; shutting down.`);
        try {
          await stopServer(server);
        } catch {
          /* ignore */
        }
        process.exit(0);
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error(`Failed to start server: ${err && err.message ? err.message : err}`);
      process.exitCode = 1;
    });
}

module.exports = {
  createApp,
  startServer,
  stopServer,
  buildCsv,
  buildJsonExport,
  buildEvidenceEntries,
  safeArtifactPath,
  SERVICE_NAME,
};
