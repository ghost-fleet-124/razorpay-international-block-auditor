'use strict';

/**
 * Real-browser regression tests for the security/robustness hardening:
 *  - card fields are CSS-masked before screenshots in inline, bracket-named and
 *    open-shadow-root checkouts (verified via a MutationObserver report from
 *    the page, not just by assuming the masking code ran);
 *  - DOM snapshots do not contain the card data;
 *  - a busy-loop renderer is bounded by the per-site watchdog.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.HEADLESS = 'true';
process.env.CAPTURE_TIMEOUT_MS = '2500';
process.env.RESPONSE_SETTLE_MS = '300';
process.env.POLL_INTERVAL_MS = '100';
process.env.RAZORPAY_WAIT_TIMEOUT_MS = '3000';
process.env.CARD_FIELD_TIMEOUT_MS = '4000';
process.env.NAVIGATION_TIMEOUT_MS = '10000';
process.env.ENTRY_NETWORKIDLE_TIMEOUT_MS = '1000';
process.env.TYPE_MIN_DELAY_MS = '5';
process.env.TYPE_MAX_DELAY_MS = '12';

const { loadConfig } = require('../src/config');
const { SessionManager } = require('../src/session');
const { runStateMachine } = require('../src/stateMachine');
const { normalizeCard, normalizeBilling } = require('../src/validation');

const CARD = {
  number: '4111 1111 1111 1111',
  expiry: '12/29',
  cvv: '7391',
  name: 'Ops Test Card',
};

const NORMALIZED_CARD = normalizeCard(CARD);
if (!NORMALIZED_CARD.ok) throw new Error('Test card failed validation: ' + JSON.stringify(NORMALIZED_CARD.errors));
const BILLING = normalizeBilling({}, NORMALIZED_CARD.card.name).billing;

let server;
let baseUrl;
let sessionManager;
let reports = [];

const REPORT_SCRIPT = String.raw`
<script>
window.__attachObservers = function (root) {
  var inputs = root.querySelectorAll('input');
  inputs.forEach(function (el) {
    if (el.getAttribute('name') === 'otp') return;
    var sent = false;
    var report = function () {
      if (sent) return;
      if (el.getAttribute('data-rzp-masked') !== '1') return;
      sent = true;
      var cs = window.getComputedStyle(el);
      var ts = cs.webkitTextSecurity || cs.getPropertyValue('-webkit-text-security') || cs.getPropertyValue('text-security');
      fetch('/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: el.getAttribute('name') || '', textSecurity: String(ts || ''), masked: true }),
      }).catch(function () {});
    };
    new MutationObserver(report).observe(el, { attributes: true, attributeFilter: ['style', 'data-rzp-masked'] });
    report();
  });
};
window.__attachObservers(document);
</script>
`;

function inputsMarkup(variant) {
  if (variant === 'bracket') {
    return (
      '<div class="fields">' +
      '<label for="n">Card Number</label><input id="n" name="card[number]" placeholder="Card Number">' +
      '<label for="e">Expiry</label><input id="e" name="card[expiry]" placeholder="MM/YY">' +
      '<label for="c">CVV</label><input id="c" name="card[cvv]" placeholder="CVV">' +
      '<label for="m">Name</label><input id="m" name="card[name]" placeholder="Name">' +
      '</div>'
    );
  }
  return (
    '<div class="fields">' +
    '<input name="card.number" placeholder="Card Number" autocomplete="cc-number">' +
    '<input name="card.expiry" placeholder="MM/YY" autocomplete="cc-exp">' +
    '<input name="card.cvv" placeholder="CVV" autocomplete="cc-csc">' +
    '<input name="card.name" placeholder="Name on Card" autocomplete="cc-name">' +
    '</div>'
  );
}

function pageHtml(variant) {
  if (variant === 'busy') {
    return (
      '<!doctype html><html><body><h1>Busy merchant</h1>' +
      '<script>setTimeout(function () { while (true) {} }, 300);</script></body></html>'
    );
  }
  if (variant === 'payment-page') {
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Payment Page</title>
<style>
  body { font-family: Arial, sans-serif; margin: 24px; }
  .razorpay-container { border: 1px solid #999; padding: 16px; width: 420px; margin-top: 16px; }
  input { display: block; margin: 6px 0 10px; padding: 6px; font-size: 14px; }
  button { padding: 8px 14px; font-size: 14px; }
</style></head>
<body>
  <h1>Payment Page</h1>
  <input type="number" name="amount" placeholder="Enter Amount" aria-label="Enter your Amount">
  <input type="text" name="email" placeholder="Email" aria-label="Enter your Email">
  <input type="tel" placeholder="Phone" aria-label="Enter your Phone">
  <input type="text" name="purpose" placeholder="Purpose" aria-label="Enter your Purpose">
  <button type="button" id="page-pay-btn">Pay Now</button>
  <p id="prefill-error" hidden>Please fill all required fields</p>
  <div class="razorpay-container" id="razorpay-checkout" hidden>
    <h2>Pay with card</h2>
    ${inputsMarkup('inline')}
    <button type="button" id="pay-btn">Continue</button>
    <div id="otp-box" hidden>
      <p>Enter OTP sent to your mobile number</p>
      <input name="otp" autocomplete="one-time-code" placeholder="Enter OTP">
      <button type="button">Verify</button>
    </div>
  </div>
  <iframe src="/mock-razorpay/v1/checkout/public" style="display:none" title="preloaded checkout"></iframe>
  <script>
    document.getElementById('page-pay-btn').addEventListener('click', function () {
      var amount = (document.querySelector('input[placeholder*="amount" i]') || {}).value || '';
      var email = (document.querySelector('input[name="email"]') || {}).value || '';
      var phone = (document.querySelector('input[type="tel"]') || {}).value || '';
      var purpose = (document.querySelector('input[name="purpose"]') || {}).value || '';
      if (!amount.trim() || !email.trim() || !phone.trim() || !purpose.trim()) {
        document.getElementById('prefill-error').hidden = false;
        return;
      }
      document.getElementById('prefill-error').hidden = true;
      document.getElementById('razorpay-checkout').hidden = false;
      document.getElementById('page-pay-btn').hidden = true;
    });
    document.getElementById('pay-btn').addEventListener('click', function () {
      setTimeout(function () { document.getElementById('otp-box').hidden = false; }, 100);
    });
  </script>
  ${REPORT_SCRIPT}
</body></html>`;
    return html;
  }
  const inputs = inputsMarkup(variant);
  const isGateway = variant === 'gateway';
  const isRisk = variant === 'risk';
  const shadowScript =
    variant === 'shadow'
      ? `<script>
(function () {
  var host = document.getElementById('host');
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>input{display:block;margin:6px;padding:6px;font-size:14px}</style>' + ${JSON.stringify(inputs)};
  window.__attachObservers(root);
})();
</script>`
      : '';
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Hardening Checkout</title>
<style>
  body { font-family: Arial, sans-serif; margin: 24px; }
  .razorpay-container { border: 1px solid #999; padding: 16px; width: 420px; }
  input { display: block; margin: 6px 0 10px; padding: 6px; font-size: 14px; }
  button { padding: 8px 14px; font-size: 14px; }
</style></head>
<body>
  <h1>Payment</h1>
  ${variant === 'bracket' ? inputs : ''}
  <div class="razorpay-container" id="razorpay-checkout">
    <h2>Pay with card</h2>
    ${variant === 'inline' || isGateway || isRisk ? inputs : ''}
    ${variant === 'shadow' ? '<div id="host"></div>' : ''}
    <button type="button" id="pay-btn">Pay Now</button>
    <div id="otp-box" hidden>
      <p>Enter OTP sent to your mobile number</p>
      <input name="otp" autocomplete="one-time-code" placeholder="Enter OTP">
      <button type="button">Verify</button>
    </div>
  </div>
  <script>
    document.getElementById('pay-btn').addEventListener('click', function () {
      ${
        isGateway || isRisk
          ? `fetch('/mock-razorpay/v1/standard_checkout/payments/create/ajax?scenario=${isRisk ? 'risk' : 'international'}', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'method=card&order_id=order_test' }).catch(function () {});`
          : "setTimeout(function () { document.getElementById('otp-box').hidden = false; }, 100);"
      }
    });
  </script>
  ${REPORT_SCRIPT}
  ${shadowScript}
</body></html>`;
}

async function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
  });
}

test.before(async () => {
  server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/report') {
      try {
        const body = await readBody(req);
        reports.push(JSON.parse(body));
      } catch {
        /* ignore malformed test report */
      }
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url.startsWith('/mock-razorpay/v1/standard_checkout/payments/create/ajax')) {
      await readBody(req);
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      const risk = req.url.includes('scenario=risk');
      res.end(
        JSON.stringify({
          error: risk
            ? {
                code: 'BAD_REQUEST_ERROR',
                description: "Your payment didn't go through as it was declined due to potential risk. Try another payment method.",
                step: 'payment_initiation',
                reason: 'payment_risk_check_failed',
                source: 'internal',
              }
            : {
                code: 'BAD_REQUEST_ERROR',
                description: 'International cards are not supported. Please contact our support team for help',
                step: 'payment_initiation',
                reason: 'international_transaction_not_allowed',
                source: 'business',
              },
        })
      );
      return;
    }
    const variant = req.url.includes('/busy')
      ? 'busy'
      : req.url.includes('/shadow')
        ? 'shadow'
        : req.url.includes('/bracket')
          ? 'bracket'
          : req.url.includes('/gateway')
            ? 'gateway'
            : req.url.includes('/risk')
              ? 'risk'
              : req.url.includes('/payment-page')
                ? 'payment-page'
                : 'inline';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml(variant));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  sessionManager = new SessionManager({ config: loadConfig() });
});

