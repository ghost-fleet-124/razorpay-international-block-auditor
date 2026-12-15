'use strict';

/**
 * Playwright run coordinator.
 *
 * A run is a bounded worker pool over the run's targets. Each site gets a
 * fresh browser context from SessionManager, executes the state machine, and
 * writes its result + evidence paths to SQLite. Concurrency defaults to 2-3 to
 * avoid gateway throttling; the operator can choose 1-5 per run.
 *
 * Card details live in memory in this process for the duration of the run and
 * are never serialized to SQLite, logs, or events.
 */

const { EventEmitter } = require('node:events');
const { loadEnvFile } = require('./env');
loadEnvFile();

const { loadConfig } = require('./config');
const db = require('./db');
const { SessionManager } = require('./session');
const { runStateMachine } = require('./stateMachine');
const { redactSensitiveText } = require('./capture');
const { normalizeText } = require('./dom');

function cleanError(err, card) {
  const message = err && err.message ? err.message : String(err == null ? 'Unknown error' : err);
  return redactSensitiveText(normalizeText(message), card).slice(0, 500);
}

function fallbackOutcome(err, card, startedAt) {
  const message = cleanError(err, card);
  return {
    bucket: 'ERROR',
    subLabel: 'MANUAL_REQUIRED',
    rawResponse: `Harness error: ${message}`,
    error: message,
    testedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    screenshotPath: null,
    checkoutScreenshotPath: null,
    logPath: null,
    domSnapshotPath: null,
    matchedSelectors: [],
    responseCandidates: [],
  };
}

class RunManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.config = options.config || loadConfig();
    this.sessionManager = options.sessionManager || new SessionManager({ config: this.config });
    this.activeRuns = new Map();
    this.closing = false;
  }

  get activeCount() {
    return this.activeRuns.size;
  }

  activeRunIds() {
    return Array.from(this.activeRuns.keys());
  }

  /**
   * Start a run asynchronously. `jobs` are in target order and carry
   * `{ siteId, url, domain, proxy }`. Proxy and card data stay in memory.
   */
  startRun({ runId, jobs, card, billing, concurrency, captureTimeoutMs }) {
    if (!Array.isArray(jobs) || !jobs.length) throw new Error('No target jobs supplied for this run.');
    if (this.activeRuns.has(runId)) throw new Error(`Run ${runId} is already active.`);
    const state = {
      runId,
      jobs: jobs.slice(),
      card,
      billing,
      concurrency: Math.max(1, Math.min(Number(concurrency) || this.config.concurrency || 2, 5)),
      captureTimeoutMs: Number(captureTimeoutMs) || this.config.captureTimeoutMs,
      startedAt: Date.now(),
    };
    this.activeRuns.set(runId, state);
    try {
      db.markRunRunning(runId);
    } catch (err) {
      this.activeRuns.delete(runId);
      throw err;
    }
    setImmediate(() => {
      this.executeRun(state).catch((err) => {
        // executeRun catches internally; this is a last-resort guard.
        console.error(`[run ${runId}] unexpected coordinator failure: ${cleanError(err, card)}`);
        try {
          db.finishRun(runId, 'completed');
        } catch {
          /* ignore */
        }
        this.activeRuns.delete(runId);
      });
    });
    return { runId, total: state.jobs.length, concurrency: state.concurrency };
  }

  async executeRun(state) {
    const { runId, jobs, card, billing } = state;
    const config = {
      ...this.config,
      captureTimeoutMs: state.captureTimeoutMs || this.config.captureTimeoutMs,
    };
    const concurrency = Math.max(1, Math.min(state.concurrency || 2, 5, jobs.length || 1));
    let fatalError = null;
    let cursor = 0;

    // Launch the shared browser once. If Chromium is not installed, every site
    // becomes a MANUAL_REQUIRED evidence row instead of failing the whole run
    // silently.
    let launchError = null;
    try {
      await this.sessionManager.start();
    } catch (err) {
      launchError = err;
    }
    if (launchError) {
      const message = cleanError(launchError, card);
      const raw = `Browser launch failed: ${message}. Run "npm run install:browser" and restart the server.`;
      console.error(`[run ${runId}] ${raw}`);
      for (const job of jobs) {
        try {
          db.saveResult({
            runId,
            siteId: job.siteId,
            bucket: 'ERROR',
            subLabel: 'MANUAL_REQUIRED',
            rawResponse: raw,
            error: `Browser launch failed: ${message}`,
            screenshotPath: null,
            checkoutScreenshotPath: null,
            logPath: null,
            domSnapshotPath: null,
            testedAt: new Date().toISOString(),
            durationMs: 0,
            matchedSelectors: [],
            responseCandidates: [],
          });
        } catch (err) {
          console.error(`[run ${runId}] could not store browser-launch failure for site ${job.siteId}: ${cleanError(err, card)}`);
        }
      }
      try {
        db.finishRun(runId, 'completed');
      } catch (err) {
        console.error(`[run ${runId}] could not finish run: ${cleanError(err, card)}`);
      }
      this.activeRuns.delete(runId);
      this.emit('runFinished', { runId, browserLaunchFailed: true });
      return;
    }

    const worker = async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= jobs.length) return;
        const job = jobs[index];
        const startedAt = Date.now();
        try {
          db.markRunSiteRunning(runId, job.siteId);
        } catch (err) {
          console.error(`[run ${runId}] could not mark site ${job.siteId} running: ${cleanError(err, card)}`);
        }

        let outcome;
        try {
          outcome = await runStateMachine({
            runId,
            site: {
              id: job.siteId,
              url: job.url,
              domain: job.domain,
              proxy: job.proxy || null,
            },
            card,
            billing,
            config,
            sessionManager: this.sessionManager,
            artifactsRoot: config.artifactsDir,
          });
        } catch (err) {
          outcome = fallbackOutcome(err, card, startedAt);
          console.error(`[run ${runId}] site ${job.siteId} threw: ${outcome.error}`);
        }

        try {
          const saved = db.saveResult({
            runId,
            siteId: job.siteId,
            bucket: outcome.bucket,
            subLabel: outcome.subLabel,
            rawResponse: outcome.rawResponse,
            error: outcome.error || null,
            screenshotPath: outcome.screenshotPath || null,
            checkoutScreenshotPath: outcome.checkoutScreenshotPath || null,
            logPath: outcome.logPath || null,
            domSnapshotPath: outcome.domSnapshotPath || null,
            testedAt: outcome.testedAt || new Date().toISOString(),
            durationMs: Number.isFinite(outcome.durationMs) ? outcome.durationMs : Date.now() - startedAt,
            matchedSelectors: outcome.matchedSelectors || [],
            responseCandidates: outcome.responseCandidates || [],
          });
          const event = {
            runId,
            siteId: job.siteId,
            url: job.url,
            bucket: outcome.bucket,
            subLabel: outcome.subLabel,
            resultId: saved && saved.resultId ? saved.resultId : null,
          };
          this.emit('result', event);
          const elapsed = Number.isFinite(outcome.durationMs) ? outcome.durationMs : Date.now() - startedAt;
          console.info(
            `[run ${runId}] site ${job.siteId} ${job.domain} -> ${outcome.bucket}/${outcome.subLabel} (${elapsed}ms)`
          );
        } catch (err) {
          fatalError = err;
          console.error(`[run ${runId}] failed to store result for site ${job.siteId}: ${cleanError(err, card)}`);
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    } catch (err) {
      fatalError = err;
      console.error(`[run ${runId}] worker pool failed: ${cleanError(err, card)}`);
    } finally {
      // Guarantee every target has a result row, even if the pool aborted.
      await this.fillMissingResults(runId, jobs, fatalError, card);
      try {
        db.finishRun(runId, 'completed');
      } catch (err) {
        console.error(`[run ${runId}] could not finalize run: ${cleanError(err, card)}`);
      }
      this.activeRuns.delete(runId);
      this.emit('runFinished', { runId });
    }
  }

  async fillMissingResults(runId, jobs, fatalError, card) {
    let rows = [];
    try {
      rows = db.getRunResults(runId);
    } catch (err) {
      console.error(`[run ${runId}] could not inspect results for recovery: ${cleanError(err, card)}`);
      return;
    }
    const completed = new Set(rows.filter((row) => row && row.resultId).map((row) => row.siteId));
    const reason = fatalError
      ? `Harness error before this site completed: ${cleanError(fatalError, card)}`
      : 'Worker stopped before this site produced a result.';
    for (const job of jobs) {
      if (completed.has(job.siteId)) continue;
      try {
        db.saveResult({
          runId,
          siteId: job.siteId,
          bucket: 'ERROR',
          subLabel: 'MANUAL_REQUIRED',
          rawResponse: reason,
          error: reason,
          screenshotPath: null,
          checkoutScreenshotPath: null,
          logPath: null,
          domSnapshotPath: null,
          testedAt: new Date().toISOString(),
          durationMs: 0,
          matchedSelectors: [],
          responseCandidates: [],
        });
      } catch (err) {
        console.error(`[run ${runId}] could not backfill site ${job.siteId}: ${cleanError(err, card)}`);
      }
    }
  }

  async stop() {
    this.closing = true;
    try {
      await this.sessionManager.stop();
    } catch {
      /* ignore */
    }
  }
}

const runManager = new RunManager();

module.exports = {
  RunManager,
  runManager,
  fallbackOutcome,
  cleanError,
};
