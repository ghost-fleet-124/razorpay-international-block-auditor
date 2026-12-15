'use strict';

/**
 * Unit tests for src/classify.js.
 *
 * Expected results follow docs/INTERNAL_CONTRACT.md + the user specification:
 *   - Bucket A: the eight required international/cross-border phrases, in any
 *     case/whitespace/punctuation, always beat every Bucket B rule.
 *   - Bucket B precedence: SUCCESS > INSUFFICIENT_FUNDS > 3DS_REQUIRED >
 *     INVALID_CARD > BANK_DECLINED > PROCESSING_ERROR > TIMEOUT > DECLINED > OTHER.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const classify = require(path.join(__dirname, '..', 'src', 'classify.js'));

const {
  BUCKET_A_PATTERNS,
  SUBLABELS,
  MANUAL_QUEUE_LABELS,
  classifyResponse,
  isBucketAResponse,
  looksLikeGatewayResponse,
  isTerminalResponse,
} = classify;

/* -------------------------------------------------------------------------- */
/* Module surface                                                             */
/* -------------------------------------------------------------------------- */

test('exports the contract module surface', () => {
  assert.ok(Array.isArray(BUCKET_A_PATTERNS));
  assert.equal(BUCKET_A_PATTERNS.length, 6);
  for (const entry of BUCKET_A_PATTERNS) {
    assert.equal(typeof entry.id, 'string');
    assert.equal(typeof entry.label, 'string');
    assert.ok(entry.pattern instanceof RegExp, 'pattern must be a RegExp');
    assert.ok(entry.pattern.flags.includes('i'), 'patterns must be case-insensitive');
  }
  assert.deepEqual(
    BUCKET_A_PATTERNS.map((p) => p.id),
    [
      'international_payments_not_allowed',
      'international_card',
      'international_transactions',
      'cross_border',
      'not_supported_for_international',
      'foreign_card',
    ],
  );

  assert.equal(SUBLABELS.SUCCESS, 'SUCCESS');
  assert.equal(SUBLABELS.DECLINED, 'DECLINED');
  assert.equal(SUBLABELS.INSUFFICIENT_FUNDS, 'INSUFFICIENT_FUNDS');
  assert.equal(SUBLABELS.INVALID_CARD, 'INVALID_CARD');
  assert.equal(SUBLABELS['3DS_REQUIRED'], '3DS_REQUIRED');
  assert.equal(SUBLABELS.BANK_DECLINED, 'BANK_DECLINED');
  assert.equal(SUBLABELS.PROCESSING_ERROR, 'PROCESSING_ERROR');
  assert.equal(SUBLABELS.TIMEOUT, 'TIMEOUT');
  assert.equal(SUBLABELS.OTHER, 'OTHER');
  assert.equal(SUBLABELS.INTERNATIONAL_BLOCKED, 'INTERNATIONAL_BLOCKED');
  assert.equal(SUBLABELS.LOGIN_REQUIRED, 'LOGIN_REQUIRED');
  assert.equal(SUBLABELS.RAZORPAY_NOT_FOUND, 'RAZORPAY_NOT_FOUND');
  assert.equal(SUBLABELS.OTP_REQUIRED, 'OTP_REQUIRED');
  assert.equal(SUBLABELS.MANUAL_REQUIRED, 'MANUAL_REQUIRED');

  assert.deepEqual([...MANUAL_QUEUE_LABELS], [
    'LOGIN_REQUIRED',
    'OTP_REQUIRED',
    'MANUAL_REQUIRED',
    'RAZORPAY_NOT_FOUND',
    'TIMEOUT',
  ]);

  for (const fn of [classifyResponse, isBucketAResponse, looksLikeGatewayResponse, isTerminalResponse]) {
    assert.equal(typeof fn, 'function');
  }
});

/* -------------------------------------------------------------------------- */
/* Bucket A — the eight required phrases                                      */
/* -------------------------------------------------------------------------- */

const BUCKET_A_PHRASES = [
  'International payments not allowed',
  'International payments are not allowed',
  'International card',
  'International cards are not supported',
  'International transactions',
  'Cross-border',
  'Not supported for international',
  'Foreign card',
];

