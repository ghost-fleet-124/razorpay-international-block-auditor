'use strict';

/**
 * Gateway response capture and network evidence.
 *
 * State 6 watches:
 *   - every Razorpay iframe's visible text,
 *   - toast / alert / error / success / modal containers on the merchant page,
 *   - native alert/confirm dialogs and URL changes to success/failure pages,
 *   - network responses from Razorpay hosts (as a secondary, exact fallback).
 *
 * The primary response is chosen as the longest visible candidate matching a
 * known gateway-response pattern, falling back to the first toast/modal text
 * and finally to URL / network evidence.
 *
 * State 5 OTP detection lives here too: any visible OTP input or OTP prompt
 * with a verification control immediately stops the run as OTP_REQUIRED. The
 * worker never fills or solves an OTP.
 */

const { sleep, normalizeText } = require('./dom');
const {
  OTP_INPUT_SELECTORS,
  OTP_PROMPT_RE,
  RESPONSE_CONTAINER_SELECTOR,
  RESPONSE_MODAL_SELECTOR,
  RESPONSE_HINT_SOURCE,
  RELAXED_RESPONSE_HINT_SOURCE,
  RAZORPAY_IFRAME_SELECTORS,
  RAZORPAY_MODAL_SELECTORS,
  RAZORPAY_SCRIPT_SELECTOR,
  isRazorpayHost,
  isRazorpayFrameUrl,
} = require('./selectors');
const {
  isBucketAResponse,
  isTerminalResponse,
  looksLikeGatewayResponse,
} = require('./classify');

