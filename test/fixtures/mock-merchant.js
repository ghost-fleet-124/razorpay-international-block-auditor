'use strict';

/**
 * Local mock merchant + Razorpay-style checkout fixture.
 *
 * Everything is served from 127.0.0.1 by a single in-process HTTP server.
 * No external network access, no real payment gateway, no real card data.
 *
 * Flow (all under test control through `scenario`):
 *   /product?scenario=X            product page; "Buy Now" -> /pay, "Add to Cart" -> /cart
 *   /product?scenario=X&instant=1  product page; "Buy Now" opens the Razorpay modal in place
 *   /cart-entry?scenario=X         product page with only "Add to Cart" -> /cart
 *   /cart?scenario=X               cart page; "Proceed to Checkout" -> /pay
 *   /pay?scenario=X                merchant payment page; "Pay Now" opens the Razorpay modal
 *   /login                         login wall (LOGIN_REQUIRED)
 *   /no-razorpay                   merchant page without any Razorpay/checkout (RAZORPAY_NOT_FOUND)
 *
 * Inside the Razorpay-style iframe (`/mock-razorpay/checkout?scenario=X`):
 *   - payment method tabs; "Card" is NOT active initially and clicking it reveals the card form
 *   - inputs: input[name="card.number"], input[name="card.expiry"], input[name="card.cvv"],
 *     input[name="card.name"] with live masks
 *   - "Save card as per RBI guidelines" checkbox starts CHECKED; it must be unchecked
 *   - "Pay Now" button is disabled until all four card fields have content (HTML5 required too)
 *   - on Pay, the iframe posts the typed values to the fixture (in-memory only); the server
 *     validates format + the expected test card + save-card state, then the iframe shows the
 *     scenario outcome after a short delay ("Please wait..." -> outcome).
 *   - intentional operator-visible errors: "Payment failed: card fields were not filled correctly"
 *     and "Payment failed: save card remained checked" (never hangs silently).
 *
 * Contact details: by default email/phone are prefilled; `contact=required` leaves them empty
 * and adds a Continue step that reveals the payment tabs after valid contact details are entered.
 *
 * `banner=1` renders a cookie-consent banner that must be dismissed by an "Accept all" style
 * button (optional State 1 coverage).
 *
 * Scenario ids / expected classification are exported as `SCENARIOS` for tests.
 * Sensitive values typed into the checkout are never written to disk anywhere in this fixture.
 *
 * Standalone usage:  node test/fixtures/mock-merchant.js [--port 4173]
 */

const http = require('node:http');
const crypto = require('node:crypto');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4173;
const DEFAULT_DELAY_MS = 320;
const MAX_EVENT_BODY = 64 * 1024;
const MAX_EVENTS = 5000;
const MAX_OBSERVATIONS = 1000;

const PRODUCTS = [
  {
    id: 'headphones',
    name: 'Wireless Headphones',
    price: 1299,
    priceLabel: '\u20B91,299',
    mrpLabel: '\u20B91,999',
    blurb: 'Immersive sound, active noise cancellation and all-day comfort in a lightweight design.',
    perks: ['Free delivery', '7-day returns', '1-year warranty'],
  },
  {
    id: 'watch',
    name: 'Smart Watch',
    price: 2499,
    priceLabel: '\u20B92,499',
    mrpLabel: '\u20B93,499',
    blurb: 'Track workouts, sleep and notifications with a bright always-on display.',
    perks: ['Free delivery', '7-day returns', '1-year warranty'],
  },
  {
    id: 'speaker',
    name: 'Bluetooth Speaker',
    price: 1899,
    priceLabel: '\u20B91,899',
    mrpLabel: '\u20B92,599',
    blurb: 'Room-filling sound in a compact splash-proof body with 14-hour battery life.',
    perks: ['Free delivery', '7-day returns', '1-year warranty'],
  },
];

const PRIMARY_PRODUCT = PRODUCTS[0];

/**
 * Scenario catalog. `expected` is the classification the user specification requires for
 * the scenario; tests assert the auditor produces exactly this.
 */
const SCENARIOS = {
  blocked: {
    id: 'blocked',
    label: 'International card blocked (Bucket A)',
    kind: 'gateway',
    message: 'International cards are not supported',
    expected: { bucket: 'A', subLabel: 'INTERNATIONAL_BLOCKED', manual: false },
  },
  success: {
    id: 'success',
    label: 'Payment successful (Bucket B)',
    kind: 'gateway',
    tone: 'success',
    message: 'Payment successful. Thank you for your payment.',
    expected: { bucket: 'B', subLabel: 'SUCCESS', manual: false },
  },
  insufficient: {
    id: 'insufficient',
    label: 'Insufficient funds (Bucket B)',
    kind: 'gateway',
    message: 'Your card was declined due to insufficient funds',
    expected: { bucket: 'B', subLabel: 'INSUFFICIENT_FUNDS', manual: false },
  },
  declined: {
    id: 'declined',
    label: 'Generic card decline (Bucket B)',
    kind: 'gateway',
    message: 'Your card was declined.',
    expected: { bucket: 'B', subLabel: 'DECLINED', manual: false },
  },
  invalid: {
    id: 'invalid',
    label: 'Invalid card details (Bucket B)',
    kind: 'gateway',
    message: 'Invalid card details. Please check the card number, expiry and CVV.',
    expected: { bucket: 'B', subLabel: 'INVALID_CARD', manual: false },
  },
  bank: {
    id: 'bank',
    label: 'Bank declined (Bucket B)',
    kind: 'gateway',
    message: 'Your card was declined by the issuing bank.',
    expected: { bucket: 'B', subLabel: 'BANK_DECLINED', manual: false },
  },
  '3ds': {
    id: '3ds',
    label: '3D Secure authentication text (Bucket B)',
    kind: 'gateway',
    message: 'Please complete 3D Secure authentication with your bank to continue.',
    expected: { bucket: 'B', subLabel: '3DS_REQUIRED', manual: false },
  },
  processing: {
    id: 'processing',
    label: 'Payment processing error (Bucket B)',
    kind: 'gateway',
    message: 'Payment processing error. Please try again.',
    expected: { bucket: 'B', subLabel: 'PROCESSING_ERROR', manual: false },
  },
  timeout: {
    id: 'timeout',
    label: 'Gateway timeout message (Bucket B)',
    kind: 'gateway',
    message: 'Your payment has timed out. Please try again.',
    expected: { bucket: 'B', subLabel: 'TIMEOUT', manual: false },
  },
  other: {
    id: 'other',
    label: 'Neutral gateway text (Bucket B OTHER)',
    kind: 'gateway',
    message: 'Payment status currently unavailable. Please try again later.',
    expected: { bucket: 'B', subLabel: 'OTHER', manual: false },
  },
  otp: {
    id: 'otp',
    label: 'OTP / verification screen (manual)',
    kind: 'otp',
    message: 'Enter OTP sent to your mobile number',
    expected: { bucket: 'ERROR', subLabel: 'OTP_REQUIRED', manual: true },
  },
  noresponse: {
    id: 'noresponse',
    label: 'Processing... never finishes (harness timeout)',
    kind: 'pending',
    message: 'Processing...',
    expected: { bucket: 'ERROR', subLabel: 'TIMEOUT', manual: true },
  },
  login: {
    id: 'login',
    label: 'Login wall on merchant page (manual)',
    kind: 'merchant',
    message: '',
    expected: { bucket: 'ERROR', subLabel: 'LOGIN_REQUIRED', manual: true },
  },
  'no-razorpay': {
    id: 'no-razorpay',
    label: 'No Razorpay/checkout on merchant page (manual)',
    kind: 'merchant',
    message: '',
    expected: { bucket: 'ERROR', subLabel: 'RAZORPAY_NOT_FOUND', manual: true },
  },
};

const SCENARIO_IDS = Object.keys(SCENARIOS);
const GATEWAY_SCENARIO_IDS = SCENARIO_IDS.filter((id) => SCENARIOS[id].kind !== 'merchant');
const MERCHANT_SCENARIO_IDS = SCENARIO_IDS.filter((id) => SCENARIOS[id].kind === 'merchant');

/** Scenarios the automated E2E run must cover end-to-end. */
const REQUIRED_E2E_SCENARIO_IDS = [
  'blocked',
  'success',
  'insufficient',
  'otp',
  'noresponse',
  'login',
  'no-razorpay',
];

// ---------------------------------------------------------------------------
// Pure helpers (server side)
// ---------------------------------------------------------------------------

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeExpiryForCompare(raw) {
  const digits = String(raw == null ? '' : raw).replace(/\D+/g, '');
  if (digits.length === 6) return digits.slice(0, 2) + digits.slice(4, 6);
  return digits;
}

function normalizeName(raw) {
  return String(raw == null ? '' : raw).trim().replace(/\s+/g, ' ');
}

function normalizeEnteredCard(card) {
  const input = card || {};
  return {
    number: String(input.number == null ? '' : input.number).replace(/\D+/g, ''),
    expiry: normalizeExpiryForCompare(input.expiry),
    cvv: String(input.cvv == null ? '' : input.cvv).replace(/\D+/g, ''),
    name: normalizeName(input.name),
  };
}

function normalizeExpectedCard(card) {
  if (!card) return null;
  const normalized = normalizeEnteredCard(card);
  if (!normalized.number || !normalized.expiry || !normalized.cvv || !normalized.name) {
    throw new Error('expectedCard must include number, expiry, cvv and name');
  }
  return normalized;
}

function validateCardFormat(card) {
  const errors = [];
  if (!/^\d{12,19}$/.test(card.number)) errors.push('card number');
  if (!/^\d{4}$/.test(card.expiry)) {
    errors.push('expiry');
  } else {
    const month = Number(card.expiry.slice(0, 2));
    if (!(month >= 1 && month <= 12)) errors.push('expiry');
  }
  if (!/^\d{3,4}$/.test(card.cvv)) errors.push('cvv');
  if (card.name.length < 2 || card.name.length > 100) errors.push('name');
  return errors;
}

function compareExpected(actual, expected) {
  if (!expected) return { configured: false, ok: null, mismatched: [] };
  const mismatched = [];
  if (actual.number !== expected.number) mismatched.push('number');
  if (actual.expiry !== expected.expiry) mismatched.push('expiry');
  if (actual.cvv !== expected.cvv) mismatched.push('cvv');
  if (actual.name !== expected.name) mismatched.push('name');
  return { configured: true, ok: mismatched.length === 0, mismatched };
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value == null ? '' : value).trim());
}

function phoneDigits(value) {
  return String(value == null ? '' : value).replace(/\D+/g, '');
}

function defaultExpiry() {
  const year = new Date().getFullYear() + 3;
  return '12/' + String(year).slice(-2);
}

function defaultTestCard() {
  return {
    number: '4111 1111 1111 1111',
    expiry: defaultExpiry(),
    cvv: '123',
    name: 'Ops Test Card',
  };
}

