'use strict';

/**
 * Response classification for the International-Block Auditor.
 *
 * Two buckets:
 *   A — the gateway/merchant explicitly rejected the card because it is
 *       international / cross-border / foreign. Bucket A always wins.
 *   B — every other gateway outcome, resolved by a specific-to-generic
 *       precedence order:
 *         SUCCESS > INSUFFICIENT_FUNDS > 3DS_REQUIRED > INVALID_CARD >
 *         BANK_DECLINED > PROCESSING_ERROR > TIMEOUT > DECLINED > OTHER
 *
 * Bucket B precedence is the "specific to generic" order from
 * docs/INTERNAL_CONTRACT.md: for example "invalid OTP" is 3DS_REQUIRED (not
 * INVALID_CARD), "declined by bank" is BANK_DECLINED (not plain DECLINED), and
 * "something went wrong" is PROCESSING_ERROR (not INVALID_CARD via the word
 * "wrong").
 *
 * All matching happens against the normalised text
 * (`String(raw ?? '').replace(/\s+/g, ' ').trim().toLowerCase()`). Patterns also
 * tolerate URL/path separators and hyphens (`payment/success`, `order-confirmed`,
 * `thank-you`, `payment/failed`, ...) because the capture loop may derive a
 * response candidate from a URL path rather than from visible text.
 */

/** Bucket A patterns — exact list from docs/INTERNAL_CONTRACT.md. */
const BUCKET_A_PATTERNS = Object.freeze([
  Object.freeze({
    id: 'international_payments_not_allowed',
    label: 'International payments not allowed',
    pattern: /\binternational\s+payments?\s+(?:are\s+)?not\s+allowed\b/i,
  }),
  Object.freeze({
    id: 'international_card',
    label: 'International cards',
    pattern: /\binternational\s+cards?\b/i,
  }),
  Object.freeze({
    id: 'international_transactions',
    label: 'International transactions',
    pattern: /\binternational\s+transactions?\b/i,
  }),
  Object.freeze({
    id: 'cross_border',
    label: 'Cross-border',
    pattern: /\bcross[\s-]?border\b/i,
  }),
  Object.freeze({
    id: 'not_supported_for_international',
    label: 'Not supported for international',
    pattern: /\bnot\s+supported\s+for\s+international\b/i,
  }),
  Object.freeze({
    id: 'foreign_card',
    label: 'Foreign cards',
    pattern: /\bforeign\s+cards?\b/i,
  }),
]);

/** Canonical sub-label values (Bucket A + Bucket B + operational values). */
const SUBLABELS = Object.freeze({
  SUCCESS: 'SUCCESS',
  DECLINED: 'DECLINED',
  INSUFFICIENT_FUNDS: 'INSUFFICIENT_FUNDS',
  INVALID_CARD: 'INVALID_CARD',
  '3DS_REQUIRED': '3DS_REQUIRED',
  BANK_DECLINED: 'BANK_DECLINED',
  PROCESSING_ERROR: 'PROCESSING_ERROR',
  TIMEOUT: 'TIMEOUT',
  OTHER: 'OTHER',
  INTERNATIONAL_BLOCKED: 'INTERNATIONAL_BLOCKED',
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  RAZORPAY_NOT_FOUND: 'RAZORPAY_NOT_FOUND',
  OTP_REQUIRED: 'OTP_REQUIRED',
  MANUAL_REQUIRED: 'MANUAL_REQUIRED',
});

/**
 * Sub-labels that put a result in the operator manual queue (when the row's
 * bucket is ERROR). Order is significant and matches docs/API_CONTRACT.md.
 */
const MANUAL_QUEUE_LABELS = Object.freeze([
  'LOGIN_REQUIRED',
  'OTP_REQUIRED',
  'MANUAL_REQUIRED',
  'RAZORPAY_NOT_FOUND',
  'TIMEOUT',
]);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Normalise raw response text exactly as the contract specifies.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Return a non-global copy of a regex for boolean tests (avoids `lastIndex`
 * state leaking between calls).
 *
 * @param {RegExp} pattern
 * @returns {RegExp}
 */
