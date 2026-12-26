# Changelog

All notable changes to Bikri. The version is the deployed `APP_VERSION`; migrations are listed separately.

## [1.2.72] — 2026-12-27

### Fixed save-bar clearance on long forms
- **Record delivery, supplier returns and product form:** pages with the fixed bottom save bar now keep the full `pb-28` clearance at `xl` widths too, so the note field and other bottom controls scroll completely above the bar instead of ending underneath it.
- **Shared page padding:** `pageClass()` owns the save-bar bottom clearance, avoiding per-page classes that could be overridden by its `xl:p-6` padding. Added unit coverage for the helper and Playwright coverage for delivery and supplier-return note fields. No schema, API, sync, money or tenancy change; schema version stays 12.

## [1.2.71] — 2026-12-26

### Price column beside quantity on 80 mm thermal receipts
- **42+ column item table:** sale, quotation and refund receipts at 42+ characters (including the 80 mm 42- and 48-column profiles) now print `ITEM / PRICE / QTY / AMOUNT` with the unit price before qty, the amount as a plain grouped number without the `Rs ` prefix in item rows (overall Subtotal, Discount, Total, payments and 58 mm rows keep `Rs`), and no second `qty x unit price` line. The quantity appears only once per item; overall Total stays `Rs 43,000`.
- **Larger thermal font on 80 mm / 42+:** the body font is 1.25× larger on 42+ column profiles (20 px at 512/576 dots, system print 2.500 mm at 80 mm/48 and 2.857 mm at 42, preview 11.25 px) across raster ESC/POS, system HTML, shared PNG/PDF and preview; 58 mm/32 and 80 mm/32/24 keep the legacy size. The raster renderer keys this off the base printer profile width, so 58 mm small text (Font B 42-column grid) stays 12 px and 80 mm double headings remain 2× the larger body font.
- **Bundle rows and columns:** the bundle header shows its net per-bundle price before qty; component names span the item + price columns while their total quantity sits under the QTY column (no `x` prefix or wrapping, with 33/27 columns of name room at 48/42 columns). Refund rows show the original unit price when known. 58 mm and stacked layouts keep the existing `ITEM / AMOUNT` header, breakdown line, `Rs` amounts and `  <name> x <qty>` components.
- **All renderers updated:** HTML/system print, shared PNG/PDF images, raster ESC/POS lines, canvas cells, the Settings receipt preview and the 80 mm / Urdu goldens follow the same grid and font scale. No schema, API, sync, money or tenancy change; schema version stays 12.

## [1.2.70] — 2026-12-26

### Thermal ESC/POS text matches the preview
- **All-raster raw receipts:** default ESC/POS receipts now render every text line through the Inter/Noto canvas renderer instead of the printer's built-in dot-matrix font, so the printed font, weights, column cells and 1.5× row spacing match the on-screen preview. Logo and rules were already raster; this applies to USB, print-agent raw and 115200-baud Serial, and the print service loads the receipt fonts before drawing raster receipts.
- **Slow Serial fallback:** Serial at 9600–38400 baud keeps ASCII lines in ESC/POS text mode (while rules and non-ASCII lines stay raster) because full-raster output is several times larger and would take tens of seconds per receipt at those rates. Printers that answered No to the Urdu raster question (`kv.printer.raster = false`) keep ESC/POS text lines and PC437 rules as before. The print agent needs no update; the till generates the bytes/images.
- Updated ESC/POS goldens and unit/e2e expectations. No schema, API, sync, money or tenancy change; schema version stays 12.

## [1.2.69] — 2026-12-26

### Print agent 0.1.15
- **Idempotent completed-job retention:** publishes `print-agent-v0.1.15` with the agent fix from v1.2.59: completed job ids remain remembered for the 24-hour retry window after the 100-job diagnostics cap evicts their detailed record, so a delayed retry with the same id does not reprint; failed or cancelled jobs still retry with the same id.
- **Download links:** `AGENT_RELEASE_TAG`, the Inno Setup/build fallbacks, docs and wizard download links move to `0.1.15`. Protocol 1 and the `AGENT_MIN_VERSION` 0.1.9 / `AGENT_A4_MIN_VERSION` 0.1.12 minimums are unchanged.
- No database migration or schema/API/sync/money change; schema version stays 12.

## [1.2.68] — 2026-12-25

### Fresh stylesheet URL for stale cached CSS
- **Cache-busted stylesheet:** the built stylesheet now carries a fresh content hash so browsers and CDN edges holding a previously poisoned `index-C9NbQlF0.css` response (`200 text/html` cached as immutable before v1.2.66) fetch a new URL instead of replaying the bad MIME type. Once the new page loads, the stylesheet applies and the font preload is used normally.
- **Deploy smoke check:** production verification now also asserts the entry JS/CSS responses carry JavaScript/CSS content types, not HTML. Existing cached pages may need one update prompt/reload or a site-data clear to switch to the new stylesheet URL.
- No database migration or schema/API/sync/money change; schema version stays 12.

## [1.2.67] — 2026-12-25

### Title Case only for headings, labels and controls
- **English copy casing:** moved sentences back to sentence case across the root, office, admin and public catalogs, thermal/A4 labels and the quotation share text. Terms and conditions, privacy notice, update/check messages, hints, helper text, errors, empty states, toasts, confirmation bodies and dynamic detail lines now read as normal sentences (for example “Bikri checks for updates automatically when online.”, “No analytics, ads or tracking scripts.”, “This is a quotation, not a tax invoice.” and “Drawer is correct”).
- **Title Case retained where it belongs:** page/section/dialog headings, tabs, navigation items, buttons, field labels, table headers, setting/option labels, short status chips, and the `Sales Tax` default label remain Title Case.
- No database migration or schema/API/sync/money change; schema version stays 12.

## [1.2.66] — 2026-12-25

### Missing hashed assets return a no-store 404, not cached SPA HTML
- **Worker asset routing:** `/bikri/assets/*` requests now run the Worker first. Existing content-hashed JS/CSS still come from the Assets binding with their normal MIME type and immutable cache headers, but a missing chunk returns a plain `404` with `Cache-Control: no-store` and the security headers instead of the SPA `index.html` response. Cloudflare's SPA fallback previously answered a deleted or not-yet-visible chunk with `200 text/html`, which `/bikri/assets/*` then cached for a year as `immutable`, producing module/CSS MIME failures that survived reloads.
- Added unit coverage for asset path detection/missing-asset responses, an e2e routing test, and a deploy smoke-test assertion. No database migration, API payload, sync, money or tenancy change; schema version stays 12.

## [1.2.65] — 2026-12-25

### More space between thermal receipt lines
- **Thermal receipts and statements:** line spacing now uses a shared `RECEIPT_LINE_HEIGHT` of 1.5× across raw ESC/POS text mode (`ESC 3 36`, `26` for Font B small, doubled to 72 dots for double/double-height headings), non-RTL raster rows, system-print HTML/feeds, shared PNG/PDF rows and the Settings receipt preview (9 px with 1.5 line height). Naskh Urdu rows use `RECEIPT_RTL_LINE_HEIGHT = 2` across raster, HTML and shared image/PDF so Urdu receipts and statements also gain vertical space. Error/table rules and blank feeds scale with the same rhythm.
- No database migration or schema/API/sync/money change; schema version stays 12.

## [1.2.64] — 2026-12-25

### Brand mark refinement (Option B, D-406)
- **Ledger + sales bars mark:** replaced the centre-split checkmark cutout in the Bikri open-ledger mark with three perspective-aligned entry lines on the left page and three ascending sales bars on the right page, built as true compound vector paths (zero SVG masks) while keeping the open-ledger silhouette, turquoise total line and brand palette (`#182E55`, `#006BB3`, `#4BC2BF`, Graphite `#E8EEF6`).
- **Tuned vector masters and assets:** updated `BikriMark.tsx` (small-size 24–40 px UI master), `apps/pos/scripts/brand/{app-icon,maskable,favicon}.svg` (with a 2-line / 3-bar favicon master tuned for 16 px legibility), and all seven `docs/brand/*.svg` lockups, and regenerated the PWA PNGs, Apple touch icon, `favicon.ico`, `favicon.svg` and `public/brand/bikri-pos-email.png`. No database migration or schema change; schema version stays 12.

## [1.2.63] — 2026-12-25

### Proportional double-height headings
- **Shop name and Total:** proportional receipt outputs (shared image/PDF, thermal raster, system HTML) now draw `double-height` headings at a natural 1.5× size instead of stretching only vertically (`scaleY(2)`), removing the horizontally compressed look on 58 mm Inter headings without making them dominate the receipt. Shared image/PDF rows reserve the same 1.5× height while `double` keeps 2×, removing the extra vertical gaps from the old 2× row height. Raw ESC/POS text mode keeps height-only (`1D 21 01`) column width.
- **Table separators:** sale, quotation and refund receipts now draw a rule between the `ITEM / QTY / AMOUNT` (or 58 mm `ITEM / AMOUNT`) header and the first item; customer/supplier thermal statements do the same below `Date / Description / Amount`. The live receipt preview matches.
- **Statement typography:** 58 mm customer/supplier statement header and entry rows now use the standard body text size instead of the smaller Font B grid, so statement items are larger and consistent with 80 mm. The redundant top **Balance** row was removed because the bold **Total** row already shows the closing balance.
- **Statement top information:** customer/supplier thermal statements now use the sale receipt header style: logo, shop name, shop address and phone, rule, bold statement title, rule, then label/value rows for Customer, Phone, Statement period and As of, followed by a rule before the table.
- **Title Case English copy:** all English app catalogs (root, office, admin, public), receipt labels, day-close/return-slip labels, A4 labels and default shop tax label now use Title Case across headings, tabs, buttons, field labels, table headers, hints and messages; user data and the Urdu/Roman Urdu catalogs are unchanged. The new-shop default, setup wizard, quote/settings/receipt fallbacks and perf seed use `Sales Tax`; a read-side legacy mapping keeps existing offline rows Title Case until they sync. Technical identifiers and file names (`--kiosk-printing`, `udev`, `usblp`, `x64`, `import-errors.csv`, `bikri-unsynced`) stay exact.
- Data migration `0055_tax_label_title_case.sql` rebuilds `shop` with `tax_label DEFAULT 'Sales Tax'` (keeping every row and recreating the timezone triggers) so upgraded and fresh databases share the same schema default, then backfills shops whose `tax_label` is exactly the old default `Sales tax` to `Sales Tax`, bumps `rev` and publishes a `change_log` upsert so existing tills update without a snapshot; custom labels are preserved. No column or wire-shape change; schema version stays 12.

## [1.2.62] — 2026-12-24

### Narrow thermal statement wrapping and thermal typography
- **Customer and supplier thermal statements:** added a bold `Date / Description` / `Amount` table header. On 58 mm paper the statement table uses the smaller Font B grid (42 character cells) and proportional outputs fit about 1.5× the legacy character cells per line, keeping entries and their signed amount on one line; only truly overlong descriptions wrap onto following left-aligned lines.
- **Thermal typography and logo:** thermal font scale is `dots ÷ (chars × 0.75)` across raster lines, system HTML, shared PNG/PDF and the receipt preview, using Inter medium (500) weight for body text; the Settings preview uses 9 px text with real 0.75em small lines. Shop logos are smaller: default thermal/receipt/A4 logo cap is 40% width / 80 px height (was 60% / 120 px), and thermal statements use a 25% / 64 px logo. No database migration or schema change; schema version stays 12.

## [1.2.61] — 2026-12-24