test('all eight required Bucket A phrases classify as A/INTERNATIONAL_BLOCKED', () => {
  for (const phrase of BUCKET_A_PHRASES) {
    const result = classifyResponse(phrase);
    assert.equal(result.bucket, 'A', `phrase "${phrase}" should be Bucket A`);
    assert.equal(result.subLabel, 'INTERNATIONAL_BLOCKED', `phrase "${phrase}" subLabel`);
    assert.equal(result.rawResponse, phrase, 'rawResponse must preserve the original text');
    assert.equal(result.normalized, phrase.toLowerCase());
    assert.ok(result.matchedBucketAPatterns.length >= 1, `phrase "${phrase}" should record matched patterns`);
    assert.deepEqual(result.matchedSubLabelPatterns, [], 'Bucket A must not run Bucket B patterns');
    assert.equal(isBucketAResponse(phrase), true);
  }
});

test('Bucket A phrases are matched inside realistic gateway sentences', () => {
  const sentences = [
    'Payment failed: International cards are not supported.',
    'Sorry, international payments are not allowed on this merchant.',
    'Your international card cannot be used here.',
    'International transactions are currently blocked.',
    'Cross-border payments are not accepted.',
    'This card is not supported for international payments.',
    'Foreign cards are not accepted at this store.',
    'International payments not allowed',
    'Transaction declined - foreign card detected',
    'We cannot process cross border transactions.',
  ];
  for (const sentence of sentences) {
    const result = classifyResponse(sentence);
    assert.equal(result.bucket, 'A', `"${sentence}" should be Bucket A`);
    assert.equal(result.subLabel, 'INTERNATIONAL_BLOCKED');
    assert.equal(isBucketAResponse(sentence), true);
    assert.equal(isTerminalResponse(sentence), true, 'Bucket A is always a terminal response');
    assert.equal(looksLikeGatewayResponse(sentence), true);
  }
});

test('Bucket A patterns tolerate mixed case, extra whitespace, newlines and punctuation', () => {
  const variants = [
    ['  INTERNATIONAL   CARDS   ARE   NOT   SUPPORTED!!!  ', 'international cards are not supported!!!'],
    ['INTERNATIONAL payments NOT allowed', 'international payments not allowed'],
    ['International\nCard', 'international card'],
    ['CROSS-BORDER', 'cross-border'],
    ['cross   border', 'cross border'],
    ['FOREIGN CARD.', 'foreign card.'],
    ['Not  Supported  For  International', 'not supported for international'],
    ['International\tTransactions', 'international transactions'],
  ];
  for (const [input, normalized] of variants) {
    const result = classifyResponse(input);
    assert.equal(result.bucket, 'A', `variant ${JSON.stringify(input)}`);
    assert.equal(result.subLabel, 'INTERNATIONAL_BLOCKED');
    assert.equal(result.normalized, normalized);
    assert.equal(result.rawResponse, input, 'rawResponse keeps the original whitespace/case');
  }
});

test('Bucket A match metadata identifies the matched pattern and text', () => {
  const table = [
    ['International payments not allowed', ['international_payments_not_allowed'], 'international payments not allowed'],
    ['International payments are not allowed', ['international_payments_not_allowed'], 'international payments are not allowed'],
    ['International card', ['international_card'], 'international card'],
    ['International cards are not supported', ['international_card'], 'international cards'],
    ['International transactions', ['international_transactions'], 'international transactions'],
    ['Cross-border', ['cross_border'], 'cross-border'],
    ['Not supported for international', ['not_supported_for_international'], 'not supported for international'],
    ['Foreign card', ['foreign_card'], 'foreign card'],
    [
      'Card not supported for international transactions',
      ['international_transactions', 'not_supported_for_international'],
      null,
    ],
  ];
  for (const [input, expectedIds, expectedMatch] of table) {
    const result = classifyResponse(input);
    const ids = result.matchedBucketAPatterns.map((m) => m.id);
    assert.deepEqual(ids, expectedIds, `pattern ids for "${input}"`);
    for (const match of result.matchedBucketAPatterns) {
      assert.equal(typeof match.label, 'string');
      assert.equal(typeof match.match, 'string');
      assert.ok(match.match.length > 0);
      assert.ok(result.normalized.includes(match.match), 'match must be a substring of the normalised text');
    }
    if (expectedMatch) {
      assert.ok(
        result.matchedBucketAPatterns.some((m) => m.match === expectedMatch),
        `expected match "${expectedMatch}" for "${input}"`,
      );
    }
  }
});