test.after(async () => {
  try {
    await sessionManager.stop();
  } catch {
    /* ignore */
  }
  await new Promise((resolve) => {
    try {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch {
      resolve();
    }
  });
});

async function runVariant(variant) {
  reports = [];
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `rzp-browser-hardening-${variant}-`));
  const outcome = await runStateMachine({
    runId: 800,
    site: { id: 1, url: `${baseUrl}/${variant}`, domain: '127.0.0.1', proxy: null },
    card: NORMALIZED_CARD.card,
    billing: BILLING,
    config: loadConfig(),
    sessionManager,
    artifactsRoot: path.join(dir, 'artifacts'),
  });
  // Let the observer's fetch('/report') requests settle before reading reports.
  await new Promise((resolve) => setTimeout(resolve, 250));
  return { dir, outcome };
}

for (const variant of ['inline', 'bracket', 'shadow']) {
  test(`${variant} checkout masks all four card fields before screenshot and DOM capture`, { timeout: 45000 }, async () => {
    const { dir, outcome } = await runVariant(variant);
    const expectedNames =
      variant === 'bracket'
        ? ['card[number]', 'card[expiry]', 'card[cvv]', 'card[name]']
        : ['card.number', 'card.expiry', 'card.cvv', 'card.name'];

    assert.equal(outcome.bucket, 'ERROR');
    assert.equal(outcome.subLabel, 'OTP_REQUIRED');
    assert.ok(outcome.screenshotPath, 'screenshot should be captured');
    assert.ok(outcome.domSnapshotPath, 'DOM snapshot should be captured');
    assert.ok(outcome.logPath, 'session log should be captured');

    // The page itself reported the computed text-security style for each field
    // after our masking pass. This is direct evidence that values render as dots.
    for (const name of expectedNames) {
      const report = reports.find((entry) => entry && entry.name === name);
      assert.ok(report, `missing masking report for ${name}; got ${JSON.stringify(reports)}`);
      assert.equal(report.masked, true);
      assert.equal(String(report.textSecurity).toLowerCase(), 'disc', `${name} must use text-security: disc`);
    }

    const log = JSON.parse(await fsp.readFile(path.join(dir, 'artifacts', outcome.logPath), 'utf8'));
    assert.equal(log.artifacts.masking.ok, true);
    assert.equal(log.artifacts.masking.evidenceFailures, 0);
    assert.equal(log.cardFields.length, 4);
    assert.ok(log.cardFields.every((field) => field.verified === true));

    const screenshot = await fsp.readFile(path.join(dir, 'artifacts', outcome.screenshotPath));
    assert.ok(screenshot.length > 1000, 'screenshot should be a real image');

    const dom = await fsp.readFile(path.join(dir, 'artifacts', outcome.domSnapshotPath), 'utf8');
    for (const sensitive of ['4111111111111111', '4111 1111 1111 1111', CARD.name, CARD.expiry, CARD.cvv, 'value="7391"']) {
      assert.equal(dom.includes(sensitive), false, `DOM snapshot must not contain ${JSON.stringify(sensitive)}`);
    }
  });
}