function stateless(pattern) {
  return new RegExp(pattern.source, pattern.flags.replace(/g/g, ''));
}

/**
 * Collect the distinct non-empty matches of a pattern in a normalised text.
 *
 * @param {RegExp} pattern
 * @param {string} text
 * @returns {string[]} Matched substrings, in order of appearance, de-duplicated.
 */
function collectMatches(pattern, text) {
  if (!text) return [];
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  const seen = new Set();
  const matches = [];
  let match;
  while ((match = re.exec(text)) !== null) {
    const value = match[0];
    if (value === '') {
      re.lastIndex += 1;
      continue;
    }
    if (!seen.has(value)) {
      seen.add(value);
      matches.push(value);
    }
    if (matches.length >= 25) break;
  }
  return matches;
}

/* -------------------------------------------------------------------------- */
/* Bucket B patterns                                                          */
/* -------------------------------------------------------------------------- */

// Separator class used for URL/path-tolerant phrases.
const S = '[\\s/_-]+';

/**
 * SUCCESS cues.
 *
 * "payment successful", "transaction successful", "order confirmed/placed",
 * "payment received", "thank you", plus URL-derived forms such as
 * `payment/success`, `order-confirmed`, `thank-you`, `payment-complete`,
 * `checkout/success`, `/success`, `/confirmation`, `?status=success` and
 * `payment_status=success`.
 * Negated/contradicted forms ("not successful", "unsuccessful", "thank you but
 * payment failed") are rejected by the rule's guard below instead of by these
 * patterns.
 */
const SUCCESS_PATTERNS = [
  {
    // payment/transaction/purchase/order/checkout + optional "status:" + optional
    // auxiliary/made/successfully + outcome. Covers "Payment successful",
    // "payment was successful", "Payment status: success", "payment/success",
    // "order-confirmed", "checkout/success", "order has been successfully
    // placed", "payment received", "transaction completed", etc.
    pattern: new RegExp(
      `\\b(?:payment|transaction|purchase|order|checkout)${S}(?:status[\\s/_-]*[:=-]?[\\s/_-]*)?` +
        `(?:was${S}|is${S}|has${S}been${S}|have${S}been${S})?(?:made${S})?(?:successfully${S})?` +
        `(?:received|confirmed|successful|successfully|success|complete|completed|placed|processed|paid)\\b`,
      'gi',
    ),
  },
  {
    // Status/result/outcome fields and URL query parameters:
    // "Payment status: success", "status=success", "payment_status=successful",
    // "result: completed", "outcome=ok".
    pattern: new RegExp(
      `\\b(?:payment[\\s_-]?|order[\\s_-]?|transaction[\\s_-]?)?(?:status|result|outcome)\\b[\\s:=/_-]+` +
        `(?:success(?:ful(?:ly)?)?|complete(?:d)?|confirmed|paid|captured|ok)\\b`,
      'gi',
    ),
  },
  {
    // URL-derived success when only the redirect URL is available:
    // ".../success", ".../successful", ".../complete", ".../completed",
    // ".../confirmation", ".../confirmed", ".../done", ".../thank-you".
    pattern: new RegExp(
      `\\bhttps?:\\/\\/[^\\s]*?[/_](?:success(?:ful(?:ly)?)?|thank[-_]?you|thankyou|confirmation|confirmed|complete(?:d)?|done)(?=[/?#]|\\s|$)`,
      'gi',
    ),
  },
  {
    // "successfully paid", "paid successfully", "completed successfully", ...
    pattern: new RegExp(
      `\\b(?:successfully${S}(?:paid|completed|processed|placed|submitted|charged|authorized|authorised|received|done)` +
        `|(?:paid|done|completed|processed|placed|charged|submitted)${S}successfully)\\b`,
      'gi',
    ),
  },
  {
    // "We have received your payment"
    pattern: new RegExp(`\\breceived${S}(?:your${S})?payment\\b`, 'gi'),
  },
  {
    // "Thank you", "thank-you", "thank_you", "thankyou"
    pattern: /\bthank[-\s_]*you\b/gi,
  },
];