test('Bucket A wins over every Bucket B rule', () => {
  const conflicts = [
    'International cards are not supported. Payment failed.',
    'Your card was declined. Cross-border payments are not accepted.',
    'Foreign card declined due to insufficient funds.',
    'International card. Payment successful.',
    'International transactions are not allowed. Bank declined.',
    'Not supported for international transactions. 3D Secure required.',
    'Cross-border card. Order confirmed.',
    'International payments are not allowed. OTP required.',
  ];
  for (const text of conflicts) {
    const result = classifyResponse(text);
    assert.equal(result.bucket, 'A', `Bucket A must win for "${text}"`);
    assert.equal(result.subLabel, 'INTERNATIONAL_BLOCKED');
    assert.deepEqual(result.matchedSubLabelPatterns, []);
  }
});

test('non-Bucket-A text containing "international"/"cross border"-like words is not Bucket A', () => {
  const negatives = [
    'International shipping is not available for this order.',
    'Supported for domestic cards only.',
    'Foreign currency conversion fee applies.',
    'Your international order has shipped.',
    'Cross-check your details and try again.',
    'Payment failed',
    'Welcome international customers',
  ];
  for (const text of negatives) {
    assert.equal(isBucketAResponse(text), false, `"${text}" must not be Bucket A`);
    assert.notEqual(classifyResponse(text).bucket, 'A');
  }
  assert.equal(isBucketAResponse(''), false);
  assert.equal(isBucketAResponse(null), false);
  assert.equal(isBucketAResponse(undefined), false);
});

/* -------------------------------------------------------------------------- */
/* Bucket B — individual sub-labels                                           */
/* -------------------------------------------------------------------------- */

