'use strict';

/**
 * Unit tests for src/validation.js: card/expiry/billing normalisation and the POST /api/runs
 * request validator. Expected behaviour follows docs/API_CONTRACT.md and
 * docs/INTERNAL_CONTRACT.md; expiry rules are evaluated in Asia/Kolkata (IST).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const validation = require(path.join(__dirname, '..', 'src', 'validation.js'));
const { normalizeExpiry, normalizeCard, normalizeBilling, validateRunRequest } = validation;

const NOW = new Date('2026-12-15T12:00:00.000Z'); // 17:30 IST on 15 Dec 2026
const FUTURE_YEAR = (NOW.getUTCFullYear() + 2) % 100;
const FUTURE_TWO = String(FUTURE_YEAR).padStart(2, '0');
const FUTURE_MMYY = '12/' + FUTURE_TWO;
const FUTURE_MMYYYY = '12/20' + FUTURE_TWO;

function freshCard(overrides) {
  return Object.assign(
    { number: '4111 1111 1111 1111', expiry: FUTURE_MMYY, cvv: '123', name: 'Ops Test Card' },
    overrides || {},
  );
}

function withProxyEnv(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'PROXY_URL');
  const previous = process.env.PROXY_URL;
  if (value === undefined) delete process.env.PROXY_URL;
  else process.env.PROXY_URL = value;
  try {
    return fn();
  } finally {
    if (had) process.env.PROXY_URL = previous;
    else delete process.env.PROXY_URL;
  }
}

/* ========================================================================== */
/* normalizeExpiry                                                           */
/* ========================================================================== */

test('normalizeExpiry accepts MM/YY, MM/YYYY, MM-YY, MM-YYYY, MMYY and MMYYYY', () => {
  const accepted = [
    ['12/28', '12/28', '12/2028'],
    ['12/2028', '12/28', '12/2028'],
    ['12-28', '12/28', '12/2028'],
    ['12-2028', '12/28', '12/2028'],
    ['1228', '12/28', '12/2028'],
    ['122028', '12/28', '12/2028'],
    ['1/28', '01/28', '01/2028'],
    [' 12 / 28 ', '12/28', '12/2028'],
    ['12/26', '12/26', '12/2026'],
  ];
  for (const [input, normalized, fourDigit] of accepted) {
    const result = normalizeExpiry(input, NOW);
    assert.equal(result.ok, true, `expiry ${JSON.stringify(input)} should be valid`);
    assert.equal(result.normalized, normalized);
    assert.equal(result.fourDigit, fourDigit);
    assert.equal(result.year, Number(fourDigit.slice(3)));
    assert.equal(result.twoDigit, normalized.slice(3));
    assert.equal(result.month, Number(normalized.slice(0, 2)));
    assert.equal(result.error, null);
  }
});

test('normalizeExpiry rejects expired, malformed and out-of-range values', () => {
  const rejected = [
    ['11/26', /expired/i],
    ['12/25', /expired/i],
    ['12/20', /expired/i],
    ['13/28', /month/i],
    ['00/28', /month/i],
    ['', /required/i],
    ['   ', /required/i],
    ['abc', /MM\/YY/i],
    ['12/2', /MM\/YY/i],
    ['12/20266', /MM\/YY/i],
    ['12/28/28', /MM\/YY/i],
    ['12.28', /MM\/YY/i],
    [null, /required/i],
    [undefined, /required/i],
  ];
  for (const [input, pattern] of rejected) {
    const result = normalizeExpiry(input, NOW);
    assert.equal(result.ok, false, `expiry ${JSON.stringify(input)} should be rejected`);
    assert.match(result.error, pattern);
    assert.equal(result.month, null);
    assert.equal(result.year, null);
    assert.equal(result.twoDigit, null);
    assert.equal(result.normalized, null);
    assert.equal(result.fourDigit, null);
  }
});

