'use strict';

/**
 * Request validation and normalisation for `POST /api/runs`.
 *
 * Strict where it protects the audit (card data, expiry, option ranges) and
 * forgiving where operators type naturally (spaces/dashes in card numbers,
 * `+91`/`0` phone prefixes, missing optional billing fields, empty option
 * inputs). Card numbers, CVVs, and invalid field values are never echoed in
 * error messages.
 */

const { normalizeProxy } = require('./proxy');

/** IST is a fixed UTC+05:30 offset (no daylight saving). */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_CAPTURE_TIMEOUT_MS = 45000;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 5;
const MIN_CAPTURE_TIMEOUT_MS = 1000;
const MAX_CAPTURE_TIMEOUT_MS = 180000;

const DEFAULT_EMAIL = 'test@example.com';
// Real Razorpay checkout rejects obviously synthetic repeating/sequential
// numbers such as 9999999999 / 9876543210 as "Please enter a valid mobile
// number". Use a normal-looking 10-digit Indian mobile for the fallback.
const DEFAULT_PHONE = '8123456789';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PINCODE_RE = /^[A-Za-z0-9 -]{3,12}$/;

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Current year/month in Asia/Kolkata (IST) for a given instant.
 *
 * @param {Date} date
 * @returns {{ year: number, month: number }} `month` is 1-12.
 */
function kolkataYearMonth(date) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1 };
}

/**
 * Coerce an arbitrary field value to a string without turning null/undefined
 * into "null"/"undefined".
 *
 * @param {unknown} value
 * @returns {string}
 */
function asString(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * Trim and collapse internal whitespace runs while preserving case and
 * punctuation (used for names so "Ops Test Card" stays exactly that).
 *
 * @param {unknown} value
 * @returns {string}
 */
function cleanName(value) {
  return asString(value).trim().replace(/\s+/g, ' ');
}

/**
 * Validate and clamp a default from `cfg` (which normally comes from
 * `loadConfig()`). Invalid/missing config values fall back to the hard default.
 *
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampConfigInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const int = Math.trunc(value);
  return Math.min(max, Math.max(min, int));
}

/**
 * Normalise an Indian mobile number to exactly 10 digits.
 *
 * Accepts plain 10-digit numbers, `+91` / `91` / `0` / `091` prefixes, and
 * common formatting (spaces, dashes, dots, parentheses). Returns `''` when the
 * input cannot be reduced to a 10-digit number.
 *
 * @param {unknown} raw
 * @returns {string} 10-digit string or `''`.
 */
function normalizePhone(raw) {
  let digits = asString(raw).trim().replace(/[\s().-]+/g, '');
  if (digits === '') return '';
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (/^91\d{10}$/.test(digits)) digits = digits.slice(2);
  else if (/^0\d{10}$/.test(digits)) digits = digits.slice(1);
  else if (/^091\d{10}$/.test(digits)) digits = digits.slice(3);
  return /^\d{10}$/.test(digits) ? digits : '';
}

/* -------------------------------------------------------------------------- */
/* Expiry                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Normalise and validate a card expiry.
 *
 * Accepted inputs: `MM/YY`, `MM/YYYY`, `MM-YY`, `MM-YYYY`, `MMYY`, `MMYYYY`
 * (a single-digit month such as `1/28` is accepted and zero-padded). A card is
 * valid through the end of its expiry month, evaluated in Asia/Kolkata (IST).
 * Two-digit years are expanded to 20YY.
 *
 * @param {unknown} raw Raw expiry value.
 * @param {Date} [now] Reference instant (defaults to the current time).
 * @returns {{
 *   ok: boolean,
 *   month: number | null,
 *   year: number | null,
 *   twoDigit: string | null,
 *   normalized: string | null,
 *   fourDigit: string | null,
 *   error: string | null
 * }} On success: `month` is 1-12, `year` is the 4-digit year (e.g. 2028),
 *   `twoDigit` is the 2-digit year (`'28'`), `normalized` is `'MM/YY'`, and
 *   `fourDigit` is `'MM/YYYY'`. On failure all value fields are `null`.
 */
function normalizeExpiry(raw, now = new Date()) {
  const fail = (error) => ({
    ok: false,
    month: null,
    year: null,
    twoDigit: null,
    normalized: null,
    fourDigit: null,
    error,
  });

  const source = asString(raw).replace(/^\uFEFF/, '').trim();
  const compact = source.replace(/\s+/g, '');
  if (compact === '') return fail('Expiry date is required.');

  let monthText = '';
  let yearText = '';
  let match;

  if ((match = /^(\d{1,2})[/-](\d{2}|\d{4})$/.exec(compact))) {
    monthText = match[1];
    yearText = match[2];
  } else if ((match = /^(\d{2})(\d{4})$/.exec(compact))) {
    // MMYYYY
    monthText = match[1];
    yearText = match[2];
  } else if ((match = /^(\d{2})(\d{2})$/.exec(compact))) {
    // MMYY
    monthText = match[1];
    yearText = match[2];
  } else {
    return fail('Enter expiry as MM/YY or MM/YYYY (for example 12/28 or 12/2028).');
  }

  const month = Number(monthText);
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    return fail('Expiry month must be between 01 and 12.');
  }

  let year;
  if (yearText.length === 2) {
    year = 2000 + Number(yearText);
  } else {
    year = Number(yearText);
  }
  if (!Number.isInteger(year) || year < 0 || year > 9999) {
    return fail('Enter a valid expiry year.');
  }

  // Reference instant: tolerate a missing/invalid `now` by falling back to the
  // current clock, and accept anything `new Date()` can parse.
  let base;
  if (now instanceof Date) base = Number.isNaN(now.getTime()) ? new Date() : now;
  else {
    base = now === undefined || now === null ? new Date() : new Date(now);
    if (Number.isNaN(base.getTime())) base = new Date();
  }

  // A card is valid through 23:59:59.999 IST on the last day of its expiry
  // month, so it is expired once the current IST month is after the expiry
  // month (or the year is later).
  const current = kolkataYearMonth(base);
  if (year < current.year || (year === current.year && month < current.month)) {
    return fail('Card has expired. Use a future expiry date.');
  }

  const mm = String(month).padStart(2, '0');
  const twoDigit = String(year % 100).padStart(2, '0');
  return {
    ok: true,
    month,
    year,
    twoDigit,
    normalized: `${mm}/${twoDigit}`,
    fourDigit: `${mm}/${year}`,
    error: null,
  };
}