### Thermal item lines, solid separators and Inter typography
- **Thermal sale and quotation receipts:** every item now prints the same `<qty> x <unit price>[ -<discount>]` breakdown line on 58 mm and 80 mm, indented one tab (4 spaces) under the item name, and bundle headers use the same format with the net per-bundle price even when **Show bundle contents on customer documents** is off. The `SALE RECEIPT` title is bold, and the receipt preview sample follows the same format, including the 80 mm `ITEM / QTY / AMOUNT` table header and the 58 mm `ITEM / AMOUNT` header (also on stacked sale, quotation and refund tables).
- **Solid separators and font:** receipt separator rules are full-width solid lines instead of dotted/dashed ASCII dashes in ESC/POS text and raster output, system HTML printing, the shared PNG/PDF, and the on-screen preview. Printers without raster support (`kv.printer.raster = false`, set when the wizard's Urdu raster answer is No) fall back to PC437 horizontal box-drawing rules. Thermal raster, system HTML, shared image/PDF, agent driver and preview text now use Inter (with tabular numerals in HTML) instead of JetBrains Mono; raw ESC/POS text-mode English lines keep the printer's built-in font.
- **Settings preview and emphasis:** table headers are bold on both widths, the bundle header loses bold weight when bundle contents are hidden, and the live receipt preview now reflects the **You saved** and **Print warranty** switches. No database migration or schema change; schema version stays 12.

## [1.2.60] — 2026-12-24

### Show bundle contents on customer documents setting
- **Shop setting:** Settings → Shop profile & receipt gains **Show bundle contents on customer documents** (`shop.show_bundle_items`, default on). Turning it off prints only the priced bundle header on customer-facing sale/quotation/refund thermal and A4 documents, shared receipt/quote files and text, and customer statements (CSV, thermal, A4/PDF/Share), and hides warranty lines for bundle component products.
- **Detailed data unchanged:** Internal screens, bill/quotation details, reports, stock history, audit and full/operator exports and backups keep the component breakdown; saved sale/quotation rows are untouched, so turning the setting back on restores components on reprints and statements. The live receipt preview includes a sample bundle.
- Additive migration `0054_show_bundle_items.sql` adds `shop.show_bundle_items`; schema version becomes 12 (`CLIENT_SCHEMA_VERSION` 12; `MIN_CLIENT_SCHEMA` stays 1). Dexie changes no indexes.

## [1.2.59] — 2026-12-23

### Whole-app review remediation (23 Dec)
- **Refund/void stock cap:** one shared restock limit across refund returns and void returns, bounded by actual negative sale movements; corrections link to the offset movement (`stock_movements.corrects_id`, migration `0052`) and restore recovery excludes server-generated corrections while keeping manual fixes.
- **Over-refund reporting:** Home, Reports, report cache, full reports and product detail project recorded refunds against the remaining sold quantity, keep excess quantity separate and never throw on conflicting accepted returns.
- **Till integrity:** stale bundle/recipe carts, concurrent hard-limit credit sales, same-device duplicate quote conversions, stale quote edits and branch field autosaves are rechecked under the write lock and refused or merged safely; Discard verifies the reviewed failed transaction before deleting; concurrent deliveries recompute cost from live product state under the transaction.
- **Printing and statements:** thermal statements print the chosen period and effective closing date, bundle statement items print one priced pack with unpriced components in localized text for CSV/A4/thermal, and A4 retry job ids derive from the absolute page range.
- **Restore and export:** restores validate all composite foreign keys before maintenance/purge may start; local, owner and operator exports detect concurrent master edits/change_log changes and restart with a consistent cutoff; the print agent retains completed job ids for the 24 h retry window separately from its 100-job diagnostics cap.
- **Day close and Home:** post-close sales on a closed business date are labelled consistently on both screens instead of being reported as an unclosed day; missed closes and included activity dates are distinguished.
- Additive migration `0052_restock_shared_cap.sql` adds `stock_movements.corrects_id`, partial indexes for void-return and negative correction movements, and a shared refund/void restock trigger that resolves the incoming document's sale once across both document kinds; schema version stays 11.
- Additive operational migration `0053_owner_export_restarts.sql` persists consume-once owner-export restart tokens, their exact stored responses and a session-wide three-restart cap; snapshots and exports exclude it.
- Follow-up review hardening: restore orders `sales.replaces_sale_id` and `expenses.reverses_id` parents before children, rejects reference cycles and uncorrected over-restocks before maintenance, and imports stock movements in a deterministic safe order with bounded memory; discard compares the dialog's reviewed op ids/statuses and opening rechecks the clicked failed op; local exports compare a same-transaction data revision, validate candidate references/required document children, retry with an advanced cutoff when clock-skew slicing would drop a referenced row, and fail cleanly on inconsistent data; branch autosave retains invalid/deferred fields and saves valid fields independently; old quote drafts without an edit baseline are refused as stale; owner export start cutoff covers the latest change-log row, restarts require advanced data, inherit the original deadline, are session-capped/idempotent with atomic audit, and are documented/tested for isolation; statement item templates are required on production entry points.

## [1.2.58] — 2026-12-23

### Quote-mode Cancel edit keeps 44 px touch target on hybrid devices
- **Sell quote mode:** the compact 36 px fine-pointer control now keeps the `any-pointer-coarse:min-h-11` fallback important (`min-h-11!`) on both cart and phone quote-mode banners, so hybrid touchscreen laptops/tablets with a mouse retain a 44 px `Cancel edit` touch target.
- No database migration or schema change; schema version stays 11.

## [1.2.57] — 2026-12-23

### Compact quote-mode banner
- **Sell quote mode:** after removing the validity line, the cart and phone quote-mode banners now use a single centered row with no extra vertical padding; `Cancel edit` keeps a 44 px touch target and a 36 px target on fine-pointer desktop widths.
- No database migration or schema change; schema version stays 11.

## [1.2.56] — 2026-12-23

### Quote-mode banner no longer shows the validity date
- **Sell quote mode:** the cart banner and phone quote-mode banner now show only the quote title (`New quotation`, `Editing quotation QTN-…` or `From quotation QTN-…`) and `Cancel edit`; the `Valid until …` line is removed. The date stays editable in the Save quotation dialog and remains on saved quote details and conversion banners.
- No database migration or schema change; schema version stays 11.

## [1.2.55] — 2026-12-22

### Day-close day count counts unclosed business dates
- **Day close:** covered dates now start the business date after the previous close, so a normal next-day close or same-day re-close counts as one day and no longer shows the multi-day warning or confirmation. Past dates missed after the previous close still count toward `dayCount`, and a first close still starts at enrolment/earliest activity.
- No database migration or schema change; schema version stays 11.

## [1.2.54] — 2026-12-22

### Failed print jobs can be cancelled from Recent prints
- **Printer → Recent prints:** failed jobs now show `Cancel print` beside `Retry`; cancelling removes the failed queue entry and clears the failed-print indicator, Home attention and retry entry. The bill or document remains printable from its own screen.
- **Queue rule:** `cancelPrintJob` accepts `queued` and `failed` jobs; printing and done jobs are unchanged, and `Cancel waiting (N)` still cancels only queued jobs.
- No database migration or schema change; schema version stays 11.

## [1.2.53] — 2026-12-22

### Multi-day open periods are explicit on Day close and Home
- **Day close:** an open period spanning more than one business date now shows an **Open period** warning card with its covered dates and day count, plus an informational per-day table of bills, gross sales and cash sale payments (hidden before the count for users without `dayclose.view_expected`, matching the Check section). Closing asks "Close N days together?" and explains that one counted amount and one Z-report cover all days, with no separate close records for earlier days.
- **Home:** the day-close attention item now groups every earlier business date with non-void sales since this device's last close, instead of only checking yesterday, and formats the dates in the active language and shop time zone.
- Closing still writes one `day_closes` row for the whole open period and never auto-creates rows for earlier days.
- No database migration or schema change; schema version stays 11.

## [1.2.52] — 2026-12-22

### Supplier thermal delivery rows keep the Delivery label
- **Supplier statements:** compact thermal delivery references now keep the localized `Delivery` label (`Delivery #XXXXXX` or the distinguishing tail) at the normal row font; short supplier invoice numbers keep the same label.
- No database migration or schema change; schema version stays 11.

## [1.2.51] — 2026-12-22

### Supplier thermal references actually compact; colour shop logos
- **Supplier thermal statements:** export rows now pass `dateShort`/`descriptionShort` to the thermal builder. Generated/long delivery references are compacted to the reference alone (`#XXXXXX` or the distinguishing tail) at the normal row font; short supplier-entered invoice numbers keep the `Delivery` label.
- **Shop logo colour:** `kv.logo_bitmap` stores a colour RGBA bitmap; A4 documents/statements, shared receipt images/PDFs, system-print HTML and previews render it in colour, while thermal ESC/POS still dithers to 1-bit at print time. Legacy grey bitmaps upgrade automatically from the cached, queued or R2 PNG.
- No database migration or schema change; schema version stays 11.

## [1.2.50] — 2026-12-22

### Concise thermal delivery references and two-pane customer workspace scrollbars
- **Supplier statements:** thermal statements shorten long delivery references — generated `BKR-YYYYMMDD-XXXXXX` numbers print as `#XXXXXX` and other long ids keep their distinguishing tail. Rows that still exceed the configured width (including 58 mm) use Font B before clipping so the delivery row stays on one line.
- **Supplier return slip:** the thermal return slip applies the same concise delivery reference; the screen, A4 documents and exports keep the full stored supplier invoice number.
- **Master–detail scrollbars:** the customer list and khata pane scrollers establish their own containing block, so off-screen screen-reader labels no longer extend the document and add a third page scrollbar. Only the list and detail panes scroll.
- No database migration or schema change; schema version stays 11.

## [1.2.49] — 2026-12-21

### A4 continuation pages omit repeated first-page headers
- **A4 documents and statements:** page 1 keeps the full shop header, document title/number/date, party/details block and (for statements) customer strip and summary cards. Pages 2+ start directly with the table column header and continue the rows/ledger, without repeating the letterhead or summary blocks. Final-page totals, payment box, words, terms and footer remain on the last page.
- **Pagination capacity:** first-page and continuation-page capacities are calculated from their respective top offsets so every sheet still fits 297 mm; page numbers and row numbering continue across pages.
- **Dev seed:** `/dev/demo?history=1` appends 64 customer and supplier transactions through the normal write/outbox path for multi-page A4 testing, without mutating existing ledger rows.
- No database migration or schema change; schema version stays 11.

## [1.2.48] — 2026-12-21

### Thermal statement heading and total match sale receipts
- **Customer and supplier statements:** the thermal slip now prints the shop name with the same bold double/double-height sizing as the sale receipt, and the closing total as a bold double-height row.
- **Shared sizing:** `shopNameSize` is exported from `@bikri/printer` so sale receipts and statements use one rule.
- No database migration or schema change; schema version stays 11.

## [1.2.47] — 2026-12-21

### Newest-first customer and supplier histories
- **Histories:** customer and supplier statements now list entries newest → oldest by business date, with older rows appended below via `Show older`. Running balances remain the balance after each entry, and the carry-forward opening balance row moves to the bottom of the ledger.
- **Exports and peek:** customer peek, CSV, A4/PDF, share and thermal statements follow the same order; closing balances are read from the newest row. The redundant “Jump to latest” button is removed.
- **Sell tiles:** product tiles are more compact (112×160 px; 140×180 px in Urdu; 40 px photo, tighter padding and price/stock sizing) so phones show 3 columns and desktops fit more products per screen.
- No database migration or schema change; schema version stays 11.

## [1.2.46] — 2026-12-18

### Expense details, auto-saved settings & products/report polish
- **Expenses:** the Expenses list wraps full payee/note text instead of truncating it, and Reports → Expenses adds an itemised table with date, category, payee, note and amount.
- **Settings:** Shop profile, Receipt & tax, Branch, Scanner & display and Labels save automatically on change (selections and logo crops immediately, typed text after a short debounce with blur/unmount flushing); Save buttons were removed and validation errors still surface on blur.
- **About:** the Terms of use card is expanded by default and remains collapsible.
- **Products and stock:** the Low filter includes out-of-stock products alongside low-stock items, and the Home low-stock count plus stock-count low scope use the same low-or-out predicate.
- No database migration or schema change; schema version stays 11.

## [1.2.45] — 2026-12-18

### Performance verification remediation & CLI extraction fix
- **CLI tenant extraction:** `createStreamingZip()` now rejects a second open entry, and `tenant-extract` streams JSON into its ZIP entry while spooling the CSV copy to a temporary file, writing CSV as the next entry after JSON closes. This restores contiguous entries and valid CRCs with one consistent source pass; the new integration test reads multi-page and empty tables with an independent ZIP reader and validates offsets, CRCs, counts and values. **Extracts generated by the v1.2.43/v1.2.44 CLI must be regenerated from the source backup.**
- **Reports 90-day summary:** added a local derived per-day cache in `kv` (`report_day:<date>`, versioned and timezone-aware, with per-device totals and both single-day and multi-day hourly buckets). Summary loads read cached days and compute only missing/invalid days in contiguous runs; local writes, pulled rows and voids invalidate affected days transactionally with a `report_cache_epoch` guard; cache rebuild clears atomically. An idle warm of the trailing 90 days runs in the existing db worker after startup, snapshot and restore rather than on the UI main thread. Summary-only aggregation skips staff/product breakdown work.
- **Preserved behavior:** multi-day `summary.hourly` continues to aggregate by recording hour; single-day hourly keeps excluding backdated rows.
- No D1/Dexie schema change; schema version stays 11.

## [1.2.44] — 2026-12-17

### Recover open tills after a deployment
- **Stale chunk reload:** Vite's `vite:preloadError` now triggers one guarded page reload when an already-open tab or cached shell requests a content-hashed chunk removed by a deployment (the assets SPA fallback answers `text/html`, which browsers reject as a module script). The existing route loader shares the same once-per-chunk guard, and MIME-type module errors are recognised too.
- **Multi-tab service-worker updates:** When one tab activates a waiting service worker (`clientsClaim` drops the old precache), other controlled tabs reload instead of continuing to request old chunk names; first installs and the tab already applying the update do not double-reload.
- No database migration or schema change; schema version stays 11.

## [1.2.43] — 2026-12-17

### Performance recheck remediation, shop logo repair & backup polish
- **Stock count and catalogue writes:** Stock count now reads each product's movement ledger through native `getAll` pages (`onHandExact`) and streams only very long histories, while finishing skips unchanged `stock_levels` rows. Product import batches new products, barcodes and opening stock with `createMany`/`insertMany`.
- **Search, exports and reports:** The sales worker keeps its line-text search index across clear/retype with idle-time and size caps and yields between CSV line-discount read groups so queued page requests settle first. Reports loads the summary first and defers detail until a non-summary tab or export needs it, reuses summary/full worker caches, and drops the fixed 250 ms wait for explicit range/device/tab changes.
- **Startup, printing and backup:** The lock gate preloads the lazy AppShell code without mounting it, and the scanner beep primes WebAudio on an earlier gesture/idle instead of on the scan path. Multi-page A4 reuses the dialog's verified agent capability (one health probe), owner backup runs in a worker with progress and cancellation, and `tenant-extract` streams bounded pages into streaming ZIP entries.
- **Sync and D1 sizing:** Snapshot sales pages use a primary-key overlap probe to skip local status reads when disjoint. The D1 sizing fixture now uses full 26-character ULIDs (3,292 bytes/bill, ~218.5 MB/shop-year, ~2.1 shop-years per 450 MB shard) and capacity docs are updated.
- **Shop logo on every till:** `kv.logo_bitmap_key` tracks the synced `shop.logo_key`; the Gate, SyncEngine and print/receipt/A4 readers reconstruct a missing local bitmap from the cached/R2 PNG. Printing/preview repair is cache-only so a missing logo never waits on the network; re-selecting the same logo repairs the local bitmap and re-queues the PNG upload when no pending copy exists.
- **Backup review follow-ups:** The owner export worker reports database-open failures instead of hanging, and leaving Settings → Backup during the dynamic import no longer starts a download.
- No database migration or schema change; schema version stays 11.

## [1.2.42] — 2026-12-17

### Live device app versions & print agent 0.1.14
- **Device version reporting:** Tills now send `X-Bikri-App` on every device request (sync, shop-admin and file transfer), so the Worker updates `devices.app_version` instead of keeping the version registered at enrolment. The operator console and Settings → Devices show each device's latest reported version once the 15-minute report window allows an update.
- **Print agent 0.1.14:** Published the previously unshipped agent changes: optional multi-page driver jobs (`pages[]`/`multiPage`), lower-memory NRGBA image conversion, CUPS stale-while-revalidate printer caching, 64 KiB Windows raw writes, clean force-shutdown cancellation, single-pass auth hashing, and a local UI with 44 px controls and explicit unpair confirmation. The wizard download links and installer fallback now point to `print-agent-v0.1.14`; protocol 1 and the 0.1.9/0.1.12 minimums are unchanged.
- No database migration or schema change; schema version stays 11.

## [1.2.41] — 2026-12-17

### Layout polish, payment notes & statement references
- **Table and detail layout:** Added the shared tinted `--color-table-head` column-header band with sticky list headers, stronger Sales date-group headings, grouped bill/quotation detail record surfaces with sticky record headers, and fixed sticky-header selection visibility in master–detail panes. Documented in `docs/08` and decision `D-368`.
- **Payment references and notes:** Customer payments now accept an optional reference for Cash, Bank/wallet and Card. Customer and supplier statement rows show reference and note details with a read-only Payment details sheet; references also appear in statement CSVs, A4/PDF/Shared and thermal statements while internal notes stay unshared. Documented in decision `D-369`.
- **Cancellation notice banner:** Kept the cancelled-bill reason/replacement link and **Print cancellation notice** action as separate, aligned groups on wide panes and stacked full-width on phones.
- No database migration or schema change; schema version stays 11.

## [1.2.40] — 2026-12-16

### Recover rejected sales and linked day closes
- Owners can review failed invoices in Settings → Sync and retry the original transactions in order. The server checks the rejection receipt, records each recovered sale and sends the current product average back to the till. Bills, payments, stock movements and historical costs keep their original values.
- The till now keeps the server average when a pending product edit settles at the same revision as a parked server update.
- No database migration. Schema version stays 11.

## [1.2.39] — 2026-12-15

### Sync safety fixes, bundle stock prices & customer polish
- **Sync hardening & review fixes:** Bound client timestamps against tenant/enrolment trust floors, require server-trusted days for backdated sales, later-day voids and cashier reversals, cap cumulative refund restock with migration `0051` and a server-authored correction for concurrent over-refunds, allow historical simple sale/quote lines after bundle conversion via `bundle_since`, preserve monotonic `updated_at` on concurrent quote merges, and handle concurrent offline quote policy edits without `CONSTRAINT_FAILED`.
- **Restore recovery:** Recovered rows created at or after a tenant’s restore point keep their original action day after the recovery snapshot advances the pull watermark; rows before the restore point still require the normal audit/owner rules.
- **Stock history:** Bundle component sale rows now show their allocated sold unit price; stock count deltas and cache rebuilds derive from the movement ledger, and the daily cache check plus owner **Rebuild local data** action are wired with a `cache_rebuilt` audit.
- **Sharing & wording:** Document shares send only the selected file (WhatsApp opens an empty chat and downloads the file; no duplicate `?text=` summary), reminders stay text-only, English uses “1 refund” / “Open ledger”, and receipt bundle headers document their net discounted price.
- **Small fixes:** Settings → Sync’s rebuild action and offline notice, Quotations arrow/Enter navigation and blank custom dates, Reports Day closes CSV respects `dayclose.view_expected`, command palette ignores stale hits, non-idempotent POSTs no longer auto-retry, and bundle component rendered sold prices are documented.
- Includes schema migration `0051_refund_restock_guard.sql` (index/trigger only; schema version stays 11).

## [1.2.38] — 2026-12-14

### Stock history sold price, expanded peek & sync resilience
- **Product detail stock history:** Displays the bill's sold unit price (`Sold at …`, resolved via `catalog.ts` on paged reads) on sale, refund, and cancelled-bill movements in both the desktop table and mobile card list, gated by bill visibility and masked under Privacy Mode.
- **Product reference peek:** Expands the initial stock-history section from 3 rows to 10 rows with an in-place `Show older` button, and skips unused stock-history queries on bundle peeks.
- **Client sync resilience:** Bounds response body reads (`res.text()`) under `REQUEST_TIMEOUT_MS` and `OfflineError`, adds a 250 ms single retry on fast non-timeout transport/stream drops, lets manual `Sync now` probe the server even when `navigator.onLine` reports `false`, recovers the online indicator after a newer sync, shows an offline notice on Settings → Sync, isolates media-upload `OfflineError` from completed data syncs, and pushes restore-recovery ops immediately inside the active sync cycle.
- No database migrations or API schema changes.

## [1.2.37] — 2026-12-14

### Home, Reports & Sales layout refinements
- **Reports summary & mobile layout:** Removed the `vs previous` comparison deltas (and unused worker/i18n comparison work), moved `Gross sales` and `Refunds (N)` out of the `Net sales` card into the borderless secondary metrics row (shown only when refunds exist), paired the full-width section picker with `Export` in the mobile header, and moved `Device` into the collapsible filter card.
- **Home Today card:** Displays only the credit-bill count (omitting `of total`), hides the `0 bills` pill when there are no bills today, and standardizes the English refund-count pill label to `refunds`.
- **Sales & Quotations layout:** Places the `Bills | Quotations` tab switcher in the top `PageHeader` on both desktop and mobile, puts tab actions inline on the date-filter row (keeping `Record past sale` and `New quote` inline down to 380 px and tucking into `More` on narrower screens, with no date label beside `More`), and upgrades the mobile search/filter toolbar to a 44×44 filter icon button with a responsive 2-column filter grid.
- No database migrations or API schema changes.

## [1.2.36] — 2026-12-14

### Visual design review round 2 & working-tree fixes
- **Reports & Home:** Reports PDF/PNG exports dynamically size the canvas for all summary rows so payment amounts and credit totals never clip, and Urdu reports align RTL labels inside bounded cards and margins. Home's Today card shows Gross sales and Refunds side by side cleanly.
- **Bundles & CSV exports:** Quotation detail, Bill detail, and both Quotation and Sales CSV exports now use the same commercial line discount rules (counting manual per-pack bundle discounts once per pack and excluding internal bundle rounding residuals).
- **Sell, Products & readability:** Repeated persistent error alerts (such as unknown barcode scans) collapse to the newest alert with an expandable bounded stack so the phone cart stays visible. Fitted money typography enforces a 12 px data floor with wrap fallback and widened desktop Price / Avg cost columns on Products.
- **UI polish & tests:** Includes visual design review round 2 refinements across POS screens, updated Playwright baselines and regression tests (`e2e/tests/visual-review.spec.ts`), and print agent UI refinements. No database migrations or API schema changes.

## [1.2.35] — 2026-12-13

### Visual design review fixes
- **Day Close and payment:** Day Close waits for a count or an explicit empty-drawer confirmation before showing a variance. Card and bank payment actions make the amount easier to find.
- **Receipts:** A first manual thermal receipt is not marked as a reprint and does not kick the drawer again. Browser printing says the job was sent to the dialog without claiming it printed.
- **Navigation and layout:** Phone layouts make more room for results on Reports, Sales and Quotations and keep custom date ranges visible. Product selection stays visible beneath the pinned toolbar. Home, empty states, Urdu date and time, A4 preview and backup copy also receive fixes.
- No database or API schema changes.

## [1.2.34] — 2026-12-12

### Home Today card separates Sold today and Refunds today
- **Separate gross sales and refunds (`D-359`):** Home's Today register card now displays **Sold today** (gross sales billed today, always `≥ 0` with bill count) side by side with **Refunds today** (`refunded`, muted when `Rs 0`, with refund count pill when `> 0`), and shows **Net sales** (`Sold today − Refunds today`, matching Reports' Today `Sold`) underneath whenever refunds > 0 today. Refunding an earlier-day bill before any sales are rung today no longer shows a negative `Sold today` headline, while keeping `07 §9` accounting intact across Reports and Day Close.

## [1.2.33] — 2026-12-11