test('normalizeExpiry treats a card as valid through the end of its month in Asia/Kolkata', () => {
  // 2026-12-31T18:29:59Z = 23:59:59 IST on 31 Dec 2026 → still December in IST.
  assert.equal(normalizeExpiry('12/26', new Date('2026-12-31T18:29:59Z')).ok, true);
  // 2026-12-31T18:30:00Z = 00:00:00 IST on 1 Jan 2027 → December 2026 has expired.
  assert.equal(normalizeExpiry('12/26', new Date('2026-12-31T18:30:00Z')).ok, false);
  assert.equal(normalizeExpiry('12/26', new Date('2026-12-31T20:00:00Z')).ok, false);
  // On 1 Jan 2027 IST, January 2027 is still valid.
  assert.equal(normalizeExpiry('01/27', new Date('2026-12-31T20:00:00Z')).ok, true);
  // Same instant in UTC terms is still 2026-12-31, but IST is what matters.
  assert.equal(normalizeExpiry('12/26', new Date('2026-12-31T20:00:00Z')).ok, false);
  assert.equal(normalizeExpiry('12/26', new Date('2027-01-01T00:00:00Z')).ok, false);
  // Mid-year sanity: July 2027 is valid on 15 Dec 2026, June 2026 is not.
  assert.equal(normalizeExpiry('07/27', NOW).ok, true);
  assert.equal(normalizeExpiry('06/26', NOW).ok, false);
});

test('normalizeExpiry tolerates a missing/invalid reference date by using the current clock', () => {
  const currentYear = new Date().getFullYear();
  const future = '12/' + String((currentYear + 2) % 100).padStart(2, '0');
  assert.equal(normalizeExpiry(future).ok, true);
  assert.equal(normalizeExpiry(future, new Date('not-a-date')).ok, true);
  assert.equal(normalizeExpiry(future, '2026-12-15T00:00:00Z').ok, true);
});

/* ========================================================================== */
/* normalizeCard                                                              */
/* ========================================================================== */

test('normalizeCard normalises a valid card (spaces/dashes, expiry, CVV, name)', () => {
  const result = normalizeCard(freshCard(), NOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.card, {
    number: '4111111111111111',
    expiry: FUTURE_MMYY,
    expiryFour: FUTURE_MMYYYY,
    cvv: '123',
    name: 'Ops Test Card',
  });

  const dashed = normalizeCard(
    { number: '4111-1111-1111-1111', expiry: FUTURE_MMYYYY, cvv: '1234', name: '  Ops   Test   Card  ' },
    NOW,
  );
  assert.equal(dashed.ok, true);
  assert.equal(dashed.card.number, '4111111111111111');
  assert.equal(dashed.card.expiry, FUTURE_MMYY);
  assert.equal(dashed.card.expiryFour, FUTURE_MMYYYY);
  assert.equal(dashed.card.cvv, '1234');
  assert.equal(dashed.card.name, 'Ops Test Card');
});

test('normalizeCard accepts 12-digit and 19-digit numbers and trims the CVV', () => {
  assert.equal(normalizeCard(freshCard({ number: '123456789012' }), NOW).ok, true);
  assert.equal(normalizeCard(freshCard({ number: '1234567890123456789' }), NOW).ok, true);
  assert.equal(normalizeCard(freshCard({ number: '1234567890123456789' }), NOW).card.number, '1234567890123456789');
  const trimmedCvv = normalizeCard(freshCard({ cvv: ' 123 ' }), NOW);
  assert.equal(trimmedCvv.ok, true);
  assert.equal(trimmedCvv.card.cvv, '123');
});

