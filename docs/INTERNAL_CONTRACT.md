# Internal Module Contract

This file fixes the interfaces between pure data modules and the Playwright
runtime so the pieces can be built and tested independently. CommonJS, Node
>=22.13, no extra dependencies beyond `express` and `playwright`.

## src/env.js

* `loadEnvFile()` — read `<projectRoot>/.env` if present, parse `KEY=VALUE`
  lines, and set only variables that are not already present in `process.env`.
  Idempotent. Loaded by `server.js`/`worker.js` before config. Tests set env
  vars before requiring modules and must not be overwritten.
* `projectRoot` — absolute project root.

## src/config.js

* `loadConfig()` — returns a plain object built from `process.env` on each call:
  ```js
  {
    host, port, dbPath, artifactsDir, headless, concurrency,
    navigationTimeoutMs, entryNetworkidleTimeoutMs, razorpayWaitTimeoutMs,
    cardFieldTimeoutMs, captureTimeoutMs, responseSettleMs, pollIntervalMs,
    typeMinDelayMs, typeMaxDelayMs, ignoreHttpsErrors, userAgent, maxUrls
  }
  ```
  Relative `DB_PATH`/`ARTIFACTS_DIR` resolve against projectRoot. Defaults match
  `.env` locally. When any `RAILWAY_*` variable is present, defaults become
  `host=0.0.0.0`, `dbPath=<RAILWAY_VOLUME_MOUNT_PATH or /data>/audit.sqlite3`,
  `artifactsDir=<root>/artifacts`; explicit env values always win. Numeric
  values are clamped to sane ranges; `USER_AGENT` defaults to
  `null` (session.js derives from Chromium); `PROXY_URL` is read by validation
  only, not returned as a secret.

## src/auth.js

* `isRailwayEnv(env)` — true when any `RAILWAY_*` variable is present.
* `resolveAuth(env = process.env)` — returns
  `{ enabled, username, password, generated, reason }`:
  `APP_PASSWORD` → explicit Basic auth; otherwise `RAILWAY_*` or
  `REQUIRE_AUTH=true` → generated password; `ALLOW_PUBLIC_ACCESS=true` →
  disabled; otherwise local open mode. `APP_USERNAME` defaults to `operator`.
* `checkBasicAuth(header, auth)` — constant-time Basic credential check
  (SHA-256 + `timingSafeEqual`); colons in passwords are supported.
* `authMiddleware(auth)` — Express middleware; exempts `GET /api/health`,
  returns JSON 401 for `/api/*` and a `WWW-Authenticate` 401 for UI/static.
* `server.js` installs the middleware before `express.json()`, keeps the health
  payload minimal when auth is enabled, and logs a generated password once at
  direct startup. `startServer()` returns `auth` alongside the server.

## src/proxy.js

* `normalizeProxy(raw)` — returns `{ server, username, password, display }` or
  throws `Error` with a user-safe message. Accepts `http://`, `https://`,
  `socks4://`, `socks5://`; bare `host:port` means `http://`. `display` is
  `scheme://host:port` with credentials removed. Never expose username/password
  in logs.
* `displayProxy(proxy)` — safe display string from a normalized proxy or null.

## src/classify.js

