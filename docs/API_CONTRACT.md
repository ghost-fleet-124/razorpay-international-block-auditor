# API and UI Contract

The Express server binds to `HOST:PORT` (local default `127.0.0.1:3000`; Railway
default `0.0.0.0` with Railway's `PORT`) and serves the single-page UI from
`public/index.html`. All API responses are JSON unless noted. Errors use
`{ "error": "human-readable message", "details": [...] }` with an appropriate
4xx/5xx status.

## Deployment authentication

Local `npm start` (no `APP_PASSWORD`, no Railway/container guard) is open.
Container/Railway deployments use **HTTP Basic auth** on every route except
`GET /api/health`:

* `APP_PASSWORD` set → credentials are `APP_USERNAME` (default `operator`) and
  `APP_PASSWORD`.
* Otherwise, when any `RAILWAY_*` variable or `REQUIRE_AUTH=true` is present, a
  random password is generated at boot and printed once in the startup log.
* `ALLOW_PUBLIC_ACCESS=true` explicitly disables auth (use only behind an
  authenticated proxy).

Unauthenticated requests receive `401` with
`WWW-Authenticate: Basic realm="Razorpay International-Block Auditor", charset="UTF-8"`.
API requests get `{ "error": "Authentication required." }`; UI/static requests get
a plain-text 401 so the browser prompts natively. Authentication is checked
before JSON body parsing. `GET /api/health` is always public for platform
healthchecks and is redacted when auth is enabled.

`src/server.js` exports `createApp()`, `startServer({ port, host, config, manager,
auth } = {})` (resolves to `{ server, app, manager, port, url, config, auth }`),
and `stopServer(server)` for tests and embedding. When run directly
(`require.main === module`) it calls `startServer()` and handles SIGINT/SIGTERM
gracefully. `src/worker.js` exports `RunManager` and a shared singleton
`runManager`.

Card data is accepted only in the `POST /api/runs` request body and is held in
worker memory for the duration of that run. It is never written to SQLite,
session logs, artifacts, or server logs.

## Run lifecycle

`run.status` is one of `queued`, `running`, `completed`, `interrupted`.
A run is live while `status` is `queued` or `running`. After a server restart,
unfinished work is recovered as `interrupted` and queued for manual review.

`run` objects returned by the API:

```json
{
  "id": 1,
  "status": "running",
  "startedAt": "2026-12-15T14:20:00.000Z",
  "finishedAt": null,
  "total": 800,
  "tested": 37,
  "bucketA": 2,
  "bucketB": 30,
  "errors": 5,
  "manual": 5,
  "concurrency": 2,
  "captureTimeoutMs": 45000,
  "durationMs": 123456,
  "isActive": true
}
```

`tested` includes Bucket A, Bucket B, and ERROR results. `manual` counts results
queued to the operator (see Manual queue).

## `POST /api/runs`

Starts a run and returns immediately. Request body:

```json
{
  "urlsText": "https://merchant-one.example\nhttps://merchant-two.example | http://user:pass@proxy.example:8080",
  "csvText": "url,proxy\nhttps://merchant-three.example,",
  "card": {
    "number": "4111 1111 1111 1111",
    "expiry": "12/28",
    "cvv": "123",
    "name": "Ops Test Card"
  },
  "billing": {
    "name": "Ops Test Card",
    "email": "test@example.com",
    "phone": "8123456789",
    "address": "1 Test Street",
    "pincode": "400001"
  },
  "options": {
    "concurrency": 2,
    "proxy": "http://proxy.example:8080",
    "captureTimeoutMs": 45000
  }
}
```

* `urlsText` lines: URL, optionally followed by ` | ` and a per-site proxy URL.
  Lines beginning with `#` and blank lines are ignored. Bare hostnames receive
  `https://`.
* `csvText`: optional CSV upload. Recognized columns: `url` (or `website`, `site`,
  `merchant`), optional `proxy` (or `proxy_url`, `proxyurl`). Headerless CSV is
  treated as `url[,proxy]`. Quoted fields are supported.
* URLs may be http or https only. Duplicates are removed. Invalid lines are
  reported in `ignored` rather than aborting the batch. If there are no valid
  URLs the request fails with 400.
* `ignored` items are `{ "line": <1-based textarea line or CSV record number>,
  "raw": "<sanitized source text; proxy credentials removed>", "reason":
  "<human-readable reason>" }`.
* `card.number`: 12-19 digits; spaces and dashes are ignored.
* `card.expiry`: `MM/YY`, `MM/YYYY`, `MM-YY`, or `MM/YYYY`; must not be expired.
* `card.cvv`: 3 or 4 digits.
* `card.name`: required, 2-100 characters.
* `billing`: optional. Missing email/phone fall back to `test@example.com` and
`8123456789` when Razorpay asks for contact details (Razorpay rejects synthetic
repeating numbers such as `9999999999`).
* `options.concurrency`: integer 1-5, default from `CONCURRENCY` (2).
* `options.proxy`: optional global proxy applied when a target has no per-site
  proxy. Supported schemes: http, https, socks4, socks5. Credentials are never persisted.
* `options.captureTimeoutMs`: integer 1000-180000, default from
  `CAPTURE_TIMEOUT_MS` (45000).

Success: `202 Accepted`

```json
{
  "runId": 1,
  "total": 3,
  "ignored": [{ "line": 4, "raw": "ftp://bad.example", "reason": "Only http and https URLs are supported." }],
  "run": { "...": "run object" }
}
```

## `GET /api/health`

Public (no auth required). Local/open mode returns the full object:

```json
{
  "ok": true,
  "service": "razorpay-international-block-auditor",
  "time": "2026-12-15T14:20:00.000Z",
  "version": "1.0.0",
  "browser": { "executablePath": "...", "available": true },
  "activeRuns": 0,
  "activeRunIds": []
}
```

When auth is enabled, `browser.executablePath` and `activeRunIds` are omitted:
only `ok`, `service`, `time`, `version`, `browser.available` and `activeRuns`
are returned. Platform healthchecks should treat HTTP 200 (or `ok === true`) as
healthy; browser availability is informational.

## `GET /api/runs?limit=`

Returns `{ "runs": [run, ...] }`, newest first. `limit` is 1-200 (default 50;
the operator UI requests the 200 most recent runs).

## `GET /api/runs/:id`

Returns `{ "run": run, "results": [row, ...] }`, where rows follow the target
order. Every target appears, including queued and running rows.

Row shape:

```json
{
  "siteId": 12,
  "position": 0,
  "url": "https://merchant.example",
  "domain": "merchant.example",
  "status": "DONE",
  "resultId": 5,
  "bucket": "A",
  "subLabel": "INTERNATIONAL_BLOCKED",
  "rawResponse": "International cards are not supported",
  "error": null,
  "testedAt": "2026-12-15T14:20:15.000Z",
  "durationMs": 15000,
  "screenshotUrl": "/api/results/5/screenshot",
  "checkoutScreenshotUrl": "/api/results/5/screenshot?kind=checkout",
  "logUrl": "/api/results/5/log",
  "manual": false
}
```

`status` is one of `QUEUED`, `RUNNING`, `DONE`, `ERROR`. `bucket` is `A`, `B`,
`ERROR`, or null while pending. `screenshotUrl`, `checkoutScreenshotUrl`, and
`logUrl` are null when that artifact was not produced. `manual` is true when the
row belongs in the manual queue.

For structured Razorpay Standard Checkout terminal errors returned by
`POST /v1/standard_checkout/payments/create/ajax`, `rawResponse` is the exact
gateway JSON body, for example:

```json
{"error":{"code":"BAD_REQUEST_ERROR","description":"Your payment didn't go through as it was declined due to potential risk. Try another payment method.","step":"payment_initiation","reason":"payment_risk_check_failed","source":"internal"}}
```

The session log additionally records the parsed signal as `gatewaySignal`
(`kind`, `reason`, `description`, `source`, `code`, `step`, `status`) and
`capture.earlyTerminal: true`. The UI response cell shows the exact description
and `reason`; the details dialog and Manual Queue show the full pretty-printed
JSON under "Gateway response (exact)".

## `GET /api/runs/:id/export.csv`

Downloads UTF-8 CSV (with BOM) containing one row per result. Columns:
`run_id, site_id, url, domain, bucket, sub_label, raw_response, tested_at,
duration_ms, screenshot_path, checkout_screenshot_path, log_path, matched_selectors,
error`.

## `GET /api/runs/:id/export.json`

Downloads a self-contained JSON audit file:

```json
{
  "generatedAt": "...",
  "run": { "...": "run object" },
  "summary": { "total": 3, "tested": 3, "bucketA": 1, "bucketB": 2, "errors": 0, "manual": 0 },
  "results": [
    {
      "...": "row fields",
      "matchedSelectors": [{ "field": "card.number", "selector": "input[name=\"card.number\"]" }],
      "responseCandidates": [{ "text": "...", "source": "iframe:..." }],
      "sessionLog": { "...": "contents of the per-site session log or null" }
    }
  ]
}
```

## `GET /api/runs/:id/export/screenshots.zip`

Downloads `run-<id>-screenshots.zip`: all `screenshot.png` and `checkout.png`
files under `screenshots/run-<id>/site-<siteId>/`.

## `GET /api/runs/:id/export.zip`

Downloads `run-<id>-evidence.zip` containing:

```
manifest.json
results.csv
results.json
screenshots/run-<id>/site-<siteId>/screenshot.png
screenshots/run-<id>/site-<siteId>/checkout.png
logs/run-<id>/site-<siteId>/session.json
dom/run-<id>/site-<siteId>/dom-snapshot.html   (when captured)
```

## Artifact endpoints

* `GET /api/results/:id/screenshot` → full-page PNG (404 when unavailable).
* `GET /api/results/:id/screenshot?kind=checkout` → Razorpay iframe PNG.
* `GET /api/results/:id/log` → session log JSON (inline or downloaded).
* `GET /api/results/:id/dom` → captured DOM snapshot HTML when available.

## `GET /api/manual`

Optional query `runId`, `limit` (1-500, default 200) and `offset` (0-1000000,
default 0). Returns manual-queue items across all runs, newest first:

```json
{
  "items": [
    {
      "resultId": 9,
      "runId": 1,
      "siteId": 7,
      "url": "https://merchant.example",
      "domain": "merchant.example",
      "bucket": "ERROR",
      "subLabel": "OTP_REQUIRED",
      "reason": "OTP_REQUIRED",
      "rawResponse": "Enter OTP sent to your registered mobile number",
      "testedAt": "2026-12-15T14:22:00.000Z",
      "durationMs": 18000,
      "runStartedAt": "2026-12-15T14:20:00.000Z",
      "screenshotUrl": "/api/results/9/screenshot",
      "checkoutScreenshotUrl": "/api/results/9/screenshot?kind=checkout",
      "logUrl": "/api/results/9/log"
    }
  ]
}
```

Queued labels: `LOGIN_REQUIRED`, `OTP_REQUIRED`, `MANUAL_REQUIRED`,
`RAZORPAY_NOT_FOUND`, and `ERROR/TIMEOUT` (no response captured). Each item must
offer an "Open in browser" action for the merchant URL plus its screenshot and
evidence log.

The UI loads the manual queue in pages of 500 using `offset` and offers a
"Load more" action while the last page was full, so queues larger than 500
items remain fully reachable. Auto-refresh while runs are active re-fetches the
currently loaded pages.

## UI routes (hash based)

| Hash | View |
| --- | --- |
| `#/new` (default) | New run form: URLs textarea, CSV upload, card form, billing, options, Start run |
| `#/runs/:id` | Live progress table, filter tabs All / Bucket A / Bucket B / Errors, summary, exports |
| `#/history` | Run history list with summary and links/exports |
| `#/manual` | Operator manual queue with screenshot preview and "Open in browser" |

The live run view polls `GET /api/runs/:id` about once per second while the run
is active, and once more after it finishes. History and manual views poll about
every two seconds while any run is active. Filters operate client-side on the
rows returned by the API. All merchant-derived strings must be rendered with
textContent / escaped HTML.

After a successful `POST /api/runs`, clear the card number, expiry, CVV, and
cardholder name inputs and navigate to `#/runs/<runId>`.
