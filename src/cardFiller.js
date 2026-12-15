'use strict';

/**
 * Razorpay checkout card filler.
 *
 * State 4 (fill) and State 5 (submit) live here. The filler:
 *  - locates card inputs across every Razorpay frame (and falls back to any
 *    non-main frame / inline checkout) using the ordered selector lists in
 *    selectors.js,
 *  - clicks the Card tab when the card form is not already visible,
 *  - fills contact / billing fields when the checkout asks for them,
 *  - types card values slowly so masked inputs keep their formatting,
 *  - verifies the resulting masked values (without logging any card value),
 *  - leaves every "save card" checkbox/switch unchecked,
 *  - submits with Pay / Continue / Proceed inside the checkout.
 *
 * Card values exist only in this process memory and are never written to the
 * session log, SQLite, or artifacts.
 */

const { sleep, normalizeText, clickAcrossRoots } = require('./dom');
const {
  CARD_FIELD_SELECTORS,
  CONTACT_FIELD_SELECTORS,
  PAYMENT_PAGE_FIELD_SELECTORS,
  CARD_TAB_PATTERNS,
  CARD_TAB_EXCLUDE_RE,
  CONTINUE_PATTERNS,
  SUBMIT_PATTERNS,
  SUBMIT_EXCLUDE_RE,
  isRazorpayFrameUrl,
} = require('./selectors');

const FIELD_LABELS = {
  number: 'card number',
  expiry: 'card expiry',
  cvv: 'CVV',
  name: 'cardholder name',
};

function digitsOnly(value) {
  return String(value == null ? '' : value).replace(/\D/g, '');
}

function normalizedName(value) {
  return String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function formatCardNumber(number) {
  const digits = digitsOnly(number);
  if (/^3[47]/.test(digits)) {
    return [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 15)].filter(Boolean).join(' ');
  }
  if (/^3(?:0[0-5]|[68])/.test(digits)) {
    return [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 14)].filter(Boolean).join(' ');
  }
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

/**
 * Rank frames so Razorpay checkout frames are inspected first, then other
 * iframes, then the top-level merchant page.
 */
function rankFrames(pages) {
  const result = [];
  for (const page of pages || []) {
    if (!page || page.isClosed()) continue;
    let frames = [];
    try {
      frames = page.frames();
    } catch {
      continue;
    }
    for (const frame of frames) {
      let url = '';
      try {
        url = frame.url();
      } catch {
        url = '';
      }
      let isMain = false;
      try {
        isMain = frame === page.mainFrame();
      } catch {
        isMain = false;
      }
      const razorpay = isRazorpayFrameUrl(url);
      let score = 4;
      if (razorpay) {
        // The Payment Page document itself is Razorpay-hosted but is not the
        // checkout surface; rank the actual checkout iframe ahead of it.
        let host = '';
        try {
          host = new URL(url).hostname;
        } catch {
          host = '';
        }
        const isPaymentPageMain = isMain && /(^|\.)pages\.razorpay\.com$/i.test(host);
        score = isPaymentPageMain ? 1 : /checkout|payment|mock-razorpay/i.test(url) ? 0 : 1;
      }
      else if (!isMain) score = 2;
      else score = 3;
      result.push({ frame, page, url, isMain, razorpay, score });
    }
  }
  return result.sort((a, b) => a.score - b.score);
}

async function frameUrlOf(frame) {
  try {
    return frame.url();
  } catch {
    return '';
  }
}

async function clearCardFieldMarkers(getPages) {
  for (const info of rankFrames(getPages())) {
    try {
      await info.frame.evaluate(() => {
        for (const el of document.querySelectorAll('[data-rzp-audit-field]')) {
          el.removeAttribute('data-rzp-audit-field');
        }
      });
    } catch {
      /* frame may be navigating */
    }
  }
}

/**
 * Find a visible, enabled card input for a field. Does not mark the input; the
 * caller marks it immediately before typing so later fields cannot reuse it.
 */