* `BUCKET_A_PATTERNS` — array of `{ id, label, pattern }`:
  * `international_payments_not_allowed`: `/\binternational\s+payments?\s+(?:are\s+)?not\s+allowed\b/i`
  * `international_card`: `/\binternational\s+cards?\b/i`
  * `international_transactions`: `/\binternational\s+transactions?\b/i`
  * `cross_border`: `/\bcross[\s-]?border\b/i`
  * `not_supported_for_international`: `/\bnot\s+supported\s+for\s+international\b/i`
  * `foreign_card`: `/\bforeign\s+cards?\b/i`
  These cover the eight required phrases (including "international cards are not
  supported").
* `SUBLABELS` — `{ SUCCESS, DECLINED, INSUFFICIENT_FUNDS, INVALID_CARD,
  3DS_REQUIRED, BANK_DECLINED, PROCESSING_ERROR, TIMEOUT, OTHER }` (plus the
  operational values `INTERNATIONAL_BLOCKED`, `LOGIN_REQUIRED`,
  `RAZORPAY_NOT_FOUND`, `OTP_REQUIRED`, `MANUAL_REQUIRED`).
* `MANUAL_QUEUE_LABELS` — `['LOGIN_REQUIRED','OTP_REQUIRED','MANUAL_REQUIRED',
  'RAZORPAY_NOT_FOUND','TIMEOUT']`.
* `classifyResponse(raw)` — returns:
  ```js
  {
    bucket: 'A' | 'B',
    subLabel: 'INTERNATIONAL_BLOCKED' | 'SUCCESS' | 'DECLINED' |
      'INSUFFICIENT_FUNDS' | 'INVALID_CARD' | '3DS_REQUIRED' |
      'BANK_DECLINED' | 'PROCESSING_ERROR' | 'TIMEOUT' | 'OTHER',
    rawResponse: String(raw ?? ''),
    normalized: String(raw ?? '').replace(/\s+/g, ' ').trim().toLowerCase(),
    matchedBucketAPatterns: [{ id, label, match }],
    matchedSubLabelPatterns: [{ subLabel, match }]
  }
  ```
  Lowercase/normalize whitespace. Bucket A wins over all Bucket B rules.
  Bucket B precedence (specific to generic):
  1. SUCCESS — payment/transaction successful, order confirmed/placed, payment
     received, "thank you" (guard against "not successful"/"unsuccessful").
  2. INSUFFICIENT_FUNDS — insufficient funds/balance, not enough balance.
  3. 3DS_REQUIRED — 3D Secure/3DS, OTP/one-time password, verification,
     authentication (so "invalid OTP" is 3DS, not INVALID_CARD).
  4. INVALID_CARD — invalid/incorrect card, card number, CVV, expiry, details
     (generic "invalid" counts only after OTP/verification context).
  5. BANK_DECLINED — bank declined/rejected/denied, "declined by bank", or
     generic "bank".
  6. PROCESSING_ERROR — processing error/failed, error while processing,
     "something went wrong", generic "processing".
  7. TIMEOUT — timed out, timeout, time out.
  8. DECLINED — declined, failed, failure, error, unsuccessful, rejected,
     denied.
  9. OTHER.
  Keep a 3DS pattern for "otp", "3d secure", "verification", "authentication";
  generic "verification" alone maps 3DS.
* `isBucketAResponse(text)` — boolean.
* `looksLikeGatewayResponse(text)` — true when Bucket A matches or the text has
  a strong final-outcome pattern (for capture candidate scoring). Include
  "international", "declined", "failed", "error", "successful", "thank you for
  your order/payment", "insufficient", "invalid", "3D Secure", "OTP",
  "verification", "bank declined", "not allowed", "not supported",
  "cross-border", "foreign card", "timed out", "timeout", "processing error",
  "something went wrong", "order confirmed/placed", "payment received",
  "rejected", "cancelled", "unable to", "could not".
* `isTerminalResponse(text)` — true for Bucket A, SUCCESS, DECLINED,
  INSUFFICIENT_FUNDS, INVALID_CARD, BANK_DECLINED, TIMEOUT, or explicit
  "processing error"/"error while processing"; false for 3DS/OTP/verification,
  bare "processing"/"please wait", and OTHER. Used by the capture loop to stop
  early after a stable final message.
* `classifyOutcome({ bucket, subLabel, rawResponse, error })` not needed.

## src/urls.js

* `parseCsvRows(text)` — robust CSV parser (quoted fields, escaped quotes, CRLF,
  BOM).
* `normalizeTargetUrl(raw)` — returns `{ url, domain }` or throws Error.
  Add `https://` to bare hosts; only http/https; strip hash; normalize trailing
  slash for dedupe; preserve path/query; domain = lowercase hostname.
* `parseTargets({ urlsText, csvText, defaultProxy, maxUrls })` — returns
  `{ targets: [{ url, domain, proxy }], ignored: [{ line, raw, reason }] }`.
  `proxy` is a raw proxy string or null. Handles textarea lines (`url` or
  `url | proxy`, `#` comments, blanks) and CSV (`url`/`website`/`site`/
  `merchant` column and optional `proxy`/`proxy_url`/`proxyurl`; headerless =
  url[,proxy]). Validates proxies via `normalizeProxy`; invalid lines go to
  `ignored` with a reason. Dedupe by normalized URL (first wins; later duplicate
  lines ignored with reason "Duplicate URL"). Applies `defaultProxy` when a
  target has no proxy. Enforces `maxUrls`; extra valid targets go to `ignored`
  with "Run limit of N URLs exceeded". Never includes proxy credentials in
  `ignored`.

## src/validation.js

* `normalizeExpiry(raw, now = new Date())` — accepts `MM/YY`, `MM/YYYY`,
  `MM-YY`, `MM-YYYY`, `MMYY`, `MMYYYY`; validates month 1-12 and not expired
  (expiry valid through end of month, evaluated in Asia/Kolkata). Returns
  `{ ok, month, year, twoDigit, normalized: 'MM/YY', fourDigit: 'MM/YYYY',
  error }`.
* `normalizeCard(raw)` — returns `{ ok, card: { number, expiry, expiryFour,
  cvv, name }, errors: [{ field, message }] }`. Number digits only 12-19; name
  2-100 chars trimmed; CVV 3-4 digits.
* `normalizeBilling(raw, cardName)` — returns `{ ok, billing: { name, email,
  phone, address, pincode }, errors }`. Defaults: name = cardName, email =
  `test@example.com`, phone = `9999999999`, address = `''`, pincode = `''`.
  Email basic validation; phone normalized to 10 digits (accepts +91/0 prefix;
  provided invalid phone is an error); address <= 300 chars; pincode 3-12
  alphanumeric/hyphen/space.
* `validateRunRequest(body, cfg)` — returns `{ ok, errors: [{ field, message }],
  value: { urlsText, csvText, card, billing, options: { concurrency, proxy,
  captureTimeoutMs } } }`. Validates body is object, urlsText/csvText strings
  (one required non-empty), card required, billing optional, options object.
  concurrency integer 1-5 (default cfg.concurrency), captureTimeoutMs integer
  1000-180000 (default cfg.captureTimeoutMs), proxy optional and validated via
  normalizeProxy (store normalized object in options.proxy; global proxy string
  may be null). Does not parse URL targets. Never echoes card values in errors.

## src/zip.js

* `createZip(entries)` — entries `[{ name, data, mtime? }]`; returns Buffer of a
  valid ZIP (STORE method, UTF-8 names, CRC32, DOS timestamps, central
  directory, EOCD). Forward slashes in names; reject absolute/`..` paths.
  Deterministic given entries.

## src/db.js

SQLite via `node:sqlite` (`DatabaseSync`), WAL, foreign keys, busy timeout.
Tables: `runs`, `sites`, `run_sites`, `results`, matching the user's data model
plus a `run_sites` join and audit columns. All timestamps ISO UTC strings.

Exports:

* `initDb(dbPath)` — open/close prior connection, create schema, return db.
* `getDb()`, `closeDb()`.
* `createRun({ targets, concurrency, captureTimeoutMs })` — targets
  `[{url, domain}]`; inserts run (`status='queued'`, started_at now, total),
  upserts sites (`first_seen` preserved, status `QUEUED`), inserts run_sites
  positions. Returns `{ runId, siteIds: [{ siteId, url, domain }] }` in target
  order. Never persists proxy or card.
* `markRunRunning(runId)` — status `running`.
* `markRunSiteRunning(runId, siteId)` — run_sites/sites status `RUNNING`.
* `saveResult(result)` — result:
  `{ runId, siteId, bucket, subLabel, rawResponse, screenshotPath,
  checkoutScreenshotPath, logPath, domSnapshotPath, testedAt, durationMs,
  matchedSelectors, responseCandidates, error }`. Upserts `results` unique
  `(run_id, site_id)`; sets run_sites/sites status `DONE` (or `ERROR` for
  `bucket='ERROR'`); updates runs counts; returns `{ resultId }`.
* `finishRun(runId, status='completed')` — refresh counts, set finished_at and
  status.
* `recoverInterruptedRuns()` — for runs in `queued`/`running`, create
  `ERROR`/`MANUAL_REQUIRED` results for unfinished run_sites with
  rawResponse `'Run interrupted by server restart before this site was tested.'`,
  mark runs `interrupted`, set finished_at, refresh counts. Called on startup.
* `getRun(runId)` — API-shaped run object per `docs/API_CONTRACT.md`
  (`id,status,startedAt,finishedAt,total,tested,bucketA,bucketB,errors,manual,
  concurrency,captureTimeoutMs,durationMs,isActive`), or null.
* `listRuns(limit)` — newest-first API-shaped run objects (max 200).
* `getRunResults(runId)` — API-shaped rows in position order:
  `{ siteId, position, url, domain, status, resultId, bucket, subLabel,
  rawResponse, error, testedAt, durationMs, screenshotPath,
  checkoutScreenshotPath, logPath, domSnapshotPath, manual, screenshotUrl,
  checkoutScreenshotUrl, logUrl, domUrl, matchedSelectors, responseCandidates }`.
  Artifact URLs follow the contract; null when artifact path absent. Pending
  rows have resultId/bucket/etc null and status from run_sites. `manual` true
  iff bucket `ERROR` and subLabel in `MANUAL_QUEUE_LABELS`.
* `getResult(resultId)` — joined result/site/run fields including runId,
  runStartedAt, artifact paths/URLs, matchedSelectors, responseCandidates, or
  null.
* `getManualQueue({ runId, limit = 200, offset = 0 } = {})` — API manual items per
  contract (fields: resultId, runId, siteId, url, domain, bucket, subLabel,
  reason, rawResponse, testedAt, durationMs, runStartedAt, screenshotUrl,
  checkoutScreenshotUrl, logUrl, domUrl), newest tested_at first.
* `getRunExportRows(runId)` — all rows in position order with raw DB fields,
  parsed matchedSelectors/responseCandidates, and artifact relative paths (for
  CSV/JSON/ZIP builders); may reuse more detailed internals than
  `getRunResults`.

Manual queue labels come from `classify.js`. Counts: tested = bucket A + B +
errors. `manual` counts ERROR rows whose subLabel is in
`MANUAL_QUEUE_LABELS`. `createRun`/`saveResult`/`finishRun` are synchronous;
wrap multi-statement writes in transactions.