const CVV_FIELD_RE =
  /((?:"|')?(?:cvv|cvc|cvv2|security[_-]?code|card[_-]?cvv)(?:"|')?\s*[:=]\s*["']?)(\d{3,4})(["']?)/gi;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Remove full PANs and inline CVV field values before anything is written to
 * the session log, SQLite, exports, or stdout. Raw responses remain verbatim
 * except for this safety redaction.
 */
function redactSensitiveText(text, card) {
  let output = String(text == null ? '' : text);
  if (!card) return output;
  if (card && card.number) {
    const digits = String(card.number).replace(/\D/g, '');
    if (digits.length >= 12) {
      // Accept common PAN renderings: plain, spaced, dashed, dotted, slashed
      // and underscored (e.g. 4111 1111 1111 1111 or 4111.1111.1111.1111).
      const panRe = new RegExp(digits.split('').join('[\\s.\\-_/]*'), 'g');
      output = output.replace(panRe, '[REDACTED_PAN]');
    }
  }
  if (card.expiryFour && /^\d{2}\/\d{4}$/.test(card.expiryFour)) {
    output = output.replace(new RegExp(`(?<!\\d)${escapeRegExp(card.expiryFour)}(?!\\d)`, 'g'), '[REDACTED_EXPIRY]');
  }
  if (card.expiry && /^\d{2}\/\d{2}$/.test(card.expiry)) {
    output = output.replace(new RegExp(`(?<!\\d)${escapeRegExp(card.expiry)}(?!\\d)`, 'g'), '[REDACTED_EXPIRY]');
  }
  if (card.name) {
    const name = String(card.name).trim();
    if (name.length >= 3) {
      const nameRe = new RegExp(escapeRegExp(name).replace(/\s+/g, '\\s+'), 'gi');
      output = output.replace(nameRe, '[REDACTED_NAME]');
    }
  }
  if (card.cvv) {
    const cvv = String(card.cvv).trim();
    if (/^\d{3,4}$/.test(cvv)) {
      // Mirrored/custom form attributes (e.g. value="123") that are not caught
      // by the key:value CVV pattern below.
      output = output.replace(
        new RegExp(`((?:data-)?value\\s*=\\s*["'])${cvv}(["'])`, 'gi'),
        '$1[REDACTED_CVV]$2'
      );
    }
  }
  output = output.replace(CVV_FIELD_RE, '$1[REDACTED_CVV]$3');
  output = output.replace(
    /\b(?:cvv|cvc|security\s*code)\b\s*[:#=-]?\s*(\d{3,4})\b/gi,
    (match, digits) => match.replace(digits, '[REDACTED_CVV]')
  );
  return output;
}

function isRazorpayNetworkUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    if (isRazorpayHost(parsed.hostname)) return true;
    // Local offline verification fixture (test/fixtures/mock-merchant.js).
    if (/(?:^|\/)mock-razorpay(?:\/|$)/i.test(parsed.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Pluggable candidate store shared by the visible-content scanner, dialog
 * handler and network recorder. Preserves first-seen order and deduplicates.
 */
class CandidateCollector {
  constructor(options = {}) {
    this.card = options.card || null;
    this.maxItems = options.maxItems || 600;
    this.items = [];
    this.seen = new Map();
  }

  sanitize(text) {
    return redactSensitiveText(normalizeText(text), this.card);
  }

  add(candidate) {
    if (!candidate) return null;
    const text = this.sanitize(candidate.text);
    if (!text || text.length < 2 || text.length > 4000) return null;
    const origin = candidate.origin || 'visible';
    const source = this.sanitize(candidate.source || origin);
    const key = `${origin}|${source}|${text}`;
    if (this.seen.has(key)) return this.seen.get(key);
    if (this.items.length >= this.maxItems) return null;
    const item = {
      text,
      origin,
      source,
      container: Boolean(candidate.container),
      modal: Boolean(candidate.modal),
      razorpayFrame: Boolean(candidate.razorpayFrame),
      razorpaySurface: Boolean(candidate.razorpaySurface),
      urlOutcome: candidate.urlOutcome || null,
      blockKind: candidate.blockKind || origin,
      frameUrl: candidate.frameUrl ? this.sanitize(candidate.frameUrl) : null,
      pageUrl: candidate.pageUrl ? this.sanitize(candidate.pageUrl) : null,
      at: candidate.at || new Date().toISOString(),
      ...(candidate.extra || {}),
    };
    this.items.push(item);
    this.seen.set(key, item);
    return item;
  }

  all() {
    return this.items.slice();
  }

  visible() {
    return this.items.filter((c) => c.origin === 'visible' || c.origin === 'dialog');
  }

  network() {
    return this.items.filter((c) => c.origin === 'network');
  }
}

/**
 * Detect a success/failure result URL. Only final path tokens or explicit
 * payment status query flags count, so marketing URLs such as
 * /customer-success-stories do not become false outcome evidence.
 */
function detectUrlOutcome(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(String(rawUrl));
    const segments = decodeURIComponent(parsed.pathname || '')
      .toLowerCase()
      .split('/')
      .filter(Boolean);
    const last = segments[segments.length - 1] || '';
    const prev = segments[segments.length - 2] || '';
    const successToken = /^(?:success|successful|successfully|thank[-_]?you|thankyou|confirmation|confirmed|complete|completed|done)$/;
    const failureToken = /^(?:failure|failed|decline|declined|error|cancelled|canceled|cancel|aborted)$/;
    if (failureToken.test(last)) return 'failure';
    if (successToken.test(last)) {
      if (last === 'confirmed' && !/(?:order|payment|booking|transaction|purchase)/.test(prev)) return null;
      return 'success';
    }
    const outcomeSegment = /^(?:(?:order|payment|checkout|transaction|purchase)[-_]?(?:success|successful|complete|completed|confirmed|done)|(?:order|payment|checkout|transaction|purchase)[-_]?(?:failed|failure|declined|error|cancelled|canceled|aborted))$/;
    if (outcomeSegment.test(last)) return /failed|failure|declined|error|cancelled|canceled|aborted/.test(last) ? 'failure' : 'success';

    const pathLooksPayment = /(?:payment|checkout|order|transaction|status|result|return|callback)/i.test(parsed.pathname || '');
    if (pathLooksPayment) {
      for (const key of ['status', 'result', 'outcome', 'payment_status', 'paymentStatus']) {
        const value = (parsed.searchParams.get(key) || '').toLowerCase();
        if (!value) continue;
        if (/^(?:success|successful|paid|captured|completed|complete|ok)$/.test(value)) return 'success';
        if (/^(?:fail|failed|failure|declined|error|cancelled|canceled|aborted)$/.test(value)) return 'failure';
      }
    }
    return null;
  } catch {
    return null;
  }
}

function isInProgressOnly(text) {
  const value = normalizeText(text);
  if (!value) return false;
  if (isBucketAResponse(value) || isTerminalResponse(value)) return false;
  if (/\b3d\s*secure|\b3ds\b|\botp\b|one[-\s]?time|verification|authenticat/i.test(value)) return false;
  return /\b(?:processing|please\s+wait|loading|connecting|redirecting|do\s+not\s+(?:close|refresh)|do\s+not\s+press|initializing|fetching|opening|waiting\s+for\s+(?:the\s+)?(?:bank|payment|gateway)|submitting)\b/i.test(
    value
  );
}

/* ------------------------------------------------------------------------- */
/* In-page extraction                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Runs inside each frame. Returns visible response-like text blocks, response
 * containers, modals and headings. Kept self-contained because it is
 * serialized by Playwright.
 */
function extractResponseBlocksInFrame(args) {
  const { containerSelector, modalSelector, hintSource, relaxedHintSource, relaxed, maxBlocks } = args;
  const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const baseHintRe = new RegExp(hintSource, 'i');
  const hintRe = relaxed ? new RegExp(`(?:${hintSource})|(?:${relaxedHintSource})`, 'i') : baseHintRe;
  const skipTags = new Set([
    'HTML',
    'BODY',
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'SVG',
    'PATH',
    'HEAD',
    'META',
    'LINK',
    'BR',
    'HR',
    'IMG',
    'VIDEO',
    'AUDIO',
    'CANVAS',
  ]);

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (Number(style.opacity) === 0) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      } catch {
        /* ignore */
      }
    }
    return true;
  }

  // Site chrome (header/nav/footer) is marketing/navigation copy, not a
  // gateway response. Excluding it prevents a footer such as "We accept
  // international cards" from being mistaken for an international-block error.
  function inSiteChrome(el) {
    try {
      return Boolean(el.closest('header, nav, footer'));
    } catch {
      return false;
    }
  }

  // Inline/custom Razorpay-style checkout rendered in the main document (as
  // opposed to the standard cross-origin iframe). Text inside this surface is
  // gateway output, not merchant marketing copy.
  const razorpaySurfaceSelector =
    '.razorpay-container, .razorpay-checkout-frame, #razorpay-checkout, [data-razorpay-checkout], [class*="razorpay-checkout" i], [id*="razorpay-checkout" i], [class*="razorpay-container" i], [data-testid*="razorpay" i]';
  function inRazorpaySurface(el) {
    try {
      return Boolean(el.closest(razorpaySurfaceSelector));
    } catch {
      return false;
    }
  }

  // Resolve real response containers/modals only. Generic wrappers such as
  // body.modal-open (added by many checkout overlays) and page-wide layout divs
  // must not mark every page text node as a modal/container candidate.
  function closestRealContainer(el) {
    let node = el;
    while (node && node !== document.body && node !== document.documentElement) {
      try {
        if (node.matches && node.matches(containerSelector)) {
          if (/(?:^|\s)modal-open(?:\s|$)/i.test(typeof node.className === 'string' ? node.className : '')) return null;
          if (node.querySelector('header, nav, footer')) return null;
          return node;
        }
      } catch {
        /* ignore invalid selector matches */
      }
      node = node.parentElement;
    }
    return null;
  }

  function closestRealModal(el) {
    let node = el;
    while (node && node !== document.body && node !== document.documentElement) {
      try {
        if (node.matches && node.matches(modalSelector)) {
          if (/(?:^|\s)modal-open(?:\s|$)/i.test(typeof node.className === 'string' ? node.className : '')) return null;
          if (node.querySelector('header, nav, footer')) return null;
          return node;
        }
      } catch {
        /* ignore invalid selector matches */
      }
      node = node.parentElement;
    }
    return null;
  }

  const blocks = [];
  const seen = new Set();
  function add(text, blockKind, extra) {
    const value = norm(text);
    if (!value || value.length < 3 || value.length > 2000) return;
    if (seen.has(value) || blocks.length >= maxBlocks) return;
    seen.add(value);
    blocks.push({ text: value, blockKind, ...extra });
  }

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

  // 1. Response containers (toasts, alerts, error/success blocks). Added first
  //    so "first toast/modal text" fallback follows DOM order.
  for (const root of roots) {
    let containers = [];
    try {
      containers = Array.from(root.querySelectorAll(containerSelector));
    } catch {
      containers = [];
    }
    for (const el of containers) {
      if (el === document.body || el === document.documentElement) continue;
      if (!isVisible(el)) continue;
      if (inSiteChrome(el)) continue;
      if (el.querySelector('header, nav, footer')) continue;
      const text = norm(el.innerText);
      if (text.length >= 3 && text.length <= 2000) {
        add(text, 'container', { container: true, modal: false, razorpaySurface: inRazorpaySurface(el) });
      }
    }
  }

  // 2. Modal/dialog text (fallback tier; primary selection promotes it only if
  //    it matches a known gateway response pattern).
  for (const root of roots) {
    let modals = [];
    try {
      modals = Array.from(root.querySelectorAll(modalSelector));
    } catch {
      modals = [];
    }
    for (const el of modals) {
      if (el === document.body || el === document.documentElement) continue;
      if (!isVisible(el)) continue;
      if (inSiteChrome(el)) continue;
      // A page-wide wrapper (e.g. body.modal-open or a layout div) is not a
      // modal; ignore wrappers that contain the site's own chrome.
      if (el.querySelector('header, nav, footer')) continue;
      if (/(?:^|\s)modal-open(?:\s|$)/i.test(typeof el.className === 'string' ? el.className : '')) continue;
      const text = norm(el.innerText);
      if (text.length >= 3 && text.length <= 1500) {
        add(text, 'modal', { container: false, modal: true, razorpaySurface: inRazorpaySurface(el) });
      }
    }
  }

  // 3. Visible text nodes that contain a response hint. The node's rendered
  //    block (and its immediate parent) are recorded so phrases split across
  //    inline elements are captured intact.
  for (const root of roots) {
    let walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    } catch {
      continue;
    }
    let node;
    while ((node = walker.nextNode())) {
      const raw = norm(node.nodeValue);
      if (!raw || raw.length < 3 || raw.length > 500) continue;
      if (!hintRe.test(raw)) continue;
      const el = node.parentElement;
      if (!el || skipTags.has(el.tagName) || !isVisible(el)) continue;
      if (inSiteChrome(el)) continue;
      let block = norm(el.innerText);
      if (!block || block.length < 3) block = raw;
      if (block.length > 1600) block = raw;
      const inContainer = Boolean(closestRealContainer(el));
      const inModal = Boolean(closestRealModal(el));
      add(block, 'text', { container: inContainer, modal: inModal, razorpaySurface: inRazorpaySurface(el) });
      const parent = el.parentElement;
      if (parent && parent !== document.body && parent !== document.documentElement) {
        const parentText = norm(parent.innerText);
        if (parentText && parentText.length > block.length && parentText.length <= 1600) {
          add(parentText, 'text', {
            container: Boolean(closestRealContainer(parent)),
            modal: Boolean(closestRealModal(parent)),
            razorpaySurface: inRazorpaySurface(parent),
          });
        }
      }
    }
  }

  // 4. Headings are a key signal after success/failure redirects. On relaxed
  //    pages (Razorpay frames or outcome-looking URLs) short headings are kept
  //    even without a hint, so "Thank you" is never missed.
  for (const root of roots) {
    let headings = [];
    try {
      headings = Array.from(root.querySelectorAll('h1, h2, h3, [role="heading"]'));
    } catch {
      headings = [];
    }
    for (const el of headings) {
      if (!isVisible(el)) continue;
      if (inSiteChrome(el)) continue;
      const text = norm(el.innerText);
      if (text.length < 3 || text.length > 500) continue;
      if (!hintRe.test(text) && !(relaxed && text.length <= 80)) continue;
      add(text, 'heading', {
        container: Boolean(closestRealContainer(el)),
        modal: Boolean(closestRealModal(el)),
        razorpaySurface: inRazorpaySurface(el),
      });
    }
  }

  return blocks;
}

