'use strict';

/**
 * Railway/container deployment tests: Basic-auth resolution and enforcement,
 * public minimal healthcheck, and Railway host/volume defaults.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { resolveAuth, checkBasicAuth, isRailwayEnv, DEFAULT_USERNAME } = require('../src/auth');
const { startServer, stopServer } = require('../src/server');

const DEPLOY_ENV_KEYS = [
  'APP_USERNAME',
  'APP_PASSWORD',
  'ALLOW_PUBLIC_ACCESS',
  'REQUIRE_AUTH',
  'HOST',
  'PORT',
  'DB_PATH',
  'ARTIFACTS_DIR',
  'RAILWAY_ENVIRONMENT',
  'RAILWAY_VOLUME_MOUNT_PATH',
  'RAILWAY_PROJECT_ID',
  'RAILWAY_SERVICE_ID',
  'RAILWAY_PUBLIC_DOMAIN',
];

function snapshotDeployEnv() {
  const snapshot = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('RAILWAY_') || DEPLOY_ENV_KEYS.includes(key)) snapshot[key] = process.env[key];
  }
  return snapshot;
}

function restoreDeployEnv(snapshot) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('RAILWAY_') || DEPLOY_ENV_KEYS.includes(key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) process.env[key] = value;
}

function clearDeployEnv() {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('RAILWAY_') || DEPLOY_ENV_KEYS.includes(key)) delete process.env[key];
  }
}

function basic(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* best-effort Windows temp cleanup */
  }
}

test('resolveAuth supports local open mode, explicit credentials, generated Railway/container credentials and public override', () => {
  const local = resolveAuth({});
  assert.equal(local.enabled, false);
  assert.equal(local.reason, 'local');
  assert.equal(local.username, null);
  assert.equal(local.password, null);

  const explicit = resolveAuth({ APP_USERNAME: '  ops  ', APP_PASSWORD: '  s3cret  ' });
  assert.deepEqual(
    { enabled: explicit.enabled, username: explicit.username, password: explicit.password, generated: explicit.generated },
    { enabled: true, username: 'ops', password: 's3cret', generated: false }
  );

  const defaultUser = resolveAuth({ APP_PASSWORD: 'pw' });
  assert.equal(defaultUser.username, DEFAULT_USERNAME);

  const railway = resolveAuth({ RAILWAY_ENVIRONMENT: 'production' });
  assert.equal(railway.enabled, true);
  assert.equal(railway.generated, true);
  assert.equal(railway.reason, 'generated');
  assert.equal(railway.username, DEFAULT_USERNAME);
  assert.ok(railway.password.length >= 20);

  const container = resolveAuth({ REQUIRE_AUTH: 'true' });
  assert.equal(container.enabled, true);
  assert.equal(container.generated, true);

  const publicOverride = resolveAuth({ RAILWAY_ENVIRONMENT: 'production', ALLOW_PUBLIC_ACCESS: 'true' });
  assert.equal(publicOverride.enabled, false);
  assert.equal(publicOverride.reason, 'public');

  const explicitWins = resolveAuth({ ALLOW_PUBLIC_ACCESS: 'true', APP_PASSWORD: 'pw' });
  assert.equal(explicitWins.enabled, true);
  assert.equal(explicitWins.generated, false);
});

test('isRailwayEnv detects any RAILWAY_* variable', () => {
  assert.equal(isRailwayEnv({}), false);
  assert.equal(isRailwayEnv({ HOST: '0.0.0.0' }), false);
  assert.equal(isRailwayEnv({ RAILWAY_ENVIRONMENT: 'production' }), true);
  assert.equal(isRailwayEnv({ RAILWAY_VOLUME_MOUNT_PATH: '/data' }), true);
  assert.equal(isRailwayEnv({ RAILWAY_PROJECT_ID: 'abc' }), true);
});

test('checkBasicAuth validates credentials including colons in the password and rejects malformed headers', () => {
  const auth = resolveAuth({ APP_USERNAME: 'operator', APP_PASSWORD: 'pa:ss' });
  assert.equal(checkBasicAuth(undefined, auth), false);
  assert.equal(checkBasicAuth('Bearer something', auth), false);
  assert.equal(checkBasicAuth('Basic !!!not-base64!!!', auth), false);
  assert.equal(checkBasicAuth(basic('operator', 'pa:ss'), auth), true);
  assert.equal(checkBasicAuth(basic('operator', 'wrong'), auth), false);
  assert.equal(checkBasicAuth(basic('other', 'pa:ss'), auth), false);
  assert.equal(checkBasicAuth('Basic ' + Buffer.from('no-colon').toString('base64'), auth), false);
  assert.equal(checkBasicAuth(undefined, resolveAuth({})), true);
});

