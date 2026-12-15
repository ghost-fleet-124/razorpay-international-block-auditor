'use strict';

/**
 * Unit tests for src/env.js (.env parsing / loading) and src/config.js (environment -> config with
 * defaults and clamping). Env values are saved/restored around every test so the suite stays
 * independent of the developer's shell and of the project .env file.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const envModule = require(path.join(__dirname, '..', 'src', 'env.js'));
const configModule = require(path.join(__dirname, '..', 'src', 'config.js'));

const { projectRoot, envFilePath, parseEnvText, loadEnvFile } = envModule;
const { loadConfig, CONFIG_LIMITS, CONFIG_DEFAULTS } = configModule;

const ENV_KEYS = [
  'HOST',
  'PORT',
  'DB_PATH',
  'ARTIFACTS_DIR',
  'HEADLESS',
  'CONCURRENCY',
  'NAVIGATION_TIMEOUT_MS',
  'ENTRY_NETWORKIDLE_TIMEOUT_MS',
  'RAZORPAY_WAIT_TIMEOUT_MS',
  'CARD_FIELD_TIMEOUT_MS',
  'CAPTURE_TIMEOUT_MS',
  'RESPONSE_SETTLE_MS',
  'POLL_INTERVAL_MS',
  'TYPE_MIN_DELAY_MS',
  'TYPE_MAX_DELAY_MS',
  'IGNORE_HTTPS_ERRORS',
  'USER_AGENT',
  'MAX_URLS',
  'PROXY_URL',
];

function withEnv(overrides, fn) {
  const saved = new Map();
  for (const key of ENV_KEYS) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined) process.env[key] = String(value);
  }
  try {
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      const previous = saved.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}

/* ========================================================================== */
/* env.js                                                                     */
/* ========================================================================== */

test('env module exposes projectRoot and the .env path', () => {
  assert.equal(projectRoot, path.resolve(__dirname, '..'));
  assert.equal(envFilePath, path.join(projectRoot, '.env'));
  assert.equal(typeof parseEnvText, 'function');
  assert.equal(typeof loadEnvFile, 'function');
});

test('parseEnvText parses KEY=VALUE, export, comments, quoting and escapes', () => {
  const text = [
    '# comment',
    '',
    'A=1',
    'B = two ',
    'export C=three',
    'D="quoted # not comment" # trailing',
    "E='single # literal'",
    'F=value # inline comment',
    'G=#frag#',
    'bad-key=1',
    'NOEQUALS',
    'H="line\\nnext"',
    'I=""',
    'J=',
    'K=a=b=c',
    'L="with \\"escaped\\" quotes"',
    'M=  spaced value  ',
    '\uFEFFN=bom',
    'O="tab\\there" # comment',
    'P=\'it\\\'s\'',
  ].join('\n');
  const parsed = parseEnvText(text);
  assert.equal(parsed.A, '1');
  assert.equal(parsed.B, 'two');
  assert.equal(parsed.C, 'three');
  assert.equal(parsed.D, 'quoted # not comment');
  assert.equal(parsed.E, 'single # literal');
  assert.equal(parsed.F, 'value');
  assert.equal(parsed.G, '', 'a value starting with # is an empty value (comment)');
  assert.equal(parsed.H, 'line\nnext');
  assert.equal(parsed.I, '');
  assert.equal(parsed.J, '');
  assert.equal(parsed.K, 'a=b=c');
  assert.equal(parsed.L, 'with "escaped" quotes');
  assert.equal(parsed.M, 'spaced value');
  assert.equal(parsed.N, 'bom');
  assert.equal(parsed.O, 'tab\there');
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'bad-key'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'NOEQUALS'), false);
  // Single-quoted values are literal: backslashes are not unescaped.
  assert.equal(parsed.P, 'it\\');
});

