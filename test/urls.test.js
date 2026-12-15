'use strict';

/**
 * Unit tests for src/urls.js (CSV parsing, URL normalisation, target/proxy list parsing) and
 * src/proxy.js (proxy normalisation/display, never leaking credentials).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const urls = require(path.join(__dirname, '..', 'src', 'urls.js'));
const proxy = require(path.join(__dirname, '..', 'src', 'proxy.js'));

const { parseCsvRows, normalizeTargetUrl, parseTargets } = urls;
const { normalizeProxy, displayProxy, proxyToRaw, isNormalizedProxy } = proxy;

/* ========================================================================== */
/* parseCsvRows                                                               */
/* ========================================================================== */

test('parseCsvRows parses simple, CRLF, BOM and quoted CSV', () => {
  assert.deepEqual(parseCsvRows('a,b\n1,2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsvRows('a,b\r\n1,2\r\n'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsvRows('\uFEFFa,b\n1,2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(
    parseCsvRows('url,proxy\n"https://a.example/x,y","http://u:p@proxy.example:8080"'),
    [
      ['url', 'proxy'],
      ['https://a.example/x,y', 'http://u:p@proxy.example:8080'],
    ],
  );
  assert.deepEqual(parseCsvRows('"say ""hi""",b'), [['say "hi"', 'b']]);
  assert.deepEqual(parseCsvRows('"line1\nline2",b'), [['line1\nline2', 'b']]);
  assert.deepEqual(parseCsvRows('"a" ,b'), [['a', 'b']]);
});

test('parseCsvRows handles blank lines, trailing newlines and empty fields', () => {
  assert.deepEqual(parseCsvRows('a\n\nb\n'), [['a'], ['b']]);
  assert.deepEqual(parseCsvRows('a,b\n'), [['a', 'b']]);
  assert.deepEqual(parseCsvRows('a,'), [['a', '']]);
  assert.deepEqual(parseCsvRows('a,b,'), [['a', 'b', '']]);
  assert.deepEqual(parseCsvRows('a,,b'), [['a', '', 'b']]);
  assert.deepEqual(parseCsvRows(''), []);
  assert.deepEqual(parseCsvRows(null), []);
  assert.deepEqual(parseCsvRows(undefined), []);
});

/* ========================================================================== */
/* normalizeTargetUrl                                                         */
/* ========================================================================== */

test('normalizeTargetUrl adds https:// to bare hosts and normalises scheme/host/default port', () => {
  assert.deepEqual(normalizeTargetUrl('example.com'), { url: 'https://example.com', domain: 'example.com' });
  assert.deepEqual(normalizeTargetUrl('  example.com  '), { url: 'https://example.com', domain: 'example.com' });
  assert.deepEqual(normalizeTargetUrl('https://Example.COM/Path?x=1#frag'), {
    url: 'https://example.com/Path?x=1',
    domain: 'example.com',
  });
  assert.deepEqual(normalizeTargetUrl('HTTP://EXAMPLE.COM'), { url: 'http://example.com', domain: 'example.com' });
  assert.deepEqual(normalizeTargetUrl('example.com:8443/path'), {
    url: 'https://example.com:8443/path',
    domain: 'example.com',
  });
  assert.deepEqual(normalizeTargetUrl('localhost:4173/pay'), { url: 'https://localhost:4173/pay', domain: 'localhost' });
  assert.deepEqual(normalizeTargetUrl('127.0.0.1:5000'), { url: 'https://127.0.0.1:5000', domain: '127.0.0.1' });
  assert.deepEqual(normalizeTargetUrl('//example.com/a'), { url: 'https://example.com/a', domain: 'example.com' });
  assert.deepEqual(normalizeTargetUrl('https://example.com:443/a'), { url: 'https://example.com/a', domain: 'example.com' });
  assert.deepEqual(normalizeTargetUrl('http://[::1]:8080/a'), { url: 'http://[::1]:8080/a', domain: '[::1]' });
});

test('normalizeTargetUrl strips hashes and trailing slashes for dedupe while preserving path/query', () => {
  assert.deepEqual(normalizeTargetUrl('http://example.com:8080/a/'), {
    url: 'http://example.com:8080/a',
    domain: 'example.com',
  });
  assert.deepEqual(normalizeTargetUrl('https://example.com/'), { url: 'https://example.com', domain: 'example.com' });
  assert.deepEqual(normalizeTargetUrl('https://example.com/a/b?x=1&y=2#h'), {
    url: 'https://example.com/a/b?x=1&y=2',
    domain: 'example.com',
  });
  // Root path with a query keeps the '/' so both spellings dedupe to the same target.
  assert.deepEqual(normalizeTargetUrl('https://example.com/?x=1'), {
    url: 'https://example.com/?x=1',
    domain: 'example.com',
  });
  assert.deepEqual(normalizeTargetUrl('https://example.com?x=1'), {
    url: 'https://example.com/?x=1',
    domain: 'example.com',
  });
  assert.deepEqual(normalizeTargetUrl('https://example.com/Path/'), {
    url: 'https://example.com/Path',
    domain: 'example.com',
  });
});

test('normalizeTargetUrl drops userinfo so credentials are never persisted', () => {
  assert.deepEqual(normalizeTargetUrl('http://user:pass@example.com/path'), {
    url: 'http://example.com/path',
    domain: 'example.com',
  });
  assert.deepEqual(normalizeTargetUrl('https://user@example.com'), {
    url: 'https://example.com',
    domain: 'example.com',
  });
  assert.equal(normalizeTargetUrl('http://user:pass@example.com/path').url.includes('pass'), false);
});

test('normalizeTargetUrl rejects non-http(s) schemes, empty/invalid input', () => {
  const bad = [
    ['ftp://bad.example', /Only http and https URLs are supported/],
    ['javascript:alert(1)', /Only http and https URLs are supported/],
    ['mailto:a@b.com', /Only http and https URLs are supported/],
    ['ftp:foo', /Only http and https URLs are supported/],
    ['', /URL is empty/],
    ['   ', /URL is empty/],
    [null, /URL is empty/],
    ['https://', /Invalid URL/],
    ['http:///path', /Invalid URL/],
    ['not a url', /Invalid URL/],
    ['http://exa mple.com', /Invalid URL/],
    ['file:///c:/x', /Invalid URL/],
    ['http://.', /missing a hostname/],
    ['http://..', /missing a hostname/],
  ];
  for (const [input, pattern] of bad) {
    assert.throws(() => normalizeTargetUrl(input), pattern, `input ${JSON.stringify(input)}`);
  }
  assert.throws(() => normalizeTargetUrl({}), /URL must be a string/);
});

/* ========================================================================== */
/* parseTargets                                                               */
/* ========================================================================== */

test('parseTargets handles textarea lines, per-site proxies, comments, blanks and invalid lines', () => {
  const urlsText = [
    '# comment line',
    '',
    'https://one.example',
    'https://two.example/path | http://user:pass@proxy.example:8080',
    'three.example',
    'ftp://bad.example',
    'not a url',
    'https://one.example/',
    'https://four.example | not-a-proxy',
    'https://five.example | http://u:secret@bad',
  ].join('\n');
  const result = parseTargets({ urlsText });

  assert.deepEqual(result.targets, [
    { url: 'https://one.example', domain: 'one.example', proxy: null },
    {
      url: 'https://two.example/path',
      domain: 'two.example',
      proxy: 'http://user:pass@proxy.example:8080',
    },
    { url: 'https://three.example', domain: 'three.example', proxy: null },
  ]);

  assert.equal(result.ignored.length, 5);
  assert.deepEqual(
    result.ignored.map((entry) => entry.line),
    [6, 7, 8, 9, 10],
  );
  assert.equal(result.ignored[0].raw, 'ftp://bad.example');
  assert.match(result.ignored[0].reason, /Only http and https URLs are supported/);
  assert.equal(result.ignored[1].raw, 'not a url');
  assert.match(result.ignored[1].reason, /Invalid URL/);
  assert.equal(result.ignored[2].raw, 'https://one.example/');
  assert.equal(result.ignored[2].reason, 'Duplicate URL');
  assert.match(result.ignored[3].reason, /^Invalid proxy:/);
  assert.match(result.ignored[4].reason, /^Invalid proxy:/);
  // Proxy credentials must never be echoed in ignored entries.
  assert.equal(result.ignored[4].raw, 'https://five.example | http://bad');
  for (const entry of result.ignored) {
    assert.equal(entry.raw.includes('secret'), false, 'ignored raw must not contain proxy password');
    assert.equal(entry.raw.includes('user:pass'), false, 'ignored raw must not contain proxy credentials');
  }
});

test('parseTargets sanitises credentials in ignored URL and proxy cells', () => {
  const result = parseTargets({
    urlsText: [
      'ftp://user:secret@bad.example',
      'https://ok.example | http://u:secret@proxy.example:8080',
      'https://badproxy.example | ftp://u:secret@proxy.example:21',
      '|',
    ].join('\n'),
  });
  assert.deepEqual(result.targets, [
    { url: 'https://ok.example', domain: 'ok.example', proxy: 'http://u:secret@proxy.example:8080' },
  ]);
  const allRaw = result.ignored.map((i) => i.raw).join('\n');
  assert.equal(allRaw.includes('secret'), false);
  assert.equal(allRaw.includes('u:'), false);
  assert.equal(result.ignored[0].raw, 'ftp://bad.example');
  assert.equal(result.ignored[1].raw, 'https://badproxy.example | ftp://proxy.example:21');
  assert.equal(result.ignored[1].line, 3);
  assert.equal(result.ignored[2].raw, '|');
  assert.equal(result.ignored[2].reason, 'Missing URL.');
});

test('parseTargets supports a line ending in "|" and comment/blank variations', () => {
  const result = parseTargets({ urlsText: '  # indented comment\nhttps://a.example |\n\nhttps://b.example' });
  assert.deepEqual(result.targets, [
    { url: 'https://a.example', domain: 'a.example', proxy: null },
    { url: 'https://b.example', domain: 'b.example', proxy: null },
  ]);
  assert.deepEqual(result.ignored, []);
});

test('parseTargets parses CSV with recognized URL/proxy headers', () => {
  const cases = [
    ['url,proxy\nhttps://a.example,http://proxy.example:8080\nhttps://b.example,\nhttps://c.example', 'url'],
    ['website,proxy_url\nhttps://a.example,http://proxy.example:8080\nhttps://b.example,\nhttps://c.example', 'website'],
    ['site,proxyurl\nhttps://a.example,http://proxy.example:8080\nhttps://b.example,\nhttps://c.example', 'site'],
    ['merchant,proxy\nhttps://a.example,http://proxy.example:8080\nhttps://b.example,\nhttps://c.example', 'merchant'],
    ['id,merchant,proxy\n1,https://a.example,http://proxy.example:8080\n2,https://b.example,\n3,https://c.example,', 'merchant+id'],
    ['URL, Proxy\nhttps://a.example,http://proxy.example:8080\nhttps://b.example,\nhttps://c.example', 'spaced header'],
  ];
  for (const [csvText, label] of cases) {
    const result = parseTargets({ csvText });
    assert.deepEqual(
      result.targets,
      [
        { url: 'https://a.example', domain: 'a.example', proxy: 'http://proxy.example:8080' },
        { url: 'https://b.example', domain: 'b.example', proxy: null },
        { url: 'https://c.example', domain: 'c.example', proxy: null },
      ],
      `CSV variant ${label}`,
    );
    assert.deepEqual(result.ignored, [], `CSV variant ${label}`);
  }
});

test('parseTargets treats headerless CSV as url[,proxy]', () => {
  const result = parseTargets({
    csvText: 'https://a.example,http://p.example:8080\nhttps://b.example',
  });
  assert.deepEqual(result.targets, [
    { url: 'https://a.example', domain: 'a.example', proxy: 'http://p.example:8080' },
    { url: 'https://b.example', domain: 'b.example', proxy: null },
  ]);
  assert.deepEqual(result.ignored, []);
});

test('parseTargets supports quoted CSV fields containing commas', () => {
  const result = parseTargets({
    csvText: '"https://a.example/x,y","http://u:p@proxy.example:8080"',
  });
  assert.deepEqual(result.targets, [
    { url: 'https://a.example/x,y', domain: 'a.example', proxy: 'http://u:p@proxy.example:8080' },
  ]);
  assert.deepEqual(result.ignored, []);
});

test('parseTargets reports invalid CSV rows with 1-based record numbers and safe raw text', () => {
  const result = parseTargets({
    csvText: [
      'url,proxy',
      'ftp://bad.example,',
      ',http://p.example:8080',
      'not a url,',
      'https://ok.example,badproxy',
      '',
      'https://good.example,',
    ].join('\n'),
  });
  assert.deepEqual(result.targets, [{ url: 'https://good.example', domain: 'good.example', proxy: null }]);
  assert.deepEqual(
    result.ignored.map((entry) => entry.line),
    [2, 3, 4, 5],
  );
  assert.equal(result.ignored[0].raw, 'ftp://bad.example');
  assert.match(result.ignored[0].reason, /Only http and https URLs are supported/);
  assert.equal(result.ignored[1].raw, ', http://p.example:8080');
  assert.equal(result.ignored[1].reason, 'Missing URL.');
  assert.equal(result.ignored[2].raw, 'not a url');
  assert.match(result.ignored[2].reason, /Invalid URL/);
  assert.equal(result.ignored[3].raw, 'https://ok.example, badproxy');
  assert.match(result.ignored[3].reason, /^Invalid proxy:/);
});

test('parseTargets combines textarea and CSV, with textarea first and first-wins dedupe', () => {
  const result = parseTargets({
    urlsText: 'https://a.example',
    csvText: 'url\nhttps://a.example\nhttps://b.example',
  });
  assert.deepEqual(result.targets, [
    { url: 'https://a.example', domain: 'a.example', proxy: null },
    { url: 'https://b.example', domain: 'b.example', proxy: null },
  ]);
  assert.deepEqual(result.ignored, [{ line: 2, raw: 'https://a.example', reason: 'Duplicate URL' }]);
});

test('parseTargets dedupes equivalent URL spellings (trailing slash, hash, case, default port)', () => {
  const result = parseTargets({
    urlsText: [
      'https://example.com/',
      'https://example.com',
      'https://EXAMPLE.com#section',
      'https://example.com:443',
      'https://example.com/path/',
      'https://example.com/path',
    ].join('\n'),
  });
  assert.deepEqual(
    result.targets.map((t) => t.url),
    ['https://example.com', 'https://example.com/path'],
  );
  assert.equal(result.ignored.length, 4);
  assert.ok(result.ignored.every((entry) => entry.reason === 'Duplicate URL'));
  assert.deepEqual(
    result.ignored.map((entry) => entry.line),
    [2, 3, 4, 6],
  );
});

test('parseTargets applies the default proxy only to targets without a per-site proxy', () => {
  const result = parseTargets({
    urlsText: 'https://a.example\nhttps://b.example | http://proxy2.example:3128',
    defaultProxy: 'http://user:pass@global.example:8080',
  });
  assert.deepEqual(result.targets, [
    { url: 'https://a.example', domain: 'a.example', proxy: 'http://user:pass@global.example:8080' },
    { url: 'https://b.example', domain: 'b.example', proxy: 'http://proxy2.example:3128' },
  ]);

  // Normalised proxy object (from validateRunRequest) works too.
  const fromObj = parseTargets({
    urlsText: 'https://a.example',
    defaultProxy: {
      server: 'http://global.example:8080',
      username: 'u',
      password: 'p',
      display: 'http://global.example:8080',
    },
  });
  assert.deepEqual(fromObj.targets, [
    { url: 'https://a.example', domain: 'a.example', proxy: 'http://u:p@global.example:8080' },
  ]);
});

test('parseTargets rejects invalid defaultProxy with a credential-free error', () => {
  assert.throws(
    () => parseTargets({ urlsText: 'https://a.example', defaultProxy: 'ftp://u:secret@proxy.example:21' }),
    (err) => /^Invalid default proxy:/.test(err.message) && !err.message.includes('secret'),
  );
  assert.throws(
    () => parseTargets({ urlsText: 'https://a.example', defaultProxy: 12345 }),
    /Invalid default proxy/,
  );
});

test('parseTargets enforces maxUrls only for otherwise-valid unique targets', () => {
  const result = parseTargets({
    urlsText: 'https://a.example\nhttps://a.example\nhttps://b.example\nhttps://c.example',
    maxUrls: 2,
  });
  assert.deepEqual(
    result.targets.map((t) => t.url),
    ['https://a.example', 'https://b.example'],
  );
  assert.deepEqual(result.ignored, [
    { line: 2, raw: 'https://a.example', reason: 'Duplicate URL' },
    { line: 4, raw: 'https://c.example', reason: 'Run limit of 2 URLs exceeded' },
  ]);

  const zero = parseTargets({ urlsText: 'https://a.example', maxUrls: 0 });
  assert.deepEqual(zero.targets, []);
  assert.deepEqual(zero.ignored, [{ line: 1, raw: 'https://a.example', reason: 'Run limit of 0 URLs exceeded' }]);
});

test('parseTargets handles empty/missing input and a header-only CSV', () => {
  assert.deepEqual(parseTargets({}), { targets: [], ignored: [] });
  assert.deepEqual(parseTargets(), { targets: [], ignored: [] });
  assert.deepEqual(parseTargets({ urlsText: '  \n# only comments\n', csvText: 'url,proxy\n' }), {
    targets: [],
    ignored: [],
  });
});

/* ========================================================================== */
/* proxy.js                                                                   */
/* ========================================================================== */

test('normalizeProxy accepts http/https/socks4/socks5 URLs and bare host:port', () => {
  const cases = [
    ['http://proxy.example:8080', 'http://proxy.example:8080', null, null],
    ['https://proxy.example:8443', 'https://proxy.example:8443', null, null],
    ['socks4://127.0.0.1:1080', 'socks4://127.0.0.1:1080', null, null],
    ['socks5://127.0.0.1:1080', 'socks5://127.0.0.1:1080', null, null],
    ['proxy.example:3128', 'http://proxy.example:3128', null, null],
    ['HTTP://Proxy.Example:8080', 'http://proxy.example:8080', null, null],
    ['http://proxy.example:8080/', 'http://proxy.example:8080', null, null],
    ['http://[::1]:8080', 'http://[::1]:8080', null, null],
    ['http://proxy.example:80', 'http://proxy.example:80', null, null],
  ];
  for (const [input, server, username, password] of cases) {
    const result = normalizeProxy(input);
    assert.equal(result.server, server, `server for ${input}`);
    assert.equal(result.username, username, `username for ${input}`);
    assert.equal(result.password, password, `password for ${input}`);
    assert.equal(result.display, server, `display for ${input}`);
  }
  assert.deepEqual([...proxy.SUPPORTED_PROXY_SCHEMES], ['http', 'https', 'socks4', 'socks5']);
});

test('normalizeProxy extracts credentials and keeps them out of server/display', () => {
  const result = normalizeProxy('http://user:pass@proxy.example:8080');
  assert.deepEqual(result, {
    server: 'http://proxy.example:8080',
    username: 'user',
    password: 'pass',
    display: 'http://proxy.example:8080',
  });
  assert.equal(result.server.includes('user'), false);
  assert.equal(result.display.includes('pass'), false);

  const bare = normalizeProxy('user:pass@proxy.example:8080');
  assert.equal(bare.server, 'http://proxy.example:8080');
  assert.equal(bare.username, 'user');
  assert.equal(bare.password, 'pass');
  assert.equal(bare.display, 'http://proxy.example:8080');

  const encoded = normalizeProxy('http://us%40er:p%3Ass@proxy.example:8080');
  assert.equal(encoded.username, 'us@er');
  assert.equal(encoded.password, 'p:ss');
  assert.equal(encoded.display, 'http://proxy.example:8080');
});

test('normalizeProxy rejects bad proxies with user-safe errors that never echo credentials', () => {
  const cases = [
    [undefined, /Proxy URL is empty/],
    [null, /Proxy URL is empty/],
    ['', /Proxy URL is empty/],
    ['   ', /Proxy URL is empty/],
    [123, /must be a string/],
    ['ftp://proxy.example:21', /Unsupported proxy scheme "ftp"/],
    ['socks5h://proxy.example:1080', /Unsupported proxy scheme "socks5h"/],
    ['javascript:alert(1)', /Unsupported proxy scheme "javascript"/],
    ['ftp://u:secret@proxy.example:21', /Unsupported proxy scheme "ftp"/],
    ['http://proxy.example', /must include a port/],
    ['http://proxy.example:0', /between 1 and 65535/],
    ['http://proxy.example:70000', /Invalid proxy URL/],
    ['http://u:secret@proxy.example:8080/path', /must not include a path/],
    ['http://u:secret@proxy.example:8080?x=1', /must not include a path/],
    ['not a proxy', /Invalid proxy URL/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(
      () => normalizeProxy(input),
      (err) => {
        assert.match(err.message, pattern, `message for ${JSON.stringify(input)}`);
        assert.equal(err.message.includes('secret'), false, 'error must not echo a password');
        assert.equal(err.message.includes('u:'), false, 'error must not echo credentials');
        return true;
      },
    );
  }
});

test('displayProxy always returns a credential-free display string (or null)', () => {
  assert.equal(displayProxy(null), null);
  assert.equal(displayProxy(undefined), null);
  assert.equal(displayProxy(''), null);
  assert.equal(displayProxy('   '), null);
  assert.equal(displayProxy('http://user:pass@proxy.example:8080'), 'http://proxy.example:8080');
  assert.equal(displayProxy('ftp://u:secret@proxy.example:21'), 'ftp://proxy.example:21');
  assert.equal(
    displayProxy({ server: 'http://proxy.example:8080', display: 'http://proxy.example:8080' }),
    'http://proxy.example:8080',
  );
  // A poisoned `display` with credentials falls back to the scrubbed server.
  assert.equal(
    displayProxy({ server: 'http://u:p@proxy.example:8080', display: 'http://u:p@proxy.example:8080' }),
    'http://proxy.example:8080',
  );
  assert.equal(displayProxy({ server: 'http://proxy.example:8080' }), 'http://proxy.example:8080');
  assert.equal(displayProxy({ server: 'http://u:p@proxy.example:8080' }), 'http://proxy.example:8080');
  for (const value of [
    displayProxy('http://user:pass@proxy.example:8080'),
    displayProxy('ftp://u:secret@proxy.example:21'),
    displayProxy({ server: 'http://u:secret@proxy.example:8080', display: 'http://u:secret@proxy.example:8080' }),
  ]) {
    assert.equal(String(value).includes('secret'), false);
    assert.equal(String(value).includes('pass'), false);
  }
});

test('proxyToRaw round-trips credentials for in-memory handoff and isNormalizedProxy validates shape', () => {
  assert.equal(proxyToRaw('http://u:p@proxy.example:8080'), 'http://u:p@proxy.example:8080');
  assert.equal(
    proxyToRaw({ server: 'http://proxy.example:8080', username: 'u', password: 'p' }),
    'http://u:p@proxy.example:8080',
  );
  assert.equal(proxyToRaw({ server: 'http://proxy.example:8080', username: 'u' }), 'http://u@proxy.example:8080');
  assert.equal(proxyToRaw({ server: 'http://proxy.example:8080' }), 'http://proxy.example:8080');
  assert.equal(
    proxyToRaw({ server: 'http://proxy.example:8080', username: 'a@b', password: 'p:q' }),
    'http://a%40b:p%3Aq@proxy.example:8080',
  );
  assert.throws(() => proxyToRaw({}), /proxy URL string or a normalised proxy object/);
  assert.throws(() => proxyToRaw('ftp://proxy.example:21'), /Unsupported proxy scheme/);

  assert.equal(isNormalizedProxy({ server: 'http://proxy.example:8080' }), true);
  assert.equal(isNormalizedProxy({ server: 'http://proxy.example:8080', username: null, password: null }), true);
  assert.equal(isNormalizedProxy({ server: '' }), false);
  assert.equal(isNormalizedProxy({}), false);
  assert.equal(isNormalizedProxy(null), false);
  assert.equal(isNormalizedProxy('http://proxy.example:8080'), false);

  // Round-trip: normalize -> proxyToRaw -> normalize yields the same server/credentials/display.
  const normalized = normalizeProxy('socks5://u:p@proxy.example:1080');
  const roundTripped = normalizeProxy(proxyToRaw(normalized));
  assert.deepEqual(roundTripped, normalized);
});