/* -------------------------------------------------------------------------- */
/* Card                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Normalise and validate card details.
 *
 * - `number`: spaces and dashes are stripped; must be 12-19 digits.
 * - `expiry`: validated via `normalizeExpiry`; `card.expiry` is `MM/YY` and
 *   `card.expiryFour` is `MM/YYYY`.
 * - `cvv`: 3-4 digits.
 * - `name`: trimmed, internal whitespace collapsed, 2-100 characters; case and
 *   punctuation are preserved.
 *
 * Invalid field values are returned as `''` in `card` and are never echoed in
 * error messages.
 *
 * @param {unknown} raw Raw `body.card` object.
 * @param {Date} [now] Reference instant for expiry validation (test seam).
 * @returns {{
 *   ok: boolean,
 *   card: { number: string, expiry: string, expiryFour: string, cvv: string, name: string },
 *   errors: Array<{ field: string, message: string }>
 * }} `errors[].field` is one of `number`, `expiry`, `cvv`, `name`.
 */
function normalizeCard(raw, now = new Date()) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const errors = [];
  const card = { number: '', expiry: '', expiryFour: '', cvv: '', name: '' };

  // ---- number ----
  const rawNumber = asString(input.number);
  const numberDigits = rawNumber.replace(/[\s-]+/g, '');
  if (rawNumber.trim() === '') {
    errors.push({ field: 'number', message: 'Card number is required.' });
  } else if (numberDigits === '' || !/^\d+$/.test(numberDigits)) {
    errors.push({
      field: 'number',
      message: 'Card number must contain digits only; spaces and dashes are allowed as separators.',
    });
  } else if (numberDigits.length < 12 || numberDigits.length > 19) {
    errors.push({ field: 'number', message: 'Card number must be 12 to 19 digits.' });
  } else {
    card.number = numberDigits;
  }

  // ---- expiry ----
  const expiry = normalizeExpiry(input.expiry, now);
  if (!expiry.ok) {
    errors.push({ field: 'expiry', message: expiry.error });
  } else {
    card.expiry = expiry.normalized;
    card.expiryFour = expiry.fourDigit;
  }

  // ---- cvv ----
  const rawCvv = asString(input.cvv).trim();
  if (rawCvv === '') {
    errors.push({ field: 'cvv', message: 'CVV is required.' });
  } else if (!/^\d{3,4}$/.test(rawCvv)) {
    errors.push({ field: 'cvv', message: 'CVV must be 3 or 4 digits.' });
  } else {
    card.cvv = rawCvv;
  }

  // ---- name ----
  const name = cleanName(input.name);
  if (name === '') {
    errors.push({ field: 'name', message: 'Cardholder name is required.' });
  } else if (name.length < 2 || name.length > 100) {
    errors.push({ field: 'name', message: 'Cardholder name must be 2 to 100 characters.' });
  } else {
    card.name = name;
  }

  return { ok: errors.length === 0, card, errors };
}