const BUCKET_B_CASES = [
  // SUCCESS
  ['Payment successful', 'SUCCESS'],
  ['Payment successful. Thank you for your payment.', 'SUCCESS'],
  ['Your payment was successful', 'SUCCESS'],
  ['Transaction successful', 'SUCCESS'],
  ['Order confirmed', 'SUCCESS'],
  ['Order placed successfully', 'SUCCESS'],
  ['Payment received', 'SUCCESS'],
  ['Thank you for your payment', 'SUCCESS'],
  ['Thank you for your order', 'SUCCESS'],
  ['Payment status: success', 'SUCCESS'],
  ['We have received your payment', 'SUCCESS'],
  ['Payment completed successfully', 'SUCCESS'],
  ['Your order has been successfully placed', 'SUCCESS'],
  ['Payment successful. No errors.', 'SUCCESS'],
  ['Thank you', 'SUCCESS'],

  // SUCCESS negative guards -> must NOT be SUCCESS
  ['Payment was not successful', 'DECLINED'],
  ['Payment unsuccessful', 'DECLINED'],
  ['Thank you for your order. Payment failed.', 'DECLINED'],
  ['Thank you for your payment. Your card was declined.', 'DECLINED'],
  ['Order not confirmed', 'DECLINED'],
  ['Order could not be placed', 'DECLINED'],
  ['Payment not completed', 'DECLINED'],

  // INSUFFICIENT_FUNDS
  ['Your card was declined due to insufficient funds', 'INSUFFICIENT_FUNDS'],
  ['Insufficient balance', 'INSUFFICIENT_FUNDS'],
  ['Not enough balance', 'INSUFFICIENT_FUNDS'],
  ['Insufficient funds', 'INSUFFICIENT_FUNDS'],
  ['Your card has insufficient funds', 'INSUFFICIENT_FUNDS'],
  ['Not sufficient funds', 'INSUFFICIENT_FUNDS'],
  ['Low balance', 'INSUFFICIENT_FUNDS'],
  ['Insufficient', 'INSUFFICIENT_FUNDS'],
  ['Payment failed. Insufficient funds', 'INSUFFICIENT_FUNDS'],

  // 3DS_REQUIRED
  ['Enter OTP sent to your mobile number', '3DS_REQUIRED'],
  ['Please complete 3D Secure authentication', '3DS_REQUIRED'],
  ['3DS verification required', '3DS_REQUIRED'],
  ['OTP verification failed', '3DS_REQUIRED'],
  ['Invalid OTP', '3DS_REQUIRED'],
  ['OTP failed', '3DS_REQUIRED'],
  ['One-time password required', '3DS_REQUIRED'],
  ['Authentication required', '3DS_REQUIRED'],
  ['Verification failed', '3DS_REQUIRED'],
  ['Please verify your card', '3DS_REQUIRED'],
  ['Your card was declined. OTP required', '3DS_REQUIRED'],
  ['Payment failed. 3DS authentication failed.', '3DS_REQUIRED'],

  // INVALID_CARD
  ['Invalid card number', 'INVALID_CARD'],
  ['Invalid card details', 'INVALID_CARD'],
  ['Incorrect CVV', 'INVALID_CARD'],
  ['Your card number is invalid', 'INVALID_CARD'],
  ['Card expiry is invalid', 'INVALID_CARD'],
  ['Invalid expiry date', 'INVALID_CARD'],
  ['Your card has expired', 'INVALID_CARD'],
  ['Expired card', 'INVALID_CARD'],
  ['CVV mismatch', 'INVALID_CARD'],
  ['Wrong card number', 'INVALID_CARD'],
  ['Invalid card', 'INVALID_CARD'],
  ["Your card's expiry date is in the past", 'INVALID_CARD'],

  // BANK_DECLINED
  ['Your card was declined by the issuing bank', 'BANK_DECLINED'],
  ['Declined by bank', 'BANK_DECLINED'],
  ['Bank declined the transaction', 'BANK_DECLINED'],
  ['Your bank rejected the payment', 'BANK_DECLINED'],
  ['Issuer declined', 'BANK_DECLINED'],
  ['Card declined by issuer', 'BANK_DECLINED'],
  ['Bank error', 'BANK_DECLINED'],
  ['Payment failed. Bank declined.', 'BANK_DECLINED'],
  ['Bank declined. Payment failed.', 'BANK_DECLINED'],

  // PROCESSING_ERROR
  ['Payment processing error', 'PROCESSING_ERROR'],
  ['Error while processing your payment', 'PROCESSING_ERROR'],
  ['Something went wrong', 'PROCESSING_ERROR'],
  ['Payment processing failed', 'PROCESSING_ERROR'],
  ['Unable to process your payment', 'PROCESSING_ERROR'],
  ['We could not process your payment', 'PROCESSING_ERROR'],
  ['Error processing payment', 'PROCESSING_ERROR'],
  ['Payment failed while processing', 'PROCESSING_ERROR'],
  ['Processing...', 'PROCESSING_ERROR'],

  // TIMEOUT
  ['Your payment has timed out', 'TIMEOUT'],
  ['Request timeout', 'TIMEOUT'],
  ['Time out occurred', 'TIMEOUT'],
  ['Transaction timed-out', 'TIMEOUT'],
  ['Payment timed out. Please try again.', 'TIMEOUT'],

  // DECLINED
  ['Your card was declined', 'DECLINED'],
  ['Payment failed', 'DECLINED'],
  ['Transaction failed', 'DECLINED'],
  ['Payment unsuccessful', 'DECLINED'],
  ['Request rejected', 'DECLINED'],
  ['Access denied', 'DECLINED'],
  ['Payment error', 'DECLINED'],
  ['Order cancelled', 'DECLINED'],
  ['Payment could not be completed. Please try again.', 'DECLINED'],
  ['Payment method not supported', 'DECLINED'],

  // OTHER
  ['Welcome to our store', 'OTHER'],
  ['Please select a payment method', 'OTHER'],
  ['Loading...', 'OTHER'],
  ['Please wait...', 'OTHER'],
  ['Payment status currently unavailable. Please try again later.', 'OTHER'],
  ['Card has not expired', 'OTHER'],
];