/**
 * SUCCESS guards.
 *
 * 1. A negated success phrase ("not successful", "unsuccessful", "not
 *    completed", ...) always blocks SUCCESS.
 * 2. A contradicting failure signal ("payment failed", "declined", "error",
 *    "invalid", "timed out", ...) blocks SUCCESS so "Thank you for your order.
 *    Payment failed." is classified as a failure, not a success. Harmless
 *    wording such as "no error" / "error-free" is removed before this check.
 */
const NEGATED_SUCCESS_PATTERN = new RegExp(
  `\\b(?:not${S}(?:be${S})?successful(?:ly)?|unsuccessful(?:ly)?|not${S}succeeded|did${S}not${S}succeed|never${S}successful` +
    `|not${S}(?:been${S}|be${S})?(?:completed|confirmed|placed|received|processed|paid)` +
    `|could${S}not${S}(?:be${S})?(?:completed|confirmed|placed|processed|received))\\b`,
  'i',
);

const FAILURE_SIGNAL_PATTERN = new RegExp(
  `\\b(?:fail(?:ed|ure|s|ing)?|declin(?:e|ed|es|ing)|reject(?:ed|s|ing)?|den(?:ied|y|ies)|cancel(?:l)?ed` +
    `|error(?:s)?|invalid|insufficient|not${S}enough|expired|timed?[\\s/_-]?out|timeout` +
    `|unable${S}to|could${S}not|couldn'?t|not${S}(?:allowed|supported|accepted|permitted|available|successful))\\b`,
  'i',
);

// "no error", "zero errors", "without any error", "no issues", "error-free"
const HARMLESS_FAILURE_WORDING_PATTERN =
  /\b(?:no|zero|0|without[\s/_-]+(?:any[\s/_-]+)?)[\s/_-]+(?:errors?|failures?|issues?|problems?)\b|\berror[\s/_-]?free\b/gi;

function stripHarmlessFailureWording(text) {
  return text.replace(HARMLESS_FAILURE_WORDING_PATTERN, ' ');
}

function acceptSuccess(text) {
  if (stateless(NEGATED_SUCCESS_PATTERN).test(text)) return false;
  const scrubbed = stripHarmlessFailureWording(text);
  if (stateless(FAILURE_SIGNAL_PATTERN).test(scrubbed)) return false;
  return true;
}

/** INSUFFICIENT_FUNDS cues: insufficient funds/balance, not enough balance. */
const INSUFFICIENT_FUNDS_PATTERNS = [
  { pattern: new RegExp(`\\binsufficient${S}(?:funds?|balance|amount|money|credit|limit)\\b`, 'gi') },
  { pattern: new RegExp(`\\bnot${S}enough${S}(?:funds?|balance|money|credit|amount)\\b`, 'gi') },
  { pattern: new RegExp(`\\b(?:funds?|balance|amount)${S}(?:is${S}|are${S})?(?:insufficient|too${S}low|low|not${S}enough)\\b`, 'gi') },
  { pattern: new RegExp(`\\bnot${S}sufficient${S}(?:funds?|balance|amount)\\b`, 'gi') },
  { pattern: /\blow[\s/_-]+balance\b/gi },
  // Generic fallbacks ("Insufficient", "Not enough").
  { pattern: /\binsufficient\b/gi },
  { pattern: new RegExp(`\\bnot${S}enough\\b`, 'gi') },
];

/**
 * 3DS_REQUIRED cues: 3D Secure/3DS, OTP/one-time password, verification,
 * authentication. Generic "verification" (and "verify" / "authenticate") maps to
 * 3DS_REQUIRED, which is why "verification failed" and "invalid OTP" resolve here
 * before INVALID_CARD or DECLINED.
 */
const THREE_DS_PATTERNS = [
  { pattern: new RegExp(`\\b3[\\s/_-]?d[\\s/_-]?secure\\b`, 'gi') },
  { pattern: new RegExp(`\\b3[\\s/_-]?ds\\b`, 'gi') },
  { pattern: /\botp(?![a-z0-9])/gi },
  { pattern: /\botps\b/gi },
  { pattern: new RegExp(`\\bone[\\s/_-]?time${S}(?:password|passcode|pin|code)\\b`, 'gi') },
  { pattern: /\bverif(?:y|ies|ied|ying|ication|ications)\b/gi },
  { pattern: /\bauthenticat(?:e|es|ed|ing|ion|ions)\b/gi },
];