test('Railway environment switches HOST to 0.0.0.0 and paths under RAILWAY_VOLUME_MOUNT_PATH; explicit values win', () => {
  const snapshot = snapshotDeployEnv();
  const volume = tempDir('rzp-railway-volume-');
  try {
    clearDeployEnv();
    process.env.RAILWAY_ENVIRONMENT = 'production';
    process.env.RAILWAY_VOLUME_MOUNT_PATH = volume;
    const railway = loadConfig();
    assert.equal(railway.host, '0.0.0.0');
    assert.equal(railway.dbPath, path.join(volume, 'audit.sqlite3'));
    assert.equal(railway.artifactsDir, path.join(volume, 'artifacts'));

    process.env.HOST = '127.0.0.1';
    process.env.DB_PATH = path.join(volume, 'custom.sqlite3');
    process.env.ARTIFACTS_DIR = path.join(volume, 'custom-artifacts');
    const explicit = loadConfig();
    assert.equal(explicit.host, '127.0.0.1');
    assert.equal(explicit.dbPath, path.join(volume, 'custom.sqlite3'));
    assert.equal(explicit.artifactsDir, path.join(volume, 'custom-artifacts'));
  } finally {
    restoreDeployEnv(snapshot);
    removeTemp(volume);
  }
});

test('explicit APP_PASSWORD protects UI/API/artifacts while /api/health remains public and minimal', async () => {
  const snapshot = snapshotDeployEnv();
  const dir = tempDir('rzp-deploy-auth-');
  let started = null;
  try {
    clearDeployEnv();
    process.env.APP_USERNAME = 'operator';
    process.env.APP_PASSWORD = 'deploy-secret';
    process.env.HOST = '127.0.0.1';
    process.env.DB_PATH = path.join(dir, 'audit.sqlite3');
    process.env.ARTIFACTS_DIR = path.join(dir, 'artifacts');
    started = await startServer({ port: 0, host: '127.0.0.1' });
    const base = started.url;
    assert.equal(started.auth.enabled, true);
    assert.equal(started.auth.generated, false);

    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);
    assert.equal(typeof healthJson.browser.available, 'boolean');
    assert.equal('executablePath' in healthJson.browser, false);
    assert.equal('activeRunIds' in healthJson, false);

    const proxiedHttps = await fetch(`${base}/api/health`, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(proxiedHttps.status, 200);
    assert.equal(proxiedHttps.headers.get('strict-transport-security'), 'max-age=31536000');

    const authHeader = basic('operator', 'deploy-secret');
    const unauthApi = await fetch(`${base}/api/runs`);
    assert.equal(unauthApi.status, 401);
    assert.match(unauthApi.headers.get('www-authenticate') || '', /^Basic realm=/);
    assert.equal((await unauthApi.json()).error, 'Authentication required.');

    const wrongApi = await fetch(`${base}/api/runs`, { headers: { Authorization: basic('operator', 'wrong') } });
    assert.equal(wrongApi.status, 401);
    assert.equal((await wrongApi.json()).error, 'Authentication required.');

    const authedApi = await fetch(`${base}/api/runs`, { headers: { Authorization: authHeader } });
    assert.equal(authedApi.status, 200);
    assert.ok(Array.isArray((await authedApi.json()).runs));

    const unauthUi = await fetch(`${base}/`);
    assert.equal(unauthUi.status, 401);
    assert.match(unauthUi.headers.get('www-authenticate') || '', /^Basic realm=/);
    assert.match(await unauthUi.text(), /Authentication required/);

    const authedUi = await fetch(`${base}/`, { headers: { Authorization: authHeader } });
    assert.equal(authedUi.status, 200);
    assert.match(await authedUi.text(), /Razorpay International-Block Auditor/);

    // An unauthenticated POST is rejected before the body is processed.
    const unauthPost = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthPost.status, 401);
  } finally {
    if (started) {
      try {
        await stopServer(started.server);
      } catch {
        /* ignore */
      }
    }
    restoreDeployEnv(snapshot);
    removeTemp(dir);
  }
});

