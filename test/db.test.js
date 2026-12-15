'use strict';

/**
 * Unit tests for src/db.js: SQLite schema, run/site/result lifecycle, counters, manual queue,
 * recovery of interrupted runs, export rows and the "no card/proxy persisted" guarantee.
 *
 * Runs against a throwaway SQLite file and artifacts directory under the OS temp dir.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rzp-db-test-'));
const ARTIFACTS_DIR = path.join(TMP_ROOT, 'artifacts');
const DB_FILE = path.join(TMP_ROOT, 'db', 'audit.sqlite3');
process.env.ARTIFACTS_DIR = ARTIFACTS_DIR;
process.env.DB_PATH = DB_FILE;

const db = require(path.join(__dirname, '..', 'src', 'db.js'));

const RECOVERY_RAW = 'Run interrupted by server restart before this site was tested.';
const RUN_KEYS = [
  'bucketA',
  'bucketB',
  'captureTimeoutMs',
  'concurrency',
  'durationMs',
  'errors',
  'finishedAt',
  'id',
  'isActive',
  'manual',
  'startedAt',
  'status',
  'tested',
  'total',
];

function targets(...hosts) {
  return hosts.map((host) => ({ url: `https://${host}.example`, domain: `${host}.example` }));
}

function save(runId, siteId, overrides) {
  return db.saveResult(
    Object.assign(
      {
        runId,
        siteId,
        bucket: 'B',
        subLabel: 'SUCCESS',
        rawResponse: 'Payment successful',
        testedAt: '2026-12-15T10:00:00.000Z',
        durationMs: 1000,
      },
      overrides || {},
    ),
  );
}

test.before(() => {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  db.initDb(DB_FILE);
});

test.after(() => {
  try {
    db.closeDb();
  } catch {
    /* ignore */
  }
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

/* ========================================================================== */
/* Schema                                                                     */
/* ========================================================================== */

test('initDb creates the documented tables and indexes with WAL/foreign keys enabled', () => {
  const conn = db.getDb();
  const tables = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const expected of ['results', 'run_sites', 'runs', 'sites']) {
    assert.ok(tables.includes(expected), `missing table ${expected}`);
  }
  const indexes = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name);
  assert.ok(indexes.length >= 8, 'expected indexes for runs/sites/run_sites/results');

  assert.equal(conn.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(conn.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(conn.prepare('PRAGMA busy_timeout').get().timeout, 5000);

  // Card/proxy data must have nowhere to live in the schema.
  for (const table of ['runs', 'sites', 'run_sites', 'results']) {
    const columns = conn
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name);
    assert.ok(columns.length > 0, `table ${table} has columns`);
    for (const column of columns) {
      assert.equal(/card|cvv|\bpan\b|proxy|expir/i.test(column), false, `unexpected sensitive column ${table}.${column}`);
    }
  }
});

/* ========================================================================== */
/* Runs, sites and targets                                                    */
/* ========================================================================== */

test('createRun inserts a queued run and ordered targets; getRun returns the API shape', () => {
  const created = db.createRun({ targets: targets('run-a', 'run-b', 'run-c'), concurrency: 3, captureTimeoutMs: 5000 });
  assert.ok(Number.isInteger(created.runId) && created.runId > 0);
  assert.deepEqual(
    created.siteIds.map((s) => [s.url, s.domain]),
    [
      ['https://run-a.example', 'run-a.example'],
      ['https://run-b.example', 'run-b.example'],
      ['https://run-c.example', 'run-c.example'],
    ],
  );
  assert.equal(new Set(created.siteIds.map((s) => s.siteId)).size, 3);

  const run = db.getRun(created.runId);
  assert.deepEqual(Object.keys(run).sort(), RUN_KEYS);
  assert.equal(run.id, created.runId);
  assert.equal(run.status, 'queued');
  assert.equal(run.finishedAt, null);
  assert.equal(run.total, 3);
  assert.equal(run.tested, 0);
  assert.equal(run.bucketA, 0);
  assert.equal(run.bucketB, 0);
  assert.equal(run.errors, 0);
  assert.equal(run.manual, 0);
  assert.equal(run.concurrency, 3);
  assert.equal(run.captureTimeoutMs, 5000);
  assert.equal(run.isActive, true);
  assert.ok(Number.isFinite(run.durationMs) && run.durationMs >= 0);
  assert.ok(!Number.isNaN(Date.parse(run.startedAt)));

  // Every target appears as a pending row, in target order.
  const rows = db.getRunResults(created.runId);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((r) => [r.position, r.url, r.status, r.resultId, r.bucket, r.subLabel, r.manual]),
    [
      [0, 'https://run-a.example', 'QUEUED', null, null, null, false],
      [1, 'https://run-b.example', 'QUEUED', null, null, null, false],
      [2, 'https://run-c.example', 'QUEUED', null, null, null, false],
    ],
  );
  for (const row of rows) {
    assert.equal(row.rawResponse, null);
    assert.equal(row.error, null);
    assert.equal(row.testedAt, null);
    assert.equal(row.durationMs, null);
    assert.equal(row.screenshotUrl, null);
    assert.equal(row.checkoutScreenshotUrl, null);
    assert.equal(row.logUrl, null);
    assert.equal(row.domUrl, null);
    assert.equal(row.matchedSelectors, null);
    assert.equal(row.responseCandidates, null);
  }

  assert.equal(db.getRun(999999), null);
  assert.equal(db.getRun('not-an-id'), null);
  assert.deepEqual(db.getRunResults(999999), []);
});

