'use strict';

/**
 * Per-site checkout state machine (States 0-8) plus evidence finalization.
 *
 *   0 LOAD            fresh Chromium context, network/dialog recorders
 *   1 ENTRY           navigate, cookie/popup dismissal, login-wall check
 *   2 REACH PRODUCT   product / cart / checkout discovery
 *   3 OPEN RAZORPAY   click Pay / Pay Now / Proceed to Payment / Place Order
 *   4 FILL CARD       Card tab, contact fields, slow typing, Save card off
 *   5 SUBMIT          click Pay inside the checkout, stop on OTP
 *   6 CAPTURE         poll iframe/page/toasts/URL/network until stable
 *   7 CLASSIFY        Bucket A regex, else Bucket B sub-label
 *   8 EVIDENCE        full-page + iframe screenshot, DOM snapshot, session log
 *
 * State 9 (next site) is handled by the worker pool.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');

const { sleep, normalizeText, clickByText, scanProductLinks, looksLikeListingUrl, looksLikeProductDetailUrl } = require('./dom');
const {
  ACTION_EXCLUDE_RE,
  PAY_EXCLUDE_RE,
  BUY_NOW_PATTERNS,
  ADD_TO_CART_PATTERNS,
  CHECKOUT_PATTERNS,
  CART_LINK_PATTERNS,
  PAY_PATTERNS,
  OVERLAY_DISMISS_PATTERNS,
  LOGIN_PATH_RE,
  LOGIN_PROMPT_RE,
  isRazorpayFrameUrl,
} = require('./selectors');
const { classifyResponse } = require('./classify');
const {
  CandidateCollector,
  NetworkRecorder,
  attachDialogHandlers,
  captureResponse,
  detectRazorpay,
  redactSensitiveText,
} = require('./capture');
const { fillCard, fillPaymentPageForm, submitPayment } = require('./cardFiller');
const { VIEWPORT: SESSION_VIEWPORT, LOCALE, TIMEZONE } = require('./session');

const OVERLAY_EXCLUDE_RE =
  /login|log\s*in|sign\s*in|sign\s*up|register|subscribe|newsletter|pay\b|checkout|place\s*order|add\s*to\s*(?:cart|bag)|remove|delete|logout|continue\s+with|search|delete\s+account|unsubscribe/i;

/**
 * Hard per-site budget: the sum of the normal state timeouts plus a margin.
 * This bounds pathological pages whose renderer busy-loops and never answers a
 * Playwright evaluate. The watchdog closes the site context to unblock the
 * stuck call; `SITE_TIMEOUT_MS` can override the computed budget.
 */
function siteBudgetMs(config) {
  const override = Number(process.env.SITE_TIMEOUT_MS);
  if (Number.isFinite(override) && override >= 5000 && override <= 600000) return Math.trunc(override);
  const timeoutMs = [
    config.navigationTimeoutMs,
    config.entryNetworkidleTimeoutMs,
    config.razorpayWaitTimeoutMs,
    config.cardFieldTimeoutMs,
    config.captureTimeoutMs,
  ].reduce((total, value) => total + (Number.isFinite(Number(value)) ? Number(value) : 0), 0);
  return Math.max(15000, Math.min(600000, timeoutMs + 15000));
}

function hardTimeoutOutcome(ctx, budgetMs) {
  const raw = `Hard timeout: the site became unresponsive after ${budgetMs} ms; no gateway response could be captured.`;
  ctx.log.classification = {
    bucket: 'ERROR',
    subLabel: 'TIMEOUT',
    rawResponse: raw,
    matchedBucketAPatterns: [],
    matchedSubLabelPatterns: [],
    primaryReason: 'hard-site-timeout',
    primarySource: null,
  };
  step(ctx, 'HARD_TIMEOUT', { budgetMs, message: raw });
  return makeError('TIMEOUT', raw, { error: `Site unresponsive (hard timeout after ${budgetMs} ms).` });
}

function nowIso() {
  return new Date().toISOString();
}

function cleanErrorMessage(err, card) {
  const raw = err && err.message ? err.message : String(err == null ? 'Unknown error' : err);
  return redactSensitiveText(normalizeText(raw), card).slice(0, 600);
}

function openPages(ctx) {
  try {
    return ctx.context.pages().filter((p) => p && !p.isClosed());
  } catch {
    return [];
  }
}

function makeError(subLabel, rawResponse, options = {}) {
  return {
    bucket: 'ERROR',
    subLabel,
    rawResponse: String(rawResponse == null ? '' : rawResponse),
    error: options.error ? String(options.error) : null,
  };
}

function step(ctx, state, detail = {}) {
  ctx.log.steps.push({ state, at: nowIso(), ...detail });
}

function action(ctx, data) {
  ctx.log.actions.push({ at: nowIso(), ...data });
}

function createLog(ctx) {
  return {
    version: 1,
    runId: ctx.runId,
    site: { id: ctx.site.id, url: ctx.site.url, domain: ctx.site.domain },
    startedAt: ctx.startedAt,
    finishedAt: null,
    durationMs: 0,
    context: {},
    card: {
      provided: true,
      persisted: false,
      note: 'Card number, expiry, CVV and cardholder name are held in memory only. They are never written to SQLite, this log, artifacts, or stdout.',
    },
    steps: [],
    entry: null,
    actions: [],
    cardFields: [],
    contact: null,
    saveCard: null,
    matchedSelectors: [],
    frames: [],
    network: [],
    candidates: [],
    candidateCount: 0,
    candidatesTruncated: false,
    dialogs: [],
    pageErrors: [],
    login: null,
    razorpay: null,
    otp: null,
    capture: null,
    classification: null,
    outcome: null,
    artifacts: {},
    error: null,
    redaction:
      'Full PANs and inline CVV field values are redacted before evidence is persisted. Gateway request bodies are never recorded.',
  };
}

/* ------------------------------------------------------------------------- */
/* Dialog + page error listeners                                             */
/* ------------------------------------------------------------------------- */