function pageList(getPages) {
  let pages = [];
  try {
    pages = typeof getPages === 'function' ? getPages() : getPages;
  } catch {
    pages = [];
  }
  return (pages || []).filter((p) => p && !p.isClosed());
}

async function collectVisibleCandidates(getPages, collector) {
  const pages = pageList(getPages);
  const seenFrames = new Set();
  for (const page of pages) {
    let pageUrl = '';
    try {
      pageUrl = page.url();
    } catch {
      pageUrl = '';
    }
    let frames = [];
    try {
      frames = page.frames();
    } catch {
      continue;
    }
    const pageOutcome = detectUrlOutcome(pageUrl);
    for (const frame of frames) {
      if (seenFrames.has(frame)) continue;
      seenFrames.add(frame);
      let frameUrl = '';
      try {
        frameUrl = frame.url();
      } catch {
        frameUrl = '';
      }
      if (!frameUrl || frameUrl.startsWith('devtools://')) continue;
      let isMain = false;
      try {
        isMain = frame === page.mainFrame();
      } catch {
        isMain = false;
      }
      const isRazorpay = isRazorpayFrameUrl(frameUrl);
      const frameOutcome = detectUrlOutcome(frameUrl) || pageOutcome;
      const relaxed = isRazorpay || Boolean(frameOutcome);
      let blocks = [];
      try {
        blocks = await frame.evaluate(extractResponseBlocksInFrame, {
          containerSelector: RESPONSE_CONTAINER_SELECTOR,
          modalSelector: RESPONSE_MODAL_SELECTOR,
          hintSource: RESPONSE_HINT_SOURCE,
          relaxedHintSource: RELAXED_RESPONSE_HINT_SOURCE,
          relaxed,
          maxBlocks: 100,
        });
      } catch {
        continue;
      }
      for (const block of blocks || []) {
        collector.add({
          text: block.text,
          origin: 'visible',
          source: `${isRazorpay ? 'razorpay-frame' : isMain ? 'page' : 'iframe'}:${frameUrl || 'about:blank'}`,
          container: block.container,
          modal: block.modal,
          razorpayFrame: isRazorpay,
          razorpaySurface: Boolean(block.razorpaySurface),
          urlOutcome: frameOutcome || null,
          blockKind: block.blockKind,
          frameUrl,
          pageUrl,
          at: new Date().toISOString(),
        });
      }
    }
  }
  return collector.all();
}

function addUrlCandidates(getPages, collector) {
  const pages = pageList(getPages);
  for (const page of pages) {
    let url = '';
    try {
      url = page.url();
    } catch {
      url = '';
    }
    if (!url || url === 'about:blank') continue;
    const outcome = detectUrlOutcome(url);
    if (!outcome) continue;
    collector.add({
      text: url,
      origin: 'url',
      source: 'url',
      container: false,
      modal: false,
      blockKind: 'url',
      pageUrl: url,
      at: new Date().toISOString(),
      extra: { urlOutcome: outcome },
    });
  }
}

/* ------------------------------------------------------------------------- */
/* Razorpay + OTP detection                                                  */
/* ------------------------------------------------------------------------- */

/**
 * A Razorpay-hosted frame is only an open checkout when it is actually a
 * visible checkout surface. Payment Pages (pages.razorpay.com) are themselves
 * Razorpay-hosted and preload a hidden `api.razorpay.com/v1/checkout/public`
 * iframe; treating either as "checkout already open" makes the state machine
 * skip the Pay click and fail with "card number input was not found".
 */