test('createRun validates targets, rejects duplicates and never persists proxy/card extras', () => {
  assert.throws(() => db.createRun({}), /targets array/);
  assert.throws(() => db.createRun({ targets: 'nope' }), /targets array/);
  assert.throws(() => db.createRun({ targets: [null] }), /must be an object/);
  assert.throws(() => db.createRun({ targets: [{ domain: 'x.example' }] }), /missing a url/);
  assert.throws(() => db.createRun({ targets: [{ url: 'https://x.example', domain: '' }, { url: 'https://x.example', domain: '' }] }), /Duplicate target URL/);

  const created = db.createRun({
    targets: [
      {
        url: 'https://secret-a.example',
        domain: 'secret-a.example',
        proxy: 'http://proxyuser:sup3rsecret@proxy.example:8080',
        card: { number: '4111222233334444', cvv: '777', name: 'Leak Test' },
      },
    ],
    concurrency: 9, // clamps to 5
    captureTimeoutMs: 1, // clamps to 1000
  });
  const run = db.getRun(created.runId);
  assert.equal(run.concurrency, 5);
  assert.equal(run.captureTimeoutMs, 1000);

  // Proxy/card are not in any returned data.
  const serialized = JSON.stringify({ run, rows: db.getRunResults(created.runId), queue: db.getManualQueue() });
  assert.equal(serialized.includes('sup3rsecret'), false);
  assert.equal(serialized.includes('4111222233334444'), false);
  assert.equal(serialized.includes('proxy.example'), false);
  for (const row of db.getRunResults(created.runId)) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'proxy'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'card'), false);
  }
});

test('sites are upserted across runs: site ids stay stable and first_seen is preserved', () => {
  const first = db.createRun({ targets: targets('upsert-a', 'upsert-b') });
  const firstRunRows = db.getRunResults(first.runId);
  const firstSeenBefore = db
    .getDb()
    .prepare('SELECT first_seen FROM sites WHERE url = ?')
    .get('https://upsert-a.example').first_seen;
  assert.ok(firstSeenBefore);
  db.markRunRunning(first.runId);
  save(first.runId, first.siteIds[0].siteId, { bucket: 'A', subLabel: 'INTERNATIONAL_BLOCKED' });
  db.finishRun(first.runId);

  const second = db.createRun({ targets: targets('upsert-a', 'upsert-c') });
  const secondRunRows = db.getRunResults(second.runId);
  assert.equal(second.siteIds[0].siteId, first.siteIds[0].siteId, 'same URL must reuse the site row');
  assert.notEqual(second.siteIds[1].siteId, first.siteIds[1].siteId);

  const site = db.getDb().prepare('SELECT * FROM sites WHERE url = ?').get('https://upsert-a.example');
  assert.equal(site.first_seen, firstSeenBefore, 'first_seen must be preserved');
  assert.equal(site.status, 'QUEUED');
  assert.equal(site.last_run_id, second.runId);
  assert.equal(secondRunRows[0].status, 'QUEUED', 'a new run resets the target status');
  assert.equal(secondRunRows[0].resultId, null);
  assert.equal(first.siteIds[0].siteId, firstRunRows[0].siteId);
  const siteCount = db.getDb().prepare('SELECT COUNT(*) AS n FROM sites WHERE url LIKE ?').get('https://upsert-%').n;
  assert.equal(siteCount, 3, 'upsert-a, upsert-b, upsert-c');
});

test('markRunRunning / markRunSiteRunning move run and target status without creating results', () => {
  const created = db.createRun({ targets: targets('mark-a', 'mark-b') });
  const [siteA, siteB] = created.siteIds;
  const running = db.markRunRunning(created.runId);
  assert.equal(running.status, 'running');
  assert.equal(running.isActive, true);
  assert.equal(running.finishedAt, null);

  assert.equal(db.markRunSiteRunning(created.runId, siteA.siteId), true);
  assert.equal(db.markRunSiteRunning(created.runId, 999999), false);
  const rows = db.getRunResults(created.runId);
  assert.deepEqual(
    rows.map((r) => r.status),
    ['RUNNING', 'QUEUED'],
  );
  assert.equal(db.getDb().prepare('SELECT status FROM sites WHERE id = ?').get(siteA.siteId).status, 'RUNNING');
  assert.equal(db.getDb().prepare('SELECT status FROM run_sites WHERE run_id = ? AND site_id = ?').get(created.runId, siteB.siteId).status, 'QUEUED');
  assert.equal(db.getRun(created.runId).tested, 0);
  assert.equal(db.markRunRunning(999999), null);
});

/* ========================================================================== */
/* Results, counters and artifacts                                            */
/* ========================================================================== */