/**
 * INVALID_CARD cues: invalid/incorrect card, card number, CVV, expiry, details.
 * Generic "invalid"/"incorrect" count only after the 3DS rule has been ruled
 * out (so "invalid OTP" is 3DS_REQUIRED). "wrong" is only matched with a card
 * term so "something went wrong" stays PROCESSING_ERROR.
 */
const INVALID_CARD_PATTERNS = [
  {
    // "invalid card", "invalid card number", "incorrect CVV", "wrong expiry",
    // "invalid card details", "invalid expiry date", ...
    pattern: new RegExp(
      `\\b(?:invalid|incorrect|wrong|bad)${S}(?:card${S})?` +
        `(?:number|card|details?|information|cvv2|cvv|cvc|expiry|expiration|expiry${S}date|expiration${S}date)\\b`,
      'gi',
    ),
  },
  {
    // "card number is invalid", "card details are incorrect", "CVV mismatch",
    // "expiry date is not valid", "card number doesn't match", ...
    pattern: new RegExp(
      `\\b(?:card|cvv|cvc|expiry|expiration|expiry${S}date|expiration${S}date|card${S}number|card${S}details?|card${S}information)\\b` +
        `[^.!?\\n]{0,40}?\\b(?:invalid|incorrect|wrong|not${S}valid|no${S}longer${S}valid|mismatch|does${S}not${S}match|doesn'?t${S}match|not${S}matching)\\b`,
      'gi',
    ),
  },
  {
    // "card has expired", "your card is expired", "expiry date has expired".
    pattern: new RegExp(
      `\\b(?:card|card${S}number|expiry|expiration|expiry${S}date|expiration${S}date|cvv|cvc)\\b[^.!?\\n]{0,20}?\\bexpired\\b`,
      'gi',
    ),
    // "card is not expired" / "card has not yet expired" is not an invalid-card cue.
    exclude: new RegExp(`\\bnot(?:${S}yet)?${S}expired\\b`, 'i'),
  },
  { pattern: /\bexpired[\s/_-]+card\b/gi },
  {
    // "expiry date is in the past", "expiry has passed", "expiration expired".
    pattern: new RegExp(
      `\\b(?:expiry|expiration)(?:${S}date)?${S}(?:is${S}|has${S})?(?:in${S}the${S}past|expired|passed)\\b`,
      'gi',
    ),
  },
  // Generic fallbacks — evaluated only after the 3DS rule.
  { pattern: /\b(?:invalid|incorrect)\b/gi },
];

/**
 * BANK_DECLINED cues: bank declined/rejected/denied, "declined by bank",
 * issuer decline, or generic "bank". "banking" does not match `\bbank\b`.
 */
const BANK_DECLINED_PATTERNS = [
  {
    pattern: new RegExp(
      `\\bbank\\b[^.!?\\n]{0,40}?\\b(?:declined|decline|rejected|reject|denied|deny|refused|refuse)\\b`,
      'gi',
    ),
  },
  {
    pattern: new RegExp(
      `\\b(?:declined|decline|rejected|reject|denied|deny|refused|refuse)\\b[^.!?\\n]{0,25}?\\bby\\b[^.!?\\n]{0,20}?` +
        `\\b(?:the${S}|your${S})?(?:issuer|issuing${S}bank|card${S}issuer|bank)\\b`,
      'gi',
    ),
  },
  {
    pattern: new RegExp(
      `\\b(?:issuer|issuing${S}bank|card${S}issuer)\\b[^.!?\\n]{0,40}?\\b(?:declined|decline|rejected|denied|refused)\\b`,
      'gi',
    ),
  },
  // Generic "bank" — lowest-precedence cue inside this rule.
  { pattern: /\bbank\b/gi },
];