test('parseEnvText handles CRLF, empty input and values with fragments', () => {
  const crlf = parseEnvText('X=1\r\nY=2\r\n');
  assert.deepEqual({ ...crlf }, { X: '1', Y: '2' });
  assert.deepEqual({ ...parseEnvText('') }, {});
  assert.deepEqual({ ...parseEnvText(null) }, {});
  assert.equal(parseEnvText('URL=https://example.com/path#frag').URL, 'https://example.com/path#frag');
  assert.equal(parseEnvText('URL=https://example.com/path # trailing comment').URL, 'https://example.com/path');
});

test('loadEnvFile loads .env once, never overwrites existing environment variables, and is idempotent', () => {
  const snapshot = { ...process.env };
  try {
    process.env.HOST = 'sentinel-host.example';
    delete process.env.PORT;
    const first = loadEnvFile();
    assert.equal(first.filePath, envFilePath);
    if (!first.exists) {
      // Repo without a .env file: loader must be a harmless no-op.
      assert.deepEqual(first.loaded, []);
      assert.equal(process.env.HOST, 'sentinel-host.example');
      return;
    }
    assert.ok(Array.isArray(first.loaded));
    assert.equal(first.loaded.includes('HOST'), false, 'existing HOST must not be overwritten');
    assert.equal(process.env.HOST, 'sentinel-host.example');
    // Every key reported as loaded is now present in process.env.
    for (const key of first.loaded) {
      assert.equal(typeof process.env[key], 'string', `${key} should be set after loadEnvFile`);
    }
    // A key that was unset and present in .env should now exist.
    if (first.loaded.includes('PORT')) {
      assert.ok(process.env.PORT && process.env.PORT.length > 0);
    }
    const second = loadEnvFile();
    assert.equal(second.exists, true);
    assert.deepEqual(second.loaded, [], 'second call must not load anything again');
    assert.equal(process.env.HOST, 'sentinel-host.example');
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) delete process.env[key];
    }
    for (const key of Object.keys(snapshot)) process.env[key] = snapshot[key];
  }
});

/* ========================================================================== */
/* config.js                                                                  */
/* ========================================================================== */

test('loadConfig returns documented defaults and never exposes PROXY_URL', () => {
  const cfg = withEnv({}, () => loadConfig());
  assert.deepEqual(Object.keys(cfg).sort(), [
    'artifactsDir',
    'captureTimeoutMs',
    'cardFieldTimeoutMs',
    'concurrency',
    'dbPath',
    'entryNetworkidleTimeoutMs',
    'headless',
    'host',
    'ignoreHttpsErrors',
    'maxUrls',
    'navigationTimeoutMs',
    'pollIntervalMs',
    'port',
    'razorpayWaitTimeoutMs',
    'responseSettleMs',
    'typeMaxDelayMs',
    'typeMinDelayMs',
    'userAgent',
  ]);
  assert.equal(Object.prototype.hasOwnProperty.call(cfg, 'proxyUrl'), false);
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 3000);
  assert.equal(cfg.dbPath, path.resolve(projectRoot, 'data', 'audit.sqlite3'));
  assert.equal(cfg.artifactsDir, path.resolve(projectRoot, 'artifacts'));
  assert.equal(cfg.headless, true);
  assert.equal(cfg.concurrency, 2);
  assert.equal(cfg.navigationTimeoutMs, 30000);
  assert.equal(cfg.entryNetworkidleTimeoutMs, 10000);
  assert.equal(cfg.razorpayWaitTimeoutMs, 15000);
  assert.equal(cfg.cardFieldTimeoutMs, 15000);
  assert.equal(cfg.captureTimeoutMs, 45000);
  assert.equal(cfg.responseSettleMs, 2000);
  assert.equal(cfg.pollIntervalMs, 300);
  assert.equal(cfg.typeMinDelayMs, 50);
  assert.equal(cfg.typeMaxDelayMs, 120);
  assert.equal(cfg.ignoreHttpsErrors, false);
  assert.equal(cfg.userAgent, null);
  assert.equal(cfg.maxUrls, 2000);
  assert.equal(CONFIG_DEFAULTS.host, '127.0.0.1');
  assert.equal(CONFIG_LIMITS.captureTimeoutMs.fallback, 45000);

  // PROXY_URL is read by validation only; loadConfig ignores it.
  const withProxy = withEnv({ PROXY_URL: 'http://u:secret@proxy.example:8080' }, () => loadConfig());
  assert.equal(Object.prototype.hasOwnProperty.call(withProxy, 'proxyUrl'), false);
  assert.equal(JSON.stringify(withProxy).includes('secret'), false);
});

