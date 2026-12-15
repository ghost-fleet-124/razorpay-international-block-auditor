'use strict';

/**
 * Developer end-to-end smoke: starts the fixture, the real HTTP server and a
 * short run through the public API. Usage: node scripts/smoke-api.js
 */

const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

async function main() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rzp-api-smoke-'));
  process.env.DB_PATH = path.join(dir, 'audit.sqlite3');
  process.env.ARTIFACTS_DIR = path.join(dir, 'artifacts');
  process.env.HEADLESS = 'true';
  process.env.CAPTURE_TIMEOUT_MS = '4000';
  process.env.RESPONSE_SETTLE_MS = '600';
  process.env.POLL_INTERVAL_MS = '150';
  process.env.RAZORPAY_WAIT_TIMEOUT_MS = '6000';
  process.env.CARD_FIELD_TIMEOUT_MS = '7000';
  process.env.NAVIGATION_TIMEOUT_MS = '15000';
  process.env.ENTRY_NETWORKIDLE_TIMEOUT_MS = '2000';
  process.env.TYPE_MIN_DELAY_MS = '10';
  process.env.TYPE_MAX_DELAY_MS = '25';

  const { startServer, stopServer } = require('../src/server');
  const {
    createMockMerchant,
    scenarioUrl,
    defaultTestCard,
  } = require('../test/fixtures/mock-merchant');

  const mock = await createMockMerchant({ expectedCard: defaultTestCard() });
  const started = await startServer({ port: 0, host: '127.0.0.1' });
  const base = started.url;
  const card = defaultTestCard();
  const urls = [
    scenarioUrl(mock.baseUrl, 'blocked', { page: 'pay' }),
    scenarioUrl(mock.baseUrl, 'success', { page: 'pay' }),
    scenarioUrl(mock.baseUrl, 'success', { page: 'pay', contact: 'required' }),
    scenarioUrl(mock.baseUrl, 'otp', { page: 'pay' }),
    mock.baseUrl + '/login',
    mock.baseUrl + '/no-razorpay',
    scenarioUrl(mock.baseUrl, 'noresponse', { page: 'pay' }),
    scenarioUrl(mock.baseUrl, 'success', { page: 'product' }),
    scenarioUrl(mock.baseUrl, 'blocked', { page: 'cart-entry' }),
  ];

  try {
    const health = await fetch(base + '/api/health').then((r) => r.json());
    console.log('health:', JSON.stringify({ ok: health.ok, browserAvailable: health.browser.available }));
    const res = await fetch(base + '/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        urlsText: urls.join('\n'),
        card,
        options: { concurrency: 3, captureTimeoutMs: 4000 },
      }),
    });
    const created = await res.json();
    console.log('created:', res.status, JSON.stringify(created));
    if (!res.ok) throw new Error('run creation failed');
    const runId = created.runId;
    let detail;
    for (let i = 0; i < 120; i += 1) {
      detail = await fetch(`${base}/api/runs/${runId}`).then((r) => r.json());
      if (detail.run.status === 'completed' || detail.run.status === 'interrupted') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    console.log('run:', JSON.stringify(detail.run));
    for (const row of detail.results) {
      console.log(`${row.status} ${row.bucket}/${row.subLabel} ${row.url} raw=${JSON.stringify(String(row.rawResponse || '').slice(0, 100))} shot=${Boolean(row.screenshotUrl)} log=${Boolean(row.logUrl)}`);
    }
    const manual = await fetch(base + '/api/manual').then((r) => r.json());
    console.log('manual:', manual.items.map((i) => `${i.runId}:${i.subLabel}:${i.url}`).join(' | '));
    const csv = await fetch(`${base}/api/runs/${runId}/export.csv`).then((r) => r.text());
    console.log('csv bytes:', cslen(csv), 'header:', csv.split(/\r?\n/)[0].replace(/^\uFEFF/, ''));
    const json = await fetch(`${base}/api/runs/${runId}/export.json`).then((r) => r.json());
    console.log('json results:', json.results.length, 'withLogs:', json.results.filter((r) => r.sessionLog).length);
    const zipRes = await fetch(`${base}/api/runs/${runId}/export.zip`);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    console.log('zip:', zipRes.status, zipBuf.length, 'magic:', zipBuf.subarray(0, 4).toString('hex'));
    const screenshotsRes = await fetch(`${base}/api/runs/${runId}/export/screenshots.zip`);
    const shotBuf = Buffer.from(await screenshotsRes.arrayBuffer());
    console.log('screenshots zip:', screenshotsRes.status, shotBuf.length);
    const firstResult = detail.results.find((r) => r.resultId);
    if (firstResult) {
      const logRes = await fetch(`${base}${firstResult.logUrl}`);
      console.log('log:', logRes.status, (await logRes.text()).length);
      const shotRes = await fetch(`${base}${firstResult.screenshotUrl}`);
      console.log('screenshot:', shotRes.status, shotRes.headers.get('content-type'));
    }
    // Card leakage check over the whole temp dir.
    const digits = card.number.replace(/\D/g, '');
    const hits = [];
    async function walk(current) {
      const entries = await fsp.readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) await walk(full);
        else {
          const data = await fsp.readFile(full);
          const text = data.toString('utf8');
          if (text.includes(digits) || text.includes(card.number) || new RegExp(`cvv["':\\s]+${card.cvv}`, 'i').test(text)) {
            hits.push(full);
          }
        }
      }
    }
    await walk(dir);
    console.log('card leakage files:', hits.length, hits.slice(0, 5));
  } finally {
    await stopServer(started.server);
    await mock.close();
    console.log('dir:', dir);
  }
}

function cslen(value) {
  return Buffer.byteLength(value, 'utf8');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