test('container/Railway mode generates a working password when APP_PASSWORD is not set', async () => {
  const snapshot = snapshotDeployEnv();
  const dir = tempDir('rzp-deploy-generated-');
  let started = null;
  try {
    clearDeployEnv();
    process.env.REQUIRE_AUTH = 'true';
    process.env.HOST = '127.0.0.1';
    process.env.DB_PATH = path.join(dir, 'audit.sqlite3');
    process.env.ARTIFACTS_DIR = path.join(dir, 'artifacts');
    started = await startServer({ port: 0, host: '127.0.0.1' });
    assert.equal(started.auth.enabled, true);
    assert.equal(started.auth.generated, true);
    assert.equal(started.auth.username, DEFAULT_USERNAME);
    assert.ok(started.auth.password.length >= 20);

    const base = started.url;
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/runs`)).status, 401);
    const authed = await fetch(`${base}/api/runs`, {
      headers: { Authorization: basic(DEFAULT_USERNAME, started.auth.password) },
    });
    assert.equal(authed.status, 200);
    assert.ok(Array.isArray((await authed.json()).runs));
  } finally {
    if (started) {
      try {
        await stopServer(started.server);
      } catch {
        /* ignore */
      }
    }
    restoreDeployEnv(snapshot);
    removeTemp(dir);
  }
});

test('Basic auth works in a real browser: run view loads and screenshot artifacts are served to the authenticated page', { timeout: 120000 }, async () => {
  const snapshot = snapshotDeployEnv();
  const dir = tempDir('rzp-deploy-browser-');
  const fixture = require('./fixtures/mock-merchant.js');
  const { chromium } = require('playwright');
  let merchant = null;
  let started = null;
  let browser = null;
  try {
    clearDeployEnv();
    Object.assign(process.env, {
      APP_USERNAME: 'operator',
      APP_PASSWORD: 'browser-secret',
      HOST: '127.0.0.1',
      DB_PATH: path.join(dir, 'audit.sqlite3'),
      ARTIFACTS_DIR: path.join(dir, 'artifacts'),
      HEADLESS: 'true',
      CONCURRENCY: '1',
      NAVIGATION_TIMEOUT_MS: '15000',
      ENTRY_NETWORKIDLE_TIMEOUT_MS: '1500',
      RAZORPAY_WAIT_TIMEOUT_MS: '5000',
      CARD_FIELD_TIMEOUT_MS: '6000',
      CAPTURE_TIMEOUT_MS: '4500',
      RESPONSE_SETTLE_MS: '500',
      POLL_INTERVAL_MS: '100',
      TYPE_MIN_DELAY_MS: '10',
      TYPE_MAX_DELAY_MS: '25',
      MAX_URLS: '20',
    });
    const card = fixture.defaultTestCard();
    merchant = await fixture.createMockMerchant({ expectedCard: card });
    started = await startServer({ port: 0, host: '127.0.0.1' });
    const base = started.url;
    const authHeader = basic('operator', 'browser-secret');
    const target = fixture.scenarioUrl(merchant.baseUrl, 'success', { page: 'pay' });
    const post = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authHeader },
      body: JSON.stringify({ urlsText: target, card }),
    });
    assert.equal(post.status, 202);
    const runId = (await post.json()).runId;
    assert.ok(Number.isInteger(runId) && runId > 0);

    let detail = null;
    for (let attempt = 0; attempt < 160; attempt += 1) {
      const res = await fetch(`${base}/api/runs/${runId}`, { headers: { Authorization: authHeader } });
      assert.equal(res.status, 200);
      detail = await res.json();
      if (detail.run && detail.run.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(detail.run.status, 'completed');
    const row = detail.results[0];
    assert.equal(row.bucket, 'B');
    assert.equal(row.subLabel, 'SUCCESS');
    assert.ok(row.screenshotUrl);

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      httpCredentials: { username: 'operator', password: 'browser-secret' },
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String(error.message)));
    await page.goto(`${base}/#/runs/${runId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => /Completed/.test(document.querySelector('#run-status')?.textContent || ''),
      null,
      { timeout: 30000 }
    );
    assert.equal(await page.locator('#run-tbody tr[data-site-id]').count(), 1);

    // The page must be able to load authenticated screenshot subresources.
    const image = await page.evaluate(
      (url) =>
        new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve({ ok: true, width: img.naturalWidth, height: img.naturalHeight });
          img.onerror = () => resolve({ ok: false, width: 0, height: 0 });
          img.src = url;
          document.body.appendChild(img);
        }),
      row.screenshotUrl
    );
    assert.equal(image.ok, true, 'authenticated page should load the screenshot artifact');
    assert.ok(image.width > 0 && image.height > 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        /* ignore */
      }
    }
    if (started) {
      try {
        await stopServer(started.server);
      } catch {
        /* ignore */
      }
    }
    if (merchant) {
      try {
        await merchant.close();
      } catch {
        /* ignore */
      }
    }
    restoreDeployEnv(snapshot);
    removeTemp(dir);
  }
});