function attachPageErrorHandlers(context, log, card) {
  if (!context) return;
  const handler = (err) => {
    if (log.pageErrors.length >= 25) return;
    log.pageErrors.push({
      at: nowIso(),
      message: redactSensitiveText(normalizeText(err && err.message ? err.message : String(err)), card).slice(0, 500),
    });
  };
  try {
    context.on('page', (page) => {
      try {
        page.on('pageerror', handler);
      } catch {
        /* ignore */
      }
    });
    for (const page of context.pages()) {
      try {
        page.on('pageerror', handler);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------------- */
/* State 0/1 helpers                                                         */
/* ------------------------------------------------------------------------- */

async function navigateEntry(ctx) {
  const { page, log, config, site, card } = ctx;
  log.entry = {
    requestedUrl: site.url,
    startedAt: nowIso(),
    httpStatus: null,
    finalUrl: null,
    networkIdle: false,
    networkIdleTimedOut: false,
    error: null,
  };
  let response = null;
  try {
    response = await page.goto(site.url, {
      waitUntil: 'domcontentloaded',
      timeout: config.navigationTimeoutMs,
    });
    log.entry.httpStatus = response ? response.status() : null;
    log.entry.finalUrl = page.url();
  } catch (err) {
    const message = cleanErrorMessage(err, card);
    log.entry.error = message;
    let current = '';
    try {
      current = page.url();
    } catch {
      current = '';
    }
    if (!current || current === 'about:blank') {
      throw new Error(`Navigation failed: ${message}`);
    }
    log.entry.partial = true;
    log.entry.finalUrl = current;
  }
  try {
    await page.waitForLoadState('networkidle', { timeout: config.entryNetworkidleTimeoutMs });
    log.entry.networkIdle = true;
  } catch {
    log.entry.networkIdleTimedOut = true;
  }
  await sleep(350);
  log.entry.finalUrl = page.url();
}

async function dismissOverlays(page, log, options = {}) {
  const maxClicks = options.maxClicks || 4;
  let clicks = 0;
  for (let i = 0; i < maxClicks; i += 1) {
    let result;
    try {
      result = await clickByText(page, OVERLAY_DISMISS_PATTERNS, {
        exclude: OVERLAY_EXCLUDE_RE,
        allowChrome: true,
        clickTimeoutMs: 1400,
        maxTextLength: 70,
      });
    } catch {
      break;
    }
    if (!result || !result.found || !result.clicked) break;
    clicks += 1;
    log.actions.push({
      at: nowIso(),
      action: 'dismiss_overlay',
      text: result.text,
      tag: result.tag,
      pattern: result.patternLabel,
      mode: result.mode,
    });
    await sleep(400);
    await page.waitForLoadState('domcontentloaded', { timeout: 2000 }).catch(() => {});
  }
  if (clicks) await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {});
  return clicks;
}

/**
 * Inspect a page for a login wall. Returns evidence (without any credential
 * values). A Razorpay checkout frame always suppresses login detection.
 */
async function inspectPageForLogin(page) {
  let info;
  try {
    info = await page.mainFrame().evaluate(() => {
      const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
      function isVisible(el) {
        if (!el || !el.isConnected) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        if (typeof el.checkVisibility === 'function') {
          try {
            if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
          } catch {
            /* ignore */
          }
        }
        return true;
      }
      const passwordInputs = Array.from(document.querySelectorAll('input[type="password"]'))
        .filter(isVisible)
        .filter((el) => {
          const meta = `${el.getAttribute('name') || ''} ${el.id || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('autocomplete') || ''}`;
          return !/cc-csc|cvv|cvc|otp|one[-\s]?time|card/i.test(meta);
        });
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"], [class*="login" i], [class*="signin" i]'))
        .filter(isVisible)
        .map((el) => norm(el.innerText))
        .filter((text) => text && text.length <= 300)
        .slice(0, 12);
      const controls = Array.from(document.querySelectorAll('button, a, input[type="submit"], input[type="button"], [role="button"]'))
        .filter(isVisible)
        .map((el) => ({
          text: norm(el.innerText || el.value || el.getAttribute('aria-label') || ''),
          inChrome: Boolean(el.closest('header, nav, footer')),
        }))
        .filter((control) => control.text && control.text.length <= 60)
        .slice(0, 80);
      return {
        url: location.href,
        title: document.title || '',
        bodyText: norm(document.body ? document.body.innerText : '').slice(0, 7000),
        passwordCount: passwordInputs.length,
        headings,
        controls,
      };
    });
  } catch {
    return { detected: false };
  }
  if (!info) return { detected: false };
  let pathname = '';
  try {
    pathname = new URL(info.url).pathname || '';
  } catch {
    pathname = '';
  }
  const loginPath = LOGIN_PATH_RE.test(pathname);
  const promptMatch = info.bodyText.match(LOGIN_PROMPT_RE);
  const prompt = promptMatch ? promptMatch[0] : '';
  // Ignore the site header's "Login" link when looking for a login wall. A
  // checkout page may legitimately contain a password field (account creation)
  // while still showing a "Login" link in its navigation bar.
  const mainControlTexts = info.controls.filter((control) => !control.inChrome).map((control) => control.text);
  const signInControl = mainControlTexts.some((text) => /^(?:sign\s*in|log\s*in|login)$/i.test(text));
  const loginishHeading = info.headings.find((text) =>
    /\b(?:sign\s*in|log\s*in|login|welcome\s+back|session\s+expired|login\s+required)\b/i.test(text)
  );
  const hasPassword = info.passwordCount > 0;

  let detected = false;
  if (hasPassword && (loginPath || prompt || signInControl)) detected = true;
  else if (loginPath && (prompt || signInControl || loginishHeading)) detected = true;
  else if (prompt && hasPassword) detected = true;
  else if (prompt && (signInControl || loginishHeading)) detected = true;
  else if (loginishHeading && signInControl) detected = true;
  if (!detected) return { detected: false };

  let evidence = prompt || loginishHeading || '';
  if (!evidence && hasPassword) {
    evidence = `Visible password login form (${info.passwordCount} password field${info.passwordCount === 1 ? '' : 's'})`;
  }
  if (!evidence) evidence = 'Login page detected';
  return {
    detected: true,
    url: info.url,
    evidence: normalizeText(evidence).slice(0, 300),
    excerpt: info.bodyText.slice(0, 700),
    passwordCount: info.passwordCount,
    loginPath,
    prompt,
    title: info.title,
  };
}

async function detectLoginWall(getPages) {
  let pages = [];
  try {
    pages = (typeof getPages === 'function' ? getPages() : getPages || []).filter((p) => p && !p.isClosed());
  } catch {
    return { detected: false };
  }
  for (const page of pages) {
    let hasRazorpay = false;
    try {
      hasRazorpay = page.frames().some((frame) => isRazorpayFrameUrl(frame.url()));
    } catch {
      hasRazorpay = false;
    }
    if (hasRazorpay) continue;
    const result = await inspectPageForLogin(page);
    if (result.detected) return result;
  }
  return { detected: false };
}

/* ------------------------------------------------------------------------- */
/* State 2/3 helpers                                                         */
/* ------------------------------------------------------------------------- */

function pickActivePage(ctx) {
  const pages = openPages(ctx);
  if (!pages.length) return ctx.page;
  if (ctx.page && !ctx.page.isClosed()) {
    const index = pages.indexOf(ctx.page);
    if (index === pages.length - 1) return ctx.page;
  }
  ctx.page = pages[pages.length - 1];
  return ctx.page;
}

/**
 * Wait briefly for a click to navigate, open a popup, or open Razorpay. Keeps
 * action loops fast while still catching SPA transitions.
 */
async function waitAfterAction(ctx, previousUrl, previousPages, options = {}) {
  const waitMs = options.waitMs || 1400;
  const started = Date.now();
  while (Date.now() - started < waitMs) {
    const pages = openPages(ctx);
    if (pages.length > previousPages) break;
    const active = pages.find((p) => p.url() !== previousUrl) || null;
    if (active) break;
    const rzp = await detectRazorpay(pages);
    if (rzp.detected) break;
    await sleep(180);
  }
  const pages = openPages(ctx);
  if (pages.length) {
    // Prefer a newly opened tab; otherwise keep the current primary page.
    const newest = pages[pages.length - 1];
    if (pages.length > previousPages || !ctx.page || ctx.page.isClosed()) ctx.page = newest;
    else if (pages.includes(ctx.page)) ctx.page = pages.find((p) => p.url() !== previousUrl) || ctx.page;
  }
  const page = ctx.page;
  if (!page || page.isClosed()) return;
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 3500 });
  } catch {
    /* SPA or slow page: keep going */
  }
  await sleep(300);
}

/**
 * State 2: discover the product/cart/checkout route. The order is:
 *   product listing → first product with a price → Buy Now → Add to Cart →
 *   Proceed to Checkout → cart link → detect a Pay button (State 3).
 */
