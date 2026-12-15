'use strict';

/**
 * DOM interaction helpers used by the state machine, card filler and capture
 * module. Merchant markup varies wildly, so actions are found by accessible
 * text and DOM heuristics rather than a single hard-coded selector.
 *
 * Every candidate is marked in the page with a temporary data attribute and
 * clicked through a real Playwright locator first; a DOM click fallback is used
 * only when an overlay or animation makes Playwright's actionability checks
 * fail. The matched element text/tag is returned and written to the session
 * log.
 */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function toPatternSpecs(patterns) {
  return (patterns || []).map((entry) => {
    if (entry instanceof RegExp) {
      return { source: entry.source, flags: entry.flags, label: entry.source };
    }
    return {
      source: entry.re.source,
      flags: entry.re.flags,
      label: entry.label || entry.re.source,
    };
  });
}

const CLICKABLE_SELECTOR = [
  'button',
  'a',
  '[role="button"]',
  '[role="tab"]',
  '[role="radio"]',
  '[role="link"]',
  'input[type="submit"]',
  'input[type="button"]',
  '[onclick]',
  '[tabindex]:not([tabindex="-1"])',
  'label',
  '[class*="btn" i]',
  '[class*="button" i]',
].join(', ');

const DEFAULT_EXCLUDE_SOURCE =
  'login|log\\s*in|sign\\s*in|sign\\s*up|register|forgot|reset\\s+password|subscribe|newsletter|privacy|terms|cookie|contact\\s*us|about\\s*us|help|faq|shipping|returns?|refund|wishlist|compare|share|review|logout|search|account|profile|order\\s*history|track\\s*order';

const SKIP_TAGS = new Set([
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
  'IFRAME',
]);

/**
 * Find (and optionally click) the best text-matching clickable element in one
 * page or frame.
 *
 * @param {import('playwright').Page|import('playwright').Frame} root
 * @param {Array<RegExp|{re:RegExp,label?:string}>} patterns
 * @param {object} [opts]
 * @returns {Promise<object>} { found, clicked, text, tag, patternLabel, ... }
 */