/**
 * PROCESSING_ERROR explicit cues: processing error/failed, error while
 * processing, "something went wrong", failed/unable/could not process(ed).
 * These are used for classification and to mark the outcome as terminal.
 */
const PROCESSING_ERROR_EXPLICIT_PATTERNS = [
  {
    pattern: new RegExp(`\\bprocessing${S}(?:error|errors|failed|failure|issue|issues|problem|problems)\\b`, 'gi'),
  },
  {
    pattern: new RegExp(
      `\\b(?:error|errors|problem|problems|issue|issues|failure|failed)\\b[^.!?\\n]{0,30}?\\b(?:while|during|in|when|with)${S}processing\\b`,
      'gi',
    ),
  },
  {
    pattern: new RegExp(`\\b(?:error|errors|problem|problems|issue|issues|failure|failed)${S}processing\\b`, 'gi'),
  },
  { pattern: new RegExp(`\\bsomething${S}went${S}wrong\\b`, 'gi') },
  {
    pattern: new RegExp(
      `\\b(?:unable|failed|could${S}not|couldn'?t|not${S}able)${S}(?:to${S})?(?:be${S})?process(?:ed|ing)?\\b`,
      'gi',
    ),
  },
  {
    pattern: new RegExp(
      `\\b(?:payment|transaction|order|request)${S}(?:could${S}not|couldn'?t|failed${S}to)${S}(?:be${S})?process(?:ed)?\\b`,
      'gi',
    ),
  },
];

/** PROCESSING_ERROR also matches generic "processing" (non-terminal alone). */
const PROCESSING_ERROR_PATTERNS = [
  ...PROCESSING_ERROR_EXPLICIT_PATTERNS,
  { pattern: /\bprocessing\b/gi },
];

/** TIMEOUT cues: timed out, timeout, time out (URL/hyphen tolerant). */
const TIMEOUT_PATTERNS = [
  { pattern: new RegExp(`\\btimed?[\\s/_-]?out\\b`, 'gi') },
  { pattern: /\btimeout\b/gi },
];

/**
 * DECLINED cues: declined, failed, failure, error, unsuccessful, rejected,
 * denied, plus URL-derived `payment/failed`, `payment/declined`, `order/failed`,
 * `cancel(led|ed)`, and generic failure phrasing ("not completed",
 * "unable to", "could not", "not supported").
 */
const DECLINED_PATTERNS = [
  { pattern: new RegExp(`\\bpayment${S}(?:failed|failure|declin\\w*)\\b`, 'gi') },
  { pattern: new RegExp(`\\border${S}(?:failed|failure|declin\\w*)\\b`, 'gi') },
  { pattern: new RegExp(`\\bcheckout${S}(?:failed|failure|declin\\w*)\\b`, 'gi') },
  {
    // Status/result/outcome fields and URL query parameters:
    // "Payment status: declined", "status=failed", "payment_status=declined",
    // "result: failure".
    pattern: new RegExp(
      `\\b(?:payment[\\s_-]?|order[\\s_-]?|transaction[\\s_-]?)?(?:status|result|outcome)\\b[\\s:=/_-]+` +
        `(?:failed|failure|declin(?:e|ed)|errors?|cancel(?:l)?ed|rejected|unsuccessful|aborted)\\b`,
      'gi',
    ),
  },
  {
    // URL-derived failure when only the redirect URL is available:
    // ".../failed", ".../failure", ".../declined", ".../cancel", ".../aborted".
    pattern: new RegExp(
      `\\bhttps?:\\/\\/[^\\s]*?[/_](?:failed|failure|declin(?:e|ed|es|ing)|error|cancel(?:l)?(?:ed)?|rejected|aborted)(?=[/?#]|\\s|$)`,
      'gi',
    ),
  },
  { pattern: /\bcancel(?:l)?ed\b/gi },
  { pattern: /\bdeclin(?:e|ed|es|ing)\b/gi },
  { pattern: /\bfail(?:ed|ure|s|ing)?\b/gi },
  { pattern: /\berrors?\b/gi },
  { pattern: /\bunsuccessful(?:ly)?\b/gi },
  { pattern: new RegExp(`\\bnot${S}successful(?:ly)?\\b`, 'gi') },
  { pattern: /\breject(?:ed|s|ing)?\b/gi },
  { pattern: /\bden(?:ied|y|ies)\b/gi },
  { pattern: /\baborted\b/gi },
  {
    pattern: new RegExp(
      `\\bnot${S}(?:been${S}|be${S})?(?:placed|completed|processed|confirmed|received|succeeded)\\b`,
      'gi',
    ),
  },
  { pattern: /\bnot[\s/_-]+succeeded\b/gi },
  { pattern: new RegExp(`\\bdid${S}not${S}succeed\\b`, 'gi') },
  { pattern: new RegExp(`\\b(?:unable${S}to|could${S}not|couldn'?t)\\b`, 'gi') },
  { pattern: new RegExp(`\\bnot${S}(?:supported|allowed|accepted|permitted|available)\\b`, 'gi') },
];

