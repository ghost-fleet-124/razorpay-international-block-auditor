'use strict';

/**
 * Black-box E2E tests: real HTTP API + real Chromium (Playwright) + local mock merchant.
 *
 * No external network or real merchant site is contacted: every target URL points at the local
 * fixture from test/fixtures/mock-merchant.js. A fresh temp SQLite DB and artifacts directory are
 * used, with short capture/settle/timeouts configured through the documented environment
 * variables before src/ is required.
 *
 * Coverage:
 *   - API validation errors (bad card / URL / options / proxy / billing / body) + safe error text
 *   - full run over all required scenarios (Bucket A blocked, Bucket B success + insufficient
 *     funds, OTP_REQUIRED, no-response TIMEOUT, LOGIN_REQUIRED, RAZORPAY_NOT_FOUND) plus the
 *     product -> pay, cart-entry -> cart -> pay, contact=required, cookie-banner and instant-modal
 *     entry flows
 *   - real selector contract evidence: Card tab clicked, save-card initially checked and unchecked
 *     before Pay, slow character-by-character typing, exact expected card accepted by the fixture
 *   - per-result evidence files and artifact endpoints (screenshots, logs, DOM snapshots)
 *   - operator manual queue contents
 *   - CSV / JSON / evidence ZIP / screenshots ZIP exports (parsed and cross-checked)
 *   - run history, ignored-line reporting and credential redaction
 *   - card data (full PAN, CVV) never persisted in the DB, logs, artifacts or exports
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rzp-e2e-'));
const DB_FILE = path.join(TMP_ROOT, 'db', 'audit.sqlite3');
const ARTIFACTS_DIR = path.join(TMP_ROOT, 'artifacts');

// Environment MUST be configured before requiring src modules.
Object.assign(process.env, {
  PORT: '0',
  HOST: '127.0.0.1',
  DB_PATH: DB_FILE,
  ARTIFACTS_DIR,
  HEADLESS: 'true',
  CONCURRENCY: '3',
  NAVIGATION_TIMEOUT_MS: '15000',
  ENTRY_NETWORKIDLE_TIMEOUT_MS: '1500',
  RAZORPAY_WAIT_TIMEOUT_MS: '5000',
  CARD_FIELD_TIMEOUT_MS: '6000',
  CAPTURE_TIMEOUT_MS: '4500',
  RESPONSE_SETTLE_MS: '500',
  POLL_INTERVAL_MS: '100',
  TYPE_MIN_DELAY_MS: '10',
  TYPE_MAX_DELAY_MS: '25',
  IGNORE_HTTPS_ERRORS: 'false',
  MAX_URLS: '50',
});
delete process.env.PROXY_URL;

const fixture = require(path.join(__dirname, 'fixtures', 'mock-merchant.js'));
const { readZip } = require(path.join(__dirname, 'helpers', 'zip-reader.js'));
const { startServer, stopServer } = require(path.join(__dirname, '..', 'src', 'server.js'));
const { parseCsvRows } = require(path.join(__dirname, '..', 'src', 'urls.js'));
const { chromium } = require('playwright');

/* -------------------------------------------------------------------------- */
/* Test data                                                                  */
/* -------------------------------------------------------------------------- */

const EXPIRY_TWO = String((new Date().getFullYear() + 3) % 100).padStart(2, '0');
const EXPIRY = '12/' + EXPIRY_TWO;
const EXPIRY_FOUR = '12/20' + EXPIRY_TWO;

// 4-digit CVV is valid per the API contract (3-4 digits) and makes the leak scan specific.
const PAN_DIGITS = '4111111111111111';
const PAN_DISPLAY = '4111 1111 1111 1111';
const PAN_DASHED = '4111-1111-1111-1111';
const CVV = '9173';
const CARD = { number: PAN_DISPLAY, expiry: EXPIRY, cvv: CVV, name: 'Ops Test Card' };
const BILLING = {
  name: 'Ops Test Card',
  email: 'ops@example.com',
  phone: '9876543210',
  address: '1 Test Street',
  pincode: '400001',
};
const CARD_NAME_LENGTH = 'Ops Test Card'.length; // 13
const SERVICE_NAME = 'razorpay-international-block-auditor';
const CAPTURE_TIMEOUT_MS = 4500;

const CARD_FIELD_SPECS = [
  { field: 'number', selector: 'input[name="card.number"]' },
  { field: 'expiry', selector: 'input[name="card.expiry"]' },
  { field: 'cvv', selector: 'input[name="card.cvv"]' },
  { field: 'name', selector: 'input[name="card.name"]' },
];

/* -------------------------------------------------------------------------- */
/* Shared state                                                               */
/* -------------------------------------------------------------------------- */

let merchant;
let app;
let baseUrl;
let mainRunId = null;
let mainDetail = null;
let mainExportJson = null;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function fixtureUrl(pathname) {
  return merchant.baseUrl + pathname;
}

async function httpJson(method, pathname, body) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(baseUrl + pathname, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function httpRaw(method, pathname, rawBody, contentType) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: contentType ? { 'Content-Type': contentType } : {},
    body: rawBody,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function httpBuffer(pathname) {
  const res = await fetch(baseUrl + pathname);
  const buffer = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buffer };
}