test('saveResult persists rows, artifact URLs, selectors/candidates and refreshes run counters', () => {
  const created = db.createRun({ targets: targets('save-a', 'save-b', 'save-c', 'save-d') });
  db.markRunRunning(created.runId);
  const [a, b, c, d] = created.siteIds;

  const shot = 'run-' + created.runId + '/site-' + a.siteId + '/screenshot.png';
  const checkout = 'run-' + created.runId + '/site-' + a.siteId + '/checkout.png';
  const log = 'run-' + created.runId + '/site-' + a.siteId + '/session.json';
  const dom = 'run-' + created.runId + '/site-' + a.siteId + '/dom-snapshot.html';

  const rA = save(created.runId, a.siteId, {
    bucket: 'A',
    subLabel: 'INTERNATIONAL_BLOCKED',
    rawResponse: 'International cards are not supported',
    screenshotPath: shot,
    checkoutScreenshotPath: checkout,
    logPath: log,
    domSnapshotPath: dom,
    testedAt: '2026-12-15T10:00:01.000Z',
    durationMs: 1234,
    matchedSelectors: [
      { field: 'card.number', selector: 'input[name="card.number"]' },
      { field: 'card.expiry', selector: 'input[name="card.expiry"]' },
    ],
    responseCandidates: [{ text: 'International cards are not supported', source: 'razorpay-frame' }],
    error: null,
  });
  const rB = save(created.runId, b.siteId, {
    bucket: 'B',
    subLabel: 'SUCCESS',
    rawResponse: 'Payment successful. Thank you for your payment.',
    testedAt: '2026-12-15T10:00:02.000Z',
    durationMs: 900,
    error: '',
  });
  const rC = save(created.runId, c.siteId, {
    bucket: 'ERROR',
    subLabel: 'OTP_REQUIRED',
    rawResponse: 'Enter OTP sent to your mobile number',
    logPath: 'run-' + created.runId + '/site-' + c.siteId + '/session.json',
    domSnapshotPath: 'run-' + created.runId + '/site-' + c.siteId + '/dom-snapshot.html',
    testedAt: '2026-12-15T10:00:03.000Z',
    durationMs: 2200,
    error: 'OTP verification prompt detected',
  });
  const rD = save(created.runId, d.siteId, {
    bucket: 'B',
    subLabel: 'DECLINED',
    rawResponse: 'Your card was declined',
    testedAt: '2026-12-15T10:00:04.000Z',
    durationMs: 800,
  });

  for (const saved of [rA, rB, rC, rD]) {
    assert.ok(Number.isInteger(saved.resultId) && saved.resultId > 0);
  }
  assert.equal(new Set([rA.resultId, rB.resultId, rC.resultId, rD.resultId]).size, 4);

  const run = db.getRun(created.runId);
  assert.equal(run.status, 'running', 'saveResult does not finish the run');
  assert.equal(run.total, 4);
  assert.equal(run.tested, 4);
  assert.equal(run.bucketA, 1);
  assert.equal(run.bucketB, 2);
  assert.equal(run.errors, 1);
  assert.equal(run.manual, 1, 'only ERROR/OTP_REQUIRED is manual');

  const rows = db.getRunResults(created.runId);
  assert.deepEqual(
    rows.map((r) => [r.siteId, r.position, r.status, r.bucket, r.subLabel, r.manual]),
    [
      [a.siteId, 0, 'DONE', 'A', 'INTERNATIONAL_BLOCKED', false],
      [b.siteId, 1, 'DONE', 'B', 'SUCCESS', false],
      [c.siteId, 2, 'ERROR', 'ERROR', 'OTP_REQUIRED', true],
      [d.siteId, 3, 'DONE', 'B', 'DECLINED', false],
    ],
  );

  const rowA = rows[0];
  assert.equal(rowA.resultId, rA.resultId);
  assert.equal(rowA.rawResponse, 'International cards are not supported');
  assert.equal(rowA.testedAt, '2026-12-15T10:00:01.000Z');
  assert.equal(rowA.durationMs, 1234);
  assert.equal(rowA.error, null);
  assert.equal(rowA.screenshotPath, shot);
  assert.equal(rowA.checkoutScreenshotPath, checkout);
  assert.equal(rowA.logPath, log);
  assert.equal(rowA.domSnapshotPath, dom);
  assert.equal(rowA.screenshotUrl, `/api/results/${rA.resultId}/screenshot`);
  assert.equal(rowA.checkoutScreenshotUrl, `/api/results/${rA.resultId}/screenshot?kind=checkout`);
  assert.equal(rowA.logUrl, `/api/results/${rA.resultId}/log`);
  assert.equal(rowA.domUrl, `/api/results/${rA.resultId}/dom`);
  assert.deepEqual(rowA.matchedSelectors.map((m) => m.field), ['card.number', 'card.expiry']);
  assert.deepEqual(rowA.responseCandidates, [{ text: 'International cards are not supported', source: 'razorpay-frame' }]);

  const rowB = rows[1];
  assert.equal(rowB.error, null, 'empty error string becomes null');
  assert.equal(rowB.screenshotUrl, null);
  assert.equal(rowB.checkoutScreenshotUrl, null);
  assert.equal(rowB.logUrl, null);
  assert.equal(rowB.domUrl, null);
  assert.deepEqual(rowB.matchedSelectors, []);
  assert.deepEqual(rowB.responseCandidates, []);

  const rowC = rows[2];
  assert.equal(rowC.error, 'OTP verification prompt detected');
  assert.equal(rowC.screenshotUrl, null);
  assert.equal(rowC.logUrl, `/api/results/${rC.resultId}/log`);
  assert.equal(rowC.domUrl, `/api/results/${rC.resultId}/dom`);

  // A non-manual ERROR label stays out of the manual queue.
  const created2 = db.createRun({ targets: targets('save-e', 'save-f') });
  db.markRunRunning(created2.runId);
  save(created2.runId, created2.siteIds[0].siteId, { bucket: 'ERROR', subLabel: 'OTHER', rawResponse: 'odd error' });
  save(created2.runId, created2.siteIds[1].siteId, { bucket: 'B', subLabel: 'OTP_REQUIRED', rawResponse: 'not an error bucket' });
  const run2 = db.getRun(created2.runId);
  assert.equal(run2.errors, 1);
  assert.equal(run2.manual, 0, 'manual requires bucket ERROR and a manual-queue label');
  const rows2 = db.getRunResults(created2.runId);
  assert.equal(rows2[0].manual, false);
  assert.equal(rows2[1].manual, false);
});