/**
 * Bucket B rules in precedence order. The first rule with at least one match
 * (and a satisfied guard) determines the sub-label.
 *
 * @type {Array<{ subLabel: string, patterns: Array<{ pattern: RegExp, exclude?: RegExp }>, accept?: (text: string) => boolean }>}
 */
const SUBLABEL_RULES = [
  { subLabel: SUBLABELS.SUCCESS, patterns: SUCCESS_PATTERNS, accept: acceptSuccess },
  { subLabel: SUBLABELS.INSUFFICIENT_FUNDS, patterns: INSUFFICIENT_FUNDS_PATTERNS },
  { subLabel: SUBLABELS['3DS_REQUIRED'], patterns: THREE_DS_PATTERNS },
  { subLabel: SUBLABELS.INVALID_CARD, patterns: INVALID_CARD_PATTERNS },
  { subLabel: SUBLABELS.BANK_DECLINED, patterns: BANK_DECLINED_PATTERNS },
  { subLabel: SUBLABELS.PROCESSING_ERROR, patterns: PROCESSING_ERROR_PATTERNS },
  { subLabel: SUBLABELS.TIMEOUT, patterns: TIMEOUT_PATTERNS },
  { subLabel: SUBLABELS.DECLINED, patterns: DECLINED_PATTERNS },
];

/**
 * Strong final-outcome signals used to score capture candidates. Bucket A
 * responses always qualify. The list follows docs/INTERNAL_CONTRACT.md and also
 * includes the URL-derived forms (`payment/success`, `order/failed`,
 * `thank-you`, ...) so path-derived candidates are not discarded.
 */
