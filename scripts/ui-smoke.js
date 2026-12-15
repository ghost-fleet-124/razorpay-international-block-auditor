'use strict';

/** Developer UI smoke: drives the real UI against the real server + fixture. */

const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

async function main() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rzp-ui-smoke-'));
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

  const { chromium } = require('playwright');
  const { startServer, stopServer } = require('../src/server');
  const { createMockMerchant, scenarioUrl, defaultTestCard } = require('../test/fixtures/mock-merchant');

  const mock = await createMockMerchant({ expectedCard: defaultTestCard() });
  const started = await startServer({ port: 0, host: '127.0.0.1' });
  const base = started.url;
  const card = defaultTestCard();
  const urls = [
    scenarioUrl(mock.baseUrl, 'blocked', { page: 'pay' }),
    scenarioUrl(mock.baseUrl, 'success', { page: 'pay' }),
    mock.baseUrl + '/login',
  ];
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push('pageerror: ' + err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push('console: ' + msg.text());
  });
  try {
    await page.goto(base + '/#/new', { waitUntil: 'networkidle' });
    await page.screenshot({ path: path.join(dir, 'ui-new.png'), fullPage: true });
    console.log('new view title:', await page.title());
    await page.fill('#urls-input', urls.join('\n'));
    await page.fill('#card-number', card.number);
    await page.fill('#card-expiry', card.expiry);
    await page.fill('#card-cvv', card.cvv);
    await page.fill('#card-name', card.name);
    await page.click('#start-run-btn');
    await page.waitForFunction(() => location.hash.startsWith('#/runs/'), null, { timeout: 15000 });
    const runId = Number((await page.evaluate(() => location.hash)).split('/').pop());
    console.log('navigated to run', runId);
    for (let i = 0; i < 80; i += 1) {
      const detail = await fetch(`${base}/api/runs/${runId}`).then((r) => r.json());
      if (detail.run.status === 'completed') break;
      await page.waitForTimeout(500);
    }
    await page.waitForTimeout(1600);
    await page.screenshot({ path: path.join(dir, 'ui-run.png'), fullPage: false });
    const rows = await page.locator('.run-table tbody tr').count();
    const bodyText = await page.locator('body').innerText();
    console.log('rows:', rows, 'has bucket text:', /INTERNATIONAL-BLOCKED|Bucket A|LOGIN_REQUIRED|Needs review/i.test(bodyText));
    console.log('body excerpt:', bodyText.replace(/\s+/g, ' ').slice(0, 500));
    // Filter Bucket A
    const filterA = page.locator('.filter-tab[data-filter="a"]');
    if (await filterA.count()) {
      await filterA.first().click();
      await page.waitForTimeout(300);
      console.log('filtered A rows:', await page.locator('.run-table tbody tr').count());
      await page.screenshot({ path: path.join(dir, 'ui-run-filter-a.png'), fullPage: false });
    } else {
      console.log('filterA not found');
    }
    // Manual queue
    await page.locator('a[data-nav="manual"]').first().click();
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(dir, 'ui-manual.png'), fullPage: true });
    console.log('manual url:', page.url());
    const manualText = await page.locator('body').innerText();
    console.log('manual excerpt:', manualText.replace(/\s+/g, ' ').slice(0, 500));
    console.log('open-in-browser links:', await page.locator('a[target="_blank"]').count());
    // History
    await page.locator('a[data-nav="history"]').first().click();
    await page.waitForTimeout(1000);
    await page.screenshot({ path: path.join(dir, 'ui-history.png'), fullPage: true });
    console.log('history excerpt:', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 400));
    console.log('ui errors:', errors);
  } finally {
    await browser.close();
    await stopServer(started.server);
    await mock.close();
    console.log('dir:', dir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