test('saveResult upserts by (run, site): result ids stay stable and counters follow the new bucket', () => {
  const created = db.createRun({ targets: targets('upsert-res-a', 'upsert-res-b') });
  db.markRunRunning(created.runId);
  const [a, b] = created.siteIds;
  const first = save(created.runId, a.siteId, {
    bucket: 'A',
    subLabel: 'INTERNATIONAL_BLOCKED',
    rawResponse: 'first attempt',
    matchedSelectors: [{ field: 'card.number', selector: 'x' }],
  });
  save(created.runId, b.siteId, { bucket: 'B', subLabel: 'SUCCESS' });
  let run = db.getRun(created.runId);
  assert.equal(run.tested, 2);
  assert.equal(run.bucketA, 1);
  assert.equal(run.bucketB, 1);

  const second = save(created.runId, a.siteId, {
    bucket: 'B',
    subLabel: 'DECLINED',
    rawResponse: 'second attempt',
    testedAt: '2026-12-15T10:05:00.000Z',
    durationMs: 50,
  });
  assert.equal(second.resultId, first.resultId, 'result id must be stable across upserts');
  run = db.getRun(created.runId);
  assert.equal(run.tested, 2, 'upsert must not double-count');
  assert.equal(run.bucketA, 0);
  assert.equal(run.bucketB, 2);
  assert.equal(run.errors, 0);

  const rows = db.getRunResults(created.runId);
  assert.equal(rows[0].resultId, first.resultId);
  assert.equal(rows[0].bucket, 'B');
  assert.equal(rows[0].subLabel, 'DECLINED');
  assert.equal(rows[0].rawResponse, 'second attempt');
  assert.equal(rows[0].status, 'DONE');
  assert.deepEqual(rows[0].matchedSelectors, [], 'upsert replaces selector metadata');
  assert.equal(db.getDb().prepare('SELECT COUNT(*) AS n FROM results WHERE run_id = ?').get(created.runId).n, 2);
});

test('saveResult rejects invalid buckets, unknown targets and malformed input', () => {
  const created = db.createRun({ targets: targets('bad-res') });
  const siteId = created.siteIds[0].siteId;
  assert.throws(() => save(created.runId, siteId, { bucket: 'C' }), /bucket must be "A", "B", or "ERROR"/);
  assert.throws(() => save(created.runId, siteId, { bucket: '' }), /bucket must be/);
  assert.throws(() => save(created.runId, 999999, {}), /does not include site/);
  assert.throws(() => save(999999, siteId, {}), /does not include site/);
  assert.throws(() => db.saveResult(null), /requires a result object/);
  assert.throws(() => db.saveResult({ bucket: 'A', subLabel: 'X' }), /numeric runId/);
  assert.throws(() => db.saveResult({ runId: created.runId, bucket: 'A', subLabel: 'X' }), /numeric siteId/);
  assert.equal(db.getRunResults(created.runId)[0].resultId, null, 'failed saves must not create rows');
});

test('artifact paths are normalised relative to ARTIFACTS_DIR and cannot escape it', () => {
  const created = db.createRun({ targets: targets('paths-a') });
  const siteId = created.siteIds[0].siteId;
  const absInside = path.join(ARTIFACTS_DIR, 'run-9', 'site-1', 'screenshot.png');
  const absOutside = path.join(TMP_ROOT, 'outside', 'log.json');
  const saved = save(created.runId, siteId, {
    screenshotPath: absInside,
    checkoutScreenshotPath: 'run-9\\site-1\\checkout.png',
    logPath: '../escape/session.json',
    domSnapshotPath: absOutside,
  });
  const result = db.getResult(saved.resultId);
  assert.equal(result.screenshotPath, 'run-9/site-1/screenshot.png');
  assert.equal(result.checkoutScreenshotPath, 'run-9/site-1/checkout.png');
  assert.equal(result.logPath, null, 'a ".." escape must be dropped');
  assert.equal(result.domSnapshotPath, absOutside.replace(/\\/g, '/'), 'absolute paths outside artifacts are kept but sanitised');
  assert.equal(result.screenshotUrl, `/api/results/${saved.resultId}/screenshot`);
  assert.equal(result.checkoutScreenshotUrl, `/api/results/${saved.resultId}/screenshot?kind=checkout`);
  assert.equal(result.logUrl, null);
  assert.equal(result.domUrl, `/api/results/${saved.resultId}/dom`);

  const row = db.getRunResults(created.runId)[0];
  assert.equal(row.screenshotPath, 'run-9/site-1/screenshot.png');
  assert.equal(row.logPath, null);
});

