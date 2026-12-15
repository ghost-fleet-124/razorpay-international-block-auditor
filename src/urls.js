'use strict';

/**
 * Target-URL input handling: CSV parsing, URL normalisation, and the combined
 * `parseTargets()` used by `POST /api/runs`.
 *
 * Inputs:
 *   - `urlsText`: one target per line, `url` or `url | proxy`; blank lines and
 *     `#` comment lines are ignored.
 *   - `csvText`: CSV with a `url` / `website` / `site` / `merchant` column and
 *     an optional `proxy` / `proxy_url` / `proxyurl` column. Headerless CSV is
 *     treated as `url[,proxy]`.
 *
 * Security: ignored entries never contain proxy credentials. Every raw string
 * placed in `ignored[].raw` is sanitised so any userinfo (`user:pass@`) in a
 * URL or proxy is removed.
 */

const { normalizeProxy, proxyToRaw, isNormalizedProxy } = require('./proxy');

/** Recognised CSV URL column names (normalised: lowercase, no spaces/_/-). */
const URL_COLUMN_CANDIDATES = Object.freeze([
  'url',
  'website',
  'site',
  'merchant',
  'websiteurl',
  'siteurl',
  'merchanturl',
]);

/** Recognised CSV proxy column names (normalised: lowercase, no spaces/_/-). */
const PROXY_COLUMN_CANDIDATES = Object.freeze(['proxy', 'proxyurl']);

/** Schemes that are never valid target URLs; rejected with a clear message. */
const NON_HTTP_SCHEME_NAMES = new Set([
  'ftp',
  'ftps',
  'sftp',
  'file',
  'javascript',
  'data',
  'mailto',
  'tel',
  'sms',
  'ws',
  'wss',
  'about',
  'blob',
  'vbscript',
  'chrome',
  'edge',
  'irc',
  'ssh',
  'ldap',
  'news',
  'gopher',
  'socks',
  'socks4',
  'socks5',
  'socks5h',
]);

const MAX_URL_LENGTH = 4096;

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Normalise a CSV header cell for matching: trim, lowercase, drop BOM, and
 * remove spaces / underscores / hyphens (`Proxy URL` → `proxyurl`).
 *
 * @param {unknown} cell
 * @returns {string}
 */
function normalizeHeaderCell(cell) {
  return String(cell == null ? '' : cell)
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/**
 * Remove userinfo (`user:pass@`) from a single URL- or proxy-like string.
 *
 * - `http://user:pass@host:8080/path?x=1` → `http://host:8080/path?x=1`
 * - `user:pass@host:8080` → `host:8080`
 * - `:pass@host:8080` → `host:8080`
 * - `https://example.com/path@x` → unchanged (`@` is in the path, not authority)
 * - `user@example.com` → unchanged (looks like an email address, not credentials)
 *
 * Only the authority's userinfo is dropped, so scheme/host/port/path survive.
 * This is used both for display (`ignored[].raw`) and as a defensive guarantee
 * that proxy credentials can never be echoed back in ignored output.
 *
 * @param {unknown} text
 * @returns {string}
 */
function redactUserinfo(text) {
  const value = String(text == null ? '' : text).trim();
  if (!value || !value.includes('@')) return value;

  // 1) Explicit-scheme URLs. A malformed password may contain '/', '?', '#'
  //    (e.g. http://alice:pa/ss@proxy.example:8080), which defeats a strict
  //    authority parse. Treat everything up to the last '@' as userinfo when
  //    the prefix contains ':' (user:pass) or has no path separator (user@host).
  //    A plain email embedded in a normal path (no ':' before '@') is preserved.
  let result = value.replace(
    /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s|]+)/g,
    (match, scheme, rest) => {
      const at = rest.lastIndexOf('@');
      if (at === -1) return match;
      const before = rest.slice(0, at);
      const after = rest.slice(at + 1);
      if (before.includes(':') || !before.includes('/')) {
        return `${scheme}${after}`;
      }
      return match;
    }
  );

  // 2) Bare credential strings without a scheme: user:pass@host, including
  //    passwords containing '/', '?', or '#'. Preserve any text before the
  //    credential token (e.g. "not a url alice:secret@host").
  result = result.replace(/(^|[\s|])([^\s|]*:[^\s|]*@)/g, '$1');
  return result;
}