test('normalizeCard rejects invalid numbers, expiry, CVV and name with field-level errors', () => {
  const cases = [
    [{ number: '12345678901' }, 'number', /12 to 19 digits/], // 11 digits
    [{ number: '12345678901234567890' }, 'number', /12 to 19 digits/], // 20 digits
    [{ number: '4111abcd1111' }, 'number', /digits only/],
    [{ number: '' }, 'number', /required/i],
    [{ number: '   ' }, 'number', /required/i],
    [{ expiry: '11/26' }, 'expiry', /expired/i],
    [{ expiry: '13/28' }, 'expiry', /month/i],
    [{ expiry: '' }, 'expiry', /required/i],
    [{ expiry: 'abc' }, 'expiry', /MM\/YY/i],
    [{ cvv: '12' }, 'cvv', /3 or 4 digits/],
    [{ cvv: '12345' }, 'cvv', /3 or 4 digits/],
    [{ cvv: '12a' }, 'cvv', /3 or 4 digits/],
    [{ cvv: '' }, 'cvv', /required/i],
    [{ name: 'A' }, 'name', /2 to 100 characters/],
    [{ name: 'x'.repeat(101) }, 'name', /2 to 100 characters/],
    [{ name: '   ' }, 'name', /required/i],
  ];
  for (const [overrides, field, pattern] of cases) {
    const result = normalizeCard(freshCard(overrides), NOW);
    assert.equal(result.ok, false, `overrides ${JSON.stringify(overrides)} should fail`);
    const error = result.errors.find((e) => e.field === field);
    assert.ok(error, `expected an error for field ${field}: ${JSON.stringify(result.errors)}`);
    assert.match(error.message, pattern);
    assert.equal(result.card[field], '', `invalid ${field} must not be returned in card`);
  }

  // Fully empty object reports all four required fields and no card values.
  const empty = normalizeCard({}, NOW);
  assert.equal(empty.ok, false);
  assert.deepEqual(
    empty.errors.map((e) => e.field),
    ['number', 'expiry', 'cvv', 'name'],
  );
  assert.deepEqual(empty.card, { number: '', expiry: '', expiryFour: '', cvv: '', name: '' });
  for (const raw of [null, undefined, 'not-an-object', 42, []]) {
    const result = normalizeCard(raw, NOW);
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 4);
  }
});

test('normalizeCard never echoes card number or CVV in error messages', () => {
  const bad = normalizeCard(
    { number: '41111111111111119999', expiry: '11/20', cvv: '98765', name: 'A' },
    NOW,
  );
  assert.equal(bad.ok, false);
  const errorText = JSON.stringify(bad.errors);
  assert.equal(errorText.includes('41111111111111119999'), false, 'PAN leaked into error');
  assert.equal(errorText.includes('98765'), false, 'CVV leaked into error');
  assert.equal(errorText.includes('4111'), false, 'partial PAN leaked into error');
});

/* ========================================================================== */
/* normalizeBilling                                                           */
/* ========================================================================== */

test('normalizeBilling fills defaults when billing is absent or empty', () => {
  for (const raw of [undefined, null, {}, { name: '', email: '', phone: '', address: '', pincode: '' }]) {
    const result = normalizeBilling(raw, 'Ops Test Card');
    assert.equal(result.ok, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.billing, {
      name: 'Ops Test Card',
      email: 'test@example.com',
      phone: '9999999999',
      address: '',
      pincode: '',
    });
  }
  const noName = normalizeBilling({}, undefined);
  assert.equal(noName.billing.name, '');
});

test('normalizeBilling accepts and normalises a complete billing block', () => {
  const result = normalizeBilling(
    {
      name: 'Billing Name',
      email: 'bill@example.com',
      phone: '+91 98765 43210',
      address: '1 Test Street',
      pincode: '400001',
    },
    'Ops Test Card',
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.billing, {
    name: 'Billing Name',
    email: 'bill@example.com',
    phone: '9876543210',
    address: '1 Test Street',
    pincode: '400001',
  });
});

