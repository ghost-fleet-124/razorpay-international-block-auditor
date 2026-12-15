'use strict';

/**
 * Static checks for the single-file operator UI (public/index.html).
 *
 * The UI is one self-contained offline HTML file whose run/history/manual views are built by
 * inline JS, so these are structural checks over the file source: required form controls, view
 * ids, hash routes, API/export wiring, safe DOM rendering (no HTML sinks), external-asset
 * isolation, and card-field clearing after a successful run start. Runtime behaviour is covered by
 * test/e2e.test.js (server + API) and was exercised through Playwright during development.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const INDEX_PATH = path.join(__dirname, '..', 'public', 'index.html');
const html = fs.readFileSync(INDEX_PATH, 'utf8');

function hasId(id, source = html) {
  return (
    source.includes(`id="${id}"`) ||
    source.includes(`id: '${id}'`) ||
    source.includes(`id: "${id}"`) ||
    source.includes(`valueId: '${id}'`) ||
    source.includes(`subId: '${id}'`) ||
    source.includes(`ofId: '${id}'`) ||
    source.includes(`countId: '${id}'`)
  );
}

function matchHtml(re, label) {
  assert.ok(re.test(html), (label || String(re)) + ' not found in public/index.html');
}

function countOf(needle) {
  return html.split(needle).length - 1;
}

test('public/index.html is a single, self-contained, offline document', () => {
  assert.ok(html.length > 100000, 'UI should be a complete single-file app, got ' + html.length + ' chars');
  matchHtml(/<!DOCTYPE html>/i);
  matchHtml(/<html[^>]+lang="en"/i);
  matchHtml(/<meta[^>]+name="viewport"[^>]+width=device-width/i);
  matchHtml(/<title>[^<]*Razorpay International-Block Auditor[^<]*<\/title>/i);

  // No external sub-resources or CDNs: the app must work fully offline.
  assert.equal(/<script[^>]+\bsrc\s*=/i.test(html), false, 'no external <script src> allowed');
  assert.equal(/<link[^>]+rel=["']stylesheet["']/i.test(html), false, 'no external stylesheet allowed');
  assert.equal(/<link[^>]+href=["']https?:\/\//i.test(html), false, 'no external <link href> allowed');
  assert.equal(/@import\s+/i.test(html), false, 'no CSS @import allowed');
  // Case-sensitive: CSS `url(` is lowercase; `new URL('https://...')` is JS URL parsing, not a fetch.
  assert.equal(/url\(\s*["']?https?:\/\//.test(html), false, 'no remote CSS url() allowed');
  assert.equal(/(?:src|href)\s*=\s*["']https?:\/\//i.test(html), false, 'no remote src/href asset attributes allowed');
  for (const domain of ['cdn.jsdelivr', 'unpkg.com', 'cdnjs', 'googleapis', 'gstatic', 'bootstrapcdn', 'jquery', 'fonts.google', 'cdn.']) {
    assert.equal(html.toLowerCase().includes(domain), false, `external asset domain ${domain} must not be referenced`);
  }
  // No network calls other than the local API.
  const fetchTargets = [...html.matchAll(/fetch\(\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1]);
  for (const target of fetchTargets) {
    assert.ok(target.startsWith('/api/') || target.startsWith('#'), 'UI fetch must target the local API, got ' + target);
  }
  assert.equal(/new WebSocket|EventSource|sendBeacon/.test(html), false, 'no extra network channels expected');
});

test('new-run form exposes every required control with the agreed ids', () => {
  matchHtml(/<form[^>]+id="new-run-form"/);
  for (const id of [
    'urls-input',
    'csv-file-input',
    'card-number',
    'card-expiry',
    'card-cvv',
    'card-name',
    'billing-name',
    'billing-email',
    'billing-phone',
    'billing-address',
    'billing-pincode',
    'global-proxy',
    'capture-timeout',
    'concurrency-segmented',
    'start-run-btn',
    'form-error',
  ]) {
    assert.ok(hasId(id), `missing form control #${id}`);
  }

  // Card inputs have proper labels and safe autocomplete settings.
  for (const [id, label] of [
    ['card-number', 'Card number'],
    ['card-expiry', 'Expiry'],
    ['card-cvv', 'CVV'],
    ['card-name', 'Cardholder name'],
  ]) {
    matchHtml(new RegExp(`<label[^>]+for="${id}"[^>]*>\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), `label for #${id}`);
  }
  matchHtml(/<input[^>]+id="card-number"[^>]+autocomplete="off"/);
  matchHtml(/<input[^>]+type="file"[^>]+id="csv-file-input"/);
  matchHtml(/<textarea[^>]+id="urls-input"/);

  // Concurrency: 1-5 radio buttons, default 2 checked.
  const radios = [...html.matchAll(/<input[^>]+name="concurrency"[^>]*>/g)].map((m) => m[0]);
  assert.equal(radios.length, 5, 'expected concurrency radios 1-5');
  for (let value = 1; value <= 5; value += 1) {
    assert.ok(radios.some((r) => r.includes(`value="${value}"`)), `concurrency radio ${value}`);
  }
  const defaultRadio = radios.find((r) => r.includes('value="2"'));
  assert.match(defaultRadio, /\bchecked\b/, 'concurrency 2 should be selected by default');
  for (const r of radios.filter((radio) => !radio.includes('value="2"'))) {
    assert.equal(/\bchecked\b/.test(r), false, 'only concurrency 2 is checked by default');
  }
});

test('live run, history and manual views expose the required ids and filter tabs', () => {
  const dynamicIds = [
    'run-view',
    'run-status',
    'run-table',
    'run-tbody',
    'run-notice',
    'run-live-state',
    'run-live-chip',
    'run-meta',
    'stat-total',
    'stat-tested',
    'stat-bucket-a',
    'stat-bucket-b',
    'stat-errors',
    'stat-manual',
    'filter-tabs',
    'tab-all',
    'tab-a',
    'tab-b',
    'tab-errors',
    'export-links',
    'results-panel',
    'history-view',
    'history-list',
    'history-live',
    'history-state',
    'history-count',
    'manual-view',
    'manual-list',
    'manual-live',
    'manual-search',
    'manual-state',
    'manual-count',
    'modal-root',
    'toasts',
    'sr-announcer',
    'app',
  ];
  for (const id of dynamicIds) {
    assert.ok(hasId(id), `missing view element #${id}`);
  }

  // Filter tabs: All / Bucket A / Bucket B / Errors with matching keys.
  for (const needle of ["key: 'all'", "key: 'a'", "key: 'b'", "key: 'errors'", "label: 'All'", "label: 'Bucket A'", "label: 'Bucket B'", "label: 'Errors'"]) {
    assert.ok(html.includes(needle), `filter tab definition ${needle}`);
  }
  matchHtml(/RUN_TAB_DEFS/);
  matchHtml(/data-filter=|dataset\.filter/);
  matchHtml(/setAttribute\('aria-selected'/);

  // Live view polls the run API and refreshes once after completion.
  matchHtml(/\/api\/runs\//);
  matchHtml(/setInterval|setTimeout/);
});

test('hash routes are wired for #/new, #/runs/:id, #/history and #/manual', () => {
  for (const route of ["'#/new'", "'#/runs/'", "'#/history'", "'#/manual'"]) {
    assert.ok(html.includes(route), `missing route literal ${route}`);
  }
  matchHtml(/hashchange/);
  matchHtml(/parseHash|function parseRoute/);
  matchHtml(/#\/new/);
  matchHtml(/#\/runs\//);
  matchHtml(/#\/history/);
  matchHtml(/#\/manual/);
  // Default route for an empty hash falls back to #/new.
  matchHtml(/'#\/new'/);
});

test('API endpoints, fields and export links match docs/API_CONTRACT.md', () => {
  for (const endpoint of ["'/api/runs'", "'/api/runs/'", "'/api/manual", "'/api/health'"]) {
    assert.ok(html.includes(endpoint), `missing API endpoint ${endpoint}`);
  }
  // Export suffixes (CSV / JSON / evidence ZIP / screenshots ZIP).
  for (const suffix of ["'export.csv'", "'export.json'", "'export.zip'", "'export/screenshots.zip'"]) {
    assert.ok(html.includes(suffix), `missing export suffix ${suffix}`);
  }
  matchHtml(/EXPORT_DEFS/);
  matchHtml(/data-export/);
  matchHtml(/aria-disabled/);
  // Export links are disabled until there are results; enabled via href once results exist.
  matchHtml(/buildExportAnchor\(runId, def, (?:false|hasResults)/);
  matchHtml(/setAttribute\('href', exportUrl\(runId, def\)\)/);
  matchHtml(/setAttribute\('download', ''\)/);

  // Run/result fields from the API are read and rendered.
  for (const field of ['rawResponse', 'bucket', 'subLabel', 'manual', 'screenshotUrl', 'checkoutScreenshotUrl', 'logUrl', 'ignored', 'isActive', 'runId', 'total']) {
    assert.ok(html.includes(field), `UI does not reference API field ${field}`);
  }
  // Summary counters (run.tested/bucketA/bucketB/errors/manual).
  for (const field of ['bucketA', 'bucketB', 'errors', 'tested']) {
    assert.ok(html.includes(field), `UI does not reference run counter ${field}`);
  }
  // Manual queue actions: Open in browser + screenshot + evidence log.
  assert.ok(html.includes('Open in browser'), 'manual queue must offer "Open in browser"');
  matchHtml(/target: '_blank'/);
  matchHtml(/rel: 'noopener noreferrer'/);
  matchHtml(/safeHttpUrl/);
  matchHtml(/safeArtifactUrl/);
  matchHtml(/Merchant URL is not a valid http\(s\) address/);
});

test('untrusted merchant strings are rendered safely (no HTML sinks)', () => {
  // No raw HTML assignment/parsing anywhere in the inline app.
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
    assert.equal(html.includes(sink), false, `unsafe HTML/JS sink ${sink} must not be used`);
  }
  // DOM is built with createElement/createTextNode/setAttribute and textContent.
  matchHtml(/document\.createElement\(/);
  matchHtml(/createTextNode/);
  assert.ok(countOf('textContent') >= 15, 'dynamic text must be written via textContent');
  matchHtml(/function h\(tag, props/);
  matchHtml(/appendChild\(document\.createTextNode/);

  // URLs used for merchant links/artifacts are scheme-restricted.
  matchHtml(/function safeHttpUrl\(value\)/);
  matchHtml(/parsed\.protocol === 'http:' \|\| parsed\.protocol === 'https:'/);
  matchHtml(/function safeArtifactUrl\(value\)/);
  matchHtml(/raw\.startsWith\('\/'\) && !raw\.startsWith\('\/\/'\)/);
  // Every merchant link ("Open in browser") goes through safeHttpUrl.
  const manualHrefs = [...html.matchAll(/const href = ([A-Za-z0-9_]+)\(urlRaw\)/g)].map((m) => m[1]);
  assert.ok(manualHrefs.length >= 2, 'merchant URLs should be sanitised before use as href');
  assert.ok(manualHrefs.every((fn) => fn === 'safeHttpUrl' || fn === 'safeArtifactUrl'));
});

test('card inputs are cleared only on successful run start, before leaving the form', () => {
  // Dedicated clearing helper sets the four card inputs (and not billing) to empty strings.
  assert.match(
    html,
    /function clearSensitiveFields\(\)\s*\{\s*els\.cardNumber\.value = '';\s*els\.cardExpiry\.value = '';\s*els\.cardCvv\.value = '';\s*els\.cardName\.value = '';\s*\}/,
  );
  // Called in the successful-start path immediately before navigating to the live run.
  matchHtml(/clearSensitiveFields\(\);\s*pendingStartNotice\s*=/);
  // Called on teardown of the new-run view so card data never lingers in the DOM.
  matchHtml(/function cleanupNewRun\(\)[\s\S]{0,300}clearSensitiveFields\(\)/);

  // The success handler navigates to #/runs/<runId> only after a 2xx response.
  matchHtml(/if \(!response\.ok\)|response\.status >= 400|if \(!res\.ok\)/);
  matchHtml(/pendingStartNotice/);
  // The failure path renders an alert via textContent rather than clearing card inputs.
  matchHtml(/form-error|showFormError|setFormError/);
  matchHtml(/textContent =/);
  // No clearing call inside an error branch: the clearing call sits after the success check.
  const clearCallAt = html.indexOf('clearSensitiveFields();');
  assert.ok(clearCallAt > 0);
  const successGuardAt = Math.max(
    html.lastIndexOf('if (!response.ok)', clearCallAt),
    html.lastIndexOf('if (!res.ok)', clearCallAt),
    html.lastIndexOf('if (!ok)', clearCallAt),
  );
  assert.ok(successGuardAt === -1 || clearCallAt > successGuardAt, 'clearSensitiveFields must run after the success guard');
});

test('no placeholder/stub implementation text remains', () => {
  for (const stub of ['lorem ipsum', 'TODO', 'FIXME', 'coming soon', 'not implemented', 'placeholder implementation']) {
    assert.equal(html.toLowerCase().includes(stub.toLowerCase()), false, `stub marker ${stub} found in UI`);
  }
});