test('Razorpay create/ajax international-block response is classified immediately without waiting for the capture timeout', { timeout: 45000 }, async () => {
  const previousTimeout = process.env.CAPTURE_TIMEOUT_MS;
  process.env.CAPTURE_TIMEOUT_MS = '15000';
  let dir;
  let outcome;
  let elapsed;
  try {
    const started = Date.now();
    ({ dir, outcome } = await runVariant('gateway'));
    elapsed = Date.now() - started;
  } finally {
    if (previousTimeout === undefined) delete process.env.CAPTURE_TIMEOUT_MS;
    else process.env.CAPTURE_TIMEOUT_MS = previousTimeout;
  }
  assert.equal(outcome.bucket, 'A');
  assert.equal(outcome.subLabel, 'INTERNATIONAL_BLOCKED');
  const internationalPayload = JSON.parse(outcome.rawResponse);
  assert.equal(internationalPayload.error.code, 'BAD_REQUEST_ERROR');
  assert.equal(internationalPayload.error.step, 'payment_initiation');
  assert.equal(
    internationalPayload.error.description,
    'International cards are not supported. Please contact our support team for help'
  );
  assert.equal(internationalPayload.error.reason, 'international_transaction_not_allowed');
  assert.equal(internationalPayload.error.source, 'business');
  // Without the early terminal signal this run would consume the 15 s capture window.
  assert.ok(elapsed < 9000, `expected early classification, took ${elapsed} ms`);
  assert.ok(outcome.logPath, 'session log should be written');
  const log = JSON.parse(await fsp.readFile(path.join(dir, 'artifacts', outcome.logPath), 'utf8'));
  assert.equal(log.capture.earlyTerminal, true);
  assert.equal(log.capture.terminalReached, true);
  assert.equal(log.capture.timedOut, false);
  assert.equal(log.capture.gatewaySignal, 'international_blocked');
  assert.equal(log.gatewaySignal.kind, 'international_blocked');
  assert.equal(log.gatewaySignal.reason, 'international_transaction_not_allowed');
  assert.equal(log.gatewaySignal.source, 'business');
  assert.equal(log.gatewaySignal.status, 400);
  assert.equal(log.classification.rawResponse, outcome.rawResponse);
});