test('normalizeBilling normalises Indian phone prefixes and formatting', () => {
  const cases = [
    ['+91 98765 43210', '9876543210'],
    ['+91-98765-43210', '9876543210'],
    ['919876543210', '9876543210'],
    ['09876543210', '9876543210'],
    ['0919876543210', '9876543210'],
    ['9876543210', '9876543210'],
    ['(98765) 43210', '9876543210'],
    ['98765.43210', '9876543210'],
  ];
  for (const [input, expected] of cases) {
    const result = normalizeBilling({ phone: input }, 'Card Name');
    assert.equal(result.ok, true, `phone ${input} should be valid`);
    assert.equal(result.billing.phone, expected, `phone ${input}`);
  }
});

test('normalizeBilling rejects invalid provided values and keeps them out of errors', () => {
  const cases = [
    [{ email: 'bad-email' }, 'email', /valid email/i],
    [{ email: 'a@b' }, 'email', /valid email/i],
    [{ email: 'x'.repeat(250) + '@example.com' }, 'email', /valid email/i],
    [{ phone: '12345' }, 'phone', /10-digit/],
    [{ phone: '12345678901234' }, 'phone', /10-digit/],
    [{ phone: '98765abcde' }, 'phone', /10-digit/],
    [{ address: 'x'.repeat(301) }, 'address', /300 characters/],
    [{ pincode: '!!!' }, 'pincode', /3 to 12 characters/],
    [{ pincode: '1234567890123' }, 'pincode', /3 to 12 characters/],
    [{ name: 'A' }, 'name', /2 to 100 characters/],
    [{ name: 'x'.repeat(101) }, 'name', /2 to 100 characters/],
  ];
  for (const [overrides, field, pattern] of cases) {
    const result = normalizeBilling(overrides, 'Card Name');
    assert.equal(result.ok, false, `${JSON.stringify(overrides)} should be rejected`);
    const error = result.errors.find((e) => e.field === field);
    assert.ok(error, `expected ${field} error, got ${JSON.stringify(result.errors)}`);
    assert.match(error.message, pattern);
    assert.equal(result.billing[field], '', `invalid ${field} must be empty in billing`);
  }

  const badEmail = normalizeBilling({ email: 'bad-email' }, 'Card Name');
  assert.equal(JSON.stringify(badEmail.errors).includes('bad-email'), false, 'email must not be echoed');
  const badPhone = normalizeBilling({ phone: '12345' }, 'Card Name');
  assert.equal(JSON.stringify(badPhone.errors).includes('12345'), false, 'phone must not be echoed');
  const longAddress = normalizeBilling({ address: 'x'.repeat(301) }, 'Card Name');
  assert.equal(JSON.stringify(longAddress.errors).includes('xxxxx'), false, 'address must not be echoed');
});

test('normalizeBilling accepts 300-char address and alphanumeric/hyphen/space pincodes', () => {
  const maxAddress = normalizeBilling({ address: 'x'.repeat(300) }, 'Card Name');
  assert.equal(maxAddress.ok, true);
  assert.equal(maxAddress.billing.address.length, 300);
  for (const pincode of ['400001', 'A1B 2C3', 'SW1A-1AA', '123']) {
    const result = normalizeBilling({ pincode }, 'Card Name');
    assert.equal(result.ok, true, `pincode ${pincode} should be valid`);
    assert.equal(result.billing.pincode, pincode);
  }
});

/* ========================================================================== */
/* validateRunRequest                                                         */
/* ========================================================================== */

const CFG = { concurrency: 3, captureTimeoutMs: 5000 };

function body(overrides) {
  return Object.assign({ urlsText: 'https://merchant.example', card: freshCard() }, overrides || {});
}