async function findCardInput(frames, field) {
  const selectors = CARD_FIELD_SELECTORS[field] || [];
  for (const selector of selectors) {
    for (const info of frames) {
      if (!info || info.page.isClosed()) continue;
      let locator;
      let count = 0;
      try {
        locator = info.frame.locator(selector);
        count = await locator.count();
      } catch {
        continue;
      }
      if (!count) continue;
      const limit = Math.min(count, 6);
      for (let i = 0; i < limit; i += 1) {
        const candidate = locator.nth(i);
        try {
          if (!(await candidate.isVisible())) continue;
          if (!(await candidate.isEnabled())) continue;
          const meta = await candidate.evaluate((el) => {
            const labels = [];
            if (el.labels) {
              for (const label of el.labels) {
                if (label && label.innerText) labels.push(label.innerText);
              }
            }
            const closestLabel = el.closest('label');
            if (closestLabel && closestLabel.innerText) labels.push(closestLabel.innerText);
            return {
              tag: el.tagName,
              type: (el.getAttribute('type') || 'text').toLowerCase(),
              name: el.getAttribute('name') || '',
              id: el.id || '',
              placeholder: el.getAttribute('placeholder') || '',
              autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
              inputmode: (el.getAttribute('inputmode') || '').toLowerCase(),
              aria: el.getAttribute('aria-label') || '',
              maxlength: Number(el.getAttribute('maxlength')) || 0,
              readOnly: Boolean(el.readOnly),
              already: el.getAttribute('data-rzp-audit-field') || '',
              labelText: labels.join(' '),
              inChrome: Boolean(el.closest('header, nav, footer')),
              inNoise: Boolean(el.closest('[class*="newsletter" i], [class*="subscribe" i]')),
            };
          });
          if (!meta || meta.already) continue;
          if (meta.tag !== 'INPUT') continue;
          if (meta.readOnly) continue;
          if (['hidden', 'checkbox', 'radio', 'submit', 'button', 'file', 'image'].includes(meta.type)) continue;
          if (meta.type === 'email') continue;
          if (meta.type === 'password' && field !== 'cvv') continue;
          if (meta.inChrome || meta.inNoise) continue;
          if (!isCompatibleField(field, meta)) continue;
          return { locator: candidate, frame: info.frame, frameUrl: info.url, isMain: info.isMain, selector, meta };
        } catch {
          continue;
        }
      }
    }
  }
  return null;
}

/**
 * Reject cross-field matches from broad fallback selectors (for example an
 * "inputmode=numeric" phone field being mistaken for a card number).
 */
function isCompatibleField(field, meta) {
  const all = normalizeText(
    `${meta.name} ${meta.id} ${meta.placeholder} ${meta.aria} ${meta.autocomplete} ${meta.labelText}`
  ).toLowerCase();
  if (!all) {
    // No metadata: only accept fields that were matched by a very specific
    // selector; the generic selectors are handled by the field-specific checks
    // below only when metadata exists.
    return !['number', 'expiry', 'cvv'].includes(field) ? false : /card|cc-/.test(all);
  }
  if (/one[-\s]?time|otp|verification code|auth code/.test(all) && field !== 'cvv') return false;
  const ac = meta.autocomplete || '';
  const badAutocomplete = {
    number: ['cc-name', 'cc-exp', 'cc-csc', 'email', 'tel', 'postal-code', 'one-time-code'],
    expiry: ['cc-number', 'cc-name', 'cc-csc', 'email', 'tel', 'postal-code', 'one-time-code'],
    cvv: ['cc-number', 'cc-name', 'cc-exp', 'email', 'tel', 'postal-code', 'one-time-code'],
    name: ['cc-number', 'cc-exp', 'cc-csc', 'email', 'tel', 'postal-code', 'one-time-code'],
  };
  if ((badAutocomplete[field] || []).includes(ac)) return false;

  if (field === 'number') {
    if (/holder|name\s+on|email|phone|mobile|expiry|exp\b|cvv|cvc|otp|pincode|zip|postal|pin\b|coupon|quantity|qty|search|\bmm\b|\byy\b/.test(all)) {
      return false;
    }
  } else if (field === 'expiry') {
    if (/card\s*number|card_number|card\.number|\bnumber\b|cvv|cvc|holder|name\s+on|email|phone|mobile|otp|pincode|zip|postal|pin\b/.test(all)) {
      return false;
    }
  } else if (field === 'cvv') {
    if (/card\s*number|card_number|card\.number|\bnumber\b|expiry|exp\b|holder|name\s+on|email|phone|mobile|otp|pincode|zip|postal|pin\b/.test(all)) {
      return false;
    }
  } else if (field === 'name') {
    if (/card\s*number|card_number|card\.number|\bnumber\b|expiry|\bcvv\b|\bcvc\b|email|phone|mobile|otp|pincode|zip|postal/.test(all)) {
      return false;
    }
  }
  return true;
}

