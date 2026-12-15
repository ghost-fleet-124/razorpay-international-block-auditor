'use strict';

/**
 * Proxy URL parsing/normalisation.
 *
 * Supported schemes: `http://`, `https://`, `socks4://`, `socks5://`.
 * A bare `host:port` (optionally with `user:pass@`) is treated as `http://`.
 *
 * Security rules:
 * - `server` and `display` never contain credentials.
 * - Error messages never echo the raw proxy URL (which may contain a password).
 * - `displayProxy()` defensively strips any userinfo it is handed.
 *
 * A normalised proxy looks like:
 *   { server: 'http://proxy.example:8080', username: 'user'|null,
 *     password: 'pass'|null, display: 'http://proxy.example:8080' }
 *
 * `server` is directly usable as Playwright's `proxy.server`; the optional
 * `username` / `password` fields map to Playwright's proxy auth. `display` is
 * safe to show in the UI and write to logs.
 */

/** Proxy schemes accepted by the auditor (lowercase). */
const SUPPORTED_PROXY_SCHEMES = Object.freeze(['http', 'https', 'socks4', 'socks5']);

const SCHEME_WITH_SLASHES_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
const SCHEME_LIKE_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const HOSTNAME_SAFE_RE = /^[A-Za-z0-9._~-]+$/;

/**
 * Keep only scheme-safe characters for error messages.
 *
 * @param {string} value
 * @returns {string}
 */
function safeSchemeLabel(value) {
  const cleaned = String(value || '').replace(/[^A-Za-z0-9+.-]/g, '').slice(0, 24);
  return cleaned || 'unknown';
}

/**
 * Percent-decode a URL credential, tolerating malformed sequences.
 *
 * @param {string} value
 * @returns {string}
 */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Extract the authority (`[userinfo@]host[:port]`) portion of a candidate URL
 * string. Used to recover an explicitly supplied port even when the WHATWG URL
 * parser elides the scheme's default port (for example `http://host:80`).
 *
 * @param {string} candidate `scheme://...` string.
 * @returns {string}
 */