async function razorpayFrameLooksActive(frame, isMain) {
  try {
    const handle = await frame.frameElement().catch(() => null);
    if (handle) {
      const visible = await handle.isVisible().catch(() => false);
      if (!visible) return false;
      const box = await handle.boundingBox().catch(() => null);
      if (!box || box.width < 40 || box.height < 30) return false;
    }
  } catch {
    return false;
  }
  try {
    const info = await frame.evaluate(() => {
      const visible = (el) => {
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
      };
      const controls = Array.from(
        document.querySelectorAll('input, button, select, textarea, [role="button"], [role="tab"]')
      ).filter(visible);
      const text = (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim();
      const cardInputs = controls.filter((el) => {
        if (el.tagName !== 'INPUT') return false;
        const meta = [
          el.getAttribute('name'),
          el.id,
          el.getAttribute('placeholder'),
          el.getAttribute('aria-label'),
          el.getAttribute('autocomplete'),
        ]
          .filter(Boolean)
          .join(' ');
        return /card|cvv|cvc|security\s*code|cc-(?:number|exp|name|csc)|expiry/i.test(meta);
      }).length;
      const hasPaymentUi =
        /payment\s+options|contact\s+details|saved\s+cards|add\s+a\s+new\s+card|enter\s+card|card\s+number|upi\s+qr|net\s*banking|netbanking/i.test(
          text
        );
      const hasMethodTab =
        controls.some((el) => /^(?:cards?|upi|wallet|net\s*banking|netbanking|pay\s+later)$/i.test((el.innerText || '').trim())) ||
        Boolean(document.querySelector('[data-testid="card"], [data-testid*="payment-method" i]'));
      return { controls: controls.length, cardInputs, hasPaymentUi, hasMethodTab };
    });
    return info.cardInputs > 0 || info.hasPaymentUi || info.hasMethodTab;
  } catch {
    return false;
  }
}

async function detectRazorpay(getPages) {
  const pages = pageList(getPages);
  const result = { detected: false, signal: null, frames: [], scriptLoaded: false, globalRazorpay: false };

  for (const page of pages) {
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
      if (isRazorpayFrameUrl(url)) {
        let isMain = false;
        try {
          isMain = frame === page.mainFrame();
        } catch {
          isMain = false;
        }
        if (!(await razorpayFrameLooksActive(frame, isMain))) continue;
        let pageUrl = '';
        try {
          pageUrl = page.url();
        } catch {
          pageUrl = '';
        }
        result.frames.push({ url, pageUrl });
        if (!result.detected) {
          result.detected = true;
          result.signal = `frame:${url}`;
        }
      }
    }
    if (result.detected) return result;
  }

  // No Razorpay-host frame yet: look for a Razorpay-styled iframe/modal in the
  // DOM (embedded checkouts, local verification fixtures, custom wrappers) and
  // for the checkout.js script.
  for (const page of pages) {
    let dom;
    try {
      dom = await page.evaluate(
        ({ iframeSelectors, modalSelectors, scriptSelector }) => {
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
          const describe = (el) => {
            const id = el.id ? `#${el.id}` : '';
            const cls = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}` : '';
            return `${el.tagName.toLowerCase()}${id}${cls}`.slice(0, 180);
          };

          let iframeHits = [];
          try {
            iframeHits = Array.from(document.querySelectorAll(iframeSelectors.join(', ')));
          } catch {
            iframeHits = [];
          }
          for (const el of iframeHits) {
            if (!isVisible(el)) continue;
            const src = el.getAttribute('src') || '';
            const cls = typeof el.className === 'string' ? el.className : '';
            if (/razorpay/i.test(`${src} ${cls} ${el.id || ''}`)) {
              return { type: 'iframe', detail: describe(el), src: src.slice(0, 240) };
            }
          }

          let modalHits = [];
          try {
            modalHits = Array.from(document.querySelectorAll(modalSelectors.join(', ')));
          } catch {
            modalHits = [];
          }
          for (const el of modalHits) {
            if (!isVisible(el)) continue;
            const classId = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
            if (!/razorpay/i.test(classId)) continue;
            const rect = el.getBoundingClientRect();
            const hasFrame = Boolean(el.querySelector('iframe'));
            const hasControl = Boolean(el.querySelector('button, input, [role="button"], [role="tab"]'));
            const looksLikeOverlay = /container|checkout|modal|overlay|frame/i.test(classId) || (rect.width >= 260 && rect.height >= 120);
            if (hasFrame || hasControl || looksLikeOverlay) {
              return { type: 'modal', detail: describe(el) };
            }
          }

          const script = document.querySelector(scriptSelector);
          return {
            type: null,
            scriptLoaded: Boolean(script),
            globalRazorpay: typeof window.Razorpay !== 'undefined',
          };
        },
        {
          iframeSelectors: RAZORPAY_IFRAME_SELECTORS,
          modalSelectors: RAZORPAY_MODAL_SELECTORS,
          scriptSelector: RAZORPAY_SCRIPT_SELECTOR,
        }
      );
    } catch {
      continue;
    }
    if (!dom) continue;
    if (dom.type === 'iframe') {
      result.detected = true;
      result.signal = `dom-iframe:${dom.detail}`;
      result.dom = dom;
      return result;
    }
    if (dom.type === 'modal') {
      result.detected = true;
      result.signal = `dom-modal:${dom.detail}`;
      result.dom = dom;
      return result;
    }
    result.scriptLoaded = result.scriptLoaded || Boolean(dom.scriptLoaded);
    result.globalRazorpay = result.globalRazorpay || Boolean(dom.globalRazorpay);
  }
  return result;
}

async function waitForRazorpay(getPages, timeoutMs, pollMs = 300) {
  const started = Date.now();
  let last = { detected: false, signal: null, frames: [] };
  while (Date.now() - started < timeoutMs) {
    last = await detectRazorpay(getPages);
    if (last.detected) return last;
    await sleep(pollMs);
  }
  return last;
}

function otpProbeInFrame(args) {
  const { inputSelectors, promptSource } = args;
  const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const promptRe = new RegExp(promptSource, 'i');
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
  const bodyText = norm(document.body ? document.body.innerText : '').slice(0, 8000);
  const promptMatch = bodyText.match(promptRe);
  const prompt = promptMatch ? promptMatch[0] : '';

  let inputs = [];
  try {
    inputs = Array.from(document.querySelectorAll('input')).filter(isVisible);
  } catch {
    inputs = [];
  }
  const otpMetaRe = /one[-\s]?time|otp|verification.?code|auth(?:entication)?[_\s-]?code/i;
  const explicit = [];
  for (const el of inputs) {
    const meta = `${el.getAttribute('name') || ''} ${el.id || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('autocomplete') || ''}`;
    if (/^one-time-code$/i.test(el.getAttribute('autocomplete') || '') || otpMetaRe.test(meta)) {
      explicit.push(el);
      continue;
    }
    if (!promptMatch) continue;
    if (['hidden', 'checkbox', 'radio', 'submit', 'button', 'file', 'email'].includes((el.getAttribute('type') || 'text').toLowerCase())) continue;
    if (el.type === 'password') {
      explicit.push(el);
      continue;
    }
    const numericish = el.inputMode === 'numeric' || ['tel', 'number', 'text'].includes(el.type);
    if (!numericish) continue;
    const form = el.closest('form, [role="dialog"], [class*="otp" i], [class*="auth" i], [class*="verif" i]');
    if ((el.maxLength > 0 && el.maxLength <= 8) || (form && promptRe.test(norm(form.innerText)))) {
      explicit.push(el);
    }
  }

  let buttons = [];
  try {
    buttons = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')).filter(isVisible);
  } catch {
    buttons = [];
  }
  const verifyButtons = buttons.filter((el) =>
    /verify|submit|confirm|authenticate|continue|proceed|validate/i.test(
      norm(el.innerText || el.value || el.getAttribute('aria-label') || '')
    )
  );

  let detected = false;
  if (explicit.length) detected = true;
  else if (promptMatch && verifyButtons.length) detected = true;
  if (!detected) return { detected: false };

  let evidence = '';
  if (promptMatch) {
    const index = bodyText.toLowerCase().indexOf(prompt.toLowerCase());
    evidence = bodyText.slice(Math.max(0, index - 30), index + 260).trim();
  }
  if (!evidence && explicit.length) {
    const el = explicit[0];
    const label =
      (el.labels && el.labels[0] && el.labels[0].innerText) ||
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      '';
    evidence = norm(`OTP input detected${label ? `: ${label}` : ''}`);
  }
  if (!evidence) evidence = 'OTP verification prompt detected';
  return {
    detected: true,
    evidence: evidence.slice(0, 500),
    prompt: prompt.slice(0, 120),
    inputCount: explicit.length,
  };
}

/**
 * Look for an OTP input or an OTP prompt with a verification button on any
 * page/frame. Never reads or interacts with OTP values.
 */
async function detectOtp(getPages) {
  const pages = pageList(getPages);
  const seenFrames = new Set();
  for (const page of pages) {
    let pageUrl = '';
    try {
      pageUrl = page.url();
    } catch {
      pageUrl = '';
    }
    let frames = [];
    try {
      frames = page.frames();
    } catch {
      continue;
    }
    for (const frame of frames) {
      if (seenFrames.has(frame)) continue;
      seenFrames.add(frame);
      let frameUrl = '';
      try {
        frameUrl = frame.url();
      } catch {
        frameUrl = '';
      }
      if (!frameUrl || frameUrl.startsWith('devtools://')) continue;
      let probe;
      try {
        probe = await frame.evaluate(otpProbeInFrame, {
          inputSelectors: OTP_INPUT_SELECTORS,
          promptSource: OTP_PROMPT_RE.source,
        });
      } catch {
        continue;
      }
      if (probe && probe.detected) {
        return {
          detected: true,
          evidence: probe.evidence,
          prompt: probe.prompt,
          inputCount: probe.inputCount,
          frameUrl,
          pageUrl,
        };
      }
    }
  }
  return { detected: false };
}

/* ------------------------------------------------------------------------- */
/* Network evidence                                                          */
/* ------------------------------------------------------------------------- */

const RESPONSE_LEAF_KEYS = new Set([
  'description',
  'message',
  'reason',
  'failure_reason',
  'failurereason',
  'error_description',
  'errordescription',
  'error_message',
  'errormessage',
  'status_description',
  'statusdescription',
  'error',
]);

function extractNetworkCandidates(body, contentType, url, method) {
  const candidates = [];
  const add = (text, field) => {
    const value = normalizeText(text);
    if (!value || value.length < 2 || value.length > 700) return;
    if (/^[A-Za-z0-9_-]{28,}$/.test(value) && !/\s/.test(value)) return; // opaque token/id
    candidates.push({
      text: value,
      extra: { networkField: field },
      source: `network:${method || 'GET'} ${url}`,
    });
  };
  let parsed = null;
  if (/json/i.test(contentType || '') || /^\s*[{[]/.test(body || '')) {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
  }
  if (parsed && typeof parsed === 'object') {
    const seen = new Set();
    const walk = (node, keyPath, depth) => {
      if (depth > 6 || candidates.length >= 12) return;
      if (typeof node === 'string') {
        const leafKey = (keyPath.split('.').pop() || '').toLowerCase();
        if (RESPONSE_LEAF_KEYS.has(leafKey) && !seen.has(node) && node.length <= 500) {
          seen.add(node);
          add(node, keyPath);
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node.slice(0, 12)) walk(item, keyPath, depth + 1);
        return;
      }
      if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (/token|secret|authorization|password|cookie/i.test(key)) continue;
          walk(value, keyPath ? `${keyPath}.${key}` : key, depth + 1);
        }
      }
    };
    walk(parsed, '', 0);
  }
  if (!candidates.length && /text\/plain|text\/html/i.test(contentType || '')) {
    const value = normalizeText(body);
    if (value.length <= 2000 && value.length >= 3 && looksLikeGatewayResponse(value)) {
      add(value, 'body');
    }
  }
  return candidates;
}

/**
 * Detect a structured Razorpay Standard Checkout terminal error from the
 * `payments/create/ajax` response. The hosted checkout returns the gateway's
 * final business/risk decision as JSON here before any 3DS redirect:
 *
 *   { "error": { "code", "description", "step", "reason", "source", ... } }
 *
 * Recognising this lets the capture loop stop immediately instead of waiting
 * for the full capture window. The card is still entered in Razorpay's hosted
 * checkout; this function only reads the response the gateway already sent.
 *
 * @param {string} body Response body.
 * @param {string} contentType Response content-type.
 * @param {string} url Response URL.
 * @param {string} method Request method.
 * @param {number} status HTTP status.
 * @returns {{kind: string, reason: string|null, description: string|null, source: string|null, code: string|null, step: string|null, status: number|null, endpoint: string}|null}
 */
function extractRazorpayGatewaySignal(body, contentType, url, method, status) {
  let pathname = '';
  try {
    pathname = new URL(String(url)).pathname;
  } catch {
    return null;
  }
  // The standard-checkout create endpoint is versioned per merchant/session
  // (/v1/, /v2/, ...); recognise the stable suffix rather than one version.
  if (!/\/standard_checkout\/payments\/create\/ajax\/?$/i.test(pathname)) return null;
  let parsed = null;
  if (/json/i.test(contentType || '') || /^\s*\{/.test(body || '')) {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const error = parsed.error;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const reason = text(error.reason, 120);
  const description = text(error.description, 700);
  if (!reason && !description) return null;
  const reasonLc = reason.toLowerCase();
  const desc = description.toLowerCase();
  let kind = 'gateway_error';
  if (
    reasonLc === 'international_transaction_not_allowed' ||
    (/\binternational\s+(?:cards?|transactions?|payments?)\b/.test(desc) &&
      /\b(?:not\s+(?:allowed|supported|accepted)|blocked|unsupported|declined|disabled)\b/.test(desc))
  ) {
    kind = 'international_blocked';
  } else if (reasonLc === 'payment_risk_check_failed' || /\bpotentially\s+risky\b|\brisk(?:\s+check|\s+decline)?\b/.test(desc)) {
    kind = 'risk_declined';
  }
  const numericStatus = Number(status);
  return {
    kind,
    reason: reason || null,
    description: description || null,
    source: text(error.source, 80) || null,
    code: text(error.code, 80) || null,
    step: text(error.step, 80) || null,
    status: Number.isFinite(numericStatus) && numericStatus > 0 ? numericStatus : null,
    endpoint: 'standard_checkout/payments/create/ajax',
    rawJson: String(body || '').trim().slice(0, 12000),
  };
}

/**
 * Captures every request to Razorpay hosts (and the local offline mock host),
 * response status, content type, response body snippet, and extracts error
 * descriptions as secondary candidates. Request bodies are intentionally never
 * recorded.
 */
class NetworkRecorder {
  constructor({ context, log, collector, card = null }) {
    this.context = context;
    this.log = log;
    this.collector = collector;
    this.card = card;
    this.entries = [];
    this.byRequest = new Map();
    this.pending = new Set();
    this.attached = false;
    this.maxEntries = 500;
    this.truncated = false;
    this.earlyTerminal = null;
    this.gatewaySignal = null;
  }

  attach() {
    if (this.attached || !this.context) return;
    this.attached = true;
    let context;
    try {
      context = this.context;
    } catch {
      return;
    }
    context.on('request', (request) => {
      try {
        const url = request.url();
        if (!isRazorpayNetworkUrl(url)) return;
        const entry = {
          at: new Date().toISOString(),
          method: request.method(),
          url: redactSensitiveText(url, this.card),
          resourceType: request.resourceType(),
          status: null,
          statusText: null,
          contentType: null,
          responseBody: null,
          failure: null,
        };
        if (this.entries.length >= this.maxEntries) {
          this.truncated = true;
          return;
        }
        this.entries.push(entry);
        this.log.network.push(entry);
        this.byRequest.set(request, entry);
      } catch {
        /* ignore malformed request objects */
      }
    });
    context.on('response', (response) => {
      this.handleResponse(response).catch(() => {});
    });
    context.on('requestfailed', (request) => {
      try {
        let entry = this.byRequest.get(request);
        if (!entry) {
          const url = request.url();
          if (!isRazorpayNetworkUrl(url)) return;
          entry = {
            at: new Date().toISOString(),
            method: request.method(),
            url: redactSensitiveText(url, this.card),
            resourceType: request.resourceType(),
            status: null,
            statusText: null,
            contentType: null,
            responseBody: null,
            failure: null,
          };
          this.entries.push(entry);
          this.log.network.push(entry);
          this.byRequest.set(request, entry);
        }
        const failure = request.failure();
        entry.failure = failure && failure.errorText ? normalizeText(failure.errorText).slice(0, 300) : 'request failed';
      } catch {
        /* ignore */
      }
    });
  }

  async handleResponse(response) {
    try {
      const request = response.request();
      let entry = this.byRequest.get(request);
      const url = response.url();
      if (!entry) {
        if (!isRazorpayNetworkUrl(url)) return;
        entry = {
          at: new Date().toISOString(),
          method: request.method(),
          url: redactSensitiveText(url, this.card),
          resourceType: request.resourceType(),
          status: null,
          statusText: null,
          contentType: null,
          responseBody: null,
          failure: null,
        };
        this.entries.push(entry);
        this.log.network.push(entry);
        this.byRequest.set(request, entry);
      }
      let status = 0;
      let headers = {};
      try {
        status = response.status();
        headers = response.headers();
      } catch {
        /* response may be gone */
      }
      entry.status = status || null;
      entry.statusText = response.statusText ? response.statusText() : null;
      const contentType = headers['content-type'] || '';
      entry.contentType = contentType || null;
      if (!status) return;
      let host = '';
      try {
        host = new URL(url).hostname;
      } catch {
        host = '';
      }
      const contentLength = Number(headers['content-length'] || 0);
      const bodyEligible =
        /json|text\/plain|text\/html/i.test(contentType) &&
        contentLength <= 500000 &&
        (/(^|\.)(?:api|checkout)\.razorpay\.com$/i.test(host) || status >= 400 || /mock-razorpay/i.test(url));
      if (!bodyEligible) return;

      const task = (async () => {
        let text = null;
        try {
          text = await Promise.race([
            response.text(),
            sleep(1800).then(() => null),
          ]);
        } catch {
          text = null;
        }
        if (text == null) return;
        const sanitized = redactSensitiveText(text, this.card).slice(0, 12000);
        entry.responseBody = sanitized;
        const extracted = extractNetworkCandidates(sanitized, contentType, entry.url, entry.method);
        for (const candidate of extracted) {
          this.collector.add({
            text: candidate.text,
            origin: 'network',
            source: candidate.source,
            container: false,
            modal: false,
            blockKind: 'network',
            at: new Date().toISOString(),
            extra: candidate.extra || {},
          });
        }
        const signal = extractRazorpayGatewaySignal(sanitized, contentType, url, entry.method, status);
        if (signal) {
          const signalText = signal.description || signal.reason;
          if (signalText) {
            this.collector.add({
              text: signalText,
              origin: 'network',
              source: `network:${entry.method} ${entry.url}`,
              container: false,
              modal: false,
              blockKind: 'network',
              at: new Date().toISOString(),
              extra: { networkField: 'gatewaySignal', gatewayReason: signal.reason, gatewayKind: signal.kind },
            });
          }
          this.gatewaySignal = signal;
          this.earlyTerminal = signal;
          this.log.gatewaySignal = signal;
        }
      })();
      this.pending.add(task);
      task.finally(() => this.pending.delete(task));
    } catch {
      /* logging must never crash the run */
    }
  }

  async flush(timeoutMs = 1800) {
    if (!this.pending.size) return;
    await Promise.race([Promise.allSettled(Array.from(this.pending)), sleep(timeoutMs)]);
  }
}

function attachDialogHandlers({ context, log, collector, card }) {
  if (!context) return;
  if (!Array.isArray(log.dialogs)) log.dialogs = [];
  const handle = (dialog) => {
    let type = 'alert';
    let message = '';
    try {
      type = dialog.type();
      message = redactSensitiveText(normalizeText(dialog.message()), card);
    } catch {
      /* ignore */
    }
    if (message) {
      log.dialogs.push({ at: new Date().toISOString(), type, message: message.slice(0, 600) });
      if (type !== 'beforeunload') {
        collector.add({
          text: message,
          origin: 'dialog',
          source: 'dialog',
          container: true,
          modal: true,
          blockKind: 'dialog',
          at: new Date().toISOString(),
        });
      }
    }
    try {
      if (type === 'beforeunload') dialog.accept().catch(() => {});
      else dialog.dismiss().catch(() => {});
    } catch {
      /* ignore */
    }
  };
  try {
    context.on('page', (page) => {
      try {
        page.on('dialog', handle);
      } catch {
        /* ignore */
      }
    });
    for (const page of context.pages()) {
      try {
        page.on('dialog', handle);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------------- */
/* Primary candidate selection                                               */
/* ------------------------------------------------------------------------- */

function longest(candidates) {
  let best = null;
  for (const candidate of candidates) {
    if (!best || candidate.text.length > best.text.length) best = candidate;
  }
  return best;
}

function sortedByLongest(candidates) {
  return candidates.slice().sort((a, b) => b.text.length - a.text.length);
}

/**
 * "Strong" candidates come from the gateway surface itself (Razorpay frame,
 * dialog, network response, URL outcome) or from an explicit response
 * container/modal on the merchant page. Plain header/footer/main copy is weak
 * evidence and must never outrank an actual gateway response.
 */
function isStrongCandidate(candidate) {
  if (!candidate) return false;
  if (candidate.origin === 'network' || candidate.origin === 'dialog' || candidate.origin === 'url') return true;
  if (candidate.origin === 'visible') {
    return Boolean(
      candidate.razorpayFrame ||
        candidate.razorpaySurface ||
        candidate.container ||
        candidate.modal ||
        candidate.urlOutcome
    );
  }
  return false;
}

// Plain merchant-page copy that merely mentions international cards/transactions
// (for example "We accept international cards") is not an error response.
// Non-gateway Bucket A text is only accepted when it also carries a
// blocking/negative signal. Razorpay frames, network responses, native dialogs
// and outcome URLs remain trusted and can match the required phrases directly.
const WEAK_BUCKET_A_NEGATIVE_RE =
  /\b(?:not\s+(?:allowed|supported|accepted|enabled|permitted|available)|cannot|can't|can\s+not|unable|declined|rejected|failed|disabled|blocked|restricted|prohibited|forbidden|no\s+international|only\s+(?:domestic|indian)|unsupported)\b/i;

// Exact (punctuation-insensitive) required Bucket A phrases are accepted from
// merchant page content even without an explicit negative word, e.g. a bare
// "International cards" error heading. Positive sentences that merely contain
// a phrase (e.g. "We accept international cards and international
// transactions") are not exact matches and remain ignored.
const EXACT_BUCKET_A_PHRASES = new Set([
  'international payments not allowed',
  'international payments are not allowed',
  'international card',
  'international cards',
  'international cards are not supported',
  'international transactions',
  'international transaction',
  'cross border',
  'not supported for international',
  'foreign card',
  'foreign cards',
]);

function isExactBucketAPhrase(text) {
  const normalized = String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return EXACT_BUCKET_A_PHRASES.has(normalized);
}

function isTrustedGatewayCandidate(candidate) {
  if (!candidate) return false;
  return (
    candidate.origin === 'network' ||
    candidate.origin === 'url' ||
    candidate.origin === 'dialog' ||
    Boolean(candidate.razorpayFrame || candidate.razorpaySurface)
  );
}

function isReliableBucketACandidate(candidate) {
  if (!candidate || !isBucketAResponse(candidate.text)) return false;
  return (
    isTrustedGatewayCandidate(candidate) ||
    WEAK_BUCKET_A_NEGATIVE_RE.test(candidate.text) ||
    isExactBucketAPhrase(candidate.text)
  );
}

// Marketing/help copy that mentions international cards positively is never a
// usable primary or fallback: if nothing reliable exists, the site is a
// timeout/manual review rather than a Bucket A finding.
function isIgnorableBucketA(candidate) {
  return Boolean(candidate && isBucketAResponse(candidate.text) && !isReliableBucketACandidate(candidate));
}

function selectTerminalCandidate(items) {
  const visible = items.filter((c) => c.origin === 'visible' || c.origin === 'dialog');
  const network = items.filter((c) => c.origin === 'network');
  const strongVisible = visible.filter(isStrongCandidate);
  const weakVisible = visible.filter((c) => !isStrongCandidate(c));

  const aStrong = strongVisible.filter((c) => isReliableBucketACandidate(c));
  if (aStrong.length) return { candidate: longest(aStrong), kind: 'A' };

  const aNetwork = network.filter((c) => isBucketAResponse(c.text));
  if (aNetwork.length) return { candidate: longest(aNetwork), kind: 'A-network' };

  const terminalStrong = strongVisible.filter((c) => !isBucketAResponse(c.text) && isTerminalResponse(c.text));
  if (terminalStrong.length) return { candidate: longest(terminalStrong), kind: 'terminal' };

  const terminalNetwork = network.filter((c) => !isBucketAResponse(c.text) && isTerminalResponse(c.text));
  if (terminalNetwork.length) return { candidate: longest(terminalNetwork), kind: 'terminal-network' };

  const urls = items.filter((c) => c.origin === 'url');
  if (urls.length) return { candidate: urls[urls.length - 1], kind: 'url' };

  // A non-chrome main-page final outcome (e.g. a redirect page without a
  // container) can stop the loop too; weak Bucket A copy cannot.
  const weakTerminal = weakVisible.filter((c) => !isBucketAResponse(c.text) && isTerminalResponse(c.text));
  if (weakTerminal.length) return { candidate: longest(weakTerminal), kind: 'weak-terminal' };

  return null;
}

/**
 * Primary selection:
 *   1. Bucket A match in strong evidence (visible, then network) — longest
 *   2. Terminal Bucket B response in strong evidence — longest
 *   3. URL outcome
 *   4. Other known gateway text in strong evidence — longest
 *   5. First toast/container, then first modal
 *   6. Weak terminal response, then weak Bucket A text
 *   7. Network / visible fallback
 *
 * Strong evidence = Razorpay frame, dialog, network, URL outcome, or a
 * response container/modal. This keeps header/footer marketing copy (for
 * example "We accept international cards") from overriding the real response.
 */
function selectPrimaryCandidate(items) {
  const visible = items.filter((c) => c.origin === 'visible' || c.origin === 'dialog');
  const network = items.filter((c) => c.origin === 'network');
  const urls = items.filter((c) => c.origin === 'url');
  const strongVisible = visible.filter(isStrongCandidate);
  const weakVisible = visible.filter((c) => !isStrongCandidate(c));

  const aStrong = strongVisible.filter((c) => isReliableBucketACandidate(c));
  if (aStrong.length) return { candidate: longest(aStrong), reason: 'bucket-a-visible' };

  const aNetwork = network.filter((c) => isBucketAResponse(c.text));
  if (aNetwork.length) return { candidate: longest(aNetwork), reason: 'bucket-a-network' };

  const terminalStrong = strongVisible.filter((c) => !isBucketAResponse(c.text) && isTerminalResponse(c.text));
  if (terminalStrong.length) return { candidate: longest(terminalStrong), reason: 'terminal-visible' };

  const terminalNetwork = network.filter((c) => !isBucketAResponse(c.text) && isTerminalResponse(c.text));
  if (terminalNetwork.length) return { candidate: longest(terminalNetwork), reason: 'terminal-network' };

  if (urls.length) return { candidate: urls[urls.length - 1], reason: 'url-outcome' };

  const knownVisible = strongVisible.filter(
    (c) => !isIgnorableBucketA(c) && looksLikeGatewayResponse(c.text)
  );
  if (knownVisible.length) return { candidate: longest(knownVisible), reason: 'known-visible' };

  // Prefer real outcome/fallback text over transient "Please wait..." blocks.
  const containers = strongVisible.filter(
    (c) => !isIgnorableBucketA(c) && c.container && !isInProgressOnly(c.text)
  );
  if (containers.length) return { candidate: containers[0], reason: 'first-toast-container' };

  const modals = strongVisible.filter(
    (c) => !isIgnorableBucketA(c) && c.modal && !isInProgressOnly(c.text)
  );
  if (modals.length) return { candidate: modals[0], reason: 'first-modal' };

  // Weak evidence is considered only after every strong source and fallback
  // container/modal has been exhausted. A weak terminal response (e.g. a
  // redirect page heading) outranks weak marketing/help copy.
  const weakTerminal = weakVisible.filter((c) => !isBucketAResponse(c.text) && isTerminalResponse(c.text));
  if (weakTerminal.length) return { candidate: longest(weakTerminal), reason: 'weak-terminal-visible' };

  const weakA = weakVisible.filter((c) => isReliableBucketACandidate(c));
  if (weakA.length) return { candidate: longest(weakA), reason: 'weak-bucket-a-visible' };

  const networkNonProgress = network.filter((c) => !isInProgressOnly(c.text));
  if (networkNonProgress.length) return { candidate: longest(networkNonProgress), reason: 'network-fallback' };
  const visibleNonProgress = visible.filter(
    (c) => !isInProgressOnly(c.text) && !isIgnorableBucketA(c)
  );
  if (visibleNonProgress.length) return { candidate: visibleNonProgress[0], reason: 'visible-fallback' };
  if (network.length) return { candidate: longest(network), reason: 'network-fallback' };
  const usableVisible = visible.filter((c) => !isIgnorableBucketA(c));
  if (usableVisible.length) return { candidate: usableVisible[0], reason: 'visible-fallback' };
  return null;
}

function snapshotPages(getPages) {
  return pageList(getPages).map((page) => {
    let url = '';
    let title = '';
    try {
      url = page.url();
    } catch {
      url = '';
    }
    return { url, title };
  });
}

/**
 * State 6: poll for OTP or a gateway response until a terminal response has
 * been stable for RESPONSE_SETTLE_MS or the capture window expires.
 */
async function captureResponse({ getPages, collector, recorder, config, log }) {
  const timeoutMs = Math.max(500, Number(config.captureTimeoutMs) || 45000);
  const settleMs = Math.max(0, Number(config.responseSettleMs) || 2000);
  const pollMs = Math.max(50, Number(config.pollIntervalMs) || 300);
  const started = Date.now();
  const deadline = started + timeoutMs;
  let stableSignature = null;
  let stableSince = 0;
  let otp = null;
  let terminalReached = false;

  while (true) {
    const pages = pageList(getPages);
    const detectedOtp = await detectOtp(pages);
    if (detectedOtp.detected) {
      otp = detectedOtp;
      break;
    }
    // The Razorpay Standard Checkout terminal error (international block /
    // risk decline) arrives as JSON from payments/create/ajax. Stop immediately
    // instead of waiting for a visible response or the full capture window.
    if (recorder && recorder.earlyTerminal) {
      terminalReached = true;
      break;
    }
    await collectVisibleCandidates(pages, collector);
    addUrlCandidates(pages, collector);
    const terminal = selectTerminalCandidate(collector.all());
    if (terminal) {
      const signature = `${terminal.kind}:${terminal.candidate.origin}:${terminal.candidate.text}`;
      if (signature !== stableSignature) {
        stableSignature = signature;
        stableSince = Date.now();
      }
      if (Date.now() - stableSince >= settleMs) {
        terminalReached = true;
        break;
      }
    } else {
      stableSignature = null;
      stableSince = 0;
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(25, deadline - Date.now())));
  }

  if (recorder) await recorder.flush();
  const finalPages = pageList(getPages);
  if (!otp) {
    const finalOtp = await detectOtp(finalPages);
    if (finalOtp.detected) otp = finalOtp;
  }
  await collectVisibleCandidates(finalPages, collector);
  addUrlCandidates(finalPages, collector);
  if (recorder) await recorder.flush();

  const timedOut = !terminalReached && !otp;
  const items = collector.all();
  let primaryInfo = selectPrimaryCandidate(items);
  let inProgressOnly = false;
  if (!otp && timedOut && primaryInfo && primaryInfo.candidate.origin !== 'url') {
    if (isInProgressOnly(primaryInfo.candidate.text)) {
      inProgressOnly = true;
      primaryInfo = null;
    }
  }

  const pagesInfo = snapshotPages(() => finalPages);
  for (const info of pagesInfo) {
    try {
      const page = finalPages.find((p) => !p.isClosed() && p.url() === info.url);
      if (page) info.title = await page.title().catch(() => '');
    } catch {
      /* ignore */
    }
  }

  const durationMs = Date.now() - started;
  const result = {
    otpDetected: Boolean(otp && otp.detected),
    otpEvidence: otp && otp.detected ? otp.evidence : null,
    otpFrameUrl: otp && otp.detected ? otp.frameUrl : null,
    timedOut,
    terminalReached,
    inProgressOnly,
    primary: primaryInfo ? primaryInfo.candidate : null,
    primaryReason: primaryInfo ? primaryInfo.reason : null,
    primarySource: primaryInfo ? primaryInfo.candidate.origin : null,
    gatewayRawResponse: recorder && recorder.gatewaySignal ? recorder.gatewaySignal.rawJson : null,
    candidates: items,
    pages: pagesInfo,
    finalUrl: pagesInfo.length ? pagesInfo[0].url : null,
    pageTitle: pagesInfo.length ? pagesInfo[0].title : '',
    durationMs,
  };
  if (log) {
    log.capture = {
      timeoutMs,
      settleMs,
      pollMs,
      durationMs,
      timedOut,
      terminalReached,
      inProgressOnly,
      otpDetected: result.otpDetected,
      earlyTerminal: Boolean(recorder && recorder.earlyTerminal),
      gatewaySignal: recorder && recorder.gatewaySignal ? recorder.gatewaySignal.kind : null,
      otpEvidence: result.otpEvidence,
      otpFrameUrl: result.otpFrameUrl,
      primary: result.primary
        ? {
            text: result.primary.text,
            origin: result.primary.origin,
            source: result.primary.source,
            reason: result.primaryReason,
            blockKind: result.primary.blockKind,
            frameUrl: result.primary.frameUrl,
          }
        : null,
      primaryReason: result.primaryReason,
      candidateCount: items.length,
    };
  }
  return result;
}

module.exports = {
  CandidateCollector,
  NetworkRecorder,
  attachDialogHandlers,
  captureResponse,
  collectVisibleCandidates,
  addUrlCandidates,
  detectOtp,
  detectRazorpay,
  waitForRazorpay,
  detectUrlOutcome,
  isInProgressOnly,
  isRazorpayNetworkUrl,
  extractNetworkCandidates,
  extractRazorpayGatewaySignal,
  selectPrimaryCandidate,
  selectTerminalCandidate,
  redactSensitiveText,
  extractResponseBlocksInFrame,
  otpProbeInFrame,
};