test('loadConfig reads env overrides on every call (no caching)', () => {
  withEnv({ PORT: '4100', CONCURRENCY: '4' }, () => {
    const first = loadConfig();
    assert.equal(first.port, 4100);
    assert.equal(first.concurrency, 4);
    process.env.PORT = '0';
    process.env.CONCURRENCY = '1';
    const second = loadConfig();
    assert.equal(second.port, 0, 'PORT=0 selects an ephemeral port');
    assert.equal(second.concurrency, 1);
  });
});

test('loadConfig normalises host, boolean flags, user agent and paths', () => {
  const cfg = withEnv(
    {
      HOST: '  0.0.0.0  ',
      HEADLESS: 'false',
      IGNORE_HTTPS_ERRORS: 'yes',
      USER_AGENT: '  CustomUA/1.0  ',
      DB_PATH: './tmp/audit.sqlite3',
      ARTIFACTS_DIR: 'custom-artifacts',
    },
    () => loadConfig(),
  );
  assert.equal(cfg.host, '0.0.0.0');
  assert.equal(cfg.headless, false);
  assert.equal(cfg.ignoreHttpsErrors, true);
  assert.equal(cfg.userAgent, 'CustomUA/1.0');
  assert.equal(cfg.dbPath, path.resolve(projectRoot, 'tmp', 'audit.sqlite3'));
  assert.equal(cfg.artifactsDir, path.resolve(projectRoot, 'custom-artifacts'));

  const absolute = withEnv(
    {
      DB_PATH: path.join(projectRoot, 'abs', 'db.sqlite3'),
      ARTIFACTS_DIR: path.join(projectRoot, 'abs', 'artifacts'),
      HEADLESS: '1',
      IGNORE_HTTPS_ERRORS: '0',
      USER_AGENT: '',
      HOST: '   ',
    },
    () => loadConfig(),
  );
  assert.equal(absolute.dbPath, path.join(projectRoot, 'abs', 'db.sqlite3'));
  assert.equal(absolute.artifactsDir, path.join(projectRoot, 'abs', 'artifacts'));
  assert.equal(absolute.headless, true);
  assert.equal(absolute.ignoreHttpsErrors, false);
  assert.equal(absolute.userAgent, null, 'empty USER_AGENT falls back to null');
  assert.equal(absolute.host, '127.0.0.1', 'blank HOST falls back to the default');

  // :memory: is kept as a sentinel for SQLite in-memory databases.
  const memory = withEnv({ DB_PATH: ':memory:' }, () => loadConfig());
  assert.equal(memory.dbPath, ':memory:');

  // Boolean spellings.
  for (const [value, expected] of [
    ['true', true],
    ['TRUE', true],
    ['yes', true],
    ['y', true],
    ['on', true],
    ['1', true],
    ['false', false],
    ['FALSE', false],
    ['no', false],
    ['n', false],
    ['off', false],
    ['0', false],
    ['', true],
    ['maybe', true],
  ]) {
    const result = withEnv({ HEADLESS: value }, () => loadConfig());
    assert.equal(result.headless, expected, `HEADLESS=${JSON.stringify(value)}`);
  }
  assert.equal(withEnv({ HEADLESS: 'maybe' }, () => loadConfig()).headless, CONFIG_DEFAULTS.headless);
  assert.equal(withEnv({ IGNORE_HTTPS_ERRORS: 'maybe' }, () => loadConfig()).ignoreHttpsErrors, false);
});

