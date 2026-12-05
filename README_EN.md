# Cross-Institution Result Reciprocity Waiver Settlement System

> Drop the regional platform's reciprocity-waiver detail file into one directory and get back a Reconciliation Ledger whose every row carries its source row number, the reciprocity-catalog version and the clause it was decided by; after dual sign-off on the differences, one idempotent submission returns a receipt number — and re-delivering the same batch never produces a second settlement.

## 1. What & Who

This system takes over the settlement-day job of matching the regional platform's reciprocity-waiver detail file against the hospital's own charge lines. It serves three roles: the insurance office reconciliation officer (runs the batch, owns the differences), the finance department settlement officer (reviews them), and the IT department interface officer (submits and operates the service). The delivery form is a resident service plus a live browser workbench — one Node 24 + TypeScript process serving a static page, REST read endpoints, SSE push and an inbox directory watcher — so the page updates itself the moment a batch lands, instead of waiting for someone to export and re-open a file. Every judgement is deterministic: entity binding, catalog conformance, receivable-amount recomputation, the 14-item reconciliation identities and required-field checks; no model is involved, and each row either reaches a decidable conclusion with its clause attached or is explicitly held as undecidable with the missing key named.

## 2. Core Capabilities

- **Open it and it works; nobody has to watch the screen.** `npm start` runs one resident process serving the live page, the REST read endpoints and the SSE push at once. Drop a batch into the inbox and the service picks it up and runs the eight steps; the batch status and the step trace change themselves. Clients reconnect with 1s → 2s → 4s… backoff (capped at 30s), and the page states which reconnect attempt it is on.
- **Delivery files stay readable however messy they are.** GB18030 encoding; legacy exports whose extension says `xlsx` but whose content is tab-separated text; two-row merged headers; an institution-code column merged across several rows; all-blank rows; rows with missing columns. All of them load, and the actual encoding used is reported explicitly, so the insurance office can tell a bad platform export from a local misread at a glance.
- **Rows carrying a re-examination code are judged under Article 19** instead of being counted as the local hospital over-charging an exam fee; when the code is present but the evidence trail is incomplete, the row is still held with the missing items named.
- **Every conclusion carries its basis.** Conclusion, source row number, reciprocity-catalog version and clause number arrive as a set — a table with conclusions but no basis gets sent back in any conversation with finance or the platform vendor.
- **"Undecidable" is a first-class conclusion.** A missing institution code, a missing catalog version, an item outside the catalog — each is named, the row is held out of settlement, and it is never downgraded to "match".
- **A wrong catalog version voids the whole batch.** The system will not price last month's waiver with today's catalog, because in this scenario a wrong basis is wrong money.
- **Money is counted in cents** (integers) with a fixed 0.01 CNY comparison tolerance. A missing line item is never folded in as zero: treating "not reported" as "is zero" turns an under-report into compliance.
- **Differing lines need one named person per role** — insurance office reconciliation and finance department settlement; one person cannot cover both. Until both are signed, "Submit to Regional Platform" stays a disabled button that says why ("3 differences pending confirmation, of which 3 lack a finance-department settlement signature") — a grey button that does not explain itself looks like a broken page.
- **Submission happens only when a human presses the button.** The disabled button is just a hint; the real gate is in the back end, which re-checks the dual confirmation and rejects with 409 and zero outbound calls when it does not hold.
- **Re-delivering the same batch never produces a second settlement.** An idempotency claim is written before submission, so a re-delivery makes exactly one outbound call and returns the same receipt number.
- **The ledger ships in two versions from one internal structure.** CSV with a UTF-8 BOM for pasting into tickets and mail, xlsx with real numeric amount columns for finance to sum directly; the two exports are cell-for-cell identical, because a screen that disagrees with its own export cannot be reconciled.

## 3. Quick Start

Requires Node.js ≥ 24 (runtime type-stripping runs the `.ts` sources directly). The product code has zero third-party runtime dependencies — `npm install` is only needed if you re-bundle the icons.

```bash
git clone <this-repository> interop-waiver-settlement
cd interop-waiver-settlement
node -v              # must be >= 24

cp .env.example .env   # fill in the hospital's own endpoints; .env is git-ignored
```

```bash
npm test              # full suite (896 cases)
npm run verify        # read a real-shaped delivery file -> per-row verdicts -> out/verdicts.csv
npm run gold:matrix   # confusion matrix plus the four acceptance thresholds
```

```bash
npm start             # resident workbench: static page + REST + SSE + inbox watcher
# open http://127.0.0.1:8787/ in a browser
# drop batch files into inbox/waiver/ (override with --inbox); the service runs the eight steps itself
```

Other entry points: `node src/cli.ts verify|workflow|batches|rerun|export|verify-creds|replay|help`. The CLI is the operations and troubleshooting channel; the delivery surface is the resident service plus the live page. All credentials come from environment variables only (`REGIONAL_PLATFORM_BASE_URL` / `REGIONAL_PLATFORM_TOKEN`, `HIS_BASE_URL` / `HIS_TOKEN`, `HIS_DB_*`); a missing variable makes the process refuse to start and names the variable. Outbound field specs, idempotency semantics, the fixed error-code table and the timeout/retry contract are in [`docs/interop-spec.md`](docs/interop-spec.md).

## 4. Repository Layout

```
interop-waiver-settlement/
├── config/        Flow definition (YAML): eight steps, per-step timeout caps, condition expressions
├── src/           adapters/ rules/ workflow/ outbound/ api/ server/ store/ ops/ observability/ web/ cli.ts
├── design-system/ Design tokens: the single source for color, type scale, spacing and motion
├── scripts/       Sample generation, screenshot capture, icon bundling, benchmark, conformance checks
├── tests/         gold/ (human-labelled) stress/ samples/ plus per-module suites
├── docs/          interop-spec.md, examples.md, DESIGN.md, basis/ (rule sources), screenshots/, concepts/
├── reports/       Confusion matrix, per-module comparison reports, benchmark, conformance report
├── out/           Run artifacts (the ledger and friends); git-ignored
└── package.json   Scripts and dependency manifest
```

Full documentation: see README.md (Chinese).

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)