/* -------------------------------------------------------------------------- */
/* Billing                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Normalise and validate optional billing/contact details.
 *
 * Defaults: `name` = `cardName`; `email` = `test@example.com`;
 * `phone` = `9999999999`; `address` = `''`; `pincode` = `''`.
 * A provided email/phone/address/pincode is validated (and a provided phone
 * must reduce to 10 digits). Invalid provided values are returned as `''` in
 * `billing` and never echoed in error messages.
 *
 * @param {unknown} raw Raw `body.billing` object (optional).
 * @param {string} [cardName] Cardholder name used as the default billing name.
 * @returns {{
 *   ok: boolean,
 *   billing: { name: string, email: string, phone: string, address: string, pincode: string },
 *   errors: Array<{ field: string, message: string }>
 * }} `errors[].field` is one of `name`, `email`, `phone`, `address`, `pincode`.
 */
function normalizeBilling(raw, cardName) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fallbackName = cleanName(cardName);
  const errors = [];
  const billing = { name: '', email: '', phone: '', address: '', pincode: '' };

  // ---- name ----
  const name = cleanName(input.name);
  if (name === '') {
    // Default to the cardholder name; do not add a second name error when the
    // fallback itself came from an invalid card (the card already reports it).
    billing.name = fallbackName;
  } else if (name.length < 2 || name.length > 100) {
    errors.push({ field: 'name', message: 'Billing name must be 2 to 100 characters.' });
  } else {
    billing.name = name;
  }

  // ---- email ----
  const email = asString(input.email).trim();
  if (email === '') {
    billing.email = DEFAULT_EMAIL;
  } else if (email.length > 254 || !EMAIL_RE.test(email)) {
    errors.push({ field: 'email', message: 'Enter a valid email address.' });
  } else {
    billing.email = email;
  }

  // ---- phone ----
  const rawPhone = asString(input.phone).trim();
  if (rawPhone === '') {
    billing.phone = DEFAULT_PHONE;
  } else {
    const phone = normalizePhone(rawPhone);
    if (phone === '') {
      errors.push({
        field: 'phone',
        message: 'Enter a valid 10-digit mobile number (an optional +91 or 0 prefix is accepted).',
      });
    } else {
      billing.phone = phone;
    }
  }

  // ---- address ----
  const address = asString(input.address).trim();
  if (address.length > 300) {
    errors.push({ field: 'address', message: 'Billing address must be 300 characters or fewer.' });
  } else {
    billing.address = address;
  }

  // ---- pincode ----
  const pincode = asString(input.pincode).trim();
  if (pincode === '') {
    billing.pincode = '';
  } else if (!PINCODE_RE.test(pincode)) {
    errors.push({
      field: 'pincode',
      message: 'Pincode must be 3 to 12 characters using letters, digits, spaces, or hyphens.',
    });
  } else {
    billing.pincode = pincode;
  }

  return { ok: errors.length === 0, billing, errors };
}