test('loadConfig clamps numeric settings to their documented ranges', () => {
  const cases = [
    ['PORT', ['-5', '0', '8080', '65535', '65536', '99999', 'abc', '', '3001.9'], [0, 0, 8080, 65535, 65535, 65535, 3000, 3000, 3001]],
    ['CONCURRENCY', ['0', '1', '5', '6', '99', '-1', 'abc', '2.9'], [1, 1, 5, 5, 5, 1, 2, 2]],
    ['NAVIGATION_TIMEOUT_MS', ['100', '1000', '300000', '9999999'], [1000, 1000, 300000, 300000]],
    ['ENTRY_NETWORKIDLE_TIMEOUT_MS', ['100', '500', '120000', '9999999'], [500, 500, 120000, 120000]],
    ['RAZORPAY_WAIT_TIMEOUT_MS', ['100', '1000', '120000', '9999999'], [1000, 1000, 120000, 120000]],
    ['CARD_FIELD_TIMEOUT_MS', ['100', '1000', '120000', '9999999'], [1000, 1000, 120000, 120000]],
    ['CAPTURE_TIMEOUT_MS', ['500', '1000', '180000', '9999999'], [1000, 1000, 180000, 180000]],
    ['RESPONSE_SETTLE_MS', ['-5', '0', '500', '30000', '99999'], [0, 0, 500, 30000, 30000]],
    ['POLL_INTERVAL_MS', ['1', '50', '300', '10000', '99999'], [50, 50, 300, 10000, 10000]],
    ['TYPE_MIN_DELAY_MS', ['-1', '0', '25', '1000', '9999', '10.9'], [0, 0, 25, 1000, 1000, 10]],
    // TYPE_MIN_DELAY_MS defaults to 50, so a smaller TYPE_MAX_DELAY_MS is raised to 50.
    ['TYPE_MAX_DELAY_MS', ['-1', '0', '50', '1000', '9999', '20.9'], [50, 50, 50, 1000, 1000, 50]],
    ['MAX_URLS', ['0', '1', '2000', '50000', '999999', 'abc', '10.9'], [1, 1, 2000, 50000, 50000, 2000, 10]],
  ];
  for (const [key, inputs, expected] of cases) {
    const lower = key.toLowerCase().replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
    const property = lower === 'maxUrls' ? 'maxUrls' : lower;
    for (let i = 0; i < inputs.length; i += 1) {
      const cfg = withEnv({ [key]: inputs[i] }, () => loadConfig());
      assert.equal(cfg[property], expected[i], `${key}=${JSON.stringify(inputs[i])} -> ${property}`);
    }
  }

  // Defaults are also used for non-numeric junk and empty strings.
  const junk = withEnv(
    {
      PORT: 'not-a-port',
      CONCURRENCY: 'many',
      CAPTURE_TIMEOUT_MS: 'soon',
      RESPONSE_SETTLE_MS: '',
      POLL_INTERVAL_MS: 'NaN',
    },
    () => loadConfig(),
  );
  assert.equal(junk.port, 3000);
  assert.equal(junk.concurrency, 2);
  assert.equal(junk.captureTimeoutMs, 45000);
  assert.equal(junk.responseSettleMs, 2000);
  assert.equal(junk.pollIntervalMs, 300);
});

test('loadConfig never allows typeMaxDelayMs below typeMinDelayMs', () => {
  const reversed = withEnv({ TYPE_MIN_DELAY_MS: '200', TYPE_MAX_DELAY_MS: '50' }, () => loadConfig());
  assert.equal(reversed.typeMinDelayMs, 200);
  assert.equal(reversed.typeMaxDelayMs, 200);

  const clamped = withEnv({ TYPE_MIN_DELAY_MS: '5000', TYPE_MAX_DELAY_MS: '100' }, () => loadConfig());
  assert.equal(clamped.typeMinDelayMs, 1000);
  assert.equal(clamped.typeMaxDelayMs, 1000);

  const normal = withEnv({ TYPE_MIN_DELAY_MS: '10', TYPE_MAX_DELAY_MS: '25' }, () => loadConfig());
  assert.equal(normal.typeMinDelayMs, 10);
  assert.equal(normal.typeMaxDelayMs, 25);
});