function buildAttempts(field, card, meta) {
  const expiry = card.expiry || '';
  const expiryDigits = digitsOnly(expiry);
  const expiryFour = card.expiryFour || '';
  const wantsFourYear = /yyyy/i.test(`${meta.placeholder} ${meta.name} ${meta.id} ${meta.aria}`) || meta.maxlength >= 7;
  if (field === 'number') {
    const grouped = formatCardNumber(card.number);
    return [
      { value: card.number, target: card.number, kind: 'digits' },
      { value: grouped, target: card.number, kind: 'grouped' },
    ].filter((a, index, arr) => arr.findIndex((b) => b.value === a.value) === index);
  }
  if (field === 'expiry') {
    const list = wantsFourYear
      ? [
          { value: expiryFour, target: digitsOnly(expiryFour), kind: 'mm-yyyy' },
          { value: expiry, target: expiryDigits, kind: 'mm-yy' },
          { value: expiryDigits, target: expiryDigits, kind: 'mmyy' },
        ]
      : [
          { value: expiry, target: expiryDigits, kind: 'mm-yy' },
          { value: expiryDigits, target: expiryDigits, kind: 'mmyy' },
          { value: expiryFour, target: digitsOnly(expiryFour), kind: 'mm-yyyy' },
        ];
    return list.filter((a, index, arr) => a.value && arr.findIndex((b) => b.value === a.value) === index);
  }
  if (field === 'cvv') {
    return [{ value: card.cvv, target: card.cvv, kind: 'cvv' }];
  }
  if (field === 'name') {
    const compact = normalizedName(card.name);
    return [
      { value: card.name, target: compact, kind: 'name' },
      { value: card.name.replace(/\s+/g, ''), target: compact, kind: 'name-compact' },
    ].filter((a, index, arr) => a.value && arr.findIndex((b) => b.value === a.value) === index);
  }
  return [];
}

function verifyValue(field, value, target) {
  if (field === 'number' || field === 'expiry' || field === 'cvv') {
    return digitsOnly(value) === target;
  }
  if (field === 'name') {
    const compact = normalizedName(value);
    if (!compact) return false;
    return compact === target || compact.includes(target) || target.includes(compact);
  }
  return false;
}

async function fillOneCardField(field, found, card, log, matchedSelectors, config) {
  const { locator, frame, frameUrl, selector, meta, isMain } = found;
  const attempts = buildAttempts(field, card, meta);
  const minDelay = Number.isFinite(config.typeMinDelayMs) ? config.typeMinDelayMs : 50;
  const maxDelay = Number.isFinite(config.typeMaxDelayMs) ? config.typeMaxDelayMs : 120;
  const delay = Math.max(0, Math.min(160, Math.round(minDelay + Math.random() * (maxDelay - minDelay))));

  try {
    await locator.evaluate((el, name) => el.setAttribute('data-rzp-audit-field', name), field);
  } catch {
    /* marker is best-effort; typing will report any real problem */
  }

  let lastValue = '';
  let lastError = null;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    try {
      await locator.click({ timeout: 4000 });
      try {
        await locator.fill('');
      } catch {
        await locator.press('Control+A').catch(() => {});
        await locator.press('Backspace').catch(() => {});
      }
      // The operator spec requires slow, human-cadence typing so input masks
      // format each group correctly.
      await locator.pressSequentially(attempt.value, { delay });
      lastValue = await locator.inputValue({ timeout: 2000 }).catch(() => '');
    } catch (err) {
      lastError = err;
      lastValue = '';
      continue;
    }
    if (verifyValue(field, lastValue, attempt.target)) {
      const record = {
        field,
        selector,
        frameUrl,
        attempts: index + 1,
        typingDelayMs: delay,
        verified: true,
        valueLength: String(attempt.value).length,
      };
      log.cardFields.push(record);
      log.actions.push({ at: new Date().toISOString(), action: 'fill_card_field', ...record });
      matchedSelectors.push({ field, selector, frameUrl });
      return {
        ok: true,
        record,
        frameUrl,
        isMain,
        selector,
        locator,
      };
    }
  }

  const errorMessage = `Filled the ${FIELD_LABELS[field] || field} field but its value did not match the expected ${field === 'name' ? 'cardholder name' : 'digits'}.`;
  const record = {
    field,
    selector,
    frameUrl,
    attempts: attempts.length,
    typingDelayMs: delay,
    verified: false,
    valueLength: 0,
    error: errorMessage + (lastError ? ` (${normalizeText(lastError.message || String(lastError)).slice(0, 160)})` : ''),
  };
  log.cardFields.push(record);
  log.actions.push({ at: new Date().toISOString(), action: 'fill_card_field', ...record });
  matchedSelectors.push({ field, selector, frameUrl });
  return { ok: false, error: errorMessage, record, frameUrl, isMain, selector };
}