/* -------------------------------------------------------------------------- */
/* Run request                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Validate and normalise a `POST /api/runs` request body.
 *
 * Shape accepted (see docs/API_CONTRACT.md):
 * `{ urlsText?, csvText?, card, billing?, options? }`.
 *
 * - `urlsText`/`csvText` must be strings; at least one must be non-empty after
 *   trimming. URL parsing itself happens in `urls.parseTargets()`.
 * - `card` is required and validated via `normalizeCard()`; errors are
 *   reported with `card.<field>` names.
 * - `billing` is optional; defaults are filled from the card name and the
 *   fixed test contact values. Errors use `billing.<field>`.
 * - `options.concurrency` (integer 1-5) and `options.captureTimeoutMs`
 *   (integer 1000-180000) default from `cfg`; `options.proxy` is optional.
 * - Proxy resolution: an explicit `options.proxy` wins; otherwise a non-empty
 *   `process.env.PROXY_URL` is used as the global fallback. The resolved proxy
 *   is validated with `normalizeProxy()` and stored as a normalised object in
 *   `value.options.proxy` (or `null`). Invalid request or env proxies produce
 *   an `options.proxy` error; credentials are never echoed.
 *
 * The returned `value` has exactly the keys
 * `{ urlsText, csvText, card, billing, options: { concurrency, proxy, captureTimeoutMs } }`
 * and can be passed straight to `parseTargets` (as `defaultProxy`) and the
 * worker.
 *
 * @param {unknown} body Parsed JSON request body.
 * @param {{ concurrency?: number, captureTimeoutMs?: number }} [cfg] Runtime config from `loadConfig()`.
 * @returns {{
 *   ok: boolean,
 *   errors: Array<{ field: string, message: string }>,
 *   value: {
 *     urlsText: string,
 *     csvText: string,
 *     card: { number: string, expiry: string, expiryFour: string, cvv: string, name: string },
 *     billing: { name: string, email: string, phone: string, address: string, pincode: string },
 *     options: { concurrency: number, proxy: { server: string, username: string | null, password: string | null, display: string } | null, captureTimeoutMs: number }
 *   }
 * }}
 */