const GATEWAY_OUTCOME_PATTERNS = [
  /\binternational\b/i,
  /\bdeclin(?:e|ed|es|ing)\b/i,
  /\bfail(?:ed|ure|s|ing)?\b/i,
  /\berrors?\b/i,
  /\bsuccess(?:ful(?:ly)?)?\b/i,
  /\bunsuccessful(?:ly)?\b/i,
  /\bthank[-\s_]*you\b/i,
  /\binsufficient\b/i,
  new RegExp(`\\bnot${S}enough\\b`, 'i'),
  /\binvalid\b/i,
  /\b3[\s/_-]?d[\s/_-]?secure\b/i,
  /\b3[\s/_-]?ds\b/i,
  /\botp(?![a-z0-9])/i,
  new RegExp(`\\bone[\\s/_-]?time${S}(?:password|passcode|pin|code)\\b`, 'i'),
  /\bverif(?:y|ies|ied|ying|ication|ications)\b/i,
  /\bauthenticat(?:e|es|ed|ing|ion|ions)\b/i,
  new RegExp(`\\bbank\\b[^.!?\\n]{0,30}?\\bdeclin(?:e|ed)\\b`, 'i'),
  new RegExp(
    `\\bdeclin(?:e|ed)\\b[^.!?\\n]{0,20}?\\bby\\b[^.!?\\n]{0,20}?\\b(?:the${S}|your${S})?(?:issuer|bank|issuing${S}bank|card${S}issuer)\\b`,
    'i',
  ),
  new RegExp(`\\bnot${S}allowed\\b`, 'i'),
  new RegExp(`\\bnot${S}supported\\b`, 'i'),
  /\bcross[\s-]?border\b/i,
  new RegExp(`\\bforeign${S}cards?\\b`, 'i'),
  /\btimed?[\s/_-]?out\b/i,
  /\btimeout\b/i,
  new RegExp(`\\bprocessing${S}(?:error|failed|failure)\\b`, 'i'),
  new RegExp(
    `\\b(?:error|problem|issue|failure)${S}(?:while|during|in)${S}processing\\b`,
    'i',
  ),
  new RegExp(`\\bsomething${S}went${S}wrong\\b`, 'i'),
  new RegExp(`\\border${S}(?:confirmed|placed|complete|completed)\\b`, 'i'),
  new RegExp(
    `\\bpayment${S}(?:received|confirmed|successful|success|complete|completed|failed|failure|declin\\w*)\\b`,
    'i',
  ),
  new RegExp(`\\border${S}(?:failed|failure|declin\\w*)\\b`, 'i'),
  new RegExp(
    `\\bcheckout${S}(?:success(?:ful(?:ly)?)?|complete(?:d)?|confirmed|failed|failure|declin\\w*|cancel(?:l)?ed|aborted)\\b`,
    'i',
  ),
  new RegExp(
    `\\b(?:payment[\\s_-]?|order[\\s_-]?|transaction[\\s_-]?)?(?:status|result|outcome)\\b[\\s:=/_-]+` +
      `(?:success(?:ful(?:ly)?)?|complete(?:d)?|confirmed|paid|captured|ok|failed|failure|declin(?:e|ed)|errors?|cancel(?:l)?ed|rejected|unsuccessful|aborted)\\b`,
    'i',
  ),
  /\bhttps?:\/\/[^\s]*?[/_](?:success(?:ful(?:ly)?)?|thank[-_]?you|thankyou|confirmation|confirmed|complete(?:d)?|done)(?=[/?#]|\s|$)/i,
  /\bhttps?:\/\/[^\s]*?[/_](?:failed|failure|declin(?:e|ed|es|ing)|error|cancel(?:l)?(?:ed)?|rejected|aborted)(?=[/?#]|\s|$)/i,
  /\breject(?:ed|s|ing)?\b/i,
  /\bcancel(?:l)?ed\b/i,
  /\bexpired\b/i,
  new RegExp(`\\bunable${S}to\\b`, 'i'),
  new RegExp(`\\bcould${S}not\\b|\\bcouldn'?t\\b`, 'i'),
];

/* -------------------------------------------------------------------------- */
/* Evaluation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Test whether any Bucket A pattern matches raw text.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
function isBucketAResponse(text) {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  return BUCKET_A_PATTERNS.some((entry) => stateless(entry.pattern).test(normalized));
}

/**
 * Collect Bucket A matches (all patterns that matched, with the matched text).
 *
 * @param {string} normalized
 * @returns {Array<{ id: string, label: string, match: string }>}
 */
function collectBucketAMatches(normalized) {
  const matched = [];
  const seen = new Set();
  for (const entry of BUCKET_A_PATTERNS) {
    for (const value of collectMatches(entry.pattern, normalized)) {
      const key = `${entry.id}\u0000${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matched.push({ id: entry.id, label: entry.label, match: value });
    }
  }
  return matched;
}

/**
 * Evaluate Bucket B rules in precedence order.
 *
 * Only patterns belonging to the winning rule are reported in
 * `matchedSubLabelPatterns`, so every reported entry explains the chosen
 * sub-label (and `subLabel` always equals the classification result).
 *
 * @param {string} normalized
 * @returns {{ subLabel: string, matched: Array<{ subLabel: string, match: string }> }}
 */
function evaluateBucketBRules(normalized) {
  if (!normalized) return { subLabel: SUBLABELS.OTHER, matched: [] };

  for (const rule of SUBLABEL_RULES) {
    const matched = [];
    const seen = new Set();
    for (const entry of rule.patterns) {
      for (const value of collectMatches(entry.pattern, normalized)) {
        if (entry.exclude && stateless(entry.exclude).test(value)) continue;
        if (seen.has(value)) continue;
        seen.add(value);
        matched.push({ subLabel: rule.subLabel, match: value });
      }
    }
    if (matched.length === 0) continue;
    if (rule.accept && !rule.accept(normalized)) continue;
    return { subLabel: rule.subLabel, matched };
  }

  return { subLabel: SUBLABELS.OTHER, matched: [] };
}

/**
 * Classify a raw gateway/merchant response.
 *
 * @param {unknown} raw Raw response text (any value; coerced with `String(raw ?? '')`).
 * @returns {{
 *   bucket: 'A' | 'B',
 *   subLabel: string,
 *   rawResponse: string,
 *   normalized: string,
 *   matchedBucketAPatterns: Array<{ id: string, label: string, match: string }>,
 *   matchedSubLabelPatterns: Array<{ subLabel: string, match: string }>
 * }}
 */
function classifyResponse(raw) {
  const rawResponse = String(raw == null ? '' : raw);
  const normalized = normalizeText(rawResponse);

  const matchedBucketAPatterns = collectBucketAMatches(normalized);
  if (matchedBucketAPatterns.length > 0) {
    return {
      bucket: 'A',
      subLabel: SUBLABELS.INTERNATIONAL_BLOCKED,
      rawResponse,
      normalized,
      matchedBucketAPatterns,
      matchedSubLabelPatterns: [],
    };
  }

  const { subLabel, matched } = evaluateBucketBRules(normalized);
  return {
    bucket: 'B',
    subLabel,
    rawResponse,
    normalized,
    matchedBucketAPatterns: [],
    matchedSubLabelPatterns: matched,
  };
}

/**
 * Does the text contain one of the explicit processing-error phrases (as
 * opposed to a bare "processing" / "please wait" placeholder)?
 *
 * @param {string} normalized
 * @returns {boolean}
 */
function isExplicitProcessingError(normalized) {
  if (!normalized) return false;
  return PROCESSING_ERROR_EXPLICIT_PATTERNS.some((entry) => stateless(entry.pattern).test(normalized));
}

/**
 * Does the text look like a gateway/merchant outcome at all? Used to score
 * capture candidates; broad by design (Bucket A or any strong final-outcome
 * pattern, including URL-derived path forms).
 *
 * @param {unknown} text
 * @returns {boolean}
 */
function looksLikeGatewayResponse(text) {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  if (isBucketAResponse(normalized)) return true;
  return GATEWAY_OUTCOME_PATTERNS.some((pattern) => stateless(pattern).test(normalized));
}

/**
 * Is the text a stable final outcome that should stop the capture loop early?
 *
 * True for Bucket A, SUCCESS, DECLINED, INSUFFICIENT_FUNDS, INVALID_CARD,
 * BANK_DECLINED, TIMEOUT, and explicit processing-error messages ("processing
 * error", "error while processing", "something went wrong", "unable to
 * process"). False for 3DS / OTP / verification states, bare "processing" /
 * "please wait" (which classify as PROCESSING_ERROR / OTHER but are not final),
 * and OTHER.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
function isTerminalResponse(text) {
  const normalized = normalizeText(text);
  if (!normalized) return false;

  const classification = classifyResponse(normalized);
  if (classification.bucket === 'A') return true;

  switch (classification.subLabel) {
    case SUBLABELS.SUCCESS:
    case SUBLABELS.DECLINED:
    case SUBLABELS.INSUFFICIENT_FUNDS:
    case SUBLABELS.INVALID_CARD:
    case SUBLABELS.BANK_DECLINED:
    case SUBLABELS.TIMEOUT:
      return true;
    case SUBLABELS.PROCESSING_ERROR:
      return isExplicitProcessingError(normalized);
    default:
      // 3DS_REQUIRED and OTHER are not terminal.
      return false;
  }
}

module.exports = {
  BUCKET_A_PATTERNS,
  SUBLABELS,
  MANUAL_QUEUE_LABELS,
  classifyResponse,
  isBucketAResponse,
  looksLikeGatewayResponse,
  isTerminalResponse,
};