test('Bucket B sub-labels are classified per the documented mapping', () => {
  for (const [text, expected] of BUCKET_B_CASES) {
    const result = classifyResponse(text);
    assert.equal(result.bucket, 'B', `"${text}" should be Bucket B`);
    assert.equal(result.subLabel, expected, `sub-label for "${text}"`);
    assert.equal(result.rawResponse, text);
    assert.equal(result.normalized, text.replace(/\s+/g, ' ').trim().toLowerCase());
    assert.deepEqual(result.matchedBucketAPatterns, []);
    if (expected === 'OTHER') {
      assert.deepEqual(result.matchedSubLabelPatterns, [], 'OTHER has no matching patterns');
    } else {
      assert.ok(result.matchedSubLabelPatterns.length > 0, `"${text}" must record matched patterns`);
      for (const match of result.matchedSubLabelPatterns) {
        assert.equal(match.subLabel, expected, 'every reported match must explain the winning sub-label');
        assert.equal(typeof match.match, 'string');
        assert.ok(match.match.length > 0);
        assert.ok(result.normalized.includes(match.match), `match "${match.match}" must be in normalised text`);
      }
    }
  }
});

test('Bucket B precedence resolves overlapping signals specific-first', () => {
  const precedence = [
    // SUCCESS loses to an explicit failure signal in the same text.
    ['Thank you for your order. Payment failed.', 'DECLINED'],
    ['Payment successful. Your card was declined.', 'DECLINED'],
    // INSUFFICIENT_FUNDS beats INVALID, BANK and DECLINED.
    ['Insufficient funds. Invalid CVV.', 'INSUFFICIENT_FUNDS'],
    ['Insufficient funds. Bank declined.', 'INSUFFICIENT_FUNDS'],
    ['Payment failed. Insufficient funds', 'INSUFFICIENT_FUNDS'],
    // 3DS beats INVALID, BANK and DECLINED.
    ['Invalid OTP', '3DS_REQUIRED'],
    ['OTP required. Bank declined.', '3DS_REQUIRED'],
    ['Payment failed. 3DS authentication failed.', '3DS_REQUIRED'],
    ['Your card was declined. OTP required', '3DS_REQUIRED'],
    // INVALID_CARD beats BANK and DECLINED.
    ['Invalid card number. Bank declined.', 'INVALID_CARD'],
    ['Invalid card details. Payment failed.', 'INVALID_CARD'],
    // BANK_DECLINED beats generic DECLINED and PROCESSING_ERROR.
    ['Payment failed. Bank declined.', 'BANK_DECLINED'],
    ['Bank declined. Payment failed.', 'BANK_DECLINED'],
    ['Processing error. Bank declined.', 'BANK_DECLINED'],
    // PROCESSING_ERROR beats TIMEOUT and DECLINED.
    ['Processing error: request timed out', 'PROCESSING_ERROR'],
    ['Processing error. Your card was declined.', 'PROCESSING_ERROR'],
    // TIMEOUT beats generic DECLINED.
    ['Payment failed. Request timed out.', 'TIMEOUT'],
    ['Your card was declined. The request timed out.', 'TIMEOUT'],
    // Generic DECLINED beats OTHER.
    ['Payment failed. Please try again.', 'DECLINED'],
  ];
  for (const [text, expected] of precedence) {
    const result = classifyResponse(text);
    assert.equal(result.bucket, 'B', `"${text}"`);
    assert.equal(result.subLabel, expected, `precedence for "${text}"`);
  }
});

/* -------------------------------------------------------------------------- */
/* classifyResponse shape / input handling                                    */
/* -------------------------------------------------------------------------- */

test('classifyResponse normalises text while preserving rawResponse', () => {
  const raw = '  Payment   SUCCESSFUL  ';
  const result = classifyResponse(raw);
  assert.equal(result.rawResponse, raw);
  assert.equal(result.normalized, 'payment successful');
  assert.equal(result.subLabel, 'SUCCESS');
  assert.ok(result.matchedSubLabelPatterns.some((m) => m.match === 'payment successful'));

  const declined = classifyResponse('Your card was declined due to insufficient funds');
  assert.equal(declined.subLabel, 'INSUFFICIENT_FUNDS');
  assert.ok(declined.matchedSubLabelPatterns.some((m) => m.match === 'insufficient funds'));
  assert.ok(declined.matchedSubLabelPatterns.every((m) => m.subLabel === 'INSUFFICIENT_FUNDS'));

  const generic = classifyResponse('Payment failed');
  assert.equal(generic.subLabel, 'DECLINED');
  assert.ok(generic.matchedSubLabelPatterns.some((m) => m.match === 'payment failed'));
  assert.ok(generic.matchedSubLabelPatterns.some((m) => m.match === 'failed'));
});