### Product peek stock history names its bill and sold price
- **Bill id instead of a generic Sale:** in the read-only product peek opened from bill (or quotation) details, a sale stock-history row now heads with the actual bill (`Bill A-A-1042`, its invoice number) instead of the word "Sale"; refund and cancelled-bill rows keep their reason next to that bill id. The row also shows the price that bill charged for the product (`Sold at Rs …`, the bill line's unit-price snapshot), so a later catalogue price change or a price override on that bill is visible without leaving the bill. Rows whose bill or line is not on this device fall back to the plain reason with no price. No schema, API, sync or money-rule change; `APP_VERSION` becomes `1.2.33`.

## [1.2.32] — 2026-12-10

### Supplier return quantity fields match the delivery dialog
- **Return lines use the delivery card design:** both linked-delivery lines and newly added unlinked items on Return to supplier now render as cards like Record delivery lines — name/unit/line-total header with the remove button, then a fields grid where the quantity spans the full card width on phones (`col-span-2 sm:col-span-1`) instead of the cramped half-width (linked) and 128 px (added items) boxes where the count was barely visible. The visible label shortens to `Return qty` (the item name stays in the field's accessible name), and an added item goes to the top of the list under the search box, like a delivery line — so the lines of a multi-item unlinked return are now listed newest-first (amounts, totals and sync are unchanged).

## [1.2.31] — 2026-12-10

### No automatic printing on refunds, cancellations or reissues; A4 says Credit
- **Manual printing only for corrections:** saving a refund no longer queues a refund receipt (thermal or A4) — the saved-refund screen's manual Print preview prints it when the cashier chooses, and the drawer still opens at save for cash paid back. Cancelling a bill no longer queues the cancellation notice either; the cancelled banner's Print void notice button now opens the thermal preview as well as the A4 page. A cancel-and-reissue replacement starts with Pay's `Print receipt` unchecked, so printing the new bill is an explicit choice (ordinary sales keep the auto-print setting).
- **English A4 payment label:** the A4 English labels no longer override the credit wording with `Udhaar (on khata)`; the Payment box and ledger rows now read `Credit (on ledger)` / `Ledger balance now` / `Taken off ledger`, matching the thermal receipt and the app. Urdu is unchanged.

## [1.2.30] — 2026-12-10

### Filter persistence, Home deep-links and quotation item peeks
- **Session filter persistence:** Shop list, report, activity and statement filters (`products`, `sales`, `quotations`, `udhaar`, `suppliers`, `reports` tab/device, `activity` filters/range/page, and per-party statement date ranges) are retained in an in-memory session store (`apps/pos/src/state/listFilters.ts`) across detail and subpage round-trips, and auto-reset on PIN lock, staff switch, device enrolment and Leave this shop. Paginated lists preserve restored page numbers across initial mount, clamp out-of-range pages, guard against stale category/staff/device IDs after sync or deletion, and fall back `Products` cost/margin sorting safely under Privacy Mode. `TenantsPage` and `RequestsPage` keep tab-scoped filters in `sessionStorage` (`bikri.admin.filter.*`) across operator `<a href>` navigations.
- **Home attention deep-links & Quotations date key:** Clicking low-stock or over-limit items on Home opens `/products?stock=low` and `/udhaar?filter=over_limit` (consumed into session state and stripped via `replace: true` so master–detail navigation preserves the filter). Quotations now stores its device-local date range under `bikri.filter.quotations` independently of Sales.
- **Quotation item peeks:** Standalone items, bundle headers and bundle component lines on Quotation detail open the read-only product peek (`D-296`, matching Bill detail), while quick-sale lines and archived products remain plain text.

## [1.2.29] — 2026-12-08

### Delivery details, slip layout and stock visibility
- **Delivery details:** the dialog no longer offers the `Export` menu; `Share` is the only document action (still gated by `export.data`), because the delivery slip is the document a supplier needs. `Return items`, `Print labels` and `Close` are unchanged.
- **Delivery slip PDF:** the bespoke navy-band canvas module (`suppliers/deliveryFile.ts`) is replaced by `deliveryA4Document` + the shared Option B A4 renderer, so the slip matches invoices, statements and supplier returns: white paper, thin navy rules, shop logo/address, supplier box, line table with qty/rate/amount, totals, paid-now/balance box and amount in words when the till enables it. Returned quantities stay on their line, and linked returns are listed under a bold `Returns` row with their refund received.
- **Record delivery ordering:** a newly added product is inserted at the top of the lines list, directly under the search box, like the Sell cart. The qty and unit-cost fields of the newest line no longer require scrolling past a long delivery.
- **Stock latency:** the delivery recipe already applies `stock_movements` to `stock_levels` in the same Dexie transaction, so the recording till shows the new quantities immediately and offline. Other tills can only change after the outbox is pushed (5 s write debounce) and their next pull (60 s base, doubling to 5 min when idle); on a slow connection, pending `file_queue` photo uploads also used to run before `pullAll` and block up to 30 uploads per cycle, delaying pulls and later writes. `SyncEngine` now runs `pullAll` before `uploadQueued` and yields photo uploads between 3-file waves when a new write queues a push. The screen spec states the local-vs-sync timing explicitly, and the suppliers e2e asserts the new on-hand on the product detail immediately after saving, before any sync.

## [1.2.28] — 2026-12-08

### 8 Dec visual design review remediation (H1, M1–M6, L1–L4, L6–L11, N1–N7)
- **Urdu A4 documents (`H1`):** canvas values in Urdu invoices, quotes, statements and report images go through one bidi helper (`print/canvasText.ts`): a value with no Arabic script (phone, address, date/time, Latin names, `Rs` amounts) is drawn LTR in Inter, and mixed values wrap their Latin/digit runs in LRI…PDI isolates; `fitText` keeps isolates balanced. The Urdu canvas stack is `'Noto Naskh Arabic UI', Inter, …, sans-serif` (no serif fallback) and Urdu labels/column heads are 16 px on the 1240 px sheet. `+923001234567`, `12-A Gulberg III, Lahore` and `08-12-2026 03:30` now print in order.
- **Phone toasts (`M1`):** below `lg` toasts sit bottom-end above the tab bar (screens/README `Toast`: bottom-end) and the host is `z-40`, under every dialog/sheet, so they never cover the command palette input or page titles.
- **Cart actions (`M2`, `M6`):** the cart action block is a size container. In a narrow cart (phones, 1024 px) the primary Sell/Add items/Save quote is a full-width row (56 px on touch, 48 px at `lg`) under a wrapping quiet row; no hidden-scrollbar action row remains, so `Save quote` is never clipped. Wide carts (1280/1440) keep the single row.
- **Activity (`M3`, `L9` part):** summaries hide `id`/`*_id` keys, show bundle recipes as `Name ×qty` from the catalogue and other arrays/objects as readable text instead of JSON; the summary cell wraps at 40ch and the table scroller is a focusable labelled region.
- **Bundle rows on bills (`M4`, `L7`):** the bundle header is real table cells (qty, bundle price, discount, total in the Total column); component rows show names and quantities only, as on A4 and receipts; qty cells are `whitespace-nowrap`.
- **List gutters (`M5`):** `MasterDetail` adds its padding only when a detail is open; Products, Sales, Quotations, Customers and Suppliers use the list's own 16/24 px gutter.
- **Polish (`L1`–`L4`, `L6`, `L8`, `L10`, `L11`, `N1`–`N7`):** Price check renders its loaded body without a Suspense flash; palette key badges are hidden below `lg` and on touch; the no-results state is a `role=status` message instead of an empty listbox; the Sell search field uses `border-border-strong`, product tiles and the account status row `border-border`; rail items use an inset focus ring; bill/quote totals use a caption heading and a `text-h2` grand total; checkboxes are 20 px in 44 px rows, plus 44 px targets for the bill customer link, product `Off` link, setup `More` and chase rows; A4 amount-in-words flows under the totals and the details box takes the start side when there is no party block; day-close columns sit together; invoice/quote ids drop `tabular-nums`; selected quote pills get a ring; the pending (not stale) sync dot is neutral/info, not green; bill actions keep one order with Print as the filled primary; date-range presets wrap on phones; the refund summary shows `Returned items value`, `Taken off ledger` and the cash row; Pay method hints hide below `sm` with the check on the card corner.
- **Deferred (`L5`):** the rail logo stays the compact-rail toggle, as decided in D-221; see D-353.

## [1.2.27] — 2026-12-07

### 7 Dec whole-app performance remediation (C1–C5, H1–H16, M1–M9, M11–M15, L1–L11)
- **Bundle splitting, i18n & shared packages (`C1`, `H1`, `M1`–`M3`, `L1`–`L3`):** Partitioned Vite/Rolldown chunks with JS predicates (`app-data-core`, `app-data-office`, `app-print`, `app-sync`), moved `ReceiptPreview` and `*PreviewPng`/A4 print builders to dynamic imports (eliminating both `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings), routed `statementExports` through `lib/download`, lazy-loaded `@bikri/printer` in `lib/logo`, extracted cycle-free `i18n/areaLoader`, shifted non-startup namespaces (`form`, `products`, `setup`, `peek`, `stock`) into the `office` area catalog, tightened `check-bundle-size.mjs` closure/isolation gates, lazily constructed `intlGroup`, added `@bikri/printer` subpath exports, and reduced `packages/printer/src/raster.ts` temporary allocations. Largest first-route closure dropped to `395.2 KB gz`, admin closure to `263.5 KB gz`, and offline root `ur` catalog to `8.73 KB gz`.
- **A4/Statement printing & media crop (`C2`, `H2`, `H4`, `H5`):** Stream-encoded multi-page A4 & statement PNG/JPEG canvases one page at a time, zeroed temporary canvases in `finally`, switched `jpegsToPdf` to zero-copy `jpegsToPdfParts` (`Blob`), paginated `deliveryFile`, lazy-rendered `A4PrintDialog` previews, pre-rasterized logos and memoized statement totals outside page loops, switched `fitText` to binary search, batched `a4Documents` metadata reads, eliminated duplicate PNG/logo encodes in `logo.ts` / `ShopSettingsPage`, and cached crop geometry on `pointerdown` with RAF-throttled movement in `ImageCropDialog`.
- **POS UI rendering (`H6`, `H7`, `M4`, `M5`, `M9`):** Conditionally mounted closed `SellPage` dialogs, added an `O(1)` barcode/SKU lookup map and in-memory bundle resolution, restored `memo(ProductRow)` stability in `ProductList` with RAF-throttled virtual scroll, converted all remaining `ReportTable` instances to lazy `renderRow`, debounced `HomePage` visibility-aware polling, reduced `TopBarParts` / `SettingsNav` query fan-out, guarded `--bikri-banner-height` updates in `Banners`, fixed `MasterDetail` RAF cleanup, memoized `LabelsDialog` barcode SVGs, and unified `ProductThumb` `'online'`/subscription listeners in `fileCache.ts`.
- **Dexie V22, workers, sync & export/restore (`C4`, `C5`, `H8`–`H13`, `M6`–`M8`, `L4`, `L5`, `L11`):**
  - **Dexie V22 (`packages/db`):** Added compound local indexes (`payments.[purpose+created_at]`, `sales.[branch_id+business_date]`, `sales.[device_id+business_date]`), pruned 7 unused small-table indexes, removed redundant V10 backfill work, stored `local_prune_at` in `kv_runtime` (with a one-time fallback to the old `kv` key), and added `stockKeys` AST tests.
  - **Queries, caches & workers:** Projected `SaleListSummary`, eliminated `O(L²)` `lineText` concatenation, single-passed `filterSalesHistory`, debounced `SalesList` watchers, added idle eviction in `salesWorker`, switched `caches.rebuildCaches` and `slowMoversReport` from `business_date` index scans to primary-key scans with read-only precomputation, slimmed `ReportBundle` product DTOs, and fixed `ReportsPage` `slowMovers` dependencies.
  - **Batched writes, sync & exports:** Added `w.createMany`, `w.updateMany`, and `auditLogMany` in `write.ts` (batched `importProducts`, `bulkPrice`, `purchases`, `quotes`, `supplierReturns`, `udhaar`); gated `merge.ts` empty-table checks and pending+sending probes; `Map`-indexed `restoreRecoveryUnlocked`; throttled empty-poll `last_sync_at` IDB writes in `engine.ts`; deferred `applyStatus` to the end of `pushAll` and batched `discardFailed`; eliminated duplicate `deviceToken` lookup in `files.ts`; fast-pathed `Asia/Karachi` ISO formatting; upgraded ZIP CRC-32 to slice-by-4 with ZIP32 bounds checks; added yields and skipped redundant re-validation in `restore.ts`; raised spreadsheet worker timeout to 90 s.
- **Worker API, D1 migration `0050` & backup CLI (`C3`, `H14`–`H16`, `M11`–`M13`, `L6`–`L9`):** Indexed bundle items via `WeakMap` in `checks/bundles.ts` (`O(K³) → O(K)`), added migration `0050_last_cost_trigger_guard.sql` + delivery `change_log` deduplication (`-17.3%` writes on tracked deliveries), replaced per-row Zod `z.record` clones with lightweight structural validators, eliminated quadratic quote/purchase/refund/lookup scans, cached `Intl.DateTimeFormat` and switched CLI ZIP CRC-32 to Node `zlib.crc32` in `tools/backup/tenant-extract.mjs` + `zip.mjs`, sped up `tools/backup/export.mjs` SQL dispatch, folded `/import` chunk audits into the data batch, and cached prepared statements in `tools/perf/measure-d1.mjs`. (`M10` `change_log` `AUTOINCREMENT` remains deferred per `D-324`.)
- **Go Print Agent (`H2`, `H3`, `M14`, `M15`, `L10`):** Added multi-page `pages: string[]` support on `/v1/jobs` with single-document Windows/CUPS spooling, `*image.NRGBA` in-place BGRA conversion in `windows.go`, `|=` `dm.Fields` fix, 64 KiB `WritePrinter` chunks, clean shutdown context cancellation before HTTP drain, 30 s `cupsPrinterTTL`, and single-pass context token hashing (`AGENT_RELEASE_TAG` remains `print-agent-v0.1.13`; `SCHEMA_VERSION` / `CLIENT_SCHEMA_VERSION` remain `11`).

## [1.2.26] — 2026-12-07

### 7 Dec whole-codebase review remediation
- **Quotation sync bounds & freshness:** `applyOpsCheck` validates `op.created_at` bounds before delete dispatch; quote headers require `enrolled_at` and monotonic `updated_at`/`business_date` bounds, and `quotation_lines` upserts/deletes tie their clock to the companion header op. `devices.prev_seen_at` pull rotation is enforced atomically in SQL (`last_seen_at <= now - 900000`) and `deviceKnewAt` resists same-day `prev_seen_at - 1` tampering. New-product cost seeding now runs inside the per-group `CostOverlay` so rejected product ops cannot leak `last_cost` into later sales.
- **POS cache, teardown, route loader & UI polish:** `useCatalogueRows` verifies `prev.master === master` when `levels` resolve first; desktop `SettingsPageLayout` unmounts sibling settings subpages on Leave Shop and all 10 settings subpages wrap live queries in `safeDbQuery`; `SettingsNav` drops unused `rememberListScroll`; `lazyRouteComponent` skips reloads on hover preloads and while offline; `ImageCropDialog` clears `drag` across close/reopen and filters non-primary pointers; `CommandPalette` guards search with `safeDbQuery`, matches hits to `deferredQuery`, and clamps `activeIndex`; and logo uploads validate MIME/size via `isValidLogoFile` before opening the crop dialog.
- **Printing & A4 layout:** A4 documents and customer/supplier statements reserve the end-side title column whenever contact lines sit beside it, wrap statement phones with `fitText`, guard non-positive logo dimensions, bound bundle component quantities, and hide the fallback initial mark when `printer.print_logo` is off.
- **Tests & spec sync:** expanded API/isolation, `tenantExtract`, POS UI/route-loader, A4 RTL/header/statement, and `SendDialog` coverage, and aligned the shell/sync/master–detail docs.

## [1.2.25] — 2026-12-07

### Account identity and bundle rows
- **Account identity:** the role and shop now share the first line and the device name sits on a second line. Both lines truncate safely, so long shop or device names no longer squeeze the role to a single character or overflow the menu.
- **Bill bundles:** the bundle group row uses a lighter `surface-2/60` tint instead of the table header's full `surface-2`, keeping the group distinct from the header band.

## [1.2.24] — 2026-12-07

### Table consistency and customer overflow
- **Table headers:** stock history, bill detail, and customer/supplier statement headers now use the same `surface-2` background, bottom divider, muted text, and medium-weight labels as the other tables. Bill detail keeps its sticky header on the desktop detail pane and clips it to the rounded card.
- **Customer khata:** removed the statement table's fixed minimum width that pushed the detail pane into a horizontal scrollbar, especially in Urdu. The statement card no longer creates a nested scrollbar; `Jump to latest` scrolls the active detail pane.

## [1.2.23] — 2026-12-07

### Detail navigation and table consistency
- **Bill → product:** opening a full product from a bill reference (or any direct product detail link) now scrolls the desktop product list to the selected row instead of leaving the list at the top.
- **Customer khata scrollbars:** the desktop customer detail pane owns the statement scroll, so the list and detail have the two intentional pane scrollbars rather than a third scrollbar inside the statement table; `Jump to latest` follows the active scroll container.
- **Bill detail headers:** the line-items header uses the same surface background and sticky treatment as the customer statement table, including the desktop detail pane.
- **Rail:** removed the two horizontal separators above the account/status avatar; the rail now ends with clean spacing before the user menu.

## [1.2.22] — 2026-12-06

### Review fixes
- **Banners and fixed panes:** the master–detail workspace now subtracts the rendered read-only/support banner height, so the document no longer scrolls and the pane bottoms stay inside the viewport.
- **Crop interactions:** panoramic and very tall photos can shrink a square selection below the normal 5% guard down to one source pixel; tapping outside no longer clears the current crop; crop handles only capture pointers near their actual edges, so small selections can still be moved.
- **Route chunk recovery:** a missing code-split chunk reloads once through the existing session-storage guard instead of landing on the generic route error after a deployment.
- **Search cleanup:** closing search by choosing a command now stops the background record query.
- **Scroll memory:** row clicks inside an already-open detail no longer leave a stale list offset that can be applied to a different detail later.

### Master-detail scrolling
- **Independent panes:** with a record open on a desktop workspace (Products, Sales, Customers, Suppliers and Quotations), the list and detail now fill the viewport and scroll independently. The page behind them no longer scrolls, and the list keeps its position when opening a record.
- **Thin scrollbars:** every scrollbar — the page, master/detail panes, Sell product/cart scrollers, dialogs and text areas — uses an 8 px thumb-only skin with a transparent track instead of the browser's wide default. Settings keeps its existing page-scrolled layout.

### Dev console and sync pill
- **Route loading:** code-split routes use a local lazy loader that calls `use()` on every render and keeps the settled import promise, so React 19.3 no longer logs “This library called use() to suspend in a previous render…” after a route chunk loads. Router preloading still works.
- **Phone sync pill:** the phone top bar's sync pill now shows the state only (`Offline`, `Waiting to sync`, `Sync problem`) without a pending-op count; the count stays in the account menu and Settings → Sync.

### Unified search
- **One overlay:** global product, customer and bill search now shares the `Ctrl+K` palette. Typing lists matching products, customers and bills first, then matching commands; an empty query keeps Recent and all commands. `/` and `Ctrl+K` open it, and `?` opens the same dialog in shortcut-sheet mode.
- **One entry point:** the desktop rail Search item and the phone/tablet top-bar search icon are gone. The account menu's **Search** row opens the palette, so touch users keep a visible entry.

### Simpler account menu
- **Account menu:** the avatar menu now has one identity header (name, role, shop and device), one combined sync/printer status row that expands to their settings links, Settings, Language, Search, Help & shortcuts and Lock / switch user. The separate shop block, user row and permanent status rows are gone; the compact Search row keeps a touch entry to the unified palette.
- **Phone and tablet sheet:** below 1024 px the same menu opens as a bottom sheet with a drag handle and close button instead of a tall popover.

### Product photo crop and an easier crop frame
- **Product photos:** choosing or taking a product photo opens a square crop dialog before the image is resized to 512×512 WebP, so an off-centre subject no longer has to be accepted or pre-cropped.
- **Crop frame:** the logo and product-photo dialogs now dim the area outside the frame, show a rule-of-thirds grid, move the whole frame when dragged inside it, and resize from a corner or edge handle (corner-only while square). Dragging outside the frame still draws a fresh selection. Panoramic or very tall photos keep their largest possible square instead of being blocked by the normal 5% minimum.

## [1.2.21] — 2026-12-05

### Logo header and crop
- **Logo-only headers:** A4 invoices, quotations, refunds, void/receipt documents, supplier returns, day closes and customer/supplier statements now handle every logo/name combination, including the initial-mark fallback when no logo has been uploaded. A logo-only header sizes the logo from its aspect ratio (cap 320×120), stacks contact details underneath, and shifts statement content by the actual header height instead of leaving overlaps or a large empty band. Thermal receipt logos use the same 120 px height cap through ESC/POS, the canvas renderer and system printing.
- **Logo crop:** choosing a logo in Setup or Settings opens a crop dialog with a draggable selection, corner handles and arrow-key adjustment (Shift + arrows to resize), so the shop can use only the useful part of an uploaded image. The crop is applied before resizing/dithering and the saved hash/preview follows the cropped image.

## [1.2.20] — 2026-12-05

### 5 Dec review recheck remediation
- **Quote timestamps:** header `created_at`/`updated_at` are bounded against the tenant, the op envelope and the entry time, so a tampered timestamp can no longer skip quote price, discount, customer or staff checks (`API-H1`).
- **Sale freshness:** the previous completed-pull watermark (`0049`) proves what a till already had when a tampered entry time is just before the latest pull; the cost-method check now accepts either known average or last cost instead of skipping the snapshot check (`API-M1`).
- **Cost sources:** a companion `products.last_cost` must match the costed movement/purchase line, and `applyProductChanges` no longer overwrites the authoritative movement cost in the same push (`API-M2`).
- **Last-cost trigger:** migration `0048` advances `cost_changed_at` on backwards and same-millisecond edits, with a pre-0047 backfill; malformed money arithmetic is rejected per op instead of returning HTTP 500 (`CORE-M1`, `API-L1`).
- **POS resilience:** catalogue patches verify their base map before using the incremental keys; Enrol/Settings/print live queries tolerate a closing tenant DB; the Sync discard audit is skipped in read-only shops; restore validates columns and `exported_at` before the purge (`POS-M1`, `POS-M2`, `POS-L1`, `CORE-L1`).
- **Printer and A4:** A4 profiles save their agent queue, the toggle snapshots/restores it, and all printer consumers use `hasConfiguredPrinter`; statement item baselines, RTL A4 alignment, inclusive-tax labels/numeric cells and filenames are corrected (`UI-M1`, `UI-M2`, `UI-L1`, `UI-L2`, `PRT-M1`, `PRT-L2`, `PRT-L3`).
- **Print agent 0.1.13:** `gdiFitRect` falls back to square pixels when either DPI axis is missing, so a driver that reports only one axis no longer crushes A4 output into a sliver (`PRT-L1`).
- **Agent, CI, tools & coverage:** CI vets/compiles Windows agent tests; the i18n/version/docs guards cover lazy/admin routes, print-agent parity and `CHANGELOG.md`; test gaps for `has_stock_movements`, the 0047/0048 trigger, offline A4 download, SendDialog, bundle A4 lines, denominations and Urdu A4 layout are closed (`PRT-L1`, `OPS-M1`, `OPS-M2`, `OPS-L1`–`OPS-L3`).
- **Docs:** owner, printing, print-agent and testing docs are synced with 0.1.13, A4 agent printing, the new migrations and the isolation suite.

## [1.2.19] — 2026-12-04

### 4 Dec follow-ups
- **A4 payment privacy:** turning off `show_payment_details` now removes the payment row from the invoice details and the empty payment box from the A4 invoice and Settings test page, not only the box rows.
- **Customer statements:** settled and in-credit customers no longer see an inert “Send reminder” option; the sheet offers the statement PDF, and an open sheet falls back safely if the balance changes.
- **Peek retry:** a failed area-catalog load after a language switch shows the same retry action as the shell and quote dialogs instead of leaving stale strings with no recovery.
- **i18n guard:** the checker now discovers top-level office routes such as `setup.tsx` and `labels.tsx`, not only files inside office directories.

### 4 Dec whole-codebase review remediation
- **Sync correctness:** a sale/quote is checked against a shop setting, product price, discount limit or bundle recipe only when the till could have pulled it before ringing (`deviceKnewAt`), while a value that predates enrolment and a same-push costed movement are always checked. This fixes the remaining pull-before-push rejections of legitimate offline sales (`API-M1`, `API-M2`).
- **Costs:** a direct `last_cost` edit on an untracked product advances `cost_changed_at` (migration `0047`), so an offline sale that predates the edit keeps its historical snapshot instead of being rejected forever (`API-M3`).
- **Quotes:** editing an open quote to a soft-deleted customer is rejected like creation (`API-L1`).
- **POS caches:** overlapping `stock_levels` patches carry their base revision, so a slower older patch can no longer erase a newer sale's balance; the root gate tolerates a closing tenant DB, slow-mover nulls written by a concurrent void are not resurrected, and superseded slow-mover errors keep their message (`POS-M1`, `POS-M2`, `POS-L1`, `POS-L2`).
- **A4 documents:** statement rows draw their divider at the real row bottom, invoices/quotations show inclusive-tax disclosure, use the shop receipt footer, honour the shop-name/logo/cashier/payment visibility toggles, print backdated bills on their business date, and escape/validate print image URLs. Print object URLs have a dedicated lifecycle revoked after `afterprint`, the thermal hook ignores a late print result after close, and box values/document numbers are width-bounded (`PRT-M1`–`PRT-M3`, `PRT-L2`–`PRT-L5`).
- **Printer switching:** A4 ↔ thermal keeps both agent queues, defaults to the system dialog unless a compatible A4 queue was saved, and the shell/pay dialog no longer treat an unset transport as a ready printer (`UI-M1`, `UI-L1`).
- **Print agent 0.1.12:** CUPS A4 jobs use `fit-to-page` with A4 media instead of natural scaling at 151 ppi, so a single invoice no longer tiles across 2–4 sheets. Windows `DocumentPropertiesW` rejects a failed/oversized DEVMODE query and non-IDOK results, and `gdiFitRect` preserves aspect on anisotropic DPI. A4 now requires 0.1.12 (`PRT-H1`, `PRT-L1`).
- **Restore & core:** the pre-purge restore check mirrors the import route's id/safe-integer/string limits plus staff-PIN and shop-timezone checks; Dexie V21 inserts missing `stock_levels` rows for movements; Urdu amount-in-words uses `ایک سو` consistently (`CORE-L1`–`CORE-L3`).
- **UI & sharing:** area catalogs use a retryable ever-ready state, the quote send sheet keeps its busy state until delivery, settled/credit customers get neutral statement text, and supplier return send buttons meet the touch/accessible-name rules (`UI-M2`, `UI-L2`–`UI-L4`).
- **Tooling, docs & coverage:** `check-docs` flags links into gitignored reviews, the bundle gate counts the root locale in admin/public closures, and the i18n checker discovers direct area routes and wrapped layouts. Tests now cover the five remaining A4 builders, statement row geometry, `sendFile`, restore limits, same-push/offline freshness, `has_stock_movements`, schema-10 omission, quote customer edits, and the migration trigger (`OPS-M1`–`OPS-L4`).

## [1.2.18] — 2026-12-04

### A4 documents and supplier sharing
- **A4 printing:** a till chooses one printer type, thermal receipt printer or A4 office printer. A4 invoices, refunds, void receipts, quotations, Z-reports, supplier statements, supplier returns and delivery slips open a paginated A4 preview and print through the local agent or the system dialog; the Z-report keeps the counted-denomination breakdown. Switching back to thermal restores the saved USB/Serial transport.
- **Urdu A4:** invoice and ledger layouts mirror fully for Urdu (not only the text), with wrapped labels, page numbers and an RTL supplier statement.
- **Sharing:** invoices, receipts, quotations, statements, returns and delivery slips share through one sheet with WhatsApp, download and OS share. A landline or malformed customer/supplier phone no longer offers WhatsApp, a successful OS share reports that it was shared, and closing the sheet cannot imply a cancelled send that still downloads or opens WhatsApp.
- **Print agent 0.1.11:** A4 `papers: [58, 80, 210]`, Windows `DEVMODE`/fit-to-page and the CUPS A4 height fix. Older thermal-only agents fall back to the system dialog; the release tag must be published for the wizard download links.
- **Print queue:** thermal jobs stay queued while the till is on an A4 profile instead of failing with `UNSUPPORTED`, sales-list reprint opens the A4 bill preview on an A4 till, and a manual refund reprint keeps the REPRINT marker and does not kick the drawer again.
- **Settings:** agent setup is offered on desktop operating systems including touch all-in-ones, and a newer pending pairing token is preferred over a stale saved token after a re-pair.
- **Print review remediation:** a mid-job agent failure is shown and retried from the first unspooled page instead of silently reprinting page 1 through the system dialog; Windows A4 driver mode merges the queue's real DEVMODE; a 20-component final row gets its own page before the settlement; page numbers stay inside the printable margin; supplier titles/totals and statement descriptions reserve their columns; and a thermal agent queue/mode is restored after switching back from A4.

## [1.2.17] — 2026-12-03

### Whole-codebase review recheck remediation
- **Restore:** operator restore skips the retained `audit_log` table, refuses a shopless archive even without a `snapshot_seq`, reads backups re-zipped inside a folder, releases parsed rows on abort/error, and caps ZIP entry/central-directory sizes. The operator export uses the shop's time zone, keeps a BOM on an empty CSV, and fails a stalled pagination instead of silently truncating (`CORE-C1`, `CORE-M1`–`M4`, `CORE-L1`–`L3`).
- **Sync cache:** the `last_sold_date` backfill re-reads `stock_levels` inside a write transaction, preserves the legacy `undefined` sentinel on non-sale movements, includes `sale_voids` in pulled cache maintenance, and defers void recomputation until the whole page is stored. Quick-sale and untracked products no longer create `"null"`/zero rows (`POS-H1`–`H3`, `POS-M1`). Dexie V21 repairs existing `on_hand_milli` from `stock_movements` and clears `last_sold_date` once, so tills that ran v1.2.13–v1.2.16 recover before the first Products report.
- **Workers & catalogue:** report bundles and slow-mover requests use separate latest-wins slots; the shared worker DB reuses one handle while Dexie is opening, drops it on `versionchange`, queues every CSV request, and terminates a failed sales worker; the catalogue patch captures its base across the `bulkGet` await (`POS-M2`–`M4`).
- **i18n & UI:** Home uses a base `home.stock_count` string, `/stock/count` loads the office catalog, language switches preload active areas and keep the page tree mounted with an error/retry state, the operator New Shop default is 13,000, sibling shell live queries tolerate a closing tenant DB, lazy overlays stay mounted after first open, `contact_name` is searchable/shown, four phone forms block invalid input, and LockScreen prewarm promises are caught (`UI-H1`–`H3`, `UI-M1`–`M3`, `UI-L1`–`L3`).
- **API:** duplicate quote header writes in one transaction are rejected instead of livelocking; `pushedSales` covers split sale/quote transactions; new quotes validate their customer; `waitUntil` has a non-Workers fallback; the one-time file-usage scan stops at 40,000 objects (`API-M1`, `API-L1`–`L3`).
- **Printing & agent:** local builds strip the `print-agent-v` tag prefix; receipt previews apply RTL/small styles; labels guard a missing price; Windows GDI aborts on an empty band queue; the raster gray path is simplified; docs align on the 400 ms poll cache and raw-vs-driver copies (`PRT-L1`–`L6`).
- **Tools & docs:** migration 0044–0046 backfills and colliding-ID isolation are covered, the `shop_requests_created_at` plan and 13,000 default are tested, `check-i18n-keys` catches area-key leaks and direct-route wrapping, the nightly `--self-check` imports sibling scripts, bundle-size checks count admin/public locale catalogs, and stale budget/chunk/schema/version docs are corrected (`OPS-M1`–`M2`, `OPS-L1`–`L3`).

## [1.2.16] — 2026-12-02

### Sync
- A sale rung before the till's latest completed pull keeps its historical cost and shop-setting snapshot. The server no longer rejects an offline sale with `CONSTRAINT_FAILED` when the product's average cost, tax rate/mode or rounding step changed while the till was offline and it only pulled the change before pushing. A sale rung after the till had pulled the change is still validated against it (D-328).

## [1.2.15] — 2026-12-02

### Print agent 0.1.10
- Publish `print-agent-v0.1.10` and point the wizard downloads at it. Since 0.1.9 this build carries the Windows GDI per-band pagination and opaque-RGBA fast path, CUPS status polling coalescing (400 ms), the 30 s shutdown drain with `BaseContext` cancellation, the CUPS `cancel`/CORS/job-state fixes and the uninstaller/pairing fixes. The protocol remains 1, so 0.1.9 agents stay compatible; `AGENT_MIN_VERSION` stays 0.1.9.


## [1.2.14] — 2026-12-02

### Performance (1 Dec performance review, unified worker)
- `reportWorker` and `salesWorker` are multiplexed by one `dbWorker` entry over one Dexie connection. The duplicate Dexie/`@bikri/db`/`@bikri/core` copies are gone: the offline precache drops from **849.1** to **816.0 KB gz** and the JS chunk count from **64** to **63**. Initial JS (182.4 KB gz) and the largest route closure (387.1 KB gz) are unchanged.
- The report and sales queues keep their latest-wins/CSV semantics; the worker tests drive `enqueueSales` directly instead of relying on a global `onmessage`.


## [1.2.13] — 2026-12-02

### Performance (1 Dec performance review, reports/i18n batch)
- Slow movers use `stock_levels.last_sold_date`: a sale (or pulled sale movement) advances it, a void/re-pull recomputes the affected products, and `rebuildCaches` rebuilds it from non-voided sale lines. The report is an O(products) cache scan instead of one reverse seek per unsold SKU; tills upgraded from an older build backfill once on the first report.
- The startup locale catalogs now carry only counter/lock/home strings. Setup, enrol, products, settings, devices, sync, owner, prices, count, adjust, categories, suggested, import and the printer setup keys load with the `office` area catalog on their lazy routes. The active `ur` catalog drops from **18.5** to **11.4 KB gz** and initial JS from **189.1** to **182.4 KB gz**; the largest route closure drops from **393.7** to **387.1 KB gz**.
- Tests: sale/void `last_sold_date` assertions, slow-mover cache coverage, catalog key checks and the existing product/enrol e2e specs.


## [1.2.12] — 2026-12-02

### Performance (1 Dec performance review, sync/server polish)
- Quote validation reuses the full stored header instead of a second master-table probe, skips the per-op totals walk once a header shape is verified, and reuses module-level column sets. The bundle/refund group builders mutate their per-group arrays instead of copying them for every line.
- Void and supplier-return writes use `insertMany` for their payment/line/movement batches; the remaining `voids` and `supplierReturns` sequential loops are gone.
- Sell scanning finds a barcode/SKU in the in-memory catalogue first and only falls back to IndexedDB on a miss. The label dialog reuses the catalogue master and precomputes lowercase search text.
- Operator request list gets a `created_at` index; the quote bundle trigger skips updates that do not change `bundle_id`; the one-time R2 usage scan caps at 50k objects.
- New shops get a **13,000** daily write budget (was 19,500) to match the post-`applied_tx` write costs; the account alert stays at 70,000.
- Print agent wires the HTTP `BaseContext` to the shutdown context so a blocked Win32 spool call is released after the 30 s drain.


## [1.2.11] — 2026-12-02

### Performance (1 Dec performance review, bundle/shell batch)
- The app shell (and its print queue, top bar, gates and Radix dialog dependency) is a lazy chunk loaded after unlock instead of part of the initial entry. Initial JS drops from **230.0** to **189.1 KB gz** (8 files, 7 modulepreloads); the largest first-route closure drops from **406.0** to **393.5 KB gz**.
- `CommandPalette`, the global search panel and price check mount only when their hotkey/event first opens them; the first `Ctrl/Cmd+K`, `?`, `/`, `Ctrl+Shift+P` or `bikri:commands` event still opens the right dialog because the gate mounts it already open.
- Shared shell helpers that were absorbed by feature chunks move to `app-helpers` (`shell/nav`, `shell/useIsDesktop`, `sync/chunk`, `pwa/update*`, `peek` gate/back helpers, `lock/autoLock`, `print/drawer`, `lib/download`). `app-home` no longer carries navigation, `app-quotes` no longer carries the desktop hook, and `app-settings` no longer carries `sync/chunk`.
- Tests: existing Ctrl+K, price-check and shell e2e specs cover the lazy gates; `pnpm test` remains 820 POS tests.


## [1.2.10] — 2026-12-02

### Performance (1 Dec performance review, third batch)
- Admin restore no longer loads the whole ZIP or every parsed table into memory: a central-directory reader copies only the entry it needs through `Blob.slice()`, validation and upload process one table at a time, and the parsed rows are released when their last chunk is sent. A stored entry is not copied twice during validation, and the validation pass no longer allocates a coerced row per record. The 64 MiB per-entry ceiling becomes 256 MiB with a 2 GiB archive cap.
- Sync merge batches ledger cache updates: one `party_balances.bulkGet`, concurrent per-party recomputation and one `bulkPut` replace hundreds of sequential round trips inside the merge transaction.
- Sell/stock: the catalogue row patch consumes the exact `storagemutated` keys instead of diffing all 5,000 levels, and catalogue/stock/sold loaders share one in-flight read when the lock-screen prewarm overlaps `/sell`.
- Tests: 20 admin ZIP/restore cases (including re-reading one entry and rejecting an over-cap entry/archive) and ledger-cache batching for incremental, recompute and cleared balances.


## [1.2.9] — 2026-12-02

### Performance (1 Dec performance review, second batch)
- Nightly D1 export now streams the dump: one statement at a time, streaming SHA-256, no full-file `Buffer`/string, and a regression test for quoted semicolons across chunk boundaries. The 512 MiB `ERR_STRING_TOO_LONG` cliff is gone.
- Sell/stock: a sale patches only the `stock_levels` rows named by Dexie's `storagemutated` instead of re-reading all 5,000 levels; a bulk/inexact range still falls back to the full read. The 30-day sold map is updated in place after a completed sale instead of being cleared for a full rescan.
- Sync: `last_sync_at`, `last_pull_at`, `last_push_at` and `clock_skew_ms` move to a local-only `kv_runtime` store (Dexie V20) so idle sync ticks do not wake user-setting live queries. The upgrade copies existing keys once.
- Pull/merge: an empty outbox short-circuits a small page, ledger tables skip pointless `pull_shadow` deletes, `mergeScope` locks only the cache stores the page actually maintains, and pull/snapshot yield between pages.
- Tests: backup stream scanner, V20 upgrade, stock-key patch, and narrower merge scope.

## [1.2.8] — 2026-12-01

### Performance (1 Dec performance review)
- Reports: the Products tab uses a separate slow-mover cache, so it no longer recomputes the whole report bundle on every click; Reports and slow movers share one monotonic request id, and a stale range cannot overwrite the current slow-mover list.
- Sales: switching the date range no longer loads the history twice; a print-job status change no longer invalidates the whole sales cache; CSV export reuses the open history worker instead of starting a cold one, and a page request can no longer supersede an export (which forced a main-thread full-history fallback).
- Sell/catalogue: the shop's real cost method is used from the warm snapshot, the catalogue patch has a no-op fast path, and the 5,000-row stock re-read is left for the next pass.
- Shell/sync: sync status is subscribed in the status pill and staff menu instead of the shell root; Settings checks storage usage once on mount; empty pulls no longer write `kv` or wake Home's attention list; `last_pull_at` advances only when rows arrived.
- Products: rows are memoised, the duplicate-name/brand catalogue waits for the edit draft, and the bundle editor reuses its product map instead of rebuilding 5,000 entries per keystroke.
- Customers/statements: a payment no longer re-filters every customer, statement/export actions have a busy guard, and day-close/statement exports do not statically load the receipt pipeline.

### Bundle and PWA
- `qrcode-generator` and the receipt preview are no longer in the shared component chunk; the QR generator loads only when a QR is drawn, and the receipt preview moved to the print chunk.
- A shared helper chunk (`AreaStrings`, report scope, sell store, percent) stops public request pages from pulling the day-close chunk and products from owning the sell state. The largest first-route closure drops from **406.0** to **405.6 KB gz including the active locale** (386.9 KB gz without it).
- Locale catalogs now emit `JSON.parse` (`json.namedExports: false`), the service-worker module loads on idle, and the service-worker duplicate startup check is removed.
- `check-bundle-size.mjs` now gates `admin/` and `public/` closures and counts the active locale in the first-route budget.

### Data, sync and server
- Migration `0045` adds `products.has_stock_movements`, maintained by the existing movement trigger, so converting a product to a bundle no longer scans the tenant's `stock_movements`.
- Purge/tenant-delete pages self-referencing `sales`/`expenses` by the parent column, removing the post-`ANALYZE` `TEMP B-TREE`; the perf test now runs `ANALYZE` before asserting the plan.
- Quote validation memoises bundle groups and uses them in the discount policy, removing the per-op quadratic group copies; quote-line preloads no longer return an edited line twice or read `quotation_lines` a third time.
- Dexie V19 adds `sales.[device_id+created_at]`, so a day close reads only its till's bills. The daily consistency check sums movements with a cursor and runs samples concurrently; sales-line text search streams instead of materialising an array.
- `last_seen_at` is written through `waitUntil`; enrolment tries the current and legacy hashes in one query; middleware uses `c.req.path`; stock reason sets are module-level.
- Product photos: remote downloads are deduplicated, capped at six, and misses are cached only after enrolment; thumbnails skip online retries once a URL exists; photo decode always closes the bitmap and releases the canvas.

### Print agent
- Shutdown drain is 30 s (matching the job timeout), CUPS status polls are 400 ms apart, opaque RGBA images skip the composite copy, base64 padding uses `HasSuffix`, and token hashing happens outside the auth mutex.

### Still open from the review
- Streaming `tools/backup/export.mjs` / admin restore, the `change_log` `AUTOINCREMENT` decision, `app-data` splitting, the unified DB worker, `last_sold_date`, and the remaining repository/sync batch loops are tracked in the remediation note; they need separate structural work.

## [1.2.7] — 2026-12-01

### Customers
- Add an optional **contact person** to a customer. `name` stays the account/display name, so a company can be the customer and the person to call is stored separately. The field is included in customer search, the customer list, the statement header, reminders and the customer CSV. Migration `0044_customer_contact_name.sql` adds the additive `contact_name` column (default empty, max 60); `SCHEMA_VERSION`/`CLIENT_SCHEMA_VERSION` become 11 and old clients can still sync without it.

## [1.2.6] — 2026-12-01

### Operator export and restore safety
- Fix the operator console's **Export shop** producing an empty archive. The server sends `rows: 0` on the snapshot start (it does not spend reads on per-table counts), so the console now pages until `has_more` is false instead of trusting the count. Restore rejects an all-empty archive that claims a snapshot, so an empty file can no longer purge a shop (D-318).
- The nightly backup now warns, rather than failing, when the dump's `d1_migrations` history proves a missing table is from an unapplied migration; a dump without that history fails rather than accepting a possibly truncated schema. `--strict` keeps the hard failure for CI. `tools/backup/export.mjs --self-check` proves the scripts and their `.ts` table list load under plain Node (D-318).

### Sync and data correctness
- Migration `0043` narrows `quotation_lines_bundle_product_required_update` to `UPDATE OF bundle_id, product_id`, so a legacy malformed quotation line can be soft-deleted (D-318).
- The per-push D1 call budget now counts every real call, so its `x-bikri-d1-calls` telemetry and soft-cap checks include the few calls above 40 (still below Cloudflare's 50); the lookup batch asserts its statement/collector alignment (D-318).
- Sales history reads refunds with the chunked `anyOf` helper, with no full-table fallback above 200 refunded bills (D-318).
- The catalogue reacts to Dexie's `storagemutated` once per write instead of twice through table hooks (D-318).
- Restore recovery drops an override audit for another till's new quote that it cannot recover (D-318).

### Sell, quotations and statements
- Opening a quotation in the cart now uses `isEmptyCart`, so a note, bill discount or override is never overwritten (D-318).
- The supplier statement keeps its paging and scroll when a delivery peek opens or closes (D-318).
- The statement opening-balance row derives its cells from the column list, and `PeekHost` shares one navigation-state updater (D-318).

### Tooling, docs and release
- The backup table-order test no longer pins `audit_log` as the last table, and the perf seed derives its tenant table list from `BACKUP_TABLES` (D-318).
- Docs now describe `last_seen_at` as "last completed download" and mark D-244's removed `checks/shared.ts`/`sourceInGroup` as superseded (D-318).
- Release notes cover migration `0042`, the 29 Nov remediation and the #134–#137 refactors (D-318).

### Products
- Product photos can be previewed full-size and captured from a phone camera (T-015, PR #132). The edit form, product detail, product list and sales tiles share the cached photo; capture and gallery are separate controls on touch devices.

## [1.2.5] — 2026-11-29

### Sync cleanup
- Migration `0041` drops the legacy `applied_ops` table and its index. `applied_tx` is now the only idempotency receipt; tenant deletion, operator purge, backups, the seed and the schema tests no longer reference the table. Production held 5,153 legacy rows, newest 2026-11-26 15:34 UTC — before the v1.2.3 deploy — so no pre-switch transaction was left to replay (D-317). Rolling back to a Worker ≤ 1.2.3 is no longer supported after this migration.

## [1.2.4] — 2026-11-28

### Sync cleanup
- Remove every apply-path reference to the legacy `applied_ops` table. `applied_tx` is now the only idempotency receipt, so the push path no longer reads two tables or adds a second `NOT EXISTS` to every guarded write. The table is left in place for one release so the previous Worker keeps serving during the deploy; because it may still hold old rows, tenant deletion and operator purge still remove it until the follow-up migration drops it (D-316).

## [1.2.3] — 2026-11-28

### Sync write amplification
- Migration `0040` adds `applied_tx`: one idempotency receipt per outbox transaction with the per-op results, replacing one `applied_ops` row per op for new pushes. The legacy table stays read-only for 90 days, so pre-deploy replays keep working; a rejected receipt still allows a Retry with fresh op ids. The 3-line reference bill drops from 84 to ~60 `rows_written`, with no client wire change or schema-version bump (D-315).

## [1.2.2] — 2026-11-28

### Shell
- Remove the desktop rail's offline/sync text pill. The staff avatar's status dot is the rail summary and the staff menu still spells the state out; the phone top bar keeps the compact `Offline · N waiting` pill (D-314).

## [1.2.1] — 2026-11-28

### In-app manual update
- Settings → About now performs a real update check: it waits for the new service worker to install, reports latest/offline/error truthfully, shows the build hash, and offers **Restart to update** when a new version is waiting. The restart is blocked while a cart has lines so a sale cannot be lost; the About action and the rail/phone Update pill share the same waiting state (D-313).

## [1.2.0] — 2026-11-28

### Release
- `APP_VERSION` is **1.2.0**; `SCHEMA_VERSION` and `CLIENT_SCHEMA_VERSION` stay **10**. `pnpm versions:check` now fails CI when the till, Worker config, generated types, architecture doc, README, changelog heading or perf seed disagree, so the next release cannot ship with a stale app version.
- Quotations (v1.2) and the 25–27 Nov review remediation below are included in this release; T-122 is closed.

### Sell action row — 2026-11-28
- Rename the cart primary from **Take payment** to **Sell** (empty cart **Add items**, quote mode **Save quote**). The primary stays on the same row as Hold/Held/Clear/Save quote at every width; quiet actions scroll horizontally if space is tight. The Pay modal title and F8 command remain **Take payment** (D-312).

### Home header cleanup — 2026-11-28
- Remove the redundant **Shop overview** eyebrow from the Home welcome header and its three locale keys; the greeting and business date now stand alone. The Home screen spec is updated.

### 27 Nov visual-design review remediation (D-311) — 2026-11-27
- **Tokens/controls:** add `--color-divider` for passive cards/rows (Graphite `#2F3541`, ~1.3:1) while controls keep the 3:1 `border-border`/`border-border-strong`; raise `text-caption` to 12 px and remove the 10 px `text-micro` step; draw one shared chevron on every native select and use segmented controls for the 2–3 option Display settings.
- **Contrast/legibility:** label previews pin black ink on white paper in the dark theme; the import stepper's active circle uses solid white/primary ink (5.59:1); the rail offline dot uses a 6.47:1 amber and a visible `Offline · N waiting` pill; KPI/peek figures use neutral surfaces instead of the selection tint.
- **Phone hierarchy:** the Pay footer stacks and phone toasts move below the top bar; `Take payment` has its own full-width primary row on phones (desktop keeps one row for the 14-line cart density); `Customers` fits the 390 px tab bar; `SalesTabs` gets a visible track and 44 px phone target; `PageActions` hides secondary actions below `md` and mirrors them into the phone overflow menu; remaining small links/controls are 44 px.
- **Urdu/cart:** cart lines snapshot `name_ur`/`bundle_name_ur` and render them in Urdu; quote conversion copies the product's current Urdu name. Sale/receipt snapshots remain the sold-at-time text.
- **Polish:** compact Home header keeps the Manage row above the 1280×800 fold; Reports collapses same-day ranges and uses a tax-aware secondary grid; `MoneyInput` groups digits (44,000) and keeps them editable; invoice/quote numbers and phone inputs use Inter `tabular-nums`; empty Products/Sales offer onboarding actions; untracked products show `—` average cost and `Not tracked` stays on one line; rail/phone avatars show the same initial.
- **Docs/tests:** D-311 and docs 08 updated; cart/MoneyInput unit tests, label dark-ink and phone layout/offline-pill E2E, Urdu bundle cart assertions, Display segmented-control tests, and regenerated visual snapshots. Removed the stale `docs/screens/mockups/` quotation renders and their screen-spec links; the written spec remains the source of truth.

### 27 Nov performance-review POS, bundle and PWA batch (D-310) — 2026-11-27
- **Bundle/PWA:** lazy route wrappers merge into their feature chunks instead of one `app-routes` (largest first-route closure 414.1 KB gz, down from 436.0; 61 chunks/64); shared helpers moved to `components/`/`lib/`, `ReceiptPreview`/logo leave `settings`, `QuoteDialog` is lazy, `sideEffects: false` is set on the shared packages, test fixtures move to `@bikri/printer/testing`, locale preload is a `bikri-locales` meta map read by the existing CSP-hashed inline script, the duplicate startup SW update check is skipped, and spreadsheet parsing runs only in `sheetFileWorker` (initial JS 228.7 KB gz, precache 841.1 KB gz). `check-bundle-size` now gates the first-route static closure.
- **Sell/Quotes:** `QuotesList` splits `billCount` into its own live query, reads line snapshots only while searching through the chunked helper, paginates at 50 with a memoised row and cached collator; `CartPanel`’s quote handlers are stable; quote share/PDF double-taps are guarded.
- **Catalogue/Reports:** the warm catalogue keeps the full index and revision-stamped live-query caches, so unlock and sales patch instead of rebuilding; Product detail reads only referenced sales; reports aggregate stock movements a month at a time, read only tracked products, request slow movers in a separate worker message (no tab bundle clone), bucket long charts and build cells only for the visible page; Sales CSV runs in the worker.
- **Home/forms:** attention refresh merges only the changed warning kinds; customer search text is precomputed; Labels search uses a chosen-id set; PrinterPage no longer subscribes to `sales`.
- **Core/Low:** favicons are stable assets; `randomUnit` uses a 256-byte pool; `coverCosts` transfers the whole surplus; `stockValuePaisa` sums inline; `normaliseDigits` has an ASCII fast path; `allocate` skips the remainder sort; `loadAreaCatalog` canonicalises/deduplicates `roman-UR`; dead `glossary` keys removed.

### 27 Nov performance-review API/D1 batch (D-307) — 2026-11-27
- **Purge/tenant delete (H8):** both loops page by the tenant-leading key (`id`, `change_log.seq`, `applied_ops.op_id`, `change_log_watermarks.day`, `branch_device_codes(branch_id, device_code)`, `enrolment_codes.expires_at`) instead of `rowid … ORDER BY rowid DESC`, so each 2,000/5,000-row chunk is an index probe rather than a sort/scan of every remaining row. The `expenses`/`sales` child-before-parent passes are unchanged.
- **Quotation push (H9/H10):** line lookups are one budgeted `UNION ALL` batch over the referenced line ids and quote ids (the duplicate full-column query is gone), and `effectiveQuoteLines`/`computeCart` are memoised per `(transaction, quote)` in a `WeakMap`: a 60-line quote runs `computeCart` once, not 61 times. `applyQuoteChanges` no longer flattens every stored line to find one.
- **Day close (H11):** `lastClose` is one indexed `ORDER BY period_end DESC LIMIT 1` probe per device, and the perf test now checks that production query instead of a different one.
- **Support access (M14):** owner/operator end and natural expiry clear `support_until`/`support_reason` in the same batch as the device revoke, so later `/api/me` calls stop rerunning the revoke batch; the audit rows and revoked devices stay.
- **Prune (M15):** `change_log_floor` travels with the initial tenants query, D1 calls are reserved for the applied-ops/expiry/deletion phases, the watermark upsert is skipped when `MAX(seq)` has not advanced, and migration `0039` adds the three time-first indexes.
- **Scope cache/triggers (M16/L13):** `tenantDb` uses an LRU scope cache keyed after normalising `IN (?,?,…)` runs and `planOp` sorts dynamic UPDATE columns; `products_bundle_since_clear` only fires for rows that were bundles; the sale/quotation bundle-product triggers skip `NEW.product_id IS NULL`.
- **Secondary batching (L12/L2):** ops import, device edit/revoke, file upload, owner sign-in and `GET /admin/usage` collapse their independent reads into batches; `operator_audit_request`/`operator_audit_time` are dropped. API shapes, tenancy and append-only rules are unchanged; migration `0039` is index/trigger-only, so `SCHEMA_VERSION` stays 10.

### 27 Nov performance-review POS data/sync cleanup (D-308) — 2026-11-27
- **Push/sync:** the settle loop now flushes live rows, `pull_shadow` puts/deletes and revision merges with `bulkPut`/`bulkDelete` instead of one `put`/`update` per op, preserving the newer-shadow and `conflict_merged` rules. An empty outbox skips the reclaim `readwrite` transaction, and Retry reads the `tx_id` index and bulk-writes its rows.
- **Local reads:** sales history reads one refund range and reuses it; bill detail looks conflicts up through the new `[tbl+row_id]` Dexie index instead of parsing every `fields_json`; day close and expected cash take the latest `day_closes` row with `.last()` and reuse the already-read payments; supplier last-delivery dates move onto `party_balances` (backfilled once) so the supplier list no longer scans lifetime purchases.
- **Dexie V18:** drops unqueried `payments.[party_type+party_id]`, `supplier_returns.[supplier_id+created_at]`, `product_barcodes.deleted_at`, `bundle_items.deleted_at` and standalone `file_queue.created_at`; keeps `file_queue.status`/`[status+created_at]`; adds the conflict lookup and `party_balances.last_delivery_date`. Local-only; `CLIENT_SCHEMA_VERSION` stays 10.
- **Small fixes:** file-cache in-flight-delete identity checks, `deleteFile` URL revocation, `new Response(blob)` and pruning after 50 puts; stock-count applied ids in their own `kv` key; the gate opens the cached tenant DB during render; import/catalogue/udhaar loops reuse single reads or `bulkGet`; `referencedByUnsyncedOp` reads only active outbox ops.
- **Retention/tests/docs:** resolved local `sync_conflicts` older than 90 days are pruned; supplier-cache, outbox-reference, V18 backfill, retention and file-cache cases added; data-model and sync docs updated.

### 27 Nov performance review — printing and print agent — 2026-11-27
- **Printer raster:** opaque grayscale RGBA (including pure black/white) and pure black/white gray thresholds pack directly; `packMono` dithers in place and packs as it goes; the ESC/POS buffer is pre-sized to 64 KiB in image mode and `GS v 0` bands are written straight into it. Byte output is unchanged (goldens pass).
- **Logo:** packed logo bytes are cached by pixel hash and dot width (bounded map), so a repeat receipt no longer re-scales or re-dithers the shop logo.
- **Printer core:** `DATE_FORMATTERS` is capped at 100 zones, sale/quotation bundle lines are grouped once in a `Map`, and ASCII `wrapText`/clip/sanitize paths no longer build per-character arrays. Output is identical.
- **POS transport:** Web Serial writes in 4096-byte chunks under the existing payload deadline instead of one call, so a wedged port can be aborted between chunks (L14).
- **Print agent:** GDI image printing drops the decoded image and encoded PNG once the RGBA composite exists; health/printers serve the last known queue list when a slow enumeration outlives the caller's deadline; CUPS runs `lpstat -d`/`-v` concurrently; blocking Win32 spooler/GDI calls are bracketed by context checks and abort when they return late (no syscall-cancellation claim). Job status polls are singleflighted and cached for 200 ms, base64 decoding picks one alphabet, and the validated PNG dimensions are passed to the backend instead of decoding the header twice. Protocol stays 1; no release tag bump.
- **Docs:** D-309; docs 06/14 updated with the new raster/health/context behaviour.

### 27 Nov whole-codebase review recheck remediation — 2026-11-27
- **Schema/D1:** migration `0037_quote_indexes.sql` drops the six quotation indexes that no server query used (D-231; `quotation_lines_quote` was redundant with the quote/line unique key). `0038_quote_guards.sql` adds import-path triggers for `round_total_to` and quotation bundle shape (complete metadata, discount group/bound, no self/standalone bundle, tenant-scoped `bundle_id`). Both are index/trigger-only, so `SCHEMA_VERSION` and `CLIENT_SCHEMA_VERSION` stay 10.
- **Dexie V17:** `quotations.quote_no` is unique, `[device_id+quote_seq]` serves restore/recovery numbering, and the unused `quotations.customer_id`/`quotation_lines.product_id` indexes are dropped.
- **Exports:** JSON tenant backups/restores keep the server-only `products.bundle_since` (`EXPORT_JSON_SERVER_COLUMNS`); CSV and till sync still hide it. A restore no longer re-dates a converted bundle and misreads its historical simple-product sale line.
- **Quotations server/POS:** quote terminal-state checks, header/line grouping and restore recovery are hardened; `saveQuote` records quote `override` audit rows and the Worker enforces `sale.discount`, `max_discount_bp` and `catalog.edit` on quote writes/edits. Restore recovery re-sends a quote header with all its lines and sequences terminal transitions after the converted sale.
- **Tests/tooling/docs:** seeded perf shops wipe quotation tables; the migration backfill suite runs through every migration and checks the schema marker/last quote sequence; quotation isolation adds cross-tenant customer/product/sale references and A-only edit/cancel cases; a converted quotation is purged child-first; a Playwright offline create/edit/reload/convert/reconnect journey covers quotations; `salesWorker`/`SalesList` fallback, unused i18n-key audit, owner-guide quotations, and print-agent release tag/Inno pinning are covered. The docs now match schema 10, the v1.2 milestone and the quotation decisions.

### Quotations v1.2 (PRs #117–#119) — 26 Nov 2026
- **Quotations:** new synced master tables `quotations`/`quotation_lines` (D-305), `QTN-<device_code>-<seq>` numbering with a separate `quote_seq`/`devices.last_quote_seq`, schema 10 and Dexie V16. Quotes never move stock, payments, ledger entries or day closes.
- **Sell and list:** `Save quote`/edit/duplicate/convert in the normal Sell cart, `Bills | Quotations` tabs, `/quotations` and `/quotations/:id`, validity/expiry, bundle component snapshots, converted-sale links, print/share/PDF and CSV export.
- **Safety:** quotes sync through push/pull/snapshot/export/restore with a schema-9 client gate; terminal `converted`/`cancelled` quotes stay immutable, a second offline conversion keeps both real sales in audit, and restore recovery preserves quote headers and lines as one document.
- **Remediation:** PR #118 shares the Sales date filter with Bills; PR #119 opens bill/quotation links in read-only peeks; the 27 Nov recheck fixes the quotation state-machine, receipt/share, UI permission and offline findings.

### 25 Nov whole-codebase review remediation — 2026-11-25
- **Server:** the costed-delivery `avg_cost` side effect now publishes the final `change_log` row; replayed ledger inserts cannot bypass cost/party guards; one payment has one ledger row; bundle recipe changes respect `changed_fields` and stored soft deletes; `last_seen_at` advances only after a completed pull; `files/gc` resumes with a cursor; replayed sales cannot poison `last_invoice_seq`; bundle-component reissues cannot bypass the price floor; narrowed promise/branch/bundle-item updates are accepted; prune and tenant-scope parsers are corrected.
- **Schema:** migration `0035` adds server-only `products.bundle_since` and `devices.last_report_at`, hardens the bundle sale-line import guard, and drops the redundant `bundle_items_lookup` index. `SCHEMA_VERSION` and `CLIENT_SCHEMA_VERSION` are now 9 (wire-compatible; `MIN_CLIENT_SCHEMA` stays 1).
- **POS:** serialized sales worker with full-day page totals and a main-thread fallback; warm catalogue invalidation and cost-method-aware prewarm; monotonic report/sales versions over all report-read tables; fractional-stock CSV guard; sale abort on a mid-payment cost change; peek permission/bundle-receipt fixes; reconnect-safe update checks.
- **Printing:** CUPS returns `[]` for zero printers, Cancel marks a pre-spool job before unlocking, the wizard exposes download links/“Check again” for an outdated agent, `printerConnected` requires a paired agent, raster/preview honour `LaidText.cells`, and Windows/agent status hardening.
- **Tooling/docs:** masked SQL arity check, backfill through `0035`, dynamic i18n prefix checks, strict backup ULID keys, `D-302` correction, D-304, API/ops docs.

### Reference peeks — 23 Nov 2026
- Record-to-record links open a read-only peek (`?peek=`), with contextual back navigation, focus restoration and scroll/filter retention (D-296). This entry replaces the missing PR #109 changelog note.

### 24 Nov performance-review batch — 25 Nov 2026
- **Bundle/PWA:** Excel/CSV/QR libraries moved out of the initial vendor chunk (initial JS 252.7 KB gz); Noto Naskh is runtime-cached on first Urdu use instead of precached.
- **Sales:** the range is loaded/filtered in a worker; the page receives one page plus summary and splits a busy day inside the page.
- **Sell:** the lock screen prewarms the catalogue, stock levels and sold map and prefetches the Sell chunk.
- **Reports:** the worker caches the base bundle per range/device/data version, computes slow movers separately and caps their concurrency.
- **Sync:** visible empty polls back off to 5 min, hidden polls use 5 min, and writes/visibility/online/rows reset the interval.
- **Lists/indexes:** Expenses pages at 50 rows; migration `0033` adds non-partial bundle lookup indexes; `0034` was a no-op because `0021` already dropped `change_log_row` (corrected in `0035`).
- **Still open:** batch-level idempotency, production Worker CPU p99/snapshot limits, larger snapshot pages/R2 snapshot, Pay-sheet pre-mount, targeted stock-level patching and settle-loop shadow/rev writes.

### Update detection — 24 Nov 2026
- The till now checks `registration.update()` as soon as the page's service-worker registration is ready, before the hourly interval or a visibility change. A till reopened or reloaded after a deploy could otherwise sit on the old precached `index.html` for up to an hour (the hourly timer restarted with every app launch, and a reload cannot bypass the old worker), so the **Update** button appeared late or not at all (D-300).

### Offline routing fix — 24 Nov 2026
- The shop-request pages are `React.lazy` imports, so the precached router chunk no longer depends on `assets/public/*`; the bundle gate now fails any precached chunk that statically imports a non-precached one. Fixes every section failing with `Failed to fetch dynamically imported module: …/app-routes-….js` when that online-only file could not be fetched (D-299).

### Customers label — 24 Nov 2026
- The udhaar section is now **Customers** in English/Roman Urdu and **گاہک** in Urdu, with the English subtitle “Credit, balances and reminders” (Urdu/Roman Urdu keep the udhaar wording). The route `/udhaar`, keys, `payment.receive` gate, payment method, receipts, reports and balance rules are unchanged (D-298).

### Performance-review cleanup — 24 Nov 2026
- **D1/Worker:** `lastClose` uses a per-device correlated lookup instead of a full-history `GROUP BY`; `last_seen_at` is written every 15 min; `GET /api/files/*` returns R2 `304`, `PUT` checks the product before buffering, and GC caps one run at 10,000 objects.
- **POS data/sync:** Dexie V15 drops `outbox.created_at`; the print queue claims with `[status+created_at]`; a capped pull no longer stamps `last_pull_at`; failed print jobs are pruned with done jobs; stock count reuses its stock-level read; `firstBusinessDay`, supplier last-delivery and slow-mover void ids are cached; `checkCaches` samples primary keys; stock-check/repair group lookups are indexed once per transaction.
- **POS UI:** PriceCheck and global search are lazy chunks (initial JS 282.1 KB gz); the `/` hotkey stays in a tiny gate; statements memoize mapped rows; recipe/delivery/return pickers precompute search keys.
- **Gates:** Playwright now measures search, scan→line, Pay and Done at 4× CPU; the bundle gate warns at 285 KB and fails at 290 KB.

### Whole-codebase review remediation — 23 Nov 2026
- **Database:** migration `0032` makes the bundle recipe INSERT guards ignore soft-deleted history, stops `cost_changed_at` from blocking a zero-movement simple product's conversion to a bundle, and adds import-path guards for bundle sale lines, partial bundle metadata and expense reversals.
- **Core/i18n:** `parseMoneyToPaisa` strips `PKR.`/`Rs.` before the whitespace (no more 100× undercharge) and rejects double dots; Urdu/Roman-Urdu `owes`/`change`/`subtotal`, backup hint and grammar are corrected; the `bundle_change` audit action has a label and keys; Urdu numeric ranges are LRI/PDI-isolated and checked; area catalogs fall back to English and cross-area duplicates fail; ULID `Z` bias, NBSP stripping and the bare `/bikri` header rule are fixed; the Dexie type/export reference V14.
- **Worker sync:** replayed ledger ops no longer poison a day close and a mixed insert+upsert replay is accepted; a `last_cost` upsert cannot smuggle a bundle price; inclusive-tax bills with a large bill discount are re-allocated like `computeCart`; a lost guard singleton stops the round; intra-push expenses/reversals/voids/purchase-line lookups, soft-delete resurrection, prune watermarks/cursor/deleting tenants, the double `products.rev` bump, the `last_cost` cost overlay and `last_seen_at` freshness are fixed; a reissue keeps an unchanged line price; snapshot reads flush to usage; the 200-op test gates on D1 calls rather than wall clock.
- **POS data/sell:** the push restore point uses the pre-edit shadow and discards a never-synced `rev: 0` row; every sale checks the current catalogue price (held bills and reissues included); past-day voids require an owner before the permission gate and verify the approver; push/pull/snapshot/restore share one per-tenant Web Lock; import text caps, bundle refund restock uniformity, trimmed line notes and soft-deleted supplier links; fractional quantities on whole units are refused; refund row selection survives an empty draft; a single owner can approve `udhaar.hard_limit` and an attributed cashier sale; BillDetail submit guards, formatted quantities and `sale.create` gating.
- **POS UI/admin:** a reload on setup step 3/4 can no longer save an empty PIN; delivery links and `?delivery=` require `purchase.create`/`cost.view`, bill links use `billVisible`; report supplier-return credit/difference need `cost.view` and day-close expected figures need `dayclose.view_expected`; fractional bundle/delivery quantities can be typed and invalid drafts stay visible; Prices apply unlocks; the fractional-stock guard runs on save and track-stock toggles; PriceCheck and the short-stock badge use bundle cost / formatted quantity; enrol cancellation, phone validation, submit guards, restore maintenance, home attention, refresh errors, NTN/STRN caps, CSV privacy, owner permission display, trailing slashes, owner-signin guards and the listed polish.
- **Printing:** print agent 0.1.9 paginates GDI receipts as per-band top-down DIBs, drops the unsupported `cancel --`, limits CORS to `/v1`, fixes the job-state races, removes pairing config on uninstall, logs startup errors, composites PNGs over white and makes archives reproducible. The POS serializes WebUSB/Web Serial sends, recovers pairing after cancel/reload, requires a loopback agent URL and a 0.1.9 protocol, keeps HTML pair/item columns in Urdu, honours statement toggles, formats quantities and labels, and clamps baud/returns a boolean cancel.
- **Tests/tooling/docs:** the 0013–0031 backfills run against a populated schema; the tooling introspects SQLite; isolation adds A-only sale/staff/supplier/purchase-line, every suspended device endpoint and every tenant table; the docs/data-model and screen CSV/AC drift is corrected; the perf seed uses the canonical `refund` action.

### Final review residuals — 22 Nov 2026
- Dexie V14 drops the unused standalone `sale_lines.bundle_id` index and adds `outbox.tx_id`; `discardFailed` now reads one rejected transaction instead of the whole queue.
- Sales, Expenses and Reports wait for the shop timezone before seeding saved date filters; the shared timezone hook reports readiness without changing hook order.
- Snapshot pages charge D1's real `rows_read`; a test-only `x-bikri-d1-calls` / `x-bikri-apply-ms` header gives the 200-op gate a call and internal-apply guard alongside the wall-clock proxy.
- Product unit changes round fractional opening/minimum, refuse an integer unit while tracked stock is fractional, and never clamp a missing bundle component to `pc`; ReadOnlyError shows the read-only toast in the remaining day-close/expense/supplier/customer dialogs; label/print/download promises are caught.
- `loadAreaCatalog` is a static import (it was already in the initial graph) and the delivery CSV loads with the other delivery exports; the bundle test drops its duplicate price assertion.

### Print agent 0.1.8 — 22 Nov 2026
- Windows GDI driver mode paginates receipts taller than `VERTRES`; Linux/macOS archives include the uninstallers. Wizard links, Inno version and the build fallback move to 0.1.8.

### Review residual fixes — 22 Nov 2026
- Home recomputes recent bills when the device branch resolves; Restore discards a ZIP that finishes inflating after a newer pick; device admin actions share a synchronous busy guard; Sync Now/Retry have rejection handlers.
- Printer wizard gates the test-print drawer kick by `drawer.open`, read-only/support and the saved setting; palette privacy has success/error toasts; expense/cash/category/backdate/price/suggested/import submits use the synchronous submit guard, and Expense Save requires `expense.create`; settings persistence promises are caught.
- Label preview shows the shop name, localized name, price and human-readable barcode; Urdu activity uses the Settings term; the ledger credit total is safe-integer checked; a rejected tracked-cost edit no longer leaves an orphan photo blob.
- Raster text is sized from the laid-out column count, Windows GDI splits tall receipts into VERTRES page bands, and the Linux/macOS archives now ship the uninstallers. Docs rate-limit bindings match `wrangler.jsonc`.

### Tests, CI, tooling and docs — 22 Nov 2026 review recheck
- Journey 20 now proves the `410 SNAPSHOT_REQUIRED` and snapshot hydration with a second till, asserts the raised floor/cursor, and restores from a point captured before an offline sale; the local-D1 selector ignores `metadata.sqlite`.
- Journey 23 covers two pre-read-only offline sales, a blocked `/sell` deep link, and readable Sales/Reports/Activity/Export; bundle tests cover the amber short-stock warning, stock return after refunds, recipe edit + historical reprint, and real `systemPrint`; the tenant test calls `getDb()`.
- The isolation suite adds `/admin/tenants/:id/owners`, import `tenant_id` rejection, enrolment-branch/devices/files HTTP scoping, 404 body equality, `enrolled_by` omission, and schema/static checks for `tenant_usage`, `change_log_watermarks` and `platform/*`.
- The Worker suite adds 201-op/1 MB push boundaries, the 200-op wall-clock guard, backup download traversal rejection, and a 90% line coverage gate; `newId()` initialises its PRNG lazily so coverage instrumentation cannot crash it.
- Docs and tooling: CSP/version/migration-order checks, SQL arity checks, package README links, string-masked migration DDL, comment-stripped table generation, seeded `branch_device_codes`, no overwritten `cost_changed_at`, backup upload failure on a missing file, and CI timeout/race/concurrency/printf hardening.

### Printing and print agent 0.1.7 — 22 Nov 2026 review recheck
- The Windows portable installer no longer wipes `HKCU\...\Run` and waits for the old process before copying; RAW fallback recognises `ERROR_INVALID_DATATYPE (1804)`.
- Web Serial abort is bounded; jobs never overwrite terminal state and only terminal jobs are evicted; `crash.log` is capped and config saves fsync before rename.
- 80 mm Urdu sale/refund column headers no longer re-wrap; ASCII Urdu-raster lines use the monospace face; credit statements stay ASCII; wrapped lines keep their leading indent and an overflowed item no longer repeats its price detail; CUPS uses the PNG width for ppi/media; Windows GDI scales asymmetric DPI and resets the brush origin.
- Label printing has a font timeout and awaits the print dialog; the preview filters by barcode and shows name/price; refund receipts print the configured QR; supplier-return quantities use the shared formatter; Linux/macOS uninstallers and ARM macOS download are present.

### POS UI and operator console — 22 Nov 2026 review recheck
- Fractional bundle quantities clamp correctly, `ProductForm` computes on-hand after the draft loads, and Reports shows the product unit for minimum stock.
- Restore validates every row before the purge, ignores stale file picks, and resets the Restore tab after maintenance ends.
- Whole-bill bundle refunds keep the restock checkbox; Home recomputes all attention items and scopes recent bills; global search gates customers by `payment.receive`.
- Price Check hides Add product in read-only mode, guards late lookups and toasts failed cart adds; Home gates reports/backup/sell links and attention destinations.
- Inline price commits once and restores on empty blur; owner sign-in ignores closed responses; sync file removal/acknowledge obey owner/read-only; wizard test prints do not open the drawer and USB/serial controls follow browser support.
- Restore/Sales deep links, expense date validation, item counts, cart arrow order, command palette dialogs/privacy, supplier-return zero lines, PromiseDialog timezone guards, category RTL input, label printing in read-only, report keys/deltas/peak, clipboard/plural/category filters and Price Check keys are fixed.
### POS data and sync — 22 Nov 2026 review recheck
- A delivery with `updatePrice` now verifies `catalog.edit` in the repository; the Worker accepts the costed delivery and the price change.
- Outbox coalescing is limited to one transaction and actor, so a delivery/recipe companion can no longer be split from its product edit.
- Earlier-day voids and reissues now require an owner approval on the till, matching the Worker; the reissue override is bound to the owner.
- `discardFailed` keeps a newer pulled row instead of restoring a stale shadow; pull merge clears the consumed shadow.
- Restore recovery drops no-op master ops, advances `base_rev`, keeps a bundle product with its recipe, strips a costed product's old `last_cost`, and gives each unit its own transaction.
- Sync engine coalesces push+pull into a full run; read-only includes support devices; file uploads use a tenant-scoped cross-tab lock; stock count awaits the draft chain; import preview rejects a SKU owned by a soft-deleted product; day-close boundaries and support/upload counts are aligned.

### Worker API and sync — 22 Nov 2026 review recheck
- Push planning advances `look.current` between transactions and bisects a lost `guardAssert`, so editing then deleting the same row in one push no longer wedges the till; D1 singleton failures stop the round and re-plan from committed state.
- Rejected transactions no longer leak their customer/supplier/sale/refund lookups into later transactions; payments and ledger rows still require an applied or same-transaction party, while FK-backed sales/purchases may reference a party created later in the push.
- A soft delete through `customers`/`suppliers` upsert now enforces the zero-balance rule; duplicate ledger inserts guard their side effects; a reissue validates a changed bundle price/recipe instead of rejecting every edit or bypassing checks.
- Support expiry re-checks the deadline in SQL and only audits when devices were revoked; device edits/revokes use optimistic guards; owner PIN reset is one atomic batch; malformed Access JWTs return 401 instead of 500; shop requests mask emails and cannot overwrite `failed`.
- `last_cost` guards use the effective `track_stock` write list; `void_return` deduplicates same-transaction sale lines; malformed day closes no longer poison the lookup window; purchase stock repair uses BigInt; partial staff PIN writes are rejected; read-only/support pull reads flush in coarse batches.

### Core and DB — 22 Nov 2026 review recheck
- `formatQtyFromMilli()` formats fractional values for integer units instead of throwing, so a `kg` sale no longer crashes Sale Complete, Sales History, Reports or Product Edit; `parseQtyToMilli()` still rejects fractional `pc` input.
- Migration `0030` now splits its 24-pair `json_object` into a 16-pair `json_object` plus `json_insert` (D1's 32-argument limit), and migration `0031` applies the corrected cost repair and bundle triggers to shops that already recorded `0030`. The `json_insert` paths include their `$.` prefix; the first deploy attempt failed with `bad JSON path` and was rolled back before the Worker deploy.
- The `0031` repair publishes the `0024` `avg_cost` rows that `0030`'s `avg_cost = 0` predicate missed; the bundle movement trigger now checks `simple -> bundle` and existing movements, and `bundle_items` gets parent-kind, resurrection and `deleted_at` guards.
- `roundCashRefund(..., 'none', cap)` returns the remaining paid amount instead of a rupee-floored amount; quantity/percent/money parsers accept `.5`, `٪` and non-breaking spaces; allocation and money helpers validate safe integers and non-negative values.
- `roman-ur` plural lookups use English one/other rules even on an Arabic/Russian host locale; i18n checking rejects malformed braces in every locale; Urdu/Roman Urdu till, settings and bundle-missing strings are corrected.
- `check-migrations-safe` rejects SQL function calls above 32 arguments; the Dexie schema docs now include V13, the V11 `created_at` indexes and the `initial_sync_pending`/`pull_errors` keys.

### Review leftovers — 22 Nov 2026
- Snapshot start no longer carries the dead per-table `COUNT(*)` branch; all callers already used row-based progress.
- The read-only cutoff docs now state that a push records `read_only_seen_at` even when it ends in 403, so a later `/me` or pull cannot widen the grace window.
- Test honesty: the enrolment eviction test proves the kept bucket still blocks and the evicted one restarts, the expense-override test targets the expense it approves, the row-JSON test counts SQL arguments and executes the sales expression, and the public-request rate limiter is exercised.

### Print agent 0.1.6 — 22 Nov 2026 review
- Release `print-agent-v0.1.6` with the Windows GUI log fan-out, `GetDefaultPrinterW` length query, CUPS natural scaling/ppi/media, GDI DPI scaling and Web Serial cleanup fixes, plus the job-state, installer and raster hardening from the review.
- The wizard download links, Inno installer version and build fallback move to 0.1.6. The HTTP protocol stays 1, so an older agent keeps working until the shop updates.

### POS sync and data remediation — 22 Nov 2026 review
- A pulled `sale_voids` row that loses its offline race with another till now removes the whole losing local void transaction (void, reversal payments, ledger, movements, audits and their outbox ops) before the server's void is written, on both incremental pull and snapshot, and the caches are rebuilt.
- Restore recovery groups a void & reissue under its replacement sale, so a 200-op chunk boundary can no longer split the reissue into two rejected transactions.
- `closeDay` clamps `period_end`/`created_at`/`business_date` after a backward clock correction instead of writing an unclosable period.
- Enrolment persists `initial_sync_pending` until the first snapshot completes; the app gate stays on the enrol screen and `SyncEngine.start` refuses to run while it is set, so a reload resumes the download instead of starting a competing engine.
- `receivePayment` reads the acting staff row and only refreshes promises when it may `party.edit`, so a `payment.receive`-only role no longer has its payment rejected.
- Push settlement never lowers a newer revision applied from a pull shadow, and transport/unanswered resets only release the claim token they own.
- A coalesced master edit now notifies `onLocalWrite` even though it queues no new op, so search and Price Check refresh immediately and the push still starts.
- The sync engine coalesces follow-ups into one pending run, preserves the read-only `learned_at` age, records the fallback pull's last-sync/clock skew and skips file uploads while the shop is known read-only.
- Backdated bundle component lines no longer require a `catalog.edit` approval, and an unnecessary approval for a full-price bundle is not audited.
- Stock count cancels its debounced draft before finishing and stamps every draft save, so a second tab's discard is noticed instead of resurrected; the applied set stays with the committed chunks.
- Search ignores soft-deleted barcodes; the till's staff role falls back to cashier (not owner) before the live query resolves; export session writes tolerate a full/blocked `sessionStorage`; a rejected `caches.open` is retried instead of cached forever.
- Supplier returns verify the remaining delivered quantity before writing, slow movers read every void (not just 30 days), `refund_lines` ops carry only server columns, product photos are cached after the read-only guard, and an unchanged shop settings save writes no audit row.

### Review remediation — 22 Nov 2026
- `bikri-export` strips till-only columns (`refund_lines.business_date`) and the operator restore also strips them defensively, so a till backup restores after the live purge.
- Dexie V13 repairs refund lines that were pulled or replayed without `business_date`; the pull derives the date from refunds on the same page and restore replay reattaches it from the parent refund.
- A batch with several ledger rows for one party recomputes that party's balance once instead of counting later siblings twice.
- Migration `0030` republishes the `0024` `avg_cost` repair through `change_log`, advances `cost_changed_at` only for costed receipts, rejects negative movement costs, and adds database backstops for bundle recipes, bundle stock movements, bundle discounts and watermarks.
- The restore ZIP grows its inflate buffer with the real output, caps the total archive, skips CSV entries, rejects duplicate manifest tables and keeps one active restore per tenant.

### P3 polish — 21 Nov 2026 review
- `tenantDb` hoists its alias-keyword set and FIFO-evicts one verified statement at a time instead of clearing all 1,000; the enrolment limiter evicts by Map insertion order (refreshed on each failure) instead of sorting 10,000 buckets; imported HMAC keys are cached per secret.
- Server exports page by their signed `export_id` without re-reading the owner row and session on every 500-row page. Owner sign-in, device edit and device revoke now write their update, change-log row and audit row in one `onlyIfChanged` batch instead of two.
- Operator formatters cache `Intl.NumberFormat`/`Intl.DateTimeFormat` per language; supplier returns reuse `businessDate()`; the lock screen ticks once per second only while a lockout counts down (30 s otherwise) and auto-lock reschedules at most once per second.
- Product detail reads the shop row once for time zone, cost method and money format; the day-close footer uses an opaque surface with a shadow instead of `backdrop-blur`.
- The report worker keeps one Dexie connection per tenant, batching uses one `TextEncoder`, price check reuses the normalized search cache, and supplier returns read only the last 180 days through `[supplier_id+created_at]` with `anyOf` chunking.
- Migration `0024` carries a historical note that its one-time `NOT EXISTS` scan ran after the index was dropped; new backfills must keep an index or page by id.

### Build, core, printer and agent polish — 21 Nov 2026 review
- Web workers are emitted as ES modules, so the sheet parser's dynamic imports (Papaparse, read-excel-file) load only when an import runs instead of being bundled into one classic worker.
- The online-only public shop-request catalogs move to `assets/public/` and leave the PWA precache; the operator console stays under `assets/admin/`.
- `can()` fast-paths empty permission overrides and caches the last parsed JSON; `businessDate` uses the `en-CA` formatter directly; receipt dates fill their parts in one pass.
- `allocate(0, …)` skips the BigInt split, `mulDivRound` fast-paths exact safe products, `opRow` uses precomputed column sets, printer clipping segments Urdu strings once, `ByteBuf` grows a single buffer and Code 128 reads pattern digits without allocating.
- USB jobs share one deadline across open/claim/chunks; serial writes scale the timeout with the payload and baud rate; system print caches the extracted `@font-face` CSS; `isPinTaken` hashes candidates in parallel; top-bar search caches normalized product/customer/invoice keys.
- The print agent rotates `agent.log` while running (5 MB, one previous file), drops the base64 payload reference after decoding and sweeps expired rate-limit buckets.

### UI cost and responsiveness — 21 Nov 2026 review
- Cart and bundle quantity inputs now commit after a 200 ms pause or on blur/Enter instead of writing Dexie on every digit, so a typed quantity is one cart write.
- Closed dialogs stop their live queries (held bills, backdate staff, expense categories/zone, approvals, receive-payment zone, delivery detail) until opened.
- `ProductList`, `ProductForm`, `PricesPage` and `StockCount` read only category rows (`listCategoryOptions`), not all 5,000 products; `ProductForm` also skips the stock-level/bundle catalogue read for simple products, tracks dirty state without `JSON.stringify`, and revokes the photo Object URL.
- `MoneyText` only subscribes to translation in privacy mode; `ScrollStrip` reads direction once per language instead of every scroll frame; `ProductDetail` and the operator Tenants list render one responsive layout instead of two.
- Statement rows reuse their formatted date and customer/supplier searches use precomputed name/phone keys and one collator.
- PDF/PNG modules for statements, deliveries and reports load on click instead of in the first bundle.

### Client write path — 21 Nov 2026 review
- Dexie V12 drops unused indexes (including three prefix indexes covered by a compound one) and adds `file_queue.[status+created_at]` and `sale_voids.business_date`; retention now reads primary keys instead of every failed blob/done job.
- Push settlement bulk-loads the claimed rows, deletes applied ops in one `bulkDelete`, writes rejected/pending rows in one `bulkPut`, and skips `pull_shadow` work for ledger inserts. `discardFailed` reads the outbox once, narrows its lock to the action's tables and bulk-deletes ledger rows.
- Refund, purchase and stock-count actions use `insertMany`/bulk reads: refund lines, movements and audits, purchase lines/movements/price audits, and count movements; `finishCount` reads products and stock levels for the whole chunk instead of 90 history scans.
- File cache reopens `CacheStorage` once per storage object, prunes failed uploads by primary key, and `checkCaches` samples movements and levels in one read transaction so a concurrent sale cannot trigger a false rebuild.

### D1 write/read capacity — 21 Nov 2026 review
- Migration `0029` drops four unused indexes (`products_kind`, `purchases_supplier`, `supplier_returns_supplier`, `audit_log_time`), narrows `ledger_source` to refund rows and `payments_sale` to void rows, makes `stock_movements_ref` and `ledger_party` covering, and replaces the per-row `change_log_prune` index with a per-tenant daily `change_log_watermarks` table.
- The nightly prune records each tenant's daily `MAX(seq)` and reads its cutoff watermark; the first run after deploy derives the mark once. This removes the 9 D1 writes/bill the old prune index charged and the per-tenant `MAX(seq)` scans.
- A push updates `devices.last_invoice_seq` once with `MAX(...)` instead of once per sale, sale-status recomputation no longer joins `refunds`, and only void reversals are looked up by `sale_id` (normal sale/refund payments use their own ids).
- Operator export pages no longer run 29 `COUNT(*)` scans (`counts=false`), matching the till and owner exports.

### Remaining P1 performance batch — 21 Nov 2026 review
- Sales history reads failed print jobs from the status index and refunds from the range start; the chase list uses the party-balance cache's new `last_payment_at` instead of scanning payments. Bundle detail reads only its 14-day `[bundle_id+business_date]` lines and its own component stock; restore recovery bounds parent rows by `created_at` and reads child lines only for recovered parents.
- Hidden master lists and the Settings nav no longer mount below 1280 px; Chase, Reports, Customers, Suppliers and Activity render bounded pages instead of unbounded/infinite-scroll DOM.
- The shell computes staff, read-only and the shop time zone once, runs the print queue in a null leaf, rebinds its global keydown once, and reads `shopTimeZone` from its own module (initial JS 284.6 → 279.4 KB gz).
- The pre-paint theme is inline under a CSP `sha256` hash with a language-aware font preload; Noto Naskh switched to the variable face (precache 941.0 → 874.4 KB gz). Raster text thresholds straight from the source, canvas line bitmaps are reused, and drawer-only/ASCII print jobs skip fonts and the logo. The agent poll starts at 100 ms and driver mode uses async `canvasBlob`.
- `oldestUnpaidAt` is O(N), the bundle gate reads the exact locale preload map, the D1 measurement has an upper bound, and a 4× CPU keystroke guard runs in Playwright.

### Sale and catalogue hot path — 21 Nov 2026 review
- `completeSale` now opens a per-bill Dexie scope: base stores plus only what the bill writes (`udhaar`, tracked movements, payments, audits, or a reissue). `products`, `shop` and `staff` stay read-only, and `products` is no longer reported to local-write listeners on every sale.
- Sale lines, stock movements, payments and audit rows are written with one `bulkAdd` and one outbox `bulkAdd` each through `Writer.insertMany`; stock movements update `stock_levels` in one batched pass instead of two requests per line.
- `useCatalogueRows` sorts once in Sell order and patches only the products whose level changed plus the bundles whose recipe uses them, so a shop with any bundle no longer rebuilds 5,000 rows and haystacks after every bill.
- Search cache invalidation is split: a sale/refund/void clears only the invoice fallback, not the 5k product/customer catalogue cache that every keystroke reads.

### Snapshot and enrolment throughput — 21 Nov 2026 review
- Snapshot pages no longer maintain `stock_levels`/`party_balances` row by row; the caches are rebuilt once when the download completes, removing hundreds of thousands of redundant cache writes (and their reads) from a large enrolment.
- `mergeRows` short-circuits an empty outbox instead of loading two empty arrays on every page, and a snapshot transaction locks only the tables it writes.
- The next snapshot page is fetched while the current page is written to IndexedDB, and `applyStatus` runs once per snapshot run instead of three `kv` reads per page.
- A restore recovery skips the snapshot-end cache rebuild and lets the recovered-outbox replay rebuild once, so `stock_movements` and `ledger_entries` are no longer scanned twice back to back.

### Reports, refund dates and export streaming — 21 Nov 2026 review
- `refund_lines` now carries a till-only `business_date` (Dexie V10), backfilled from each refund on upgrade and re-derived when a server row is merged. It is stripped from pushed ops and never stored in D1.
- `summary`, `soldByProduct`, `productDetail` and `reportBundle` read refund lines by date range instead of scanning the table once a busy window crosses 100/200 refunds; `reports.ts` `byIds` always uses chunked `bulkGet`, and statement pages keep their `sale_lines`/`purchase_lines` lookups bounded to the page.
- Device and server exports cache both `Intl.DateTimeFormat` instances per shop time zone and stream every device table in 5,000-row primary-key pages (server tables page by page) into Blob-backed zip entries, so a 440k-line table no longer needs one row array plus full JSON and CSV strings in memory at once.

### Sync and push D1 throughput — 21 Nov 2026 review
- The device-token lookup joins today's `tenant_usage` row, so pull, push, snapshot, `/me` and the shop export read the usage counters in the same D1 query instead of a second round trip.
- `GET /api/sync/pull` reads the `change_log` page and the tenant's prune floor in one batch and embeds SQLite's stored `row_json` directly (only old clients parse rows for the bundle gate); a poll is two D1 round trips instead of four.
- Push lookups read the `shop` rules in the same batch, query `products` once over the union of stock and sale ids, and plan each transaction group against a copy-on-write avg-cost overlay instead of cloning the whole map.

### Chunk consolidation and Sell responsiveness — 21 Nov 2026 review
- Rolldown `codeSplitting` groups vendor families, all `$initial` shell modules into `app-shared`, and lazy source areas into `app-<area>` chunks; the build drops from 225 to 48 JS chunks, 10 initial files and 7 `modulepreload` tags, with initial JS still under the 290 KB gz budget.
- Sell filters on `useDeferredValue`, memoizes the product grid/tile and cart panel with stable callbacks, computes the three cart-tab totals once per cart/money change, computes the hold label only while the dialog is open, and no longer recreates the two `ResizeObserver`s on every result-count change.
- `check-bundle-size.mjs` now caps total JS chunks (60), initial JS files (12), `modulepreload` tags (8) and sub-1 KB chunks (10).

### PWA delivery — 21 Nov 2026 review
- Workbox no longer appends `?__WB_REVISION__=…` to content-hashed `/assets/*` entries, so a first visit does not download the initial JS/CSS graph twice.
- `/bikri/workbox-*.js` is immutable, while `sw.js`, `manifest.webmanifest` and `theme-init.js` revalidate without the broad `no-transform`, so Cloudflare can compress them; HTML keeps the beacon guard.
- `check-bundle-size.mjs` now fails if a hashed asset’s precache entry keeps a non-null Workbox revision.

### Print agent 0.1.5 — 21 Nov 2026
- `agent.log` rotates at 5 MB while the agent runs (one previous file), instead of only when it starts; the rate limiter drops expired buckets and compacts retained slices; a job clears `req.Data` after base64 decoding so the encoded payload is collectable during printing.
- Wizard download links, the installer default and the build fallback move to `print-agent-v0.1.5`. The agent protocol stays 1, so 0.1.4 agents keep working until updated.

### Print agent 0.1.4 — 21 Nov 2026
- The Windows print agent enumerates printers natively with `EnumPrintersW`/`GetDefaultPrinterW` instead of spawning PowerShell/CIM every 10 s, CUPS enumeration is singleflighted with a stale fallback, the dead completed-job `lpstat` call is removed, synchronous prints return `done` without a spool id, and the GDI path uses a top-down DIB from the existing RGBA buffer.
- Wizard download links, the installer default and the build fallback move to `print-agent-v0.1.4`. The agent protocol stays 1, so 0.1.3 agents keep working until updated.

### Admin, prune and device-code budget hardening — 21 Nov 2026 review
- Migration `0028` adds the server-only `branch_device_codes` registry (backfilled once from devices, code history and existing invoice numbers), drops the `sales_branch_invoice` index and adds `tenant_usage_day`. Device enrolment now reads a handful of branch codes instead of every invoice number in the branch, and reserves the chosen code.
- Operator purge skips empty tables with one probe and returns `remaining` as 0/1 instead of running two 29-table `COUNT(*)` batches on every 5k chunk; the console shows a plain "Purge in progress" note and detects a stuck purge from `deleted`.
- Restore import is capped at 250 rows per call and writes no `change_log` rows (the follow-up `restore-epoch` forces every till to snapshot), removing the multi-million-write / hundreds-of-MB bloat on a large restore.
- The nightly prune now reads today's account `rows_written`, stops before 90,000, chunks `applied_ops` in 5,000-row batches, probes empty tables once before tenant deletion, and logs the actual writes. A delete that runs out of budget resumes the next night.

### Performance P0 batch — 21 Nov 2026 review
- Migration `0027` adds the partial `sales_replaces` index so restore purge and nightly tenant deletion no longer scan every bill for each deleted reissue; the API perf suite now deletes 2,000 of 20,000 reissued bills and gates the plan, rows read and elapsed time.
- Reports slow movers read a bounded 30-day `sale_lines` range plus one indexed reverse seek per remaining candidate instead of walking every stock movement ever written; the Products tab receives the list from the coalesced report-worker bundle, so it never runs on the counter's main thread. A 1,000-candidate/20,000-line perf test guards the budget.
- Stock count renders a windowed list (only rows near the viewport are mounted), loads the 5,000 products once per count instead of on every draft change, and debounces the whole-draft `kv` write by 350 ms with a flush on hide, unmount and Finish; taps update the screen immediately.
- Print agent: Windows printer enumeration uses `EnumPrintersW`/`GetDefaultPrinterW` (no PowerShell per refresh), CUPS enumeration is singleflighted and serves the last known list on a transient error, the dead completed-job `lpstat` call is gone, a synchronous print returns `done` immediately when there is no spool id, the GDI path uses a top-down DIB from the existing RGBA buffer, and CI runs `go test -race ./...`.

### Visual design review fixes — 20 Nov 2026
- Graphite overlays use a semantic dark scrim instead of the inverted `bg-text/40`, modal panels get a border, and the dark payment mix gives Credit a violet distinct from Card.
- Command Palette rows span the dialog with the selected-row ink and a Lock icon; the Shops 768 px table fade is no longer reversed, and phone strips fade only an edge with hidden content.
- Urdu times are bidi-isolated, the Product detail Urdu subtitle aligns with the title stack, and bundle names/components use the Latin face when needed; `bundle_count`/`bundle_sold` are pluralised in all three locales.
- Settings keeps its `h2` semantics at the `h1` scale, Display aligns with its header and gets 44 px checkbox rows; Home's read-only card is a neutral action surface so the shell banner is the only amber warning, and Run the till uses three columns.
- Desktop Sell actions return to the documented 48 px; bundle tiles use a shorter left label, component costs are labelled, and embedded Bill detail drops the duplicate Qty/On bill lines and trails More after quiet Print.
- Product detail/form loading, router pending, page-level Admin error `h1` (tab errors keep the page heading), Backups error/inline manifest-error states and StatCard sizes, responsive `HourlyChart` labels, textarea padding, semantic step circles, card-title weights, rail geometry, token pairings, touch targets, toast placement and owner email/phone bidi isolation are fixed. The Product detail Urdu subtitle is now isolated in a page-direction paragraph, and the Reports active tab scrolls only its strip.

### CI security, tooling and docs hygiene — 20 Nov 2026 review, PR 8
- `deploy.yml` no longer exposes `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` to `pnpm install` or `pnpm build`; both secrets are attached only to the four Cloudflare steps.
- PR CI now runs `tools/check-migrations-safe.mjs` before build, so destructive D1 DDL is rejected before merge.
- `print-agent-release.yml` is read-only workflow-wide with `contents: write` only on the release job, uses the same `upload-artifact` SHA as the other workflows, and all pinned action SHAs carry version comments.
- E2E declaration output moves from `e2e/dist/` to the ignored `e2e/.tsbuild/`, stale scratch specs are removed, and temp-spec patterns are ignored.
- `check-bundle-size.mjs` fails closed on empty/missing output and uses `BASE_PATH`; `brand/**` stays out of the offline precache.
- `docs/04-api.md` drops duplicate/phantom endpoints, adds `files/gc` and `OWNER_EMAIL_MISSING`, and updates the version/schema examples; `docs/decisions.md` gains the PR #54 entry (D-265), the print-agent release becomes D-266, and D-242 is back in numeric order.
- Architecture/testing/printing docs replace stale Drizzle references, show `APP_VERSION` 1.1.0 and the `print_agent` CI job, list the Print Agent connection and `kv.printer` fields, and fix stale e2e/seed paths.

### POS UI/UX, accessibility and operator polish — 20 Nov 2026 review, PR 7
- Day-close denomination counts are whole numbers (Urdu/Arabic-Indic digits supported, no float paisa), and a synchronous ref plus a stable close id prevent double-clicks creating two closes. `ConfirmDialog` also disables its confirm button on the first click.
- Reports falls back to the main thread when its Web Worker fails to load or crashes, instead of staying on the loading spinner; report CSV/PDF exports surface failures.
- The supplier delivery PNG/PDF clamps the invoice number, right-aligns refund columns inside the page, and shows returned quantities; a blocked `sessionStorage` write after a delivery no longer shows a false failure.
- Global search now uses Radix Dialog (focus trap and focus return), and `/`/`?` no longer open over an active dialog; command-palette write commands are hidden in read-only shops, its combobox ARIA is valid, and Enter remembers the command.
- Enter/Escape handlers ignore IME composition across the shell, search and command palette.
- `MoneyInput` drops stale drafts on external value changes and only suppresses the first focus mouseup, so the caret can be placed normally.
- Refund/label dialogs initialise their selections once per open, so a background sync cannot reset a mid-edit choice; the customer statement pre-opens the WhatsApp tab, hides the phone-only jump button, and guards "Sell to" in read-only shops.
- The phone More menu closes on outside tap/Escape, and its idle callback is cancelled on unmount.
- Hard-coded admin/report/payment strings moved to the three catalogs; percent fields use the new integer `parsePercentToBp`, and PIN/last-4 inputs normalise Urdu/Arabic-Indic digits.
- Accessibility: semantic buttons replace interactive `<li>`/`<tr>`, the refund reason input is labelled, disabled fields are skipped on modal autofocus, and the report/tenant tablists have roving focus with Arrow/Home/End keys (the payment method is a radiogroup).
- Refund, supplier payment/return, customer receipt, delivery and delivery-export actions have synchronous double-submit locks.
- Six product/stock routes are lazy-loaded, cutting initial JS from 278.2 KB to 256.5 KB gz.
- `check-bundle-size.mjs` imports `BASE_PATH`, fails on empty/missing output, and the service worker no longer precaches `brand/**`.

### POS printing, receipts and Urdu raster — 20 Nov 2026 review, PR 6
- Bundle receipt headers no longer multiply the component-net fallback by the bundle quantity, and a free bundle (`bundle_price = 0`) keeps its zero price.
- WhatsApp share text groups bundle components under one priced header; component allocation prices are no longer exposed.
- Control characters are replaced before `formatPair`/`formatColumnHeader`/`formatItemLines` can reach ESC/POS text mode; column layout requires at least 24 characters and truncation is grapheme-safe for Urdu and emoji.
- Web Serial closes and reopens when baud/flow settings change and aborts the writer and closes the port on timeout; WebUSB releases the interface and closes the device on timeout/error.
- Urdu raster lines keep their deliberate indentation and are constrained instead of clipped; centred Urdu stays centred in shared PNG/PDF images, and transparent logo pixels are blended over white.
- Day-close and supplier-return headers use the receipt-language `Tel:`/NTN/STRN labels; a missing printer config no longer queues a phantom Z-report; supplier-return reprints use fresh job ids; cancellation notices use the receipt language.
- System printing waits for `afterprint` (with a fallback) before removing the iframe; barcode labels wait for their fonts and remove the iframe promptly.
- The print-agent client allows 35 s for job submission (the agent allows 30 s) and the wizard rejects an agent whose protocol is not 1; the download tag moves to `print-agent-v0.1.3`.

### Go print agent security and release — 20 Nov 2026 review, PR 5
- The CUPS backend forces the C locale, validates job and queue ids, uses `--` before file/argument operands, and never falls back to a client job id as a cancel target (which could have run `cancel -a`).
- A failed printer enumeration now fails the job closed instead of passing an unvalidated queue name to `lp`; job ids are limited to `[A-Za-z0-9._-]` and printer names reject leading dashes/control characters.
- The Windows GDI path checks the PNG header before decoding (bounded dimensions/pixels), treats every `<= 0` GDI result as failure with `AbortDoc`, and retries partial `WritePrinter` writes; UTF-16 conversion and buffer lifetimes are checked.
- The local unpair form uses a per-process CSRF nonce plus loopback `Origin`/`Sec-Fetch-Site` checks; the `:5173` development origins are removed from saved configs and available only through `--allow-origin`.
- Rate limits cover pairing, jobs and diagnostics; print jobs are serialised per queue and the in-memory job map is capped at 100.
- The agent sets HTTP read/write timeouts, waits for the server goroutine on shutdown, and gives status/cancel requests 5-second contexts.
- Linux, macOS and Windows installers handle special `$HOME` paths, restart upgraded agents, use the modern `launchctl` commands, avoid world-writable logs, remove the config on uninstall, and restart the agent after a silent upgrade.
- The release workflow adds the Windows installer to `SHA256SUMS`.

### POS offline sync and locks — 20 Nov 2026 review, PR 4
- A pulled server row parked while a local op was pending is now applied when that op settles as `applied`/`conflict_merged`, instead of being deleted with the cursor already past it.
- Inside the exclusive push Web Lock every orphaned `sending` claim is reclaimed; without Web Locks a fresh claim stops the push instead of letting newer ops leapfrog it.
- Pull, snapshot and restore recovery share a per-tenant Web Lock, and restore recovery re-checks the restore epoch before clearing tables.
- Enrolment stores `shop_setup_completed`; an interrupted first download waits/resumes instead of showing Setup Wizard, and a missing device token returns to enrolment.
- Auto-lock checks wall-clock idle time on visibility/focus and reads timeout changes live.
- File uploads rethrow auth/schema/suspension failures and honour `Retry-After`.
- Repository idempotency checks repeat inside `writeAction`; deliveries and supplier returns reject bundles/soft-deleted products.
- Day close and expected cash keep the latest close when a backwards clock correction leaves it after `now`.

### Core money, permissions and i18n — 20 Nov 2026 review, PR 3
- `parseMoneyToPaisa('Rs. 50')` now returns 5,000 paisa (Rs 50), not 50 paisa; `PKR 250`, `Rs. 100` and `−Rs. 500` are covered.
- Inclusive tax falls back to the post-bill-discount bases when a large bill discount would otherwise make `line.revenue` negative.
- `priceBundle` uses BigInt recipe weights and a guarded scaled `ceilDiv`, so `q_i × cost_i` and `net × 1000` cannot overflow the JS safe-integer range; bundle price/refund property tests added.
- `isPinVerifierValid` requires canonical base64 with exactly a 16-byte salt and 32-byte hash.
- Unknown roles fail closed, the owner cannot be locked out by `permissions_json`, and overrides use `Object.hasOwn`.
- Urdu admin paths/status values are LTR-isolated, the stock transition arrow is consistent, and the missing support-access sentence is in both Urdu terms catalogs.
- The CSP gains `form-action 'self'; object-src 'none'`, and `/bikri/brand/*` gets the stable-asset cache policy.
- Dexie tests cover V6→V9 and V7→V9 upgrades; `DEXIE_SCHEMA_V9` and `CartReissue` are exported, and the V7 backfill streams sales instead of loading them all.

### Operator restore and export integrity — 20 Nov 2026 review, PR 2
- The restore ZIP reader pipes decompression concurrently instead of awaiting `writer.write()` before the readable side, and caps each inflated entry at 64 MiB so a crafted archive cannot hang or exhaust the browser.
- `RestoreTab` aborts its async loop on unmount, and the restore/export pagination guards now raise a visible error instead of returning silently with partial data.
- A partial unsynced-ops import shows the localized rejected/missing counts instead of the generic admin error.
- The till export and the nightly tenant extract share one `MONEY_FIELDS`/`TIME_FIELDS`/`EXPORT_HIDDEN_COLUMNS` definition in `@bikri/core`; the missing bundle, card/bank/credit and `sync_conflicts.at` columns are fixed, and products’ server-only cache columns stay out of exports.
- `tenant-extract` stamps the real `05:05 Asia/Karachi` backup restore point and uses the current `APP_VERSION`; its CSV timestamps and the till/server exports follow the shop time zone with a DST-safe offset.

### Security and sync hardening — 20 Nov 2026 review, PR 1
- A replacement bill must be paired with its `sale_voids` row in the same push, so `replaces_sale_id` can no longer skip the bundle price/recipe checks.
- Bundle discounts are measured against the pre-discount bundle price: a 100% bundle discount no longer bypasses `max_discount_bp`, and 51–99% no longer rejects even the owner.
- A simple-product edit or a purchase delivery of a bundle component is no longer rejected just because a bundle sale in the same push uses it.
- A concurrent retry of the same push re-checks `applied_ops`, guards the master UPDATE, and guards every server-authored stock/audit/cost side effect, so a retry cannot double-deduct stock or duplicate ledger/audit rows.
- The manager same-day void rule uses the void's own business date (`businessDate(created_at)`), not a client-supplied date; a sale line's date must match its parent sale.
- Product/staff/shop lookups used by later transactions update only `changed_fields`, matching the D1 write and closing the cost-only-upsert price-smuggling path.
- A void repairs stock once per product, not once per line; duplicate `refund_lines` for one sale line are rejected.
- `import-ops` refuses support devices and invalidates the usage cache.
- Migration `0026` rebuilds `sales_append_only_update` with `bundle_discount_total`; the bundle isolation cases `I25`–`I27` and the cron/static coverage gaps are now in the suite.

### Fixed — 17 Nov 2026 whole-app review
- Sync keeps running while the tab is hidden; only a 30 s grace after the sale-complete **Share** opens WhatsApp defers requests, and `pagehide` flushes pending ops (M1, D-238).
- `/bikri/icons/*` and `/bikri/fonts/*` revalidate daily instead of caching for a year; only content-hashed `/assets/*` stays immutable (M2, D-237).
- Sell tiles wrap the price row and grow to 184 px so a 5-digit price and the stock pill no longer collide; an empty bill's primary action reads **Add items**; Products shows a muted dash instead of "No category" when the shop has none; remark links and other small targets meet 44 px; a zero-budget shop shows **Writes blocked** (M3, L1–L5, D-239).
- Reports and Sales clamp custom ranges to the shop's first business day and today, warn above two years, and can no longer build hundreds of thousands of day buckets from a mistyped year; the report worker aggregates one calendar month at a time (M4, D-240).
- The Reports summary opens with four KPI cards and hides the hourly chart below three active hours; refunds appear once; the desktop Home puts the Today register first and the New sale hero in the side column (M7, D-241).
- The push checker, server-row and lookup modules are split by domain (`sync/checks/*`, `applyOpsServerRows.ts`, `applyOpsLookups.ts`); the public entry points are unchanged (M5, D-244).
- Migration `0024` repairs existing products whose server `avg_cost` was still 0 despite a catalogue cost and no stock movement (D-248).
- Query/calculation audit: shop-time-zone sold windows, older-sale refunds on the 14-day chart, bundle-safe price check/Sell/import/search paths, same-push party balances, catalogue `avg_cost` init, recipe soft-delete/idempotency guards, operator export quota, prune-floor recheck, and the related report/label fixes (D-247).
- Bundle "Sold 30 days" and the product-detail 14-day chart use the group's bundle quantity and subtract whole bundles returned on the refund date; a two-bundle sale no longer shows 1 (D-246).
- The operator console shows the active daily-budget sum and flags it above 70,000 rows/day, matching the documented Workers Paid trigger (M6, D-245).
- Push rejects over-long short-text fields (sale remarks 120 characters) and uploads must match their image magic bytes; owner sign-in binds `SIGNIN.tries`; `SCHEMA_VERSION` and `CLIENT_SCHEMA_VERSION` are both 7; D-216 is renumbered and `docs:check` rejects duplicate decision IDs (L6–L10).

### PWA

- The till checks for a new service worker hourly and again when it becomes visible, with a five-minute minimum gap, so an always-open standalone window no longer waits for the manual Settings → About check (16 Nov performance review §12, D-251).

### Tooling

- The website release gate follows same-origin JavaScript imports recursively with a visited set and a 200-script cap, closing the one-hop third-party import gap (7 Nov P3-34, D-254).
- Nightly backups count tenant rows from the D1 dump instead of a second `COUNT(*)` pass; an unparseable tenant `INSERT` fails the backup instead of writing a zero count (16 Nov review §11, D-254).
- POS declaration output moves to `.tsbuild/`, and the post-build removes legacy `dist/types`/`dist/types-node`, so ~1 MB of TypeScript declarations is no longer uploaded as static assets (16 Nov review §11, D-254).

### Design
- Owner sign-in and shop-invite emails now use an Algovyn-branded HTML layout with the Bikri POS lockup, a large code block, shop/device details and a plain-text alternative; the Home header is a "Welcome back" overview card with the business date and a branch chip.
- The desktop Today register is recomposed for the wide main column: a 20 px title, a 32 px sold figure with the bill count beside it, a credit row with given/received/credit-bills, the last-bill time in the title row, and a separate drawer footer on a subtle band with the “Expected · since last close” cash hint and a full-width Day close row. The phone credit-bill count is a horizontal label/value row, the count uses a lighter 18 px weight, and the bill-count pill drops its icon (D-249, D-250, D-252, D-253, D-255).
- The Home Today card no longer shows **Profit today**; sold and the bill count stay the hero, and profit remains in Reports for `cost.view` users (D-260).

### Receipts
- Settings → Shop profile & receipt gains a shop-level **Show logo on receipts** switch (migration `0025`, schema 8). It hides the uploaded logo from every receipt without deleting it; the live preview follows immediately, and Printer → **Print logo on this device** remains a device override (D-261, D-262).

### Terminology
- User-facing **Void** is renamed to **Cancel** and **Paid** is shown as **Completed** throughout the till — status, action, dialog, errors, statement badge and report labels. Internal `void`/`paid` status values and schema stay unchanged; the Sales CSV maps them to `completed`/`cancelled`, and the Staff report CSV exports `cancelled_bills,cancelled_amount` (D-259, D-262, D-263).

### Statements
- Customer statement exports always include each bill's item lines and leave out cancelled bills; the till's history still shows a cancelled bill with a **Cancelled** pill and its reversing row so the balance stays auditable (D-257, D-258).
- Supplier statements gain `From` / `To` date filters with the correct opening balance; CSV, PDF and PNG exports include each delivery's item lines.
- Clicking a supplier delivery opens a read-only detail with item lines, linked returns, totals and CSV/PDF/share export; print labels uses the remaining quantity after linked returns. A delivery saved without a supplier invoice number gets a generated `BKR-YYYYMMDD-XXXXXX` reference. Delivery line names use the current catalogue name because purchase lines have no name snapshot.

### Day close
- Reports → Day closes now shows the note recorded with each short/over close, and Printer settings gain **Print Z-report after day close** (per device, default on). The manual **Print Z-report** button still queues a report when automatic printing is off (D-264).

## [1.1.0] — 2026-11-16

### Bundles
- Fixed-recipe bundle products: a bundle is a product with `kind='bundle'`, no stock of its own, and 1–20 simple components; sales expand into ordinary component lines with the cost-weighted split, whole-bundle refunds, and one bundle header on receipts (D-229).

### Brand, shell and operator console
- New Bikri mark and PWA icons (D-216), the Graphite dark theme (D-217), the rail-only desktop shell with compact mode (D-220, D-221), the operator console refresh (D-222) and the **Update** prompt.

### Performance
- The fourth performance pass (D-231) and the P2 pass (D-226): compressed static assets, business-date report reads, bounded pushes, memoized catalogue/search, a single-statement `/api/me`, paged history/statements and a byte-reserved R2 quota.

### Documents and settings
- Optional shop name on receipts (D-232), sale remarks (D-233), optional bill details in customer statements and the A4 bank-style export (D-234, D-235), and unbounded custom report/sales ranges (D-236).

## [1.0.0] — 2026-11-02

_Cumulative feature record; 1.1.0 additions are summarized in the release section above._

### Design
- The update prompt in the rail and phone top bar now reads **Update** (the full "Update ready" stays in the tooltip and accessible name) with a teal dot on the refresh icon, so translated text no longer overflows the 88 px rail.
- Operator console refresh: rail-only desktop shell with the same 88/64 px brand rail, a bottom operator menu for the Access email, languages and Access note, a wider 1440 px content column, and a compact mobile brand header with four fitted tabs (D-222).
- Rail-only desktop shell with a compact 64 px mode toggled from the Bikri mark, Search at the foot of the rail, Settings in the staff menu, selling prices in global search, a Today-card privacy eye, roomier nav spacing and a phone page-actions menu that stays on-screen (D-220, D-221).
- Graphite dark theme: near-black canvas `#0E1014`, calmer surfaces, 3:1 borders, desaturated primary `#5EA5D4`, brand-turquoise success, and the brand-navy rail `#182E55`. Rail overlays move onto tokens so dark labels are not pure white; light theme is unchanged (D-217).
- New Bikri brand mark: an open ledger with a tick cut through both pages and a turquoise total line, with a sentence-case Bikri wordmark, in the rail, operator console, lock, enrol, setup and shop-request screens (theme-aware, reversed on navy). New PWA icons (rounded, 192/512 maskable), a 180 px Apple touch icon, and SVG + ICO favicons (D-216).
- The Udhaar khata and supplier ledger use the shared subpage header and a compact balance card (20 px amount on phones, 32 px from 640 px, with limit bar, age and promise). Party actions are one primary plus a More menu. Receive money, Pay supplier, Promise and the customer/supplier editors open as bottom sheets on phones and 32 rem dialogs on desktop, with a slim balance line, a three-up method control and a sticky footer (D-160).
- About no longer repeats the keyboard-shortcut table; the `?` sheet is the single reference. The Settings index keeps its own scroll without a visible scrollbar (D-159).
- Visual-audit follow-up: a compact Home checklist, task layouts for Import/Prices/Stock/Categories, scrollable mobile date/tab strips, an icon-only Products filter at 390, a sticky Settings index with one primary Save, a compact sticky Day-close action, a labelled status pill, recent commands, Cashier avatars, a primary Sell action on product detail, a setup language check and a single-sale chart hint (D-158).
- Urdu is now set entirely in **Noto Naskh Arabic UI**; the Nastaliq font files, faces and dependency are removed (D-157).
- Shell refinements: the staff menu lists languages as checked rows instead of a native select, the status popover shows a sync pill beside the printer pill (both open Settings), the shop name sits at the foot of the rail, and visual snapshots use a fixed pixel budget with deterministic SKUs (D-156).
- Operator console visual pass: the Bikri mark, a persistent operator identity chip, one-tone tenant headers, a single-surface Shops list, compact empty states, bidi-safe figures and dates in Urdu, and axe/snapshot coverage for the console (D-155).
- Third visual pass: a single status dot, one page-header tone, plain-language reports/day close, a Settings data-safety card with search, a `Ctrl+K` command palette and `?` shortcut sheet, a designed sale-complete beat with optional sound, a Bikri mark and first-run illustration, a Nastaliq/Naskh Urdu split, a slate-100 light surface, and deterministic Playwright snapshots (D-154).
- Second visual pass: breadcrumb and one status popover in the shell, language in the staff menu, a money signature, editorial reports with deltas/hourly/stacked mix, two-column Pay and product forms, refund running total, branded setup, a dismissible Home checklist with sample products, sortable list headers and a bulk bar, a receipt paper motif and a Balanced day-close stamp (D-153).
- Design-system pass: four named page containers, Home actions grouped into **Run the till** and **Manage** with a navy hero and a Stock count shortcut, flat date/filter strips, solid empty states, a calmer Settings placeholder, shared overlay/toast motion, two-letter product monograms, a wider Urdu Sell tile, and red kept for destructive/overdue only (D-151).
- List screens now use one surface (toolbar, summary and rows) with a shared `PageActions` menu, 56 px product rows and 44 px list targets; a layout spec checks 390/768/1280/1920 in English and Urdu, and the design checklist is in [docs/design-review-checklist.md](docs/design-review-checklist.md) (D-152).
- Vite dev serves the language catalogs again; dynamic JSON imports no longer carry Node-only import attributes.
- Settings has a centred index like the other list sections; choosing a row opens that section and, at desktop width, keeps the index beside it in the same two-column master–detail frame as the other sections (D-186, D-187).
- The Products list header now uses the shared list-surface background and the same start border as its rows, so the column labels line up with their values.
- List and table columns now use one direction-based alignment: left in English and Roman Urdu, right in Urdu, with no mixed numeric right-alignment inside a list (D-188).
- Every Products column now sorts — including Category, Avg cost and Margin — and clicking the active header or the phone direction button reverses the order (D-189).
- Sales, Udhaar and Suppliers now have the same two-way clickable header sorting, with toolbar sort controls on phones (D-190).
- Settings → About keeps the version, update check, terms and privacy cards but no longer shows external Source code or Licence links.

### Performance
- Fourth whole-app performance pass (D-231): static assets are compressed again (the `no-transform` beacon guard is HTML-only) and content-hashed JS/CSS/fonts are cached `immutable`; reports read sale lines by business date instead of scanning lifetime history; a push reads only the bundle recipes it names; `0020` adds the refund/purchase/enrolment indexes and `0021` drops 16 unused ones; a push-only cycle no longer resets the 60 s pull; catalogue/search rows and haystacks are memoized; the Sell customer picker loads only when open; Home attention uses new Dexie V9 indexes; statements render one layout, the Sales list caps at 500 rows, stock count and sale writes batch their reads; print-agent CUPS calls are cached, the print poll backs off and `Recent` sorts outside the mutex; the admin locale chunks leave the offline precache and the bundle gate now reports CSS/precache bytes.
- Remaining P2 performance pass (D-226): `/api/me` is one D1 batch; Home attention no longer re-reads the catalogue on every sale; product history and customer/supplier statements page at 200 rows with `Show older` while exports/print keep everything; the till trims local-only logs daily; R2 usage is reserved atomically per shop (`0014`) instead of listing the whole prefix on each upload; exports stream table-by-table into Blob zip parts; CI gates the 5,000-bill Sales list and a 20,000-movement push.
- Whole-app performance pass (D-225): server-side product stock cache (`0013`) so a push no longer sums every movement; snapshots/exports no longer run a full-table `COUNT(*)` at the start; the Sales list reads payments by business date and chunks-or-scans refunds/print jobs; print status is one scan; sync push reads a bounded outbox window and merge bulk-writes pages; every write action has an explicit table scope; the Sell route is lazy with idle prefetch while the offline product workspace/form stay eager (D-185); reports worker requests are serialised.
- Sell and Products now load the catalogue once and filter in memory, with a short-lived 30-day sold cache; global search uses a session index plus the invoice prefix index; print status queries only failed jobs; day-close pushes use new Device+created indexes (`0011`); sale/refund/void writes lock only the stores they touch; `Intl` formatters are cached; Home and category routes are lazy chunks while the offline product screens stay eager; the export ZIP uses one output buffer (D-185).

### Selling and back office
- Offline-first selling with three carts, held bills, cash/card/bank/wallet/udhaar payments, change, receipt printing and sharing.
- Custom date ranges in Reports and Sales are no longer capped at 366 days; the report keeps its date controls visible for any invalid selection.
- Refunds (including the part-udhaar split), voids and void-and-reissue, append-only corrections and printable notices.
- Udhaar khata with limits, statements, part payments, promises, chase list and WhatsApp reminders; the statement export can optionally append each bill's item name, quantity, unit price and line amount to CSV/PDF/PNG/print/share (the thermal item line is compact and truncated to stay on one row), the PDF/PNG is a branded A4 bank-style statement with the shop logo, address, phone, period and debit/credit summary, and **Print** is a separate header action instead of an export-menu item.
- Products, barcodes, stock adjustments/counts, weighted-average and last cost, suppliers, deliveries, pay supplier and returns to supplier.
- Expenses, cash in/out, per-device day close with expected cash, difference and Z-report.
- Reports (summary, products, stock, udhaar, staff, day closes, expenses) with CSV/PDF/PNG exports.
- Owner full export, owner server export with email sign-in, barcode labels (50×25, 38×25, 40×30 mm and A4), settings, staff/PINs, permissions and Activity.
- The shop logo is saved by the Shop profile section's Save (no separate Save logo action); its thermal preview and the receipt-preview logo persist after leaving and reopening Settings, and the receipt preview keeps its text width so the logo stays centred instead of widening the paper.
- Settings → Shop profile & receipt adds **Show shop name on receipts** (default on) for logos that already contain the name; the receipt preview now shows the shop-name line bold like the printed receipt.
- Customer statement thermal Print uses a smaller shop logo than a sale receipt (30% of the print width, max 96 dots).
- Sell has an **Add remarks** popup next to **Add discount** (an existing remark appears as a muted row with Edit); the text is saved on the sale, prints as `Remark: …` on thermal/PDF/browser receipts, and is included in the WhatsApp share text.
- English, Urdu (RTL) and Roman Urdu; printer-agnostic ESC/POS over WebUSB/Web Serial with browser-print fallback.
- Refined visual refresh: brand-navy desktop rail, a real 24/30 heading scale, dashboard-style Home, elevated Sell/Products tables and forms, icon payment method cards and card-based filters across the back office. The visual-review pass makes the master–detail split 1280-only, cards phone statements, fixes Urdu Sell tiles, quietens printer/sync status, raises Sell density, uses Inter for display money, adds sale-complete/backup/report/day-close clarity and collapses phone filters (D-145). Sell category chips show their names, Home recent bills are shop-wide and newest-first, and the rail shows only the Bikri brand.
- Reference-driven structure: icon page headers, primary + overflow actions, Home hero and register column, cart tab totals and quantity badges, descriptive payment cards, and Settings rows with icons/chevrons (D-134).
- Date ranges in Sales, Expenses and Reports are remembered per device; Expenses adds Last month and Custom; Sales rows have aligned columns; Settings is two-column on desktop; Printer/Sync have Back buttons; the lock screen and top bar show the Bikri brand and printer status text (D-135). Settings now uses a master–detail split with the index beside the selected section, every section has a Back arrow, and the top-bar printer state is a compact green/red `Printer` pill (D-137).
- Sales, Products, Udhaar and Suppliers use the desktop master–detail layout; the rail shows the shop name under Bikri again; Language is no longer a duplicate Settings row; waiting print jobs can be cancelled; the dark rail has its own navy step; owner sign-in distinguishes a missing owner email and an unenrolled device (D-138; product routes stay eager for offline edits, D-139).
- Devices import uses a visible Choose file button, the receipt preview is compact, the staff menu has a padlock icon, and the printer pill uses white text on solid green/red (D-140). Report table metric headers align with their values (D-141). The lock screen and operator console follow the selected theme, the staff menu has a user icon, and the printer pill uses the sync badge's subtle colours (D-142). Code-review remediation tightened read-only op cutoffs, ledger/stock permissions, refund checks, pull quarantine, re-enrolment cleanup, settlement, print recovery, printer text/raster handling, health/deploy gating and request logging (D-143).

### Sync, tenants and operations
- Multi-tenant D1 with every row and query scoped by `tenant_id`; per-shop IndexedDB copy and outbox.
- A write-debounced push no longer starts while the till tab is hidden (for example after Share opens WhatsApp); it flushes as soon as the till is visible, so Chromium cannot suspend the request until its HTTP/3 connection idles out.
- Device enrolment, PIN lock, owner email sign-in, admin devices, conflict handling and restore recovery.
- Operator console behind Cloudflare Access: tenants, pairing codes, devices, status changes, support access, per-shop export/restore/delete, usage and backups — restyled to match the shop shell with KPI cards, searchable/paginated shops, tenant status/profile cards and consistent forms and danger zones (D-136).
- Read-only shops with offline-safe retention of pre-status sales; operator support access is view-only, visible and time-limited.
- Nightly whole-database backup (`backup.yml`) with per-tenant manifest, private R2 copy, `age`-encrypted 90-day artifact and 30-daily/12-monthly retention.
- Code-review hardening: deploy trust gate, first-owner bootstrap, restore child lines, catalogue/audit/sale-shape checks, outbox `sending`, cart claims, discard cleanup, R2 per-shop cap, last-admin CAS, manager limits, read-only UI guards and printer/search/report fixes (D-146).
- Visual-review remediation: responsive page headers, full-width lists until selection, sticky master-detail, shop grouping across UI/exports, reports phone KPI/chart, two-card day close, supplier delivery item count, shop-card Save, live totals, mobile sync/printer status, lock banners, Urdu category names, disabled styles, theme pre-paint, skeletons and skip link (D-147).
- Sell line editing: unit price and Rs/% discount are inline on every cart line; supplier delivery lines use a clear card with a visible quantity stepper, line total and sell-price option (D-148).
- Weekly R2 file backup (`files-backup.yml`, `tools/backup/files.mjs`): every shop logo/product photo under `t/` is listed, downloaded with a sha256 manifest, tarred, `age`-encrypted and kept as a 90-day artifact (D-144).
- `tools/backup/tenant-extract.mjs` extracts one shop from a nightly backup loaded into `bikri-restore`.
- Free-tier measurement: ~117 rows and ~1.9 KB permanent growth per bill, ~153 MB per shop-year including steady-state sync tables; start a new shard around 450 MB per database. See [D-127](docs/decisions.md).
- Accessibility sweep: axe on every selling/back-office/settings route in English and the Urdu core journey, no serious/critical violations.

### Review remediation (2026-11-02)
- Restore validates the manifest and every table file/count before purging; discarding a rejected op now confirms, recomputes the bill status, and the Sync screen only reclaims stale push claims.
- Manager approvals are bound to the cart/udhaar/price they approved; hard-limit and discount checks run again when the sale is written.
- Pushes reconcile sale lines, payments and udhaar; pulls validate rows and quarantine unique collisions; exports are cut off at their start time.
- A branch move is blocked while the device has waiting ops; maintenance can return to read-only or suspended.
- Products exports follow `export.data`; promise/import writes chunk by op cost; reports aggregate in a worker; field-merge conflicts reach pull; WhatsApp share opens its tab synchronously; the operator pairing panel shows a QR.

### Second review remediation (2026-11-02)
- Cashiers are limited to today's bills of their branch everywhere (Sales, bill detail, refund URL, global search), and the Sales summary only nets refunds of the visible filtered bills.
- Read-only shops cannot open or submit import, stock adjust, delivery, return, chase-list, new-customer, barcode-generation or logo-removal writes; `ReadOnlyError` shows the read-only message.
- A root route error screen, hotkeys disabled under modals, label rows that survive parent renders, and synchronous double-click guards on product and starter-catalogue saves.
- Supplier total-owed ignores the search; the supplier ledger follows business dates; day-close card/bank/udhaar figures net voids and refunds like Reports; `avgBill` uses `mulDivRound`.
- The server accepts a void after a refund but logs a `refund_after_void` conflict; a rejected refund/void discards with the correct status. Device codes survive a branch move (migration 0005) and purchases/stock movements are reconciled. File uploads check the staff permission, and failed uploads appear in Settings → Sync with Retry.
- The Vite dev origin is allowed by the dev script; `docs/07` documents the negative-rounding guard (D-162).

### Third review remediation (2026-11-03)
- A successful push now updates the local master `rev` from `server_rev`; discarded edits restore the pre-edit row from `pull_shadow`, so a rejected costed delivery or stock-in cannot leave a stale average/last cost.
- Costed stock-ins and deliveries are accepted with `stock.adjust` / `purchase.create` without requiring `catalog.edit`; server checks now cover real business dates, the sale tax-rate range, payment direction/type/party existence, ledger party existence, sales branch moves and the last active owner.
- The operator export is a v2 `bikri-export` zip with JSON and CSV, uses the server cutoff, and the operator console can garbage-collect unreferenced R2 files under `t/<tenant>/` after 24 h.
- Support access extension updates already-enrolled support device expiry; `devices.enrolled_by` is no longer sent to tills.
- The missing `office.products.title` use is replaced with the base products title; `i18n:check` now also verifies that literal `t()` keys used by the app exist. The docs no longer require per-table Zod row schemas (D-170).

### Fifth review remediation (2026-11-04)
- Outbox replies lost after a timeout can no longer coalesce a newer edit into an already-applied op id; the restore shadow is kept/replaced correctly for a newer pending op.
- An interrupted push (reload, closed tab, stopped engine) no longer leaves claims that block later ops: each push reclaims and resends unfinished rows in sequence, so a product can never overtake its setup staff/shop rows.
- `/enrol` requires an owner PIN before leaving a connected shop; the cashier blind-count screen can be completed from denomination inputs.
- Backdated sales mirror the attributed seller's `sale.create`/`catalog.edit` checks, including a line-bound price override, and the Worker cannot skip the backdate audit when an old client omits `op.created_at`.
- Owner discount limits, supplier visibility, device admin double submits, failed imports, Customer/Supplier dialog edits and Price Check/Pay interactions are fixed.
- Shop requests cannot be rewritten by a duplicate email and an `approving` request cannot regress; owner sign-in limits and support/export claims are atomic.
- Public/import bodies are capped, migration `0007` indexes `shop_requests.status_token_hash`, and `Restore from export` is documented as an operator action in v1.
- Release gates: the website check fails closed, the backup verifies every table, `gen-tables` reads every migration, the bundle gate counts the theme/nested chunks (288 KB budget), and the e2e assertions/checks cover the repaired paths.

### Seventh review remediation (2026-11-07)
- Offline sync: a refund/void in the same push as its sale now sees the sale lines; a new cashier/shop setting is visible to later transactions; restore recovery no longer duplicates a queued ledger row; push settlement includes ledger tables; snapshots quarantine a bad row; cross-tab pushes use a lock and only reclaim stale claims.
- Money/integrity: future row times are rejected, discount overrides need a different owner/manager within their limit, payment-sourced ledger rows are restricted, `paid_now` requires its supplier ledger row, replays are idempotent, and `sales.status` follows per-line refunded quantities.
- Day close: blind count hides the expected difference; period uniqueness and the stale-form guard prevent overlapping closes; the Z-report snapshots its informational totals.
- Cash handling: the drawer opens for customer/supplier payments, pay-ins/outs, expenses, supplier returns, voids and sales/refunds with auto-print off.
- UI/print: privacy covers payment mix and expense shares; PNG/PDF receipts load the Urdu font; `Ctrl+Shift+H` is exact; reissue approvals are cart-bound; the WhatsApp toggle, auto-close, printer error and share text work.
- Platform/schema: restore confirmation and insert-only ledger import; operator audit for settings/creation/purge; migration `0010` adds append-only triggers and day-close snapshot columns; streaming body caps, cached health, no-store enrolment tokens, error-status logs, tenant-deletion PII cleanup and platform tables in the backup gate.

### Eighth review remediation (2026-11-14)
- Sync ordering: transactions are planned in outbox order again, so a sale that follows an offline delivery (or the first sale after setup's opening stock) passes its cost check; statements still apply parents-first.
- Lost responses: a replayed op answers with the row's current `rev`, and an edit of a `rev = 0` row keeps a restore point, so Discard never deletes a row the server has.
- Pull/restore: a pulled sale row cannot roll a local refund/void status backwards; restore recovery keeps a failed transaction's rows and restore point.
- Counts: a stock count derives its delta from the product's movements and snapshots update the stock cache per page, so an interrupted snapshot cannot double-apply a count.
- Guards: a malformed PIN verifier can never crash unlock, an unknown shop time zone falls back to `Asia/Karachi`, and push/import plus migration `0012` reject both.
- Performance/robustness: Dexie V4 indexes `stock_movements` by `[ref_type+ref_id]`; Home uses index counts; `pending` reports `sending` ops; a debounced push is not dropped during a running push; blobs are limited before deserialising; the tenant-scope guard catches `FROM(table)`; `isUlid`/`newId`/`lineRevenue` validate their inputs; the request log reports the thrown status.

### Ninth review remediation (2026-11-15)
- Cost: the server shop lookup now loads `cost_method`, so a shop using last cost validates each sale against `last_cost` instead of rejecting every sale as `CONSTRAINT_FAILED`.
- Refunds: `sales.status` is recomputed from the last refund line rather than the refund header, so a full refund is stored as `refunded` (not `part_refunded`) on the server and in later snapshots.
- Tenancy: the `tenantDb` guard rejects CTEs and derived tables when a tenant table is named, closing the alias-predicate bypass.
- Print agent: a job must name an enumerated OS queue; if queue enumeration fails, printing still falls back to the spooler error.
- Owner export: a failed start releases only its own 24-hour claim, so a transient failure does not block the next attempt.
- Docs/hygiene: the enrolment-code hash comment now describes the keyed HMAC and legacy fallback; local scratch E2E scripts and temporary tests are gitignored.

### Visual review remediation (2026-11-15)
- Names: product and line names use `unicode-bidi: plaintext`, so Urdu/mixed names keep their bidi order in both interfaces; `.ltr-name` now only selects the Latin face.
- Frames and lists: the 404 uses the focused page frame, admin request rows no longer collapse on phones, Activity is one surface with Clear filters, and the not-enrolled Devices state offers Enrol.
- Dates: all shop date/time output goes through `lib/date.ts`; 12-hour times use uppercase AM/PM on every screen, including list columns.
- Tables: list and report columns stay start-aligned per D-214; the dead alignment branch is removed and docs/08, the review checklist and screen 16 now state the rule.
- Actions and overlays: the embedded bill Print is quiet at ≥1280 px while the phone detail keeps it primary; Sales has one filled primary; global search and the command palette share their shape and close affordance; the shortcut sheet is complete and lists F2/Ctrl+F, and the four main lists bind it.
- Settings and selling: Add cashier sits in the record header; cart order is a device preference; credit-limit bars label Near limit/Over limit; the Rs 75 note is ordered and labelled; the Home hero has real hover/press feedback; card titles use one scale.

### Security and data
- Append-only sales, refunds, payments, ledger, stock, purchases, expenses and day closes; no hard deletes of master data.
- Full local export is owner-only (PIN verifiers are not downloadable by other roles); server export needs an admin device and owner email sign-in.
- Every tenant query goes through `tenantDb`; R2 keys are always `t/<tenant_id>/…`; cross-tenant isolation suite runs in CI.
- The pre-paint theme snippet is the external `/bikri/theme-init.js` asset, so the strict `script-src 'self'` CSP no longer blocks it; the app shell has no inline scripts (D-149).
- Full-codebase review remediation: sync contract fixes (opening balances, supplier refunds, void overrides, category/promise actors), PIN-lock and override hardening, safe pull/restore recovery, idempotent stock averages, read-only drawer/import guards, cross-tab print claims, Urdu receipt/label fonts, sale-time cost snapshots, retry-safe counts, refund-date summaries and net product analytics (D-150).

### Documentation
- [Operator guide](docs/operator-guide.md), [owner guide](docs/owner-guide.md), specification in [`docs/`](docs/00-overview.md) and decisions log in [docs/decisions.md](docs/decisions.md).

### v1.0.0 release
- Shipped on 2026-11-02 after the live backup/restore drills and the hardware checklist; v1.1.0 followed on 2026-11-16 and v1.2.0 on 2026-11-28.