test('Razorpay create/ajax risk decline is stored as the exact JSON reason, not an international block', { timeout: 45000 }, async () => {
  const previousTimeout = process.env.CAPTURE_TIMEOUT_MS;
  process.env.CAPTURE_TIMEOUT_MS = '15000';
  let dir;
  let outcome;
  let elapsed;
  try {
    const started = Date.now();
    ({ dir, outcome } = await runVariant('risk'));
    elapsed = Date.now() - started;
  } finally {
    if (previousTimeout === undefined) delete process.env.CAPTURE_TIMEOUT_MS;
    else process.env.CAPTURE_TIMEOUT_MS = previousTimeout;
  }
  // A risk decline is a terminal non-A response; it must never be reported as
  // an international block or as proof that international cards are accepted.
  assert.equal(outcome.bucket, 'B');
  assert.equal(outcome.subLabel, 'DECLINED');
  const payload = JSON.parse(outcome.rawResponse);
  assert.equal(payload.error.code, 'BAD_REQUEST_ERROR');
  assert.equal(payload.error.step, 'payment_initiation');
  assert.equal(
    payload.error.description,
    "Your payment didn't go through as it was declined due to potential risk. Try another payment method."
  );
  assert.equal(payload.error.reason, 'payment_risk_check_failed');
  assert.equal(payload.error.source, 'internal');
  assert.ok(elapsed < 9000, `expected early classification, took ${elapsed} ms`);
  assert.ok(outcome.logPath, 'session log should be written');
  const log = JSON.parse(await fsp.readFile(path.join(dir, 'artifacts', outcome.logPath), 'utf8'));
  assert.equal(log.capture.earlyTerminal, true);
  assert.equal(log.capture.terminalReached, true);
  assert.equal(log.capture.timedOut, false);
  assert.equal(log.capture.gatewaySignal, 'risk_declined');
  assert.equal(log.gatewaySignal.kind, 'risk_declined');
  assert.equal(log.gatewaySignal.reason, 'payment_risk_check_failed');
  assert.equal(log.gatewaySignal.source, 'internal');
  assert.equal(log.classification.rawResponse, outcome.rawResponse);
  assert.equal(log.classification.bucket, 'B');
});