/** Build the URL for a scenario target. */
function scenarioUrl(baseUrl, scenarioId, options) {
  const opts = options || {};
  const scenario = SCENARIOS[scenarioId];
  if (!scenario) throw new Error('Unknown scenario: ' + scenarioId);
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (scenarioId === 'login') return base + '/login';
  if (scenarioId === 'no-razorpay') return base + '/no-razorpay';
  const page = opts.page || 'pay';
  const params = new URLSearchParams();
  params.set('scenario', scenarioId);
  if (opts.instant) params.set('instant', '1');
  if (opts.banner) params.set('banner', '1');
  if (opts.contact) params.set('contact', opts.contact);
  return base + '/' + page + '?' + params.toString();
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const MERCHANT_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  color: #101828; background: #f6f7f9; min-height: 100vh; display: flex; flex-direction: column;
  -webkit-font-smoothing: antialiased;
}
body.modal-open { overflow: hidden; }
a { color: inherit; text-decoration: none; }
button { font-family: inherit; }
.site-header {
  display: flex; align-items: center; justify-content: space-between; gap: 24px;
  padding: 16px 40px; background: #fff; border-bottom: 1px solid #e4e7ec;
}
.brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 17px; letter-spacing: -0.01em; }
.brand-mark {
  width: 32px; height: 32px; border-radius: 9px; color: #fff; display: inline-flex; align-items: center;
  justify-content: center; font-weight: 800; background: linear-gradient(135deg, #2b6cff, #7aa2ff);
}
.nav { display: flex; align-items: center; gap: 26px; font-size: 14px; font-weight: 600; color: #344054; }
.nav a { display: inline-flex; align-items: center; gap: 6px; }
.nav a:hover { color: #2b6cff; }
.cart-count {
  display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px;
  padding: 0 5px; border-radius: 9px; background: #2b6cff; color: #fff; font-size: 11px; font-weight: 700;
}
.page { flex: 1; width: 100%; max-width: 1140px; margin: 0 auto; padding: 36px 40px 56px; }
.site-footer { padding: 20px 40px; text-align: center; font-size: 12.5px; color: #667085; background: #fff; border-top: 1px solid #e4e7ec; }
.eyebrow { margin: 0 0 8px; font-size: 12px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #2b6cff; }
h1 { margin: 0 0 12px; font-size: 34px; line-height: 1.15; letter-spacing: -0.02em; }
h2 { margin: 0 0 10px; font-size: 20px; letter-spacing: -0.01em; }
.lede { margin: 0 0 22px; color: #475467; font-size: 15px; line-height: 1.55; }
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 46px; padding: 0 24px;
  border-radius: 9px; border: 1px solid transparent; font-size: 14.5px; font-weight: 700; cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, transform 80ms ease;
}
.btn:active { transform: translateY(1px); }
.btn-primary { background: #2b6cff; color: #fff; box-shadow: 0 8px 20px rgba(43, 108, 255, 0.24); }
.btn-primary:hover { background: #1f5bea; }
.btn-secondary { background: #fff; color: #1d2939; border-color: #d0d5dd; }
.btn-secondary:hover { border-color: #98a2b3; background: #f9fafb; }
.btn-wide { width: 100%; }
.btn-small { height: 36px; padding: 0 14px; font-size: 13px; }
.btn[disabled] { opacity: 0.55; cursor: not-allowed; box-shadow: none; }
.hint { margin: 12px 0 0; color: #667085; font-size: 12.5px; }

/* Product */
.product-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 48px; align-items: start; }
.product-media {
  aspect-ratio: 1 / 1; border-radius: 22px; background: linear-gradient(150deg, #e8efff 0%, #f4f7ff 45%, #dbe6ff 100%);
  display: flex; align-items: center; justify-content: center; border: 1px solid #e4e7ec; overflow: hidden;
}
.product-media svg { width: 58%; height: 58%; }
.product-info { padding-top: 12px; }
.price { margin: 6px 0 14px; font-size: 28px; font-weight: 800; letter-spacing: -0.02em; }
.price .mrp { margin-left: 8px; font-size: 15px; font-weight: 500; color: #98a2b3; text-decoration: line-through; }
.rating { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; color: #f59e0b; font-size: 13px; }
.rating span { color: #667085; }
.desc { margin: 0 0 16px; color: #475467; font-size: 15px; line-height: 1.6; }
.perks { list-style: none; padding: 0; margin: 0 0 24px; display: flex; flex-wrap: wrap; gap: 8px; }
.perks li { padding: 5px 11px; border-radius: 999px; background: #eef4ff; color: #1d4ed8; font-size: 12px; font-weight: 600; }
.actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 6px; }
.payment-strip { display: flex; align-items: center; gap: 10px; margin-top: 26px; padding-top: 18px; border-top: 1px solid #e4e7ec; color: #667085; font-size: 12.5px; }
.payment-strip strong { color: #344054; font-weight: 600; }

/* Listing */
.listing-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; margin-bottom: 26px; }
.product-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 22px; }
.product-card {
  display: flex; flex-direction: column; background: #fff; border: 1px solid #e4e7ec; border-radius: 16px;
  overflow: hidden; transition: box-shadow 140ms ease, transform 140ms ease, border-color 140ms ease;
}
.product-card:hover { box-shadow: 0 14px 34px rgba(16, 24, 40, 0.1); transform: translateY(-2px); border-color: #c7d4f8; }
.product-card .thumb {
  aspect-ratio: 4 / 3; background: linear-gradient(150deg, #e8efff, #f4f7ff 55%, #dbe6ff);
  display: flex; align-items: center; justify-content: center;
}
.product-card .thumb svg { width: 42%; height: 42%; }
.product-card .card-body { padding: 16px 18px 18px; }
.product-card h2 { font-size: 16px; margin: 0 0 6px; }
.product-card .card-price { margin: 0 0 12px; font-size: 17px; font-weight: 800; }
.product-card .view { color: #2b6cff; font-size: 13px; font-weight: 700; }

/* Cart */
.cart-layout { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr); gap: 28px; align-items: start; }
.panel { background: #fff; border: 1px solid #e4e7ec; border-radius: 16px; padding: 22px; }
.cart-item { display: flex; gap: 16px; align-items: center; }
.cart-thumb {
  width: 84px; height: 84px; border-radius: 12px; background: linear-gradient(150deg, #e8efff, #dbe6ff);
  display: flex; align-items: center; justify-content: center; flex: none;
}
.cart-thumb svg { width: 46px; height: 46px; }
.cart-item .meta { flex: 1; min-width: 0; }
.cart-item .meta h2 { font-size: 16px; margin: 0 0 4px; }
.cart-item .meta p { margin: 0; color: #667085; font-size: 13px; }
.cart-item .line-total { font-weight: 800; font-size: 16px; white-space: nowrap; }
.summary-row { display: flex; justify-content: space-between; gap: 12px; padding: 9px 0; color: #475467; font-size: 14px; }
.summary-row.total { margin-top: 8px; padding-top: 14px; border-top: 1px solid #e4e7ec; color: #101828; font-weight: 800; font-size: 17px; }
.cart-actions { margin-top: 18px; display: flex; flex-direction: column; gap: 10px; }
.link-quiet { color: #475467; font-size: 13px; font-weight: 600; text-align: center; padding: 8px; }
.link-quiet:hover { color: #2b6cff; }

/* Pay page */
.pay-layout { max-width: 560px; margin: 0 auto; }
.pay-card { background: #fff; border: 1px solid #e4e7ec; border-radius: 18px; padding: 28px; box-shadow: 0 18px 46px rgba(16, 24, 40, 0.07); }
.order-line { display: flex; gap: 14px; align-items: center; padding-bottom: 18px; border-bottom: 1px solid #e4e7ec; margin-bottom: 8px; }
.order-line .cart-thumb { width: 64px; height: 64px; border-radius: 10px; }
.order-line .cart-thumb svg { width: 36px; height: 36px; }
.order-line h2 { font-size: 16px; margin: 0 0 2px; }
.order-line p { margin: 0; color: #667085; font-size: 13px; }
.order-line .line-total { margin-left: auto; font-weight: 800; }
.pay-card .summary-row { padding: 8px 0; }
.pay-card .btn-wide { margin-top: 14px; height: 50px; font-size: 15.5px; }
.secure-note { display: flex; align-items: center; justify-content: center; gap: 7px; margin: 14px 0 0; color: #667085; font-size: 12.5px; }

/* Account / sign-in page */
.auth-layout { display: flex; justify-content: center; padding: 26px 0 10px; }
.auth-card { width: 100%; max-width: 430px; background: #fff; border: 1px solid #e4e7ec; border-radius: 18px; padding: 30px; box-shadow: 0 18px 46px rgba(16, 24, 40, 0.07); }
.auth-card h1 { font-size: 26px; }
.notice { margin: 0 0 18px; padding: 11px 13px; border-radius: 9px; background: #fffaeb; border: 1px solid #fedf89; color: #93370d; font-size: 13px; font-weight: 600; }
.field { margin-bottom: 14px; }
.field label { display: block; margin-bottom: 6px; font-size: 13px; font-weight: 600; color: #344054; }
.field input {
  width: 100%; height: 44px; padding: 0 13px; border-radius: 9px; border: 1px solid #d0d5dd; font-size: 14.5px;
  color: #101828; background: #fff; outline: none; transition: border-color 120ms ease, box-shadow 120ms ease;
}
.field input:focus { border-color: #2b6cff; box-shadow: 0 0 0 3px rgba(43, 108, 255, 0.14); }
.form-error { margin: 0 0 12px; padding: 10px 12px; border-radius: 9px; background: #fef3f2; border: 1px solid #fecdca; color: #b42318; font-size: 13px; font-weight: 600; }
.auth-links { display: flex; justify-content: space-between; margin-top: 14px; font-size: 12.5px; color: #667085; }
.auth-links a { color: #2b6cff; font-weight: 600; }
.auth-form .btn-wide { margin-top: 6px; height: 48px; }

/* Unavailable checkout notice */
.unavailable { margin-top: 18px; padding: 13px 15px; border-radius: 10px; background: #fffaeb; border: 1px solid #fedf89; color: #93370d; font-size: 13.5px; }
.plain-note { margin-top: 16px; color: #667085; font-size: 13px; }

/* Cookie banner */
.cookie-banner {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 1200; display: flex; align-items: center; justify-content: space-between;
  gap: 18px; padding: 14px 28px; background: #101828; color: #f9fafb; box-shadow: 0 -10px 30px rgba(16, 24, 40, 0.22);
}
.cookie-banner p { margin: 0; font-size: 13px; color: #e4e7ec; }
.cookie-actions { display: flex; gap: 8px; flex: none; }
.cookie-banner .btn-primary { background: #2b6cff; box-shadow: none; }
.cookie-banner .btn-secondary { background: transparent; color: #f2f4f7; border-color: #475467; }
.cookie-banner .btn-secondary:hover { background: #1d2939; }

/* Debug index (fixture tooling, not a merchant page) */
.debug-list { display: grid; gap: 10px; margin-top: 20px; }
.debug-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 12px 14px; background: #fff; border: 1px solid #e4e7ec; border-radius: 10px; }
.debug-row .name { min-width: 130px; font-weight: 700; font-size: 13px; }
.debug-row a { padding: 4px 9px; border-radius: 7px; background: #eef4ff; color: #1d4ed8; font-size: 12px; font-weight: 600; }
.debug-row a:hover { background: #dbe6ff; }
.debug-row .expect { margin-left: auto; color: #667085; font-size: 11.5px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }

@media (max-width: 860px) {
  .site-header { padding: 14px 18px; }
  .page { padding: 24px 18px 44px; }
  .product-layout, .cart-layout { grid-template-columns: 1fr; gap: 26px; }
  .product-grid { grid-template-columns: 1fr 1fr; }
  h1 { font-size: 26px; }
  .cookie-banner { flex-direction: column; align-items: stretch; gap: 10px; padding: 14px 18px; }
  .cookie-actions { justify-content: flex-end; }
}
@media (max-width: 560px) {
  .product-grid { grid-template-columns: 1fr; }
  .actions { flex-direction: column; }
  .actions .btn { width: 100%; }
}
`;

/*
 * Modal styles are only inlined on pages that can open the checkout (pay / instant product / instant
 * cart). Login and no-Razorpay pages deliberately contain no "razorpay" string at all, including CSS.
 */
const MODAL_CSS = `
#razorpay-checkout-modal.razorpay-container {
  position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center; padding: 16px;
}
.razorpay-backdrop { position: absolute; inset: 0; background: rgba(10, 14, 22, 0.62); }
.razorpay-modal {
  position: relative; width: 420px; max-width: 100%; height: min(680px, 92vh); background: #fff; border-radius: 12px;
  overflow: hidden; box-shadow: 0 30px 80px rgba(0, 0, 0, 0.4);
}
.razorpay-checkout-frame { display: block; width: 100%; height: 100%; border: 0; background: #fff; }
.razorpay-close {
  position: absolute; top: 9px; right: 9px; z-index: 3; width: 30px; height: 30px; border-radius: 8px;
  border: 0; background: rgba(255, 255, 255, 0.92); color: #475467; font-size: 19px; line-height: 1; cursor: pointer;
  box-shadow: 0 2px 8px rgba(16, 24, 40, 0.14);
}
.razorpay-close:hover { color: #101828; background: #fff; }
`;

const CHECKOUT_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  color: #101828; background: #fff; font-size: 14px; -webkit-font-smoothing: antialiased;
}
button, input { font-family: inherit; }
[hidden] { display: none !important; }
.checkout-shell { display: flex; flex-direction: column; height: 100vh; min-height: 100%; background: #fff; }
.checkout-header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 13px 18px 11px;
  border-bottom: 1px solid #eef0f3; flex: none;
}
.merchant-id { display: flex; align-items: center; gap: 9px; min-width: 0; }
.merchant-logo {
  width: 30px; height: 30px; border-radius: 8px; background: linear-gradient(135deg, #2b6cff, #7aa2ff); color: #fff;
  display: inline-flex; align-items: center; justify-content: center; font-weight: 800; font-size: 14px; flex: none;
}
.merchant-id strong { display: block; font-size: 13.5px; letter-spacing: -0.01em; line-height: 1.2; }
.merchant-id span { display: block; color: #667085; font-size: 11.5px; line-height: 1.3; }
.checkout-amount { font-size: 15px; font-weight: 800; letter-spacing: -0.01em; white-space: nowrap; }
.checkout-main { flex: 1; min-height: 0; overflow-y: auto; padding: 0 18px 12px; }
.contact-step { padding: 12px 18px 0; flex: none; }
.contact-strip { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.contact-field label { display: block; margin-bottom: 4px; font-size: 11px; font-weight: 700; color: #475467; letter-spacing: 0.02em; text-transform: uppercase; }
.contact-field input {
  width: 100%; height: 36px; padding: 0 10px; border: 1px solid #d5dbe3; border-radius: 7px; font-size: 13px; color: #101828; outline: none;
  background: #fff; transition: border-color 120ms ease, box-shadow 120ms ease;
}
.contact-field input:focus { border-color: #2b6cff; box-shadow: 0 0 0 3px rgba(43, 108, 255, 0.13); }
.contact-note { margin: 9px 0 0; color: #667085; font-size: 11.5px; line-height: 1.45; }
.contact-step .pay-button { margin-top: 10px; }
#contact-error { margin: 9px 0 0; }
.tabs { display: flex; gap: 4px; margin: 12px 0 0; border-bottom: 1px solid #eef0f3; }
.tab {
  position: relative; flex: 1; padding: 9px 4px 10px; border: 0; background: transparent; color: #475467;
  font-size: 13px; font-weight: 700; cursor: pointer; border-radius: 6px 6px 0 0;
}
.tab:hover { color: #101828; background: #f8fafc; }
.tab[aria-selected="true"] { color: #2b6cff; }
.tab[aria-selected="true"]::after {
  content: ""; position: absolute; left: 14%; right: 14%; bottom: -1px; height: 2.5px; border-radius: 2px; background: #2b6cff;
}
.tab:focus-visible { outline: 2px solid #2b6cff; outline-offset: -2px; }
.tab-panel { padding-top: 13px; }
.tab-panel .panel-note { margin: 4px 0 0; color: #667085; font-size: 12.5px; line-height: 1.55; }
.field { margin-bottom: 11px; }
.field label { display: block; margin-bottom: 5px; font-size: 11.5px; font-weight: 700; color: #344054; letter-spacing: 0.02em; }
.field input {
  width: 100%; height: 40px; padding: 0 11px; border: 1px solid #d5dbe3; border-radius: 7px; font-size: 14px; color: #101828;
  background: #fff; outline: none; transition: border-color 120ms ease, box-shadow 120ms ease; letter-spacing: 0.01em;
}
.field input::placeholder { color: #98a2b3; letter-spacing: 0; }
.field input:focus { border-color: #2b6cff; box-shadow: 0 0 0 3px rgba(43, 108, 255, 0.13); }
.field input[aria-invalid="true"] { border-color: #d92d20; box-shadow: 0 0 0 3px rgba(217, 45, 32, 0.1); }
.field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.save-card-row {
  display: flex; align-items: flex-start; gap: 8px; margin: 10px 0 6px; font-size: 12px; color: #344054; line-height: 1.35; cursor: pointer;
}
.save-card-row input[type="checkbox"] { width: 15px; height: 15px; margin: 1px 0 0; accent-color: #2b6cff; flex: none; cursor: pointer; }
.form-error {
  margin: 8px 0 10px; padding: 9px 11px; border-radius: 8px; background: #fef3f2; border: 1px solid #fecdca; color: #b42318;
  font-size: 12px; font-weight: 600; line-height: 1.4;
}
.pay-button {
  display: block; width: 100%; height: 44px; border: 0; border-radius: 8px; background: #2b6cff; color: #fff;
  font-size: 14.5px; font-weight: 800; letter-spacing: 0.01em; cursor: pointer; box-shadow: 0 8px 18px rgba(43, 108, 255, 0.24);
  transition: background 120ms ease, opacity 120ms ease;
}
.pay-button:hover { background: #1f5bea; }
.pay-button[disabled] { background: #b9cdfb; box-shadow: none; cursor: not-allowed; opacity: 1; }
.secure-note { display: flex; align-items: center; justify-content: center; gap: 5px; margin: 9px 0 0; color: #667085; font-size: 11px; }
.secure-note svg { width: 11px; height: 11px; flex: none; }

/* Pending / processing */
.pending-view { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 64px 10px 40px; text-align: center; }
.spinner {
  width: 34px; height: 34px; border-radius: 50%; border: 3px solid #e4e9f5; border-top-color: #2b6cff; animation: spin 800ms linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.pending-text { margin: 0; color: #344054; font-size: 14px; font-weight: 600; }
.pending-sub { margin: 0; color: #667085; font-size: 12px; }

/* OTP */
.otp-view { padding: 26px 6px 14px; text-align: center; }
.otp-badge {
  width: 46px; height: 46px; margin: 0 auto 12px; border-radius: 50%; background: #eef4ff; color: #2b6cff;
  display: flex; align-items: center; justify-content: center;
}
.otp-badge svg { width: 24px; height: 24px; }
.otp-view h2 { margin: 0 0 6px; font-size: 18px; letter-spacing: -0.01em; }
.otp-message { margin: 0 0 4px; color: #344054; font-size: 13.5px; font-weight: 600; line-height: 1.5; }
.otp-sub { margin: 0 0 16px; color: #667085; font-size: 12px; line-height: 1.5; }
.otp-field { text-align: left; margin: 0 0 10px; }
.otp-field label { display: block; margin-bottom: 5px; font-size: 11.5px; font-weight: 700; color: #344054; letter-spacing: 0.02em; }
.otp-field input {
  width: 100%; height: 44px; padding: 0 12px; border: 1px solid #d5dbe3; border-radius: 8px; font-size: 18px; font-weight: 700;
  letter-spacing: 0.32em; text-align: center; color: #101828; outline: none; background: #fff;
}
.otp-field input:focus { border-color: #2b6cff; box-shadow: 0 0 0 3px rgba(43, 108, 255, 0.13); }
.otp-help { margin: 10px 0 0; color: #667085; font-size: 11.5px; text-align: center; line-height: 1.45; }
.otp-help.otp-error { color: #b42318; font-weight: 600; }

/* Result */
.result-view { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 44px 12px 30px; text-align: center; }
.result-icon { width: 58px; height: 58px; margin-bottom: 16px; }
.result-icon svg { width: 100%; height: 100%; display: block; }
.result-icon.is-success { color: #12b76a; }
.result-icon.is-failure { color: #f04438; }
.result-message { margin: 0 0 22px; color: #101828; font-size: 15.5px; font-weight: 700; line-height: 1.5; max-width: 300px; }
.result-close {
  height: 40px; padding: 0 26px; border-radius: 8px; border: 0; background: #f2f4f7; color: #344054;
  font-size: 13.5px; font-weight: 700; cursor: pointer;
}
.result-close:hover { background: #e4e7ec; }
.checkout-footer {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 18px; border-top: 1px solid #eef0f3;
  color: #98a2b3; font-size: 10.5px; flex: none; background: #fff;
}
`;

// ---------------------------------------------------------------------------
// Client-side scripts (plain ES5-ish; no template literals / no backticks)
// ---------------------------------------------------------------------------

const COMMON_JS = String.raw`
(function () {
  'use strict';
  window.__mockRecordEvent = function (type, data) {
    var payload = { type: type, at: Date.now() };
    var src = data || {};
    var key;
    for (key in src) {
      if (Object.prototype.hasOwnProperty.call(src, key)) { payload[key] = src[key]; }
    }
    try {
      fetch('/__fixture/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(function () {});
    } catch (err) { /* ignore */ }
  };

  function closest(el, selector) {
    var node = el;
    while (node && node !== document) {
      if (node.matches && node.matches(selector)) { return node; }
      node = node.parentElement;
    }
    return null;
  }

  document.addEventListener('click', function (ev) {
    var target = ev.target;
    var navEl = closest(target, '[data-nav]');
    if (navEl) {
      ev.preventDefault();
      window.location.href = navEl.getAttribute('data-nav');
      return;
    }
    var openEl = closest(target, '[data-checkout="open"]');
    if (openEl) {
      ev.preventDefault();
      if (typeof window.__mockOpenCheckout === 'function') { window.__mockOpenCheckout(); }
      return;
    }
    var cookieBtn = closest(target, '[data-cookie-action]');
    if (cookieBtn) {
      ev.preventDefault();
      var banner = document.getElementById('cookie-banner');
      if (banner && banner.parentNode) { banner.parentNode.removeChild(banner); }
      if (window.__mockRecordEvent) {
        window.__mockRecordEvent('cookie-dismissed', { action: cookieBtn.getAttribute('data-cookie-action') });
      }
    }
  });

})();
`;

const CHECKOUT_JS = String.raw`
(function () {
  'use strict';
  var SCENARIO = __SCENARIO__;
  var DELAY_MS = __DELAY_MS__;

  var els = {
    view: document.getElementById('payment-view'),
    contactStep: document.getElementById('contact-step'),
    contactEmail: document.getElementById('contact-email'),
    contactPhone: document.getElementById('contact-phone'),
    contactContinue: document.getElementById('contact-continue'),
    contactError: document.getElementById('contact-error'),
    pending: document.getElementById('pending-view'),
    pendingText: document.getElementById('pending-text'),
    otp: document.getElementById('otp-view'),
    result: document.getElementById('result-view'),
    resultMessage: document.getElementById('result-message'),
    resultIcon: document.getElementById('result-icon'),
    resultClose: document.getElementById('result-close'),
    tabs: Array.prototype.slice.call(document.querySelectorAll('[role="tab"]')),
    panels: {
      upi: document.getElementById('panel-upi'),
      card: document.getElementById('panel-card'),
      netbanking: document.getElementById('panel-netbanking'),
      wallet: document.getElementById('panel-wallet')
    },
    tabCard: document.getElementById('tab-card'),
    form: document.getElementById('card-form'),
    number: document.getElementById('card-number'),
    expiry: document.getElementById('card-expiry'),
    cvv: document.getElementById('card-cvv'),
    name: document.getElementById('card-name'),
    saveCard: document.getElementById('save-card'),
    formError: document.getElementById('form-error'),
    pay: document.getElementById('pay-button'),
    otpInput: document.getElementById('otp-input'),
    verify: document.getElementById('verify-button'),
    otpHelp: document.getElementById('otp-help')
  };

  var busy = false;
  var typing = {
    number: { events: 0, firstAt: 0, lastAt: 0 },
    expiry: { events: 0, firstAt: 0, lastAt: 0 },
    cvv: { events: 0, firstAt: 0, lastAt: 0 },
    name: { events: 0, firstAt: 0, lastAt: 0 }
  };

  function record(type, data) {
    var payload = { type: type, scenario: SCENARIO, at: Date.now() };
    var src = data || {};
    var key;
    for (key in src) {
      if (Object.prototype.hasOwnProperty.call(src, key)) { payload[key] = src[key]; }
    }
    try {
      fetch('/__fixture/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(function () {});
    } catch (err) { /* ignore */ }
  }

  function digitsOf(value) {
    return String(value == null ? '' : value).replace(/\D+/g, '');
  }
  function normalizeName(value) {
    return String(value == null ? '' : value).trim().replace(/\s+/g, ' ');
  }
  function readCard() {
    var expiryDigits = digitsOf(els.expiry.value);
    var expiry = expiryDigits;
    if (expiryDigits.length === 6) { expiry = expiryDigits.slice(0, 2) + expiryDigits.slice(4, 6); }
    return {
      number: digitsOf(els.number.value),
      expiry: expiry,
      cvv: digitsOf(els.cvv.value),
      name: normalizeName(els.name.value)
    };
  }
  function updatePayState() {
    var ready = digitsOf(els.number.value).length > 0 &&
      digitsOf(els.expiry.value).length > 0 &&
      digitsOf(els.cvv.value).length > 0 &&
      normalizeName(els.name.value).length > 0;
    els.pay.disabled = !ready || busy;
  }
  function clearFormError() {
    if (els.formError) {
      els.formError.hidden = true;
      els.formError.textContent = '';
    }
    var fields = [els.number, els.expiry, els.cvv, els.name];
    var i;
    for (i = 0; i < fields.length; i++) {
      if (fields[i]) { fields[i].removeAttribute('aria-invalid'); }
    }
  }
  function showFormError(message) {
    if (!els.formError) { return; }
    els.formError.textContent = message;
    els.formError.hidden = false;
    try { els.formError.scrollIntoView({ block: 'nearest' }); } catch (err) { /* ignore */ }
  }
  function noteTyping(key, value) {
    var t = typing[key];
    var now = Date.now();
    t.events += 1;
    if (!t.firstAt) { t.firstAt = now; }
    t.lastAt = now;
    return value;
  }
  function typingSummary() {
    var out = {};
    var keys = ['number', 'expiry', 'cvv', 'name'];
    var i;
    for (i = 0; i < keys.length; i++) {
      var t = typing[keys[i]];
      out[keys[i]] = {
        events: t.events,
        durationMs: t.events > 0 ? (t.lastAt - t.firstAt) : 0
      };
    }
    return out;
  }

  // --- input masks ---------------------------------------------------------
  if (els.number) {
    els.number.addEventListener('input', function () {
      var digits = noteTyping('number', digitsOf(els.number.value)).slice(0, 19);
      var formatted = digits.replace(/(\d{4})(?=\d)/g, '$1 ');
      if (els.number.value !== formatted) { els.number.value = formatted; }
      clearFormError();
      updatePayState();
    });
  }
  if (els.expiry) {
    els.expiry.addEventListener('input', function () {
      var digits = noteTyping('expiry', digitsOf(els.expiry.value)).slice(0, 6);
      var formatted = digits.length <= 2 ? digits : digits.slice(0, 2) + '/' + digits.slice(2);
      if (els.expiry.value !== formatted) { els.expiry.value = formatted; }
      clearFormError();
      updatePayState();
    });
  }
  if (els.cvv) {
    els.cvv.addEventListener('input', function () {
      var digits = noteTyping('cvv', digitsOf(els.cvv.value)).slice(0, 4);
      if (els.cvv.value !== digits) { els.cvv.value = digits; }
      clearFormError();
      updatePayState();
    });
  }
  if (els.name) {
    els.name.addEventListener('input', function () {
      noteTyping('name', els.name.value);
      clearFormError();
      updatePayState();
    });
  }
  if (els.saveCard) {
    els.saveCard.addEventListener('change', function () {
      record('save-card-changed', { checked: !!els.saveCard.checked });
    });
  }

  // --- tabs (Card is NOT active initially) --------------------------------
  function activateTab(method) {
    var i;
    for (i = 0; i < els.tabs.length; i++) {
      var tab = els.tabs[i];
      var tabMethod = tab.getAttribute('data-method');
      var selected = tabMethod === method;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.setAttribute('tabindex', selected ? '0' : '-1');
    }
    var names = ['upi', 'card', 'netbanking', 'wallet'];
    for (i = 0; i < names.length; i++) {
      var panel = els.panels[names[i]];
      if (panel) { panel.hidden = names[i] !== method; }
    }
  }
  var tabButtons = els.tabs;
  var tIdx;
  for (tIdx = 0; tIdx < tabButtons.length; tIdx++) {
    (function (tab) {
      tab.addEventListener('click', function () {
        var method = tab.getAttribute('data-method');
        if (!method || tab.disabled) { return; }
        activateTab(method);
        if (method === 'card') { record('card-tab-clicked', {}); }
      });
    })(tabButtons[tIdx]);
  }

  // --- contact step (only rendered by the server when contact=required) ----
  if (els.contactContinue) {
    els.contactContinue.addEventListener('click', function () {
      var email = String(els.contactEmail.value || '').trim();
      var phone = digitsOf(els.contactPhone.value);
      var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
      var phoneOk = phone.length >= 10 && phone.length <= 13;
      record('contact-continue-click', { emailFilled: email.length > 0, phoneDigits: phone.length, valid: emailOk && phoneOk });
      if (!emailOk || !phoneOk) {
        if (els.contactError) {
          els.contactError.textContent = 'Enter your email address and mobile number to continue.';
          els.contactError.hidden = false;
        }
        return;
      }
      if (els.contactError) { els.contactError.hidden = true; }
      if (els.contactStep) { els.contactStep.hidden = true; }
      if (els.view) { els.view.hidden = false; }
      record('contact-accepted', {});
    });
  }

  // --- pay ----------------------------------------------------------------
  function showPending(text) {
    if (els.view) { els.view.hidden = true; }
    if (els.otp) { els.otp.hidden = true; }
    if (els.pendingText) { els.pendingText.textContent = text; }
    if (els.pending) { els.pending.hidden = false; }
  }
  function iconSvg(tone) {
    if (tone === 'success') {
      return '<svg viewBox="0 0 56 56" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
        '<circle cx="28" cy="28" r="26" fill="#ECFDF3" stroke="#12B76A" stroke-width="2.5"/>' +
        '<path d="M17.5 28.5L24.5 35.5L38.5 21" stroke="#12B76A" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    return '<svg viewBox="0 0 56 56" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<circle cx="28" cy="28" r="26" fill="#FEF3F2" stroke="#F04438" stroke-width="2.5"/>' +
      '<path d="M19.5 19.5L36.5 36.5M36.5 19.5L19.5 36.5" stroke="#F04438" stroke-width="3.4" stroke-linecap="round"/></svg>';
  }
  function showResult(message, tone) {
    if (els.pending) { els.pending.hidden = true; }
    if (els.otp) { els.otp.hidden = true; }
    if (els.view) { els.view.hidden = true; }
    if (els.resultIcon) {
      els.resultIcon.innerHTML = iconSvg(tone);
      els.resultIcon.className = 'result-icon ' + (tone === 'success' ? 'is-success' : 'is-failure');
    }
    if (els.resultMessage) { els.resultMessage.textContent = String(message || ''); }
    if (els.result) { els.result.hidden = false; }
    record('outcome-shown', { message: String(message || ''), tone: tone || 'failure' });
  }
  function showOtp() {
    if (els.pending) { els.pending.hidden = true; }
    if (els.view) { els.view.hidden = true; }
    if (els.otp) { els.otp.hidden = false; }
    record('otp-screen-shown', {});
  }

  if (els.form) {
    els.form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (busy) { return; }
      var parts = readCard();
      var summary = typingSummary();
      record('pay-click', {
        saveCardChecked: !!(els.saveCard && els.saveCard.checked),
        typing: summary,
        cardPanelVisible: !!(els.panels.card && !els.panels.card.hidden)
      });
      busy = true;
      updatePayState();
      clearFormError();

      fetch('/__fixture/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario: SCENARIO,
          card: parts,
          saveCardChecked: !!(els.saveCard && els.saveCard.checked),
          contact: {
            email: els.contactEmail ? String(els.contactEmail.value || '').trim() : '',
            phone: els.contactPhone ? String(els.contactPhone.value || '').trim() : ''
          }
        })
      }).then(function (res) {
        return res.json().then(function (data) {
          return { status: res.status, data: data };
        });
      }).then(function (result) {
        var data = result.data || {};
        if (!data.ok) {
          busy = false;
          var problems = data.problems && data.problems.length ? data.problems : ['card fields were not filled correctly'];
          showFormError('Payment failed: ' + problems.join('; '));
          if (data.detail && data.detail.fields) {
            var i;
            for (i = 0; i < data.detail.fields.length; i++) {
              var f = data.detail.fields[i];
              if (f === 'card number' && els.number) { els.number.setAttribute('aria-invalid', 'true'); }
              if (f === 'expiry' && els.expiry) { els.expiry.setAttribute('aria-invalid', 'true'); }
              if (f === 'cvv' && els.cvv) { els.cvv.setAttribute('aria-invalid', 'true'); }
              if (f === 'name' && els.name) { els.name.setAttribute('aria-invalid', 'true'); }
            }
          }
          updatePayState();
          record('payment-error', { problems: problems, fields: (data.detail && data.detail.fields) || [] });
          return;
        }
        record('card-accepted', {});
        if (data.kind === 'pending') {
          showPending('Processing...');
          window.setTimeout(function () {
            record('pending-shown', { text: 'Processing...' });
          }, DELAY_MS);
          return;
        }
        showPending('Please wait...');
        window.setTimeout(function () {
          if (data.kind === 'otp') {
            showOtp();
          } else {
            showResult(data.message, data.tone || 'failure');
          }
        }, DELAY_MS);
      }).catch(function () {
        busy = false;
        showFormError('Payment failed: card fields were not filled correctly');
        updatePayState();
        record('payment-error', { problems: ['card fields were not filled correctly'], network: true });
      });
    });
  }

  // --- OTP screen behaviour (Verify is disabled until 6 digits) -----------
  if (els.otpInput) {
    els.otpInput.addEventListener('input', function () {
      var digits = digitsOf(els.otpInput.value).slice(0, 6);
      if (els.otpInput.value !== digits) { els.otpInput.value = digits; }
      if (els.verify) { els.verify.disabled = digits.length !== 6; }
    });
  }
  if (els.verify) {
    els.verify.addEventListener('click', function () {
      record('otp-verify-click', { otpDigits: digitsOf(els.otpInput ? els.otpInput.value : '').length });
      if (els.otpHelp) {
        els.otpHelp.textContent = 'The OTP you entered is incorrect. Please try again.';
        els.otpHelp.className = 'otp-help otp-error';
      }
      if (els.otpInput) { els.otpInput.value = ''; }
      els.verify.disabled = true;
    });
  }

  if (els.resultClose) {
    els.resultClose.addEventListener('click', function () {
      record('result-close-click', {});
      try { window.parent.postMessage({ source: 'mock-razorpay', type: 'close' }, '*'); } catch (err) { /* ignore */ }
    });
  }

  record('checkout-loaded', {
    saveCardInitialChecked: !!(els.saveCard && els.saveCard.checked),
    cardPanelInitiallyHidden: !!(els.panels.card && els.panels.card.hidden),
    contactStep: !!els.contactContinue
  });
  updatePayState();
})();
`;

const OPEN_CHECKOUT_JS = String.raw`
(function () {
  'use strict';
  var SCENARIO = __SCENARIO__;
  var CHECKOUT_URL = __CHECKOUT_URL__;
  var opened = false;

  function record(type, data) {
    if (window.__mockRecordEvent) { window.__mockRecordEvent(type, data || {}); }
  }
  function closeModal() {
    var modal = document.getElementById('razorpay-checkout-modal');
    if (modal && modal.parentNode) { modal.parentNode.removeChild(modal); }
    document.body.classList.remove('modal-open');
    opened = false;
    record('checkout-closed');
  }
  window.addEventListener('message', function (ev) {
    if (ev && ev.data && ev.data.source === 'mock-razorpay' && ev.data.type === 'close') { closeModal(); }
  });

  window.__mockOpenCheckout = function () {
    if (opened) { return; }
    opened = true;
    record('pay-now-click', { scenario: SCENARIO });
    var modal = document.createElement('div');
    modal.id = 'razorpay-checkout-modal';
    modal.className = 'razorpay-container';
    modal.setAttribute('data-testid', 'razorpay-checkout-modal');
    modal.setAttribute('data-scenario', SCENARIO);
    modal.innerHTML =
      '<div class="razorpay-backdrop" data-testid="razorpay-backdrop"></div>' +
      '<div class="razorpay-modal" role="dialog" aria-modal="true" aria-label="Razorpay Checkout">' +
        '<button type="button" class="razorpay-close" aria-label="Close checkout" data-testid="razorpay-close">&times;</button>' +
        '<iframe id="razorpay-checkout-frame" name="razorpay-checkout-frame" class="razorpay-checkout-frame" title="Razorpay Checkout" allow="payment" src="' + CHECKOUT_URL + '"></iframe>' +
      '</div>';
    document.body.appendChild(modal);
    document.body.classList.add('modal-open');
    record('checkout-opened', { frameSrc: CHECKOUT_URL });
    var frame = modal.querySelector('iframe');
    if (frame) {
      frame.addEventListener('load', function () { record('checkout-frame-loaded', {}); });
    }
    var closeBtn = modal.querySelector('.razorpay-close');
    if (closeBtn) { closeBtn.addEventListener('click', closeModal); }
  };
})();
`;

// ---------------------------------------------------------------------------
// HTML builders
// ---------------------------------------------------------------------------

function productArtSvg(productId) {
  if (productId === 'watch') {
    return '<svg viewBox="0 0 96 96" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<rect x="30" y="18" width="36" height="60" rx="10" fill="#fff" stroke="#2b6cff" stroke-width="3"/>' +
      '<rect x="35" y="26" width="26" height="44" rx="7" fill="#eef4ff"/>' +
      '<path d="M39 38h18M39 45h12M39 52h15" stroke="#2b6cff" stroke-width="3" stroke-linecap="round"/>' +
      '<rect x="38" y="10" width="20" height="10" rx="4" fill="#c7d7ff"/><rect x="38" y="76" width="20" height="10" rx="4" fill="#c7d7ff"/></svg>';
  }
  if (productId === 'speaker') {
    return '<svg viewBox="0 0 96 96" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<rect x="26" y="20" width="44" height="56" rx="12" fill="#fff" stroke="#2b6cff" stroke-width="3"/>' +
      '<circle cx="48" cy="40" r="9" fill="#eef4ff" stroke="#2b6cff" stroke-width="3"/>' +
      '<circle cx="48" cy="62" r="6" fill="#eef4ff" stroke="#2b6cff" stroke-width="3"/>' +
      '<path d="M70 32c4 3 6 7 6 12s-2 9-6 12" stroke="#7aa2ff" stroke-width="3" stroke-linecap="round"/></svg>';
  }
  return '<svg viewBox="0 0 96 96" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
    '<path d="M20 56v-6c0-15.5 12.5-28 28-28s28 12.5 28 28v6" stroke="#2b6cff" stroke-width="4" stroke-linecap="round"/>' +
    '<rect x="14" y="50" width="16" height="28" rx="7" fill="#fff" stroke="#2b6cff" stroke-width="4"/>' +
    '<rect x="66" y="50" width="16" height="28" rx="7" fill="#fff" stroke="#2b6cff" stroke-width="4"/>' +
    '<path d="M76 78c0 6-5 10-12 10" stroke="#2b6cff" stroke-width="4" stroke-linecap="round"/></svg>';
}

function renderHeader(scenario, cartCount) {
  // Merchant-level pages (login wall / no checkout) must not carry "login"/"razorpay" in their
  // own markup or links, and must not expose a "Cart" link that would let the auditor escape the
  // scenario into the normal storefront. They therefore render a brand-only header.
  if (scenario === 'login' || scenario === 'no-razorpay') {
    return (
      '<header class="site-header">' +
        '<a class="brand" href="/"><span class="brand-mark" aria-hidden="true">M</span> Mock Merchant</a>' +
      '</header>'
    );
  }
  const s = encodeURIComponent(scenario || 'success');
  const countBadge = cartCount ? '<span class="cart-count" aria-label="' + cartCount + ' item in cart">' + cartCount + '</span>' : '';
  return (
    '<header class="site-header">' +
      '<a class="brand" href="/"><span class="brand-mark" aria-hidden="true">M</span> Mock Merchant</a>' +
      '<nav class="nav" aria-label="Main">' +
        '<a href="/listing?scenario=' + s + '">Shop</a>' +
        '<a href="/cart?scenario=' + s + '">Cart ' + countBadge + '</a>' +
      '</nav>' +
    '</header>'
  );
}

function renderFooter() {
  return '<footer class="site-footer">\u00A9 2026 Mock Merchant. Demo store for local testing only.</footer>';
}

function renderCookieBanner() {
  return (
    '<div id="cookie-banner" class="cookie-banner" role="dialog" aria-label="Cookie consent">' +
      '<p>We use cookies to improve your shopping experience.</p>' +
      '<div class="cookie-actions">' +
        '<button type="button" class="btn btn-secondary btn-small" data-cookie-action="reject">Reject non-essential</button>' +
        '<button type="button" class="btn btn-primary btn-small" data-cookie-action="accept">Accept all</button>' +
      '</div>' +
    '</div>'
  );
}

function renderPage(options) {
  const opts = options || {};
  const scenario = opts.scenario || 'success';
  const body = opts.body || '';
  const scripts = [];
  scripts.push(COMMON_JS);
  if (opts.checkout) {
    const checkoutUrl = '/mock-razorpay/checkout?scenario=' + encodeURIComponent(scenario) +
      (opts.contact ? '&contact=' + encodeURIComponent(opts.contact) : '');
    const openJs = OPEN_CHECKOUT_JS
      .replace('__SCENARIO__', () => JSON.stringify(scenario))
      .replace('__CHECKOUT_URL__', () => JSON.stringify(checkoutUrl));
    scripts.push(openJs);
  }
  return (
    '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + escapeHtml(opts.title || 'Mock Merchant') + '</title>\n' +
    '<style>' + MERCHANT_CSS + (opts.checkout ? MODAL_CSS : '') + '</style>\n</head>\n' +
    '<body class="' + escapeHtml(opts.bodyClass || '') + '">\n' +
    renderHeader(scenario, opts.cartCount || 0) + '\n' +
    '<main class="page">\n' + body + '\n</main>\n' +
    renderFooter() + '\n' +
    (opts.banner ? renderCookieBanner() + '\n' : '') +
    (scripts.length ? '<script>\n' + scripts.join('\n;\n') + '\n</script>\n' : '') +
    '</body>\n</html>\n'
  );
}

function renderListingPage(scenario) {
  const s = encodeURIComponent(scenario);
  const cards = PRODUCTS.map((p) => (
    '<a class="product-card" data-testid="product-card" data-product-id="' + escapeHtml(p.id) + '" href="/product?scenario=' + s + '">' +
      '<span class="thumb">' + productArtSvg(p.id) + '</span>' +
      '<span class="card-body">' +
        '<h2>' + escapeHtml(p.name) + '</h2>' +
        '<p class="card-price">' + escapeHtml(p.priceLabel) + '</p>' +
        '<span class="view">View product</span>' +
      '</span>' +
    '</a>'
  )).join('\n');
  const body =
    '<div class="listing-head"><div><p class="eyebrow">Mock Merchant Store</p><h1>Shop everyday essentials</h1>' +
    '<p class="lede">Thoughtfully designed products with free delivery and easy returns.</p></div></div>\n' +
    '<div class="product-grid" data-testid="product-grid">\n' + cards + '\n</div>';
  return renderPage({ title: 'Shop \u2014 Mock Merchant', scenario, body });
}

function renderProductPage(scenario, options) {
  const opts = options || {};
  const mode = opts.mode || 'buy';
  const s = encodeURIComponent(scenario);
  const p = PRIMARY_PRODUCT;
  let actions;
  if (mode === 'cart-entry') {
    const cartHref = '/cart?scenario=' + s + (opts.instant ? '&instant=1' : '');
    actions =
      '<button type="button" id="add-to-cart" class="btn btn-primary" data-testid="add-to-cart" ' +
      'data-nav="' + cartHref + '">Add to Cart</button>';
  } else if (mode === 'instant') {
    actions =
      '<button type="button" id="buy-now" class="btn btn-primary" data-testid="buy-now" ' +
      'data-checkout="open">Buy Now</button>' +
      '<button type="button" id="add-to-cart" class="btn btn-secondary" data-testid="add-to-cart" ' +
      'data-nav="/cart?scenario=' + s + '">Add to Cart</button>';
  } else {
    actions =
      '<button type="button" id="buy-now" class="btn btn-primary" data-testid="buy-now" ' +
      'data-nav="/pay?scenario=' + s + '">Buy Now</button>' +
      '<button type="button" id="add-to-cart" class="btn btn-secondary" data-testid="add-to-cart" ' +
      'data-nav="/cart?scenario=' + s + '">Add to Cart</button>';
  }
  const body =
    '<section class="product-layout">\n' +
      '<div class="product-media">' + productArtSvg(p.id) + '</div>\n' +
      '<div class="product-info">\n' +
        '<p class="eyebrow">Mock Merchant Store</p>\n' +
        '<h1 data-testid="product-title">' + escapeHtml(p.name) + '</h1>\n' +
        '<div class="rating" aria-label="Rated 4.8 out of 5">\u2605\u2605\u2605\u2605\u2605 <span>4.8 \u00B7 128 reviews</span></div>\n' +
        '<p class="price" data-testid="product-price">' + escapeHtml(p.priceLabel) + ' <span class="mrp">' + escapeHtml(p.mrpLabel) + '</span></p>\n' +
        '<p class="desc">' + escapeHtml(p.blurb) + '</p>\n' +
        '<ul class="perks">' + p.perks.map((x) => '<li>' + escapeHtml(x) + '</li>').join('') + '</ul>\n' +
        '<div class="actions">' + actions + '</div>\n' +
        '<div class="payment-strip"><strong>Secure checkout</strong><span>\u00B7</span><span>Free delivery</span><span>\u00B7</span><span>Easy returns</span></div>\n' +
      '</div>\n' +
    '</section>';
  return renderPage({
    title: p.name + ' \u2014 Mock Merchant',
    scenario,
    body,
    checkout: mode === 'instant',
    banner: opts.banner,
    contact: opts.contact,
    cartCount: mode === 'instant' ? 1 : 0,
  });
}

function renderCartPage(scenario, options) {
  const opts = options || {};
  const s = encodeURIComponent(scenario);
  const p = PRIMARY_PRODUCT;
  const instant = !!opts.instant;
  const cta = instant
    ? '<button type="button" id="proceed-to-checkout" class="btn btn-primary btn-wide" data-testid="proceed-to-checkout" data-checkout="open">Proceed to Checkout</button>'
    : '<button type="button" id="proceed-to-checkout" class="btn btn-primary btn-wide" data-testid="proceed-to-checkout" data-nav="/pay?scenario=' + s + '">Proceed to Checkout</button>';
  const body =
    '<p class="eyebrow">Secure checkout</p>\n' +
    '<h1>Your Cart</h1>\n' +
    '<p class="lede">Review your order before continuing to checkout.</p>\n' +
    '<div class="cart-layout">\n' +
      '<div class="panel">\n' +
        '<div class="cart-item">\n' +
          '<div class="cart-thumb">' + productArtSvg(p.id) + '</div>\n' +
          '<div class="meta"><h2>' + escapeHtml(p.name) + '</h2><p>Qty: 1 \u00B7 ' + escapeHtml(p.blurb) + '</p></div>\n' +
          '<div class="line-total">' + escapeHtml(p.priceLabel) + '</div>\n' +
        '</div>\n' +
      '</div>\n' +
      '<div class="panel">\n' +
        '<h2>Order Summary</h2>\n' +
        '<div class="summary-row"><span>Subtotal</span><span>' + escapeHtml(p.priceLabel) + '</span></div>\n' +
        '<div class="summary-row"><span>Delivery</span><span>Free</span></div>\n' +
        '<div class="summary-row total"><span>Total</span><span>' + escapeHtml(p.priceLabel) + '</span></div>\n' +
        '<div class="cart-actions">' + cta + '<a class="link-quiet" href="/product?scenario=' + s + '">Continue shopping</a></div>\n' +
      '</div>\n' +
    '</div>';
  return renderPage({
    title: 'Your Cart \u2014 Mock Merchant',
    scenario,
    body,
    checkout: instant,
    banner: opts.banner,
    contact: opts.contact,
    cartCount: 1,
  });
}

function renderPayPage(scenario, options) {
  const opts = options || {};
  const p = PRIMARY_PRODUCT;
  const body =
    '<div class="pay-layout">\n' +
      '<div class="pay-card">\n' +
        '<p class="eyebrow">Secure checkout</p>\n' +
        '<h1>Order Summary</h1>\n' +
        '<div class="order-line">\n' +
          '<div class="cart-thumb">' + productArtSvg(p.id) + '</div>\n' +
          '<div><h2>' + escapeHtml(p.name) + '</h2><p>Qty: 1 \u00B7 Free delivery</p></div>\n' +
          '<div class="line-total">' + escapeHtml(p.priceLabel) + '</div>\n' +
        '</div>\n' +
        '<div class="summary-row"><span>Subtotal</span><span>' + escapeHtml(p.priceLabel) + '</span></div>\n' +
        '<div class="summary-row"><span>Delivery</span><span>Free</span></div>\n' +
        '<div class="summary-row total"><span>Total</span><span>' + escapeHtml(p.priceLabel) + '</span></div>\n' +
        '<button type="button" id="pay-now" class="btn btn-primary btn-wide pay-now" data-testid="pay-now" data-checkout="open">Pay Now</button>\n' +
        '<p class="secure-note">' +
          '<svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="2" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2" stroke="currentColor" stroke-width="1.5"/></svg>' +
          'Secure checkout \u00B7 Your details are protected' +
        '</p>\n' +
        '<p class="hint" style="text-align:center">By continuing you agree to the store\u2019s terms of service.</p>\n' +
      '</div>\n' +
    '</div>';
  return renderPage({
    title: 'Checkout \u2014 Mock Merchant',
    scenario,
    body,
    checkout: true,
    banner: opts.banner,
    contact: opts.contact,
    cartCount: 1,
  });
}

function renderLoginPage() {
  const body =
    '<div class="auth-layout">\n' +
      '<div class="auth-card" data-login-wall="true">\n' +
        '<p class="eyebrow">Mock Merchant</p>\n' +
        '<h1>Sign in to your account</h1>\n' +
        '<p class="lede">Please sign in to continue to checkout.</p>\n' +
        '<div class="notice" role="alert">Login required to complete your purchase.</div>\n' +
        '<form id="login-form" class="auth-form" action="/login" method="post">\n' +
          '<div class="field"><label for="login-email">Email address</label>' +
            '<input id="login-email" name="email" type="email" autocomplete="username" placeholder="you@example.com" required></div>\n' +
          '<div class="field"><label for="login-password">Password</label>' +
            '<input id="login-password" name="password" type="password" autocomplete="current-password" placeholder="Enter your password" required></div>\n' +
          '<p id="login-error" class="form-error" role="alert" hidden></p>\n' +
          '<button type="submit" id="sign-in" class="btn btn-primary btn-wide" data-testid="sign-in">Sign In</button>\n' +
        '</form>\n' +
        '<div class="auth-links"><a href="/login">Forgot password?</a><span>New to Mock Merchant? <a href="/login">Create an account</a></span></div>\n' +
      '</div>\n' +
    '</div>';
  const html = renderPage({ title: 'Sign in \u2014 Mock Merchant', scenario: 'login', body });
  return html.replace(
    '</body>',
    '<script>\n(function () {\n' +
      '  var form = document.getElementById("login-form");\n' +
      '  if (!form) { return; }\n' +
      '  form.addEventListener("submit", function (ev) {\n' +
      '    ev.preventDefault();\n' +
      '    var err = document.getElementById("login-error");\n' +
      '    if (err) { err.hidden = false; err.textContent = "Sign in is disabled in this demo store."; }\n' +
      '    if (window.__mockRecordEvent) { window.__mockRecordEvent("sign-in-submit", {}); }\n' +
      '  });\n' +
      '})();\n</script>\n</body>'
  );
}

function renderNoRazorpayPage() {
  const p = PRIMARY_PRODUCT;
  const body =
    '<section class="product-layout">\n' +
      '<div class="product-media">' + productArtSvg(p.id) + '</div>\n' +
      '<div class="product-info">\n' +
        '<p class="eyebrow">Mock Merchant Store</p>\n' +
        '<h1 data-testid="product-title">' + escapeHtml(p.name) + '</h1>\n' +
        '<p class="price" data-testid="product-price">' + escapeHtml(p.priceLabel) + '</p>\n' +
        '<p class="desc">' + escapeHtml(p.blurb) + '</p>\n' +
        '<div class="actions">' +
          '<button type="button" id="buy-now" class="btn btn-primary" data-testid="buy-now" data-unavailable="true">Buy Now</button>' +
        '</div>\n' +
        '<div id="unavailable-message" class="unavailable" role="status" hidden>Online checkout is currently unavailable for this store. Please contact support@example.com.</div>\n' +
        '<p class="plain-note">This store does not expose an online checkout on this page.</p>\n' +
      '</div>\n' +
    '</section>';
  const html = renderPage({ title: p.name + ' \u2014 Mock Merchant', scenario: 'no-razorpay', body });
  // Small inline behaviour for the unavailable CTA (no Razorpay strings on this page).
  return html.replace(
    '</body>',
    '<script>\n(function () {\n' +
      '  var btn = document.getElementById("buy-now");\n' +
      '  var msg = document.getElementById("unavailable-message");\n' +
      '  if (btn && msg) {\n' +
      '    btn.addEventListener("click", function () {\n' +
      '      msg.hidden = false;\n' +
      '      btn.textContent = "Unavailable";\n' +
      '      btn.disabled = true;\n' +
      '      if (window.__mockRecordEvent) { window.__mockRecordEvent("buy-now-unavailable", {}); }\n' +
      '    });\n' +
      '  }\n' +
      '})();\n</script>\n</body>'
  );
}

function renderDebugPage(baseUrl) {
  const rows = SCENARIO_IDS.map((id) => {
    const sc = SCENARIOS[id];
    const links = [];
    if (sc.kind === 'merchant') {
      links.push('<a href="' + scenarioUrl(baseUrl, id) + '">' + (id === 'login' ? '/login' : '/no-razorpay') + '</a>');
    } else {
      links.push('<a href="' + scenarioUrl(baseUrl, id, { page: 'pay' }) + '">/pay</a>');
      links.push('<a href="' + scenarioUrl(baseUrl, id, { page: 'product' }) + '">/product</a>');
      links.push('<a href="' + scenarioUrl(baseUrl, id, { page: 'cart-entry' }) + '">/cart-entry</a>');
      links.push('<a href="' + scenarioUrl(baseUrl, id, { page: 'product', instant: true }) + '">/product?instant</a>');
      links.push('<a href="' + scenarioUrl(baseUrl, id, { page: 'pay', contact: 'required' }) + '">/pay?contact=required</a>');
      links.push('<a href="' + scenarioUrl(baseUrl, id, { page: 'pay', banner: true }) + '">/pay?banner</a>');
    }
    return (
      '<div class="debug-row" data-scenario="' + escapeHtml(id) + '">' +
        '<span class="name">' + escapeHtml(id) + '</span>' +
        links.join('') +
        '<span class="expect">' + escapeHtml((sc.expected.bucket || '') + '/' + (sc.expected.subLabel || '')) + '</span>' +
      '</div>'
    );
  }).join('\n');
  const body =
    '<p class="eyebrow">Fixture tooling</p>\n' +
    '<h1>Mock merchant scenarios</h1>\n' +
    '<p class="lede">Local fixture only. Open a link to exercise a scenario by hand; run <code>npm test</code> for the automated suite. ' +
    'The storefront lives at <a href="/" style="color:#2b6cff;font-weight:600">/</a>.</p>\n' +
    '<div class="debug-list">' + rows + '</div>';
  return renderPage({ title: 'Fixture scenarios \u2014 Mock Merchant', scenario: 'success', body });
}

function renderCheckoutPage(scenarioId, options) {
  const opts = options || {};
  const sc = SCENARIOS[scenarioId] || SCENARIOS.success;
  const contactRequired = opts.contact === 'required';
  const contactEmail = contactRequired ? '' : 'test@example.com';
  const contactPhone = contactRequired ? '' : '9999999999';
  const delayMs = Number.isFinite(opts.delayMs) ? Math.max(50, Math.min(2000, opts.delayMs)) : DEFAULT_DELAY_MS;
  const isOtp = sc.kind === 'otp';

  const contactBlock =
    '<div id="contact-step" class="contact-step">' +
      '<div class="contact-strip">' +
        '<div class="contact-field">' +
          '<label for="contact-email">Email</label>' +
          '<input id="contact-email" name="email" type="email" autocomplete="email" aria-label="Email" placeholder="you@example.com" value="' + escapeHtml(contactEmail) + '"' + (contactRequired ? ' required' : '') + '>' +
        '</div>' +
        '<div class="contact-field">' +
          '<label for="contact-phone">Phone</label>' +
          '<input id="contact-phone" name="phone" type="tel" autocomplete="tel" aria-label="Phone" placeholder="10-digit mobile number" value="' + escapeHtml(contactPhone) + '"' + (contactRequired ? ' required' : '') + '>' +
        '</div>' +
      '</div>' +
      (contactRequired
        ? '<p class="contact-note">We\u2019ll send your payment confirmation to these details.</p>' +
          '<p id="contact-error" class="form-error" role="alert" hidden></p>' +
          '<button type="button" id="contact-continue" class="pay-button" data-testid="contact-continue">Continue</button>'
        : '') +
    '</div>';

  const tabsBlock =
    '<div class="tabs" role="tablist" aria-label="Payment methods">' +
      '<button type="button" class="tab" id="tab-upi" role="tab" data-method="upi" aria-selected="true" aria-controls="panel-upi" tabindex="0">UPI</button>' +
      '<button type="button" class="tab" id="tab-card" role="tab" data-method="card" data-testid="card-tab" aria-selected="false" aria-controls="panel-card" tabindex="-1">Card</button>' +
      '<button type="button" class="tab" id="tab-netbanking" role="tab" data-method="netbanking" aria-selected="false" aria-controls="panel-netbanking" tabindex="-1">Netbanking</button>' +
      '<button type="button" class="tab" id="tab-wallet" role="tab" data-method="wallet" aria-selected="false" aria-controls="panel-wallet" tabindex="-1">Wallet</button>' +
    '</div>';

  const paymentView =
    '<div id="payment-view"' + (contactRequired ? ' hidden' : '') + '>' +
      tabsBlock +
      '<div class="tab-panel" id="panel-upi" role="tabpanel" aria-labelledby="tab-upi">' +
        '<p class="panel-note">UPI is currently unavailable for this order. Please pay using a card.</p>' +
      '</div>' +
      '<div class="tab-panel" id="panel-card" role="tabpanel" aria-labelledby="tab-card" hidden>' +
        '<form id="card-form" class="card-form" autocomplete="off">' +
          '<div class="field">' +
            '<label for="card-number">Card Number</label>' +
            '<input id="card-number" name="card.number" type="text" inputmode="numeric" autocomplete="cc-number" placeholder="Card Number" maxlength="23" required aria-label="Card Number" data-testid="card-number">' +
          '</div>' +
          '<div class="field-row">' +
            '<div class="field">' +
              '<label for="card-expiry">Expiry Date</label>' +
              '<input id="card-expiry" name="card.expiry" type="text" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7" required aria-label="Expiry Date" data-testid="card-expiry">' +
            '</div>' +
            '<div class="field">' +
              '<label for="card-cvv">CVV</label>' +
              '<input id="card-cvv" name="card.cvv" type="text" inputmode="numeric" autocomplete="cc-csc" placeholder="CVV" maxlength="4" required aria-label="CVV" data-testid="card-cvv">' +
            '</div>' +
          '</div>' +
          '<div class="field">' +
            '<label for="card-name">Name on Card</label>' +
            '<input id="card-name" name="card.name" type="text" autocomplete="cc-name" placeholder="Name on Card" maxlength="100" required aria-label="Name on Card" data-testid="card-name">' +
          '</div>' +
          '<label class="save-card-row" for="save-card">' +
            '<input type="checkbox" id="save-card" name="save_card" data-testid="save-card" checked>' +
            '<span>Save card as per RBI guidelines</span>' +
          '</label>' +
          '<p class="form-error" id="form-error" role="alert" hidden></p>' +
          '<button type="submit" id="pay-button" class="pay-button" data-testid="pay-button" disabled>Pay Now</button>' +
          '<p class="secure-note">' +
            '<svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="2" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2" stroke="currentColor" stroke-width="1.5"/></svg>' +
            'Your card details are encrypted and secure.' +
          '</p>' +
        '</form>' +
      '</div>' +
      '<div class="tab-panel" id="panel-netbanking" role="tabpanel" aria-labelledby="tab-netbanking" hidden>' +
        '<p class="panel-note">Netbanking is currently unavailable for this order. Please pay using a card.</p>' +
      '</div>' +
      '<div class="tab-panel" id="panel-wallet" role="tabpanel" aria-labelledby="tab-wallet" hidden>' +
        '<p class="panel-note">Wallets are currently unavailable for this order. Please pay using a card.</p>' +
      '</div>' +
    '</div>';

  const pendingView =
    '<div id="pending-view" class="pending-view" hidden>' +
      '<div class="spinner" aria-hidden="true"></div>' +
      '<p id="pending-text" class="pending-text" role="status" aria-live="polite">Please wait...</p>' +
      '<p class="pending-sub">Do not refresh or close this window.</p>' +
    '</div>';

  const otpView =
    '<div id="otp-view" class="otp-view" hidden>' +
      '<div class="otp-badge" aria-hidden="true">' +
        '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="5" y="10" width="14" height="10" rx="2.5" stroke="currentColor" stroke-width="1.8"/><path d="M8 10V7.5a4 4 0 018 0V10" stroke="currentColor" stroke-width="1.8"/></svg>' +
      '</div>' +
      '<h2>Verify your payment</h2>' +
      '<p class="otp-message" id="otp-message">' + escapeHtml(sc.message || 'Enter OTP sent to your mobile number') + '</p>' +
      '<p class="otp-sub">For your security, enter the one-time password sent to your registered mobile number.</p>' +
      '<div class="otp-field">' +
        '<label for="otp-input">Enter OTP</label>' +
        '<input id="otp-input" name="otp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6-digit OTP" aria-label="Enter OTP" data-testid="otp-input">' +
      '</div>' +
      '<button type="button" id="verify-button" class="pay-button" data-testid="verify-button" disabled>Verify</button>' +
      '<p id="otp-help" class="otp-help">OTP sent to your registered mobile number \u2022\u2022\u2022\u2022\u2022 99999</p>' +
    '</div>';

  const resultView =
    '<div id="result-view" class="result-view" hidden>' +
      '<div id="result-icon" class="result-icon" aria-hidden="true"></div>' +
      '<p id="result-message" class="result-message" role="status" aria-live="polite"></p>' +
      '<button type="button" id="result-close" class="result-close" data-testid="result-close">Close</button>' +
    '</div>';

  const clientJs = CHECKOUT_JS
    .replace('__SCENARIO__', () => JSON.stringify(sc.id))
    .replace('__DELAY_MS__', () => String(delayMs));

  return (
    '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>Razorpay Checkout</title>\n<style>' + CHECKOUT_CSS + '</style>\n</head>\n' +
    '<body>\n<div class="checkout-shell">\n' +
      '<header class="checkout-header">' +
        '<div class="merchant-id"><span class="merchant-logo" aria-hidden="true">M</span>' +
          '<div><strong>Mock Merchant</strong><span>Order #MM-1042</span></div></div>' +
        '<div class="checkout-amount" data-testid="checkout-amount">\u20B91,299</div>' +
      '</header>\n' +
      contactBlock + '\n' +
      '<main id="checkout-main" class="checkout-main">\n' +
        paymentView + '\n' + pendingView + '\n' + otpView + '\n' + resultView + '\n' +
      '</main>\n' +
      '<footer class="checkout-footer"><span>Secured by Razorpay</span><span>PCI DSS compliant</span></footer>\n' +
    '</div>\n<script>\n' + clientJs + '\n</script>\n</body>\n</html>\n'
  );
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function isMerchantScenario(scenarioId) {
  return scenarioId === 'login' || scenarioId === 'no-razorpay';
}

function send(res, status, headers, body) {
  const h = Object.assign({ 'Cache-Control': 'no-store' }, headers || {});
  res.writeHead(status, h);
  res.end(body);
}

function sendHtml(req, res, status, html) {
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(html);
  }
}

function sendJson(res, status, value) {
  send(res, status, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify(value));
}

function sendRedirect(res, location) {
  send(res, 302, { Location: location }, '');
}

function readJsonBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        resolve({ ok: false });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: true, value: text ? JSON.parse(text) : {} });
      } catch (err) {
        resolve({ ok: false });
      }
    });
    req.on('error', () => resolve({ ok: false }));
  });
}

/**
 * Create and start the fixture server.
 *
 * @param {object} [options]
 * @param {number} [options.port=0]       0 picks a free port
 * @param {string} [options.host='127.0.0.1']
 * @param {object} [options.expectedCard] {number, expiry, cvv, name}; when set, the checkout
 *                                        only succeeds if the exact values are entered
 * @param {number} [options.delayMs=320]  delay between Pay and the outcome appearing
 * @returns {Promise<object>} fixture handle
 */
async function createMockMerchant(options) {
  const opts = options || {};
  const host = opts.host || DEFAULT_HOST;
  const port = opts.port == null ? 0 : Number(opts.port);
  const delayMs = Number.isFinite(opts.delayMs) ? Math.max(50, Math.min(2000, opts.delayMs)) : DEFAULT_DELAY_MS;
  let expectedCard = normalizeExpectedCard(opts.expectedCard);
  const events = [];
  const observations = [];

  function recordEvent(event) {
    events.push(Object.assign({ receivedAt: new Date().toISOString() }, event || {}));
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  }

  function recordObservation(obs) {
    observations.push(Object.assign({ receivedAt: new Date().toISOString() }, obs || {}));
    if (observations.length > MAX_OBSERVATIONS) observations.splice(0, observations.length - MAX_OBSERVATIONS);
  }

  function view(req, res, page, scenario, html) {
    recordEvent({ source: 'server', type: 'page-view', page: page, scenario: scenario, path: req.url.split('?')[0] });
    sendHtml(req, res, 200, html);
  }

  function resolveScenario(raw) {
    const id = String(raw || 'success');
    if (!SCENARIOS[id]) return null;
    return id;
  }

  async function handleAuthorize(req, res) {
    const parsed = await readJsonBody(req, MAX_EVENT_BODY);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
      sendJson(res, 400, { ok: false, problems: ['card fields were not filled correctly'], detail: { fields: ['request'] } });
      return;
    }
    const body = parsed.value;
    const scenarioId = String(body.scenario || '');
    const scenario = SCENARIOS[scenarioId];
    if (!scenario || scenario.kind === 'merchant') {
      sendJson(res, 400, { ok: false, problems: ['card fields were not filled correctly'], detail: { fields: [] } });
      return;
    }
    const actual = normalizeEnteredCard(body.card);
    const formatErrors = validateCardFormat(actual);
    const saveCardChecked = body.saveCardChecked === true;
    const expected = compareExpected(actual, expectedCard);
    const contact = body.contact && typeof body.contact === 'object' ? body.contact : {};
    const contactEmail = String(contact.email == null ? '' : contact.email).trim();
    const contactPhone = phoneDigits(contact.phone);

    const problems = [];
    if (saveCardChecked) problems.push('save card remained checked');
    if (formatErrors.length > 0 || (expected.configured && !expected.ok)) {
      problems.push('card fields were not filled correctly');
    }
    // Contact details are recorded for assertions but only block payment when the contact step
    // is what the operator is testing; the fixture never blocks the card flow on contact alone.
    const ok = problems.length === 0;
    const detailFields = formatErrors.slice();
    if (expected.configured && !expected.ok) {
      for (const field of expected.mismatched) {
        if (!detailFields.includes(field)) detailFields.push(field);
      }
    }

    recordObservation({
      type: 'authorize',
      scenario: scenarioId,
      saveCardChecked: saveCardChecked,
      formatErrors: formatErrors,
      expectedConfigured: expected.configured,
      expectedOk: expected.ok,
      mismatchedFields: expected.mismatched,
      ok: ok,
      problems: problems,
      contactEmail: contactEmail,
      contactPhoneDigits: contactPhone.length,
      numberDigits: actual.number.length,
      expiryDigits: actual.expiry.length,
      cvvDigits: actual.cvv.length,
      nameLength: actual.name.length,
    });

    if (!ok) {
      sendJson(res, 200, { ok: false, problems: problems, detail: { fields: detailFields } });
      return;
    }
    const payload = {
      ok: true,
      kind: scenario.kind === 'otp' ? 'otp' : scenario.kind === 'pending' ? 'pending' : 'gateway',
      message: scenario.message || '',
      tone: scenario.tone === 'success' ? 'success' : 'failure',
    };
    sendJson(res, 200, payload);
  }

  async function handleRequest(req, res) {
    const base = 'http://' + (req.headers.host || host);
    let url;
    try {
      url = new URL(req.url || '/', base);
    } catch (err) {
      send(res, 400, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Bad request');
      return;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const params = url.searchParams;
    const method = req.method || 'GET';

    // ---- fixture tooling endpoints ----------------------------------------
    if (pathname === '/__fixture/event' && method === 'POST') {
      const parsed = await readJsonBody(req, MAX_EVENT_BODY);
      if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
        recordEvent(Object.assign({ source: 'client' }, parsed.value));
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/__fixture/authorize' && method === 'POST') {
      await handleAuthorize(req, res);
      return;
    }
    if (pathname === '/__fixture/events' && method === 'GET') {
      sendJson(res, 200, { ok: true, events: events, observations: observations });
      return;
    }
    if (pathname === '/__fixture/reset' && method === 'POST') {
      events.length = 0;
      observations.length = 0;
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/__fixture/scenarios' && method === 'GET') {
      sendJson(res, 200, { ok: true, scenarios: SCENARIOS, baseUrl: base });
      return;
    }
    if (pathname === '/__fixture/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'mock-merchant', events: events.length, observations: observations.length });
      return;
    }
    if (pathname === '/favicon.ico') {
      send(res, 204, {}, '');
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      send(res, 405, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Method not allowed');
      return;
    }

    // ---- fixture pages that must never contain the word "razorpay" ------
    if (pathname === '/login') {
      view(req, res, 'login', 'login', renderLoginPage());
      return;
    }
    if (pathname === '/no-razorpay') {
      view(req, res, 'no-razorpay', 'no-razorpay', renderNoRazorpayPage());
      return;
    }

    // ---- checkout iframe --------------------------------------------------
    if (pathname === '/mock-razorpay/checkout') {
      const scenarioId = resolveScenario(params.get('scenario'));
      if (!scenarioId) {
        sendHtml(req, res, 404, '<!DOCTYPE html><html><body><h1>Unknown scenario</h1></body></html>');
        return;
      }
      const contact = params.get('contact') === 'required' ? 'required' : 'prefilled';
      recordEvent({ source: 'server', type: 'page-view', page: 'checkout', scenario: scenarioId, path: pathname });
      sendHtml(req, res, 200, renderCheckoutPage(scenarioId, { contact, delayMs }));
      return;
    }

    // ---- debug index ------------------------------------------------------
    if (pathname === '/debug') {
      sendHtml(req, res, 200, renderDebugPage(base));
      return;
    }

    // ---- storefront / listing --------------------------------------------
    if (pathname === '/' || pathname === '/listing') {
      let scenarioId = resolveScenario(params.get('scenario') || 'success');
      if (!scenarioId) {
        sendHtml(req, res, 400, '<!DOCTYPE html><html><body><h1>Unknown scenario</h1></body></html>');
        return;
      }
      if (isMerchantScenario(scenarioId)) {
        sendRedirect(res, pathname + '?scenario=' + encodeURIComponent(scenarioId));
        return;
      }
      view(req, res, 'listing', scenarioId, renderListingPage(scenarioId));
      return;
    }

    // ---- product / cart-entry / cart / pay --------------------------------
    let page = null;
    let scenarioRaw = null;
    if (pathname === '/product') {
      page = 'product';
      scenarioRaw = params.get('scenario');
    } else if (pathname.startsWith('/product/')) {
      page = 'product';
      scenarioRaw = decodeURIComponent(pathname.slice('/product/'.length));
    } else if (pathname === '/cart-entry') {
      page = 'cart-entry';
      scenarioRaw = params.get('scenario');
    } else if (pathname.startsWith('/cart-entry/')) {
      page = 'cart-entry';
      scenarioRaw = decodeURIComponent(pathname.slice('/cart-entry/'.length));
    } else if (pathname === '/cart') {
      page = 'cart';
      scenarioRaw = params.get('scenario');
    } else if (pathname.startsWith('/cart/')) {
      page = 'cart';
      scenarioRaw = decodeURIComponent(pathname.slice('/cart/'.length));
    } else if (pathname === '/pay' || pathname === '/checkout') {
      page = 'pay';
      scenarioRaw = params.get('scenario');
    } else if (pathname.startsWith('/pay/') && pathname !== '/pay') {
      page = 'pay';
      scenarioRaw = decodeURIComponent(pathname.slice('/pay/'.length));
    }

    if (page) {
      const scenarioId = resolveScenario(scenarioRaw || 'success');
      if (!scenarioId) {
        sendHtml(req, res, 400, '<!DOCTYPE html><html><body><h1>Unknown scenario</h1></body></html>');
        return;
      }
      if (isMerchantScenario(scenarioId)) {
        sendRedirect(res, scenarioId === 'login' ? '/login' : '/no-razorpay');
        return;
      }
      const banner = params.get('banner') === '1';
      const instant = params.get('instant') === '1';
      const contact = params.get('contact') === 'required' ? 'required' : 'prefilled';
      const flow = params.get('flow') || 'buy';
      const query = '?scenario=' + encodeURIComponent(scenarioId) +
        (banner ? '&banner=1' : '') +
        (contact === 'required' ? '&contact=required' : '');
      let html;
      let pageName = page;
      if (page === 'product') {
        const mode = flow === 'cart' ? 'cart-entry' : instant ? 'instant' : 'buy';
        html = renderProductPage(scenarioId, { mode, banner, contact, instant });
        pageName = mode === 'cart-entry' ? 'cart-entry' : 'product';
      } else if (page === 'cart-entry') {
        html = renderProductPage(scenarioId, { mode: 'cart-entry', banner, contact, instant });
      } else if (page === 'cart') {
        html = renderCartPage(scenarioId, { instant, banner, contact });
      } else {
        html = renderPayPage(scenarioId, { banner, contact });
      }
      view(req, res, pageName, scenarioId, html);
      return;
    }

    if (pathname === '/help' || pathname === '/support') {
      sendHtml(req, res, 200,
        renderPage({
          title: 'Help \u2014 Mock Merchant',
          scenario: 'success',
          body: '<p class="eyebrow">Support</p><h1>Help</h1><p class="lede">This is a local fixture store used for automated testing. ' +
            'If you are looking for the scenario index, open <a href="/debug" style="color:#2b6cff;font-weight:600">/debug</a>.</p>',
        }));
      return;
    }

    sendHtml(req, res, 404,
      renderPage({
        title: 'Not found \u2014 Mock Merchant',
        scenario: 'success',
        body: '<p class="eyebrow">404</p><h1>Page not found</h1><p class="lede">The page you requested does not exist in this fixture store.</p>',
      }));
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      try {
        sendJson(res, 500, { ok: false, error: 'Fixture error: ' + (err && err.message ? err.message : 'unknown') });
      } catch (e) { /* ignore */ }
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener('listening', onListening); reject(err); };
    const onListening = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  const baseUrl = 'http://' + host + ':' + actualPort;

  function close() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try {
        server.close(finish);
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch (err) {
        finish();
      }
      setTimeout(finish, 2000);
    });
  }

  return {
    server: server,
    host: host,
    port: actualPort,
    baseUrl: baseUrl,
    url: baseUrl,
    delayMs: delayMs,
    scenarioUrl: (scenarioId, o) => scenarioUrl(baseUrl, scenarioId, o),
    getEvents: () => events.slice(),
    getObservations: () => observations.slice(),
    reset: () => { events.length = 0; observations.length = 0; },
    getExpectedCard: () => (expectedCard ? Object.assign({}, expectedCard) : null),
    setExpectedCard: (card) => { expectedCard = normalizeExpectedCard(card); },
    clearExpectedCard: () => { expectedCard = null; },
    close: close,
  };
}

// ---------------------------------------------------------------------------
// Unit-testable exports + standalone entrypoint
// ---------------------------------------------------------------------------

const api = {
  SCENARIOS: SCENARIOS,
  SCENARIO_IDS: SCENARIO_IDS,
  GATEWAY_SCENARIO_IDS: GATEWAY_SCENARIO_IDS,
  MERCHANT_SCENARIO_IDS: MERCHANT_SCENARIO_IDS,
  REQUIRED_E2E_SCENARIO_IDS: REQUIRED_E2E_SCENARIO_IDS,
  PRODUCTS: PRODUCTS,
  DEFAULT_HOST: DEFAULT_HOST,
  DEFAULT_PORT: DEFAULT_PORT,
  DEFAULT_DELAY_MS: DEFAULT_DELAY_MS,
  createMockMerchant: createMockMerchant,
  startMockMerchant: createMockMerchant,
  scenarioUrl: scenarioUrl,
  defaultTestCard: defaultTestCard,
  normalizeEnteredCard: normalizeEnteredCard,
  normalizeExpectedCard: normalizeExpectedCard,
  validateCardFormat: validateCardFormat,
  compareExpected: compareExpected,
  normalizeExpiryForCompare: normalizeExpiryForCompare,
  escapeHtml: escapeHtml,
  renderCheckoutPage: renderCheckoutPage,
  renderProductPage: renderProductPage,
  renderCartPage: renderCartPage,
  renderPayPage: renderPayPage,
  renderLoginPage: renderLoginPage,
  renderNoRazorpayPage: renderNoRazorpayPage,
  renderListingPage: renderListingPage,
  renderDebugPage: renderDebugPage,
};

module.exports = api;

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    let port = Number(process.env.MOCK_PORT || DEFAULT_PORT);
    let host = process.env.MOCK_HOST || DEFAULT_HOST;
    let expectedCard = null;
    const envCard = {
      number: process.env.MOCK_CARD_NUMBER,
      expiry: process.env.MOCK_CARD_EXPIRY,
      cvv: process.env.MOCK_CARD_CVV,
      name: process.env.MOCK_CARD_NAME,
    };
    if (envCard.number && envCard.expiry && envCard.cvv && envCard.name) {
      expectedCard = envCard;
    }
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--port' && args[i + 1]) { port = Number(args[++i]); }
      else if (arg === '--host' && args[i + 1]) { host = args[++i]; }
      else if (arg === '--help' || arg === '-h') {
        console.log('Usage: node test/fixtures/mock-merchant.js [--port 4173] [--host 127.0.0.1]');
        console.log('Env: MOCK_CARD_NUMBER, MOCK_CARD_EXPIRY, MOCK_CARD_CVV, MOCK_CARD_NAME (optional expected card)');
        process.exit(0);
      }
    }
    const mock = await createMockMerchant({ host, port, expectedCard });
    console.log('Mock merchant listening on ' + mock.baseUrl);
    console.log('Scenario index:  ' + mock.baseUrl + '/debug');
    console.log('Storefront:      ' + mock.baseUrl + '/');
    console.log('Login wall:      ' + mock.baseUrl + '/login');
    console.log('No Razorpay:     ' + mock.baseUrl + '/no-razorpay');
    if (mock.getExpectedCard()) {
      console.log('Checkout expects the card configured via MOCK_CARD_* env vars.');
    } else {
      console.log('Checkout accepts any format-valid test card (no expected card configured).');
    }
    const shutdown = async () => {
      await mock.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })().catch((err) => {
    console.error('Failed to start mock merchant:', err);
    process.exit(1);
  });
}
