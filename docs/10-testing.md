# 10 — Testing

Every task in [11-roadmap](11-roadmap.md) is done only when its tests exist and pass in CI. Test tools: Vitest 5 (unit, `packages/*` and `apps/pos`), `@cloudflare/vitest-plugin` (Worker + D1 in Miniflare, D-055), `fake-indexeddb` (Dexie in Node), Playwright 1.64 (E2E), axe-core (a11y).

## 1. Test pyramid and targets

| Level | Location | Covers | Coverage target |
|---|---|---|---|
| Unit | `packages/core/**/*.test.ts` | money (07), ids, formatting, phone, i18n keys, permission checks | 100% lines for `money/` |
| Unit | `packages/printer/**/*.test.ts` | Block model → ESC/POS bytes, line wrapping, raster | 95% |
| Integration (till) | `apps/pos/src/**/*.test.ts` with fake-indexeddb | repositories write row + outbox atomically, rebuild caches, pull merge | 90% for `db/`, `sync/` |
| Integration (Worker) | `apps/api/test/*.test.ts` with the vitest plugin, real migrations applied | every endpoint, auth, push idempotency, conflicts, avg cost recompute, limits | 90% |
| **Isolation (Worker + till)** | `apps/api/test/isolation/*.test.ts`, `e2e/tests/isolation.spec.ts` | cross-tenant leakage, §8 | **every endpoint and every table; required** |
| E2E | `e2e/tests/*.spec.ts` (Playwright, Desktop Chrome at 1280×800 and 390×844) | user journeys below against `wrangler dev` + local D1 | all journeys |
| Manual | checklist §6 | real printers, drawer, scanners, phones | before each release |

## 2. Money vectors (mandatory)

`packages/core/src/money/vectors.test.ts` loads every file in `docs/fixtures/` and asserts all fields:

- `money-totals.json` — T1–T10 → `computeCart()` output (every top-level field and every line allocation incl. `revenue`; T9–T10 tax-inclusive).
- `money-refunds.json` — R1–R4 → `computeRefundLine()` + `roundCashRefund()`; R5–R10 → `splitRefund()` (udhaar part, paid part, method, amount, rounding).
- `money-cost.json` — C1–C4 → `nextAvgCost()`.
- `money-dayclose.json` — D1–D3 → `computeDayClose()` (incl. `supplier_cash_in`).
- `money-supplier-returns.json` — S1–S3 → `computeSupplierReturn()` (unit credit, totals, return difference, suggested refund, ledger amounts, balance after).
- `money-bundles.json` — B1–B8 → `priceBundle()` (cost-weighted allocation, residual paisa, fractional quantities, all-zero fallbacks, qty scaling); the cost floor is covered by the property tests.
- `money-bundle-refunds.json` — R-B1–R-B7 → whole-bundle refund quantities and amounts via the §6 cumulative formula.
- The bundle fixtures live in `docs/fixtures/` and are loaded by `vectors.test.ts`.
- `barcode-code128.json` — `packages/printer/src/labels/code128.test.ts` → `encodeCode128()` symbols, check and module count.

Add a property-based test (fast-check) for: Σ allocations = amount; Σ line finals = total (both tax modes); inclusive mode `Σ revenue + tax = total − rounding`; refunds of all units in any split = line final; over any sequence of refunds of one bill Σ `udhaar_part` ≤ `udhaar_amount` and Σ cash `amount` ≤ `paid_total`; `|rounding| ≤ round_total_to / 2`. Bundle properties: `Σ bundle line.net = bundle_price × bundle_qty`; every line `qty_milli = per_bundle_qty × bundle_qty`; `gross − discount = net` and `discount ≥ 0`; if the bundle price ≥ total component cost and tax is exclusive, no line is below cost; refunding all whole bundles returns exactly the sum of the component line finals; a free/zero-cost component gets a non-negative share and never makes the group exceed the bundle price.