async function clickByText(root, patterns, opts = {}) {
  const patternSpecs = toPatternSpecs(patterns);
  if (!patternSpecs.length) return { found: false, clicked: false };
  const token = `rzp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const excludeSource = opts.exclude instanceof RegExp ? opts.exclude.source : DEFAULT_EXCLUDE_SOURCE;
  const excludeFlags = opts.exclude instanceof RegExp ? opts.exclude.flags : 'i';
  const selector = opts.selector || CLICKABLE_SELECTOR;
  const excludeTexts = Array.from(opts.excludeTexts || []).map((t) => normalizeText(t).toLowerCase());
  const maxTextLength = opts.maxTextLength || 180;
  const allowChrome = Boolean(opts.allowChrome);

  let candidate;
  try {
    candidate = await root.evaluate(
      ({
        patternSpecs: specs,
        selector: sel,
        excludeSource: exSource,
        excludeFlags: exFlags,
        excludeTexts: excluded,
        maxTextLength: maxLen,
        allowChrome: chromeAllowed,
        token: mark,
      }) => {
        const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
        const regexes = specs.map((spec) => ({ ...spec, re: new RegExp(spec.source, spec.flags) }));
        const excludeRe = new RegExp(exSource, exFlags);
        const excludedSet = new Set(excluded);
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
          'IFRAME',
        ]);

        function isVisible(el) {
          if (!el || !el.isConnected) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
          if (Number(style.opacity) === 0) return false;
          if (el.closest('[aria-hidden="true"]')) return false;
          if (typeof el.checkVisibility === 'function') {
            try {
              if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
            } catch {
              /* older Chromium */
            }
          }
          return true;
        }

        function textVariants(el) {
          const values = [];
          if (el.tagName === 'INPUT') {
            if (el.value) values.push(el.value);
            if (el.getAttribute('aria-label')) values.push(el.getAttribute('aria-label'));
            if (el.getAttribute('title')) values.push(el.getAttribute('title'));
          } else {
            const inner = norm(el.innerText);
            if (inner) values.push(inner);
            for (const attr of ['aria-label', 'title']) {
              const value = el.getAttribute(attr);
              if (value) values.push(value);
            }
          }
          return [...new Set(values.map(norm).filter(Boolean))];
        }

        function tagPenalty(el) {
          const tag = el.tagName;
          const role = (el.getAttribute('role') || '').toLowerCase();
          if (tag === 'BUTTON' || tag === 'INPUT') return 0;
          if (role === 'button' || role === 'tab' || role === 'radio') return 8;
          if (tag === 'A') return 18;
          if (tag === 'LABEL') return 30;
          if (/(?:^|\s)(?:btn|button)(?:\s|$)/i.test(el.className || '')) return 38;
          return 48;
        }

        for (const el of document.querySelectorAll('[data-rzp-audit-click]')) {
          el.removeAttribute('data-rzp-audit-click');
        }

        let best = null;
        const nodes = Array.from(document.querySelectorAll(sel));
        for (const el of nodes) {
          if (!el || skipTags.has(el.tagName) || !isVisible(el)) continue;
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
          const inChrome = Boolean(el.closest('header, nav, footer'));
          const textList = textVariants(el);
          if (!textList.length) continue;
          let matched = null;
          for (let p = 0; p < regexes.length; p += 1) {
            for (const text of textList) {
              if (text.length > maxLen) continue;
              if (regexes[p].re.test(text)) {
                matched = { patternIndex: p, patternLabel: regexes[p].label, text };
                break;
              }
            }
            if (matched) break;
          }
          if (!matched) continue;
          if (excludeRe.test(matched.text)) continue;
          if (excludedSet.has(matched.text.toLowerCase())) continue;
          if (!chromeAllowed && inChrome) {
            // Chrome/nav matches are allowed only when nothing else is found.
          }
          let score = matched.patternIndex * 10000;
          score += tagPenalty(el);
          score += inChrome ? 5000 : 0;
          score += Math.min(matched.text.length, 160);
          const candidate = {
            el,
            score,
            text: matched.text,
            tag: el.tagName.toLowerCase(),
            patternIndex: matched.patternIndex,
            patternLabel: matched.patternLabel,
            href: el.getAttribute('href') || '',
            inChrome,
            role: el.getAttribute('role') || '',
            id: el.id || '',
            className: typeof el.className === 'string' ? el.className.slice(0, 120) : '',
            inputType: el.tagName === 'INPUT' ? el.getAttribute('type') || 'text' : '',
          };
          if (!best || candidate.score < best.score) best = candidate;
        }

        if (!best) return { found: false };
        best.el.setAttribute('data-rzp-audit-click', mark);
        return {
          found: true,
          token: mark,
          text: best.text,
          tag: best.tag,
          patternIndex: best.patternIndex,
          patternLabel: best.patternLabel,
          href: best.href,
          inChrome: best.inChrome,
          role: best.role,
          id: best.id,
          className: best.className,
          inputType: best.inputType,
          selectorHint: `${sel} matched by text "${best.text}" (pattern ${best.patternLabel})`,
        };
      },
      {
        patternSpecs,
        selector,
        excludeSource,
        excludeFlags,
        excludeTexts,
        maxTextLength,
        allowChrome,
        token,
      }
    );
  } catch (err) {
    return { found: false, clicked: false, error: normalizeText(err.message || String(err)) };
  }

  if (!candidate || !candidate.found) return { found: false, clicked: false };
  const base = {
    found: true,
    text: candidate.text,
    tag: candidate.tag,
    patternLabel: candidate.patternLabel,
    patternIndex: candidate.patternIndex,
    href: candidate.href,
    inChrome: candidate.inChrome,
    role: candidate.role,
    selectorHint: candidate.selectorHint,
  };
  if (opts.dryRun) return { ...base, clicked: false };

  const locator = root.locator(`[data-rzp-audit-click="${token}"]`).first();
  const clickTimeout = opts.clickTimeoutMs || 5000;
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 1200 }).catch(() => {});
    await locator.click({ timeout: clickTimeout });
    return { ...base, clicked: true, mode: 'playwright' };
  } catch (firstError) {
    // A transparent overlay or an animation can defeat actionability checks.
    // Fall back to a DOM click on the already-selected element.
    try {
      const clickedInDom = await root.evaluate(
        ({ mark }) => {
          const el = document.querySelector(`[data-rzp-audit-click="${mark}"]`);
          if (!el) return false;
          el.click();
          return true;
        },
        { mark: token }
      );
      if (clickedInDom) {
        return {
          ...base,
          clicked: true,
          mode: 'dom-fallback',
          clickWarning: normalizeText(firstError.message || String(firstError)),
        };
      }
    } catch {
      /* fall through to error */
    }
    return {
      ...base,
      clicked: false,
      error: normalizeText(firstError.message || String(firstError)),
    };
  }
}

/**
 * Try each root in order with a non-clicking scan. Useful before attempting a
 * click on a different root.
 */
async function findAcrossRoots(roots, patterns, opts = {}) {
  for (const root of roots) {
    const result = await clickByText(root, patterns, { ...opts, dryRun: true });
    if (result.found) return { ...result, root };
  }
  return { found: false };
}

/**
 * Click the first match across roots. Each root is tried with the full pattern
 * list, so pattern priority is local to a root. For payment submission the
 * caller prefers the card frame first.
 */
async function clickAcrossRoots(roots, patterns, opts = {}) {
  for (const root of roots) {
    const result = await clickByText(root, patterns, opts);
    if (result.found) return { ...result, root };
  }
  return { found: false, clicked: false };
}

function safeUrl(raw) {
  try {
    return new URL(String(raw)).toString();
  } catch {
    return '';
  }
}

function looksLikeProductDetailUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    if (/\/(?:product|products|item|items|p|dp)\/[^/]+/.test(path)) return true;
    // Query-addressable product pages such as /product?sku=... are product
    // detail pages even without a slug.
    return /^\/(?:product|item|p|dp)$/.test(path);
  } catch {
    return false;
  }
}

function looksLikeListingUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase() || '/';
    if (looksLikeProductDetailUrl(rawUrl)) return false;
    if (
      /^\/(?:shop|store|products?|collections?|category|categories|catalog|menu|all-products|new-arrivals|best-sellers|deals|offers)$/.test(
        path
      )
    ) {
      return true;
    }
    if (/^\/(?:collections?|category|categories|shop|store)\/[^/]+$/.test(path)) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Scan the page for product links that carry a visible price. Returns the count
 * and marks the first candidate so it can be clicked.
 */
async function scanProductLinks(page, opts = {}) {
  const token = `prd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let result;
  try {
    result = await page.evaluate(
      ({ mark, currentUrl }) => {
        const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
        const priceRe = /(?:₹|Rs\.?\s*|INR\s*|\$|€|£)\s?\d[\d,]*(?:\.\d{1,2})?/i;
        const badHrefRe =
          /\/(?:login|signin|sign-in|signup|sign-up|register|account|cart|checkout|wishlist|compare|search|contact|about|blog|policy|privacy|terms|faq|help|support)(?:\/|$|\?)/i;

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

        for (const el of document.querySelectorAll('[data-rzp-audit-product]')) {
          el.removeAttribute('data-rzp-audit-product');
        }

        const seenHrefs = new Set();
        const candidates = [];
        for (const anchor of document.querySelectorAll('a[href]')) {
          if (!isVisible(anchor)) continue;
          if (anchor.closest('header, nav, footer')) continue;
          const href = anchor.getAttribute('href') || '';
          if (!href || href === '#' || /^javascript:/i.test(href)) continue;
          if (badHrefRe.test(href)) continue;
          let absolute;
          try {
            absolute = new URL(href, currentUrl).toString();
          } catch {
            continue;
          }
          if (seenHrefs.has(absolute)) continue;
          const card = anchor.closest('li, article, [class*="product" i], [class*="card" i], [data-product]');
          const cardText = norm(card ? card.innerText : '').slice(0, 500);
          const ownText = norm(anchor.innerText).slice(0, 300);
          if (!priceRe.test(cardText) && !priceRe.test(ownText)) continue;
          seenHrefs.add(absolute);
          candidates.push({
            el: anchor,
            href: absolute,
            rawHref: href,
            text: ownText.slice(0, 120) || norm(anchor.getAttribute('aria-label') || anchor.getAttribute('title') || ''),
            cardText: cardText.slice(0, 160),
          });
        }

        if (!candidates.length) return { count: 0, found: false };
        const first = candidates[0];
        first.el.setAttribute('data-rzp-audit-product', mark);
        return {
          count: candidates.length,
          found: true,
          token: mark,
          href: first.href,
          rawHref: first.rawHref,
          text: first.text,
          cardText: first.cardText,
          sampleHrefs: candidates.slice(0, 5).map((c) => c.href),
        };
      },
      { mark: token, currentUrl: page.url() }
    );
  } catch (err) {
    return { count: 0, found: false, error: normalizeText(err.message || String(err)) };
  }
  if (!result || !result.found) return { count: 0, found: false };
  const base = {
    count: result.count,
    found: true,
    href: result.href,
    rawHref: result.rawHref,
    text: result.text,
    cardText: result.cardText,
    sampleHrefs: result.sampleHrefs || [],
  };
  if (opts.dryRun) return base;

  const locator = page.locator(`[data-rzp-audit-product="${token}"]`).first();
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    await locator.click({ timeout: opts.clickTimeoutMs || 5000 });
    return { ...base, clicked: true, mode: 'playwright' };
  } catch (firstError) {
    try {
      const clickedInDom = await page.evaluate(
        ({ mark }) => {
          const el = document.querySelector(`[data-rzp-audit-product="${mark}"]`);
          if (!el) return false;
          el.click();
          return true;
        },
        { mark: token }
      );
      if (clickedInDom) {
        return { ...base, clicked: true, mode: 'dom-fallback', clickWarning: normalizeText(firstError.message || String(firstError)) };
      }
    } catch {
      /* fall through */
    }
    return { ...base, clicked: false, error: normalizeText(firstError.message || String(firstError)) };
  }
}

module.exports = {
  sleep,
  normalizeText,
  toPatternSpecs,
  clickByText,
  findAcrossRoots,
  clickAcrossRoots,
  scanProductLinks,
  looksLikeProductDetailUrl,
  looksLikeListingUrl,
  safeUrl,
  CLICKABLE_SELECTOR,
};
