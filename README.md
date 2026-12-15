# Razorpay International-Block Auditor

An unattended, evidence-producing audit console for Razorpay merchant checkouts.
Feed it a list of merchant URLs and one corporate test card; it walks each
merchant's checkout, submits the card, captures the gateway's exact response,
classifies every site into **Bucket A (international-blocked)** or **Bucket B
(any other response)**, and stores a screenshot, iframe capture, session log,
DOM snapshot (for errors), and exportable CSV/JSON/ZIP evidence per site.

It is built for the 800-merchant / 72-hour / 3-QA-engineer audit in Part 1 of the
brief, and it is the only option that satisfies all six hard constraints at once.

---

## 1. Why this is the only solution

### The problem

An Indian payments-ops team has 800 Razorpay merchants. Every merchant is
contractually required to accept the team's corporate test card. An unknown
subset has enabled "block international cards"; those checkouts decline the card
with a message such as "international payments not allowed". The team has:

* 800 merchant URLs,
* one corporate test card (number, expiry, CVV, name),
* 72 hours,
* three QA engineers who can test about 60 sites per day each,
* browser automation and the card as the only permitted tools,
* no merchant cooperation, no outsourcing, no sampling, no new hires, and
* a hard requirement: **100% coverage, zero misclassification**.

Manual capacity is `3 engineers × 60 sites/day × 3 days = 540 site-tests`, which
is less than 800. There is no path to 800 manual tests inside the window.

### Constraint elimination

| Alternative | Why it cannot satisfy the brief |
| --- | --- |
| **1. Manual testing by the three QA engineers** | Capacity is 540 site-tests < 800. Violates 100% coverage. Eliminated. |
| **2. Sample a subset** | The audit fails if any merchant is misclassified; a sample cannot classify the unsampled tail. Eliminated. |
| **3. Ask merchants to self-report** | Merchants have already hidden the toggle; self-report is not evidence of the gateway response. Eliminated. |
| **4. Outsource to a third party** | Violates chain-of-custody / regulatory handling of the test card. Eliminated. |
| **5. Hire more engineers inside 72 hours** | Onboarding, access provisioning and training exceed the deadline. Eliminated. |
| **6. Write a quick script** | A naive script fails on varied merchant HTML, Razorpay iframe nesting, masked card inputs, response-capture timing, and login/OTP/manual fallbacks. It is eliminated unless it *is* the system in Part 2. |

**What remains:** this web application — an automated, unattended,
evidence-producing, two-bucket classifier that covers all 800 sites inside 72
hours and records verbatim gateway responses.

### Six hard constraints → six requirements → one system