/**
 * Build the display-safe `raw` text for an ignored textarea line from its URL
 * and proxy parts. Credentials are removed from both.
 *
 * @param {string} urlRaw
 * @param {string} proxyRaw
 * @param {string} fallback Original trimmed line (already credential-free only
 *   after redaction; used for malformed lines such as a lone `|`).
 * @returns {string}
 */
function buildTextareaRaw(urlRaw, proxyRaw, fallback) {
  const urlPart = redactUserinfo(urlRaw);
  const proxyPart = proxyRaw ? redactUserinfo(proxyRaw) : '';
  if (proxyPart) {
    const display = urlPart ? `${urlPart} | ${proxyPart}` : `| ${proxyPart}`;
    return display.trim();
  }
  if (urlPart) return urlPart;
  return redactUserinfo(fallback);
}

/**
 * Build the display-safe `raw` text for an ignored CSV record. Trailing empty
 * cells are dropped; every cell passes through `redactUserinfo`.
 *
 * @param {string[]} row
 * @param {number} urlCol
 * @param {number} proxyCol
 * @returns {string}
 */
function buildCsvRaw(row, urlCol, proxyCol) {
  const cells = row.map((cell) => redactUserinfo(String(cell == null ? '' : cell).trim()));
  while (cells.length > 1 && cells[cells.length - 1] === '') cells.pop();
  // The URL and proxy cells are already credential-free; extra columns are
  // scrubbed too by the map above.
  void urlCol;
  void proxyCol;
  return cells.join(', ');
}

/* -------------------------------------------------------------------------- */
/* CSV parser                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Robust RFC-4180-style CSV parser.
 *
 * Supported: quoted fields (commas/newlines inside quotes), escaped quotes
 * (`""` → `"`), CRLF / LF / CR line endings, optional UTF-8 BOM, whitespace
 * after a closing quote before the delimiter. Blank physical lines are skipped;
 * genuinely empty quoted fields (`""`) and rows of empty fields (`,,`) are
 * preserved.
 *
 * @param {unknown} text Raw CSV text.
 * @returns {string[][]} Rows of field strings (no trailing empty row for a
 *   trailing newline).
 */