test('finishRun sets completed/interrupted status, preserves the first finished_at, and refreshes counts', () => {
  const created = db.createRun({ targets: targets('finish-a') });
  db.markRunRunning(created.runId);
  save(created.runId, created.siteIds[0].siteId, { bucket: 'B', subLabel: 'SUCCESS' });
  const finished = db.finishRun(created.runId);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.isActive, false);
  assert.ok(finished.finishedAt);
  assert.equal(finished.tested, 1);
  assert.equal(finished.bucketB, 1);
  assert.ok(Number.isFinite(finished.durationMs) && finished.durationMs >= 0);

  const again = db.finishRun(created.runId, 'interrupted');
  assert.equal(again.status, 'interrupted');
  assert.equal(again.finishedAt, finished.finishedAt, 'first finished_at must be preserved');
  assert.equal(db.finishRun(999999), null);
});

/* ========================================================================== */
/* Queries: getResult, manual queue, export rows                              */
/* ========================================================================== */

test('getResult joins run/site metadata and returns null for unknown ids', () => {
  const created = db.createRun({ targets: targets('getres-a') });
  db.markRunRunning(created.runId);
  const siteId = created.siteIds[0].siteId;
  const saved = save(created.runId, siteId, {
    bucket: 'B',
    subLabel: 'INSUFFICIENT_FUNDS',
    rawResponse: 'Your card was declined due to insufficient funds',
    testedAt: '2026-12-15T10:10:00.000Z',
    durationMs: 1500,
    matchedSelectors: [{ field: 'card.cvv', selector: 'input[name="card.cvv"]' }],
    responseCandidates: [{ text: 'Your card was declined due to insufficient funds', source: 'razorpay-frame' }],
  });
  const result = db.getResult(saved.resultId);
  assert.equal(result.id, saved.resultId);
  assert.equal(result.resultId, saved.resultId);
  assert.equal(result.runId, created.runId);
  assert.equal(result.siteId, siteId);
  assert.equal(result.position, 0);
  assert.equal(result.url, 'https://getres-a.example');
  assert.equal(result.domain, 'getres-a.example');
  assert.equal(result.bucket, 'B');
  assert.equal(result.subLabel, 'INSUFFICIENT_FUNDS');
  assert.equal(result.rawResponse, 'Your card was declined due to insufficient funds');
  assert.equal(result.error, null);
  assert.equal(result.manual, false);
  assert.equal(result.runStatus, 'running');
  assert.ok(result.runStartedAt);
  assert.equal(result.runFinishedAt, null);
  assert.equal(result.siteStatus, 'DONE');
  assert.deepEqual(result.matchedSelectors, [{ field: 'card.cvv', selector: 'input[name="card.cvv"]' }]);
  assert.equal(result.responseCandidates.length, 1);
  assert.equal(result.screenshotPath, null);
  assert.equal(db.getResult(999999), null);
  assert.equal(db.getResult('nope'), null);
  db.finishRun(created.runId);
  assert.equal(db.getResult(saved.resultId).runStatus, 'completed');
});