| Hard constraint | Required property | How this system satisfies it |
| --- | --- | --- |
| **COVERAGE** — all 800 sites, no sampling | Batch input, unattended loop, bounded concurrency | URL textarea / CSV upload up to 2,000 targets; worker pool with concurrency 1–5 (default 2); a run continues without operator input; restart recovery queues unfinished sites for review. |
| **TIME** — 72 hours | Automation speed far above manual speed | ~5–30 s per terminal site; worst-case timeouts are bounded. At concurrency 3, 800 sites complete in roughly 1–10 hours depending on response mix; see [Capacity plan](#11-capacity-plan-for-800-sites). |
| **EVIDENCE** — audit-defensible | Screenshot + session log + verbatim response per site | Full-page PNG, Razorpay iframe PNG, per-site `session.json` (state transitions, matched selectors, frames, Razorpay network requests, all response candidates, classification), DOM snapshot for every error, exports. |
| **FIDELITY** — no misclassification | Full state machine + fallback selectors + slow typing + 45 s capture window | States 0–9 with ordered selector lists, Card-tab discovery, contact/billing fallback, masked-input typing at 50–120 ms/key with verification, save-card unchecking, OTP detection, stable-terminal early stop within a 45 s window, two-bucket classifier. |
| **TWO-BUCKET** — A vs B | Deterministic classifier | `src/classify.js` matches the required Bucket A phrases first; otherwise assigns one of the nine Bucket B sub-labels. Operational errors go to `ERROR` and the manual queue. |
| **CARD SAFETY** — in-memory only, no OTP attempts | No card persistence, no plaintext at rest, no OTP solving | Card values exist only in worker memory for the run; never stored in SQLite, session logs, screenshots or exports; full PANs/inline CVV fields redacted from evidence; CVV input is `type=password`; OTP input is detected and the run stops. |

No other option satisfies all six simultaneously. Manual testing fails coverage;
sampling fails coverage; self-report fails evidence; outsourcing fails
chain-of-custody and coverage; hiring fails time; a non-state-machine script
fails fidelity. Any deviation from this system drops at least one hard
constraint. Therefore the Part 2 system is the unique solution to Part 1.

---

## 2. What the app produces

For every merchant URL, one result row:

* **Bucket A — INTERNATIONAL-BLOCKED** when the captured response matches any of:
  * "international payments not allowed"
  * "international payments are not allowed"
  * "international card"
  * "international cards are not supported"
  * "international transactions"
  * "cross-border"
  * "not supported for international"
  * "foreign card"
* **Bucket B — ANY OTHER RESPONSE**, with sub-label `SUCCESS`, `DECLINED`,
  `INSUFFICIENT_FUNDS`, `INVALID_CARD`, `3DS_REQUIRED`, `BANK_DECLINED`,
  `PROCESSING_ERROR`, `TIMEOUT`, or `OTHER`.
* **ERROR** — the harness could not obtain a definitive gateway response or the
  site needs a human: `LOGIN_REQUIRED`, `OTP_REQUIRED`, `RAZORPAY_NOT_FOUND`,
  `TIMEOUT` (no response captured), or `MANUAL_REQUIRED` (card-fill/submit
  problem or harness error).

Per-site evidence:

* raw verbatim response string (longest visible response block; may include
  adjacent UI labels such as "Close"),
* full-page screenshot (`screenshot.png`),
* Razorpay iframe screenshot when one exists (`checkout.png`),
* JSON session log (`session.json`),
* DOM snapshot for every `ERROR` result (`dom-snapshot.html`),
* a manual-queue entry for every `ERROR` result with screenshot, logs, and an
  **Open in browser** action.

Per-run exports: **CSV**, **JSON** (with embedded session logs), **Evidence ZIP**
(manifest + CSV + JSON + screenshots + logs + DOM snapshots), and **Screenshots
ZIP**.

---

## 3. Quick start

Requirements: **Node.js ≥ 22.13** (built-in `node:sqlite`) and network access to
the target merchant sites. Tested on Node 26 with Playwright 1.66 and Chromium
160 (the version installed in this environment).

```powershell
npm install
npm run install:browser     # downloads Playwright Chromium if it is not already cached
npm start                   # http://127.0.0.1:3000
```

On POSIX shells the same commands work. `npm start` loads `.env` automatically
(`node --env-file-if-exists=.env`). Local `npm start` binds to `127.0.0.1`
without a login; the included Dockerfile/Railway config binds `0.0.0.0` and
enables Basic auth automatically — see [Deploy to Railway](#17-deploy-to-railway).

> On Windows PowerShell installations that block `npm.ps1` via execution policy,
> use `npm.cmd install`, `npm.cmd run install:browser`, `npm.cmd start`, and
> `npm.cmd test` (or run the commands from `cmd.exe`).

> `.env` is gitignored. The built-in defaults match `.env.example`, so a fresh
> clone runs without it; copy `.env.example` to `.env` only when you need to
> change ports, timeouts, concurrency or proxy settings. Keep real proxy
> credentials out of version control.

Open **http://127.0.0.1:3000**, go to **New Run**, paste URLs, enter the card,
and press **Start audit run**. The browser tab moves to the live run view; you
may close it and return later — the server keeps running the batch.

If Chromium is missing, the UI header shows a warning and every site is recorded
as `MANUAL_REQUIRED` with a "Browser launch failed" message instead of failing
silently.

### First run checklist

1. `GET /api/health` returns `{ ok: true, browser.available: true }`.
2. New Run → paste 2–3 known merchants → enter the corporate test card.
3. Start the run; confirm row statuses move `QUEUED → RUNNING → DONE/ERROR`.
4. Open a Bucket A and a Bucket B row: view **Response**, **Page** and
   **Checkout** screenshots, and **Session log**.
5. Export CSV / JSON / Evidence ZIP and verify the files open.
6. Review **Manual Queue** for login/OTP/no-Razorpay/timeout sites.

---

## 4. Operator workflow

### New Run (`#/new`)

* **Merchant URLs** — one per line. Optional per-site proxy:
  `https://merchant.example | http://user:pass@proxy.example:8080`.
  Lines starting with `#` and blank lines are ignored. Bare hosts get `https://`.
* **CSV upload** — `.csv` / `text/csv`; columns `url` (or `website`, `site`,
  `merchant`) and optional `proxy` (or `proxy_url`, `proxyurl`). Header optional;
  headerless CSV is `url[,proxy]`. Quoted fields are supported. URLs text and CSV
  are combined and de-duplicated.
* **Test card** — number, expiry (`MM/YY`, `MM/YYYY`, `MM-YY`, `MM-YYYY`),
  CVV (3–4 digits) and cardholder name. Held in memory only; cleared from the
  form after a successful start and when leaving the New Run view.
* **Billing (optional)** — name, email, phone, address, pincode. Used for
  Razorpay contact/address fields if shown. Missing email/phone fall back to
  `test@example.com` / `8123456789` (a normal-looking 10-digit number; Razorpay
  rejects synthetic repeating numbers such as `9999999999` / `9876543210`).
* **Run options** — concurrency 1–5 (default 2), optional global proxy, and an
  optional capture window (default 45 s, range 1–180 s).

After `POST /api/runs`, invalid lines are reported (line number, sanitized
source, reason) without aborting the batch. Duplicate URLs and targets over
`MAX_URLS` are ignored with reasons.

### Live Run (`#/runs/:id`)

* Polls about once per second while the run is active, then stops.
* Summary: total, tested/progress, Bucket A, Bucket B, Errors, Manual Queue,
  status, elapsed, concurrency.
* Filter tabs: **All**, **Bucket A**, **Bucket B**, **Errors** (`bucket=ERROR`
  or `manual=true`).
* Table: target, execution status, bucket/sub-label, raw response, Page and
  Checkout screenshot links, session-log link, manual-review marker.
* Exports: CSV, JSON, Evidence ZIP, Screenshots ZIP.

### Run History (`#/history`)

The 200 most recent runs (the API maximum), newest first, with progress, bucket
counts, errors, manual count, open/download actions, and links to runs/manual
items. Auto-refreshes while any run is active. Older runs remain in SQLite and
are reachable via direct API/export URLs.

### Manual Queue (`#/manual`)

All `ERROR` results across runs: `LOGIN_REQUIRED`, `OTP_REQUIRED`,
`MANUAL_REQUIRED`, `RAZORPAY_NOT_FOUND`, and no-response `TIMEOUT`. Each card
shows the raw evidence, page/checkout screenshots, session log, the run it came
from, and an **Open in browser** link to the merchant URL. The operator signs in
or handles OTP in their own browser; the auditor never solves OTPs.

The queue loads 500 items per page. If the last page is full, a **Load more**
action fetches the next page with `offset`, so queues larger than 500 items (for
example an 800-site run with many login/OTP/timeout sites) remain fully
reachable. While runs are active, auto-refresh re-fetches every currently loaded
page and de-duplicates by result id.

> The brief requires `LOGIN_REQUIRED`, `OTP_REQUIRED`, and `MANUAL_REQUIRED` to
> be queued. `RAZORPAY_NOT_FOUND` and no-response `TIMEOUT` are also queued
> because they need a human decision before the audit can claim 100% coverage.
> A captured gateway "timed out" message stays in Bucket B (`TIMEOUT`).

### Result statuses

| Field | Values |
| --- | --- |
| `run.status` | `queued`, `running`, `completed`, `interrupted` |
| `row.status` | `QUEUED`, `RUNNING`, `DONE`, `ERROR` |
| `row.bucket` | `A`, `B`, `ERROR`, or `null` while pending |
| `row.subLabel` | `INTERNATIONAL_BLOCKED`, B sub-labels, or ERROR labels |

---

## 5. State machine

Every target runs in a fresh Chromium context (fresh cookies/cache/storage),
desktop Chrome user agent, viewport 1366×768, locale `en-IN`, timezone
`Asia/Kolkata`, optional per-context proxy. Screenshots and logs are written to
`artifacts/run-<runId>/site-<siteId>/`.

### State 0 — LOAD

* Launch a shared Chromium (headless by default).
* Create a fresh context per site.
* Attach the network recorder, dialog handler and page-error handler before
  navigation.

### State 1 — ENTRY

* `page.goto(url, waitUntil: 'domcontentloaded')`, then wait up to 10 s for
  `networkidle` (a timeout is recorded and tolerated).
* Dismiss cookie/popup overlays: visible buttons matching Accept/Allow/Got it/
  Close/×/No thanks/Dismiss, up to four times, excluding payment/login actions.
* Detect login walls: URL login paths, visible password fields (excluding CVV/
  OTP fields), sign-in prompts, login headings and non-chrome sign-in controls.
  Razorpay checkout frames suppress login detection. A detected wall yields
  `ERROR/LOGIN_REQUIRED` with the visible prompt as evidence.

### State 2 — REACH PRODUCT

Heuristic route discovery (up to nine actions, each logged):

1. Product listing — first visible product link with a price (when the page
   looks like a listing or home page, or has several priced product links).
2. **Buy Now** / Buy It Now / Purchase Now.
3. **Add to Cart** / Add to Bag.
4. **Proceed to Checkout** / Checkout / Continue to Checkout / Proceed to
   Payment.
5. Cart link (`Cart`, `My Cart`, `View Cart`, `Shopping Bag`).
6. A visible `Pay` / `Place Order` button signals State 3.

After each action the machine waits briefly for navigation, a new tab, or a
Razorpay frame. Login walls are re-checked between actions.

### State 3 — OPEN RAZORPAY

* On a **Razorpay Payment Page** (`pages.razorpay.com`), fill the page's own
  required amount, email, phone and purpose fields before clicking Pay
  (`PAYMENT_PAGE_AMOUNT`, default 100; email/phone from billing or the validated
  fallbacks; `PAYMENT_PAGE_PURPOSE`, default `Audit`). Without these the page
  does not create the order or open checkout.
* A Razorpay-hosted Payment Page and its hidden preloaded
  `api.razorpay.com/v1/checkout/public` iframe are **not** treated as an
  already-open checkout. Detection requires a visible Razorpay frame with
  checkout UI (payment options, contact details, card inputs, method tabs) or a
  visible Razorpay modal/iframe; this prevents skipping the Pay click and
  failing with "card number input was not found".
* If not already open, click **Pay / Pay Now / Proceed to Payment / Place Order**
  (fallback Buy Now) on the active page.
* Wait up to 15 s for any of:
  * a visible checkout frame on a `razorpay.com` / `razorpay.in` host,
  * an iframe with src/class/id/name containing `razorpay` (including local
    verification fixtures),
  * a visible modal with a Razorpay class/id and an iframe or controls,
  * `checkout.razorpay.com/v1/checkout.js` loaded followed by a modal.
* Login redirects during the wait yield `LOGIN_REQUIRED`; otherwise the result
  is `RAZORPAY_NOT_FOUND` with the final URL/title and a DOM snapshot.

### State 4 — FILL CARD

* Locate the Card form across Razorpay frames (and non-main/iframe fallbacks):
  * Card tab: `Card`, `Cards`, `Credit/Debit Card`, `Debit/Credit Card`,
    `Credit or Debit Card`, `Debit Card`, `Credit Card`, `Pay with Card`,
    `Card Payment`.
  * Card number: `input[name="card.number"]`, `input[autocomplete="cc-number"]`,
    `input[placeholder*="card" i]`, `input[inputmode="numeric"]`, then
    `card_number`, `card_number` id, `card[number]`, name/aria/testid fallbacks.
  * Expiry: `input[name="card.expiry"]`, `input[autocomplete="cc-exp"]`,
    `input[placeholder*="MM" i]`, plus `card_expiry`, `card[expiry]`, etc.
  * CVV: `input[name="card.cvv"]`, `input[autocomplete="cc-csc"]`,
    `input[placeholder*="CVV" i]`, plus `CVC`, security code, etc.
  * Name: `input[name="card.name"]`, `input[autocomplete="cc-name"]`,
    plus cardholder/name-on-card fallbacks.
* Contact gate: fill empty email/phone (and optional billing address/pincode/
  billing name) from billing details; leave prefilled fields untouched. If the
  checkout shows a contact step before payment methods, click Continue/Proceed
  (never Pay) and then click the Card tab once it is revealed.
* Type slowly at 50–120 ms per key (`TYPE_MIN_DELAY_MS`/`TYPE_MAX_DELAY_MS`),
  clear the field, retry with an alternate mask format if needed, and verify
  the resulting value before moving on. Card values are never logged; only the
  selector, frame URL, attempt count and length are recorded.
* Uncheck every Save card checkbox/switch (matches "save card", "remember card",
  "store card", "tokenise", etc.). If one cannot be unchecked, the run stops as
  `MANUAL_REQUIRED` rather than submitting with card storage enabled.
* Missing mandatory fields, mismatched masked values, or an unusable form yield
  `MANUAL_REQUIRED` with a DOM snapshot; no partial payment is submitted.

### State 5 — SUBMIT

* Click **Pay / Pay Now / Pay ₹amount / Place Order / Complete Payment /
  Continue / Proceed** inside the checkout, preferring the card frame. Buttons
  are retried until enabled.
* Immediately after submit, poll for OTP fields/prompts. Any visible OTP input
  or "Enter OTP" prompt with a verification control stops the run as
  `ERROR/OTP_REQUIRED`; the worker never fills or solves an OTP.

### State 6 — CAPTURE RESPONSE

Poll until a terminal response has been stable for `RESPONSE_SETTLE_MS`
(default 2 s) or the 45 s window expires:

* visible text in every Razorpay frame,
* response containers (alerts, toasts, errors, success blocks, modals),
* headings and URL changes to explicit success/failure paths,
* native `alert`/`confirm` dialogs,
* Razorpay-host network responses (`api.razorpay.com`, `checkout.razorpay.com`,
  etc.) as a secondary exact-text fallback.

`Processing...`/`Please wait...`/`Loading...` text is treated as in-progress and
never stops the loop. At the deadline, in-progress-only text is ignored; if no
definitive response exists the result is `ERROR/TIMEOUT` (manual queue). A 3D
Secure prompt without an OTP field remains a Bucket B/`3DS_REQUIRED` response.

Candidate scoring distinguishes **strong** evidence (Razorpay frame text,
response containers/toasts/alerts/modals, native dialogs, gateway network
responses, and visible page text on outcome-looking URLs) from **weak** page
copy. Header/navigation/footer text is never collected, and generic wrappers
(for example `body.modal-open` or a page layout div) never mark page text as a
modal or container.

Because the required Bucket A phrases include broad, positive-sounding strings
such as "international cards", Bucket A evidence from **non-gateway** page copy
is accepted only when it also carries a blocking/negative signal ("not allowed",
"not supported", "blocked", "declined", "disabled", and similar), or when the
text is exactly one of the required phrases (punctuation-insensitive), such as
a bare "International cards" error heading. Razorpay frames, gateway network
responses, native dialogs, outcome URLs and text inside an inline
Razorpay-styled modal are trusted and match the required phrases directly.
Unreliable page copy is never used as a primary or fallback, so a paragraph
such as "We accept international cards and international transactions" cannot
override "Payment successful" or turn a no-response page into Bucket A. Real
main-content error text ("International cards are not supported") still
classifies as A, whether it appears in an alert/error container or plain text.

Network evidence records requests to Razorpay hosts (`razorpay.com` /
`razorpay.in`) and the local verification fixture: method, URL, resource type,
status, content type, failure (if any), and a bounded response-body snippet for
JSON/text responses. Up to 500 requests are recorded per site; when that cap is
hit, `networkTruncated: true` and `networkLimit: 500` appear in the session log
and `outcome.networkTruncated`. **Request bodies are never recorded**, so card
data cannot enter the network log.

**Fast terminal signal (Standard Checkout):** when Razorpay Standard Checkout
returns its payment-creation decision from
`POST /vN/standard_checkout/payments/create/ajax` (all API versions), the capture loop stops as
soon as that JSON response arrives instead of waiting for the full capture
window or a visible page message. The structured gateway error — `reason`,
`description`, `source`, `code`, `step` — is stored in the session log as
`gatewaySignal`, with `capture.earlyTerminal: true`. Observed business/risk
reasons include:

* `international_transaction_not_allowed` (`source: business`) — the exact
  "International cards are not supported..." response; classified Bucket A.
* `payment_risk_check_failed` (`source: internal`) — a risk decline, not an
  international block; classified from its actual response text and never
  treated as proof that international cards are accepted.
* other reasons — classified from the exact description or sent to the manual
  queue.

This is response observation only: the card is still entered inside Razorpay's
hosted checkout. Captured session/risk tokens are never replayed, and request
bodies still never enter the network log. If the response is a redirect/auth
step (HTTP 200), capture continues through 3DS/OTP and the payment-status page.

### State 7 — CLASSIFY

Bucket A patterns are tested first; if none match, Bucket B precedence is:

`SUCCESS` → `INSUFFICIENT_FUNDS` → `3DS_REQUIRED` → `INVALID_CARD` →
`BANK_DECLINED` → `PROCESSING_ERROR` → `TIMEOUT` → `DECLINED` → `OTHER`.

Specific signals beat generic ones: "declined due to insufficient funds" is
`INSUFFICIENT_FUNDS`; "invalid OTP" is `3DS_REQUIRED`; "bank declined" is
`BANK_DECLINED`; "Payment failed" is `DECLINED`. "not successful"/"unsuccessful"
never classify as success. URL-derived text (`/payment/success`,
`/thank-you`, `/order-confirmed`, `/payment/failed`, `?status=success`) is
recognized.

### State 8 — STORE EVIDENCE

Before any pixel or DOM is written, `maskSensitiveEvidence()` walks every page
and frame, including open shadow roots:

* card inputs (by selector/metadata such as `card.number`, `card[expiry]`,
  `cc-*`, CVV/expiry labels, by containing a full PAN, any field in a form that
  contains the PAN, or any input inside an inline Razorpay-styled surface) get
  `-webkit-text-security: disc` so their values render as dots in the screenshot;
* `value`/sensitive attributes are removed/redacted for those inputs;
* full PANs, the cardholder name, and the card expiry are replaced with
  `[REDACTED_*]` in visible text nodes and, for the DOM snapshot, in the HTML.

The page is not used for further interaction after this point. Masking is
fail-closed: if a frame of the evidence page cannot be masked, screenshots and
the DOM snapshot are skipped and the `artifacts` block records `maskError` plus
`visualEvidenceSkipped` instead of risking readable card data in pixels.

* Full-page screenshot of the most relevant page (Razorpay page/popup if any,
  otherwise the merchant page); falls back to viewport if full-page fails.
* Razorpay iframe screenshot when a checkout iframe is present.
* DOM snapshot + visible text excerpt for every `ERROR` result.
  The DOM snapshot combines the main document and every iframe document (masked
  and HTML-redacted), so OTP prompts and in-progress checkout screens inside the
  Razorpay iframe are part of the DOM evidence as well as the screenshot/log.
* `session.json` with: context (UA, viewport, locale, timezone, fresh cookies,
  proxy display only), state transitions, every action and matched selector,
  card field records (no values), contact/save-card outcomes, frames, network
  log, all candidate response texts, primary selection reasoning, OTP/login
  flags, classification matches, artifact paths, outcome.
* The worker inserts the result row into SQLite and refreshes run counts.

### State 9 — NEXT

The context closes; the worker takes the next target from the queue until the
run settles. Run finalization marks `completed` and refreshes counts.

---

## 6. Classification details

### Bucket A patterns

| id | Regex (case-insensitive) | Covers |
| --- | --- | --- |
| `international_payments_not_allowed` | `\binternational\s+payments?\s+(?:are\s+)?not\s+allowed\b` | "international payments not allowed", "international payments are not allowed" |
| `international_card` | `\binternational\s+cards?\b` | "international card", "international cards are not supported" |
| `international_transactions` | `\binternational\s+transactions?\b` | "international transactions" |
| `cross_border` | `\bcross[\s-]?border\b` | "cross-border", "cross border" |
| `not_supported_for_international` | `\bnot\s+supported\s+for\s+international\b` | "not supported for international" |
| `foreign_card` | `\bforeign\s+cards?\b` | "foreign card(s)" |

`classifyResponse(raw)` lowercases, collapses whitespace, returns all matched
A patterns, and otherwise returns the winning B sub-label plus the patterns
that matched. Bucket A always wins over B.

### Important distinctions

* **Captured timeout text** ("Your payment has timed out") → `B/TIMEOUT`.
* **No response captured** within the window, only in-progress text → 
  `ERROR/TIMEOUT` → manual queue.
* **3DS prompt with no OTP field** → `B/3DS_REQUIRED`.
* **OTP input or OTP prompt + verify control** → `ERROR/OTP_REQUIRED`.
* **Login wall** → `ERROR/LOGIN_REQUIRED`.
* **No Razorpay checkout found** → `ERROR/RAZORPAY_NOT_FOUND`.
* **Card fill or Pay-button failure / harness error** → `ERROR/MANUAL_REQUIRED`.

---

## 7. Evidence and audit trail

```
artifacts/
  run-<runId>/
    site-<siteId>/
      screenshot.png        full-page evidence (Razorpay page/popup when open)
      checkout.png          Razorpay iframe element screenshot, when present
      session.json          complete per-site audit log
      dom-snapshot.html     ERROR results only
```

SQLite (`data/audit.sqlite3` by default) holds the queryable index and paths.
Session logs and screenshots remain on disk for the evidence ZIP.

### Session log highlights

| Section | Contents |
| --- | --- |
| `context` | fresh context flag, user agent, Chromium version, viewport, locale, timezone, redacted proxy display |
| `steps` | State 0–8 transitions and outcomes |
| `actions` | every click, overlay dismissal, Card-tab click, field fill (no values), save-card uncheck, Pay click |
| `cardFields` | `{field, selector, frameUrl, attempts, typingDelayMs, verified, valueLength}` — never the value |
| `matchedSelectors` | four card field selectors in order |
| `network` | Razorpay/mock requests: method, URL, resource type, status, content type, response snippet, failure |
| `candidates` | every visible/URL/dialog/network response candidate with source, `razorpayFrame`, `container`, `modal` and `urlOutcome` flags |
| `capture` | timeout, settle, poll, terminalReached, timedOut, inProgressOnly, OTP flag, primary selection |
| `classification` | bucket, sub-label, matched patterns, primary reason/source |
| `login`, `razorpay`, `otp` | detection evidence |
| `outcome` | final bucket/sub-label/raw response/error and flags |
| `artifacts` | evidence paths + any capture warnings |
| `dialogs`, `pageErrors`, `frames` | native dialogs, page JS errors, frame URLs/titles |

### Redaction and data safety

* Full PANs (plain, spaced, dashed, dotted, slashed or underscored) are replaced
  with `[REDACTED_PAN]` in every persisted string. The cardholder name, expiry,
  inline/HTML CVV fields and mirrored `value` attributes are redacted
  (`[REDACTED_NAME]`, `[REDACTED_EXPIRY]`, `[REDACTED_CVV]`).
* Card details are never written to SQLite, `session.json`, ZIPs, exports,
  browser storage, server logs, or recorded request bodies. Screenshots are
  taken only after card inputs are visually masked (dots) and PAN/expiry/name
  text is replaced; DOM snapshots are cleaned the same way and additionally
  HTML-redacted. Only "card provided" metadata appears in the session log.
* Request bodies to gateway hosts are never recorded. Response bodies are
  recorded only for JSON/text from `api.razorpay.com`/`checkout.razorpay.com`
  (or errors / the mock fixture), capped and redacted.
* The UI's CVV field is masked; the gateway renders its own card-entry iframe in
  a separate origin. Card fields are masked before capture, so screenshots show
  dots rather than the PAN/expiry/CVV/name. Contact email/phone and non-card
  page content remain visible as audit context.
* Proxy credentials live only in the in-memory job/context. Logs record only
  `scheme://host:port`. Ignored-line reports strip URL userinfo and proxy
  credentials even for malformed credentials containing `/`, `?` or `#`.
* The DOM snapshot is untrusted merchant HTML; `/api/results/:id/dom` serves it
  as a download with `Content-Security-Policy: sandbox` so scripts cannot run on
  the app origin.
* The UI reads all merchant-derived text via DOM text nodes (no untrusted
  `innerHTML`), and accepts only `http(s)` merchant links and same-origin
  artifact paths.
* Raw responses are verbatim visible text except for the card-data redactions
  above. Structured Razorpay Standard Checkout terminal errors
  (`payments/create/ajax`) are stored as the **exact gateway JSON body**, e.g.
  `{"error":{"code":"BAD_REQUEST_ERROR","description":"...","reason":"payment_risk_check_failed","source":"internal"}}`.
  The UI shows the exact description and `reason` in the response cell and the
  full pretty-printed JSON in the details dialog and Manual Queue. A redacted
  raw response can read `[REDACTED_PAN]` instead of an echoed card number.
* CSV export prefixes cells that begin with `=`, `+`, `-`, `@`, tab or CR with a
  single quote to block spreadsheet formula injection. JSON and session logs
  retain verbatim text; the CSV is deliberately defused.

### Exports

* `GET /api/runs/:id/export.csv` — UTF-8 BOM, CRLF; columns: `run_id, site_id,
  url, domain, bucket, sub_label, raw_response, tested_at, duration_ms,
  screenshot_path, checkout_screenshot_path, log_path, matched_selectors, error`.
* `GET /api/runs/:id/export.json` — self-contained: run, summary, every result
  with artifact paths/URLs, matched selectors, response candidates, and embedded
  `sessionLog`.
* `GET /api/runs/:id/export.zip` — `manifest.json`, `results.csv`,
  `results.json` (logs referenced via files, not embedded), screenshots, logs,
  DOM snapshots. `manifest.json` lists the archive in exact entry order.
* `GET /api/runs/:id/export/screenshots.zip` — only `screenshots/...` PNGs.

ZIPs use a STORE-method writer with CRC32, UTF-8 names and central directory;
they are validated against Python's `zipfile`, the test helper reader and
Windows extraction.

---

## 8. Data model (SQLite)

Built on Node's `node:sqlite` (`DatabaseSync`), WAL, foreign keys, busy timeout
5 s.

```sql
runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL DEFAULT 'queued',         -- queued|running|completed|interrupted
  started_at TEXT NOT NULL,
  finished_at TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  tested INTEGER NOT NULL DEFAULT 0,
  bucket_a INTEGER NOT NULL DEFAULT 0,
  bucket_b INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  manual INTEGER NOT NULL DEFAULT 0,
  concurrency INTEGER NOT NULL DEFAULT 2,
  capture_timeout_ms INTEGER NOT NULL DEFAULT 45000,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

sites(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  domain TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',         -- latest execution status
  last_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

run_sites(                                       -- per-run target membership + progress
  run_id INTEGER NOT NULL,
  site_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',          -- QUEUED|RUNNING|DONE|ERROR
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, site_id),
  UNIQUE (run_id, position),
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE
)

results(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  site_id INTEGER NOT NULL,
  bucket TEXT NOT NULL,                           -- A|B|ERROR
  sub_label TEXT NOT NULL,
  raw_response TEXT NOT NULL DEFAULT '',
  screenshot_path TEXT,
  checkout_screenshot_path TEXT,
  log_path TEXT,
  dom_snapshot_path TEXT,
  tested_at TEXT NOT NULL,
  duration_ms INTEGER,
  matched_selectors TEXT,                         -- JSON array
  response_candidates TEXT,                       -- JSON array
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, site_id),
  FOREIGN KEY (run_id, site_id) REFERENCES run_sites(run_id, site_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE
)
```

`sites` preserves `first_seen` across runs; `run_sites` supports run history and
per-run progress. `results` is upserted per `(run_id, site_id)`.

Counts: `tested = bucket_a + bucket_b + errors`; `manual` = ERROR rows whose
sub-label is in `MANUAL_QUEUE_LABELS`. `runs` stores `tested`, `manual` and
`capture_timeout_ms` directly; indexes cover run status/start order, site
domain/status, and results by run/site/bucket/sub-label/tested_at/manual.
No card or proxy credential column exists.

### Restart recovery

On server start, runs left `queued`/`running` are marked `interrupted`; each
unfinished target receives an `ERROR/MANUAL_REQUIRED` result with raw evidence
"Run interrupted by server restart before this site was tested." Those sites
appear in the manual queue. There is no automatic mid-site resume; re-run the
remaining targets after inspecting the queue. Recovery is idempotent.

---

## 9. API summary

Full request/response shapes are in [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md).

| Method + path | Purpose |
| --- | --- |
| `GET /api/health` | service info, Chromium availability/path, active runs |
| `POST /api/runs` | validate inputs, create run, start worker pool (202) |
| `GET /api/runs?limit=` | run history, newest first (1–200) |
| `GET /api/runs/:id` | run summary + all target rows (pending and completed) |
| `GET /api/runs/:id/export.csv` | CSV results |
| `GET /api/runs/:id/export.json` | self-contained JSON with session logs |
| `GET /api/runs/:id/export.zip` | full evidence archive |
| `GET /api/runs/:id/export/screenshots.zip` | screenshots only |
| `GET /api/results/:id/screenshot` | page screenshot (`?kind=checkout` for iframe) |
| `GET /api/results/:id/log` | session log JSON (`?download=1` attachment) |
| `GET /api/results/:id/dom` | sandboxed DOM snapshot download |
| `GET /api/manual?runId=&limit=&offset=` | manual queue across runs or one run (limit 1–500; offset for paging) |

Card fields are required on `POST /api/runs`; error responses never echo card or
proxy credentials. The server embeds `raw` and `reason` for ignored lines.

`src/server.js` exports `createApp`, `startServer({port, host})` (resolves
`{server, app, manager, port, url, config}`), and `stopServer(server)`. It starts
itself only when run directly (`require.main === module`).

---

## 10. Configuration (`.env`)

| Variable | Default | Notes |
| --- | --- | --- |
| `HOST` | `127.0.0.1` local; `0.0.0.0` on Railway | Bind address. Dockerfile sets `0.0.0.0`; Railway also auto-switches when any `RAILWAY_*` variable is present. |
| `PORT` | `3000` | `0` picks an ephemeral port (tests). |
| `DB_PATH` | `./data/audit.sqlite3` local; `<volume>/audit.sqlite3` on Railway | Resolved against project root for relative values; `:memory:` supported. Dockerfile sets `/data/audit.sqlite3`. |
| `ARTIFACTS_DIR` | `./artifacts` local; `<volume>/artifacts` on Railway | Screenshots, logs, DOM snapshots. Dockerfile sets `/data/artifacts`. |
| `RAILWAY_VOLUME_MOUNT_PATH` | injected by Railway | When present, Railway defaults use this directory; `railway.json` requires the mount at `/data`. |
| `HEADLESS` | `true` | `false` for a watchable run on a desktop. |
| `CONCURRENCY` | `2` | Default worker count; per-run override 1–5. |
| `NAVIGATION_TIMEOUT_MS` | `30000` | Initial `goto`. |
| `ENTRY_NETWORKIDLE_TIMEOUT_MS` | `10000` | Wait for networkidle after entry. |
| `RAZORPAY_WAIT_TIMEOUT_MS` | `15000` | Wait for Razorpay after clicking Pay. |
| `CARD_FIELD_TIMEOUT_MS` | `15000` | Wait for Card tab/fields, contact gate, Pay button. |
| `CAPTURE_TIMEOUT_MS` | `45000` | Response capture window. |
| `RESPONSE_SETTLE_MS` | `2000` | Stable terminal response before early stop. |
| `POLL_INTERVAL_MS` | `300` | Capture poll interval. |
| `TYPE_MIN_DELAY_MS` / `TYPE_MAX_DELAY_MS` | `50` / `120` | Per-key typing delay range. |
| `PROXY_URL` | unset | Optional global fallback proxy; per-site proxy wins. |
| `IGNORE_HTTPS_ERRORS` | `false` | Only for controlled self-signed test environments. |
| `USER_AGENT` | built from Chromium | Override desktop Chrome UA if required. |
| `MAX_URLS` | `2000` | Per-run target cap. |
| `PAYMENT_PAGE_AMOUNT` | `100` | Amount filled into a Razorpay Payment Page's required amount field before its Pay button is clicked (clamped to the field's min/max). Fixed-amount pages are left untouched. |
| `PAYMENT_PAGE_PURPOSE` | `Audit` | Purpose text filled into a Payment Page's required purpose field when it is empty. |
| `SITE_TIMEOUT_MS` | auto (sum of stage timeouts + 15 s; 130 s with defaults) | Hard per-site watchdog. Closes the site context for unresponsive renderers. Override 5–600 s. |
| `APP_USERNAME` | `operator` | Basic-auth username for container/Railway deployments. |
| `APP_PASSWORD` | unset | Basic-auth password. If unset on Railway or in the Docker image, a random password is generated and printed once in the startup log. |
| `ALLOW_PUBLIC_ACCESS` | `false` | `true` explicitly disables auth (only behind your own authenticated proxy). |
| `REQUIRE_AUTH` | `true` in the Docker image | Container safeguard: generate a password if `APP_PASSWORD` is unset. Ignored when `ALLOW_PUBLIC_ACCESS=true`. |

Proxy schemes: `http`, `https`, `socks4`, `socks5` (bare `host:port` means HTTP).
Per-site proxies use `url | proxy` or the CSV `proxy` column. Credentials are
passed to Chromium and never persisted.

---

## 11. Capacity plan for 800 sites

The workflow is unattended: submit once, let the worker pool run, then review the
manual queue and exports.

Measured on the local mock fixture with the capture window shortened to 4–5 s and
concurrency 3: 9–12 targets completed in **~13–20 s** (roughly 5–9 s per site;
most sites early-stop after a stable response; no-response sites consume the
full window).

With production defaults (capture window 45 s, settle 2 s):

* terminal Bucket A/B site: ~5–25 s (navigation + Razorpay wait + typing +
  capture settle),
* OTP site: similar up to the OTP prompt,
* login / no-Razorpay: ~1–10 s,
* no-response site: ~45–60 s (capture window + entry),
* pathological / busy-loop site: bounded by the hard per-site watchdog
  (`SITE_TIMEOUT_MS`; computed as navigation + networkidle + Razorpay wait +
  card timeout + capture window + 15 s margin = **130 s** with defaults). A
  page whose renderer never answers `page.evaluate` is closed and recorded as
  `ERROR/TIMEOUT` instead of hanging a worker forever.

Throughput at **concurrency 3**:

| Mix | Effective per-site average | 800-site wall time |
| --- | --- | --- |
| Mostly terminal responses (~15 s) | 15 s | ~67 min |
| Conservative (~30 s) | 30 s | ~2.2 h |
| Absolute worst case (all sites hit the 130 s hard watchdog) | 130 s | ~9.6 h |
| Lower-bound all manual capacity | 540 tests | impossible (needs 800) |

Even a heavily timeout-prone batch finishes well inside the 72-hour window;
concurrency 2–3 stays gentle on gateways, and 4–5 is available for a large
terminal-response batch if the operator observes no throttling. Each run is
recorded in history; multiple batches can be submitted. Manual review of the
queue (login/OTP/no-Razorpay/timeouts) is the only human step and can happen
while the automated batch continues.

Operational recommendation for the 800-merchant audit:

1. Submit all 800 targets at concurrency 3 with the standard card.
2. Let the run finish; do not restart the server mid-run (a restart queues
   unfinished sites as manual).
3. Download the Evidence ZIP + JSON + CSV immediately.
4. Work the Manual Queue: log in / complete OTP / inspect sites without a
   standard Razorpay checkout, then record the outcome for those sites.
5. Export again after any follow-up run. Keep the ZIP as the audit evidence
   bundle.

---

## 12. Security and operational notes

* Local `npm start` binds `127.0.0.1` and has no login so it is reachable only
  from the machine. Container/Railway deployments bind `0.0.0.0` and enforce
  HTTP Basic auth on the UI, API, exports and artifacts; only `GET /api/health`
  is public (for platform healthchecks) and its response is minimal when auth
  is enabled. Set `APP_PASSWORD` as a platform secret for a stable password;
  without it, the container generates a random password and prints it once in
  the startup log. `ALLOW_PUBLIC_ACCESS=true` disables auth only when you front
  the app with your own authenticated proxy.
* Basic auth credentials are compared in constant time. The app has no
  session/cookie auth, no CORS allowance, and no request-body logging.
* Card data is accepted only in the run-creation request, held in worker memory,
  and never persisted. The UI clears card fields after a successful start and
  on leaving the New Run view; it uses no localStorage/sessionStorage/cookies
  for card data.
* The worker does not fill, guess or solve OTPs, does not create accounts, and
  stops at login walls. Manual sites are handed to the operator.
* `HEADLESS=false` opens a visible local Chromium for supervised runs; headless
  is the default.
* Clear `data/` and `artifacts/` according to your retention policy after the
  audit; artifacts still contain contact email/phone and non-card page content
  as audit context.
* Ignored-line output and logs strip proxy/URL credentials. The app never logs
  request bodies.
* JSON POSTs from other origins cannot trigger a run through the browser; the
  API rejects non-JSON/malformed run bodies and requires auth when enabled.

---

## 13. Testing and verification

```powershell
npm test                 # everything: unit + fixture + UI + E2E + hardening + deploy (sequential)
npm run test:unit        # classify, URLs, validation, ZIP, DB, config, hardening
npm run test:fixture     # mock merchant + checkout fixture behavior
npm run test:e2e         # real server + real Chromium against the mock fixture
npm run test:ui          # static/contract checks on public/index.html
npm run test:hardening   # real-browser card masking, busy-loop watchdog + early gateway-signal classification
npm run test:deploy      # Basic auth, public healthcheck, Railway host/volume defaults
```

Current suite: **151 tests, all passing** — 110 unit tests, 13 fixture
behaviour tests, 8 static UI/contract tests, 6 real-browser E2E tests
(including a full 12-target audit, a seven-sub-label Bucket B run, a
contact-fallback run and an operator-UI flow), 7 browser-hardening tests
(inline/bracket/shadow-DOM card masking with page-reported computed styles,
DOM redaction, the busy-loop watchdog, and early terminal classification from a
Razorpay `payments/create/ajax` international-block and risk-decline responses,
each stored and displayed as the exact gateway JSON; plus a hidden-preloader
Payment Page with pre-checkout field filling) and 7 deployment tests (Basic-auth
resolution and enforcement, public minimal healthcheck, Railway bind/volume
defaults, generated-password fallback, and an authenticated browser run with
screenshot loading).

The E2E suite starts the real Express server, the mock merchant/checkout
fixture, and real headless Chromium; it verifies outcomes across blocked,
success, insufficient-funds, OTP, no-response, login, no-Razorpay, product, cart,
contact-required, cookie-banner and instant-modal flows, plus evidence contents,
manual queue, exports, multi-run history, and a whole-run artifact card/credential leak
scan (text/bytes; rendered screenshots are separately protected by pre-capture
masking). Unit suites cover classification, URL/CSV/proxy parsing, validation,
ZIP integrity, SQLite runs/results/manual/recovery, configuration, and
regression coverage for page-copy Bucket A scoring, PAN/name/expiry/CVV
redaction, malformed-proxy redaction, manual pagination, Razorpay gateway
signal classification and the light run-row query. The
operator-UI E2E test drives the form, live table, filters, exports, manual queue
and history with no console errors.

Development smoke scripts (not part of `npm test`):

```powershell
node scripts/smoke-state-machine.js [scenario ...]   # state machine directly, no DB
node scripts/smoke-api.js                            # real server + 9-target run + exports
node scripts/ui-smoke.js                             # drives the real UI in Chromium
```

The mock fixture (`test/fixtures/mock-merchant.js`) serves a local merchant with
a Razorpay-styled iframe, real card-selector names, an inactive Card tab, a
save-card checkbox that starts checked, input masks, a contact gate, cookie
banner, product/cart flows and every gateway outcome. It never contacts Razorpay
or the internet and never stores card values on disk.

---

## 14. Troubleshooting

| Symptom | Cause / action |
| --- | --- |
| UI header shows "Browser unavailable" / every site `MANUAL_REQUIRED` "Browser launch failed" | Run `npm run install:browser`; ensure Chromium can launch; check `GET /api/health`. |
| `EADDRINUSE` on start | Another process is using `PORT`; change `PORT` in `.env` or stop the other process. |
| Many `RAZORPAY_NOT_FOUND` | Merchant checkout is custom/non-standard, requires a variant selection, or a popup/consent blocked it. Inspect the screenshot, DOM snapshot and session log; handle in Manual Queue. |
| Many `LOGIN_REQUIRED` | Merchant requires an account; open in browser from the manual queue, sign in and confirm manually. |
| OTP sites | Expected manual queue; the auditor never attempts OTPs. Open in browser and complete the check. |
| No-response `TIMEOUT` | Merchant/payment page stayed in an in-progress state. Inspect evidence; retry manually or in a later run. |
| Card-fill `MANUAL_REQUIRED` | Razorpay DOM differs from the selector lists or a field refused typing. Session log records which selectors matched and the attempts; add selectors in `src/selectors.js` if a new pattern is discovered. |
| Screenshots missing | Page may have closed/navigated during capture; check `artifacts` warnings in the session log. The result row still carries raw response, URL and log. |
| A page with an infinite script loop never finishes | The per-site watchdog closes the site context at the hard budget (`SITE_TIMEOUT_MS`; 130 s with defaults) and records `ERROR/TIMEOUT`; other targets continue. |
| Server restarted mid-run | Run is marked `interrupted`; unfinished sites become `MANUAL_REQUIRED` in the queue. Re-run remaining targets. |
| ZIP download interrupted | The evidence ZIP streams from disk; avoid closing the tab or stopping the server until the download completes. |

---

## 15. Known limitations

* Merchant HTML is not standardized. State 2 and the selector lists are
  heuristic by design; unusual checkouts (variant pickers, custom address
  wizards, CAPTCHAs, shadow-closed components, non-Razorpay gateways) may end in
  `RAZORPAY_NOT_FOUND` or `MANUAL_REQUIRED` rather than a Bucket A/B result.
  These go to the manual queue with evidence; they are never silently forced into
  a bucket.
* Razorpay's checkout DOM can change. Selectors are ordered fallbacks and the
  session log records exactly which selector matched; update `src/selectors.js`
  when a new pattern is observed.
* OTP/3DS bank pages are never automated beyond detection. If an OTP field is
  present, the site goes to manual review even if a gateway message was visible.
* Login CAPTCHAs and bot challenges are not solved.
* No mid-run pause/cancel/resume API. Stopping the server interrupts the run;
  restart recovery queues unfinished sites. Re-run the remainder as a new batch.
* Evidence/screenshot ZIPs use ZIP32 (STORE) and therefore have a 4 GiB archive
  limit. For very large batches with unusually large full-page screenshots,
  split the audit into multiple runs so each evidence ZIP stays below that
  limit. ZIP streaming errors can occur after the HTTP 200 header is sent; the
  server then aborts the response, so verify downloaded archives with a ZIP
  tool.
* Run History shows the 200 most recent runs; older runs remain in SQLite and
  are reachable by direct API/export URL. Manual Queue pagination is unlimited
  (500 items per page).
* The optional proxy path is implemented at the BrowserContext level and
  validated/tested at parsing and context-option level; an end-to-end proxy
  tunnel was not exercised in the offline test suite.
* Raw responses are the longest visible response block, so they can include
  adjacent UI labels (for example "Close"). That is deliberate verbatim
  evidence; classification uses the full block. Structured Razorpay
  `payments/create/ajax` errors are the exception: they are stored as the exact
  gateway JSON body and the UI displays the exact description/reason.
* Payment Pages with additional required custom fields beyond
  amount/email/phone/purpose (for example a mandatory order note or custom
  dropdown) are not filled automatically; the page's Pay button will not open
  checkout until those fields are supplied. Inspect the screenshot/session log
  for `click_pay_entry` and prefill actions, or use a page without such fields.

---

## 16. File map

```
package.json                  scripts + express/playwright dependencies
.env / .env.example           runtime configuration
Dockerfile / .dockerignore    production image (Node 24 + Chromium + Railway defaults)
railway.json                  Railway build/deploy config (healthcheck, 1 replica, /data volume)
README.md                     this document
docs/API_CONTRACT.md          HTTP/UI contract
docs/INTERNAL_CONTRACT.md     module-level interfaces
src/
  server.js                   Express app, API, exports, static UI, startup/shutdown
  worker.js                   RunManager worker pool, run lifecycle, recovery backfill
  stateMachine.js             States 0–8, login/redirect heuristics, evidence finalization
  session.js                  Chromium launch, context factory, UA, viewport, proxy, timezone
  selectors.js                real selector lists, action patterns, Razorpay hosts
  dom.js                      text-based click discovery, product-link scan, helpers
  cardFiller.js               Card tab, contact gate, slow typed card fill, save-card, Pay
  capture.js                  candidates, OTP/3DS detection, URL outcomes, network log, selection
  classify.js                 Bucket A regexes + Bucket B precedence
  db.js                       SQLite schema, runs/sites/results, manual queue, recovery
  urls.js                     CSV/text target + proxy parsing, normalization, dedupe
  validation.js               card/expiry/billing/options validation, run payload
  proxy.js                    proxy parsing/redaction
  config.js / env.js          .env loading, Railway defaults and clamped runtime config
  auth.js                     Basic-auth resolution, constant-time check, middleware, Railway detection
  zip.js                      STORE ZIP writer (createZip + streaming zip)
public/index.html             single-file operator UI (inline CSS/JS, no external assets)
test/                         unit, fixture and E2E suites + mock merchant + zip reader
scripts/                      developer smoke runners
data/                         SQLite database (created at runtime)
artifacts/                    screenshots, DOM snapshots, session logs (created at runtime)
```

The `/api/health` endpoint, the UI, and the E2E tests are the fastest way to
confirm an installation. For the audit record, the Evidence ZIP plus the
standalone JSON export are the primary deliverables; CSV is for spreadsheet
review and screenshots ZIP for evidence packages.

---

## 17. Deploy to Railway

The repository ships a production container and Railway config:

| File | Purpose |
| --- | --- |
| `Dockerfile` | Node 24 (built-in `node:sqlite`) + Playwright Chromium + all Chromium OS libraries; runs `node src/server.js` under `tini`; binds `0.0.0.0`; requires auth by default. |
| `railway.json` | Dockerfile builder, `/api/health` healthcheck, restart-on-failure (5 retries), **1 replica**, and `requiredMountPath: "/data"`. |
| `.dockerignore` | Keeps local `.env`, `node_modules`, `data/`, `artifacts/`, tests and logs out of the image. |

Railway injects `PORT` and, once a volume is attached, `RAILWAY_VOLUME_MOUNT_PATH`.
The Docker image sets `HOST=0.0.0.0`, `DB_PATH=/data/audit.sqlite3`,
`ARTIFACTS_DIR=/data/artifacts`, `HEADLESS=true`, `REQUIRE_AUTH=true` and
`CONCURRENCY=2`. Explicit platform variables override these.

### One-time setup

1. **Create the service** from this repository (Railway → New Project → Deploy
   from GitHub → `ghost-fleet-124/razorpay-international-block-auditor`), or run
   `railway up` from the repo root with the Railway CLI. Railway reads
   `railway.json` and builds the `Dockerfile`.
2. **Attach a volume mounted at `/data`.** This is required: `railway.json`
   declares `requiredMountPath: "/data"`, so a deploy without the volume fails
   instead of silently losing evidence. Dashboard: service → **Volumes** → add
   volume with mount path `/data`. CLI: `railway volume add --mount-path /data`.
3. **Set the operator password** as a service variable (recommended, stable
   across restarts):
   ```
   APP_PASSWORD=<strong-password>
   # optional:
   APP_USERNAME=operator
   CONCURRENCY=2
   ```
   If `APP_PASSWORD` is omitted, the container generates a strong random
   password at boot and prints it once in the deploy logs as
   `Generated operator password for this deployment: ...`. That password changes
   on every restart; set `APP_PASSWORD` for production.
4. **Deploy.** Railway waits for `GET /api/health` (public, returns
   `{ ok: true }` and browser availability), then routes traffic. Open the
   Railway URL; the browser shows a native Basic-auth prompt
   (`operator` / `APP_PASSWORD`).
5. **Run the audit:** paste the 800 URLs, enter the corporate test card, start
   the run, download the Evidence ZIP/JSON/CSV, and work the Manual Queue.
   Evidence and SQLite persist on the `/data` volume across restarts/redeploys.

### Recommended service sizing

* **Memory: 2 GB+** for `CONCURRENCY=2` (Chromium headless + two page contexts +
  screenshots). On a 1 GB service set `CONCURRENCY=1` and expect roughly double
  wall time. 4 GB is comfortable for concurrency 3.
* **CPU:** 2 vCPU recommended; Chromium launch/typing is CPU-light but screenshots
  and full-page captures benefit from 2.
* **Volume:** `/data`; attach enough space for SQLite + full-page PNGs + DOM
  snapshots + logs. Budget ~1–5 MB per site depending on page size; 5–10 GB is a
  practical starting point for 800 sites.
* **One replica only.** SQLite, the run worker pool and browser live in one
  process; `railway.json` sets `numReplicas: 1`. Do not enable horizontal
  scaling or run two services against the same volume.

### Auth and health behaviour

* All UI, API, export and artifact routes require Basic auth when enabled.
  `GET /api/health` is intentionally public so Railway can healthcheck it; with
  auth enabled its response omits `executablePath` and `activeRunIds`.
  HSTS is sent when Railway's `X-Forwarded-Proto: https` is present.
* API clients: `curl -u operator:$APP_PASSWORD https://<service>.up.railway.app/api/runs`.
  Browsers send the cached Basic credentials automatically for `fetch`, `<img>`,
  screenshot links and ZIP downloads after the initial prompt.
* `ALLOW_PUBLIC_ACCESS=true` disables auth. Use it only when an authenticated
  proxy or Railway private networking fronts the console.
* Local `npm start` remains open on `127.0.0.1` (no password); the Docker image
  sets `REQUIRE_AUTH=true`, and any `RAILWAY_*` variable also triggers auth.

### Graceful shutdown and restarts

Railway sends `SIGTERM`; `tini` forwards it to Node, and `stopServer()` closes the
HTTP listener, browser and SQLite handle. A restart or redeploy during a run
marks the run `interrupted`; on next boot, unfinished sites become
`ERROR/MANUAL_REQUIRED` in the Manual Queue. Re-run the remainder as a new batch.
This is why `/data` must be a persistent volume.

### Local Docker verification

```powershell
docker build -t rzp-audit .
docker run --rm -p 3000:3000 `
  -e APP_PASSWORD=local-test `
  -v rzp-audit-data:/data `
  rzp-audit
# open http://127.0.0.1:3000 — Basic auth: operator / local-test
```

`docker build` downloads Chromium and its OS libraries; expect a large image and
a multi-minute first build. The Dockerfile does not contain a `VOLUME`
instruction (Railway rejects it); `/data` is created so a plain `docker run`
without a mount still starts, while Railway requires the mounted volume.

Reference: [Railway Dockerfiles](https://docs.railway.com/guides/dockerfiles),
[Railway volumes](https://docs.railway.com/volumes),
[Config as Code](https://docs.railway.com/reference/config-as-code).