test('validateRunRequest accepts a minimal valid request and applies config defaults', () => {
  const result = withProxyEnv(undefined, () => validateRunRequest(body(), CFG));
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(Object.keys(result.value).sort(), ['billing', 'card', 'csvText', 'options', 'urlsText']);
  assert.deepEqual(Object.keys(result.value.options).sort(), ['captureTimeoutMs', 'concurrency', 'proxy']);
  assert.equal(result.value.urlsText, 'https://merchant.example');
  assert.equal(result.value.csvText, '');
  assert.deepEqual(result.value.card, {
    number: '4111111111111111',
    expiry: FUTURE_MMYY,
    expiryFour: FUTURE_MMYYYY,
    cvv: '123',
    name: 'Ops Test Card',
  });
  assert.deepEqual(result.value.billing, {
    name: 'Ops Test Card',
    email: 'test@example.com',
    phone: '9999999999',
    address: '',
    pincode: '',
  });
  assert.deepEqual(result.value.options, { concurrency: 3, proxy: null, captureTimeoutMs: 5000 });
});

test('validateRunRequest falls back to hard defaults and clamps config values', () => {
  const noCfg = withProxyEnv(undefined, () => validateRunRequest(body()));
  assert.equal(noCfg.ok, true);
  assert.equal(noCfg.value.options.concurrency, 2);
  assert.equal(noCfg.value.options.captureTimeoutMs, 45000);

  const clamped = withProxyEnv(undefined, () =>
    validateRunRequest(body(), { concurrency: 99, captureTimeoutMs: 50 }),
  );
  assert.equal(clamped.value.options.concurrency, 5);
  assert.equal(clamped.value.options.captureTimeoutMs, 1000);

  const junkCfg = withProxyEnv(undefined, () =>
    validateRunRequest(body(), { concurrency: 'lots', captureTimeoutMs: 'soon' }),
  );
  assert.equal(junkCfg.value.options.concurrency, 2);
  assert.equal(junkCfg.value.options.captureTimeoutMs, 45000);
});

test('validateRunRequest accepts csvText-only requests and validates option overrides', () => {
  const csvOnly = withProxyEnv(undefined, () =>
    validateRunRequest({ csvText: 'url\nhttps://merchant.example', card: freshCard() }, CFG),
  );
  assert.equal(csvOnly.ok, true);
  assert.equal(csvOnly.value.csvText, 'url\nhttps://merchant.example');

  const options = withProxyEnv(undefined, () =>
    validateRunRequest(
      body({
        billing: { email: 'ops@example.com' },
        options: { concurrency: 5, captureTimeoutMs: 180000, proxy: 'http://u:p@proxy.example:8080' },
      }),
      CFG,
    ),
  );
  assert.equal(options.ok, true);
  assert.equal(options.value.options.concurrency, 5);
  assert.equal(options.value.options.captureTimeoutMs, 180000);
  assert.deepEqual(options.value.options.proxy, {
    server: 'http://proxy.example:8080',
    username: 'u',
    password: 'p',
    display: 'http://proxy.example:8080',
  });
  assert.equal(options.value.billing.email, 'ops@example.com');
  // Empty strings/null/undefined options mean "use the config default".
  const emptyOptions = withProxyEnv(undefined, () =>
    validateRunRequest(
      body({ options: { concurrency: '', captureTimeoutMs: null, proxy: '   ' } }),
      CFG,
    ),
  );
  assert.equal(emptyOptions.ok, true);
  assert.equal(emptyOptions.value.options.concurrency, 3);
  assert.equal(emptyOptions.value.options.captureTimeoutMs, 5000);
  assert.equal(emptyOptions.value.options.proxy, null);
});

