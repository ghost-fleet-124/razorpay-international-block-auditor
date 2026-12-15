'use strict';

/**
 * Self-check for test/fixtures/mock-merchant.js.
 *
 * This does not touch the application at all: it proves that the mock merchant behaves the way
 * the E2E suite assumes (Card tab inactive, save-card checked by default, masks, expected-card
 * verification, outcomes, OTP screen, no-response pending state, login wall, no-Razorpay page and
 * the entry flows). Keeping the fixture honest is what makes backend failures meaningful.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

const fixture = require(path.join(__dirname, 'fixtures', 'mock-merchant.js'));

const EXPIRY_YEAR = String((new Date().getFullYear() + 3) % 100).padStart(2, '0');
const EXPIRY_DISPLAY = '12/' + EXPIRY_YEAR;
const EXPECTED_CARD = {
  number: '4111 1111 1111 1111',
  expiry: EXPIRY_DISPLAY,
  cvv: '123',
  name: 'Ops Test Card',
};
// Typed without spaces/slash on purpose to exercise the fixture's live masks.
const TYPED_CARD = {
  number: '4111111111111111',
  expiry: '12' + EXPIRY_YEAR,
  cvv: '123',
  name: 'Ops Test Card',
};

let browser;
let merchant;

async function openPay(page, scenario, query) {
  await page.goto(merchant.baseUrl + '/pay?scenario=' + encodeURIComponent(scenario) + (query || ''), {
    waitUntil: 'load',
  });
  await page.locator('#pay-now').click();
  const frame = page.frameLocator('#razorpay-checkout-frame');
  // `contact=required` keeps the tabs hidden until contact details are accepted, so wait for the
  // always-present contact step instead of the Card tab.
  await frame.locator('#contact-step').waitFor({ state: 'visible', timeout: 5000 });
  return frame;
}

async function typeCard(frame, card, options) {
  const opts = options || {};
  await frame.locator('#tab-card').click();
  const number = frame.locator('input[name="card.number"]');
  const expiry = frame.locator('input[name="card.expiry"]');
  const cvv = frame.locator('input[name="card.cvv"]');
  const name = frame.locator('input[name="card.name"]');

  await number.click();
  await number.pressSequentially(card.number, { delay: 8 });
  await expiry.click();
  await expiry.pressSequentially(card.expiry, { delay: 8 });
  await cvv.click();
  await cvv.pressSequentially(card.cvv, { delay: 8 });
  await name.click();
  await name.pressSequentially(card.name, { delay: 8 });
  if (opts.uncheck !== false) {
    await frame.locator('#save-card').uncheck();
  }
}

async function waitForOutcome(frame) {
  const message = frame.locator('#result-message');
  await message.waitFor({ state: 'visible', timeout: 5000 });
  return (await message.textContent()).trim();
}

test.before(async () => {
  browser = await chromium.launch({ headless: true });
  merchant = await fixture.createMockMerchant({ expectedCard: EXPECTED_CARD, delayMs: 180 });
});

test.after(async () => {
  if (browser) await browser.close();
  if (merchant) await merchant.close();
});

test('scenario catalog exposes the required outcomes and fixture URLs', () => {
  assert.ok(fixture.SCENARIO_IDS.includes('blocked'));
  assert.ok(fixture.SCENARIO_IDS.includes('success'));
  assert.ok(fixture.SCENARIO_IDS.includes('insufficient'));
  assert.ok(fixture.SCENARIO_IDS.includes('otp'));
  assert.ok(fixture.SCENARIO_IDS.includes('noresponse'));
  assert.ok(fixture.SCENARIO_IDS.includes('login'));
  assert.ok(fixture.SCENARIO_IDS.includes('no-razorpay'));
  for (const id of fixture.REQUIRED_E2E_SCENARIO_IDS) {
    assert.ok(fixture.SCENARIOS[id], 'missing scenario ' + id);
  }
  assert.equal(fixture.SCENARIOS.blocked.expected.bucket, 'A');
  assert.equal(fixture.SCENARIOS.blocked.expected.subLabel, 'INTERNATIONAL_BLOCKED');
  assert.equal(fixture.SCENARIOS.success.expected.subLabel, 'SUCCESS');
  assert.equal(fixture.SCENARIOS.insufficient.expected.subLabel, 'INSUFFICIENT_FUNDS');
  assert.equal(fixture.SCENARIOS.otp.expected.subLabel, 'OTP_REQUIRED');
  assert.equal(fixture.SCENARIOS.noresponse.expected.subLabel, 'TIMEOUT');
  assert.equal(fixture.SCENARIOS.login.expected.subLabel, 'LOGIN_REQUIRED');
  assert.equal(fixture.SCENARIOS['no-razorpay'].expected.subLabel, 'RAZORPAY_NOT_FOUND');
  assert.equal(merchant.scenarioUrl('blocked'), merchant.baseUrl + '/pay?scenario=blocked');
  assert.equal(merchant.scenarioUrl('login'), merchant.baseUrl + '/login');
  assert.equal(merchant.scenarioUrl('no-razorpay'), merchant.baseUrl + '/no-razorpay');
});

test('login and no-razorpay pages are isolated from checkout markup', async () => {
  const login = await (await fetch(merchant.baseUrl + '/login')).text();
  const noRazorpay = await (await fetch(merchant.baseUrl + '/no-razorpay')).text();
  assert.equal(/razorpay/i.test(login), false, 'login page must not mention razorpay');
  assert.equal(/razorpay/i.test(noRazorpay), false, 'no-razorpay page must not mention razorpay');
  assert.equal(/<iframe/i.test(noRazorpay), false, 'no-razorpay page must not contain an iframe');
  assert.equal(/login|sign in/i.test(noRazorpay), false, 'no-razorpay page must not look like a login wall');
  assert.match(login, /type="password"/);
  assert.match(login, /Login required/i);
  // Product / pay pages do carry checkout markup (so scenario detection is meaningful).
  const pay = await (await fetch(merchant.baseUrl + '/pay?scenario=blocked')).text();
  assert.match(pay, /id="pay-now"/);
  assert.equal(/id="razorpay-checkout-modal"/.test(pay), false, 'modal must be injected on click, not at load');
});

test('checkout starts with Card tab inactive, save-card checked and Pay disabled', async () => {
  const page = await browser.newPage();
  try {
    const frame = await openPay(page, 'success');
    assert.equal(await frame.locator('#panel-card').isHidden(), true, 'card panel must be hidden initially');
    assert.equal(await frame.locator('#tab-card').getAttribute('aria-selected'), 'false');
    assert.equal(await frame.locator('#tab-upi').getAttribute('aria-selected'), 'true');
    assert.equal(await frame.locator('#save-card').isChecked(), true, 'save-card must start CHECKED');
    assert.equal(await frame.locator('#pay-button').isDisabled(), true, 'Pay must start disabled');
    // The save-card checkbox must gate payment: fill everything, leave it checked.
    await typeCard(frame, TYPED_CARD, { uncheck: false });
    assert.equal(await frame.locator('input[name="card.number"]').inputValue(), '4111 1111 1111 1111');
    assert.equal(await frame.locator('input[name="card.expiry"]').inputValue(), EXPIRY_DISPLAY);
    assert.equal(await frame.locator('input[name="card.cvv"]').inputValue(), '123');
    assert.equal(await frame.locator('input[name="card.name"]').inputValue(), 'Ops Test Card');
    assert.equal(await frame.locator('#pay-button').isDisabled(), false, 'Pay must enable once fields have content');
    await frame.locator('#pay-button').click();
    const error = frame.locator('#form-error');
    await error.waitFor({ state: 'visible', timeout: 3000 });
    assert.equal((await error.textContent()).trim(), 'Payment failed: save card remained checked');
    assert.equal(await frame.locator('#result-view').isHidden(), true, 'no outcome may be shown for a rejected form');
    // Unchecking and retrying must now succeed.
    await frame.locator('#save-card').uncheck();
    await frame.locator('#pay-button').click();
    assert.equal(await waitForOutcome(frame), fixture.SCENARIOS.success.message);
  } finally {
    await page.close();
  }
});

test('wrong card values fail loudly instead of hanging', async () => {
  const page = await browser.newPage();
  try {
    const frame = await openPay(page, 'success');
    // Malformed number (too short) -> format error.
    await typeCard(frame, { number: '4111', expiry: TYPED_CARD.expiry, cvv: '123', name: 'Ops Test Card' });
    await frame.locator('#pay-button').click();
    const error = frame.locator('#form-error');
    await error.waitFor({ state: 'visible', timeout: 3000 });
    assert.match((await error.textContent()).trim(), /^Payment failed: card fields were not filled correctly/);
    assert.equal(await frame.locator('#number-error, #form-error').count() > 0, true);
    // Valid format but not the expected test card -> still an explicit failure.
    await frame.locator('input[name="card.number"]').fill('5555 5555 5555 4444');
    await frame.locator('#pay-button').click();
    await error.waitFor({ state: 'visible', timeout: 3000 });
    const text = (await frame.locator('#form-error').textContent()).trim();
    assert.match(text, /^Payment failed: card fields were not filled correctly/);
    assert.equal(await frame.locator('#result-view').isHidden(), true);
    const obs = merchant.getObservations().filter((o) => o.scenario === 'success');
    assert.ok(obs.some((o) => o.ok === false && o.expectedConfigured === true && o.expectedOk === false), 'mismatch must be observed');
  } finally {
    await page.close();
  }
});

test('mask accepts spaced/dashed input as well as digit-only typing', async () => {
  const page = await browser.newPage();
  try {
    const frame = await openPay(page, 'success');
    await frame.locator('#tab-card').click();
    await frame.locator('input[name="card.number"]').fill('4111-1111-1111-1111');
    assert.equal(await frame.locator('input[name="card.number"]').inputValue(), '4111 1111 1111 1111');
    await frame.locator('input[name="card.expiry"]').fill('12-20' + EXPIRY_YEAR);
    assert.equal(await frame.locator('input[name="card.expiry"]').inputValue(), '12/20' + EXPIRY_YEAR);
    await frame.locator('input[name="card.expiry"]').fill('12/' + EXPIRY_YEAR);
    assert.equal(await frame.locator('input[name="card.expiry"]').inputValue(), EXPIRY_DISPLAY);
    await frame.locator('input[name="card.cvv"]').fill('12a3');
    assert.equal(await frame.locator('input[name="card.cvv"]').inputValue(), '123');
    await frame.locator('input[name="card.name"]').fill('Ops Test Card');
    await frame.locator('#save-card').uncheck();
    await frame.locator('#pay-button').click();
    assert.equal(await waitForOutcome(frame), fixture.SCENARIOS.success.message);
  } finally {
    await page.close();
  }
});

test('every gateway scenario renders its expected outcome after a valid payment', async () => {
  const ids = fixture.GATEWAY_SCENARIO_IDS.filter((id) => !['otp', 'noresponse'].includes(id));
  for (const id of ids) {
    const page = await browser.newPage();
    try {
      const frame = await openPay(page, id);
      await typeCard(frame, TYPED_CARD);
      await frame.locator('#pay-button').click();
      const text = await waitForOutcome(frame);
      assert.equal(text, fixture.SCENARIOS[id].message, 'scenario ' + id + ' rendered wrong message');
      const obs = merchant.getObservations().filter((o) => o.scenario === id);
      assert.ok(obs.length >= 1, 'no authorize observation for ' + id);
      const last = obs[obs.length - 1];
      assert.equal(last.ok, true, 'expected card was not accepted for ' + id + ': ' + JSON.stringify(last));
      assert.equal(last.saveCardChecked, false);
      assert.equal(last.expectedOk, true);
      assert.equal(last.numberDigits, 16);
      assert.equal(last.contactEmail, 'test@example.com');
    } finally {
      await page.close();
    }
  }
});

test('OTP scenario shows an OTP input and never auto-completes', async () => {
  const page = await browser.newPage();
  try {
    const frame = await openPay(page, 'otp');
    await typeCard(frame, TYPED_CARD);
    await frame.locator('#pay-button').click();
    await frame.locator('#otp-input').waitFor({ state: 'visible', timeout: 5000 });
    const message = (await frame.locator('#otp-message').textContent()).trim();
    assert.equal(message, 'Enter OTP sent to your mobile number');
    assert.equal(await frame.locator('#verify-button').isDisabled(), true, 'Verify must be disabled until 6 digits');
    assert.equal(await frame.locator('#result-view').isHidden(), true);
    // 500ms later the screen must still be the OTP step (no auto success).
    await page.waitForTimeout(500);
    assert.equal(await frame.locator('#otp-input').isVisible(), true);
    assert.equal(await frame.locator('#result-view').isHidden(), true);
    // Entering an OTP and pressing Verify must not turn into a success outcome.
    await frame.locator('#otp-input').pressSequentially('123456');
    assert.equal(await frame.locator('#verify-button').isDisabled(), false);
    await frame.locator('#verify-button').click();
    await frame.locator('#otp-help').waitFor({ state: 'visible' });
    assert.match((await frame.locator('#otp-help').textContent()).trim(), /incorrect/i);
    await page.waitForTimeout(250);
    assert.equal(await frame.locator('#result-view').isHidden(), true, 'OTP verify must not produce a success screen');
    const events = merchant.getEvents();
    assert.ok(events.some((e) => e.type === 'otp-screen-shown' && e.scenario === 'otp'));
  } finally {
    await page.close();
  }
});

test('no-response scenario shows "Processing..." and never finishes', async () => {
  const page = await browser.newPage();
  try {
    const frame = await openPay(page, 'noresponse');
    await typeCard(frame, TYPED_CARD);
    await frame.locator('#pay-button').click();
    await frame.locator('#pending-view').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal((await frame.locator('#pending-text').textContent()).trim(), 'Processing...');
    await page.waitForTimeout(900);
    assert.equal((await frame.locator('#pending-text').textContent()).trim(), 'Processing...');
    assert.equal(await frame.locator('#result-view').isHidden(), true, 'no-response must never show a result');
  } finally {
    await page.close();
  }
});

test('contact=required: empty contact blocks the card form until Continue succeeds', async () => {
  const page = await browser.newPage();
  try {
    const frame = await openPay(page, 'success', '&contact=required');
    assert.equal(await frame.locator('#payment-view').isHidden(), true, 'payment tabs must stay hidden before contact');
    assert.equal(await frame.locator('#contact-email').inputValue(), '');
    assert.equal(await frame.locator('#contact-phone').inputValue(), '');
    await frame.locator('#contact-continue').click();
    const contactError = frame.locator('#contact-error');
    await contactError.waitFor({ state: 'visible', timeout: 3000 });
    assert.match((await contactError.textContent()).trim(), /Enter your email address and mobile number/);
    assert.equal(await frame.locator('#payment-view').isHidden(), true);
    await frame.locator('#contact-email').fill('test@example.com');
    await frame.locator('#contact-phone').fill('9999999999');
    await frame.locator('#contact-continue').click();
    await frame.locator('#tab-card').waitFor({ state: 'visible', timeout: 3000 });
    assert.equal(await frame.locator('#payment-view').isVisible(), true);
    await typeCard(frame, TYPED_CARD);
    await frame.locator('#pay-button').click();
    assert.equal(await waitForOutcome(frame), fixture.SCENARIOS.success.message);
    const obs = merchant.getObservations().filter((o) => o.scenario === 'success' && o.ok === true);
    assert.ok(obs.length >= 1);
    assert.equal(obs[obs.length - 1].contactEmail, 'test@example.com');
    assert.equal(obs[obs.length - 1].contactPhoneDigits, 10);
  } finally {
    await page.close();
  }
});

test('product -> pay flow, cart-entry -> cart -> pay flow, and instant variants', async () => {
  // 1) product Buy Now -> /pay -> Pay Now -> checkout
  {
    const page = await browser.newPage();
    try {
      await page.goto(merchant.baseUrl + '/product?scenario=blocked', { waitUntil: 'load' });
      await page.locator('#buy-now').click();
      await page.waitForURL(/\/pay\?scenario=blocked/);
      await page.locator('#pay-now').click();
      const frame = page.frameLocator('#razorpay-checkout-frame');
      await frame.locator('#tab-card').waitFor({ state: 'visible', timeout: 5000 });
      await typeCard(frame, TYPED_CARD);
      await frame.locator('#pay-button').click();
      assert.equal(await waitForOutcome(frame), fixture.SCENARIOS.blocked.message);
    } finally {
      await page.close();
    }
  }
  // 2) cart-entry Add to Cart -> /cart -> Proceed to Checkout -> /pay -> Pay Now
  {
    const page = await browser.newPage();
    try {
      await page.goto(merchant.baseUrl + '/cart-entry?scenario=success', { waitUntil: 'load' });
      assert.equal(await page.locator('#buy-now').count(), 0, 'cart-entry page must only offer Add to Cart');
      await page.locator('#add-to-cart').click();
      await page.waitForURL(/\/cart\?scenario=success/);
      await page.locator('#proceed-to-checkout').click();
      await page.waitForURL(/\/pay\?scenario=success/);
      await page.locator('#pay-now').click();
      const frame = page.frameLocator('#razorpay-checkout-frame');
      await frame.locator('#tab-card').waitFor({ state: 'visible', timeout: 5000 });
      await typeCard(frame, TYPED_CARD);
      await frame.locator('#pay-button').click();
      assert.equal(await waitForOutcome(frame), fixture.SCENARIOS.success.message);
    } finally {
      await page.close();
    }
  }
  // 3) product?instant=1: Buy Now opens the Razorpay modal directly (no /pay navigation)
  {
    const page = await browser.newPage();
    try {
      await page.goto(merchant.baseUrl + '/product?scenario=success&instant=1', { waitUntil: 'load' });
      await page.locator('#buy-now').click();
      await page.locator('#razorpay-checkout-modal').waitFor({ state: 'visible', timeout: 3000 });
      assert.match(page.url(), /\/product\?scenario=success&instant=1/);
      const frame = page.frameLocator('#razorpay-checkout-frame');
      await frame.locator('#tab-card').waitFor({ state: 'visible', timeout: 5000 });
      await typeCard(frame, TYPED_CARD);
      await frame.locator('#pay-button').click();
      assert.equal(await waitForOutcome(frame), fixture.SCENARIOS.success.message);
    } finally {
      await page.close();
    }
  }
  // 4) cart-entry?instant=1: Add to Cart -> cart?instant=1 -> Proceed to Checkout opens the modal
  {
    const page = await browser.newPage();
    try {
      await page.goto(merchant.baseUrl + '/cart-entry?scenario=success&instant=1', { waitUntil: 'load' });
      await page.locator('#add-to-cart').click();
      await page.waitForURL(/\/cart\?scenario=success&instant=1/);
      await page.locator('#proceed-to-checkout').click();
      await page.locator('#razorpay-checkout-modal').waitFor({ state: 'visible', timeout: 3000 });
      const frame = page.frameLocator('#razorpay-checkout-frame');
      await frame.locator('#tab-card').waitFor({ state: 'visible', timeout: 5000 });
      await typeCard(frame, TYPED_CARD);
      await frame.locator('#pay-button').click();
      assert.equal(await waitForOutcome(frame), fixture.SCENARIOS.success.message);
    } finally {
      await page.close();
    }
  }
});

test('cookie banner and product listing entry work', async () => {
  const page = await browser.newPage();
  try {
    await page.goto(merchant.baseUrl + '/pay?scenario=success&banner=1', { waitUntil: 'load' });
    await page.locator('#cookie-banner').waitFor({ state: 'visible', timeout: 3000 });
    await page.locator('[data-cookie-action="accept"]').click();
    assert.equal(await page.locator('#cookie-banner').count(), 0, 'Accept all must dismiss the banner');
    await page.locator('#pay-now').click();
    const frame = page.frameLocator('#razorpay-checkout-frame');
    await frame.locator('#tab-card').waitFor({ state: 'visible', timeout: 5000 });
    await typeCard(frame, TYPED_CARD);
    await frame.locator('#pay-button').click();
    assert.equal(await waitForOutcome(frame), fixture.SCENARIOS.success.message);
  } finally {
    await page.close();
  }
  const page2 = await browser.newPage();
  try {
    await page2.goto(merchant.baseUrl + '/listing?scenario=blocked', { waitUntil: 'load' });
    const cards = page2.locator('[data-testid="product-card"]');
    assert.equal(await cards.count(), 3);
    await cards.first().click();
    await page2.waitForURL(/\/product\?scenario=blocked/);
  } finally {
    await page2.close();
  }
});

test('login wall: password input, sign-in prompt and no checkout; no-razorpay: CTA reports unavailable', async () => {
  const page = await browser.newPage();
  try {
    await page.goto(merchant.baseUrl + '/login', { waitUntil: 'load' });
    assert.equal(await page.locator('input[type="password"]').isVisible(), true);
    assert.equal(await page.locator('iframe').count(), 0, 'login page must not contain a checkout frame');
    assert.match(await page.locator('body').innerText(), /Login required/i);
    assert.match(await page.locator('body').innerText(), /Sign in/i);
    // HTML5 required inputs block an empty submit; a filled submit reaches the demo handler.
    await page.locator('#login-email').fill('ops@example.com');
    await page.locator('#login-password').fill('demo-password');
    await page.locator('#sign-in').click();
    await page.locator('#login-error').waitFor({ state: 'visible', timeout: 3000 });
  } finally {
    await page.close();
  }
  const page2 = await browser.newPage();
  try {
    await page2.goto(merchant.baseUrl + '/no-razorpay', { waitUntil: 'load' });
    assert.equal(await page2.locator('iframe').count(), 0);
    assert.equal(await page2.locator('[class*="razorpay" i], [id*="razorpay" i]').count(), 0);
    await page2.locator('#buy-now').click();
    await page2.locator('#unavailable-message').waitFor({ state: 'visible', timeout: 3000 });
    assert.match((await page2.locator('#unavailable-message').textContent()).trim(), /currently unavailable/i);
    await page2.waitForTimeout(400);
    assert.equal(await page2.locator('iframe').count(), 0, 'no-razorpay must never open a checkout frame');
    assert.match(page2.url(), /\/no-razorpay$/);
  } finally {
    await page2.close();
  }
});

test('fixture never records raw card values in events or observations', () => {
  const eventsText = JSON.stringify(merchant.getEvents());
  const obsText = JSON.stringify(merchant.getObservations());
  assert.equal(eventsText.includes('4111111111111111'), false);
  assert.equal(eventsText.includes('4111 1111 1111 1111'), false);
  assert.equal(obsText.includes('4111111111111111'), false);
  assert.equal(obsText.includes('4111 1111 1111 1111'), false);
  assert.equal(/"cvv"\s*:\s*"123"/.test(obsText), false);
  for (const obs of merchant.getObservations()) {
    assert.equal(Object.prototype.hasOwnProperty.call(obs, 'card'), false);
  }
  for (const evt of merchant.getEvents()) {
    assert.equal(Object.prototype.hasOwnProperty.call(evt, 'card'), false);
  }
});