test('Payment Page: hidden preloaded checkout is not treated as open and required pre-checkout fields are filled before Pay', { timeout: 45000 }, async () => {
  const { dir, outcome } = await runVariant('payment-page');
  assert.equal(outcome.bucket, 'ERROR');
  assert.equal(outcome.subLabel, 'OTP_REQUIRED');
  assert.ok(outcome.logPath, 'session log should be written');
  const log = JSON.parse(await fsp.readFile(path.join(dir, 'artifacts', outcome.logPath), 'utf8'));
  const prefillFills = log.actions.filter((action) => action.action === 'prefill_payment_page' && action.filled === true);
  assert.deepEqual(
    prefillFills.map((action) => action.field).sort(),
    ['amount', 'email', 'phone', 'purpose'],
    'Payment Page amount/email/phone/purpose must be filled before clicking Pay'
  );
  assert.ok(
    log.actions.some((action) => action.action === 'click_pay_entry'),
    'the Payment Page Pay button must be clicked rather than treating the hidden preloaded iframe as an open checkout'
  );
  assert.equal(
    log.actions.some((action) => action.action === 'card_form_not_found'),
    false,
    'card form must be found after the checkout opens'
  );
  assert.equal(log.cardFields.length, 4, 'the mock card form fills number, expiry, CVV and name');
  assert.ok(log.cardFields.every((field) => field.verified === true));
});

test('busy-loop renderer is bounded by the per-site watchdog and recorded as ERROR/TIMEOUT', { timeout: 45000 }, async () => {
  const previous = process.env.SITE_TIMEOUT_MS;
  process.env.SITE_TIMEOUT_MS = '5000';
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rzp-browser-watchdog-'));
  const started = Date.now();
  let outcome;
  try {
    outcome = await runStateMachine({
      runId: 801,
      site: { id: 1, url: `${baseUrl}/busy`, domain: '127.0.0.1', proxy: null },
      card: NORMALIZED_CARD.card,
      billing: BILLING,
      config: loadConfig(),
      sessionManager,
      artifactsRoot: path.join(dir, 'artifacts'),
    });
  } finally {
    if (previous === undefined) delete process.env.SITE_TIMEOUT_MS;
    else process.env.SITE_TIMEOUT_MS = previous;
  }
  const elapsed = Date.now() - started;
  assert.equal(outcome.bucket, 'ERROR');
  assert.equal(outcome.subLabel, 'TIMEOUT');
  assert.match(outcome.rawResponse, /Hard timeout|TIMEOUT/);
  assert.ok(elapsed >= 4500, `watchdog fired too early (${elapsed} ms)`);
  assert.ok(elapsed < 20000, `watchdog did not bound the busy-loop site (${elapsed} ms)`);
  assert.ok(outcome.logPath, 'session log should still be written');
  const log = JSON.parse(await fsp.readFile(path.join(dir, 'artifacts', outcome.logPath), 'utf8'));
  assert.ok(log.hardTimeout, 'session log should record the hard timeout');
  assert.equal(log.outcome.subLabel, 'TIMEOUT');
});