test('classifyResponse handles empty and non-string input without throwing', () => {
  for (const [input, expectedRaw] of [
    [null, ''],
    [undefined, ''],
    ['', ''],
    [0, '0'],
    [12345, '12345'],
  ]) {
    const result = classifyResponse(input);
    assert.equal(result.rawResponse, expectedRaw);
    assert.equal(result.bucket, 'B');
    assert.equal(result.subLabel, 'OTHER');
    assert.deepEqual(result.matchedBucketAPatterns, []);
    assert.deepEqual(result.matchedSubLabelPatterns, []);
  }
  // rawResponse is the verbatim string; only `normalized` is whitespace-collapsed.
  const whitespace = classifyResponse('   \n\t  ');
  assert.equal(whitespace.rawResponse, '   \n\t  ');
  assert.equal(whitespace.normalized, '');
  assert.equal(whitespace.bucket, 'B');
  assert.equal(whitespace.subLabel, 'OTHER');
  assert.equal(classifyResponse('  Mixed   CASE ').normalized, 'mixed case');
});

/* -------------------------------------------------------------------------- */
/* looksLikeGatewayResponse                                                   */
/* -------------------------------------------------------------------------- */

test('looksLikeGatewayResponse recognises Bucket A and strong final-outcome signals', () => {
  const shouldMatch = [
    ...BUCKET_A_PHRASES,
    'Your card was declined',
    'Payment failed',
    'Your order failed',
    'Something went wrong',
    'Payment successful',
    'Order confirmed',
    'Order placed',
    'Thank you for your payment',
    'Insufficient funds',
    'Invalid card number',
    '3D Secure authentication required',
    'Enter OTP',
    'Verification failed',
    'Bank declined',
    'Payment not allowed',
    'Card not supported',
    'Cross-border payment',
    'Foreign card',
    'Payment timed out',
    'Request timeout',
    'Payment processing error',
    'Payment received',
    'Request rejected',
    'Order cancelled',
    'Unable to process your payment',
    'We could not complete your order',
    'payment/success',
    'order-failed',
    'thank-you',
  ];
  for (const text of shouldMatch) {
    assert.equal(looksLikeGatewayResponse(text), true, `"${text}" should look like a gateway response`);
  }
});

test('looksLikeGatewayResponse rejects neutral page copy and in-progress placeholders', () => {
  const shouldNotMatch = [
    '',
    '   ',
    null,
    undefined,
    'Welcome to our store',
    'Loading...',
    'Please wait...',
    'Processing...',
    'Add to Cart',
    'Buy Now',
    'Order Summary',
    'Secure checkout',
    'Card Number',
    'Save card as per RBI guidelines',
    'Free delivery on all orders',
    'Your cart is empty',
  ];
  for (const text of shouldNotMatch) {
    assert.equal(looksLikeGatewayResponse(text), false, `"${text}" should not look like a gateway response`);
  }
});

/* -------------------------------------------------------------------------- */
/* isTerminalResponse                                                         */
/* -------------------------------------------------------------------------- */

test('isTerminalResponse is true for Bucket A and final Bucket B outcomes', () => {
  const terminal = [
    ...BUCKET_A_PHRASES,
    'Payment successful. Thank you for your payment.',
    'Your card was declined due to insufficient funds',
    'Invalid card number',
    'Your card was declined by the issuing bank',
    'Your payment has timed out',
    'Your card was declined',
    'Payment failed',
    'Payment processing error',
    'Error while processing your payment',
    'Something went wrong',
    'Payment processing failed',
    'Unable to process your payment',
    'We could not process your payment',
    'Order could not be placed',
  ];
  for (const text of terminal) {
    assert.equal(isTerminalResponse(text), true, `"${text}" should be terminal`);
  }
});