test('getManualQueue returns only manual ERROR labels, newest first, with run/artifact context', () => {
  const created = db.createRun({ targets: targets('man-1', 'man-2', 'man-3', 'man-4', 'man-5', 'man-6', 'man-7', 'man-8') });
  db.markRunRunning(created.runId);
  const ids = created.siteIds.map((s) => s.siteId);
  const labelRows = [
    ['OTP_REQUIRED', '2026-12-15T10:00:05.000Z'],
    ['LOGIN_REQUIRED', '2026-12-15T10:00:04.000Z'],
    ['RAZORPAY_NOT_FOUND', '2026-12-15T10:00:03.000Z'],
    ['TIMEOUT', '2026-12-15T10:00:02.000Z'],
    ['MANUAL_REQUIRED', '2026-12-15T10:00:01.000Z'],
  ];
  labelRows.forEach(([subLabel, testedAt], index) => {
    save(created.runId, ids[index], {
      bucket: 'ERROR',
      subLabel,
      rawResponse: `raw ${subLabel}`,
      testedAt,
      durationMs: 100 + index,
      logPath: `run-${created.runId}/site-${ids[index]}/session.json`,
      domSnapshotPath: `run-${created.runId}/site-${ids[index]}/dom-snapshot.html`,
      screenshotPath: `run-${created.runId}/site-${ids[index]}/screenshot.png`,
      checkoutScreenshotPath: `run-${created.runId}/site-${ids[index]}/checkout.png`,
      error: `reason ${subLabel}`,
    });
  });
  // Non-manual rows mixed into the same run.
  save(created.runId, ids[5], { bucket: 'B', subLabel: 'DECLINED', rawResponse: 'declined', testedAt: '2026-12-15T10:00:06.000Z' });
  save(created.runId, ids[6], { bucket: 'ERROR', subLabel: 'OTHER', rawResponse: 'other error', testedAt: '2026-12-15T10:00:07.000Z' });
  save(created.runId, ids[7], { bucket: 'ERROR', subLabel: '3DS_REQUIRED', rawResponse: '3ds', testedAt: '2026-12-15T10:00:08.000Z' });
  db.finishRun(created.runId);

  const queue = db.getManualQueue({ runId: created.runId });
  assert.equal(queue.length, 5);
  assert.deepEqual(
    queue.map((item) => item.subLabel),
    ['OTP_REQUIRED', 'LOGIN_REQUIRED', 'RAZORPAY_NOT_FOUND', 'TIMEOUT', 'MANUAL_REQUIRED'],
    'newest testedAt first; only the five manual-queue labels',
  );
  const first = queue[0];
  assert.deepEqual(Object.keys(first).sort(), [
    'bucket',
    'checkoutScreenshotUrl',
    'domUrl',
    'domain',
    'durationMs',
    'logUrl',
    'rawResponse',
    'reason',
    'resultId',
    'runId',
    'runStartedAt',
    'screenshotUrl',
    'siteId',
    'subLabel',
    'testedAt',
    'url',
  ]);
  assert.equal(first.runId, created.runId);
  assert.equal(first.url, 'https://man-1.example');
  assert.equal(first.domain, 'man-1.example');
  assert.equal(first.bucket, 'ERROR');
  assert.equal(first.reason, first.subLabel);
  assert.equal(first.rawResponse, 'raw OTP_REQUIRED');
  assert.equal(first.testedAt, '2026-12-15T10:00:05.000Z');
  assert.equal(first.durationMs, 100);
  assert.ok(first.runStartedAt);
  assert.match(first.screenshotUrl, /^\/api\/results\/\d+\/screenshot$/);
  assert.match(first.checkoutScreenshotUrl, /^\/api\/results\/\d+\/screenshot\?kind=checkout$/);
  assert.match(first.logUrl, /^\/api\/results\/\d+\/log$/);
  assert.match(first.domUrl, /^\/api\/results\/\d+\/dom$/);

  // runId filter
  const other = db.createRun({ targets: targets('man-other') });
  db.markRunRunning(other.runId);
  save(other.runId, other.siteIds[0].siteId, {
    bucket: 'ERROR',
    subLabel: 'OTP_REQUIRED',
    rawResponse: 'other run otp',
    testedAt: '2026-12-15T11:00:00.000Z',
  });
  db.finishRun(other.runId);
  const all = db.getManualQueue({ limit: 500 });
  assert.ok(all.length >= 6);
  assert.equal(all[0].runId, other.runId, 'newest item across runs comes first');
  assert.equal(all[0].rawResponse, 'other run otp');
  assert.ok(
    all.findIndex((item) => item.runId === other.runId) < all.findIndex((item) => item.runId === created.runId),
    'the 11:00 item sorts before the 10:00 items across runs',
  );
  const filtered = db.getManualQueue({ runId: other.runId });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].runId, other.runId);
  assert.equal(db.getManualQueue({ runId: 'nope' }).length, 0);
  assert.equal(db.getManualQueue({ runId: 999999 }).length, 0);

  // limits
  assert.equal(db.getManualQueue({ limit: 2 }).length, 2);
  assert.equal(db.getManualQueue({ limit: 2 })[0].runId, other.runId);
  assert.ok(db.getManualQueue({ limit: 9999 }).length >= 6, 'large limits are clamped, not rejected');
  assert.equal(db.getManualQueue({ runId: created.runId, limit: 3 }).length, 3);
  const limited = db.getManualQueue({ runId: created.runId, limit: 3 });
  assert.deepEqual(limited.map((i) => i.subLabel), ['OTP_REQUIRED', 'LOGIN_REQUIRED', 'RAZORPAY_NOT_FOUND']);
});

test('getRunExportRows returns saved results in position order with parsed and raw export fields', () => {
  const created = db.createRun({ targets: targets('exp-a', 'exp-b', 'exp-c') });
  db.markRunRunning(created.runId);
  const [a, b, c] = created.siteIds;
  save(created.runId, a.siteId, {
    bucket: 'A',
    subLabel: 'INTERNATIONAL_BLOCKED',
    rawResponse: 'International cards are not supported',
    testedAt: '2026-12-15T12:00:01.000Z',
    durationMs: 111,
    screenshotPath: `run-${created.runId}/site-${a.siteId}/screenshot.png`,
    logPath: `run-${created.runId}/site-${a.siteId}/session.json`,
    matchedSelectors: [{ field: 'card.number', selector: 'input[name="card.number"]' }],
    responseCandidates: [{ text: 'International cards are not supported', source: 'razorpay-frame' }],
  });
  save(created.runId, c.siteId, {
    bucket: 'ERROR',
    subLabel: 'LOGIN_REQUIRED',
    rawResponse: 'Login wall detected',
    testedAt: '2026-12-15T12:00:03.000Z',
    durationMs: 333,
    error: 'login wall',
  });
  // b intentionally has no result yet (pending target).

  const rows = db.getRunExportRows(created.runId);
  assert.equal(rows.length, 2, 'only saved results are exported');
  assert.deepEqual(
    rows.map((r) => [r.position, r.siteId, r.subLabel, r.manual]),
    [
      [0, a.siteId, 'INTERNATIONAL_BLOCKED', false],
      [2, c.siteId, 'LOGIN_REQUIRED', true],
    ],
  );

  const rowA = rows[0];
  for (const key of ['resultId', 'runId', 'siteId', 'position', 'url', 'domain', 'status', 'bucket', 'subLabel', 'rawResponse', 'error', 'testedAt', 'durationMs', 'screenshotPath', 'checkoutScreenshotPath', 'logPath', 'domSnapshotPath', 'manual', 'screenshotUrl', 'checkoutScreenshotUrl', 'logUrl', 'domUrl', 'matchedSelectors', 'responseCandidates']) {
    assert.ok(Object.prototype.hasOwnProperty.call(rowA, key), `missing camelCase export field ${key}`);
  }
  for (const key of ['result_id', 'run_id', 'site_id', 'sub_label', 'raw_response', 'tested_at', 'duration_ms', 'screenshot_path', 'checkout_screenshot_path', 'log_path', 'dom_snapshot_path', 'matched_selectors', 'response_candidates']) {
    assert.ok(Object.prototype.hasOwnProperty.call(rowA, key), `missing snake_case export field ${key}`);
  }
  assert.equal(rowA.resultId, rowA.result_id);
  assert.equal(rowA.siteId, rowA.site_id);
  assert.equal(rowA.subLabel, rowA.sub_label);
  assert.equal(rowA.status, 'DONE');
  assert.deepEqual(rowA.matchedSelectors, [{ field: 'card.number', selector: 'input[name="card.number"]' }]);
  assert.deepEqual(JSON.parse(rowA.matched_selectors), rowA.matchedSelectors);
  assert.deepEqual(JSON.parse(rowA.response_candidates), rowA.responseCandidates);
  assert.equal(rowA.raw_response, rowA.rawResponse);
  assert.equal(rowA.screenshot_path, rowA.screenshotPath);
  assert.equal(rowA.screenshotUrl, `/api/results/${rowA.resultId}/screenshot`);
  assert.equal(rowA.checkoutScreenshotUrl, null);
  assert.equal(rowA.logUrl, `/api/results/${rowA.resultId}/log`);

  const rowC = rows[1];
  assert.equal(rowC.status, 'ERROR');
  assert.equal(rowC.manual, true);
  assert.equal(rowC.error, 'login wall');
  assert.deepEqual(JSON.parse(rowC.matched_selectors), []);
  assert.deepEqual(JSON.parse(rowC.response_candidates), []);

  assert.deepEqual(db.getRunExportRows(999999), []);
});

