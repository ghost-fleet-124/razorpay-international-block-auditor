'use strict';

/**
 * Regression coverage for the audit hardening fixes: page-copy Bucket A
 * scoring, card-data redaction, malformed-proxy redaction, manual-queue
 * pagination, lightweight run polling, and UI pagination wiring.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  selectPrimaryCandidate,
  selectTerminalCandidate,
  redactSensitiveText,
  extractRazorpayGatewaySignal,
} = require('../src/capture');
const { parseTargets } = require('../src/urls');
const db = require('../src/db');

function cand(text, extra) {
  return {
    text,
    origin: 'visible',
    source: 'page:test',
    container: false,
    modal: false,
    razorpayFrame: false,
    razorpaySurface: false,
    urlOutcome: null,
    ...(extra || {}),
  };
}

test('positive international marketing copy never outranks a strong success response', () => {
  const marketing = cand('We accept international cards and international transactions.', { container: true });
  const success = cand('Payment successful. Thank you for your payment.', { razorpayFrame: true });
  const primary = selectPrimaryCandidate([marketing, success]);
  assert.ok(primary);
  assert.equal(primary.candidate.text, success.text);
  assert.equal(selectTerminalCandidate([marketing, success]).candidate.text, success.text);
});

test('marketing-only international copy does not produce a primary or terminal candidate', () => {
  const marketing = cand('We accept international cards and international transactions.', { container: true });
  assert.equal(selectPrimaryCandidate([marketing]), null);
  assert.equal(selectTerminalCandidate([marketing]), null);
});

test('exact bare required phrases and negative parent-page errors still classify as Bucket A', () => {
  for (const text of [
    'International cards',
    'International transactions',
    'Cross-border',
    'International cards are not supported at this merchant',
  ]) {
    const primary = selectPrimaryCandidate([cand(text)]);
    assert.ok(primary, `expected a primary for ${JSON.stringify(text)}`);
    assert.equal(primary.candidate.text, text);
    assert.equal(primary.reason, 'weak-bucket-a-visible');
  }
});

test('inline Razorpay-surface text and gateway network responses are trusted A evidence', () => {
  const inline = cand('International cards', { razorpaySurface: true });
  assert.equal(selectPrimaryCandidate([inline]).reason, 'bucket-a-visible');

  const network = {
    text: 'international payments not allowed',
    origin: 'network',
    source: 'network:POST https://api.razorpay.com/v1/payments',
    container: false,
    modal: false,
    razorpayFrame: false,
    razorpaySurface: false,
    urlOutcome: null,
  };
  assert.equal(selectPrimaryCandidate([network]).reason, 'bucket-a-network');
});

test('redactSensitiveText removes PAN variants, cardholder name, expiry and CVV forms', () => {
  const card = {
    number: '4111111111111111',
    expiry: '12/29',
    expiryFour: '12/2029',
    cvv: '123',
    name: 'Ops Test Card',
  };
  const samples = [
    'Card 4111 1111 1111 1111 declined',
    'Card 4111.1111.1111.1111 declined',
    'Card 4111/1111/1111/1111 declined',
    'Card 4111_1111_1111_1111 declined',
    '{"card":{"number":"4111111111111111","cvv":"123"}}',
    'cvv 123 for Ops Test Card exp 12/29',
    'expiry 12/2029 value="123"',
  ];
  for (const sample of samples) {
    const out = redactSensitiveText(sample, card);
    assert.equal(/4111[\s.\-_/]*1111[\s.\-_/]*1111[\s.\-_/]*1111/.test(out), false, out);
    assert.equal(out.includes('Ops Test Card'), false, out);
    assert.equal(out.includes('12/29'), false, out);
    assert.equal(out.includes('12/2029'), false, out);
    assert.equal(out.includes('cvv 123'), false, out);
    assert.equal(out.includes('value="123"'), false, out);
    assert.match(out, /\[REDACTED_/);
  }
});

test('malformed proxy credentials are removed from ignored-line reports', () => {
  const lines = [
    'https://ok.example | http://alice:pa/ss@proxy.example:8080',
    'https://ok.example | http://alice:pa?ss@proxy.example:8080',
    'https://ok.example | http://alice:pa#ss@proxy.example:8080',
    'https://alice:s3cr3t@/x',
    'not a url alice:s3cr3t@proxy.example:8080',
  ];
  for (const line of lines) {
    const result = parseTargets({ urlsText: line, maxUrls: 2000 });
    const serialized = JSON.stringify(result.ignored);
    for (const secret of ['alice', 's3cr3t', 'pa/ss', 'pa?ss', 'pa#ss']) {
      assert.equal(serialized.includes(secret), false, `${line} -> ${serialized}`);
    }
  }
});

test('Razorpay create/ajax gateway signals distinguish international blocks, risk declines and generic errors', () => {
  const url = 'https://api.razorpay.com/v1/standard_checkout/payments/create/ajax?key_id=rzp_live_test';
  const signal = (error, status = 400) =>
    extractRazorpayGatewaySignal(JSON.stringify({ error }), 'application/json', url, 'POST', status);

  const international = signal({
    code: 'BAD_REQUEST_ERROR',
    description: 'International cards are not supported. Please contact our support team for help',
    step: 'payment_initiation',
    reason: 'international_transaction_not_allowed',
    source: 'business',
  });
  assert.ok(international);
  assert.equal(international.kind, 'international_blocked');
  assert.equal(international.reason, 'international_transaction_not_allowed');
  assert.equal(international.source, 'business');
  assert.equal(international.status, 400);

  // Versioned standard-checkout paths are handled the same way.
  const v2Signal = extractRazorpayGatewaySignal(
    JSON.stringify({ error: { code: 'BAD_REQUEST_ERROR', description: 'International cards are not supported', reason: 'international_transaction_not_allowed', source: 'business' } }),
    'application/json',
    'https://api.razorpay.com/v2/standard_checkout/payments/create/ajax?key_id=rzp_test',
    'POST',
    400
  );
  assert.ok(v2Signal);
  assert.equal(v2Signal.kind, 'international_blocked');

  const risk = signal({
    code: 'BAD_REQUEST_ERROR',
    description: "Your payment didn't go through as it was declined due to potential risk. Try another payment method.",
    step: 'payment_initiation',
    reason: 'payment_risk_check_failed',
    source: 'internal',
  });
  assert.ok(risk);
  assert.equal(risk.kind, 'risk_declined');
  assert.equal(risk.reason, 'payment_risk_check_failed');

  const generic = signal({ code: 'BAD_REQUEST_ERROR', description: 'Something went wrong', reason: 'some_other_error' });
  assert.equal(generic.kind, 'gateway_error');

  // A successful create/ajax response is a redirect/auth step, not terminal.
  assert.equal(
    extractRazorpayGatewaySignal(
      JSON.stringify({ payment_id: 'pay_test', redirect: true, request: { url: '/pg_router/v1/payments/pay_test/authenticate' } }),
      'application/json',
      url,
      'POST',
      200
    ),
    null
  );
  // Other Razorpay endpoints are not treated as this signal.
  assert.equal(
    extractRazorpayGatewaySignal(
      JSON.stringify({ error: { reason: 'international_transaction_not_allowed', description: 'International cards are not supported' } }),
      'application/json',
      'https://api.razorpay.com/v2/standard_checkout/preferences',
      'POST',
      400
    ),
    null
  );
});

test('manual queue offset pages cover all items and the light run query omits audit blobs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzp-hardening-'));
  try {
    db.initDb(path.join(dir, 'audit.sqlite3'));
    const targets = Array.from({ length: 5 }, (_, index) => ({
      url: `https://m${index}.example/checkout`,
      domain: `m${index}.example`,
    }));
    const created = db.createRun({ targets, concurrency: 1, captureTimeoutMs: 45000 });
    db.markRunRunning(created.runId);
    for (let index = 0; index < targets.length; index += 1) {
      db.saveResult({
        runId: created.runId,
        siteId: created.siteIds[index].siteId,
        bucket: 'ERROR',
        subLabel: 'LOGIN_REQUIRED',
        rawResponse: `Login wall ${index}`,
        error: null,
        screenshotPath: null,
        checkoutScreenshotPath: null,
        logPath: null,
        domSnapshotPath: null,
        testedAt: new Date(Date.now() + index * 1000).toISOString(),
        durationMs: 1000,
        matchedSelectors: [{ field: 'number', selector: 'input[name="card.number"]' }],
        responseCandidates: [{ text: 'candidate', origin: 'visible' }],
      });
    }
    db.finishRun(created.runId, 'completed');

    const page0 = db.getManualQueue({ limit: 2, offset: 0 });
    const page1 = db.getManualQueue({ limit: 2, offset: 2 });
    const page2 = db.getManualQueue({ limit: 2, offset: 4 });
    assert.equal(page0.length, 2);
    assert.equal(page1.length, 2);
    assert.equal(page2.length, 1);
    const ids = new Set([...page0, ...page1, ...page2].map((item) => item.resultId));
    assert.equal(ids.size, 5);
    const all = [...page0, ...page1, ...page2].map((item) => item.testedAt);
    assert.deepEqual(all.slice().sort().reverse(), all, 'manual queue must stay newest-first across pages');

    const fullRows = db.getRunResults(created.runId);
    const lightRows = db.getRunResults(created.runId, { light: true });
    assert.equal(fullRows.length, 5);
    assert.equal(lightRows.length, 5);
    assert.equal(fullRows[0].responseCandidates.length, 1);
    assert.equal(lightRows[0].responseCandidates.length, 0);
    assert.equal(lightRows[0].matchedSelectors.length, 0);
    assert.equal(lightRows[0].url, fullRows[0].url);
  } finally {
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('operator UI wires manual-queue pagination and the 200-run history window', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /MANUAL_PAGE_SIZE\s*=\s*500/);
  assert.match(html, /id:\s*'manual-load-more'/);
  assert.match(html, /\/api\/manual\?limit='\s*\+\s*MANUAL_PAGE_SIZE\s*\+\s*'&offset='/);
  assert.match(html, /\/api\/runs\?limit=200/);
  assert.equal(html.includes('/api/runs?limit=50'), false);
  assert.match(html, /function parseGatewayErrorResponse\(/);
  assert.match(html, /function formatGatewayResponse\(/);
  assert.match(html, /Gateway response \(exact\)/);
  assert.match(html, /formatGatewayResponse\(raw, 'summary'\)/);
});
