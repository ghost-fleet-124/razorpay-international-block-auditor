'use strict';

/**
 * Browser/session factory.
 *
 * One Chromium instance is shared by the worker pool. Each target gets a fresh
 * BrowserContext (fresh cookies, cache and storage), a desktop Chrome user
 * agent, a 1366x768 viewport, en-IN locale, Asia/Kolkata timezone and an
 * optional per-context proxy. A context is never reused between merchants.
 */

const fs = require('node:fs');
const { chromium } = require('playwright');
const { loadConfig } = require('./config');
const { normalizeProxy, displayProxy } = require('./proxy');

const VIEWPORT = Object.freeze({ width: 1366, height: 768 });
const LOCALE = 'en-IN';
const TIMEZONE = 'Asia/Kolkata';

function browserExecutablePath() {
  try {
    return chromium.executablePath();
  } catch {
    return null;
  }
}

function browserAvailable() {
  const executable = browserExecutablePath();
  return Boolean(executable && fs.existsSync(executable));
}

function buildUserAgent(browserVersion) {
  const major = String(browserVersion || '131').split('.')[0] || '131';
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

class SessionManager {
  constructor(options = {}) {
    this.config = options.config || loadConfig();
    this.browser = null;
    this.launchPromise = null;
    this.browserVersion = null;
    this.userAgent = this.config.userAgent || null;
    this.launchCount = 0;
    this.stopping = false;
  }

  async start() {
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.launchPromise) return this.launchPromise;
    this.launchPromise = (async () => {
      const browser = await chromium.launch({
        headless: this.config.headless,
        timeout: 60000,
        // Playwright's default (false) already passes --no-sandbox, which is
        // required for root-run containers such as Railway/Docker. State it
        // explicitly so a future default change cannot break container boots.
        chromiumSandbox: false,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--disable-dev-shm-usage',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-sync',
          '--mute-audio',
        ],
      });
      this.browser = browser;
      try {
        this.browserVersion = browser.version();
      } catch {
        this.browserVersion = 'unknown';
      }
      this.userAgent = this.config.userAgent || buildUserAgent(this.browserVersion);
      this.launchCount += 1;
      browser.on('disconnected', () => {
        if (this.browser === browser) {
          this.browser = null;
          this.launchPromise = null;
        }
      });
      return browser;
    })().finally(() => {
      this.launchPromise = null;
    });
    return this.launchPromise;
  }

  /**
   * Build fresh BrowserContext options for one merchant session.
   */
  contextOptions({ proxy = null } = {}) {
    const options = {
      userAgent: this.userAgent || buildUserAgent(this.browserVersion),
      viewport: { ...VIEWPORT },
      screen: { ...VIEWPORT },
      locale: LOCALE,
      timezoneId: TIMEZONE,
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      colorScheme: 'light',
      reducedMotion: 'no-preference',
      ignoreHTTPSErrors: Boolean(this.config.ignoreHttpsErrors),
      javaScriptEnabled: true,
      acceptDownloads: false,
      serviceWorkers: 'allow',
      extraHTTPHeaders: {
        'Accept-Language': 'en-IN,en;q=0.9',
      },
    };
    if (proxy) {
      const normalized = typeof proxy === 'string' ? normalizeProxy(proxy) : proxy;
      const proxyOption = { server: normalized.server };
      if (typeof normalized.username === 'string' && normalized.username !== '') {
        proxyOption.username = normalized.username;
      }
      if (typeof normalized.password === 'string' && normalized.password !== '') {
        proxyOption.password = normalized.password;
      }
      options.proxy = proxyOption;
    }
    return options;
  }

  /**
   * Create an isolated context + page for a single merchant. Proxy credentials
   * are passed to Chromium and never returned; only the redacted display string
   * is exposed for the session log.
   */
  async newSiteSession({ proxy = null, storageState = null } = {}) {
    const browser = await this.start();
    const normalizedProxy = proxy ? (typeof proxy === 'string' ? normalizeProxy(proxy) : proxy) : null;
    const options = this.contextOptions({ proxy: normalizedProxy });
    if (storageState) options.storageState = storageState;
    const context = await browser.newContext(options);
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(this.config.cardFieldTimeoutMs || 15000, 10000));
    page.setDefaultNavigationTimeout(this.config.navigationTimeoutMs || 30000);
    return {
      context,
      page,
      userAgent: this.userAgent,
      browserVersion: this.browserVersion,
      proxy: normalizedProxy ? displayProxy(normalizedProxy) : null,
      freshContext: true,
    };
  }

  async closeSiteSession(session) {
    if (!session || !session.context) return;
    try {
      await session.context.close();
    } catch {
      /* context may already be gone after a crash */
    }
  }

  async stop() {
    this.stopping = true;
    const browser = this.browser;
    this.browser = null;
    this.launchPromise = null;
    if (browser) {
      try {
        await browser.close();
      } catch {
        /* ignore */
      }
    }
    this.stopping = false;
  }

  isConnected() {
    return Boolean(this.browser && this.browser.isConnected());
  }

  info() {
    return {
      executablePath: browserExecutablePath(),
      available: browserAvailable(),
      userAgent: this.userAgent,
      browserVersion: this.browserVersion,
      connected: this.isConnected(),
      launchCount: this.launchCount,
    };
  }
}

module.exports = {
  SessionManager,
  VIEWPORT,
  LOCALE,
  TIMEZONE,
  buildUserAgent,
  browserExecutablePath,
  browserAvailable,
};