function validateRunRequest(body, cfg) {
  const cfgSafe = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  const defaultConcurrency = clampConfigInt(
    cfgSafe.concurrency,
    DEFAULT_CONCURRENCY,
    MIN_CONCURRENCY,
    MAX_CONCURRENCY,
  );
  const defaultCaptureTimeoutMs = clampConfigInt(
    cfgSafe.captureTimeoutMs,
    DEFAULT_CAPTURE_TIMEOUT_MS,
    MIN_CAPTURE_TIMEOUT_MS,
    MAX_CAPTURE_TIMEOUT_MS,
  );

  const errors = [];
  const value = {
    urlsText: '',
    csvText: '',
    card: { number: '', expiry: '', expiryFour: '', cvv: '', name: '' },
    billing: { name: '', email: '', phone: '', address: '', pincode: '' },
    options: {
      concurrency: defaultConcurrency,
      proxy: null,
      captureTimeoutMs: defaultCaptureTimeoutMs,
    },
  };

  const isPlainObject = (candidate) =>
    candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate);

  if (!isPlainObject(body)) {
    errors.push({ field: 'body', message: 'Request body must be a JSON object.' });
    value.billing = normalizeBilling({}, '').billing;
    return { ok: false, errors, value };
  }

  /* ------------------------------ targets ------------------------------- */
  let targetFieldError = false;
  if (body.urlsText === undefined || body.urlsText === null) {
    value.urlsText = '';
  } else if (typeof body.urlsText !== 'string') {
    targetFieldError = true;
    errors.push({ field: 'urlsText', message: 'urlsText must be a string.' });
  } else {
    value.urlsText = body.urlsText;
  }

  if (body.csvText === undefined || body.csvText === null) {
    value.csvText = '';
  } else if (typeof body.csvText !== 'string') {
    targetFieldError = true;
    errors.push({ field: 'csvText', message: 'csvText must be a string.' });
  } else {
    value.csvText = body.csvText;
  }

  if (value.urlsText.trim() === '' && value.csvText.trim() === '' && !targetFieldError) {
    errors.push({
      field: 'urlsText',
      message: 'Provide at least one target URL in urlsText or upload a CSV in csvText.',
    });
  }

  /* -------------------------------- card -------------------------------- */
  let cardNameForBilling = '';
  if (body.card === undefined || body.card === null) {
    errors.push({ field: 'card', message: 'Card details are required.' });
  } else if (!isPlainObject(body.card)) {
    errors.push({ field: 'card', message: 'Card details must be an object.' });
  } else {
    const cardResult = normalizeCard(body.card);
    value.card = cardResult.card;
    for (const err of cardResult.errors) {
      errors.push({ field: `card.${err.field}`, message: err.message });
    }
    cardNameForBilling = cardResult.card.name || cleanName(body.card.name);
  }

  /* ------------------------------- billing ------------------------------ */
  if (body.billing === undefined || body.billing === null) {
    value.billing = normalizeBilling({}, cardNameForBilling).billing;
  } else if (!isPlainObject(body.billing)) {
    errors.push({ field: 'billing', message: 'Billing details must be an object.' });
    value.billing = normalizeBilling({}, cardNameForBilling).billing;
  } else {
    const billingResult = normalizeBilling(body.billing, cardNameForBilling);
    value.billing = billingResult.billing;
    for (const err of billingResult.errors) {
      errors.push({ field: `billing.${err.field}`, message: err.message });
    }
  }

  /* ------------------------------- options ------------------------------ */
  let requestProxyRaw = null;
  let proxyInputInvalid = false;
  const optionsInput = body.options;

  if (optionsInput === undefined || optionsInput === null) {
    // All defaults apply.
  } else if (!isPlainObject(optionsInput)) {
    errors.push({ field: 'options', message: 'Options must be an object.' });
  } else {
    // concurrency: integer 1-5; null/undefined/'' → cfg default.
    if (optionsInput.concurrency !== undefined && optionsInput.concurrency !== null && optionsInput.concurrency !== '') {
      const candidate = optionsInput.concurrency;
      if (typeof candidate !== 'number' || !Number.isInteger(candidate) || candidate < MIN_CONCURRENCY || candidate > MAX_CONCURRENCY) {
        errors.push({
          field: 'options.concurrency',
          message: `Concurrency must be an integer between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY}.`,
        });
      } else {
        value.options.concurrency = candidate;
      }
    }

    // captureTimeoutMs: integer 1000-180000; null/undefined/'' → cfg default.
    if (
      optionsInput.captureTimeoutMs !== undefined &&
      optionsInput.captureTimeoutMs !== null &&
      optionsInput.captureTimeoutMs !== ''
    ) {
      const candidate = optionsInput.captureTimeoutMs;
      if (
        typeof candidate !== 'number' ||
        !Number.isInteger(candidate) ||
        candidate < MIN_CAPTURE_TIMEOUT_MS ||
        candidate > MAX_CAPTURE_TIMEOUT_MS
      ) {
        errors.push({
          field: 'options.captureTimeoutMs',
          message: `Capture timeout must be an integer between ${MIN_CAPTURE_TIMEOUT_MS} and ${MAX_CAPTURE_TIMEOUT_MS} milliseconds.`,
        });
      } else {
        value.options.captureTimeoutMs = candidate;
      }
    }

    // proxy: optional string; empty/whitespace means "not provided".
    if (optionsInput.proxy !== undefined && optionsInput.proxy !== null) {
      if (typeof optionsInput.proxy !== 'string') {
        proxyInputInvalid = true;
        errors.push({ field: 'options.proxy', message: 'Proxy must be a URL string.' });
      } else if (optionsInput.proxy.trim() !== '') {
        requestProxyRaw = optionsInput.proxy.trim();
      }
    }
  }

  // Resolve the effective global proxy: explicit request proxy wins; otherwise
  // fall back to PROXY_URL from the environment (read here and nowhere else).
  let effectiveProxyRaw = requestProxyRaw;
  let proxyFromEnv = false;
  if (effectiveProxyRaw === null && !proxyInputInvalid) {
    const envProxy = process.env.PROXY_URL;
    if (typeof envProxy === 'string' && envProxy.trim() !== '') {
      effectiveProxyRaw = envProxy.trim();
      proxyFromEnv = true;
    }
  }

  if (effectiveProxyRaw !== null) {
    try {
      value.options.proxy = normalizeProxy(effectiveProxyRaw);
    } catch (err) {
      const detail = err && err.message ? err.message : 'Invalid proxy URL.';
      errors.push({
        field: 'options.proxy',
        message: proxyFromEnv ? `The configured PROXY_URL is invalid: ${detail}` : detail,
      });
    }
  }

  return { ok: errors.length === 0, errors, value };
}

module.exports = {
  normalizeExpiry,
  normalizeCard,
  normalizeBilling,
  validateRunRequest,
};