/* ========================================================================== */
/* Recovery                                                                   */
/* ========================================================================== */

test('recoverInterruptedRuns converts unfinished targets of active runs to ERROR/MANUAL_REQUIRED', () => {
  // Settle any runs left active by earlier tests so this test only observes its own runs.
  db.recoverInterruptedRuns();

  // Run 1: running, one completed result, one RUNNING target, one QUEUED target.
  const run1 = db.createRun({ targets: targets('rec-1', 'rec-2', 'rec-3') });
  db.markRunRunning(run1.runId);
  const [s1, s2, s3] = run1.siteIds;
  save(run1.runId, s1.siteId, {
    bucket: 'B',
    subLabel: 'SUCCESS',
    rawResponse: 'Payment successful',
    testedAt: '2026-12-15T09:00:00.000Z',
    durationMs: 500,
  });
  db.markRunSiteRunning(run1.runId, s2.siteId);

  // Run 2: queued (never started).
  const run2 = db.createRun({ targets: targets('rec-4', 'rec-5') });

  // Run 3: already finished — must not be touched.
  const run3 = db.createRun({ targets: targets('rec-6') });
  db.markRunRunning(run3.runId);
  save(run3.runId, run3.siteIds[0].siteId, { bucket: 'A', subLabel: 'INTERNATIONAL_BLOCKED' });
  db.finishRun(run3.runId);

  const recovered = db.recoverInterruptedRuns();
  assert.deepEqual(recovered.runIds, [run1.runId, run2.runId]);
  assert.equal(recovered.recoveredRuns, 2);
  assert.equal(recovered.recoveredSites, 2 + 2, 'two unfinished targets in run 1 plus both targets in run 2');

  // Run 1: interrupted, 1 success + 2 recovered manual errors.
  const r1 = db.getRun(run1.runId);
  assert.equal(r1.status, 'interrupted');
  assert.equal(r1.isActive, false);
  assert.ok(r1.finishedAt);
  assert.equal(r1.total, 3);
  assert.equal(r1.tested, 3);
  assert.equal(r1.bucketA, 0);
  assert.equal(r1.bucketB, 1);
  assert.equal(r1.errors, 2);
  assert.equal(r1.manual, 2);

  const rows1 = db.getRunResults(run1.runId);
  assert.equal(rows1[0].bucket, 'B');
  assert.equal(rows1[0].subLabel, 'SUCCESS');
  assert.equal(rows1[0].rawResponse, 'Payment successful');
  assert.equal(rows1[0].status, 'DONE');
  for (const index of [1, 2]) {
    const row = rows1[index];
    assert.equal(row.status, 'ERROR');
    assert.equal(row.bucket, 'ERROR');
    assert.equal(row.subLabel, 'MANUAL_REQUIRED');
    assert.equal(row.rawResponse, RECOVERY_RAW);
    assert.equal(row.manual, true);
    assert.equal(row.error, null);
    assert.equal(row.screenshotUrl, null);
    assert.equal(row.logUrl, null);
    assert.equal(row.domUrl, null);
    assert.equal(row.durationMs, null);
    assert.ok(row.resultId);
  }

  // Run 2: queued -> interrupted, both targets recovered.
  const r2 = db.getRun(run2.runId);
  assert.equal(r2.status, 'interrupted');
  assert.equal(r2.tested, 2);
  assert.equal(r2.errors, 2);
  assert.equal(r2.manual, 2);
  for (const row of db.getRunResults(run2.runId)) {
    assert.equal(row.bucket, 'ERROR');
    assert.equal(row.subLabel, 'MANUAL_REQUIRED');
    assert.equal(row.rawResponse, RECOVERY_RAW);
    assert.equal(row.manual, true);
  }

  // Run 3 untouched.
  const r3 = db.getRun(run3.runId);
  assert.equal(r3.status, 'completed');
  assert.equal(r3.bucketA, 1);
  assert.equal(r3.errors, 0);
  assert.equal(db.getRunResults(run3.runId)[0].subLabel, 'INTERNATIONAL_BLOCKED');

  // Recovered items surface in the manual queue.
  const queue = db.getManualQueue({ runId: run1.runId });
  assert.equal(queue.length, 2);
  assert.ok(queue.every((item) => item.subLabel === 'MANUAL_REQUIRED' && item.reason === 'MANUAL_REQUIRED'));
  assert.ok(queue.every((item) => item.rawResponse === RECOVERY_RAW));

  // Idempotent.
  assert.deepEqual(db.recoverInterruptedRuns(), { recoveredRuns: 0, recoveredSites: 0, runIds: [] });
  assert.equal(db.getRun(run1.runId).errors, 2);
  assert.equal(db.getRun(run2.runId).tested, 2);
});