async function revealCardFields({ getPages, log, config }) {
  const timeout = Math.max(1000, config.cardFieldTimeoutMs || 15000);
  const started = Date.now();
  const contactResults = {};
  let tabAttempts = 0;
  let tabResolved = false;
  let continueAttempts = 0;
  let lastContinueAt = 0;

  while (Date.now() - started < timeout) {
    const frames = rankFrames(getPages());
    const number = await findCardInput(frames, 'number');
    if (number) {
      const expiry = await findCardInput(frames, 'expiry');
      if (expiry) {
        const cvv = await findCardInput(frames, 'cvv');
        if (cvv) return { revealed: true, contact: contactResults };
      }
      // Card form is visible; wait for the remaining inputs to render.
      await sleep(250);
      continue;
    }

    if (!tabResolved && tabAttempts < 3) {
      tabAttempts += 1;
      const roots = frames.filter((f) => f.razorpay || !f.isMain).map((f) => f.frame);
      if (frames.some((f) => f.isMain)) roots.push(...frames.filter((f) => f.isMain).map((f) => f.frame));
      const tab = await clickAcrossRoots(roots, CARD_TAB_PATTERNS, {
        exclude: CARD_TAB_EXCLUDE_RE,
        clickTimeoutMs: 1600,
      });
      if (tab.found && tab.clicked) {
        log.actions.push({
          at: new Date().toISOString(),
          action: 'click_card_tab',
          text: tab.text,
          tag: tab.tag,
          pattern: tab.patternLabel,
          clicked: true,
          mode: tab.mode,
        });
        tabResolved = true;
        await sleep(500);
        continue;
      }
      if (!tab.found) tabResolved = true;
      else await sleep(350);
    }

    // Some Razorpay flows ask for contact details first and only reveal the
    // payment methods after a Continue/Proceed step.
    if (
      continueAttempts < 2 &&
      Date.now() - started > 1200 &&
      Date.now() - lastContinueAt > 900
    ) {
      continueAttempts += 1;
      lastContinueAt = Date.now();
      const gateContact = await fillContactFields({ getPages, billing: config._billing, log });
      Object.assign(contactResults, gateContact || {});
      const nonMain = rankFrames(getPages()).filter((f) => !f.isMain);
      if (nonMain.length) {
        const cont = await clickAcrossRoots(
          nonMain.map((f) => f.frame),
          CONTINUE_PATTERNS,
          {
            exclude: /save\s*card|add\s*card|login|sign\s*in|pay\b|place\s*order/i,
            clickTimeoutMs: 1500,
          }
        );
        if (cont.found && cont.clicked) {
          log.actions.push({
            at: new Date().toISOString(),
            action: 'click_contact_continue',
            text: cont.text,
            tag: cont.tag,
            pattern: cont.patternLabel,
            clicked: true,
            mode: cont.mode,
          });
          // The contact step may have revealed the payment-method tabs. Reset
          // the tab probe so the newly visible Card tab is clicked on the next
          // iteration instead of being skipped forever.
          tabResolved = false;
          tabAttempts = 0;
          await sleep(650);
          continue;
        }
      }
    }

    await sleep(300);
  }
  return { revealed: false, contact: contactResults };
}

/**
 * Merge contact-fill records across the pre-reveal, contact-gate and post-fill
 * attempts. A field that was actually filled always wins over a later
 * "prefilled" observation, and a "not found" later attempt never erases a
 * successful fill.
 */
function mergeContactResults(target, update) {
  const merged = { ...(target || {}) };
  for (const [field, record] of Object.entries(update || {})) {
    const existing = merged[field];
    if (!record) continue;
    if (record.filled === true) {
      merged[field] = record;
    } else if (existing && existing.filled === true) {
      // Keep the successful fill; later attempts are on the same field.
    } else if (record.found === true) {
      merged[field] = record;
    } else if (!existing) {
      merged[field] = record;
    }
  }
  return merged;
}

/**
 * Find the first suitable contact input (in frame priority order) and fill it
 * only when empty. Prefilled values are left untouched.
 */