function extractAuthority(candidate) {
  const marker = candidate.indexOf('://');
  if (marker === -1) return '';
  const rest = candidate.slice(marker + 3);
  const end = rest.search(/[/?#]/);
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * Parse a proxy string into `{ server, username, password, display }`.
 *
 * @param {string} raw Proxy URL or bare `host:port` (optionally with credentials).
 * @returns {{ server: string, username: string | null, password: string | null, display: string }}
 * @throws {Error} With a user-safe message (never includes credentials).
 */
function normalizeProxy(raw) {
  if (raw === undefined || raw === null) {
    throw new Error('Proxy URL is empty.');
  }
  if (typeof raw !== 'string') {
    throw new Error('Proxy URL must be a string.');
  }
  const input = raw.trim();
  if (!input) {
    throw new Error('Proxy URL is empty.');
  }

  let candidate;
  const schemeMatch = SCHEME_WITH_SLASHES_RE.exec(input);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (!SUPPORTED_PROXY_SCHEMES.includes(scheme)) {
      throw new Error(
        `Unsupported proxy scheme "${safeSchemeLabel(schemeMatch[1])}". Use http, https, socks4, or socks5.`,
      );
    }
    candidate = `${scheme}://${input.slice(schemeMatch[0].length)}`;
  } else if (input.startsWith('//')) {
    candidate = `http:${input}`;
  } else {
    // No `://`. Decide whether this is a non-HTTP scheme (e.g. `ftp:foo`,
    // `javascript:...`) or a bare host:port / user:pass@host:port.
    let treatedAsBare = true;
    if (SCHEME_LIKE_RE.test(input)) {
      const colonAt = input.indexOf(':');
      const before = input.slice(0, colonAt);
      const after = input.slice(colonAt + 1);
      const looksLikeHost =
        input.includes('@') ||
        input.startsWith('[') ||
        before.includes('.') ||
        before.toLowerCase() === 'localhost' ||
        /^\d+$/.test(before) ||
        /^\d+(?:[/?#]|$)/.test(after);
      if (!looksLikeHost) {
        treatedAsBare = false;
        throw new Error(
          `Unsupported proxy scheme "${safeSchemeLabel(before)}". Use http, https, socks4, or socks5.`,
        );
      }
    }
    if (treatedAsBare) candidate = `http://${input}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(
      'Invalid proxy URL. Use the form scheme://[user:pass@]host:port, for example http://proxy.example:8080.',
    );
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (!SUPPORTED_PROXY_SCHEMES.includes(scheme)) {
    throw new Error(
      `Unsupported proxy scheme "${safeSchemeLabel(scheme)}". Use http, https, socks4, or socks5.`,
    );
  }

  // Proxy URLs are origin-only; a path / query / fragment almost always means
  // the user pasted the wrong thing.
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('Proxy URL must not include a path, query, or fragment.');
  }

  const authority = extractAuthority(candidate);
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  let portText = '';
  let hostText = hostPort;

  if (hostPort.startsWith('[')) {
    const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostPort);
    if (!ipv6) {
      throw new Error(
        'Invalid proxy URL. Use the form scheme://[user:pass@]host:port, for example http://proxy.example:8080.',
      );
    }
    hostText = `[${ipv6[1]}]`;
    portText = ipv6[2] || '';
  } else {
    const hostOnly = /^([^:]+)(?::(\d+))?$/.exec(hostPort);
    if (!hostOnly) {
      throw new Error(
        'Invalid proxy URL. Use the form scheme://[user:pass@]host:port, for example http://proxy.example:8080.',
      );
    }
    hostText = hostOnly[1];
    portText = hostOnly[2] || '';
  }

  if (!hostText || !parsed.hostname) {
    throw new Error('Proxy URL is missing a host.');
  }
  if (hostText.includes(' ') || hostText.includes('\t')) {
    throw new Error('Proxy URL is missing a host.');
  }
  // The WHATWG parser already validated the hostname; this is a belt-and-braces
  // check that also rejects whitespace-only hosts.
  if (!HOSTNAME_SAFE_RE.test(parsed.hostname) && !parsed.hostname.startsWith('[')) {
    throw new Error('Proxy URL has an invalid host.');
  }

  if (!portText) {
    throw new Error('Proxy URL must include a port (for example http://proxy.example:8080).');
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Proxy port must be a number between 1 and 65535.');
  }

  const host = parsed.hostname;
  const server = `${scheme}://${host}:${port}`;
  const username = parsed.username ? safeDecode(parsed.username) : null;
  const password = parsed.password ? safeDecode(parsed.password) : null;

  return {
    server,
    username,
    password,
    display: server,
  };
}

/**
 * Detect objects shaped like the result of `normalizeProxy()`.
 *
 * @param {unknown} value
 * @returns {value is { server: string, username?: string | null, password?: string | null, display?: string }}
 */
function isNormalizedProxy(value) {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value) && typeof value.server === 'string' && value.server !== '',
  );
}

/**
 * Serialise a normalised proxy (or raw proxy string) back into a single raw URL
 * of the form `scheme://user:pass@host:port`. Used only for in-memory handoff
 * between modules; never log the return value because it may contain
 * credentials.
 *
 * @param {{ server: string, username?: string | null, password?: string | null } | string} proxy
 * @returns {string}
 * @throws {Error} When the input cannot be normalised.
 */
function proxyToRaw(proxy) {
  if (typeof proxy === 'string') {
    const normalized = normalizeProxy(proxy);
    return proxyToRaw(normalized);
  }
  if (!isNormalizedProxy(proxy)) {
    throw new Error('Proxy value must be a proxy URL string or a normalised proxy object.');
  }

  // Re-validate the core `server` by round-tripping it through normalizeProxy so
  // a hand-built object can never smuggle credentials into `server` or produce
  // an invalid Playwright proxy configuration.
  const base = normalizeProxy(proxy.server);
  const username = typeof proxy.username === 'string' ? proxy.username : '';
  const password = typeof proxy.password === 'string' ? proxy.password : '';
  let userinfo = '';
  if (username !== '' && password !== '') {
    userinfo = `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`;
  } else if (username !== '') {
    userinfo = `${encodeURIComponent(username)}@`;
  } else if (password !== '') {
    userinfo = `:${encodeURIComponent(password)}@`;
  }
  return base.server.replace(/^([a-z][a-z0-9+.-]*:\/\/)/i, `$1${userinfo}`);
}

/**
 * Strip any `scheme://userinfo@` credentials from an arbitrary string. Used as
 * a defensive fallback so the display/log helpers can never leak secrets.
 *
 * @param {string} value
 * @returns {string}
 */
function stripCredentials(value) {
  return String(value == null ? '' : value).replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@\s]*@/g, '$1');
}

/**
 * Produce a safe display string for a normalised proxy (or `null`).
 *
 * Accepts a normalised proxy object, a raw proxy string (best effort), or
 * `null`/`undefined`. The result never contains credentials.
 *
 * @param {{ display?: string, server?: string } | string | null | undefined} proxy
 * @returns {string | null}
 */
function displayProxy(proxy) {
  if (proxy === undefined || proxy === null) return null;

  if (typeof proxy === 'string') {
    const text = proxy.trim();
    if (!text) return null;
    try {
      return normalizeProxy(text).display;
    } catch {
      const stripped = stripCredentials(text);
      if (!stripped) return null;
      // Prefer an origin-only display; fall back to the credential-free text.
      const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s]+/.exec(stripped);
      return match ? match[0] : stripped.replace(/@/g, '');
    }
  }

  if (typeof proxy === 'object') {
    if (typeof proxy.display === 'string' && proxy.display.trim() !== '' && !proxy.display.includes('@')) {
      return proxy.display.trim();
    }
    if (typeof proxy.server === 'string' && proxy.server.trim() !== '') {
      const stripped = stripCredentials(proxy.server.trim());
      const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s]+/.exec(stripped);
      const result = match ? match[0] : stripped.replace(/@/g, '');
      return result || null;
    }
  }

  return null;
}

module.exports = {
  normalizeProxy,
  displayProxy,
  proxyToRaw,
  isNormalizedProxy,
  SUPPORTED_PROXY_SCHEMES,
};