async function reachCheckout(ctx) {
  const { context, log } = ctx;
  let addedToCart = false;
  let clickedBuy = false;
  let clickedAdd = false;
  let checkoutClicks = 0;
  let cartClicks = 0;
  let productClicks = 0;
  let lastProductHref = null;
  const attemptedTexts = new Set();

  for (let iteration = 0; iteration < 9; iteration += 1) {
    const page = pickActivePage(ctx);
    if (!page) break;

    const rzp = await detectRazorpay(context.pages());
    if (rzp.detected) {
      log.actions.push({ at: nowIso(), action: 'razorpay_already_open', signal: rzp.signal });
      return { razorpay: rzp };
    }
    const login = await detectLoginWall(context.pages());
    if (login.detected) return { login };

    let pageUrl = '';
    try {
      pageUrl = page.url();
    } catch {
      pageUrl = '';
    }
    let currentPathname = '';
    try {
      currentPathname = new URL(pageUrl).pathname;
    } catch {
      currentPathname = String(pageUrl).split(/[?#]/)[0] || '';
    }
    const paymentLikeUrl = /(?:^|\/)(?:pay|payment|payments|checkout)(?:\/|$)/i.test(currentPathname);
    // On a payment page, a non-chrome Pay button is the goal. Check it before
    // cart/nav links so a header "Cart 1" link cannot pull us back to /cart.
    if (paymentLikeUrl) {
      const payTop = await clickByText(page, PAY_PATTERNS, {
        exclude: PAY_EXCLUDE_RE,
        dryRun: true,
        clickTimeoutMs: 1000,
      });
      if (payTop.found && !payTop.inChrome) {
        log.actions.push({
          at: nowIso(),
          action: 'pay_button_detected',
          text: payTop.text,
          tag: payTop.tag,
          pattern: payTop.patternLabel,
          frameUrl: pageUrl,
        });
        return { ready: true };
      }
    }
    const productDetail = looksLikeProductDetailUrl(pageUrl);
    const listingUrl = looksLikeListingUrl(pageUrl);
    let productScan = { count: 0, found: false };
    try {
      productScan = await scanProductLinks(page, { dryRun: true });
    } catch {
      productScan = { count: 0, found: false };
    }
    const trimmedPathname = currentPathname.replace(/\/+$/, '') || '/';
    const homeish =
      trimmedPathname === '/' || trimmedPathname === '/home' || trimmedPathname === '/index.html';
    const likelyListing =
      !addedToCart &&
      !clickedBuy &&
      productClicks < 2 &&
      !productDetail &&
      productScan.found &&
      (listingUrl || productScan.count >= 3 || productScan.count >= 2 || (homeish && productScan.count >= 1));

    if (likelyListing && productScan.href !== lastProductHref) {
      const pagesBefore = openPages(ctx).length;
      const clicked = await scanProductLinks(page, { clickTimeoutMs: 3000 });
      if (clicked.found && clicked.clicked) {
        productClicks += 1;
        lastProductHref = clicked.href;
        log.actions.push({
          at: nowIso(),
          action: 'click_product_listing',
          text: clicked.text,
          href: clicked.href,
          count: clicked.count,
          mode: clicked.mode,
          frameUrl: pageUrl,
          selectorHint: 'first visible product link with a price',
        });
        await waitAfterAction(ctx, pageUrl, pagesBefore, { waitMs: 1400 });
        continue;
      }
      if (clicked.found) {
        log.actions.push({
          at: nowIso(),
          action: 'click_product_listing_failed',
          text: clicked.text,
          href: clicked.href,
          error: clicked.error || 'click failed',
        });
      }
    }

    // When the target started on a product listing, the brief's route is
    // listing → first product → Add to Cart → Proceed to Checkout. Prefer Add
    // to Cart in that case; direct product pages may use Buy Now immediately.
    if (!addedToCart && !clickedAdd && productClicks > 0) {
      const pagesBefore = openPages(ctx).length;
      const addFromListing = await clickByText(page, ADD_TO_CART_PATTERNS, {
        exclude: ACTION_EXCLUDE_RE,
        excludeTexts: attemptedTexts,
        clickTimeoutMs: 2500,
      });
      if (addFromListing.found && addFromListing.clicked) {
        addedToCart = true;
        clickedAdd = true;
        attemptedTexts.add(addFromListing.text);
        log.actions.push({
          at: nowIso(),
          action: 'click_add_to_cart',
          text: addFromListing.text,
          tag: addFromListing.tag,
          pattern: addFromListing.patternLabel,
          mode: addFromListing.mode,
          frameUrl: pageUrl,
          route: 'listing',
        });
        await waitAfterAction(ctx, pageUrl, pagesBefore, { waitMs: 1400 });
        continue;
      }
    }

    if (!addedToCart && !clickedBuy) {
      const pagesBefore = openPages(ctx).length;
      const buy = await clickByText(page, BUY_NOW_PATTERNS, {
        exclude: ACTION_EXCLUDE_RE,
        excludeTexts: attemptedTexts,
        clickTimeoutMs: 2500,
      });
      if (buy.found && buy.clicked) {
        clickedBuy = true;
        attemptedTexts.add(buy.text);
        log.actions.push({
          at: nowIso(),
          action: 'click_buy_now',
          text: buy.text,
          tag: buy.tag,
          pattern: buy.patternLabel,
          mode: buy.mode,
          frameUrl: pageUrl,
        });
        await waitAfterAction(ctx, pageUrl, pagesBefore, { waitMs: 1500 });
        continue;
      }
      if (buy.found) {
        log.actions.push({
          at: nowIso(),
          action: 'click_buy_now_failed',
          text: buy.text,
          error: buy.error || 'click failed',
          frameUrl: pageUrl,
        });
      }
    }

    if (!addedToCart && !clickedAdd) {
      const pagesBefore = openPages(ctx).length;
      const add = await clickByText(page, ADD_TO_CART_PATTERNS, {
        exclude: ACTION_EXCLUDE_RE,
        excludeTexts: attemptedTexts,
        clickTimeoutMs: 2500,
      });
      if (add.found && add.clicked) {
        addedToCart = true;
        clickedAdd = true;
        attemptedTexts.add(add.text);
        log.actions.push({
          at: nowIso(),
          action: 'click_add_to_cart',
          text: add.text,
          tag: add.tag,
          pattern: add.patternLabel,
          mode: add.mode,
          frameUrl: pageUrl,
        });
        await waitAfterAction(ctx, pageUrl, pagesBefore, { waitMs: 1400 });
        continue;
      }
      if (add.found) {
        log.actions.push({
          at: nowIso(),
          action: 'click_add_to_cart_failed',
          text: add.text,
          error: add.error || 'click failed',
          frameUrl: pageUrl,
        });
      }
    }

    if (checkoutClicks < 2) {
      const pagesBefore = openPages(ctx).length;
      const checkout = await clickByText(page, CHECKOUT_PATTERNS, {
        exclude: ACTION_EXCLUDE_RE,
        excludeTexts: attemptedTexts,
        clickTimeoutMs: 2500,
      });
      if (checkout.found && checkout.clicked) {
        checkoutClicks += 1;
        attemptedTexts.add(checkout.text);
        log.actions.push({
          at: nowIso(),
          action: 'click_checkout',
          text: checkout.text,
          tag: checkout.tag,
          pattern: checkout.patternLabel,
          mode: checkout.mode,
          frameUrl: pageUrl,
        });
        await waitAfterAction(ctx, pageUrl, pagesBefore, { waitMs: 1500 });
        continue;
      }
      if (checkout.found) {
        log.actions.push({
          at: nowIso(),
          action: 'click_checkout_failed',
          text: checkout.text,
          error: checkout.error || 'click failed',
          frameUrl: pageUrl,
        });
      }
    }

    // A non-chrome Pay button always outranks a navigation/cart link, even on
    // custom checkout paths such as /checkout-v2. Once we have clicked a
    // checkout action, never navigate backwards via the cart link.
    if (cartClicks < 2 && checkoutClicks === 0 && !paymentLikeUrl) {
      const payBeforeCart = await clickByText(page, PAY_PATTERNS, {
        exclude: PAY_EXCLUDE_RE,
        dryRun: true,
        clickTimeoutMs: 1000,
      });
      if (payBeforeCart.found && !payBeforeCart.inChrome) {
        log.actions.push({
          at: nowIso(),
          action: 'pay_button_detected',
          text: payBeforeCart.text,
          tag: payBeforeCart.tag,
          pattern: payBeforeCart.patternLabel,
          frameUrl: pageUrl,
        });
        return { ready: true };
      }
      const pagesBefore = openPages(ctx).length;
      const cart = await clickByText(page, CART_LINK_PATTERNS, {
        exclude: ACTION_EXCLUDE_RE,
        excludeTexts: attemptedTexts,
        clickTimeoutMs: 2200,
      });
      if (cart.found && cart.clicked) {
        cartClicks += 1;
        attemptedTexts.add(cart.text);
        log.actions.push({
          at: nowIso(),
          action: 'click_cart_link',
          text: cart.text,
          tag: cart.tag,
          pattern: cart.patternLabel,
          mode: cart.mode,
          frameUrl: pageUrl,
        });
        await waitAfterAction(ctx, pageUrl, pagesBefore, { waitMs: 1200 });
        continue;
      }
    }

    const payDry = await clickByText(page, PAY_PATTERNS, {
      exclude: PAY_EXCLUDE_RE,
      dryRun: true,
      clickTimeoutMs: 1000,
    });
    if (payDry.found) {
      log.actions.push({
        at: nowIso(),
        action: 'pay_button_detected',
        text: payDry.text,
        tag: payDry.tag,
        pattern: payDry.patternLabel,
        frameUrl: pageUrl,
      });
      return { ready: true };
    }
    break;
  }
  return { ready: true };
}

async function waitForRazorpayOrLogin(ctx, timeoutMs) {
  const started = Date.now();
  let last = { detected: false, signal: null, frames: [] };
  while (Date.now() - started < timeoutMs) {
    const pages = openPages(ctx);
    last = await detectRazorpay(pages);
    if (last.detected) return { razorpay: last };
    if (Date.now() - started > 700) {
      const login = await detectLoginWall(pages);
      if (login.detected) return { login };
    }
    await sleep(280);
  }
  return { timeout: true, lastRazorpay: last };
}

/**
 * State 3: if Razorpay is not already open, click the merchant's payment
 * trigger and wait for a Razorpay frame/modal/script+modal. Returns
 * { razorpay } | { login } | { notFound, reason }.
 */
async function openRazorpay(ctx) {
  const { context, log, config } = ctx;
  let rzp = await detectRazorpay(context.pages());
  if (rzp.detected) {
    log.actions.push({ at: nowIso(), action: 'razorpay_already_open', signal: rzp.signal });
    return { razorpay: rzp };
  }
  const loginBefore = await detectLoginWall(context.pages());
  if (loginBefore.detected) return { login: loginBefore };

  let page = pickActivePage(ctx);
  let clicked = null;
  let clickResult = null;
  if (page) {
    // Razorpay Payment Pages require their own amount/email/phone/purpose
    // fields before the Pay button will create an order and open checkout.
    try {
      await fillPaymentPageForm({ getPages: () => openPages(ctx), billing: ctx.billing, log });
    } catch {
      /* best-effort; a normal checkout page may have none of these fields */
    }
    clickResult = await clickByText(page, PAY_PATTERNS, {
      exclude: PAY_EXCLUDE_RE,
      clickTimeoutMs: 3500,
    });
    if (clickResult.found && clickResult.clicked) {
      clicked = clickResult;
      log.actions.push({
        at: nowIso(),
        action: 'click_pay_entry',
        text: clickResult.text,
        tag: clickResult.tag,
        pattern: clickResult.patternLabel,
        mode: clickResult.mode,
        frameUrl: page.url(),
      });
    } else if (clickResult.found) {
      log.actions.push({
        at: nowIso(),
        action: 'click_pay_entry_failed',
        text: clickResult.text,
        error: clickResult.error || 'click failed',
        frameUrl: page.url(),
      });
    }
  }

  if (!clicked) {
    // Give a late-rendering Pay button or an auto-opening checkout a moment,
    // then try once more. This keeps RAZORPAY_NOT_FOUND fast for sites that
    // clearly have no payment surface.
    const quick = await waitForRazorpayOrLogin(ctx, Math.min(3000, config.razorpayWaitTimeoutMs));
    if (quick.razorpay) return { razorpay: quick.razorpay };
    if (quick.login) return { login: quick.login };
    page = pickActivePage(ctx);
    if (page) {
      clickResult = await clickByText(page, PAY_PATTERNS, {
        exclude: PAY_EXCLUDE_RE,
        clickTimeoutMs: 3000,
      });
      if (clickResult.found && clickResult.clicked) {
        clicked = clickResult;
        log.actions.push({
          at: nowIso(),
          action: 'click_pay_entry_retry',
          text: clickResult.text,
          tag: clickResult.tag,
          pattern: clickResult.patternLabel,
          mode: clickResult.mode,
          frameUrl: page.url(),
        });
      }
    }
  }

  if (!clicked) {
    let finalUrl = '';
    let title = '';
    try {
      finalUrl = page ? page.url() : '';
      title = page ? await page.title().catch(() => '') : '';
    } catch {
      /* ignore */
    }
    const reason = clickResult && clickResult.found
      ? `The payment button ("${clickResult.text}") could not be clicked.`
      : 'No Pay / Pay Now / Proceed to Payment / Place Order button was found.';
    return { notFound: true, reason, finalUrl, title };
  }

  const waited = await waitForRazorpayOrLogin(ctx, config.razorpayWaitTimeoutMs);
  if (waited.razorpay) return { razorpay: waited.razorpay };
  if (waited.login) return { login: waited.login };

  let finalUrl = '';
  let title = '';
  try {
    const active = pickActivePage(ctx);
    finalUrl = active ? active.url() : '';
    title = active ? await active.title().catch(() => '') : '';
  } catch {
    /* ignore */
  }
  return {
    notFound: true,
    reason: `Clicked "${clicked.text}" but no Razorpay iframe, modal, or checkout.js modal appeared within ${config.razorpayWaitTimeoutMs} ms.`,
    finalUrl,
    title,
    clicked: { text: clicked.text, tag: clicked.tag, pattern: clicked.patternLabel },
  };
}

function summarizeRazorpay(rzp) {
  return {
    detected: true,
    signal: rzp.signal || null,
    frames: rzp.frames || [],
    scriptLoaded: Boolean(rzp.scriptLoaded),
    globalRazorpay: Boolean(rzp.globalRazorpay),
  };
}

/* ------------------------------------------------------------------------- */
/* Flow                                                                      */
/* ------------------------------------------------------------------------- */

async function executeFlow(ctx) {
  const { site, config, log, card, billing } = ctx;

  // STATE 1 — ENTRY
  step(ctx, '1_ENTRY', { url: site.url, message: 'Navigating to merchant site' });
  try {
    await navigateEntry(ctx);
  } catch (err) {
    const message = cleanErrorMessage(err, card);
    log.entry = log.entry || {};
    log.entry.error = message;
    step(ctx, '1_ENTRY_FAILED', { error: message });
    return makeError('MANUAL_REQUIRED', `Target site could not be loaded: ${message}`, {
      error: `Navigation failed: ${message}`,
    });
  }
  await dismissOverlays(ctx.page, log, config);
  let login = await detectLoginWall(() => openPages(ctx));
  if (login.detected) {
    log.login = login;
    step(ctx, '1_LOGIN_REQUIRED', { url: login.url, evidence: login.evidence });
    return makeError('LOGIN_REQUIRED', `Login wall detected at ${login.url}: ${login.evidence}`);
  }

  // STATE 2 — REACH PRODUCT
  step(ctx, '2_REACH_PRODUCT', { url: ctx.page.url() });
  const reach = await reachCheckout(ctx);
  if (reach.login) {
    log.login = reach.login;
    step(ctx, '2_LOGIN_REQUIRED', { url: reach.login.url, evidence: reach.login.evidence });
    return makeError('LOGIN_REQUIRED', `Login wall detected at ${reach.login.url}: ${reach.login.evidence}`);
  }
  if (reach.razorpay) {
    log.razorpay = summarizeRazorpay(reach.razorpay);
    step(ctx, '2_RAZORPAY_DETECTED', { signal: log.razorpay.signal });
  }

  // STATE 3 — OPEN RAZORPAY
  step(ctx, '3_OPEN_RAZORPAY', { message: log.razorpay ? 'Razorpay already open' : 'Clicking payment trigger' });
  if (!log.razorpay) {
    const opened = await openRazorpay(ctx);
    if (opened.login) {
      log.login = opened.login;
      step(ctx, '3_LOGIN_REQUIRED', { url: opened.login.url, evidence: opened.login.evidence });
      return makeError('LOGIN_REQUIRED', `Login wall detected at ${opened.login.url}: ${opened.login.evidence}`);
    }
    if (opened.razorpay) {
      log.razorpay = summarizeRazorpay(opened.razorpay);
      step(ctx, '3_RAZORPAY_DETECTED', { signal: log.razorpay.signal });
    } else {
      log.razorpay = {
        detected: false,
        signal: null,
        reason: opened.reason || 'Razorpay checkout not detected',
        finalUrl: opened.finalUrl || '',
        title: opened.title || '',
        clicked: opened.clicked || null,
      };
      let currentUrl = opened.finalUrl || '';
      let title = opened.title || '';
      try {
        const active = pickActivePage(ctx);
        if (!currentUrl) currentUrl = active ? active.url() : '';
        if (!title) title = active ? await active.title().catch(() => '') : '';
      } catch {
        /* ignore */
      }
      step(ctx, '3_RAZORPAY_NOT_FOUND', { reason: opened.reason || null, finalUrl: currentUrl });
      const raw = `Razorpay checkout was not detected. ${opened.reason || ''} Final URL: ${currentUrl || 'unknown'}${title ? `; title: ${title}` : ''}`.trim();
      return makeError('RAZORPAY_NOT_FOUND', raw, { error: opened.reason || 'Razorpay checkout not detected' });
    }
  }

  // STATE 4 — FILL CARD
  step(ctx, '4_FILL_CARD', { signal: log.razorpay?.signal || null });
  const fill = await fillCard({
    getPages: () => openPages(ctx),
    card,
    billing,
    log,
    config,
  });
  ctx.matchedSelectors = fill.matchedSelectors || [];
  log.matchedSelectors = ctx.matchedSelectors;
  log.contact = fill.contact || null;
  log.saveCard = fill.saveCard || null;
  step(ctx, '4_FILL_CARD_DONE', {
    ok: fill.ok,
    cardFrameUrl: fill.cardFrameUrl || null,
    matchedSelectors: ctx.matchedSelectors.map((m) => ({ field: m.field, selector: m.selector })),
  });
  if (!fill.ok) {
    const reason = fill.errors.join(' ');
    return makeError('MANUAL_REQUIRED', `Card details could not be entered in the Razorpay checkout: ${reason}`, {
      error: reason,
    });
  }

  // STATE 5 — SUBMIT
  step(ctx, '5_SUBMIT', { preferredFrameUrl: fill.cardFrameUrl || null });
  const submit = await submitPayment({
    getPages: () => openPages(ctx),
    preferredFrameUrl: fill.cardFrameUrl,
    preferredFrameIsMain: fill.cardFrameIsMain,
    log,
    config,
  });
  if (!submit.ok) {
    return makeError('MANUAL_REQUIRED', `Payment could not be submitted: ${submit.error}`, {
      error: submit.error,
    });
  }
  step(ctx, '5_SUBMITTED', { button: submit.button?.text || null, frameUrl: submit.frameUrl || null });

  // STATE 6 — CAPTURE RESPONSE (includes OTP detection)
  step(ctx, '6_CAPTURE_RESPONSE', {
    timeoutMs: config.captureTimeoutMs,
    settleMs: config.responseSettleMs,
    pollMs: config.pollIntervalMs,
  });
  const capture = await captureResponse({
    getPages: () => openPages(ctx),
    collector: ctx.collector,
    recorder: ctx.recorder,
    config: {
      captureTimeoutMs: config.captureTimeoutMs,
      responseSettleMs: config.responseSettleMs,
      pollIntervalMs: config.pollIntervalMs,
    },
    log,
  });
  log.otp = capture.otpDetected
    ? { detected: true, evidence: capture.otpEvidence, frameUrl: capture.otpFrameUrl, inputDetected: true }
    : { detected: false };
  log.candidates = capture.candidates.slice(0, 300);
  log.candidateCount = capture.candidates.length;
  log.candidatesTruncated = capture.candidates.length > 300;

  if (capture.otpDetected) {
    const raw = capture.otpEvidence || 'OTP verification prompt detected; operator action required.';
    step(ctx, '6_OTP_REQUIRED', { evidence: raw, frameUrl: capture.otpFrameUrl });
    return makeError('OTP_REQUIRED', raw);
  }

  if (!capture.primary) {
    const raw = `TIMEOUT: No gateway response was captured within ${config.captureTimeoutMs} ms.${
      capture.inProgressOnly ? ' Only an in-progress message remained visible.' : ''
    }`;
    log.classification = {
      bucket: 'ERROR',
      subLabel: 'TIMEOUT',
      rawResponse: raw,
      matchedBucketAPatterns: [],
      matchedSubLabelPatterns: [],
      primaryReason: null,
      primarySource: null,
    };
    step(ctx, '7_CLASSIFY', {
      bucket: 'ERROR',
      subLabel: 'TIMEOUT',
      reason: capture.inProgressOnly ? 'only-in-progress-text' : 'no-response-captured',
    });
    return makeError('TIMEOUT', raw);
  }

  // STATE 7 — CLASSIFY
  const raw = capture.primary.text;
  const classification = classifyResponse(raw);
  // Structured Standard Checkout errors (payments/create/ajax) are stored as
  // the exact gateway JSON body so the UI can show the precise reason and
  // description; classification still uses the extracted description text.
  const evidenceRaw = capture.gatewayRawResponse || raw;
  const storedRaw = redactSensitiveText(evidenceRaw, card);
  log.classification = {
    bucket: classification.bucket,
    subLabel: classification.subLabel,
    rawResponse: storedRaw,
    matchedBucketAPatterns: classification.matchedBucketAPatterns,
    matchedSubLabelPatterns: classification.matchedSubLabelPatterns,
    primaryReason: capture.primaryReason,
    primarySource: capture.primarySource,
  };
  step(ctx, '7_CLASSIFY', {
    bucket: classification.bucket,
    subLabel: classification.subLabel,
    matchedBucketAPatterns: classification.matchedBucketAPatterns.map((m) => m.id),
    matchedSubLabelPatterns: classification.matchedSubLabelPatterns.map((m) => m.subLabel),
    primaryReason: capture.primaryReason,
    primarySource: capture.primarySource,
  });
  return {
    bucket: classification.bucket,
    subLabel: classification.subLabel,
    rawResponse: storedRaw,
    error: null,
  };
}

/* ------------------------------------------------------------------------- */
/* State 8 — evidence                                                         */
/* ------------------------------------------------------------------------- */

async function screenshotPage(page, absPath) {
  try {
    await page.screenshot({ path: absPath, fullPage: true, timeout: 15000, animations: 'disabled' });
    return { ok: true, fullPage: true };
  } catch (fullErr) {
    try {
      await page.screenshot({ path: absPath, fullPage: false, timeout: 8000, animations: 'disabled' });
      return { ok: true, fullPage: false, warning: cleanErrorMessage(fullErr, null).slice(0, 200) };
    } catch (err) {
      return { ok: false, error: cleanErrorMessage(err, null).slice(0, 300) };
    }
  }
}

async function screenshotCheckoutFrame(page, absPath) {
  let frames = [];
  try {
    frames = page.frames().filter((f) => f !== page.mainFrame());
  } catch {
    frames = [];
  }
  const ranked = frames
    .map((frame) => {
      let url = '';
      try {
        url = frame.url();
      } catch {
        url = '';
      }
      const score = isRazorpayFrameUrl(url) ? 0 : /checkout|payment|razorpay|otp|bank|3ds|auth/i.test(url) ? 1 : 2;
      return { frame, url, score };
    })
    .filter((entry) => entry.score < 2)
    .sort((a, b) => a.score - b.score);

  for (const entry of ranked.slice(0, 4)) {
    try {
      const handle = await entry.frame.frameElement();
      if (!handle) continue;
      await handle.screenshot({ path: absPath, timeout: 8000, animations: 'disabled' });
      return { ok: true, frameUrl: entry.url };
    } catch {
      /* try the next frame */
    }
  }
  try {
    const locator = page
      .locator('iframe.razorpay-checkout-frame, iframe[class*="razorpay" i], iframe[id*="razorpay" i], iframe[name*="razorpay" i]')
      .first();
    if (await locator.isVisible()) {
      await locator.screenshot({ path: absPath, timeout: 8000, animations: 'disabled' });
      return { ok: true, frameUrl: 'razorpay-iframe-element' };
    }
  } catch {
    /* no iframe screenshot available */
  }
  return { ok: false };
}

function pickEvidencePage(ctx, pages) {
  if (!pages.length) return null;
  let preferred = null;
  for (const page of pages) {
    let frames = [];
    try {
      frames = page.frames();
    } catch {
      frames = [];
    }
    if (frames.some((f) => isRazorpayFrameUrl(f.url()))) {
      preferred = page;
      break;
    }
  }
  if (!preferred) {
    for (const page of pages) {
      let frames = [];
      try {
        frames = page.frames();
      } catch {
        frames = [];
      }
      if (frames.some((f) => /checkout|payment|razorpay|otp|bank|3ds|auth/i.test(f.url()))) {
        preferred = page;
        break;
      }
    }
  }
  if (preferred) return preferred;
  if (ctx.page && pages.includes(ctx.page)) return ctx.page;
  return pages[pages.length - 1];
}

function deepRedact(value, card, depth = 0) {
  if (depth > 14) return value;
  if (typeof value === 'string') return redactSensitiveText(value, card);
  if (Array.isArray(value)) return value.map((item) => deepRedact(item, card, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = deepRedact(item, card, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Mask card data in the live page before any screenshot or DOM snapshot is
 * captured. Card inputs are masked with CSS text-security (so the values are
 * not rendered in pixels), and PAN/expiry/cardholder-name occurrences in
 * visible text and attributes are replaced. This runs only after response
 * capture is complete; the page is not used for further interaction.
 */
function maskSensitiveInFrame(args) {
  const { panDigits, panDisplay, expiry, expiryFour, cvv, name } = args;
  const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const cardFieldMetaRe =
    /card\.number|card_number|cardnumber|card-number|card\s*\[\s*(?:number|expiry|exp|name|cvv|cvc|cardholder)\s*\]|cc-number|cc-exp|cc-csc|cc-name|card\.expiry|card_expiry|card-expiry|card\.name|card_name|card-name|card\.cvv|card_cvv|card-cvv|cardholder|name\s*on\s*card|\bexpiry\b|\bexpiration\b|\bcvv\b|\bcvc\b|security[_\s-]?code/i;
  const sensitiveValues = new Set(
    [panDigits, panDisplay, expiry, expiryFour, cvv, name]
      .filter(Boolean)
      .map((value) => norm(value).toLowerCase())
  );
  const panPattern = panDigits
    ? new RegExp(panDigits.split('').join('[\\s.\\-_/]*'), 'gi')
    : null;
  const namePattern =
    name && name.length >= 3
      ? new RegExp(
          String(name)
            .trim()
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            .replace(/\s+/g, '\\s+'),
          'gi'
        )
      : null;
  const expiryPatterns = [];
  for (const value of [expiryFour, expiry]) {
    if (value && /^\d{2}\/\d{2,4}$/.test(value)) {
      expiryPatterns.push(new RegExp(`(?<!\\d)${value.replace('/', '\\/')}(?!\\d)`, 'g'));
    }
  }
  const cvvPattern = cvv && /^\d{3,4}$/.test(String(cvv)) ? new RegExp(`(?<!\\d)${cvv}(?!\\d)`, 'g') : null;
  const supportsTextSecurity =
    (window.CSS && typeof window.CSS.supports === 'function' &&
      (window.CSS.supports('-webkit-text-security', 'disc') || window.CSS.supports('text-security', 'disc'))) ||
    false;

  function redactValueText(input) {
    let text = String(input == null ? '' : input);
    if (panPattern) text = text.replace(panPattern, '[REDACTED_PAN]');
    if (namePattern) text = text.replace(namePattern, '[REDACTED_NAME]');
    for (const pattern of expiryPatterns) text = text.replace(pattern, '[REDACTED_EXPIRY]');
    return text;
  }

  // Traverse open shadow roots too. Playwright locators pierce open shadow DOM,
  // so card fields may live there even though they are invisible to a plain
  // document.querySelectorAll.
  const roots = [];
  function collectRoots(root) {
    if (!root || roots.length >= 100) return;
    roots.push(root);
    try {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) collectRoots(el.shadowRoot);
      }
    } catch {
      /* ignore shadow traversal errors */
    }
  }
  collectRoots(document);
  const inputs = [];
  for (const root of roots) {
    try {
      inputs.push(...Array.from(root.querySelectorAll('input, textarea')));
    } catch {
      /* ignore */
    }
  }
  const sensitiveForms = new Set();
  for (const el of inputs) {
    const value = String(el.value || '');
    const digits = value.replace(/\D/g, '');
    if (panDigits && digits.includes(panDigits)) {
      const form = el.closest('form');
      if (form) sensitiveForms.add(form);
    }
  }

  for (const el of inputs) {
    const labels = [];
    if (el.labels) {
      for (const label of el.labels) if (label && label.innerText) labels.push(label.innerText);
    }
    const closestLabel = el.closest('label');
    if (closestLabel && closestLabel.innerText) labels.push(closestLabel.innerText);
    const meta = norm(
      `${el.getAttribute('name') || ''} ${el.id || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('autocomplete') || ''} ${el.getAttribute('aria-label') || ''} ${labels.join(' ')}`
    );
    const value = String(el.value || '');
    const digits = value.replace(/\D/g, '');
    const form = el.closest('form');
    const sensitiveForm = Boolean(form && sensitiveForms.has(form));
    const isCardField = cardFieldMetaRe.test(meta);
    const panHit = Boolean(panDigits && digits.includes(panDigits));
    // A custom/inline Razorpay checkout in the main document: mask every input
    // inside the gateway surface (contact fields included) to be safe.
    let inRazorpaySurface = false;
    try {
      inRazorpaySurface = Boolean(
        el.closest(
          '.razorpay-container, .razorpay-checkout-frame, #razorpay-checkout, [data-razorpay-checkout], [class*="razorpay-checkout" i], [id*="razorpay-checkout" i], [class*="razorpay-container" i], [data-testid*="razorpay" i]'
        )
      );
    } catch {
      inRazorpaySurface = false;
    }
    if (!isCardField && !panHit && !sensitiveForm && !inRazorpaySurface) continue;

    el.style.setProperty('-webkit-text-security', 'disc', 'important');
    el.style.setProperty('text-security', 'disc', 'important');
    if (!supportsTextSecurity) el.style.setProperty('filter', 'blur(5px)', 'important');
    el.setAttribute('data-rzp-masked', '1');

    for (const attr of Array.from(el.attributes)) {
      const raw = String(attr.value == null ? '' : attr.value);
      if (!raw) continue;
      const lower = norm(raw).toLowerCase();
      const attrDigits = raw.replace(/\D/g, '');
      const sensitive =
        attr.name === 'value' ||
        (panDigits && attrDigits.includes(panDigits)) ||
        sensitiveValues.has(lower);
      if (sensitive) {
        if (attr.name === 'value') el.setAttribute('value', '');
        else el.setAttribute(attr.name, '[REDACTED]');
      }
    }
    if (el.tagName === 'TEXTAREA' && el.value) {
      el.value = redactValueText(el.value);
    }
  }

  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  for (const root of roots) {
    let walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    } catch {
      continue;
    }
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (parent && skipTags.has(parent.tagName)) continue;
      let text = String(node.nodeValue || '');
      const before = text;
      if (panPattern) text = text.replace(panPattern, '[REDACTED_PAN]');
      if (namePattern) text = text.replace(namePattern, '[REDACTED_NAME]');
      for (const pattern of expiryPatterns) text = text.replace(pattern, '[REDACTED_EXPIRY]');
      if (cvvPattern && parent) {
        const cardContext = parent.closest(
          '[class*="cvv" i], [id*="cvv" i], [data-testid*="cvv" i], [class*="cvc" i], [id*="cvc" i], [name*="cvv" i], [name*="cvc" i]'
        );
        if (cardContext) text = text.replace(cvvPattern, '[REDACTED_CVV]');
      }
      if (text !== before) node.nodeValue = text;
    }
  }
}

async function maskSensitiveEvidence(ctx, pages, evidencePage) {
  const card = ctx.card || {};
  const panDigits = String(card.number || '').replace(/\D/g, '');
  const args = {
    panDigits,
    panDisplay: card.number || panDigits,
    expiry: card.expiry || '',
    expiryFour: card.expiryFour || '',
    cvv: String(card.cvv || ''),
    name: card.name || '',
  };
  const seen = new Set();
  let failures = 0;
  let evidenceFailures = 0;
  for (const page of pages || []) {
    if (!page || page.isClosed()) continue;
    let frames = [];
    try {
      frames = page.frames();
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      if (seen.has(frame)) continue;
      seen.add(frame);
      try {
        await frame.evaluate(maskSensitiveInFrame, args);
      } catch {
        failures += 1;
        if (evidencePage && page === evidencePage) evidenceFailures += 1;
      }
    }
  }
  // Fail closed for visual/DOM evidence: if any frame of the evidence page
  // could not be masked, screenshots and DOM are skipped rather than risking a
  // readable card value in pixels.
  return { ok: evidenceFailures === 0, failures, evidenceFailures };
}

async function finalizeEvidence(ctx, outcome) {
  const { log, card, relDir, absDir } = ctx;
  const artifacts = {
    screenshotPath: null,
    checkoutScreenshotPath: null,
    logPath: null,
    domSnapshotPath: null,
  };
  log.artifacts = artifacts;
  let finalRaw = '';
  let finalError = null;

  try {
    const pages = openPages(ctx);
    const evidencePage = pickEvidencePage(ctx, pages);
    if (ctx.session && evidencePage) {
      // Mask card inputs / PAN / cardholder name before any pixels or DOM are
      // written. The card form is never rendered with readable card data.
      let maskOk = true;
      try {
        const maskResult = await maskSensitiveEvidence(ctx, pages, evidencePage);
        log.artifacts.masking = maskResult;
        maskOk = maskResult.ok;
        if (!maskOk) {
          log.artifacts.maskError = `Card-field masking failed on the evidence page (${maskResult.evidenceFailures} frame(s)); visual and DOM evidence were not saved.`;
        }
      } catch (err) {
        maskOk = false;
        log.artifacts.maskError = cleanErrorMessage(err, card).slice(0, 300);
      }
      // Full-page screenshot of the most relevant page.
      if (maskOk) {
        const shot = await screenshotPage(evidencePage, path.join(absDir, 'screenshot.png'));
        if (shot.ok) {
          artifacts.screenshotPath = `${relDir}/screenshot.png`;
          log.artifacts.screenshot = { path: artifacts.screenshotPath, fullPage: shot.fullPage, warning: shot.warning || null };
        } else {
          log.artifacts.screenshotError = shot.error || 'screenshot failed';
        }
      }

      // Razorpay iframe screenshot when one is present.
      if (maskOk) {
        const frameShot = await screenshotCheckoutFrame(evidencePage, path.join(absDir, 'checkout.png'));
        if (frameShot.ok) {
          artifacts.checkoutScreenshotPath = `${relDir}/checkout.png`;
          log.artifacts.checkoutScreenshot = { path: artifacts.checkoutScreenshotPath, frameUrl: frameShot.frameUrl || null };
        }
      }

      // DOM snapshot for every ERROR result (login, OTP, no Razorpay, timeout,
      // manual review). This includes the "log DOM snapshot" requirement.
      if (outcome.bucket === 'ERROR' && maskOk) {
        try {
          let pageUrl = '';
          let title = '';
          try {
            pageUrl = evidencePage.url();
            title = await evidencePage.title().catch(() => '');
          } catch {
            /* ignore */
          }
          // Serialize the main document plus every iframe document (masked
          // above), so an OTP prompt or in-progress checkout screen inside the
          // Razorpay iframe is represented in the DOM evidence too.
          const frameParts = [];
          let frameCount = 0;
          let evidenceFrames = [];
          try {
            evidenceFrames = evidencePage.frames();
          } catch {
            evidenceFrames = [];
          }
          for (const frame of evidenceFrames) {
            let frameUrl = '';
            let content = null;
            try {
              frameUrl = frame.url();
              content = await frame.content();
            } catch {
              content = null;
            }
            if (!content) continue;
            const safeFrameUrl = redactSensitiveText(frameUrl || 'about:blank', card).replace(/--/g, '- -');
            frameParts.push(`<!-- RZP-AUDIT FRAME ${frameCount} :: ${safeFrameUrl} -->\n${content}`);
            frameCount += 1;
          }
          let html = frameParts.length
            ? frameParts.join('\n')
            : await evidencePage.content();
          html = redactSensitiveText(html, card);
          const truncated = html.length > 2000000;
          html = html.slice(0, 2000000);
          const domPath = path.join(absDir, 'dom-snapshot.html');
          await fsp.writeFile(domPath, html, 'utf8');
          let excerpt = '';
          try {
            excerpt = normalizeText(await evidencePage.locator('body').innerText({ timeout: 2500 }));
          } catch {
            excerpt = '';
          }
          artifacts.domSnapshotPath = `${relDir}/dom-snapshot.html`;
          log.domSnapshot = {
            url: pageUrl,
            title,
            path: artifacts.domSnapshotPath,
            bytes: Buffer.byteLength(html, 'utf8'),
            truncated,
            frames: frameCount,
            visibleTextExcerpt: redactSensitiveText(excerpt, card).slice(0, 4000),
          };
        } catch (err) {
          log.domSnapshotError = cleanErrorMessage(err, card).slice(0, 300);
        }
      }
      if (!maskOk) {
        log.artifacts.visualEvidenceSkipped = 'Screenshots and DOM snapshot were skipped because card-field masking did not complete for the evidence page.';
      }
    }
  } catch (err) {
    log.artifacts.evidenceError = cleanErrorMessage(err, card).slice(0, 300);
  } finally {
    // Snapshot frames/pages for the audit trail.
    try {
      const pages = openPages(ctx);
      log.frames = [];
      for (const page of pages) {
        let pageUrl = '';
        let title = '';
        try {
          pageUrl = page.url();
          title = await page.title().catch(() => '');
        } catch {
          /* ignore */
        }
        let frameUrls = [];
        try {
          frameUrls = page.frames().map((f) => {
            try {
              return f.url();
            } catch {
              return '';
            }
          });
        } catch {
          frameUrls = [];
        }
        log.frames.push({ url: pageUrl, title, frames: frameUrls });
      }
    } catch {
      /* ignore */
    }

    finalRaw = redactSensitiveText(String(outcome.rawResponse == null ? '' : outcome.rawResponse), card);
    finalError = outcome.error ? redactSensitiveText(String(outcome.error), card) : null;
    const networkTruncated = Boolean(ctx.recorder && ctx.recorder.truncated);
    log.networkCount = ctx.recorder ? ctx.recorder.entries.length : 0;
    log.networkTruncated = networkTruncated;
    log.networkLimit = ctx.recorder ? ctx.recorder.maxEntries : null;
    log.outcome = {
      bucket: outcome.bucket,
      subLabel: outcome.subLabel,
      rawResponse: finalRaw,
      error: finalError || null,
      otpDetected: Boolean(log.otp && log.otp.detected),
      timedOut: Boolean(log.capture && log.capture.timedOut),
      inProgressOnly: Boolean(log.capture && log.capture.inProgressOnly),
      primaryReason: log.capture ? log.capture.primaryReason : null,
      primarySource: log.capture ? log.capture.primarySource : null,
      networkTruncated,
    };
    log.finishedAt = nowIso();
    log.durationMs = Date.now() - ctx.started;
    artifacts.logPath = `${relDir}/session.json`;
    step(ctx, '8_EVIDENCE', {
      screenshot: Boolean(artifacts.screenshotPath),
      checkoutScreenshot: Boolean(artifacts.checkoutScreenshotPath),
      domSnapshot: Boolean(artifacts.domSnapshotPath),
    });

    try {
      const safeLog = deepRedact(log, card);
      await fsp.writeFile(path.join(absDir, 'session.json'), JSON.stringify(safeLog, null, 2), 'utf8');
    } catch (err) {
      artifacts.logPath = null;
      log.artifacts.logError = cleanErrorMessage(err, card).slice(0, 300);
    }

    if (ctx.session) {
      try {
        await ctx.sessionManager.closeSiteSession(ctx.session);
      } catch {
        /* ignore */
      }
      ctx.session = null;
    }
  }

  const allCandidates = ctx.collector.all();
  const maxCandidates = 300;
  const candidates = allCandidates.slice(0, maxCandidates).map((c) => ({
    text: c.text,
    origin: c.origin,
    source: c.source,
    container: Boolean(c.container),
    modal: Boolean(c.modal),
    razorpayFrame: Boolean(c.razorpayFrame),
    razorpaySurface: Boolean(c.razorpaySurface),
    blockKind: c.blockKind,
    frameUrl: c.frameUrl || null,
    pageUrl: c.pageUrl || null,
    at: c.at,
    ...(c.urlOutcome ? { urlOutcome: c.urlOutcome } : {}),
    ...(c.networkField ? { networkField: c.networkField } : {}),
  }));
  const matchedSelectors = (log.matchedSelectors || []).map((m) => ({
    field: m.field,
    selector: m.selector,
    frameUrl: m.frameUrl ? redactSensitiveText(m.frameUrl, card) : null,
  }));

  return {
    bucket: outcome.bucket,
    subLabel: outcome.subLabel,
    rawResponse: finalRaw,
    error: finalError || null,
    testedAt: nowIso(),
    durationMs: log.durationMs,
    screenshotPath: artifacts.screenshotPath,
    checkoutScreenshotPath: artifacts.checkoutScreenshotPath,
    logPath: artifacts.logPath,
    domSnapshotPath: artifacts.domSnapshotPath,
    matchedSelectors,
    responseCandidates: candidates,
    candidateCount: allCandidates.length,
    candidatesTruncated: allCandidates.length > maxCandidates,
  };
}

/* ------------------------------------------------------------------------- */
/* Public entry point                                                        */
/* ------------------------------------------------------------------------- */

async function runStateMachine(options) {
  const {
    runId,
    site,
    card,
    billing,
    config,
    sessionManager,
    artifactsRoot,
  } = options;
  const started = Date.now();
  const startedAt = nowIso();
  const relDir = `run-${runId}/site-${site.id}`;
  const absDir = path.join(artifactsRoot || config.artifactsDir, 'run-' + runId, 'site-' + site.id);
  const ctx = {
    runId,
    site,
    card,
    billing,
    config,
    sessionManager,
    artifactsRoot: artifactsRoot || config.artifactsDir,
    relDir,
    absDir,
    started,
    startedAt,
    page: null,
    session: null,
    context: null,
    recorder: null,
    collector: new CandidateCollector({ card }),
    matchedSelectors: [],
    hardFired: false,
    hardBudgetMs: siteBudgetMs(config),
    hardTimer: null,
  };
  ctx.log = createLog(ctx);

  let outcome;
  try {
    await fsp.mkdir(absDir, { recursive: true });
    step(ctx, '0_LOAD', {
      message: 'Creating fresh Chromium context',
      proxy: site.proxy ? 'configured' : 'none',
      userAgent: sessionManager.userAgent || null,
      viewport: { ...SESSION_VIEWPORT },
      locale: LOCALE,
      timezone: TIMEZONE,
    });
    ctx.session = await sessionManager.newSiteSession({ proxy: site.proxy || null });
    ctx.context = ctx.session.context;
    ctx.page = ctx.session.page;
    // Start the hard watchdog only once a context exists; closing it aborts any
    // stuck renderer call (busy-loop pages, hung evaluate/content).
    ctx.hardTimer = setTimeout(async () => {
      if (ctx.hardFired) return;
      ctx.hardFired = true;
      ctx.log.hardTimeout = {
        at: nowIso(),
        budgetMs: ctx.hardBudgetMs,
        message: 'Site became unresponsive; closing the browser context to abort the stuck operation.',
      };
      step(ctx, 'HARD_TIMEOUT_TRIGGERED', { budgetMs: ctx.hardBudgetMs });
      try {
        await Promise.race([sessionManager.closeSiteSession(ctx.session), sleep(1500)]);
      } catch {
        /* ignore */
      }
    }, ctx.hardBudgetMs);
    if (ctx.hardTimer && typeof ctx.hardTimer.unref === 'function') ctx.hardTimer.unref();
    ctx.log.context = {
      freshContext: true,
      userAgent: ctx.session.userAgent || null,
      browserVersion: ctx.session.browserVersion || null,
      viewport: { ...SESSION_VIEWPORT },
      locale: LOCALE,
      timezone: TIMEZONE,
      proxy: ctx.session.proxy || null,
      extraCookies: 'none (fresh context)',
    };
    ctx.recorder = new NetworkRecorder({
      context: ctx.context,
      log: ctx.log,
      collector: ctx.collector,
      card,
    });
    ctx.recorder.attach();
    attachDialogHandlers({ context: ctx.context, log: ctx.log, collector: ctx.collector, card });
    attachPageErrorHandlers(ctx.context, ctx.log, card);
    outcome = await executeFlow(ctx);
    if (ctx.hardFired) outcome = hardTimeoutOutcome(ctx, ctx.hardBudgetMs);
  } catch (err) {
    if (ctx.hardFired) {
      outcome = hardTimeoutOutcome(ctx, ctx.hardBudgetMs);
    } else {
      const message = cleanErrorMessage(err, card);
      ctx.log.error = {
        message,
        stack: err && err.stack ? redactSensitiveText(String(err.stack), card).slice(0, 2500) : null,
      };
      step(ctx, 'ERROR', { message });
      outcome = makeError('MANUAL_REQUIRED', `Harness error: ${message}`, { error: message });
    }
  }

  try {
    return await finalizeEvidence(ctx, outcome);
  } catch (err) {
    // Absolute last resort: close the context and return a usable error row.
    if (ctx.session) {
      try {
        await sessionManager.closeSiteSession(ctx.session);
      } catch {
        /* ignore */
      }
    }
    const message = cleanErrorMessage(err, card);
    return {
      bucket: 'ERROR',
      subLabel: 'MANUAL_REQUIRED',
      rawResponse: `Harness error while saving evidence: ${message}`,
      error: message,
      testedAt: nowIso(),
      durationMs: Date.now() - started,
      screenshotPath: null,
      checkoutScreenshotPath: null,
      logPath: null,
      domSnapshotPath: null,
      matchedSelectors: [],
      responseCandidates: [],
      candidateCount: 0,
      candidatesTruncated: false,
    };
  } finally {
    if (ctx.hardTimer) {
      clearTimeout(ctx.hardTimer);
      ctx.hardTimer = null;
    }
  }
}

module.exports = {
  runStateMachine,
  detectLoginWall,
  dismissOverlays,
  reachCheckout,
  openRazorpay,
  pickEvidencePage,
  finalizeEvidence,
  OVERLAY_EXCLUDE_RE,
};