test('isTerminalResponse is false for OTP/3DS, in-progress placeholders and OTHER', () => {
  const nonTerminal = [
    '',
    '   ',
    null,
    undefined,
    'Enter OTP sent to your mobile number',
    '3D Secure authentication required',
    'Invalid OTP',
    'OTP failed',
    'Verification failed',
    'Please verify your card',
    'Authentication required',
    'Processing...',
    'Please wait...',
    'Your payment is processing',
    'Payment is being processed',
    'Welcome to our store',
    'Please select a payment method',
    'Loading...',
    'Card has not expired',
    'Payment status currently unavailable. Please try again later.',
  ];
  for (const text of nonTerminal) {
    assert.equal(isTerminalResponse(text), false, `"${text}" should not be terminal`);
  }
});

test('"Processing..." classifies as PROCESSING_ERROR but is not terminal', () => {
  // This distinction is what lets the capture loop keep waiting for a real outcome and report
  // ERROR/TIMEOUT instead of Bucket B when a gateway only ever shows in-progress text.
  const result = classifyResponse('Processing...');
  assert.equal(result.subLabel, 'PROCESSING_ERROR');
  assert.equal(isTerminalResponse('Processing...'), false);
  assert.equal(looksLikeGatewayResponse('Processing...'), false);
  // Explicit processing-error wording is terminal.
  assert.equal(isTerminalResponse('Payment processing error'), true);
  assert.equal(isTerminalResponse('Something went wrong'), true);
});

/* -------------------------------------------------------------------------- */
/* URL/path-derived candidate forms                                           */
/* -------------------------------------------------------------------------- */

test('URL/path-derived outcome candidates are classified like visible gateway text', () => {
  // The capture loop can derive a response candidate from an outcome URL (for example when a
  // gateway redirects to /checkout/success or ?status=failed without visible result copy), so
  // classifyResponse also understands slash/hyphen/underscore and query-flag forms.
  const urlSuccess = [
    'checkout/success',
    'payment/success',
    'transaction/success',
    'checkout/complete',
    'checkout/confirmed',
    'order-confirmed',
    'order/placed',
    'payment/received',
    'payment-success',
    'payment_success',
    'thank-you',
    'thankyou',
    '?status=success',
    '?result=success',
    '?payment_status=success',
    '/payment/success',
  ];
  for (const form of urlSuccess) {
    const result = classifyResponse(form);
    assert.equal(result.bucket, 'B', `URL form ${JSON.stringify(form)}`);
    assert.equal(result.subLabel, 'SUCCESS', `URL form ${JSON.stringify(form)} should classify as SUCCESS`);
    assert.equal(isTerminalResponse(form), true, `URL form ${JSON.stringify(form)} should be terminal`);
    assert.equal(looksLikeGatewayResponse(form), true, `URL form ${JSON.stringify(form)} should score as a gateway response`);
  }

  const urlDeclined = [
    'payment/failed',
    'order/failed',
    'checkout/failed',
    'checkout/failure',
    'payment/declined',
    'payment-error',
    'payment/error',
    'transaction-failed',
    'transaction-declined',
    'order-cancelled',
    '?status=failed',
    '?status=declined',
    '?status=error',
    '?status=cancelled',
  ];
  for (const form of urlDeclined) {
    const result = classifyResponse(form);
    assert.equal(result.bucket, 'B', `URL form ${JSON.stringify(form)}`);
    assert.equal(result.subLabel, 'DECLINED', `URL form ${JSON.stringify(form)} should classify as DECLINED`);
    assert.equal(isTerminalResponse(form), true, `URL form ${JSON.stringify(form)} should be terminal`);
    assert.equal(looksLikeGatewayResponse(form), true, `URL form ${JSON.stringify(form)} should score as a gateway response`);
  }

  // Neutral path tokens stay non-terminal so they cannot end capture on their own.
  assert.equal(isTerminalResponse('checkout/status'), false);
  assert.equal(classifyResponse('checkout/status').subLabel, 'OTHER');
  assert.equal(isTerminalResponse('payment/cancel'), false);
});