async function fillContactField(getPages, fieldName, value, log) {
  if (!value) return { found: false, filled: false };
  const selectors = CONTACT_FIELD_SELECTORS[fieldName] || [];
  const frames = rankFrames(getPages());
  for (const selector of selectors) {
    for (const info of frames) {
      if (!info || info.page.isClosed()) continue;
      let locator;
      let count = 0;
      try {
        locator = info.frame.locator(selector);
        count = await locator.count();
      } catch {
        continue;
      }
      const limit = Math.min(count, 5);
      for (let i = 0; i < limit; i += 1) {
        const candidate = locator.nth(i);
        try {
          if (!(await candidate.isVisible())) continue;
          if (!(await candidate.isEnabled())) continue;
          const meta = await candidate.evaluate((el) => ({
            tag: el.tagName,
            type: (el.getAttribute('type') || 'text').toLowerCase(),
            name: el.getAttribute('name') || '',
            id: el.id || '',
            placeholder: el.getAttribute('placeholder') || '',
            autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
            aria: el.getAttribute('aria-label') || '',
            readOnly: Boolean(el.readOnly),
            value: el.value || '',
            inChrome: Boolean(el.closest('header, nav, footer')),
            inNoise: Boolean(
              el.closest('[class*="newsletter" i], [class*="subscribe" i], form[action*="subscribe" i]')
            ),
          }));
          if (!meta || meta.tag !== 'INPUT' || meta.readOnly) continue;
          if (['hidden', 'checkbox', 'radio', 'submit', 'button', 'file'].includes(meta.type)) continue;
          if (meta.inChrome || meta.inNoise) continue;
          const all = normalizeText(`${meta.name} ${meta.id} ${meta.placeholder} ${meta.aria} ${meta.autocomplete}`).toLowerCase();
          if (fieldName === 'email' && /card|cvv|cvc|expiry|otp|one[-\s]?time/.test(all)) continue;
          if (fieldName === 'phone' && /card|cvv|cvc|expiry|otp|one[-\s]?time|pincode|zip|postal/.test(all)) continue;
          if (fieldName === 'pincode' && /card|cvv|cvc|expiry|otp|one[-\s]?time|email|phone|mobile/.test(all)) continue;
          if (fieldName === 'address' && /card|cvv|cvc|expiry|otp|one[-\s]?time|email/.test(all)) continue;
          if (fieldName === 'billingName' && /card\s*number|cvv|cvc|expiry|otp|email|phone|mobile/.test(all)) continue;

          // The first suitable field in the highest-priority frame is the
          // authoritative one. If it is already filled, leave it alone.
          if (meta.value && meta.value.trim()) {
            return { found: true, filled: false, prefilled: true, fieldName, selector, frameUrl: info.url };
          }
          await candidate.fill(String(value), { timeout: 3000 });
          const after = await candidate.inputValue({ timeout: 1500 }).catch(() => '');
          const filled = Boolean(after && after.trim());
          if (filled) {
            log.actions.push({
              at: new Date().toISOString(),
              action: 'fill_contact_field',
              field: fieldName,
              selector,
              frameUrl: info.url,
              filled: true,
            });
          }
          return { found: true, filled, prefilled: false, fieldName, selector, frameUrl: info.url };
        } catch {
          continue;
        }
      }
    }
  }
  return { found: false, filled: false };
}

async function fillContactFields({ getPages, billing, log }) {
  if (!billing) return {};
  const results = {};
  const fields = [
    ['email', billing.email],
    ['phone', billing.phone],
    ['billingName', billing.name && billing.name !== '' ? billing.name : ''],
    ['address', billing.address],
    ['pincode', billing.pincode],
  ];
  for (const [fieldName, value] of fields) {
    if (!value) continue;
    try {
      results[fieldName] = await fillContactField(getPages, fieldName, value, log);
    } catch (err) {
      results[fieldName] = {
        found: false,
        filled: false,
        error: normalizeText(err.message || String(err)),
      };
    }
  }
  return results;
}

function paymentPagePrefillValues(billing) {
  const rawAmount = Number(process.env.PAYMENT_PAGE_AMOUNT);
  const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : 100;
  const rawPurpose = process.env.PAYMENT_PAGE_PURPOSE === undefined ? '' : String(process.env.PAYMENT_PAGE_PURPOSE).trim();
  return {
    amount,
    email: billing && billing.email ? billing.email : 'test@example.com',
    phone: billing && billing.phone ? billing.phone : '8123456789',
    purpose: rawPurpose || 'Audit',
  };
}

/**
 * Fill Razorpay Payment Page's own pre-checkout form (amount, email, phone,
 * purpose). Without these fields the page will not create the order or open
 * the hosted checkout when its Pay button is clicked. This runs only on
 * Payment Pages (or pages carrying the amount/purpose fields) and never
 * touches card inputs or the checkout iframe's contact gate.
 */