test('validateRunRequest rejects non-object bodies and missing/non-string target text', () => {
  for (const raw of [null, undefined, 'nope', 42, [], true]) {
    const result = withProxyEnv(undefined, () => validateRunRequest(raw, CFG));
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].field, 'body');
    assert.match(result.errors[0].message, /JSON object/);
  }

  const noTargets = withProxyEnv(undefined, () =>
    validateRunRequest({ card: freshCard() }, CFG),
  );
  assert.equal(noTargets.ok, false);
  assert.ok(noTargets.errors.some((e) => e.field === 'urlsText' && /at least one target URL/.test(e.message)));

  const blankTargets = withProxyEnv(undefined, () =>
    validateRunRequest({ urlsText: '   \n ', csvText: '  ', card: freshCard() }, CFG),
  );
  assert.equal(blankTargets.ok, false);
  assert.ok(blankTargets.errors.some((e) => e.field === 'urlsText'));

  const badUrls = withProxyEnv(undefined, () =>
    validateRunRequest(body({ urlsText: 123 }), CFG),
  );
  assert.equal(badUrls.ok, false);
  assert.deepEqual(badUrls.errors, [{ field: 'urlsText', message: 'urlsText must be a string.' }]);

  const badCsv = withProxyEnv(undefined, () =>
    validateRunRequest(body({ csvText: { a: 1 } }), CFG),
  );
  assert.equal(badCsv.ok, false);
  assert.deepEqual(badCsv.errors, [{ field: 'csvText', message: 'csvText must be a string.' }]);
});

test('validateRunRequest requires a valid card and reports field-level card errors without echoing values', () => {
  const missing = withProxyEnv(undefined, () => validateRunRequest({ urlsText: 'https://a.example' }, CFG));
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.errors, [{ field: 'card', message: 'Card details are required.' }]);

  const nonObject = withProxyEnv(undefined, () =>
    validateRunRequest(body({ card: '4111111111111111' }), CFG),
  );
  assert.equal(nonObject.ok, false);
  assert.deepEqual(nonObject.errors, [{ field: 'card', message: 'Card details must be an object.' }]);

  const bad = withProxyEnv(undefined, () =>
    validateRunRequest(
      {
        urlsText: 'https://a.example',
        card: { number: '41111111111111119999', expiry: '11/20', cvv: '98765', name: 'A' },
      },
      CFG,
    ),
  );
  assert.equal(bad.ok, false);
  assert.deepEqual(
    bad.errors.map((e) => e.field),
    ['card.number', 'card.expiry', 'card.cvv', 'card.name'],
  );
  const text = JSON.stringify(bad.errors);
  assert.equal(text.includes('41111111111111119999'), false, 'PAN leaked into validation errors');
  assert.equal(text.includes('98765'), false, 'CVV leaked into validation errors');
  assert.equal(bad.value.card.number, '');
});

test('validateRunRequest validates optional billing and reports billing.<field> errors', () => {
  const bad = withProxyEnv(undefined, () =>
    validateRunRequest(body({ billing: { email: 'nope', phone: '123' } }), CFG),
  );
  assert.equal(bad.ok, false);
  assert.deepEqual(
    bad.errors.map((e) => e.field),
    ['billing.email', 'billing.phone'],
  );

  const nonObject = withProxyEnv(undefined, () =>
    validateRunRequest(body({ billing: 'nope' }), CFG),
  );
  assert.equal(nonObject.ok, false);
  assert.deepEqual(nonObject.errors, [{ field: 'billing', message: 'Billing details must be an object.' }]);
  assert.equal(nonObject.value.billing.name, 'Ops Test Card', 'billing defaults still fill the card name');

  const valid = withProxyEnv(undefined, () =>
    validateRunRequest(
      body({
        billing: { name: 'Ops Billing', email: 'ops@example.com', phone: '+91 98765 43210', pincode: '400001' },
      }),
      CFG,
    ),
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.value.billing.name, 'Ops Billing');
  assert.equal(valid.value.billing.phone, '9876543210');
});