function parseCsvRows(text) {
  const source = String(text == null ? '' : text);
  if (source === '') return [];
  const input = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let justClosedQuote = false;
  let fieldStarted = false;

  const commitField = () => {
    row.push(field);
    field = '';
    justClosedQuote = false;
    fieldStarted = false;
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (justClosedQuote) {
      // Tolerate spaces/tabs between a closing quote and the delimiter.
      if (ch === ' ' || ch === '\t') continue;
      justClosedQuote = false;
      // Fall through so the delimiter/newline is handled below.
    }

    if (ch === ',') {
      commitField();
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && next === '\n') i += 1;
      // Skip a physically blank line (nothing was started in this record).
      if (row.length > 0 || fieldStarted || field !== '') {
        commitField();
        rows.push(row);
      }
      row = [];
      field = '';
      justClosedQuote = false;
      fieldStarted = false;
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  // Flush the final record unless the input ended exactly on a row break.
  if (inQuotes || fieldStarted || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

/* -------------------------------------------------------------------------- */
/* URL normalisation                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Normalise one target URL.
 *
 * - Bare hosts/host:port/paths receive `https://`.
 * - Only `http:` and `https:` are accepted.
 * - The hash/fragment is stripped.
 * - Trailing slashes are removed from the path for dedupe (`https://a/` and
 *   `https://a` are the same target; `.../path/` → `.../path`). A root path is
 *   kept as `/` when a query string is present (`https://a/?x=1`), so both
 *   `https://a?x=1` and `https://a/?x=1` canonicalise to the same URL.
 * - Path and query are otherwise preserved; scheme/host are lowercased and the
 *   default port is elided by the URL parser.
 * - Any userinfo (`user:pass@`) embedded in the target URL is dropped so
 *   credentials are never persisted to SQLite, artifacts, or exports.
 * - `domain` is the lowercase hostname (bracketed for IPv6 literals).
 *
 * @param {unknown} raw Raw URL text.
 * @returns {{ url: string, domain: string }}
 * @throws {Error} With a user-safe message.
 */
function normalizeTargetUrl(raw) {
  let input;
  if (raw === undefined || raw === null) throw new Error('URL is empty.');
  if (typeof raw === 'string') input = raw.trim();
  else if (typeof raw === 'number' || typeof raw === 'boolean') input = String(raw).trim();
  else throw new Error('URL must be a string.');
  if (!input) throw new Error('URL is empty.');
  if (input.length > MAX_URL_LENGTH) throw new Error('URL is too long.');

  let candidate;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input)) {
    candidate = input;
  } else if (input.startsWith('//')) {
    candidate = `https:${input}`;
  } else {
    // No `://`. Decide between a non-HTTP scheme (`javascript:`, `mailto:`,
    // `ftp:foo`, ...) and a bare host / host:port / user:pass@host:port.
    const schemeLike = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(input);
    if (schemeLike) {
      const before = schemeLike[1];
      const after = input.slice(schemeLike[0].length);
      if (NON_HTTP_SCHEME_NAMES.has(before.toLowerCase())) {
        throw new Error('Only http and https URLs are supported.');
      }
      const at = input.lastIndexOf('@');
      const afterAt = at === -1 ? '' : input.slice(at + 1);
      const hostAfterAt =
        afterAt !== '' &&
        (/^[^/?#]*[.:]/.test(afterAt) || /^localhost(?:[:/?#]|$)/i.test(afterAt) || afterAt.startsWith('['));
      const looksLikeHostPort =
        input.startsWith('[') ||
        before.includes('.') ||
        before.toLowerCase() === 'localhost' ||
        /^\d+$/.test(before) ||
        /^\d+(?:[/?#]|$)/.test(after) ||
        hostAfterAt;
      if (!looksLikeHostPort) {
        throw new Error('Only http and https URLs are supported.');
      }
    }
    candidate = `https://${input}`;
  }

  // Reject URLs with an empty authority such as `https:///path` (the WHATWG
  // parser would otherwise silently treat `path` as the hostname).
  const schemeEnd = candidate.indexOf('://');
  if (schemeEnd === -1) throw new Error('Invalid URL.');
  const afterScheme = candidate.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (!authority || authority.startsWith(':')) throw new Error('Invalid URL.');

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Invalid URL. Use a full http:// or https:// address or a bare hostname such as example.com.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are supported.');
  }
  if (!parsed.hostname || parsed.hostname === '.' || parsed.hostname === '..') {
    throw new Error('URL is missing a hostname.');
  }

  const domain = parsed.hostname.toLowerCase();

  // Strip trailing slashes from the path; keep a bare '/' only when a query is
  // present so `https://a?x=1` and `https://a/?x=1` canonicalise identically.
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname === '' && parsed.search) pathname = '/';

  // Rebuild without the hash; `parsed.host` is lowercased and keeps a non-default
  // port, `parsed.search` is the raw query string (including '?').
  const url = `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}`;

  return { url, domain };
}

/* -------------------------------------------------------------------------- */
/* parseTargets                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Validate/resolve the fallback proxy passed to `parseTargets`.
 *
 * Accepts a raw proxy string or a normalised proxy object (the output of
 * `validateRunRequest().value.options.proxy`). Empty / null values mean "no
 * default proxy". Invalid values throw a user-safe `Error` prefixed with
 * `Invalid default proxy:`; per-target proxy failures are reported in
 * `ignored` instead.
 *
 * @param {unknown} defaultProxy
 * @returns {string | null} Canonical raw proxy string (`scheme://[user:pass@]host:port`) or null.
 */
function resolveDefaultProxy(defaultProxy) {
  if (defaultProxy === undefined || defaultProxy === null) return null;

  if (typeof defaultProxy === 'string') {
    const text = defaultProxy.trim();
    if (text === '') return null;
    try {
      return proxyToRaw(normalizeProxy(text));
    } catch (err) {
      throw new Error(`Invalid default proxy: ${err.message}`);
    }
  }

  if (isNormalizedProxy(defaultProxy)) {
    try {
      return proxyToRaw(defaultProxy);
    } catch (err) {
      throw new Error(`Invalid default proxy: ${err.message}`);
    }
  }

  throw new Error('Invalid default proxy: Proxy value must be a proxy URL string or a normalised proxy object.');
}

/**
 * Resolve the effective target limit. `undefined`/`null`/non-numeric → no limit
 * (`Infinity`); numeric values are truncated and clamped at 0.
 *
 * @param {unknown} maxUrls
 * @returns {number}
 */
function resolveMaxUrls(maxUrls) {
  if (maxUrls === undefined || maxUrls === null || maxUrls === '') return Infinity;
  const numeric = Number(maxUrls);
  if (!Number.isFinite(numeric)) return Infinity;
  return Math.max(0, Math.trunc(numeric));
}

/**
 * Parse target URLs from the textarea and/or CSV input.
 *
 * Behaviour:
 * - Textarea lines are processed first, then CSV records; duplicates are
 *   resolved first-wins in that order.
 * - `url | proxy` lines and the CSV proxy column are validated with
 *   `normalizeProxy`; a bad per-site proxy ignores that line (it never silently
 *   falls back to the default proxy). A line without a per-site proxy receives
 *   `defaultProxy` when one is configured.
 * - Per-site and default proxies are canonicalised to a raw
 *   `scheme://[user:pass@]host:port` string, which `session.js` accepts directly
 *   (it normalises either a raw string or a normalised object).
 * - Duplicates are ignored with reason `Duplicate URL`.
 * - Valid targets beyond `maxUrls` are ignored with reason
 *   `Run limit of N URLs exceeded`.
 * - Every ignored entry is `{ line, raw, reason }`: `line` is the 1-based
 *   textarea line number or CSV record number (the header row, when present,
 *   is record 1), and `raw` is display text with proxy credentials removed.
 *
 * @param {{
 *   urlsText?: string,
 *   csvText?: string,
 *   defaultProxy?: string | { server: string, username?: string | null, password?: string | null } | null,
 *   maxUrls?: number
 * }} [input]
 * @returns {{ targets: Array<{ url: string, domain: string, proxy: string | null }>, ignored: Array<{ line: number, raw: string, reason: string }> }}
 * @throws {Error} When `defaultProxy` is invalid.
 */
function parseTargets(input) {
  const options = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const urlsText = options.urlsText == null ? '' : String(options.urlsText);
  const csvText = options.csvText == null ? '' : String(options.csvText);
  const limit = resolveMaxUrls(options.maxUrls);
  const defaultProxyRaw = resolveDefaultProxy(options.defaultProxy);

  /** @type {Array<{ url: string, domain: string, proxy: string | null }>} */
  const targets = [];
  /** @type {Array<{ line: number, raw: string, reason: string }>} */
  const ignored = [];
  /** Normalised URLs of valid (URL + proxy) records already seen — first wins. */
  const seen = new Set();

  /**
   * Validate and record one candidate target.
   *
   * @param {{ line: number, raw: string, urlRaw: string, proxyRaw: string }} candidate
   */
  const addCandidate = (candidate) => {
    const { line, raw, urlRaw, proxyRaw } = candidate;

    if (!urlRaw) {
      ignored.push({ line, raw, reason: 'Missing URL.' });
      return;
    }

    let normalizedUrl;
    try {
      normalizedUrl = normalizeTargetUrl(urlRaw);
    } catch (err) {
      ignored.push({ line, raw, reason: err && err.message ? err.message : 'Invalid URL.' });
      return;
    }

    let targetProxy = defaultProxyRaw;
    if (proxyRaw) {
      try {
        targetProxy = proxyToRaw(normalizeProxy(proxyRaw));
      } catch (err) {
        ignored.push({
          line,
          raw,
          reason: `Invalid proxy: ${err && err.message ? err.message : 'Invalid proxy URL.'}`,
        });
        return;
      }
    }

    if (seen.has(normalizedUrl.url)) {
      ignored.push({ line, raw, reason: 'Duplicate URL' });
      return;
    }
    seen.add(normalizedUrl.url);

    if (targets.length >= limit) {
      ignored.push({ line, raw, reason: `Run limit of ${limit} URLs exceeded` });
      return;
    }

    targets.push({ url: normalizedUrl.url, domain: normalizedUrl.domain, proxy: targetProxy });
  };

  /* ---------------------------- textarea lines --------------------------- */
  if (urlsText.trim() !== '') {
    const lines = urlsText.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const pipeAt = rawLine.indexOf('|');
      let urlRaw;
      let proxyRaw;
      if (pipeAt === -1) {
        urlRaw = trimmed;
        proxyRaw = '';
      } else {
        urlRaw = rawLine.slice(0, pipeAt).trim();
        proxyRaw = rawLine.slice(pipeAt + 1).trim();
      }

      addCandidate({
        line: i + 1,
        raw: buildTextareaRaw(urlRaw, proxyRaw, trimmed),
        urlRaw,
        proxyRaw,
      });
    }
  }

  /* -------------------------------- CSV rows ----------------------------- */
  if (csvText.trim() !== '') {
    const rows = parseCsvRows(csvText);
    if (rows.length > 0) {
      const header = rows[0].map(normalizeHeaderCell);
      let urlCol = 0;
      let proxyCol = 1;
      let firstDataRow = 0;

      // Prefer an explicit `url` column over aliases when several are present.
      let detectedUrlCol = -1;
      for (const candidateName of URL_COLUMN_CANDIDATES) {
        const idx = header.indexOf(candidateName);
        if (idx !== -1) {
          detectedUrlCol = idx;
          break;
        }
      }

      if (detectedUrlCol !== -1) {
        urlCol = detectedUrlCol;
        proxyCol = -1;
        for (const candidateName of PROXY_COLUMN_CANDIDATES) {
          const idx = header.indexOf(candidateName);
          if (idx !== -1) {
            proxyCol = idx;
            break;
          }
        }
        firstDataRow = 1;
      }

      for (let r = firstDataRow; r < rows.length; r += 1) {
        const row = rows[r];
        // Skip records that contain only empty cells.
        if (row.every((cell) => String(cell == null ? '' : cell).trim() === '')) continue;

        const urlRaw = String(row[urlCol] == null ? '' : row[urlCol]).trim();
        const proxyRaw = proxyCol >= 0 ? String(row[proxyCol] == null ? '' : row[proxyCol]).trim() : '';

        addCandidate({
          line: r + 1, // 1-based CSV record number (header is record 1 when present)
          raw: buildCsvRaw(row, urlCol, proxyCol),
          urlRaw,
          proxyRaw,
        });
      }
    }
  }

  return { targets, ignored };
}

module.exports = {
  parseCsvRows,
  normalizeTargetUrl,
  parseTargets,
  // Exported for the server's logging/redirect helpers and for tests.
  redactUserinfo,
};