async function fillPaymentPageForm({ getPages, billing, log }) {
  const values = paymentPagePrefillValues(billing);
  const filled = [];
  for (const page of getPages() || []) {
    if (!page || page.isClosed()) continue;
    let frame;
    try {
      frame = page.mainFrame();
    } catch {
      continue;
    }
    let isPaymentPage = false;
    try {
      isPaymentPage = /(^|\.)pages\.razorpay\.com$/i.test(new URL(frame.url()).hostname);
    } catch {
      isPaymentPage = false;
    }
    if (!isPaymentPage) {
      try {
        isPaymentPage = await frame.evaluate(() => {
          const visible = (el) => {
            if (!el || !el.isConnected) return false;
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              Number(style.opacity) !== 0
            );
          };
          const fields = Array.from(
            document.querySelectorAll(
              'input[placeholder*="amount" i], input[aria-label*="amount" i], input[name*="amount" i], input[name="purpose" i], input[placeholder*="purpose" i]'
            )
          );
          return fields.some(visible);
        });
      } catch {
        isPaymentPage = false;
      }
    }
    if (!isPaymentPage) continue;

    for (const [field, value] of [
      ['amount', values.amount],
      ['email', values.email],
      ['phone', values.phone],
      ['purpose', values.purpose],
    ]) {
      if (value === undefined || value === null || value === '') continue;
      for (const selector of PAYMENT_PAGE_FIELD_SELECTORS[field] || []) {
        let locator;
        let count = 0;
        try {
          locator = frame.locator(selector);
          count = await locator.count();
        } catch {
          continue;
        }
        let done = false;
        for (let i = 0; i < Math.min(count, 5); i += 1) {
          const candidate = locator.nth(i);
          try {
            if (!(await candidate.isVisible())) continue;
            if (!(await candidate.isEnabled())) continue;
            const meta = await candidate.evaluate((el) => ({
              tag: el.tagName,
              type: (el.getAttribute('type') || 'text').toLowerCase(),
              name: el.getAttribute('name') || '',
              value: el.value || '',
              min: Number(el.getAttribute('min')),
              max: Number(el.getAttribute('max')),
            }));
            if (!meta || meta.tag !== 'INPUT') continue;
            if (['hidden', 'checkbox', 'radio', 'submit', 'button', 'file'].includes(meta.type)) continue;
            if (meta.type === 'email' && field !== 'email') continue;
            if (meta.value && meta.value.trim() !== '' && !(field === 'amount' && Number(meta.value) === 0)) {
              done = true;
              break;
            }
            let fillValue = value;
            if (field === 'amount') {
              let amount = Number(value);
              if (Number.isFinite(meta.min) && meta.min > 0 && amount < meta.min) amount = meta.min;
              if (Number.isFinite(meta.max) && meta.max > 0 && amount > meta.max) amount = meta.max;
              fillValue = String(Math.max(1, amount));
            }
            await candidate.fill(String(fillValue), { timeout: 4000 });
            const after = await candidate.inputValue({ timeout: 1500 }).catch(() => '');
            if (after && String(after).trim() !== '') {
              filled.push(field);
              log.actions.push({
                at: new Date().toISOString(),
                action: 'prefill_payment_page',
                field,
                selector,
                filled: true,
              });
            }
            done = true;
            break;
          } catch {
            continue;
          }
        }
        if (done) break;
      }
    }
    if (filled.length) {
      await sleep(200);
      return { paymentPage: true, filled };
    }
    return { paymentPage: true, filled };
  }
  return { paymentPage: false, filled };
}

/**
 * Uncheck every save-card checkbox/toggle. Any still-checked control is an
 * error: submitting with card storage enabled would violate the operator's
 * "leave Save card unchecked" requirement.
 */