test('recoverInterruptedRuns finalises a running run whose targets all have results', () => {
  const run = db.createRun({ targets: targets('rec-done-a', 'rec-done-b') });
  db.markRunRunning(run.runId);
  save(run.runId, run.siteIds[0].siteId, { bucket: 'B', subLabel: 'SUCCESS' });
  save(run.runId, run.siteIds[1].siteId, { bucket: 'B', subLabel: 'DECLINED' });
  const result = db.recoverInterruptedRuns();
  assert.ok(result.runIds.includes(run.runId));
  assert.equal(result.recoveredSites, 0);
  const recovered = db.getRun(run.runId);
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.tested, 2);
  assert.equal(recovered.bucketB, 2);
  assert.equal(recovered.errors, 0);
  assert.ok(recovered.finishedAt);
});

/* ========================================================================== */
/* listRuns and sensitive-data guarantees                                     */
/* ========================================================================== */

test('listRuns returns newest-first API-shaped runs and clamps its limit', () => {
  const a = db.createRun({ targets: targets('list-a') });
  const b = db.createRun({ targets: targets('list-b') });
  const c = db.createRun({ targets: targets('list-c') });
  db.finishRun(b.runId);
  db.finishRun(c.runId);

  const all = db.listRuns();
  assert.ok(all.length >= 3);
  const ids = all.map((r) => r.id);
  assert.ok(ids.indexOf(c.runId) < ids.indexOf(b.runId), 'c (newer) before b');
  assert.ok(ids.indexOf(b.runId) < ids.indexOf(a.runId), 'b before a (a is older)');
  for (const run of all) {
    assert.deepEqual(Object.keys(run).sort(), RUN_KEYS);
  }
  const top2 = db.listRuns(2);
  assert.equal(top2.length, 2);
  assert.equal(top2[0].id, c.runId);
  assert.equal(top2[1].id, b.runId);
  assert.equal(db.listRuns(0).length, 1, 'limit clamps to 1');
  assert.equal(db.listRuns(-5).length, 1);
  assert.equal(db.listRuns('abc').length, Math.min(50, all.length), 'invalid limit falls back to 50');
  const capped = db.listRuns(9999);
  assert.equal(capped.length, Math.min(200, all.length));
  // Newest run reflects finished state.
  assert.equal(db.listRuns(1)[0].status, 'completed');
});

test('card and proxy data cannot be persisted: DB files contain no PAN/CVV/proxy credentials', () => {
  const pan = '4111222233334444';
  const secret = 'sup3rsecretproxy';
  const created = db.createRun({
    targets: [
      {
        url: 'https://leak-check.example',
        domain: 'leak-check.example',
        proxy: `http://user:${secret}@proxy.example:8080`,
        card: { number: pan, cvv: '777', name: 'Leak Check' },
      },
    ],
  });
  db.markRunRunning(created.runId);
  save(created.runId, created.siteIds[0].siteId, {
    bucket: 'B',
    subLabel: 'SUCCESS',
    rawResponse: 'Payment successful. Thank you for your payment.',
  });
  db.finishRun(created.runId);

  // Flush WAL and scan every file the DB layer wrote.
  const conn = db.getDb();
  try {
    conn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* ignore */
  }
  const dbFiles = fs.readdirSync(path.dirname(DB_FILE)).filter((name) => name.startsWith(path.basename(DB_FILE)));
  assert.ok(dbFiles.length >= 1, 'database file must exist');
  for (const file of dbFiles) {
    const bytes = fs.readFileSync(path.join(path.dirname(DB_FILE), file));
    for (const needle of [pan, secret, 'sup3rsecret', 'http://user:']) {
      assert.equal(bytes.includes(Buffer.from(needle, 'utf8')), false, `${file} must not contain ${needle}`);
    }
  }

  // Full dump of all API-visible data is clean too.
  const dump = JSON.stringify({
    runs: db.listRuns(200),
    results: db.getRunResults(created.runId),
    manual: db.getManualQueue({ limit: 500 }),
    exportRows: db.getRunExportRows(created.runId),
  });
  assert.equal(dump.includes(pan), false);
  assert.equal(dump.includes(secret), false);
  assert.equal(dump.includes('proxy.example'), false);
});

test('getDb throws before initDb and initDb can reopen an existing database', () => {
  db.closeDb();
  assert.throws(() => db.getDb(), /not initialised/);
  db.closeDb(); // idempotent
  const reopened = db.initDb(DB_FILE);
  assert.ok(reopened);
  const runs = db.listRuns(5);
  assert.ok(Array.isArray(runs));
  assert.ok(runs.length > 0, 'data persisted in the database file survives reopen');
});