test('validateRunRequest rejects out-of-range options and bad option types', () => {
  const cases = [
    [{ options: 'nope' }, 'options', /Options must be an object/],
    [{ options: { concurrency: 0 } }, 'options.concurrency', /between 1 and 5/],
    [{ options: { concurrency: 6 } }, 'options.concurrency', /between 1 and 5/],
    [{ options: { concurrency: 2.5 } }, 'options.concurrency', /between 1 and 5/],
    [{ options: { concurrency: '2' } }, 'options.concurrency', /between 1 and 5/],
    [{ options: { captureTimeoutMs: 999 } }, 'options.captureTimeoutMs', /between 1000 and 180000/],
    [{ options: { captureTimeoutMs: 180001 } }, 'options.captureTimeoutMs', /between 1000 and 180000/],
    [{ options: { captureTimeoutMs: 5000.5 } }, 'options.captureTimeoutMs', /between 1000 and 180000/],
    [{ options: { captureTimeoutMs: '5000' } }, 'options.captureTimeoutMs', /between 1000 and 180000/],
    [{ options: { proxy: 123 } }, 'options.proxy', /must be a URL string/],
    [{ options: { proxy: { server: 'http://proxy.example:8080' } } }, 'options.proxy', /must be a URL string/],
  ];
  for (const [overrides, field, pattern] of cases) {
    const result = withProxyEnv(undefined, () => validateRunRequest(body(overrides), CFG));
    assert.equal(result.ok, false, `${JSON.stringify(overrides)} should fail`);
    const error = result.errors.find((e) => e.field === field);
    assert.ok(error, `expected ${field} error, got ${JSON.stringify(result.errors)}`);
    assert.match(error.message, pattern);
  }
});

test('validateRunRequest handles proxy precedence, env fallback and credential-free errors', () => {
  // Explicit options.proxy wins over PROXY_URL.
  const explicit = withProxyEnv('http://envproxy.example:8080', () =>
    validateRunRequest(body({ options: { proxy: 'http://reqproxy.example:8081' } }), CFG),
  );
  assert.equal(explicit.ok, true);
  assert.equal(explicit.value.options.proxy.server, 'http://reqproxy.example:8081');

  // No explicit proxy → PROXY_URL fallback.
  const fallback = withProxyEnv('http://user:pass@envproxy.example:8080', () =>
    validateRunRequest(body(), CFG),
  );
  assert.equal(fallback.ok, true);
  assert.equal(fallback.value.options.proxy.server, 'http://envproxy.example:8080');
  assert.equal(fallback.value.options.proxy.display, 'http://envproxy.example:8080');
  assert.equal(fallback.value.options.proxy.username, 'user');
  assert.equal(fallback.value.options.proxy.password, 'pass');

  // Invalid explicit proxy → options.proxy error, credentials not echoed.
  const badExplicit = withProxyEnv(undefined, () =>
    validateRunRequest(body({ options: { proxy: 'ftp://u:secret@proxy.example:21' } }), CFG),
  );
  assert.equal(badExplicit.ok, false);
  assert.equal(badExplicit.errors[0].field, 'options.proxy');
  assert.match(badExplicit.errors[0].message, /Unsupported proxy scheme "ftp"/);
  assert.equal(JSON.stringify(badExplicit.errors).includes('secret'), false);
  assert.equal(badExplicit.value.options.proxy, null);

  // Invalid PROXY_URL env → options.proxy error naming PROXY_URL, credentials not echoed.
  const badEnv = withProxyEnv('ftp://u:secret@envproxy.example:21', () =>
    validateRunRequest(body(), CFG),
  );
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.errors[0].field, 'options.proxy');
  assert.match(badEnv.errors[0].message, /configured PROXY_URL is invalid/);
  assert.equal(JSON.stringify(badEnv.errors).includes('secret'), false);
});

test('validateRunRequest does not parse URL targets itself (invalid lines are reported later)', () => {
  const result = withProxyEnv(undefined, () =>
    validateRunRequest(body({ urlsText: 'ftp://bad.example\nnot a url', csvText: 'url\nhttps://ok.example' }), CFG),
  );
  assert.equal(result.ok, true, 'target parsing is parseTargets()/server responsibility');
  assert.equal(result.value.urlsText, 'ftp://bad.example\nnot a url');
  assert.equal(result.value.csvText, 'url\nhttps://ok.example');
});