async function uncheckSaveCardControls({ getPages, log }) {
  const saveRe = /save\s+(?:this\s+|my\s+)?card|remember\s+(?:this\s+)?card|store\s+(?:this\s+)?card|save\s+card\s+as\s+per|tokeni[sz]e|securely\s+save/i;
  const checked = [];
  for (const info of rankFrames(getPages())) {
    if (!info || info.page.isClosed()) continue;
    let locators = [];
    try {
      locators = await info.frame.locator('input[type="checkbox"], [role="switch"]').all();
    } catch {
      continue;
    }
    for (const locator of locators.slice(0, 25)) {
      try {
        if (!(await locator.isVisible())) continue;
        const meta = await locator.evaluate((el) => {
          const parts = [];
          let forLabel = null;
          if (el.id) {
            try {
              forLabel = document.querySelector(`label[for="${window.CSS && CSS.escape ? CSS.escape(el.id) : el.id}"]`);
            } catch {
              forLabel = null;
            }
          }
          if (forLabel && forLabel.innerText) parts.push(forLabel.innerText);
          const closest = el.closest('label');
          if (closest && closest.innerText) parts.push(closest.innerText);
          if (el.getAttribute('aria-label')) parts.push(el.getAttribute('aria-label'));
          const labelledBy = el.getAttribute('aria-labelledby');
          if (labelledBy) {
            for (const id of labelledBy.split(/\s+/)) {
              const node = document.getElementById(id);
              if (node && node.innerText) parts.push(node.innerText);
            }
          }
          // Only inspect a tight parent block. Walking further up risks
          // matching an unrelated terms checkbox that merely shares a card
          // form with the "Save card" option.
          const parent = el.parentElement;
          if (parent && parent.innerText && parent.innerText.length <= 160 && parent.querySelectorAll('*').length <= 12) {
            parts.push(parent.innerText);
          }
          return {
            text: parts.join(' ').replace(/\s+/g, ' ').trim(),
            isChecked: el.type === 'checkbox' ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true',
            disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute('role') || '',
            frameUrl: location.href,
          };
        });
        if (!meta) continue;
        if (!saveRe.test(meta.text)) continue;
        if (!meta.isChecked) {
          log.actions.push({
            at: new Date().toISOString(),
            action: 'save_card_left_unchecked',
            text: normalizeText(meta.text).slice(0, 140),
            selector: 'input[type="checkbox"], [role="switch"]',
            frameUrl: info.url,
            checked: false,
          });
          continue;
        }
        if (meta.disabled) {
          checked.push({ text: normalizeText(meta.text).slice(0, 140), frameUrl: info.url, reason: 'disabled but checked' });
          continue;
        }
        let mode = 'playwright';
        try {
          if (meta.role === 'switch') await locator.click({ timeout: 2500 });
          else await locator.uncheck({ timeout: 2500 });
        } catch {
          try {
            await locator.evaluate((el) => el.click());
            mode = 'dom-fallback';
          } catch {
            /* verify below */
          }
        }
        const after = await locator.evaluate((el) => (el.type === 'checkbox' ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true'));
        log.actions.push({
          at: new Date().toISOString(),
          action: 'uncheck_save_card',
          text: normalizeText(meta.text).slice(0, 140),
          selector: 'input[type="checkbox"], [role="switch"]',
          frameUrl: info.url,
          checkedBefore: true,
          checkedAfter: Boolean(after),
          mode,
        });
        if (after) {
          checked.push({ text: normalizeText(meta.text).slice(0, 140), frameUrl: info.url, reason: 'still checked after click' });
        }
      } catch {
        continue;
      }
    }
  }
  if (checked.length) {
    return {
      ok: false,
      error: `Could not leave the save-card control unchecked (${checked[0].reason}).`,
      checked,
    };
  }
  return { ok: true, checked: [] };
}

/**
 * State 4: reveal the card form, fill contact + card fields, uncheck save card.
 */
async function fillCard({ getPages, card, billing, log, config }) {
  log.cardFields = log.cardFields || [];
  log.actions = log.actions || [];
  const matchedSelectors = [];
  const result = {
    ok: false,
    errors: [],
    matchedSelectors,
    cardFrameUrl: null,
    cardFrameIsMain: false,
    cardFrame: null,
    fields: {},
    contact: {},
    saveCard: null,
  };

  await clearCardFieldMarkers(getPages);
  log.actions.push({ at: new Date().toISOString(), action: 'begin_card_fill' });

  // Contact fields can be shown before the card form (or alongside it).
  result.contact = await fillContactFields({ getPages, billing, log });

  const revealResult = await revealCardFields({
    getPages,
    log,
    config: { ...config, _billing: billing },
  });
  const revealed = Boolean(revealResult && revealResult.revealed);
  result.contact = mergeContactResults(result.contact, revealResult ? revealResult.contact : {});
  if (!revealed) {
    const frames = rankFrames(getPages());
    const number = await findCardInput(frames, 'number');
    if (!number) {
      result.errors.push('Card number input was not found inside the Razorpay checkout.');
      log.actions.push({ at: new Date().toISOString(), action: 'card_form_not_found', timeoutMs: config.cardFieldTimeoutMs });
      return result;
    }
  }

  // Fill mandatory fields in order, then the optional cardholder name.
  for (const field of ['number', 'expiry', 'cvv', 'name']) {
    const frames = rankFrames(getPages());
    const found = await findCardInput(frames, field);
    if (!found) {
      if (field === 'name') {
        log.actions.push({ at: new Date().toISOString(), action: 'card_field_not_found', field, optional: true });
        continue;
      }
      result.errors.push(`Card ${FIELD_LABELS[field]} input was not found inside the Razorpay checkout.`);
      log.actions.push({ at: new Date().toISOString(), action: 'card_field_not_found', field, optional: false });
      continue;
    }
    const filled = await fillOneCardField(field, found, card, log, matchedSelectors, config);
    result.fields[field] = filled.ok;
    if (filled.ok) {
      if (!result.cardFrameUrl) {
        result.cardFrameUrl = filled.frameUrl;
        result.cardFrameIsMain = filled.isMain;
      }
    } else {
      result.errors.push(filled.error);
    }
  }

  if (result.errors.length) {
    return result;
  }

  // Contact fields may only render once the card tab is active.
  const laterContact = await fillContactFields({ getPages, billing, log });
  result.contact = mergeContactResults(result.contact, laterContact);

  const saveCard = await uncheckSaveCardControls({ getPages, log });
  result.saveCard = saveCard;
  if (!saveCard.ok) {
    result.errors.push(saveCard.error);
    return result;
  }

  result.ok = true;
  return result;
}

/**
 * State 5: click Pay / Place Order / Continue inside the checkout. The button
 * may be disabled until validation settles, so retry until the timeout.
 */
async function submitPayment({ getPages, preferredFrameUrl, preferredFrameIsMain, log, config }) {
  const timeout = Math.max(4000, Math.min(config.cardFieldTimeoutMs || 8000, 10000));
  const deadline = Date.now() + timeout;
  let lastError = null;
  let lastFound = null;

  while (Date.now() < deadline) {
    const frames = rankFrames(getPages());
    const roots = [];
    const rootInfo = new Map();
    if (preferredFrameIsMain) {
      for (const info of frames.filter((f) => f.isMain)) {
        roots.push(info.frame);
        rootInfo.set(info.frame, info);
      }
    }
    for (const info of frames.filter((f) => !f.isMain)) {
      roots.push(info.frame);
      rootInfo.set(info.frame, info);
    }
    if (!preferredFrameIsMain && !roots.length) {
      for (const info of frames.filter((f) => f.isMain)) {
        roots.push(info.frame);
        rootInfo.set(info.frame, info);
      }
    }
    // Preferred card frame goes first when it is still attached.
    if (preferredFrameUrl) {
      const preferred = frames.find((f) => f.url === preferredFrameUrl && roots.includes(f.frame));
      if (preferred) {
        const idx = roots.indexOf(preferred.frame);
        if (idx > 0) {
          roots.splice(idx, 1);
          roots.unshift(preferred.frame);
        }
      }
    }
    if (!roots.length) {
      await sleep(300);
      continue;
    }

    const primaryPatterns = SUBMIT_PATTERNS.filter((p) => p.label !== 'continue');
    let clicked = await clickAcrossRoots(roots, primaryPatterns, {
      exclude: SUBMIT_EXCLUDE_RE,
      clickTimeoutMs: 3000,
    });
    if (!clicked.found) {
      clicked = await clickAcrossRoots(
        roots,
        SUBMIT_PATTERNS.filter((p) => p.label === 'continue'),
        {
          exclude: SUBMIT_EXCLUDE_RE,
          clickTimeoutMs: 3000,
        }
      );
    }
    if (clicked.found) {
      lastFound = clicked;
      if (clicked.clicked) {
        const info = rootInfo.get(clicked.root);
        const record = {
          at: new Date().toISOString(),
          action: 'click_pay',
          text: clicked.text,
          tag: clicked.tag,
          pattern: clicked.patternLabel,
          frameUrl: info ? info.url : '',
          mode: clicked.mode,
          clickWarning: clicked.clickWarning || null,
        };
        log.actions.push(record);
        return {
          ok: true,
          button: record,
          frameUrl: info ? info.url : '',
        };
      }
      lastError = clicked.error || 'The Pay button could not be clicked.';
    }
    await sleep(350);
  }

  const message = lastError
    ? `Could not click the Pay/Continue button inside the Razorpay checkout: ${normalizeText(lastError).slice(0, 200)}`
    : lastFound
      ? 'The Pay/Continue button inside the Razorpay checkout stayed disabled or unclickable.'
      : 'No enabled Pay / Continue / Place Order button was found inside the Razorpay checkout.';
  log.actions.push({ at: new Date().toISOString(), action: 'click_pay_failed', error: message });
  return { ok: false, error: message };
}

module.exports = {
  fillCard,
  submitPayment,
  fillPaymentPageForm,
  fillContactFields,
  uncheckSaveCardControls,
  rankFrames,
  findCardInput,
  isCompatibleField,
  formatCardNumber,
  digitsOnly,
};
