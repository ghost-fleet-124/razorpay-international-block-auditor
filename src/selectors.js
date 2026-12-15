'use strict';

/**
 * Selector and heuristic constants shared by the Playwright runtime.
 *
 * Every list is ordered from most specific to most generic. The runtime records
 * the selector that matched in each site's session log so an operator can see
 * exactly how a merchant's markup was handled.
 */

const RAZORPAY_HOST_RE = /(^|\.)razorpay\.(?:com|in)$/i;
const RAZORPAY_SCRIPT_RE = /checkout\.razorpay\.com\/v1\/checkout\.js/i;
const RAZORPAY_HOST_HINT_RE = /razorpay/i;

function isRazorpayHost(hostname) {
  if (!hostname) return false;
  return RAZORPAY_HOST_RE.test(String(hostname));
}

function isRazorpayUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(String(rawUrl));
    return isRazorpayHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Any frame that looks like a Razorpay checkout surface. Host matching is
 * authoritative; class/id hints are a fallback for locally hosted or proxied
 * checkout documents.
 */
function isRazorpayFrameUrl(rawUrl) {
  if (!rawUrl) return false;
  if (isRazorpayUrl(rawUrl)) return true;
  // Local offline verification fixture only. Do not treat an arbitrary
  // merchant path such as /no-razorpay as a gateway frame.
  try {
    const parsed = new URL(String(rawUrl));
    return /^\/mock-razorpay(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return /(?:^|\/)mock-razorpay(?:\/|$)/i.test(String(rawUrl));
  }
}

const RAZORPAY_IFRAME_SELECTORS = [
  'iframe[src*="checkout.razorpay.com"]',
  'iframe[src*="razorpay.com"]',
  'iframe.razorpay-checkout-frame',
  'iframe[class*="razorpay" i]',
  'iframe[id*="razorpay" i]',
  'iframe[name*="razorpay" i]',
];

const RAZORPAY_MODAL_SELECTORS = [
  '.razorpay-container',
  '.razorpay-checkout-frame',
  '#razorpay-checkout',
  '[data-razorpay-checkout]',
  '[id*="razorpay" i]',
  '[class*="razorpay" i]',
  '[data-testid*="razorpay" i]',
];

const RAZORPAY_SCRIPT_SELECTOR = 'script[src*="checkout.razorpay.com/v1/checkout.js"]';

/** Card input candidates. The first four entries mirror the operator spec. */
const CARD_FIELD_SELECTORS = {
  number: [
    'input[name="card.number"]',
    'input[autocomplete="cc-number"]',
    'input[placeholder*="card" i]',
    'input[inputmode="numeric"]',
    'input[name="card_number"]',
    'input[id="card_number"]',
    'input[name="card[number]"]',
    'input[name*="card" i][name*="number" i]',
    'input[aria-label*="card number" i]',
    'input[data-testid*="card" i][data-testid*="number" i]',
  ],
  expiry: [
    'input[name="card.expiry"]',
    'input[autocomplete="cc-exp"]',
    'input[placeholder*="MM" i]',
    'input[name="card_expiry"]',
    'input[id="card_expiry"]',
    'input[name="card[expiry]"]',
    'input[placeholder*="expiry" i]',
    'input[placeholder*="MM / YY" i]',
    'input[aria-label*="expiry" i]',
    'input[data-testid*="expiry" i]',
  ],
  cvv: [
    'input[name="card.cvv"]',
    'input[autocomplete="cc-csc"]',
    'input[placeholder*="CVV" i]',
    'input[name="card_cvv"]',
    'input[id="card_cvv"]',
    'input[name="card[cvv]"]',
    'input[placeholder*="CVC" i]',
    'input[placeholder*="security code" i]',
    'input[aria-label*="cvv" i]',
    'input[aria-label*="cvc" i]',
    'input[data-testid*="cvv" i]',
  ],
  name: [
    'input[name="card.name"]',
    'input[autocomplete="cc-name"]',
    'input[name="card_name"]',
    'input[id="card_name"]',
    'input[name="card[name]"]',
    'input[placeholder*="name on card" i]',
    'input[placeholder*="cardholder" i]',
    'input[aria-label*="name on card" i]',
  ],
};

const CONTACT_FIELD_SELECTORS = {
  email: [
    'input[type="email"]',
    'input[name="email" i]',
    'input[autocomplete="email"]',
    'input[placeholder*="email" i]',
    'input[id*="email" i]',
  ],
  phone: [
    'input[type="tel"]',
    'input[name="contact" i]',
    'input[name="phone" i]',
    'input[name="mobile" i]',
    'input[autocomplete="tel"]',
    'input[placeholder*="phone" i]',
    'input[placeholder*="mobile" i]',
    'input[id*="phone" i]',
    'input[id*="mobile" i]',
  ],
  address: [
    'input[name*="address" i]',
    'textarea[name*="address" i]',
    'input[autocomplete="street-address"]',
    'textarea[autocomplete="street-address"]',
    'input[placeholder*="address" i]',
  ],
  pincode: [
    'input[name*="pincode" i]',
    'input[name*="zip" i]',
    'input[name*="postal" i]',
    'input[autocomplete="postal-code"]',
    'input[placeholder*="pincode" i]',
    'input[placeholder*="pin code" i]',
    'input[placeholder*="zip" i]',
  ],
  billingName: [
    'input[name="billing.name"]',
    'input[name*="billing" i][name*="name" i]',
    'input[autocomplete="billing name"]',
  ],
};

/**
 * Razorpay Payment Page pre-checkout form (pages.razorpay.com). These fields
 * must be filled before the page's Pay button will create an order and open the
 * hosted checkout; they are not card fields.
 */
const PAYMENT_PAGE_FIELD_SELECTORS = {
  amount: [
    'input[placeholder*="amount" i]',
    'input[aria-label*="amount" i]',
    'input[name*="amount" i]',
  ],
  email: [
    'input[name="email" i]',
    'input[type="email"]',
    'input[autocomplete="email"]',
    'input[placeholder*="email" i]',
  ],
  phone: [
    'input[type="tel"]',
    'input[name="phone" i]',
    'input[name="contact" i]',
    'input[placeholder*="mobile" i]',
    'input[placeholder*="phone" i]',
  ],
  purpose: [
    'input[name="purpose" i]',
    'input[placeholder*="purpose" i]',
    'input[aria-label*="purpose" i]',
  ],
};

const OTP_INPUT_SELECTORS = [
  'input[autocomplete="one-time-code"]',
  'input[name*="otp" i]',
  'input[id*="otp" i]',
  'input[name*="verification" i][name*="code" i]',
  'input[placeholder*="otp" i]',
  'input[placeholder*="verification code" i]',
  'input[placeholder*="one-time" i]',
  'input[aria-label*="otp" i]',
  'input[name*="auth" i][name*="code" i]',
];

const OTP_PROMPT_RE =
  /\benter\s+(?:the\s+)?(?:otp|one[-\s]?time\s+password|verification\s+code|auth(?:entication)?\s+code)\b|\botp\s+(?:has\s+been\s+|was\s+|is\s+)?(?:sent|required|needed)\b|\benter\s+otp\b|\bone[-\s]?time\s+password\b|\bverify\s+(?:your\s+)?(?:payment|transaction|identity|card)\b/i;

/** Response containers used for "first toast/modal text" evidence and fallback. */
const RESPONSE_CONTAINER_SELECTOR = [
  '[role="alert"]',
  '[role="status"]',
  '[aria-live]',
  '[class*="toast" i]',
  '[class*="notification" i]',
  '[class*="alert" i]',
  '[class*="error" i]',
  '[class*="fail" i]',
  '[class*="declin" i]',
  '[class*="success" i]',
  '[class*="payment-result" i]',
  '[class*="payment-status" i]',
  '[class*="error-message" i]',
  '[class*="success-message" i]',
  '[data-testid*="error" i]',
  '[data-testid*="success" i]',
  '.razorpay-payment-error',
  '.razorpay-error',
  '[data-razorpay-error]',
].join(', ');

const RESPONSE_MODAL_SELECTOR = [
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[class*="modal" i]',
  '[class*="dialog" i]',
  '[class*="popup" i]',
].join(', ');

/** Text-node hints for candidate collection (case-insensitive source). */
const RESPONSE_HINT_SOURCE = String.raw`(?:international|declin|fail(?:ed|ure)?|error|success(?:ful|fully)?|thank\s*you\s+for\s+(?:your\s+)?(?:order|payment|purchase)|insufficient|invalid|incorrect|wrong\s+card|card\s+expired|expired\s+card|cvv\s+mismatch|mismatch|3d\s*secure|3ds|one[-\s]?time\s+password|otp\s+(?:sent|required|verification|invalid)|verification|authenticat|bank\s+(?:declin|reject|denied)|not\s+allowed|not\s+supported|cross[-\s]?border|foreign\s+card|processing|timed?\s*out|timeout|order\s+(?:confirmed|placed|failed)|payment\s+(?:received|confirmed|failed|declined|successful|success)|transaction\s+(?:failed|successful|declined)|try\s+again|something\s+went\s+wrong|could\s+not|couldn't|unable\s+to|rejected|cancel(?:led|ed)|denied)`;

/** Extra hints valid inside Razorpay frames or on outcome-looking URLs. */
const RELAXED_RESPONSE_HINT_SOURCE = String.raw`(?:thank\s*you|\bsuccess\b|\bpaid\b|\bcomplete(?:d)?\b|\bverified\b|\bconfirmed\b)`;

const OVERLAY_DISMISS_PATTERNS = [
  {
    label: 'accept-cookies',
    re: /^(accept(\s+(all|essential|necessary|selected))?(\s+cookies?)?|allow(\s+(all|cookies?|essential))?|i agree|agree|got it|ok(?:ay)?|yes,?\s*i\s*agree)$/i,
  },
  {
    label: 'close-overlay',
    re: /^(close|dismiss|no thanks|not now|maybe later|×|✕|✖)$/i,
  },
];

const OVERLAY_CONTAINER_SELECTOR = [
  '[class*="cookie" i]',
  '[id*="cookie" i]',
  '[class*="consent" i]',
  '[class*="gdpr" i]',
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[class*="popup" i]',
  '[class*="modal" i]',
  '[class*="newsletter" i]',
].join(', ');

const CARD_TAB_PATTERNS = [
  {
    label: 'card-tab',
    re: /^(card|cards|credit\s*\/\s*debit\s*card|debit\s*\/\s*credit\s*card|credit\s+or\s+debit\s+card|debit\s+card|credit\s+card|pay\s+with\s+card|card\s+payment)$/i,
  },
];

const CARD_TAB_EXCLUDE_RE =
  /save\s*card|add\s*card|saved\s*card|new\s*card|card\s*details|card\s*number|card\s*holder|cardholder|emi|international|debit\s*card\s*\/\s*credit\s*card\s*offers/i;

const CONTINUE_PATTERNS = [
  {
    label: 'continue',
    re: /^(continue|proceed|next|save\s*(?:&|and)\s*continue|continue\s*to\s*(?:payment|checkout|pay))$/i,
  },
];

const BUY_NOW_PATTERNS = [
  {
    label: 'buy-now',
    re: /^(buy\s*now|buy\s*it\s*now|purchase\s*now|order\s*now|buy)$/i,
  },
];

const ADD_TO_CART_PATTERNS = [
  {
    label: 'add-to-cart',
    re: /^(add\s*to\s*(?:cart|bag|basket)|add\s*(?:to\s*)?cart|add\s*item\s*to\s*cart)$/i,
  },
];

const CHECKOUT_PATTERNS = [
  {
    label: 'proceed-to-checkout',
    re: /^(proceed\s*to\s*(?:checkout|payment)|continue\s*to\s*(?:checkout|payment)|checkout|go\s*to\s*checkout|secure\s*checkout|checkout\s*now)$/i,
  },
];

const CART_LINK_PATTERNS = [
  {
    label: 'cart-link',
    re: /^(cart|my\s*cart|view\s*cart|shopping\s*cart|shopping\s*bag|view\s*bag|bag)(?:\s*\(?\d+\)?)?$/i,
  },
];

const PAY_PATTERNS = [
  {
    label: 'pay-now',
    re: /^(pay\s*now|pay\s*securely|pay\s*with\s*razorpay|make\s*(?:a\s*)?payment|proceed\s*to\s*pay|proceed\s*to\s*payment|confirm\s*(?:and\s*)?pay|complete\s*(?:the\s*)?payment|complete\s*(?:the\s*)?order|place\s*order|confirm\s*(?:and\s*)?order|submit\s*order|order\s*now|pay\s*[₹$]\s*[\d,.]+|pay\s*now\s*[₹$]\s*[\d,.]+)$/i,
  },
  {
    label: 'pay',
    re: /^pay\b/i,
  },
  {
    label: 'buy-now-fallback',
    re: /^(buy\s*now|buy\s*it\s*now|purchase\s*now)$/i,
  },
];

const SUBMIT_PATTERNS = [
  {
    label: 'pay-now',
    re: /^(pay\s*now|pay\s*securely|pay\s*with\s*razorpay|make\s*(?:a\s*)?payment|proceed\s*to\s*pay|proceed\s*to\s*payment|complete\s*(?:the\s*)?payment|confirm\s*(?:and\s*)?pay|pay\s*[₹$]\s*[\d,.]+|pay\s*now\s*[₹$]\s*[\d,.]+|pay)$/i,
  },
  {
    label: 'place-order',
    re: /^(place\s*order|complete\s*(?:the\s*)?order|confirm\s*(?:and\s*)?order|submit\s*order|order\s*now)$/i,
  },
  {
    label: 'continue',
    re: /^(continue|proceed|submit|confirm|next)$/i,
  },
];

/** Copy that should never be clicked as a purchase/payment action. */
const ACTION_EXCLUDE_RE =
  /login|log\s*in|sign\s*in|sign\s*up|register|forgot|reset\s+password|subscribe|newsletter|privacy|terms|cookie|contact\s*us|about\s*us|help|faq|shipping|returns?|refund|wishlist|compare|share|review|logout|search|account|profile|order\s*history|track\s*order/i;

const PAY_EXCLUDE_RE =
  /pay\s*later|pay\s*in\s*parts|pay\s*in\s*installments?|emi|installments?|wallet|upi|net\s*banking|netbanking|pay\s+(?:via|using)\s+(?:upi|wallet|netbanking)|add\s*to\s*cart|add\s*to\s*bag|wishlist|cancel|back|login|sign\s*in|subscribe|newsletter|save\s*card|add\s*card|gift\s*card|apply\s*coupon|remove|edit\s*cart/i;

const SUBMIT_EXCLUDE_RE =
  /save\s*card|add\s*card|saved\s*card|cancel|back|remove|edit|apply\s*coupon|change\s*(?:card|method|address)|pay\s*later|emi|wallet|upi|net\s*banking|netbanking|gift\s*card/i;

const LOGIN_PROMPT_RE =
  /\b(?:sign\s*in|log\s*in|login)\s+(?:to\s+(?:continue|your\s+account|view|access|checkout|shop)|required|needed)\b|\bplease\s+(?:sign|log)\s*in\b|\benter\s+your\s+(?:password|credentials)\b|\bwelcome\s+back\b[\s\S]{0,80}\b(?:sign|log)\s*in\b|\bsession\s+(?:has\s+)?expired\b|\b(?:sign|log)\s*in\s+to\s+(?:continue|view|access)\b/i;

const LOGIN_PATH_RE =
  /(?:^|\/)(?:login|signin|sign-in|sign_in|account\/login|auth\/login|user\/login|my-account\/login)(?:\/|$|\?|#)/i;

module.exports = {
  RAZORPAY_HOST_RE,
  RAZORPAY_HOST_HINT_RE,
  RAZORPAY_SCRIPT_RE,
  RAZORPAY_SCRIPT_SELECTOR,
  RAZORPAY_IFRAME_SELECTORS,
  RAZORPAY_MODAL_SELECTORS,
  isRazorpayHost,
  isRazorpayUrl,
  isRazorpayFrameUrl,
  CARD_FIELD_SELECTORS,
  CONTACT_FIELD_SELECTORS,
  PAYMENT_PAGE_FIELD_SELECTORS,
  OTP_INPUT_SELECTORS,
  OTP_PROMPT_RE,
  RESPONSE_CONTAINER_SELECTOR,
  RESPONSE_MODAL_SELECTOR,
  RESPONSE_HINT_SOURCE,
  RELAXED_RESPONSE_HINT_SOURCE,
  OVERLAY_DISMISS_PATTERNS,
  OVERLAY_CONTAINER_SELECTOR,
  CARD_TAB_PATTERNS,
  CARD_TAB_EXCLUDE_RE,
  CONTINUE_PATTERNS,
  BUY_NOW_PATTERNS,
  ADD_TO_CART_PATTERNS,
  CHECKOUT_PATTERNS,
  CART_LINK_PATTERNS,
  PAY_PATTERNS,
  SUBMIT_PATTERNS,
  ACTION_EXCLUDE_RE,
  PAY_EXCLUDE_RE,
  SUBMIT_EXCLUDE_RE,
  LOGIN_PROMPT_RE,
  LOGIN_PATH_RE,
};