## 2.1 Shop-request tests (D-175)

- Public: validation, duplicate active email (one row), honeypot stores nothing, status token masks the email, rate limit.
- Operator: list/detail, approval blocked before email verification (`EMAIL_NOT_VERIFIED`), add/check through a mocked Cloudflare Email Routing API, manual fallback only when the token is unset, approve creates one tenant + owner code + invite email + audits, double approve is idempotent, reject creates no tenant, reopen works.
- E2E: public form in English and Urdu at 1280×800 and 390×844; operator reviews, verifies (manual fallback in e2e), approves, sees the one-time pairing panel and tenant link.
- Isolation: `shop_requests`/`operator_audit` are platform tables; the public endpoints never read tenant tables and the operator routes are Access-only.

## 3. Sync tests

The cases in [03 §9](03-sync.md#9-test-cases-must-exist-in-appsapi-and-appspos-tests) plus:

- Over-refund from two devices → both accepted + `sync_conflicts` `over_refund`.
- `restore_epoch` change → client re-pulls and re-pushes; no duplicate sales on server.
- `MAINTENANCE` → client keeps ops, badge "n waiting", resumes.
- Push batch with 200 ops / 512 KB boundary: 201 ops → `400 VALIDATION_FAILED`; > 1 MB → `413 PAYLOAD_TOO_LARGE`.
- Refund with an udhaar part: push of refund + payment + ledger rows passes the server split checks; the same refund without its ledger row → `CONSTRAINT_FAILED`.
- Supplier return with money received: rows pass the checks; a return line linked to another supplier's delivery → `CONSTRAINT_FAILED`; over-return from two tills → both accepted + `over_return`.
- No repository transaction writes more than 200 outbox ops (60-line bill, refund, delivery and return; import chunk of 50; bulk price chunk of 100).
- Worker CPU: a 200-op push finishes under 500 ms wall-clock in Miniflare (the local proxy; production CPU stays under the Free plan's 10 ms and is checked from Worker metrics before a release).
- Bundle master sync: bundle product + 20 `bundle_items` create/edit/delete, kind and track-stock guards, no nesting, component delete blocked; old-client pull/snapshot omits bundle products and items but keeps their component products.
- Bundle sale sync: valid component groups pass; missing/mixed/wrong-qty groups and a group whose total does not equal `bundle_price × bundle_qty` are rejected; a stale snapshot from a sale before a recipe edit is accepted; a reissue validates against `replaces_sale_id`.
- Whole-bundle refund sync: all component lines with the same `k` pass and restock all tracked components; a partial group, mixed `k`, non-multiple cumulative qty or mixed restock flags are rejected; two tills over-refunding still produce `over_refund` as for normal lines.
- Quotation sync: quote + lines create/edit/delete round-trip; totals are re-validated; converted/cancelled are terminal except a second conversion; a quote number collision inside one tenant is `UNIQUE_VIOLATION`; a client below schema 10 gets no quote tables; two offline conversions accept both sales and keep both audit rows.

## 4. Fixtures

| File | Contents |
|---|---|
| `e2e/fixtures/sale-basic.json` | the T2 cart: phone Rs 42,000 less Rs 2,000 + earbuds Rs 3,500, bill discount Rs 500, cash tendered Rs 50,000 → expected totals, payments, change Rs 7,000, receipt text snapshot |
| `e2e/fixtures/products.xlsx` | two product rows for the spreadsheet-import journey |
| `e2e/fixtures/large.json` (generated by `node tools/seed/large.ts`; gitignored, ~68 MB) | 1,000 products, 20,000 bills over 120 days, 500 customers — for performance tests; the tests build the same data in memory |

Journeys that need a second shop or a bundle create their rows through the real UI/repository helpers (`createShop`, `seedProducts`, product form), so there is no checked-in shop/catalogue/customer/supplier fixture. The only CLI seed is the manual performance shop (`pnpm seed:perf`, §4.1).

### 4.1 Local performance shop (manual)

`pnpm seed:perf` writes a large, realistic shop straight into the local `wrangler dev` D1 (never D1 in production): 2,000 products, 1,000 customers and 25,000 bills over 180 days, plus deliveries, udhaar collections, expenses, cash moves, day closes and a dozen bundles. It prints the owner PIN, a one-time enrolment code and the exact `wrangler dev` command. A fresh browser downloads the shop through the real snapshot API (a few hundred pages) and then rebuilds the stock and balance caches, so the download, the cache pass and every screen afterwards measure the app itself. `--bills`, `--days`, `--products`, `--customers` and related options are documented at the top of [`tools/seed/perf-shop.mjs`](../tools/seed/perf-shop.mjs); re-running replaces the same `perf-shop` tenant and issues a fresh code.

The 90-day Reports browser benchmark (`e2e/tests/perf.spec.ts`) seeds 20,000 three-line product-linked bills over 90 days, verifies every bill is inside its range, and logs direct-cold-detail, cold Summary, cold Products, cold Staff, warm Staff, Staff-first fresh-aggregate and following Products timings as a `report-benchmark-ms` annotation. It exercises both Products→Staff and Staff→Products orders with fresh worker aggregates. CI uses generous regression ceilings only; run it on the reference shop PC with `BIKRI_REFERENCE_PC=1 pnpm --filter @bikri/e2e exec playwright test tests/perf.spec.ts --project=desktop -g "90-day report"` to enforce the screen 16 < 2 s acceptance check. The acceptance item stays open until those reference-PC measurements are recorded.

## 5. E2E journeys (each in EN and UR, desktop 1280×800 and phone 390×844)

1. Enrol with code → setup wizard → first product → sale → receipt preview.
2. Scan-only sale with cash and change (sale-basic) — receipt snapshot equals expected text.
3. Split payment cash + JazzCash + udhaar → customer balance.
4. Below-cost line as cashier → manager override → audit row.
5. Three carts + hold/resume + reload.
6. Offline: go offline (Playwright `context.setOffline(true)`), make 5 sales, reload, go online → all 5 on server, badge Synced.
7. Two devices (two browser contexts with different tokens): concurrent price edit → field merge; concurrent sale of last unit → stock −1 on both after sync.
8. Partial refund (R1) → cash Rs 3,460 → bill Part refunded → refund receipt.
9. Cancel & reissue.
10. Udhaar: sale → reminder URL (intercept popup) → receive payment → statement balances → promise kept.
11. Delivery with paid now cash → day close D1 → short Rs 40 → Z-report.
12. Reports: profit equals the T2 expectation; CSV export file content.
13. Printer: WebUSB and Web Serial mocked via injected `navigator.usb` / `navigator.serial` fakes recording bytes → bytes equal the `packages/printer` golden files for 58 mm and 80 mm; the setup wizard's test print works on both; failure path keeps the sale (REQ-B15).
14. Settings: tax change affects new sales only; cashier cannot reach owner settings by URL.
15. Operator console (Access mocked by a test-only `ACCESS_TEST_EMAIL` var honoured only when `ENV=test`): create a tenant → owner pairing code → enrol → setup wizard; suspend → till shows the suspended notice and keeps selling offline; reactivate. Shop admin on an admin device: create a code, enrol a second till, revoke it; a non-admin till cannot open Settings → Devices actions. The Worker refuses to start (throws on first request) if `ENV=test` while `ALLOWED_ORIGINS` contains `https://algovyn.com`, so the bypass can never reach production.
16. Udhaar refund split: bill paid Rs 1,000 cash + Rs 1,150 udhaar (R5) → refund the charger → Rs 1,000 cash out, khata −Rs 250; refund a cable → khata only, no drawer; day close shows only the Rs 1,000.
17. Return to supplier: record a delivery, return 3 items with Rs 550 cash back (S2) → supplier balance 0, stock −3, avg cost unchanged, day close D3 correct, supplier ledger and Activity show the return.
18. Barcode labels: generate a barcode for a product without one, print 3 labels at 50 × 25 mm (PDF page check), decode the rendered code with zxing-wasm, scan it on Sell → product added.
19. Tax-inclusive: owner sets tax 17% + Prices include tax → a Rs 11,700 sale totals Rs 11,700 with "Includes Sales tax 17%: Rs 1,700" on screen and receipt (T9); with tax 0 the switch is hidden.
20. Stale till: device context offline for a simulated 35 days (clock mocked, server prune run) → reconnect pushes, gets 410, snapshots, ends in sync.
21. **Two shops** (`e2e/tests/isolation.spec.ts`, two browser contexts enrolled in shop-basic and shop-other): the same barcode scans to each shop's own product and price; Products, Sales, Udhaar, Reports and photos show only the own shop's rows after sync; the receipt shows the own shop's name and logo; a context that was enrolled in shop A and "left" it cannot read A's data after enrolling in B (Dexie database `bikri-<A>` deleted).
22. Quota: shop A's budget set to its usage so far → its sync badge shows "Daily sync limit reached" while it keeps selling; shop B keeps syncing.
23. Read-only: a till of shop A goes offline and makes 2 sales; the operator makes A read-only with a reason; the till reconnects → both sales reach the server, the read-only banner appears (EN and UR), Sell and Pay are blocked with the toast, Reports and Sales history still work, `Download full export` works, and Activity shows the status change with the reason; shop B keeps selling; reactivating removes the banner.
24. Owner email sign-in: on an admin device unlocked as owner, `Add a till` asks for the email code → the code read from the fake `EMAIL` binding signs in → the code is created; a wrong code 5 times kills it; Lock drops the session and the next action asks again; `Download from server` builds a zip whose row counts equal the server's.
25. Support access: the operator starts support access for shop A (2 h, reason) → every till of A shows the support banner with the reason, B shows none; the support browser profile enrols, sees A's reports, cannot save a sale; the owner presses `End now` → the support device gets `DEVICE_REVOKED` and the banner disappears; Activity shows start and end.
26. Bundle sale and whole-bundle refund: add two "Starter Pack" bundles with the bundle qty stepper (bundle line + 4 components), add a loose cable, take payment; the receipt shows one bundle header (`× 2`) and four component lines with no component prices; the sale detail groups the components; component stock went down by 2 each; refund one of the two bundles → all components restock, component stock returns, a partial component refund is not offered; a second refund of the remaining bundle makes the lines fully refunded. Run in English and Urdu at 1280×800 and 390×844, and repeat the sale offline.
27. Bundle management: create a bundle with four components, see derived items total/saving/margin and availability; a component out of stock shows the amber "Only X in stock" warning but the sale completes; edit the recipe/price and confirm an earlier saved bill and its reprint do not change; attempt to delete a component used by the bundle → blocked; delete the bundle → Sell no longer offers it, history remains.
28. Quotations: build a cart with a bundle, `Save quote` with a customer, valid until and terms; the quote prints at 58/80 mm as `QUOTATION` with the bundle block and no payment rows; edit it, convert it, pay and see the sale link back to the quote; reload offline and repeat create/print/convert; on a second context, convert the same quote offline → both sales are accepted, the quote shows the latest conversion and both audit rows exist; an old client below schema 10 pulls/snapshots without quote rows.

Visual snapshots: the deterministic English screenshots in `e2e/tests/visual.spec.ts-snapshots` (desktop and phone, light) use a fixed pixel budget; other language/theme captures are attached with `VISUAL=1` for review.

Journeys 26–27 live in `e2e/tests/bundles.spec.ts`; journey 28 lives in `e2e/tests/quotes.spec.ts`; journey 20 (stale `410 SNAPSHOT_REQUIRED`, forced snapshot and `restore_epoch` recovery) and the I17 operator-auth check live in `e2e/tests/sync.spec.ts`.

## 6. Manual hardware checklist (before each release)

| # | Check | Pass when |
|---|---|---|
| H1 | The shop's USB ESC/POS printer (model chosen later; 80 mm recommended) on Windows Chrome/Edge via WebUSB, set up with the printer setup wizard | test print: 48 chars/line at 80 mm (32 at 58 mm), ruler not wrapped, logo crisp, Urdu line legible, cut works |
| H2 | Same printer via Web Serial (virtual COM port, if the vendor driver exposes one) | same |
| H3 | A 58 mm USB printer (or the same printer set to 58 mm) on Android Chrome via USB OTG | 32 chars/line, 384-dot raster |
| H4 | System print (`window.print`) to the same printer with its Windows driver, 58 mm and 80 mm CSS | no margins, single page, correct width |
| H5 | Cash drawer via printer RJ11 | opens on cash sale and F9, not on card sale |
| H6 | USB barcode scanner (keyboard mode, Enter suffix) | 20 fast scans → 20 increments, none lost |
| H7 | Phone camera scanning (zxing-wasm) | EAN-13 reads in < 1 s in shop lighting |
| H8 | Power cut test: unplug PC during payment | after reboot the sale is either fully saved or not at all; no half rows |
| H9 | 8-hour soak on the shop PC | memory budget (08 §7) |
| H10 | Urdu UI on a 1366×768 laptop | no clipped Urdu text |
| H11 | Restore drill ([09 §3.2](09-backups-and-ops.md#32-restore-a-nightly-backup-to-a-new-database)): restore last night's backup into `bikri-restore` | row counts equal `manifest.json`; drill DB deleted afterwards |
| H12 | Hotkeys in a normal Chrome tab and in the installed app window ([08 §6.1](08-ux-guidelines.md#61-hotkeys-and-the-browser)) | every documented binding or its alternative works |
| H13 | Barcode labels on the shop's label printer (50 × 25 mm) and on an A4 3 × 8 sheet ([screens/20](screens/20-barcode-labels.md)) | 20 of 20 scans succeed with the USB scanner; text readable; no label skipped or shifted |
| H14 | Tenant restore drill ([09 §3.4](09-backups-and-ops.md#34-restore-one-tenant)) on a scratch tenant: export → purge → import → new epoch | row counts equal the export; another tenant's counts unchanged; scratch tenant deleted afterwards |

Record results in `docs/releases/<version>-hardware.md`.

## 7. CI

`.github/workflows/ci.yml` on every PR: a `quality` job runs the backup-tooling self-check, `pnpm biome ci`, `pnpm typecheck`, `pnpm test` (unit + integration + the isolation suite, §8), the i18n key parity check, the contrast check, the docs link/schema check, release version parity (`pnpm versions:check`), the destructive-migration guard, `pnpm build` and the bundle size check (08 §7); four `e2e` shards run `pnpm e2e` in parallel (Desktop Chrome, 1280×800 and 390×844, one worker per shard); a `print_agent` job runs `gofmt`, `go vet`, Go tests, Windows vet/test compilation and cross-builds for Windows amd64, Linux amd64/arm64 and macOS amd64/arm64. The `ci` aggregator job is required to merge.

`deploy.yml` and the nightly `website-guard.yml` run `node tools/check-website.mjs` ([01 §5.5](01-architecture.md#55-release-gate-a-clean-algovyncom-decision-d-049)); `tools/check-website.test.mjs` covers it with saved HTML samples (a page with `cdn.tailwindcss.com` → fail; a page with `navigator.serviceWorker.register('/sw.js')` → fail; Google Fonts stylesheet only → warn; a third-party import reached through a nested same-origin script → fail; a clean page → pass).

## 8. Cross-tenant isolation suite (mandatory)

Bikri is multi-tenant on one shared database ([13](13-multi-tenancy.md)), so leakage between shops is the most serious bug class. This suite is **required in CI on every PR** and part of the definition of done (AGENTS.md §5): any new endpoint, table, query, file path or export must extend it in the same PR.

Setup (`apps/api/test/helpers/fixtures.ts`): two tenants **A** and **B** from `shop-basic` and `shop-other`, with **colliding ids, SKUs, barcodes, invoice numbers and bill prefixes**, two devices each (one admin), plus a suspended tenant **S**, a tenant **D** in `deleting` and a read-only tenant **R** (one device that has already seen the status, one that has not). Each tenant has a bundle product and a 4-item `bundle_items` recipe using the **same bundle/component ULIDs**; the component products are each tenant's own rows. Each tenant has an `owner_email`; the `EMAIL` binding is a fake that records messages.

| # | Case | Expected |
|---|---|---|
| I1 | Pull and snapshot (every table) with B's token | only B rows; no row equals an A row; no `tenant_id` in any row; counts equal B's own |
| I2 | B pushes an upsert of a product whose id exists in A | B's row created/updated; A's row byte-identical afterwards |
| I3 | B pushes ledger rows referencing A-only ids (customer, sale, product, branch, staff, supplier, purchase line) | `rejected` / `FOREIGN_KEY` for each; nothing written |
| I4 | B pushes rows with `tenant_id: "<A>"` inside `row` | key ignored; rows land in B |
| I5 | Same `op_id` and `tx_id` used by A and B | both applied (receipts are tenant-scoped) |
| I6 | Same SKU / barcode / bill prefix / `INV-A-1` in A and B | all accepted; uniqueness still enforced inside each tenant |
| I7 | Files: B GETs A's relative key `products/<A id>/<sha>.webp` | `404` (B's prefix only); upload by B lands under `t/<B>/` |
| I8 | B's admin device: list/revoke/rename A's device id, import ops of A's revoked device, acknowledge A's conflict, cancel A's enrolment code | `404 NOT_FOUND` each; A unchanged |
| I9 | An enrolment code created by A | enrols into A only; response tenant = A |
| I10 | `/api/me` with each token | own tenant and device only |
| I11 | Error bodies for I3/I7/I8 | identical whether or not the id exists in A (no existence oracle) |
| I12 | Prune with old rows in A and B | per-tenant floors; B never gets `410` for A's pruned rows |
| I13 | New `restore_epoch` for A | only A's pull responses change |
| I14 | A over budget | A gets `TENANT_QUOTA`; B applied |
| I15 | S (suspended) and D (deleting) tokens | `403 TENANT_SUSPENDED` on every device endpoint |
| I16 | Tenant deletion cron for D | only D's rows and `t/<D>/` objects removed; A/B counts unchanged |
| I17 | Operator export of A | only A rows; an `operator_export` audit row in A only |
| I18 | Tenant restore of A (purge + import) | B unchanged throughout; B pushes during A's maintenance are applied |
| I19 | Static check: every statement built in `apps/api/src` (outside `platform/`) that touches a tenant table contains `tenant_id = ?1`; no `env.DB` use outside `db/tenantDb.ts` and `platform/` | test fails with the offending file and SQL |
| I20 | Schema check: every tenant table has `tenant_id`, `PRIMARY KEY (tenant_id, id)` (or `(tenant_id, tx_id)`), every FK to a tenant table is composite, every index starts with `tenant_id` (except `applied_tx_at` and the automatic indexes of the global `token_hash` / `code_hash` keys); includes `branch_device_codes`, `bundle_items`, `quotations` and `quotation_lines` and their composite FKs — read from `sqlite_master` / `pragma_foreign_key_list` | test fails naming the table |
| I21 | R (read-only): pull, snapshot, `/api/me`, file GET, enrol | work, only R rows; a push of new ops and a file PUT → `403 TENANT_READ_ONLY` (or ops omitted, per the cutoff); A and B pushes in the same minute applied; the `tenant_status_change` audit row exists in R only; `tenant_status` in A's and B's responses stays `active` |
| I22 | Owner server export (`POST /api/shop/export` to start, then `GET` with `export_id`) with B's admin device and owner session | only B rows, no `tenant_id`, no `token_hash`, no `enrolled_by`, no `owner_email_codes`; an `export_id` started by A is refused on B's device; A's export limit does not affect B; a non-admin device, a manager or a missing session → `403` / `401`; `owner_export` audit row in B only |
| I23 | Owner email sign-in | a code started on A's admin device is sent only to A's `owner_email`; verifying A's `code_id` from B's device → `400 BAD_SIGNIN_CODE` with the same body as an unknown id; A's owner session sent with B's device token → `401 OWNER_SIGNIN_REQUIRED`; B's sign-in limits are independent of A's |
| I24 | Operator support access to A | the support code enrols into A only; the support device sees only A rows, cannot push or upload (`403`), stops at `expires_at`; `support` is non-null only in A's `/api/me`; start and end audit rows in A only; B's owner cannot end A's support access (B's own end call returns `200 { ended: false }`) |
| I25 | B pulls/snapshots after A created a bundle and a 4-item recipe with the same product/bundle ULIDs as B's rows | only B's `bundle_items` and B's bundle product; no A recipe row, no A component; the component products are B's own rows |
| I26 | B pushes `bundle_items` — or a bundle sale group — whose `bundle_id` or component id exists only in A | `rejected` / `FOREIGN_KEY` for `bundle_items`; `rejected` / `CONSTRAINT_FAILED` for the sale group (the `sale_lines.bundle_id` column has no composite FK, so the server lookup is the guard); nothing written |
| I27 | Operator export/restore of A | the zip/restore includes A's `bundle_items` and the `sale_lines.bundle_*` columns; B's export/restore contains no A bundle row and B's counts are unchanged |
| I28 | A and B create quotations with the same `quote_no`, id, customer and product ids; B pulls/snapshots; B upserts a `quotation_lines` row whose `quote_id` exists only in A; operator export/restore of A | B sees only B's quotes/lines; the cross-tenant line is `FOREIGN_KEY`; A's quote and totals are unchanged; A's export/restore includes its quote tables, B's contains none of A's; read-only R can view/print but `upsert quotations` → `403 TENANT_READ_ONLY` |
| I29 | `has_stock_movements` is server-managed on push (including a new-product insert), omitted from pull and `/sync/snapshot`, preserved in JSON export and hidden from CSV; editing `products.last_cost` in A leaves B's colliding-id `cost_changed_at` unchanged | the spoofed field never overwrites the trigger value; the snapshot/JSON/CSV shapes match; the 0047/0048 trigger is tenant-scoped |
| I40 | `shop.show_bundle_items` is a synced shop setting ([sync.test.ts](../apps/api/test/isolation/sync.test.ts)) | pushing `show_bundle_items` on A updates only A's row/change_log; B's colliding shop row and snapshot stay unchanged |
| R01 | Shared restock cap and `refund_after_void` conflicts with colliding sale/refund/void ids ([review-2026-12-23.test.ts](../apps/api/test/isolation/review-2026-12-23.test.ts)) | A's refund/void rows and conflicts are capped/reconciled inside A only; B's colliding-id rows and responses are unchanged |
| R17 | Owner export restarts, export consistency and D1 restore isolation with colliding ids ([review-2026-12-23.test.ts](../apps/api/test/isolation/review-2026-12-23.test.ts)) | A's restart token/state and export/restore pages touch only A; B's tokens, exports, restore and counts stay isolated |

Till side (`apps/pos`, fake-indexeddb): the Dexie database name is `bikri-<tenant_id>`; "Leave this shop" clears every store (the empty name may remain); enrolling into a second tenant never opens the first tenant's database; exports contain only the active tenant.