async function waitForRun(runId, timeoutMs = 180000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const detail = await httpJson('GET', '/api/runs/' + runId);
    assert.equal(detail.status, 200, 'GET /api/runs/:id failed: ' + detail.text.slice(0, 300));
    last = detail.json;
    if (!last.run.isActive && last.run.status !== 'queued' && last.run.status !== 'running') {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(
    'Run ' + runId + ' did not finish within ' + timeoutMs + 'ms; last state: ' + JSON.stringify(last && last.run),
  );
}

function isPng(buffer) {
  return (
    buffer.length > 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  );
}

function assertPng(buffer, label) {
  assert.ok(isPng(buffer), label + ' must be a PNG');
  assert.ok(buffer.length > 1000, label + ' must be non-trivial, got ' + buffer.length + ' bytes');
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const PAN_PATTERNS = [
  /4111111111111111/,
  /4111[\s-]*1111[\s-]*1111[\s-]*1111/,
];

function findPan(buffer) {
  const text = buffer.toString('latin1');
  for (const pattern of PAN_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return null;
}

const CVV_BOUNDARY = new RegExp('(^|[^0-9])' + CVV + '([^0-9]|$)');

function findCvv(text) {
  const match = CVV_BOUNDARY.exec(text);
  if (!match) return null;
  const at = Math.max(0, match.index - 50);
  return text.slice(at, at + 110).replace(/\s+/g, ' ');
}

/**
 * Scan persisted files + in-memory export texts for the test card's full PAN and CVV.
 * PAN is checked in every byte stream (text + binary); CVV is checked in text artifacts only
 * (random binary bytes in PNG screenshots cannot be distinguished from digits).
 */
function collectCardLeaks({ files, texts, binaries }) {
  const leaks = [];
  for (const file of files) {
    const buffer = fs.readFileSync(file);
    const label = path.relative(TMP_ROOT, file);
    const pan = findPan(buffer);
    if (pan) leaks.push(`${label}: PAN ${JSON.stringify(pan)}`);
    if (/\.(json|html|htm|txt|csv|log|sqlite3|sqlite|db)$/i.test(file) || /-(wal|shm)$/i.test(file)) {
      const cvv = findCvv(buffer.toString('utf8'));
      if (cvv) leaks.push(`${label}: CVV ${CVV} near ${JSON.stringify(cvv)}`);
    }
  }
  for (const [label, buffer] of binaries) {
    const pan = findPan(buffer);
    if (pan) leaks.push(`${label} (binary): PAN ${JSON.stringify(pan)}`);
  }
  for (const [label, text] of texts) {
    const pan = findPan(Buffer.from(text, 'utf8'));
    if (pan) leaks.push(`${label}: PAN ${JSON.stringify(pan)}`);
    const cvv = findCvv(text);
    if (cvv) leaks.push(`${label}: CVV ${CVV} near ${JSON.stringify(cvv)}`);
  }
  return leaks;
}

function buildMainTargets() {
  return [
    {
      label: 'pay blocked',
      url: fixtureUrl('/pay?scenario=blocked'),
      bucket: 'A',
      subLabel: 'INTERNATIONAL_BLOCKED',
      manual: false,
      rawIncludes: ['International cards are not supported'],
    },
    {
      label: 'pay success',
      url: fixtureUrl('/pay?scenario=success'),
      bucket: 'B',
      subLabel: 'SUCCESS',
      manual: false,
      rawIncludes: ['Payment successful. Thank you for your payment.'],
    },
    {
      label: 'pay insufficient funds',
      url: fixtureUrl('/pay?scenario=insufficient'),
      bucket: 'B',
      subLabel: 'INSUFFICIENT_FUNDS',
      manual: false,
      rawIncludes: ['Your card was declined due to insufficient funds'],
    },
    {
      label: 'pay otp',
      url: fixtureUrl('/pay?scenario=otp'),
      bucket: 'ERROR',
      subLabel: 'OTP_REQUIRED',
      manual: true,
      rawIncludes: ['Enter OTP sent to your mobile number'],
    },
    {
      label: 'pay no-response',
      url: fixtureUrl('/pay?scenario=noresponse'),
      bucket: 'ERROR',
      subLabel: 'TIMEOUT',
      manual: true,
      rawIncludes: ['No gateway response was captured within ' + CAPTURE_TIMEOUT_MS + ' ms', 'Only an in-progress message remained visible'],
    },
    {
      label: 'login wall',
      url: fixtureUrl('/login'),
      bucket: 'ERROR',
      subLabel: 'LOGIN_REQUIRED',
      manual: true,
      rawIncludes: ['Login wall detected', '/login'],
      rawMatches: [/sign in to your account|login required/i],
    },
    {
      label: 'no razorpay',
      url: fixtureUrl('/no-razorpay'),
      bucket: 'ERROR',
      subLabel: 'RAZORPAY_NOT_FOUND',
      manual: true,
      rawIncludes: ['Razorpay checkout was not detected', '/no-razorpay'],
    },
    {
      label: 'product -> pay (blocked)',
      url: fixtureUrl('/product?scenario=blocked'),
      bucket: 'A',
      subLabel: 'INTERNATIONAL_BLOCKED',
      manual: false,
      rawIncludes: ['International cards are not supported'],
    },
    {
      label: 'cart-entry -> cart -> pay (success)',
      url: fixtureUrl('/cart-entry?scenario=success'),
      bucket: 'B',
      subLabel: 'SUCCESS',
      manual: false,
      rawIncludes: ['Payment successful. Thank you for your payment.'],
    },
    {
      label: 'pay contact=required (success)',
      url: fixtureUrl('/pay?scenario=success&contact=required'),
      bucket: 'B',
      subLabel: 'SUCCESS',
      manual: false,
      rawIncludes: ['Payment successful. Thank you for your payment.'],
    },
    {
      label: 'pay cookie banner (blocked)',
      url: fixtureUrl('/pay?scenario=blocked&banner=1'),
      bucket: 'A',
      subLabel: 'INTERNATIONAL_BLOCKED',
      manual: false,
      rawIncludes: ['International cards are not supported'],
    },
    {
      label: 'product instant modal (success)',
      url: fixtureUrl('/product?scenario=success&instant=1'),
      bucket: 'B',
      subLabel: 'SUCCESS',
      manual: false,
      rawIncludes: ['Payment successful. Thank you for your payment.'],
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* Setup / teardown                                                           */
/* -------------------------------------------------------------------------- */

test.before(async () => {
  fs.mkdirSync(path.join(TMP_ROOT, 'db'), { recursive: true });
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  merchant = await fixture.createMockMerchant({
    expectedCard: { number: PAN_DISPLAY, expiry: EXPIRY, cvv: CVV, name: CARD.name },
    delayMs: 320,
  });
  app = await startServer({ port: 0, host: '127.0.0.1' });
  baseUrl = app.url;
});

test.after(async () => {
  try {
    if (app) await stopServer(app.server);
  } catch {
    /* ignore */
  }
  try {
    if (merchant) await merchant.close();
  } catch {
    /* ignore */
  }
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

/* ========================================================================== */
/* 1. API validation (no browser work, no runs started)                       */
/* ========================================================================== */

test('API health and validation errors reject malformed requests without starting runs', { timeout: 60000 }, async () => {
  // ---- health -------------------------------------------------------------
  const health = await httpJson('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.service, SERVICE_NAME);
  assert.ok(!Number.isNaN(Date.parse(health.json.time)));
  assert.equal(health.json.browser.available, true, 'Chromium must be available for E2E');
  assert.equal(typeof health.json.browser.executablePath, 'string');
  assert.ok(health.json.browser.executablePath.length > 0);
  assert.equal(health.json.activeRuns, 0);
  assert.deepEqual(health.json.activeRunIds, []);

  const emptyHistory = await httpJson('GET', '/api/runs');
  assert.equal(emptyHistory.status, 200);
  assert.deepEqual(emptyHistory.json, { runs: [] });

  const validCard = { number: PAN_DISPLAY, expiry: EXPIRY, cvv: CVV, name: CARD.name };
  const badCard = { number: '4111222233334444x', expiry: '13/99', cvv: '98765', name: 'A' };
  const target = fixtureUrl('/login');
  const validTarget = { urlsText: target, card: validCard };

  const errorCases = [
    {
      name: 'empty body',
      body: {},
      check: (r) => {
        assert.equal(r.json.error, 'Invalid run request.');
        const fields = r.json.details.map((d) => d.field);
        assert.ok(fields.includes('urlsText'), 'missing urlsText error');
        assert.ok(fields.includes('card'), 'missing card error');
      },
    },
    {
      name: 'missing card',
      body: { urlsText: target },
      check: (r) => {
        assert.deepEqual(r.json.details, [{ field: 'card', message: 'Card details are required.' }]);
      },
    },
    {
      name: 'bad card fields',
      body: { urlsText: target, card: badCard },
      check: (r) => {
        assert.deepEqual(
          r.json.details.map((d) => d.field),
          ['card.number', 'card.expiry', 'card.cvv', 'card.name'],
        );
      },
    },
    {
      name: 'expired card',
      body: { urlsText: target, card: { ...validCard, expiry: '01/20' } },
      check: (r) => {
        assert.deepEqual(r.json.details.map((d) => d.field), ['card.expiry']);
        assert.match(r.json.details[0].message, /expired/i);
      },
    },
    {
      name: 'no valid URLs',
      body: { urlsText: 'ftp://bad.example\nnot a url', card: validCard },
      check: (r) => {
        assert.equal(r.json.error, 'No valid target URLs were found.');
        assert.equal(r.json.details.length, 2);
        assert.equal(r.json.details[0].raw, 'ftp://bad.example');
        assert.match(r.json.details[0].reason, /Only http and https URLs are supported/);
        assert.equal(r.json.details[1].raw, 'not a url');
        assert.match(r.json.details[1].reason, /Invalid URL/);
      },
    },
    {
      name: 'blank target text',
      body: { urlsText: '   \n ', csvText: '  ', card: validCard },
      check: (r) => {
        assert.ok(r.json.details.some((d) => d.field === 'urlsText' && /at least one target URL/.test(d.message)));
      },
    },
    {
      name: 'non-string urlsText',
      body: { urlsText: 123, card: validCard },
      check: (r) => {
        assert.deepEqual(r.json.details, [{ field: 'urlsText', message: 'urlsText must be a string.' }]);
      },
    },
    {
      name: 'concurrency out of range',
      body: { ...validTarget, options: { concurrency: 9 } },
      check: (r) => {
        assert.equal(r.json.details[0].field, 'options.concurrency');
        assert.match(r.json.details[0].message, /between 1 and 5/);
      },
    },
    {
      name: 'capture timeout out of range',
      body: { ...validTarget, options: { captureTimeoutMs: 500 } },
      check: (r) => {
        assert.equal(r.json.details[0].field, 'options.captureTimeoutMs');
        assert.match(r.json.details[0].message, /between 1000 and 180000/);
      },
    },
    {
      name: 'bad proxy',
      body: { ...validTarget, options: { proxy: 'ftp://u:secret@proxy.example:21' } },
      check: (r) => {
        assert.equal(r.json.details[0].field, 'options.proxy');
        assert.match(r.json.details[0].message, /Unsupported proxy scheme "ftp"/);
      },
    },
    {
      name: 'bad billing',
      body: { ...validTarget, billing: { email: 'nope', phone: '123' } },
      check: (r) => {
        assert.deepEqual(r.json.details.map((d) => d.field), ['billing.email', 'billing.phone']);
      },
    },
    {
      name: 'options not an object',
      body: { ...validTarget, options: 'nope' },
      check: (r) => {
        assert.deepEqual(r.json.details, [{ field: 'options', message: 'Options must be an object.' }]);
      },
    },
  ];

  const allErrorTexts = [];
  for (const testCase of errorCases) {
    const res = await httpJson('POST', '/api/runs', testCase.body);
    assert.equal(res.status, 400, `${testCase.name}: expected 400, got ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(res.json && typeof res.json, 'object', `${testCase.name}: JSON error body expected`);
    assert.ok(res.json.error, `${testCase.name}: error message expected`);
    testCase.check(res);
    allErrorTexts.push(res.text);
  }

  // Malformed JSON body and non-JSON content type.
  const malformed = await httpRaw('POST', '/api/runs', '{not-json', 'application/json');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error, 'Request body must be valid JSON.');
  allErrorTexts.push(malformed.text);

  const plainText = await httpRaw('POST', '/api/runs', 'urlsText=https://a.example', 'text/plain');
  assert.equal(plainText.status, 400);
  assert.equal(plainText.json.error, 'Invalid run request.');
  assert.equal(plainText.json.details[0].field, 'body');
  allErrorTexts.push(plainText.text);

  // No card number or CVV may ever be echoed back in an error response.
  const joinedErrors = allErrorTexts.join('\n');
  for (const needle of [PAN_DIGITS, PAN_DISPLAY, PAN_DASHED, '4111222233334444', '98765', CVV, 'secret']) {
    assert.equal(joinedErrors.includes(needle), false, `error responses must not echo ${JSON.stringify(needle)}`);
  }

  // Failed requests must not create runs or results.
  const afterErrors = await httpJson('GET', '/api/runs');
  assert.equal(afterErrors.status, 200);
  assert.deepEqual(afterErrors.json, { runs: [] });

  // ---- other API error handling ------------------------------------------
  const apiErrors = [
    ['GET', '/api/runs?limit=0', 400],
    ['GET', '/api/runs?limit=201', 400],
    ['GET', '/api/runs?limit=abc', 400],
    ['GET', '/api/runs/abc', 400],
    ['GET', '/api/runs/999999', 404],
    ['GET', '/api/runs/999999/export.csv', 404],
    ['GET', '/api/runs/999999/export.json', 404],
    ['GET', '/api/runs/999999/export.zip', 404],
    ['GET', '/api/runs/999999/export/screenshots.zip', 404],
    ['GET', '/api/results/999999/screenshot', 404],
    ['GET', '/api/results/999999/log', 404],
    ['GET', '/api/results/999999/dom', 404],
    ['GET', '/api/results/abc/screenshot', 400],
    ['GET', '/api/manual?runId=abc', 400],
    ['GET', '/api/manual?limit=0', 400],
    ['GET', '/api/manual?limit=501', 400],
    ['GET', '/api/definitely-not-an-endpoint', 404],
    ['POST', '/api/health', 404],
  ];
  for (const [method, pathname, expectedStatus] of apiErrors) {
    const res = await httpJson(method, pathname);
    assert.equal(res.status, expectedStatus, `${method} ${pathname} should be ${expectedStatus}`);
    assert.ok(res.json && res.json.error, `${method} ${pathname} should return a JSON error`);
  }
  const manualEmpty = await httpJson('GET', '/api/manual');
  assert.equal(manualEmpty.status, 200);
  assert.deepEqual(manualEmpty.json, { items: [] });

  // The single-page UI is served from public/index.html, with hash-route fallbacks.
  const indexRes = await fetch(baseUrl + '/');
  assert.equal(indexRes.status, 200);
  assert.match(String(indexRes.headers.get('content-type')), /text\/html/);
  const indexHtml = await indexRes.text();
  assert.match(indexHtml, /id="new-run-form"/);
  assert.match(indexHtml, /Razorpay International-Block Auditor/);
  for (const route of ['/history', '/manual', '/runs/1', '/new']) {
    const fallback = await fetch(baseUrl + route);
    assert.equal(fallback.status, 200, `SPA fallback for ${route}`);
    assert.equal(await fallback.text(), indexHtml, `SPA fallback for ${route} must serve index.html`);
  }
  const missingAsset = await fetch(baseUrl + '/does-not-exist.js');
  assert.equal(missingAsset.status, 404, 'missing static assets must 404 rather than serve HTML');
});

/* ========================================================================== */
/* 2. Full audit run                                                          */
/* ========================================================================== */

test('full audit run: outcomes, artifact evidence, manual queue, exports and no card leakage', { timeout: 300000 }, async () => {
  merchant.reset();
  const targets = buildMainTargets();

  // ---- start run ----------------------------------------------------------
  const postRes = await httpJson('POST', '/api/runs', {
    urlsText: targets.map((t) => t.url).join('\n'),
    card: { ...CARD },
    billing: { ...BILLING },
    options: { concurrency: 3, captureTimeoutMs: CAPTURE_TIMEOUT_MS },
  });
  assert.equal(postRes.status, 202, 'POST /api/runs should return 202: ' + postRes.text.slice(0, 300));
  assert.equal(postRes.json.error, undefined);
  assert.ok(Number.isInteger(postRes.json.runId) && postRes.json.runId > 0);
  mainRunId = postRes.json.runId;
  assert.equal(postRes.json.total, targets.length);
  assert.deepEqual(postRes.json.ignored, []);
  assert.equal(postRes.json.run.id, mainRunId);
  assert.equal(postRes.json.run.total, targets.length);
  assert.equal(postRes.json.run.total, targets.length);
  assert.equal(postRes.json.run.concurrency, 3);
  assert.equal(postRes.json.run.captureTimeoutMs, CAPTURE_TIMEOUT_MS);
  assert.equal(postRes.json.run.isActive, true);
  assert.ok(['queued', 'running'].includes(postRes.json.run.status), 'new run should be live');
  // Card values must never be echoed back by the API.
  assert.equal(postRes.text.includes(PAN_DIGITS), false);
  assert.equal(postRes.text.includes(CVV), false);

  // ---- wait for completion ------------------------------------------------
  const detail = await waitForRun(mainRunId, 200000);
  mainDetail = detail;
  const run = detail.run;
  const rows = detail.results;

  assert.equal(run.status, 'completed', 'run should complete; last: ' + JSON.stringify(run));
  assert.equal(run.isActive, false);
  assert.ok(run.finishedAt && !Number.isNaN(Date.parse(run.finishedAt)));
  assert.ok(Number.isFinite(run.durationMs) && run.durationMs >= 0);
  assert.equal(run.total, targets.length);
  assert.equal(run.tested, targets.length, 'every target must be tested');
  assert.equal(run.bucketA, 3, 'blocked targets: pay, product and cookie-banner');
  assert.equal(run.bucketB, 5, 'success x4 + insufficient funds');
  assert.equal(run.errors, 4, 'OTP, no-response timeout, login wall, no Razorpay');
  assert.equal(run.manual, 4, 'OTP, timeout, login wall and no-Razorpay go to the manual queue');
  assert.equal(run.tested, run.bucketA + run.bucketB + run.errors);
  assert.equal(rows.length, targets.length);

  // ---- per-target classification + row shape -----------------------------
  const problems = [];
  const byLabel = new Map();
  targets.forEach((target, index) => {
    const row = rows[index];
    byLabel.set(target.label, row);
    if (!row) {
      problems.push(`${target.label}: missing row at position ${index}`);
      return;
    }
    if (row.position !== index) problems.push(`${target.label}: position ${row.position} != ${index}`);
    if (row.url !== target.url) problems.push(`${target.label}: url ${row.url} != ${target.url}`);
    if (row.domain !== '127.0.0.1') problems.push(`${target.label}: domain ${row.domain}`);
    if (!Number.isInteger(row.siteId)) problems.push(`${target.label}: missing siteId`);
    if (!Number.isInteger(row.resultId)) problems.push(`${target.label}: missing resultId`);
    if (row.bucket !== target.bucket) problems.push(`${target.label}: bucket ${row.bucket} != ${target.bucket}`);
    if (row.subLabel !== target.subLabel) problems.push(`${target.label}: subLabel ${row.subLabel} != ${target.subLabel}`);
    if (row.manual !== target.manual) problems.push(`${target.label}: manual ${row.manual} != ${target.manual}`);
    const expectedStatus = target.bucket === 'ERROR' ? 'ERROR' : 'DONE';
    if (row.status !== expectedStatus) problems.push(`${target.label}: status ${row.status} != ${expectedStatus}`);
    if (typeof row.rawResponse !== 'string' || row.rawResponse.length === 0) {
      problems.push(`${target.label}: empty rawResponse`);
    } else {
      for (const needle of target.rawIncludes || []) {
        if (!row.rawResponse.includes(needle)) {
          problems.push(`${target.label}: rawResponse missing ${JSON.stringify(needle)}; got ${JSON.stringify(row.rawResponse.slice(0, 200))}`);
        }
      }
      for (const re of target.rawMatches || []) {
        if (!re.test(row.rawResponse)) {
          problems.push(`${target.label}: rawResponse did not match ${re}; got ${JSON.stringify(row.rawResponse.slice(0, 200))}`);
        }
      }
      if (row.rawResponse.includes(PAN_DIGITS) || row.rawResponse.includes(CVV)) {
        problems.push(`${target.label}: rawResponse contains card data`);
      }
    }
    if (!row.testedAt || Number.isNaN(Date.parse(row.testedAt))) problems.push(`${target.label}: bad testedAt`);
    if (!Number.isFinite(row.durationMs) || row.durationMs < 0) problems.push(`${target.label}: bad durationMs ${row.durationMs}`);
    // Expected artifact URL presence.
    const gateway = target.bucket === 'A' || target.bucket === 'B' || target.subLabel === 'OTP_REQUIRED' || target.subLabel === 'TIMEOUT';
    const expectCheckout = gateway;
    const expectDom = target.bucket === 'ERROR';
    if (!row.screenshotUrl) problems.push(`${target.label}: missing screenshotUrl`);
    if (!row.logUrl) problems.push(`${target.label}: missing logUrl`);
    if (expectCheckout && !row.checkoutScreenshotUrl) problems.push(`${target.label}: missing checkoutScreenshotUrl`);
    if (!expectCheckout && row.checkoutScreenshotUrl) problems.push(`${target.label}: unexpected checkoutScreenshotUrl`);
    if (expectDom && !row.domUrl) problems.push(`${target.label}: missing domUrl`);
    if (!expectDom && row.domUrl) problems.push(`${target.label}: unexpected domUrl`);
  });
  assert.deepEqual(problems, [], 'Per-target result problems:\n' + problems.join('\n'));

  const rowFor = (label) => {
    const row = byLabel.get(label);
    assert.ok(row, `row for ${label}`);
    return row;
  };
  const gatewayRows = targets
    .map((t) => ({ target: t, row: byLabel.get(t.label) }))
    .filter(({ target }) => target.subLabel !== 'LOGIN_REQUIRED' && target.subLabel !== 'RAZORPAY_NOT_FOUND');
  assert.equal(gatewayRows.length, 10, 'ten targets reach the Razorpay checkout');

  // The blocked raw response must be Bucket A text, never a generic decline.
  assert.match(rowFor('pay blocked').rawResponse, /International cards are not supported/);
  // Insufficient funds must be resolved specifically (not DECLINED).
  assert.equal(rowFor('pay insufficient funds').subLabel, 'INSUFFICIENT_FUNDS');

  // ---- artifact endpoints: fetch + validate every evidence file -----------
  const artifactBuffers = new Map(); // relativePath -> Buffer
  const artifactTexts = new Map(); // relativePath -> text
  for (const { target, row } of gatewayRows) {
    assert.ok(row.screenshotUrl, `${target.label}: screenshotUrl`);
    assert.ok(row.checkoutScreenshotUrl, `${target.label}: checkoutScreenshotUrl`);
    assert.ok(row.logUrl, `${target.label}: logUrl`);
  }
  for (const row of rows) {
    const shot = await httpBuffer(row.screenshotUrl);
    assert.equal(shot.status, 200, 'screenshot endpoint for result ' + row.resultId);
    assert.match(String(shot.headers.get('content-type')), /image\/png/);
    assertPng(shot.buffer, `screenshot for position ${row.position}`);
    artifactBuffers.set(`screenshot-${row.resultId}`, shot.buffer);

    const logRes = await httpJson('GET', row.logUrl);
    assert.equal(logRes.status, 200, 'log endpoint for result ' + row.resultId);
    assert.ok(logRes.json && typeof logRes.json === 'object', 'session log must be JSON');
    artifactTexts.set(`log-${row.resultId}`, JSON.stringify(logRes.json));

    if (row.checkoutScreenshotUrl) {
      const checkout = await httpBuffer(row.checkoutScreenshotUrl);
      assert.equal(checkout.status, 200, 'checkout screenshot for result ' + row.resultId);
      assert.match(String(checkout.headers.get('content-type')), /image\/png/);
      assertPng(checkout.buffer, `checkout screenshot for position ${row.position}`);
      artifactBuffers.set(`checkout-${row.resultId}`, checkout.buffer);
    } else {
      const missing = await httpBuffer(`/api/results/${row.resultId}/screenshot?kind=checkout`);
      assert.equal(missing.status, 404, 'checkout screenshot must be 404 when not captured');
    }

    if (row.domUrl) {
      const dom = await httpRaw('GET', row.domUrl);
      assert.equal(dom.status, 200, 'dom endpoint for result ' + row.resultId);
      assert.match(String(dom.headers.get('content-type')), /text\/html/);
      assert.match(String(dom.headers.get('content-disposition') || ''), /attachment/);
      assert.match(String(dom.headers.get('content-security-policy') || ''), /sandbox/);
      assert.ok(dom.text.length > 2000, 'DOM snapshot should be a full document');
      assert.match(dom.text, /<html/i);
      artifactTexts.set(`dom-${row.resultId}`, dom.text);
      if (row.subLabel === 'LOGIN_REQUIRED') {
        assert.match(dom.text, /Sign in to your account/);
        assert.match(dom.text, /type="password"/);
        assert.equal(/class="razorpay|id="razorpay|razorpay-checkout-frame/.test(dom.text), false, 'login DOM must not contain checkout markup');
      }
      if (row.subLabel === 'RAZORPAY_NOT_FOUND') {
        assert.match(dom.text, /currently unavailable/);
        assert.equal(/<iframe/i.test(dom.text), false, 'no-razorpay DOM must not contain an iframe');
        assert.equal(/razorpay-checkout-frame|razorpay-container/.test(dom.text), false, 'no-razorpay DOM must not contain checkout markup');
      }
      if (row.subLabel === 'OTP_REQUIRED' || row.subLabel === 'TIMEOUT') {
        assert.match(dom.text, /razorpay-checkout-frame/, 'DOM snapshot should show the injected checkout frame');
      }
    } else {
      const missing = await httpRaw('GET', `/api/results/${row.resultId}/dom`);
      assert.equal(missing.status, 404, 'DOM endpoint must be 404 when no snapshot was captured');
    }
  }

  // ---- session log evidence: real selector contract + selector-level detail -
  const exportJsonRes = await httpBuffer('/api/runs/' + mainRunId + '/export.json');
  assert.equal(exportJsonRes.status, 200);
  const exportJson = JSON.parse(exportJsonRes.buffer.toString('utf8'));
  mainExportJson = exportJson;
  assert.equal(exportJson.run.id, mainRunId);
  assert.deepEqual(exportJson.summary, {
    total: targets.length,
    tested: targets.length,
    bucketA: 3,
    bucketB: 5,
    errors: 4,
    manual: 4,
  });
  assert.equal(exportJson.results.length, targets.length);

  // Map position -> export result (export rows are in target order).
  const exportByPosition = new Map(exportJson.results.map((r) => [r.position, r]));

  rows.forEach((row, index) => {
    const target = targets[index];
    const expRow = exportByPosition.get(index);
    assert.ok(expRow, `export row for position ${index}`);
    assert.equal(expRow.siteId, row.siteId);
    assert.equal(expRow.url, row.url);
    assert.equal(expRow.bucket, row.bucket);
    assert.equal(expRow.subLabel, row.subLabel);
    assert.equal(expRow.rawResponse, row.rawResponse, 'export.json rawResponse must match the API row');
    assert.equal(expRow.manual, row.manual);
    assert.equal(expRow.error, row.error);
    assert.ok(Array.isArray(expRow.matchedSelectors));
    assert.ok(Array.isArray(expRow.responseCandidates));
    // Structural errors (login wall / no Razorpay) never reach response capture, so they have no
    // gateway response candidates; every target that reaches the checkout must record candidates.
    const structural = target.subLabel === 'LOGIN_REQUIRED' || target.subLabel === 'RAZORPAY_NOT_FOUND';
    if (!structural) {
      assert.ok(expRow.responseCandidates.length > 0, `${target.label}: response candidates should be recorded`);
    }
    assert.ok(expRow.sessionLog && typeof expRow.sessionLog === 'object', `${target.label}: standalone JSON export must embed the session log`);

    const log = expRow.sessionLog;
    assert.equal(log.runId, mainRunId);
    assert.equal(log.outcome.bucket, row.bucket, `${target.label}: log outcome bucket`);
    assert.equal(log.outcome.subLabel, row.subLabel, `${target.label}: log outcome subLabel`);
    assert.equal(log.outcome.rawResponse, row.rawResponse, `${target.label}: log rawResponse`);
    assert.ok(Array.isArray(log.steps) && log.steps.length > 0, `${target.label}: step trace in log`);
    assert.ok(Array.isArray(log.actions), `${target.label}: action trace in log`);
    assert.ok(log.artifacts && log.artifacts.logPath === expRow.logPath, `${target.label}: artifact paths in log`);
    assert.equal(typeof log.redaction, 'string');

    if (target.subLabel === 'LOGIN_REQUIRED' || target.subLabel === 'RAZORPAY_NOT_FOUND') {
      // Structural failures stop before the capture loop; there is no gateway capture state.
      assert.equal(log.cardFields.length, 0, `${target.label}: no card fields may be filled on this page`);
      assert.deepEqual(expRow.matchedSelectors, []);
      if (target.subLabel === 'LOGIN_REQUIRED') {
        assert.equal(log.login.detected, true);
        assert.ok(log.login.url.endsWith('/login'));
        assert.ok(log.login.evidence.length > 0);
      } else {
        assert.equal(log.razorpay.detected, false);
        assert.ok(String(log.razorpay.reason || '').length > 0);
      }
      return;
    }

    // Every target that reached the checkout used the real selector contract.
    assert.ok(log.capture && typeof log.capture === 'object', `${target.label}: capture details in log`);
    assert.ok(log.cardFields.length >= 4, `${target.label}: cardFields should record 4 fields`);
    const fields = log.cardFields.map((f) => f.field);
    for (const spec of CARD_FIELD_SPECS) {
      const rec = log.cardFields.find((f) => f.field === spec.field);
      assert.ok(rec, `${target.label}: missing log record for card.${spec.field}`);
      assert.equal(rec.verified, true, `${target.label}: ${spec.field} must be verified after typing`);
      assert.equal(rec.selector, spec.selector, `${target.label}: selector for ${spec.field}`);
      assert.match(rec.frameUrl, /\/mock-razorpay\/checkout\?scenario=/);
      assert.equal(rec.attempts, 1, `${target.label}: ${spec.field} should succeed on the first typing attempt`);
      assert.equal(Object.prototype.hasOwnProperty.call(rec, 'value'), false, `${target.label}: log must not contain field values`);
      assert.equal(typeof rec.valueLength, 'number');
    }
    assert.deepEqual(
      expRow.matchedSelectors.map((m) => ({ field: m.field, selector: m.selector })),
      CARD_FIELD_SPECS,
      `${target.label}: matchedSelectors must record the four card selectors`,
    );
    for (const m of expRow.matchedSelectors) {
      assert.match(m.frameUrl, /\/mock-razorpay\/checkout\?scenario=/);
    }
    assert.ok(fields.includes('number') && fields.includes('expiry') && fields.includes('cvv') && fields.includes('name'));

    // The session log proves the flow: Card tab clicked, contact filled when required,
    // save-card unchecked, then Pay clicked.
    const actionNames = log.actions.map((a) => a.action);
    assert.ok(actionNames.includes('click_card_tab'), `${target.label}: Card tab must be clicked`);
    assert.ok(actionNames.includes('fill_card_field'), `${target.label}: card fields filled`);
    assert.ok(actionNames.includes('uncheck_save_card'), `${target.label}: save-card unchecked`);
    assert.ok(actionNames.includes('click_pay'), `${target.label}: Pay clicked`);
    assert.equal(log.saveCard.ok, true, `${target.label}: save-card must end unchecked`);
    assert.deepEqual(log.saveCard.checked, []);
    const uncheckAction = log.actions.find((a) => a.action === 'uncheck_save_card');
    assert.equal(uncheckAction.checkedBefore, true, `${target.label}: save-card must start checked`);
    assert.equal(uncheckAction.checkedAfter, false);

    if (target.label === 'pay contact=required (success)') {
      assert.ok(actionNames.includes('click_contact_continue'), 'contact Continue must be clicked');
      const contactFills = log.actions.filter((a) => a.action === 'fill_contact_field');
      assert.ok(
        contactFills.some((a) => a.field === 'email' && a.filled === true),
        'empty email must be filled with the billing email',
      );
      assert.ok(
        contactFills.some((a) => a.field === 'phone' && a.filled === true),
        'empty phone must be filled with the billing phone',
      );
      assert.equal(log.contact.email.filled, true, 'log.contact.email must record the fill');
      assert.equal(log.contact.phone.filled, true, 'log.contact.phone must record the fill');
      assert.equal(log.contact.email.prefilled, false);
    } else {
      assert.equal(log.contact.email.prefilled, true, 'prefilled contact email must be left untouched');
      assert.equal(log.contact.phone.prefilled, true, 'prefilled contact phone must be left untouched');
      assert.equal(
        log.actions.some((a) => a.action === 'fill_contact_field'),
        false,
        'prefilled contact fields must not be overwritten',
      );
    }

    if (target.subLabel === 'OTP_REQUIRED') {
      assert.equal(log.otp.detected, true);
      assert.ok(log.otp.evidence && /OTP/i.test(log.otp.evidence));
      assert.equal(log.capture.otpDetected, true);
    } else if (target.subLabel === 'TIMEOUT') {
      assert.equal(log.capture.timedOut, true);
      assert.equal(log.capture.inProgressOnly, true, 'no-response must be recognised as in-progress-only');
      assert.equal(log.outcome.timedOut, true);
      assert.equal(log.outcome.inProgressOnly, true);
    } else {
      assert.equal(log.capture.timedOut, false, `${target.label}: terminal response should settle before the timeout`);
      assert.equal(log.capture.terminalReached, true);
    }
  });

  // ---- fixture-side proof of the real interaction -------------------------
  const observations = merchant.getObservations();
  assert.equal(observations.length, 10, 'fixture authorize observations should be one per checkout target');
  for (const obs of observations) {
    assert.equal(obs.ok, true, 'fixture rejected a payment: ' + JSON.stringify(obs));
    assert.equal(obs.saveCardChecked, false, 'save-card must be unchecked before Pay');
    assert.equal(obs.expectedConfigured, true);
    assert.equal(obs.expectedOk, true, 'the exact test card must have been typed');
    assert.deepEqual(obs.mismatchedFields, []);
    assert.deepEqual(obs.formatErrors, []);
    assert.equal(obs.numberDigits, 16);
    assert.equal(obs.expiryDigits, 4);
    assert.equal(obs.cvvDigits, 4);
    assert.equal(obs.nameLength, CARD_NAME_LENGTH);
  }
  const obsByScenario = (scenario) => observations.filter((o) => o.scenario === scenario);
  assert.equal(obsByScenario('blocked').length, 3);
  assert.equal(obsByScenario('success').length, 4);
  assert.equal(obsByScenario('insufficient').length, 1);
  assert.equal(obsByScenario('otp').length, 1);
  assert.equal(obsByScenario('noresponse').length, 1);
  const billingContactObs = observations.filter((o) => o.contactEmail === BILLING.email);
  assert.equal(billingContactObs.length, 1, 'exactly the contact=required target should be filled with billing email');
  assert.equal(billingContactObs[0].scenario, 'success');
  assert.equal(billingContactObs[0].contactPhoneDigits, BILLING.phone.length);
  for (const obs of observations) {
    assert.equal(obs.contactPhoneDigits, 10, 'contact phone must hold 10 digits');
    if (obs !== billingContactObs[0]) {
      assert.equal(obs.contactEmail, 'test@example.com', 'prefilled contact email must be left untouched');
    }
  }

  const events = merchant.getEvents();
  const ofType = (type) => events.filter((e) => e.type === type);
  const countBy = (type, predicate) => ofType(type).filter(predicate || (() => true)).length;

  // Card tab was inactive until clicked; card panel hidden; save-card started checked.
  const loaded = ofType('checkout-loaded');
  assert.equal(loaded.length, 10, 'checkout iframe loaded once per checkout target');
  for (const evt of loaded) {
    assert.equal(evt.saveCardInitialChecked, true, 'save-card must start CHECKED');
    assert.equal(evt.cardPanelInitiallyHidden, true, 'card panel must be hidden until the Card tab is clicked');
  }
  assert.equal(loaded.filter((e) => e.contactStep === true).length, 1, 'only the contact=required target has a contact step');
  assert.ok(countBy('card-tab-clicked') >= 10, 'every checkout target must click the Card tab');

  // Save-card was unchecked before payment.
  const saveChanges = ofType('save-card-changed');
  assert.ok(saveChanges.length >= 10, 'save-card change events expected');
  assert.ok(saveChanges.every((e) => e.checked === false), 'save-card may only transition to unchecked');

  // Pay clicked exactly once per checkout target, with the card panel visible and save-card unchecked.
  const payClicks = ofType('pay-click');
  assert.equal(payClicks.length, 10, 'one Pay click per checkout target');
  for (const click of payClicks) {
    assert.equal(click.saveCardChecked, false, 'Pay must not be clicked while save-card is checked');
    assert.equal(click.cardPanelVisible, true, 'Pay must be clicked with the card panel visible');
    assert.ok(click.typing, 'typing summary expected');
    const { number, expiry, cvv, name } = click.typing;
    assert.ok(number.events >= 8, `card number should be typed character-by-character, got ${number.events} input events`);
    assert.ok(number.durationMs >= 80, `card number typing should be slow (10-25ms/char), got ${number.durationMs}ms`);
    assert.ok(expiry.events >= 5, `expiry should be typed char-by-char, got ${expiry.events}`);
    assert.ok(expiry.durationMs >= 20, `expiry typing duration ${expiry.durationMs}ms`);
    assert.ok(cvv.events >= 3, `CVV should be typed char-by-char, got ${cvv.events}`);
    assert.ok(cvv.durationMs >= 10, `CVV typing duration ${cvv.durationMs}ms`);
    assert.ok(name.events >= 6, `cardholder name should be typed char-by-char, got ${name.events}`);
    assert.ok(name.durationMs >= 40, `name typing duration ${name.durationMs}ms`);
  }
  assert.equal(ofType('payment-error').length, 0, 'the fixture must never report a field/save-card error');
  assert.ok(ofType('card-accepted').length >= 10, 'card accepted events expected');
  assert.equal(countBy('outcome-shown'), 8, 'blocked x3 + success x4 + insufficient = 8 terminal outcomes');
  assert.equal(countBy('otp-screen-shown'), 1);
  assert.equal(countBy('pending-shown'), 1);
  assert.equal(countBy('contact-continue-click'), 1);
  assert.equal(countBy('contact-continue-click', (e) => e.valid === true), 1);
  assert.equal(countBy('contact-accepted'), 1);
  assert.equal(countBy('cookie-dismissed', (e) => e.action === 'accept'), 1, 'the cookie banner must be dismissed');
  assert.equal(countBy('buy-now-unavailable'), 1, 'no-razorpay Buy Now should be clicked and report unavailable');
  assert.equal(countBy('pay-now-click'), 10, 'Pay Now trigger clicked once per checkout target');
  assert.equal(countBy('checkout-opened'), 10);
  assert.equal(countBy('checkout-frame-loaded'), 10);
  assert.equal(countBy('checkout-opened', (e) => String(e.frameSrc).includes('contact=required')), 1);

  // Entry-state navigation actually happened through the intended pages.
  const pageViews = ofType('page-view').filter((e) => e.source === 'server');
  const pageCount = (page) => pageViews.filter((e) => e.page === page).length;
  assert.equal(pageCount('checkout'), 10, 'checkout iframe loaded once per checkout target');
  assert.equal(pageCount('login'), 1);
  assert.equal(pageCount('no-razorpay'), 1);
  assert.ok(pageCount('product') >= 2, 'product page views expected for product/instant targets');
  assert.ok(pageCount('cart-entry') >= 1, 'cart-entry page view expected');
  assert.ok(pageCount('cart') >= 1, 'cart page view expected');
  assert.ok(pageCount('pay') >= 9, 'pay page views expected for direct, product and cart flows');

  // ---- manual queue -------------------------------------------------------
  const manualRes = await httpJson('GET', '/api/manual?runId=' + mainRunId);
  assert.equal(manualRes.status, 200);
  const manualItems = manualRes.json.items;
  assert.equal(manualItems.length, 4, 'manual queue should contain OTP, TIMEOUT, LOGIN and RAZORPAY_NOT_FOUND');
  assert.deepEqual(
    manualItems.map((i) => i.subLabel).sort(),
    ['LOGIN_REQUIRED', 'OTP_REQUIRED', 'RAZORPAY_NOT_FOUND', 'TIMEOUT'],
  );
  const manualByLabel = new Map(manualItems.map((i) => [i.subLabel, i]));
  for (const subLabel of ['OTP_REQUIRED', 'TIMEOUT', 'LOGIN_REQUIRED', 'RAZORPAY_NOT_FOUND']) {
    const item = manualByLabel.get(subLabel);
    const row = rows.find((r) => r.subLabel === subLabel);
    assert.ok(item, `manual item for ${subLabel}`);
    assert.ok(row, `row for ${subLabel}`);
    assert.equal(item.runId, mainRunId);
    assert.equal(item.resultId, row.resultId);
    assert.equal(item.siteId, row.siteId);
    assert.equal(item.url, row.url);
    assert.equal(item.domain, row.domain);
    assert.equal(item.bucket, 'ERROR');
    assert.equal(item.reason, subLabel);
    assert.equal(item.rawResponse, row.rawResponse);
    assert.equal(item.testedAt, row.testedAt);
    assert.equal(item.durationMs, row.durationMs);
    assert.equal(item.runStartedAt, run.startedAt);
    assert.equal(item.screenshotUrl, row.screenshotUrl);
    assert.equal(item.logUrl, row.logUrl);
    assert.equal(item.domUrl, row.domUrl);
    assert.equal(item.checkoutScreenshotUrl, row.checkoutScreenshotUrl);
    // Evidence URLs actually resolve.
    assert.equal((await httpBuffer(item.screenshotUrl)).status, 200);
    assert.equal((await httpJson('GET', item.logUrl)).status, 200);
    assert.equal((await httpRaw('GET', item.domUrl)).status, 200);
    if (subLabel === 'OTP_REQUIRED' || subLabel === 'TIMEOUT') {
      assert.ok(item.checkoutScreenshotUrl, `${subLabel} manual item should include the checkout screenshot`);
    } else {
      assert.equal(item.checkoutScreenshotUrl, null);
    }
  }
  // Manual endpoint aggregation + limit.
  const allManual = await httpJson('GET', '/api/manual');
  assert.equal(allManual.status, 200);
  assert.equal(allManual.json.items.length, 4);
  const limitedManual = await httpJson('GET', '/api/manual?runId=' + mainRunId + '&limit=2');
  assert.equal(limitedManual.json.items.length, 2);
  const otherRunManual = await httpJson('GET', '/api/manual?runId=999999');
  assert.deepEqual(otherRunManual.json.items, []);

  // ---- CSV export ---------------------------------------------------------
  const csvRes = await httpBuffer('/api/runs/' + mainRunId + '/export.csv');
  assert.equal(csvRes.status, 200);
  assert.match(String(csvRes.headers.get('content-type')), /text\/csv/);
  assert.match(String(csvRes.headers.get('content-disposition') || ''), new RegExp(`run-${mainRunId}-results\\.csv`));
  const csvText = csvRes.buffer.toString('utf8');
  assert.equal(csvText.charCodeAt(0), 0xfeff, 'CSV must start with a UTF-8 BOM');
  const csvRows = parseCsvRows(csvText);
  assert.equal(csvRows.length, targets.length + 1, 'CSV should have a header + one row per result');
  assert.deepEqual(csvRows[0], [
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
  ]);
  const csvCol = Object.fromEntries(csvRows[0].map((name, i) => [name, i]));
  assert.ok(csvText.endsWith('\r\n'), 'CSV rows should use CRLF and end with a newline');
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    const row = rows[index];
    const expRow = exportByPosition.get(index);
    const csvRow = csvRows[index + 1];
    assert.equal(csvRow.length, csvRows[0].length, `CSV row ${index + 1} column count`);
    const cell = (name) => csvRow[csvCol[name]];
    assert.equal(cell('run_id'), String(mainRunId));
    assert.equal(cell('site_id'), String(row.siteId));
    assert.equal(cell('url'), target.url);
    assert.equal(cell('domain'), '127.0.0.1');
    assert.equal(cell('bucket'), target.bucket);
    assert.equal(cell('sub_label'), target.subLabel);
    assert.equal(cell('raw_response'), row.rawResponse);
    assert.equal(cell('tested_at'), row.testedAt);
    assert.equal(cell('duration_ms'), String(row.durationMs));
    assert.equal(cell('screenshot_path'), expRow.screenshotPath);
    assert.equal(cell('checkout_screenshot_path'), expRow.checkoutScreenshotPath || '');
    assert.equal(cell('log_path'), expRow.logPath);
    if (target.subLabel === 'LOGIN_REQUIRED' || target.subLabel === 'RAZORPAY_NOT_FOUND') {
      assert.equal(cell('matched_selectors'), '');
    } else {
      assert.match(cell('matched_selectors'), /number=input\[name="card\.number"\]/);
      assert.match(cell('matched_selectors'), /expiry=input\[name="card\.expiry"\]/);
      assert.match(cell('matched_selectors'), /cvv=input\[name="card\.cvv"\]/);
      assert.match(cell('matched_selectors'), /name=input\[name="card\.name"\]/);
    }
    if (target.bucket === 'A' || target.bucket === 'B') {
      assert.equal(cell('error'), '', `${target.label}: error should be empty for classified results`);
    }
    if (target.subLabel === 'RAZORPAY_NOT_FOUND') {
      assert.ok(cell('error').length > 0, 'no-razorpay should carry an error reason');
    }
    assert.equal(csvRow.join(',').includes(PAN_DIGITS), false);
    assert.equal(csvRow.join(',').includes(CVV), false);
  }

  // ---- JSON export --------------------------------------------------------
  assert.match(String(exportJsonRes.headers.get('content-type')), /application\/json/);
  assert.match(String(exportJsonRes.headers.get('content-disposition') || ''), new RegExp(`run-${mainRunId}-results\\.json`));
  assert.ok(!Number.isNaN(Date.parse(exportJson.generatedAt)));
  assert.deepEqual(exportJson.summary, {
    total: targets.length,
    tested: targets.length,
    bucketA: 3,
    bucketB: 5,
    errors: 4,
    manual: 4,
  });
  assert.equal(exportJson.results.length, targets.length);
  exportJson.results.forEach((result, index) => {
    const row = rows[index];
    assert.equal(result.position, index);
    assert.equal(result.siteId, row.siteId);
    assert.equal(result.bucket, row.bucket);
    assert.equal(result.subLabel, row.subLabel);
    assert.equal(result.rawResponse, row.rawResponse);
    assert.equal(result.error, row.error);
    assert.equal(result.manual, row.manual);
    const artifactDir = `run-${mainRunId}/site-${row.siteId}`;
    assert.equal(result.screenshotPath, `${artifactDir}/screenshot.png`);
    assert.equal(result.checkoutScreenshotPath, row.checkoutScreenshotUrl ? `${artifactDir}/checkout.png` : null);
    assert.equal(result.logPath, `${artifactDir}/session.json`);
    assert.equal(result.domSnapshotPath, row.domUrl ? `${artifactDir}/dom-snapshot.html` : null);
    assert.equal(result.screenshotUrl, row.screenshotUrl);
    assert.equal(result.checkoutScreenshotUrl, row.checkoutScreenshotUrl);
    assert.equal(result.logUrl, row.logUrl);
    assert.equal(result.domUrl, row.domUrl);
    assert.ok(result.sessionLog, 'each exported result embeds its session log');
    assert.equal(result.sessionLog.outcome.bucket, row.bucket);
  });

  // ---- evidence ZIP -------------------------------------------------------
  const zipRes = await httpBuffer('/api/runs/' + mainRunId + '/export.zip');
  assert.equal(zipRes.status, 200);
  assert.match(String(zipRes.headers.get('content-type')), /application\/zip/);
  assert.match(String(zipRes.headers.get('content-disposition') || ''), new RegExp(`run-${mainRunId}-evidence\\.zip`));
  assert.equal(zipRes.buffer[0], 0x50);
  assert.equal(zipRes.buffer[1], 0x4b);
  assert.equal(zipRes.buffer[2], 0x03);
  assert.equal(zipRes.buffer[3], 0x04);
  const evidenceZip = readZip(zipRes.buffer);
  assert.ok(evidenceZip.count > 20, 'evidence zip should contain documents + screenshots + logs + DOM');
  const zipNames = evidenceZip.entries.map((e) => e.name);
  assert.equal(new Set(zipNames).size, zipNames.length, 'zip entry names must be unique');
  assert.deepEqual(zipNames.slice(0, 3), ['manifest.json', 'results.csv', 'results.json']);

  const expectedZipNames = ['manifest.json', 'results.csv', 'results.json'];
  for (const result of exportJson.results) {
    const expected = [];
    expected.push('screenshots/' + result.screenshotPath);
    if (result.checkoutScreenshotPath) expected.push('screenshots/' + result.checkoutScreenshotPath);
    expected.push('logs/' + result.logPath);
    if (result.domSnapshotPath) expected.push('dom/' + result.domSnapshotPath);
    for (const name of expected) {
      assert.ok(zipNames.includes(name), 'evidence zip missing ' + name);
      expectedZipNames.push(name);
    }
  }
  assert.deepEqual([...zipNames].sort(), [...expectedZipNames].sort(), 'evidence zip entries must match the results exactly');

  // manifest.json
  const manifest = JSON.parse(evidenceZip.map.get('manifest.json').toString('utf8'));
  assert.equal(manifest.service, SERVICE_NAME);
  assert.equal(manifest.run.id, mainRunId);
  assert.deepEqual(manifest.summary, exportJson.summary);
  assert.deepEqual(manifest.files, zipNames, 'manifest.files should list the archive in entry order');
  assert.deepEqual(manifest.missingArtifacts, []);
  assert.ok(!Number.isNaN(Date.parse(manifest.generatedAt)));

  // results.csv inside the zip must be byte-identical to the CSV export.
  assert.equal(evidenceZip.map.get('results.csv').toString('utf8'), csvText);

  // results.json inside the zip mirrors the standalone export without embedded logs.
  const zipJson = JSON.parse(evidenceZip.map.get('results.json').toString('utf8'));
  assert.equal(zipJson.run.id, mainRunId);
  assert.deepEqual(zipJson.summary, exportJson.summary);
  assert.equal(zipJson.results.length, targets.length);
  for (const result of zipJson.results) {
    assert.equal(result.sessionLog, null, 'zip results.json does not embed session logs');
  }

  // Every persisted artifact in the zip must match the file served by its API endpoint / disk.
  for (const result of exportJson.results) {
    const row = rows[result.position];
    const screenshotName = 'screenshots/' + result.screenshotPath;
    assert.deepEqual(evidenceZip.map.get(screenshotName), artifactBuffers.get(`screenshot-${row.resultId}`), 'screenshot bytes must match');
    if (result.checkoutScreenshotPath) {
      assert.deepEqual(
        evidenceZip.map.get('screenshots/' + result.checkoutScreenshotPath),
        artifactBuffers.get(`checkout-${row.resultId}`),
        'checkout screenshot bytes must match',
      );
    }
    const logEntry = JSON.parse(evidenceZip.map.get('logs/' + result.logPath).toString('utf8'));
    assert.deepEqual(logEntry, result.sessionLog, 'log entry in zip must equal the standalone session log');
    if (result.domSnapshotPath) {
      assert.equal(evidenceZip.map.get('dom/' + result.domSnapshotPath).toString('utf8'), artifactTexts.get(`dom-${row.resultId}`));
    }
    // On-disk artifacts exist under ARTIFACTS_DIR.
    const screenshotFile = path.join(ARTIFACTS_DIR, result.screenshotPath);
    assert.ok(fs.existsSync(screenshotFile), 'screenshot file on disk: ' + result.screenshotPath);
    assert.ok(fs.statSync(screenshotFile).size > 1000);
    assert.deepEqual(fs.readFileSync(screenshotFile), artifactBuffers.get(`screenshot-${row.resultId}`));
    const logFile = path.join(ARTIFACTS_DIR, result.logPath);
    assert.ok(fs.existsSync(logFile));
    assert.ok(fs.statSync(logFile).size > 500);
    if (result.domSnapshotPath) {
      assert.ok(fs.existsSync(path.join(ARTIFACTS_DIR, result.domSnapshotPath)));
    }
  }

  // ---- screenshots ZIP ----------------------------------------------------
  const shotsRes = await httpBuffer('/api/runs/' + mainRunId + '/export/screenshots.zip');
  assert.equal(shotsRes.status, 200);
  assert.match(String(shotsRes.headers.get('content-type')), /application\/zip/);
  assert.match(String(shotsRes.headers.get('content-disposition') || ''), new RegExp(`run-${mainRunId}-screenshots\\.zip`));
  const shotsZip = readZip(shotsRes.buffer);
  const expectedShotNames = [];
  for (const result of exportJson.results) {
    expectedShotNames.push('screenshots/' + result.screenshotPath);
    if (result.checkoutScreenshotPath) expectedShotNames.push('screenshots/' + result.checkoutScreenshotPath);
  }
  assert.equal(expectedShotNames.length, 22, '12 screenshots + 10 checkout screenshots');
  assert.deepEqual(shotsZip.entries.map((e) => e.name).sort(), [...expectedShotNames].sort());
  assert.deepEqual(shotsZip.entries.map((e) => e.name).filter((n) => !n.startsWith('screenshots/')), []);
  for (const entry of shotsZip.entries) {
    assertPng(entry.data, entry.name);
  }
  for (const result of exportJson.results) {
    const row = rows[result.position];
    assert.deepEqual(shotsZip.map.get('screenshots/' + result.screenshotPath), artifactBuffers.get(`screenshot-${row.resultId}`));
    if (result.checkoutScreenshotPath) {
      assert.deepEqual(
        shotsZip.map.get('screenshots/' + result.checkoutScreenshotPath),
        artifactBuffers.get(`checkout-${row.resultId}`),
      );
    }
    // DOM snapshots are only in the evidence zip, not the screenshots zip.
    if (result.domSnapshotPath) {
      assert.equal(shotsZip.map.has('dom/' + result.domSnapshotPath), false);
    }
  }

  // ---- run history --------------------------------------------------------
  const history = await httpJson('GET', '/api/runs');
  assert.equal(history.status, 200);
  assert.equal(history.json.runs.length, 1);
  assert.equal(history.json.runs[0].id, mainRunId);
  assert.deepEqual(history.json.runs[0], run, 'history entry should match the run detail object');
  const limitedHistory = await httpJson('GET', '/api/runs?limit=1');
  assert.equal(limitedHistory.status, 200);
  assert.deepEqual(limitedHistory.json.runs.map((r) => r.id), [mainRunId]);

  // ---- card-data leak scan over everything persisted or exported ----------
  const persistedFiles = walkFiles(TMP_ROOT);
  assert.ok(persistedFiles.some((f) => f.endsWith('audit.sqlite3')), 'SQLite database file must exist');
  assert.ok(persistedFiles.some((f) => f.endsWith('session.json')), 'session log files must exist');
  assert.ok(persistedFiles.some((f) => f.endsWith('dom-snapshot.html')), 'DOM snapshot files must exist');
  assert.ok(persistedFiles.some((f) => f.endsWith('screenshot.png')), 'screenshot files must exist');

  const virtualTexts = [
    ['GET /api/runs/:id', JSON.stringify(detail)],
    ['GET /api/manual', JSON.stringify(manualRes.json)],
    ['GET /api/runs', JSON.stringify(history.json)],
    ['export.csv', csvText],
    ['export.json', exportJsonRes.buffer.toString('utf8')],
    ['export.zip:manifest.json', evidenceZip.map.get('manifest.json').toString('utf8')],
    ['export.zip:results.csv', evidenceZip.map.get('results.csv').toString('utf8')],
    ['export.zip:results.json', evidenceZip.map.get('results.json').toString('utf8')],
  ];
  for (const entry of evidenceZip.entries) {
    if (/\.(json|html|htm|txt|csv)$/i.test(entry.name)) {
      virtualTexts.push(['export.zip:' + entry.name, entry.data.toString('utf8')]);
    }
  }
  for (const result of exportJson.results) {
    virtualTexts.push([`export.json sessionLog position ${result.position}`, JSON.stringify(result.sessionLog)]);
  }
  const virtualBinaries = [
    ['export.zip', zipRes.buffer],
    ['export/screenshots.zip', shotsRes.buffer],
    ['export.csv', csvRes.buffer],
    ['export.json', exportJsonRes.buffer],
  ];
  // Persisted binary artifacts (screenshots, DB) are scanned for PANs by collectCardLeaks(files).
  const leaks = collectCardLeaks({ files: persistedFiles, texts: virtualTexts, binaries: virtualBinaries });
  assert.deepEqual(leaks, [], 'Card data leaked into persisted/exported evidence:\n' + leaks.join('\n'));

  // Belt and braces: the session log's card block is metadata only (never values), and the
  // card/proxy key names that do appear are explicitly non-sensitive.
  for (const result of exportJson.results) {
    const log = result.sessionLog;
    assert.equal(log.card.persisted, false, 'session log must declare that card data is not persisted');
    const cardBlock = JSON.stringify(log.card);
    for (const needle of [PAN_DIGITS, PAN_DISPLAY, PAN_DASHED, CVV, EXPIRY, CARD.name]) {
      assert.equal(cardBlock.includes(needle), false, `log.card must not contain ${JSON.stringify(needle)}`);
    }
    for (const field of ['number', 'cvv', 'expiry', 'name']) {
      assert.equal(Object.prototype.hasOwnProperty.call(log.card, field), false, `log.card must not have a ${field} field`);
    }
    // The only proxy information in the log is the credential-free display string (null here).
    assert.equal(log.context.proxy, null, 'no target used a proxy, so the log must show none');
    assert.equal(JSON.stringify(log).includes('sup3rsecret'), false);
  }
});

/* ========================================================================== */
/* 3. Ignored lines, credential redaction and follow-up run history           */
/* ========================================================================== */

test('ignored lines are reported safely and a follow-up run is tracked in history/exports', { timeout: 120000 }, async () => {
  assert.ok(mainRunId, 'main run must have completed first');
  merchant.reset();
  const loginUrl = fixtureUrl('/login');
  const urlsText = [
    'ftp://bad.example',
    'not a url',
    '# a comment line that is ignored',
    loginUrl,
    loginUrl + ' | http://u:secret@proxy.example:8080',
  ].join('\n');

  const postRes = await httpJson('POST', '/api/runs', {
    urlsText,
    card: { ...CARD },
    options: { concurrency: 1, captureTimeoutMs: CAPTURE_TIMEOUT_MS },
  });
  assert.equal(postRes.status, 202, 'run with one valid target should be accepted: ' + postRes.text.slice(0, 300));
  const runId = postRes.json.runId;
  assert.notEqual(runId, mainRunId);
  assert.equal(postRes.json.total, 1, 'only the valid unique URL becomes a target');
  assert.equal(postRes.json.run.total, 1);

  const ignored = postRes.json.ignored;
  assert.equal(ignored.length, 3, 'invalid URL, invalid URL, duplicate URL');
  assert.equal(ignored[0].line, 1);
  assert.equal(ignored[0].raw, 'ftp://bad.example');
  assert.match(ignored[0].reason, /Only http and https URLs are supported/);
  assert.equal(ignored[1].line, 2);
  assert.equal(ignored[1].raw, 'not a url');
  assert.match(ignored[1].reason, /Invalid URL/);
  assert.equal(ignored[2].line, 5);
  assert.equal(ignored[2].reason, 'Duplicate URL');
  assert.equal(ignored[2].raw, loginUrl + ' | http://proxy.example:8080', 'proxy credentials must be stripped from ignored lines');
  // Proxy credentials must not be echoed in the response or persisted anywhere.
  assert.equal(postRes.text.includes('secret'), false, 'proxy password must not be echoed');
  assert.equal(postRes.text.includes('u:'), false);

  const detail = await waitForRun(runId, 60000);
  assert.equal(detail.run.status, 'completed');
  assert.equal(detail.run.total, 1);
  assert.equal(detail.run.tested, 1);
  assert.equal(detail.run.bucketA, 0);
  assert.equal(detail.run.bucketB, 0);
  assert.equal(detail.run.errors, 1);
  assert.equal(detail.run.manual, 1);
  assert.equal(detail.results.length, 1);
  const row = detail.results[0];
  assert.equal(row.url, loginUrl);
  assert.equal(row.bucket, 'ERROR');
  assert.equal(row.subLabel, 'LOGIN_REQUIRED');
  assert.equal(row.manual, true);
  assert.equal(row.status, 'ERROR');
  assert.ok(row.resultId);
  assert.ok(row.screenshotUrl);
  assert.equal(row.checkoutScreenshotUrl, null);
  assert.ok(row.logUrl);
  assert.ok(row.domUrl);

  // History: newest first; the follow-up run is at the top, the main run second.
  const history = await httpJson('GET', '/api/runs');
  assert.equal(history.status, 200);
  assert.deepEqual(history.json.runs.map((r) => r.id).slice(0, 2), [runId, mainRunId]);
  assert.equal(history.json.runs[0].status, 'completed');
  const limit1 = await httpJson('GET', '/api/runs?limit=1');
  assert.deepEqual(limit1.json.runs.map((r) => r.id), [runId]);
  const limit2 = await httpJson('GET', '/api/runs?limit=2');
  assert.deepEqual(limit2.json.runs.map((r) => r.id), [runId, mainRunId]);

  // Manual queue filtered to the new run.
  const manual = await httpJson('GET', '/api/manual?runId=' + runId);
  assert.equal(manual.status, 200);
  assert.equal(manual.json.items.length, 1);
  assert.equal(manual.json.items[0].subLabel, 'LOGIN_REQUIRED');
  assert.equal(manual.json.items[0].resultId, row.resultId);
  assert.equal(manual.json.items[0].url, loginUrl);
  assert.equal(manual.json.items[0].runId, runId);
  // Global manual queue now includes both runs' items.
  const allManual = await httpJson('GET', '/api/manual');
  assert.equal(allManual.json.items.length, 5);

  // Exports for a run with only a login-wall result.
  const csvRes = await httpBuffer('/api/runs/' + runId + '/export.csv');
  assert.equal(csvRes.status, 200);
  const csvText = csvRes.buffer.toString('utf8');
  assert.equal(csvText.charCodeAt(0), 0xfeff);
  const csvRows = parseCsvRows(csvText);
  assert.equal(csvRows.length, 2);
  assert.equal(csvRows[1][csvRows[0].indexOf('sub_label')], 'LOGIN_REQUIRED');
  assert.equal(csvRows[1][csvRows[0].indexOf('checkout_screenshot_path')], '');
  assert.equal(csvText.includes('secret'), false);

  const jsonRes = await httpJson('GET', '/api/runs/' + runId + '/export.json');
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.json.results.length, 1);
  assert.equal(jsonRes.json.results[0].subLabel, 'LOGIN_REQUIRED');
  assert.equal(jsonRes.json.results[0].sessionLog.login.detected, true);
  assert.equal(jsonRes.json.results[0].sessionLog.cardFields.length, 0);
  assert.equal(JSON.stringify(jsonRes.json).includes('secret'), false);

  const zipRes = await httpBuffer('/api/runs/' + runId + '/export.zip');
  assert.equal(zipRes.status, 200);
  const evidenceZip = readZip(zipRes.buffer);
  const names = evidenceZip.entries.map((e) => e.name);
  assert.deepEqual(names.slice(0, 3), ['manifest.json', 'results.csv', 'results.json']);
  assert.ok(names.includes('screenshots/' + jsonRes.json.results[0].screenshotPath));
  assert.ok(names.includes('logs/' + jsonRes.json.results[0].logPath));
  assert.ok(names.includes('dom/' + jsonRes.json.results[0].domSnapshotPath));
  assert.equal(names.some((n) => n.includes('checkout.png')), false, 'no checkout screenshot for a login wall');
  const manifest = JSON.parse(evidenceZip.map.get('manifest.json').toString('utf8'));
  assert.deepEqual(manifest.missingArtifacts, []);
  assert.equal(manifest.run.id, runId);
  assert.deepEqual(manifest.summary, { total: 1, tested: 1, bucketA: 0, bucketB: 0, errors: 1, manual: 1 });
  assert.equal(evidenceZip.map.get('results.csv').toString('utf8'), csvText);

  const shotsRes = await httpBuffer('/api/runs/' + runId + '/export/screenshots.zip');
  assert.equal(shotsRes.status, 200);
  const shotsZip = readZip(shotsRes.buffer);
  assert.equal(shotsZip.count, 1);
  assert.equal(shotsZip.entries[0].name, 'screenshots/' + jsonRes.json.results[0].screenshotPath);
  assertPng(shotsZip.entries[0].data, 'follow-up run screenshot');

  // No proxy credentials were persisted anywhere (DB, logs, exports, artifacts).
  const files = walkFiles(TMP_ROOT);
  for (const file of files) {
    const buffer = fs.readFileSync(file);
    if (buffer.includes(Buffer.from('secret', 'utf8')) || buffer.includes(Buffer.from('sup3rsecret', 'utf8'))) {
      assert.fail('proxy credential leaked into ' + path.relative(TMP_ROOT, file));
    }
    if (buffer.includes(Buffer.from('proxy.example:8080', 'utf8'))) {
      assert.fail('proxy endpoint leaked into ' + path.relative(TMP_ROOT, file));
    }
  }
  for (const text of [postRes.text, JSON.stringify(detail), JSON.stringify(history.json), csvText, JSON.stringify(jsonRes.json)]) {
    assert.equal(text.includes('secret'), false);
    assert.equal(text.includes('u:'), false);
  }
  // The ignored line reports the proxy *host* with credentials removed; the persisted evidence
  // (DB, logs, exports, artifacts) must not mention the proxy at all.
  for (const text of [JSON.stringify(detail), JSON.stringify(history.json), csvText, JSON.stringify(jsonRes.json)]) {
    assert.equal(text.includes('proxy.example'), false, 'proxy endpoint must not be persisted');
  }
});

/* ========================================================================== */
/* 4. Bucket B sub-label mapping end-to-end                                   */
/* ========================================================================== */

test('Bucket B sub-labels map end-to-end (declined, invalid, bank, 3DS, processing, timeout, other)', { timeout: 180000 }, async () => {
  merchant.reset();
  const cases = [
    { scenario: 'declined', subLabel: 'DECLINED', rawIncludes: ['Your card was declined.'] },
    { scenario: 'invalid', subLabel: 'INVALID_CARD', rawIncludes: ['Invalid card details. Please check the card number, expiry and CVV.'] },
    { scenario: 'bank', subLabel: 'BANK_DECLINED', rawIncludes: ['Your card was declined by the issuing bank.'] },
    { scenario: '3ds', subLabel: '3DS_REQUIRED', rawIncludes: ['Please complete 3D Secure authentication with your bank to continue.'] },
    { scenario: 'processing', subLabel: 'PROCESSING_ERROR', rawIncludes: ['Payment processing error. Please try again.'] },
    { scenario: 'timeout', subLabel: 'TIMEOUT', rawIncludes: ['Your payment has timed out. Please try again.'] },
    { scenario: 'other', subLabel: 'OTHER', rawIncludes: ['Payment status currently unavailable. Please try again later.'] },
  ];
  const postRes = await httpJson('POST', '/api/runs', {
    urlsText: cases.map((c) => fixtureUrl('/pay?scenario=' + c.scenario)).join('\n'),
    card: { ...CARD },
    billing: { ...BILLING },
    options: { concurrency: 3, captureTimeoutMs: CAPTURE_TIMEOUT_MS },
  });
  assert.equal(postRes.status, 202, postRes.text.slice(0, 300));
  const runId = postRes.json.runId;
  assert.equal(postRes.json.total, cases.length);
  assert.deepEqual(postRes.json.ignored, []);

  const detail = await waitForRun(runId, 180000);
  assert.equal(detail.run.status, 'completed');
  assert.equal(detail.run.tested, cases.length);
  assert.equal(detail.run.bucketA, 0, 'no Bucket A text in these scenarios');
  assert.equal(detail.run.bucketB, cases.length, 'every scenario is a Bucket B outcome');
  assert.equal(detail.run.errors, 0);
  assert.equal(detail.run.manual, 0);
  assert.equal(detail.results.length, cases.length);

  const problems = [];
  cases.forEach((expected, index) => {
    const row = detail.results[index];
    if (row.url !== fixtureUrl('/pay?scenario=' + expected.scenario)) problems.push(`${expected.scenario}: url ${row.url}`);
    if (row.bucket !== 'B') problems.push(`${expected.scenario}: bucket ${row.bucket} != B`);
    if (row.subLabel !== expected.subLabel) problems.push(`${expected.scenario}: subLabel ${row.subLabel} != ${expected.subLabel}`);
    if (row.manual !== false) problems.push(`${expected.scenario}: manual ${row.manual} != false`);
    if (row.status !== 'DONE') problems.push(`${expected.scenario}: status ${row.status} != DONE`);
    if (row.domUrl) problems.push(`${expected.scenario}: unexpected DOM snapshot for a Bucket B result`);
    if (!row.screenshotUrl || !row.checkoutScreenshotUrl || !row.logUrl) problems.push(`${expected.scenario}: missing evidence URLs`);
    for (const needle of expected.rawIncludes) {
      if (!String(row.rawResponse).includes(needle)) {
        problems.push(`${expected.scenario}: rawResponse missing ${JSON.stringify(needle)}; got ${JSON.stringify(String(row.rawResponse).slice(0, 180))}`);
      }
    }
  });
  assert.deepEqual(problems, [], 'Bucket B mapping problems:\n' + problems.join('\n'));

  // Session logs explain how each outcome was captured. 3DS text and OTHER are not considered
  // terminal responses, so the capture loop runs to the window and then classifies the best
  // visible candidate (they must still land in Bucket B, never ERROR/TIMEOUT).
  const exportJson = JSON.parse((await httpBuffer('/api/runs/' + runId + '/export.json')).buffer.toString('utf8'));
  assert.equal(exportJson.results.length, cases.length);
  for (let index = 0; index < cases.length; index += 1) {
    const expected = cases[index];
    const log = exportJson.results[index].sessionLog;
    assert.equal(log.outcome.bucket, 'B', `${expected.scenario}: log bucket`);
    assert.equal(log.outcome.subLabel, expected.subLabel, `${expected.scenario}: log subLabel`);
    assert.equal(log.cardFields.length >= 4, true, `${expected.scenario}: card fields filled`);
    assert.equal(log.saveCard.ok, true, `${expected.scenario}: save-card left unchecked`);
    if (expected.scenario === '3ds' || expected.scenario === 'other') {
      assert.equal(log.capture.timedOut, true, `${expected.scenario}: non-terminal text must wait for the capture window`);
      assert.equal(log.outcome.timedOut, true);
      if (expected.scenario === 'other') {
        assert.equal(log.capture.inProgressOnly, false, 'neutral gateway text is not an in-progress placeholder');
      }
    } else {
      assert.equal(log.capture.terminalReached, true, `${expected.scenario}: terminal outcome should settle before timeout`);
      assert.equal(log.capture.timedOut, false);
    }
  }

  // Fixture saw the exact test card, save-card unchecked, on all seven targets.
  const observations = merchant.getObservations();
  assert.equal(observations.length, cases.length);
  assert.ok(observations.every((o) => o.ok === true && o.saveCardChecked === false && o.expectedOk === true));
  assert.deepEqual(
    observations.map((o) => o.scenario).sort(),
    cases.map((c) => c.scenario).sort(),
  );

  // No outcome is OTP/timeout harness errors: all seven rendered result views.
  const events = merchant.getEvents();
  const count = (type) => events.filter((e) => e.type === type).length;
  assert.equal(count('outcome-shown'), cases.length, 'all seven scenarios should render a gateway result');
  assert.equal(count('otp-screen-shown'), 0);
  assert.equal(count('pending-shown'), 0);
  assert.equal(count('payment-error'), 0);
  assert.equal(count('pay-now-click'), cases.length);
  assert.equal(count('card-tab-clicked') >= cases.length, true);
  assert.equal(events.filter((e) => e.type === 'page-view' && e.page === 'checkout').length, cases.length);

  // Exports stay consistent for a Bucket-B-only run.
  const csvText = (await httpBuffer('/api/runs/' + runId + '/export.csv')).buffer.toString('utf8');
  const csvRows = parseCsvRows(csvText);
  assert.equal(csvRows.length, cases.length + 1);
  assert.equal(csvRows[0][csvRows[0].indexOf('sub_label')], 'sub_label');
  cases.forEach((expected, index) => {
    assert.equal(csvRows[index + 1][csvRows[0].indexOf('bucket')], 'B');
    assert.equal(csvRows[index + 1][csvRows[0].indexOf('sub_label')], expected.subLabel);
  });
  const zip = readZip((await httpBuffer('/api/runs/' + runId + '/export.zip')).buffer);
  const manifest = JSON.parse(zip.map.get('manifest.json').toString('utf8'));
  assert.deepEqual(manifest.missingArtifacts, []);
  assert.deepEqual(manifest.summary, { total: 7, tested: 7, bucketA: 0, bucketB: 7, errors: 0, manual: 0 });
  assert.equal(zip.entries.some((e) => e.name.startsWith('dom/')), false, 'no DOM snapshots for classified Bucket B results');
  // No card data in DB/artifacts/exports for this run either.
  const leaks = collectCardLeaks({
    files: walkFiles(TMP_ROOT),
    texts: [
      ['bucket-b run detail', JSON.stringify(detail)],
      ['bucket-b export.json', JSON.stringify(exportJson)],
      ['bucket-b export.csv', csvText],
      ['bucket-b manifest', zip.map.get('manifest.json').toString('utf8')],
      ['bucket-b results.json', zip.map.get('results.json').toString('utf8')],
    ],
    binaries: [],
  });
  assert.deepEqual(leaks, [], 'Card data leaked in Bucket B run:\n' + leaks.join('\n'));
});

/* ========================================================================== */
/* 5. contact=required with the documented billing fallbacks                  */
/* ========================================================================== */

test('contact=required with no billing supplied fills the documented fallback contact details', { timeout: 120000 }, async () => {
  merchant.reset();
  const targetUrl = fixtureUrl('/pay?scenario=success&contact=required');
  const postRes = await httpJson('POST', '/api/runs', {
    urlsText: targetUrl,
    card: { ...CARD },
    // billing intentionally omitted → defaults test@example.com / 8123456789
    options: { concurrency: 1, captureTimeoutMs: CAPTURE_TIMEOUT_MS },
  });
  assert.equal(postRes.status, 202, postRes.text.slice(0, 300));
  const runId = postRes.json.runId;
  assert.equal(postRes.json.total, 1);

  const detail = await waitForRun(runId, 90000);
  assert.equal(detail.run.status, 'completed');
  assert.equal(detail.run.tested, 1);
  assert.equal(detail.run.bucketB, 1);
  assert.equal(detail.run.errors, 0);
  assert.equal(detail.run.manual, 0);
  const row = detail.results[0];
  assert.equal(row.bucket, 'B');
  assert.equal(row.subLabel, 'SUCCESS');
  assert.match(String(row.rawResponse), /Payment successful\. Thank you for your payment\./);

  // The empty contact inputs were filled with the documented fallback values and Continue was clicked.
  const observations = merchant.getObservations();
  assert.equal(observations.length, 1);
  assert.equal(observations[0].ok, true);
  assert.equal(observations[0].contactEmail, 'test@example.com', 'fallback email must be used when billing is omitted');
  assert.equal(observations[0].contactPhoneDigits, 10, 'fallback phone must be 10 digits');
  const events = merchant.getEvents();
  assert.equal(events.filter((e) => e.type === 'contact-continue-click' && e.valid === true).length, 1);
  assert.equal(events.filter((e) => e.type === 'contact-accepted').length, 1);
  assert.equal(events.filter((e) => e.type === 'outcome-shown').length, 1);
  assert.equal(events.filter((e) => e.type === 'payment-error').length, 0);

  const exportJson = JSON.parse((await httpBuffer('/api/runs/' + runId + '/export.json')).buffer.toString('utf8'));
  const log = exportJson.results[0].sessionLog;
  assert.equal(log.outcome.bucket, 'B');
  assert.equal(log.outcome.subLabel, 'SUCCESS');
  assert.equal(log.contact.email.filled, true, 'log.contact.email must record the fallback fill');
  assert.equal(log.contact.email.prefilled, false);
  assert.equal(log.contact.phone.filled, true, 'log.contact.phone must record the fallback fill');
  assert.equal(log.contact.phone.prefilled, false);
  const contactFills = log.actions.filter((a) => a.action === 'fill_contact_field');
  assert.ok(contactFills.some((a) => a.field === 'email' && a.filled === true));
  assert.ok(contactFills.some((a) => a.field === 'phone' && a.filled === true));
  assert.ok(log.actions.some((a) => a.action === 'click_contact_continue'));
  assert.equal(JSON.stringify(log).includes('test@example.com'), false, 'contact values are not echoed into the session log');
});

/* ========================================================================== */
/* 6. Live operator UI smoke                                                  */
/* ========================================================================== */

test('operator UI: form -> live run -> filters -> exports -> manual queue -> history, with no console errors', { timeout: 180000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  const browserErrors = [];
  page.on('pageerror', (err) => browserErrors.push('pageerror: ' + err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') browserErrors.push('console.error: ' + msg.text());
  });
  try {
    await page.goto(baseUrl + '/#/new', { waitUntil: 'domcontentloaded' });
    await page.locator('#new-run-form').waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('#start-run-btn');
        return !!(btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true');
      },
      null,
      { timeout: 20000 },
    );

    const blockedUrl = fixtureUrl('/pay?scenario=blocked');
    const loginUrl = fixtureUrl('/login');
    await page.locator('#urls-input').fill(blockedUrl + '\n' + loginUrl);
    await page.locator('#card-number').fill(PAN_DISPLAY);
    await page.locator('#card-expiry').fill(EXPIRY);
    await page.locator('#card-cvv').fill(CVV);
    await page.locator('#card-name').fill(CARD.name);
    await page.locator('#start-run-btn').click();

    await page.waitForFunction(
      () => {
        if (/^#\/runs\/\d+$/.test(location.hash)) return true;
        const err = document.querySelector('#form-error');
        return !!(err && !err.hidden && (err.textContent || '').trim());
      },
      null,
      { timeout: 25000 },
    );
    const hash = await page.evaluate(() => location.hash);
    if (!/^#\/runs\/\d+$/.test(hash)) {
      const formError = await page.locator('#form-error').textContent().catch(() => '');
      assert.fail('UI did not start the run; hash=' + hash + ' formError=' + JSON.stringify(String(formError || '').trim()));
    }
    const uiRunId = Number(hash.replace('#/runs/', ''));
    assert.ok(Number.isInteger(uiRunId) && uiRunId > 0, 'UI should navigate to #/runs/<id> after a successful start');

    // Live run view appears, lists both targets and reaches Completed.
    await page.locator('#run-view').waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#run-tbody tr[data-site-id]').length === 2, null, {
      timeout: 60000,
    });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('#run-status');
        return !!(el && /Completed/.test(el.textContent || ''));
      },
      null,
      { timeout: 120000 },
    );

    const stats = await page.evaluate(() => {
      const text = (id) => {
        const el = document.getElementById(id);
        return el ? (el.textContent || '').trim() : null;
      };
      return {
        total: text('stat-total'),
        tested: text('stat-tested'),
        bucketA: text('stat-bucket-a'),
        bucketB: text('stat-bucket-b'),
        errors: text('stat-errors'),
        manual: text('stat-manual'),
      };
    });
    assert.deepEqual(
      stats,
      { total: '2', tested: '2', bucketA: '1', bucketB: '0', errors: '1', manual: '1' },
      'summary stat cards should reflect the run counters',
    );

    const rowTexts = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('#run-tbody tr[data-site-id]')).map((tr) => ({
          status: tr.getAttribute('data-row-status'),
          text: (tr.textContent || '').replace(/\s+/g, ' ').trim(),
        })),
      );
    let rowsUi = await rowTexts();
    assert.equal(rowsUi.length, 2);
    const combinedText = rowsUi.map((r) => r.text).join('\n');
    // The table renders human-friendly labels ("International-blocked", "Login required") plus
    // the captured raw response; raw sub-label codes appear in the detail view / JSON exports.
    assert.match(combinedText, /International[- ]blocked/i, 'blocked row should show its sub-label');
    assert.match(combinedText, /International cards are not supported/, 'blocked row should show the raw response');
    assert.match(combinedText, /Login required/i, 'login row should show its sub-label');
    assert.match(combinedText, /Login wall detected/, 'login row should show the raw response');
    assert.ok(combinedText.includes(blockedUrl), 'blocked target URL should be listed');
    assert.ok(combinedText.includes(loginUrl), 'login target URL should be listed');
    assert.ok(rowsUi.some((r) => r.status === 'DONE'), 'one DONE row expected');
    assert.ok(rowsUi.some((r) => r.status === 'ERROR'), 'one ERROR row expected');
    assert.ok(rowsUi.some((r) => /Needs review|Manual queue/i.test(r.text)), 'manual row should be flagged for review');

    // Evidence links are rendered in the run table: page/checkout screenshots, session log and
    // DOM snapshot (the DOM link was a late UI gap; keep it covered).
    const errorRowLinks = await page
      .locator('#run-tbody tr[data-row-status="ERROR"] a')
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('href')));
    assert.ok(errorRowLinks.some((href) => /^\/api\/results\/\d+\/screenshot$/.test(String(href))), 'run table should link the page screenshot');
    assert.ok(errorRowLinks.some((href) => /^\/api\/results\/\d+\/log$/.test(String(href))), 'run table should link the session log');
    assert.ok(errorRowLinks.some((href) => /^\/api\/results\/\d+\/dom$/.test(String(href))), 'run table should link the DOM snapshot');
    const doneRowLinks = await page
      .locator('#run-tbody tr[data-row-status="DONE"] a')
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('href')));
    assert.ok(
      doneRowLinks.some((href) => /^\/api\/results\/\d+\/screenshot\?kind=checkout$/.test(String(href))),
      'run table should link the checkout screenshot for a gateway result',
    );

    // Filter tabs operate client-side on the rows returned by the API.
    await page.locator('#tab-a').click();
    await page.waitForFunction(() => document.querySelectorAll('#run-tbody tr[data-site-id]').length === 1, null, {
      timeout: 10000,
    });
    rowsUi = await rowTexts();
    assert.match(rowsUi[0].text, /International[- ]blocked/i);
    assert.equal(await page.locator('#tab-a').getAttribute('aria-selected'), 'true');

    await page.locator('#tab-b').click();
    await page.waitForFunction(() => document.querySelectorAll('#run-tbody tr[data-site-id]').length === 0, null, {
      timeout: 10000,
    });
    const emptyBucketB = await page.locator('#run-tbody').innerText();
    assert.ok(emptyBucketB.trim().length > 0, 'Bucket B filter should show an empty-state message');
    assert.equal(await page.locator('#tab-b').getAttribute('aria-selected'), 'true');

    await page.locator('#tab-errors').click();
    await page.waitForFunction(() => document.querySelectorAll('#run-tbody tr[data-site-id]').length === 1, null, {
      timeout: 10000,
    });
    rowsUi = await rowTexts();
    assert.match(rowsUi[0].text, /Login required/i);

    await page.locator('#tab-all').click();
    await page.waitForFunction(() => document.querySelectorAll('#run-tbody tr[data-site-id]').length === 2, null, {
      timeout: 10000,
    });

    // Export links are enabled and point at the four documented endpoints.
    const exportLinks = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#export-links a[data-export]')).map((a) => ({
        key: a.getAttribute('data-export'),
        href: a.getAttribute('href'),
        disabled: a.getAttribute('aria-disabled'),
        download: a.hasAttribute('download'),
      })),
    );
    assert.equal(exportLinks.length, 4, 'CSV, JSON, Evidence ZIP and Screenshots ZIP links expected');
    const byExportKey = Object.fromEntries(exportLinks.map((e) => [e.key, e]));
    for (const [key, suffix] of [
      ['csv', 'export.csv'],
      ['json', 'export.json'],
      ['evidence', 'export.zip'],
      ['screenshots', 'export/screenshots.zip'],
    ]) {
      assert.ok(byExportKey[key], `export link ${key}`);
      assert.equal(byExportKey[key].href, `/api/runs/${uiRunId}/${suffix}`, `${key} export href`);
      assert.equal(byExportKey[key].disabled, null, `${key} export should be enabled once results exist`);
      assert.equal(byExportKey[key].download, true, `${key} export should trigger a download`);
    }
    const csvFromUi = await httpBuffer(byExportKey.csv.href);
    assert.equal(csvFromUi.status, 200);
    assert.equal(csvFromUi.buffer[0], 0xef, 'UI-linked CSV export should carry the UTF-8 BOM');
    assert.equal(csvFromUi.buffer[1], 0xbb);
    assert.equal(csvFromUi.buffer[2], 0xbf);

    // Card data must not linger in the live DOM or web storage after the run starts. (The inert
    // new-run <template> keeps the demo placeholder "4111 1111 1111 1111", so the live-DOM scan
    // checks the unspaced/dashed PAN and the CVV instead.)
    const liveDom = await page.content();
    const storageDump = await page.evaluate(() => {
      const out = {};
      for (const store of [window.localStorage, window.sessionStorage]) {
        for (let i = 0; i < store.length; i += 1) {
          const key = store.key(i);
          out[key] = store.getItem(key);
        }
      }
      return JSON.stringify(out);
    });
    for (const secret of [PAN_DIGITS, PAN_DASHED, CVV]) {
      assert.equal(liveDom.includes(secret), false, `live UI DOM must not retain ${JSON.stringify(secret)}`);
      assert.equal(storageDump.includes(secret), false, `web storage must not retain ${JSON.stringify(secret)}`);
    }
    assert.equal(
      await page.evaluate(() => Boolean(document.querySelector('#new-run-form'))),
      false,
      'the new-run form (with its card inputs) must be unmounted after navigating to the run view',
    );

    // Manual queue view: the login-wall item for this run offers Open in browser + screenshot + logs.
    await page.goto(baseUrl + '/#/manual', { waitUntil: 'domcontentloaded' });
    const manualSelector = `.manual-card[data-run-id="${uiRunId}"]`;
    await page.locator(manualSelector).waitFor({ state: 'visible', timeout: 20000 });
    const manualCard = page.locator(manualSelector).first();
    const manualText = (await manualCard.innerText()).replace(/\s+/g, ' ');
    assert.match(manualText, /Login required/i);
    assert.match(manualText, /Open in browser/);
    const openLink = manualCard.locator('a.manual-open[data-manual-open="true"]');
    assert.equal(await openLink.count(), 1);
    assert.equal(await openLink.getAttribute('href'), loginUrl, 'Open in browser must target the merchant URL');
    assert.equal(await openLink.getAttribute('target'), '_blank');
    assert.match(String(await openLink.getAttribute('rel')), /noopener/);
    const evidenceHrefs = await manualCard
      .locator('a.evidence-link')
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('href')));
    assert.ok(
      evidenceHrefs.some((href) => /^\/api\/results\/\d+\/log$/.test(String(href))),
      'manual card should link the session log',
    );
    assert.ok(
      evidenceHrefs.some((href) => /^\/api\/results\/\d+\/dom$/.test(String(href))),
      'manual card should link the DOM snapshot',
    );
    const shotHref = await manualCard.locator('a.shot').first().getAttribute('href');
    assert.match(String(shotHref), /^\/api\/results\/\d+\/screenshot$/);
    await page.waitForFunction(
      (selector) => {
        const card = document.querySelector(selector);
        if (!card) return false;
        const img = card.querySelector('img.shot-img');
        return !!(img && img.complete && img.naturalWidth > 0);
      },
      manualSelector,
      { timeout: 15000 },
    );

    // History view lists all runs with summary, run link and exports.
    await page.goto(baseUrl + '/#/history', { waitUntil: 'domcontentloaded' });
    await page.locator(`.run-card[data-run-id="${uiRunId}"]`).waitFor({ state: 'visible', timeout: 20000 });
    const historyCard = page.locator(`.run-card[data-run-id="${uiRunId}"]`).first();
    const historyText = (await historyCard.innerText()).replace(/\s+/g, ' ');
    assert.match(historyText, /Completed/i);
    assert.ok((await page.locator('.run-card').count()) >= 3, 'history should list the UI run, follow-up run and full audit run');
    const openRunHref = await historyCard.locator(`a[href="#/runs/${uiRunId}"]`).first().getAttribute('href');
    assert.equal(openRunHref, `#/runs/${uiRunId}`);
    const historyExportHrefs = await historyCard
      .locator('a[data-export]')
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('href')));
    assert.ok(historyExportHrefs.includes(`/api/runs/${uiRunId}/export.csv`), 'history card should link the CSV export');
    assert.ok(historyExportHrefs.includes(`/api/runs/${uiRunId}/export.zip`), 'history card should link the evidence ZIP');

    assert.deepEqual(browserErrors, [], 'operator UI produced console/page errors:\n' + browserErrors.join('\n'));
  } finally {
    await browser.close();
  }
});
