'use strict';

/**
 * Developer smoke test: runs the state machine directly against the local mock
 * merchant fixture (no SQLite, no HTTP server). Usage:
 *   node scripts/smoke-state-machine.js [scenario ...]
 */

const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

process.env.HEADLESS = process.env.HEADLESS || 'true';
process.env.CAPTURE_TIMEOUT_MS = process.env.CAPTURE_TIMEOUT_MS || '5000';
process.env.RESPONSE_SETTLE_MS = process.env.RESPONSE_SETTLE_MS || '700';
process.env.POLL_INTERVAL_MS = process.env.POLL_INTERVAL_MS || '150';
process.env.RAZORPAY_WAIT_TIMEOUT_MS = process.env.RAZORPAY_WAIT_TIMEOUT_MS || '6000';
process.env.CARD_FIELD_TIMEOUT_MS = process.env.CARD_FIELD_TIMEOUT_MS || '7000';
process.env.NAVIGATION_TIMEOUT_MS = process.env.NAVIGATION_TIMEOUT_MS || '15000';
process.env.ENTRY_NETWORKIDLE_TIMEOUT_MS = process.env.ENTRY_NETWORKIDLE_TIMEOUT_MS || '2000';
process.env.TYPE_MIN_DELAY_MS = process.env.TYPE_MIN_DELAY_MS || '10';
process.env.TYPE_MAX_DELAY_MS = process.env.TYPE_MAX_DELAY_MS || '25';

const { loadConfig } = require('../src/config');
const { SessionManager } = require('../src/session');
const { runStateMachine } = require('../src/stateMachine');
const { normalizeCard, normalizeBilling } = require('../src/validation');
const { createMockMerchant, scenarioUrl, defaultTestCard } = require('../test/fixtures/mock-merchant');

async function main() {
  const config = loadConfig();
  const configDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rzp-smoke-'));
  const mock = await createMockMerchant({ expectedCard: defaultTestCard() });
  const rawCard = defaultTestCard();
  const expiryMatch = rawCard.expiry.match(/^(\d{2})\/(\d{2})$/);
  const normalized = normalizeCard({
    ...rawCard,
    expiry: expiryMatch ? `${expiryMatch[1]}/${expiryMatch[2]}` : rawCard.expiry,
  });
  if (!normalized.ok) {
    console.error('Card normalization failed', normalized.errors);
    process.exit(1);
  }
  const billing = normalizeBilling({}, normalized.card.name).billing;
  const sessionManager = new SessionManager({ config });
  const names = process.argv.slice(2);
  const scenarios = names.length
    ? names
    : [
        'blocked',
        'success',
        'insufficient',
        'otp',
        'noresponse',
        'login',
        'no-razorpay',
        'contact-required',
        'product-flow',
        'cart-flow',
      ];

  let failures = 0;
  for (let i = 0; i < scenarios.length; i += 1) {
    const name = scenarios[i];
    let url;
    let expected;
    if (name === 'login') {
      url = mock.baseUrl + '/login';
      expected = 'ERROR/LOGIN_REQUIRED';
    } else if (name === 'no-razorpay') {
      url = mock.baseUrl + '/no-razorpay';
      expected = 'ERROR/RAZORPAY_NOT_FOUND';
    } else if (name === 'contact-required') {
      url = scenarioUrl(mock.baseUrl, 'success', { page: 'pay', contact: 'required' });
      expected = 'B/SUCCESS';
    } else if (name === 'product-flow') {
      url = scenarioUrl(mock.baseUrl, 'blocked', { page: 'product' });
      expected = 'A/INTERNATIONAL_BLOCKED';
    } else if (name === 'cart-flow') {
      url = scenarioUrl(mock.baseUrl, 'success', { page: 'cart-entry' });
      expected = 'B/SUCCESS';
    } else if (name === 'instant') {
      url = scenarioUrl(mock.baseUrl, 'success', { page: 'product', instant: true });
      expected = 'B/SUCCESS';
    } else if (name === 'banner') {
      url = scenarioUrl(mock.baseUrl, 'blocked', { page: 'pay', banner: true });
      expected = 'A/INTERNATIONAL_BLOCKED';
    } else if (name === 'listing-flow') {
      url = mock.baseUrl + '/?scenario=blocked&banner=1';
      expected = 'A/INTERNATIONAL_BLOCKED';
    } else {
      url = scenarioUrl(mock.baseUrl, name, { page: 'pay' });
      expected = {
        blocked: 'A/INTERNATIONAL_BLOCKED',
        success: 'B/SUCCESS',
        insufficient: 'B/INSUFFICIENT_FUNDS',
        declined: 'B/DECLINED',
        invalid: 'B/INVALID_CARD',
        bank: 'B/BANK_DECLINED',
        '3ds': 'B/3DS_REQUIRED',
        processing: 'B/PROCESSING_ERROR',
        timeout: 'B/TIMEOUT',
        other: 'B/OTHER',
        otp: 'ERROR/OTP_REQUIRED',
        noresponse: 'ERROR/TIMEOUT',
      }[name] || '?';
    }
    const startedAt = Date.now();
    const outcome = await runStateMachine({
      runId: 900 + i,
      site: { id: i + 1, url, domain: '127.0.0.1', proxy: null },
      card: normalized.card,
      billing,
      config,
      sessionManager,
      artifactsRoot: path.join(configDir, 'artifacts'),
    });
    const actual = `${outcome.bucket}/${outcome.subLabel}`;
    const ok = actual === expected;
    if (!ok) failures += 1;
    console.log(
      `${ok ? 'PASS' : 'FAIL'} ${name}: ${actual} (expected ${expected}) ${Date.now() - startedAt}ms raw=${JSON.stringify(
        String(outcome.rawResponse || '').slice(0, 160)
      )}${outcome.error ? ` err=${JSON.stringify(String(outcome.error).slice(0, 120))}` : ''}`
    );
  }
  await sessionManager.stop();
  await mock.close();
  console.log(`Artifacts: ${configDir}`);
  if (failures) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
