# 13 — Suppliers and deliveries (purchases)

**Routes** `/suppliers`, `/suppliers/:id`, `/suppliers/:id/delivery/new`, `/suppliers/:id/return/new`, modal Pay supplier. Permission `purchase.create` (view list: `party.edit` or `purchase.create`).

## Reference

On ≥ 1280 px the supplier list and the selected ledger share one master–detail screen (the list is centred full-width until one is picked, with no empty placeholder); below 1280 px the ledger is a full page with a back arrow.


| Dukaan | What to learn |
|---|---|
| ![Dukaan app-supplier-new](../reference/dukaan/app-supplier-new.png) | New supplier form |
| ![Dukaan app-supplier-delivery-ledger](../reference/dukaan/app-supplier-delivery-ledger.png) | Supplier ledger with deliveries and balance |
| ![Dukaan app-supplier-pay](../reference/dukaan/app-supplier-pay.png) | Pay supplier (in Dukaan this cash is missing from day close — Bikri fixes it, REQ-B01) |

## Suppliers list

Summary: total you owe suppliers. Rows use one table header (`Supplier`, `Balance`, `Last delivery`): name and phone; balance amount only (green `Advance` for a negative balance; a zero balance shows only grey `Settled`, never `Rs 0`; screen readers still hear "You owe Rs …" for positive balances); formatted last-delivery date, or `—` when there has been no delivery. Every header sorts: the first click uses the column's natural order (Supplier A–Z, Balance highest, Last delivery newest) and clicking it again reverses it; the arrow shows the direction. The toolbar has the same Sort field and direction button for phones, where the header row is hidden. Below 640 px the row stacks into a compact card. `+ New supplier`, `Export CSV`.

New supplier: name (1–60), phone (optional), address, note, opening balance ("You already owe them", creates `ledger_entries` source opening).

## Supplier detail

Header: name, phone with the address below it, balance, buttons `Record delivery` (D), `Pay supplier` (P), `Print` (previews the thermal statement or Option B A4 statement, depending on the till's printer type) and `Share` (opens the shared send sheet with the Option B A4 statement PDF, Download / WhatsApp, or OS share when the supplier has no usable WhatsApp number). The `More` menu keeps `Return to supplier` (R), `Edit` and `Export CSV`; on phones `Print` and `Share` move there too. A supplier with no usable WhatsApp number gets the share sheet without the WhatsApp choice. Ledger table like the customer khata, newest → oldest with the carry-forward opening balance row at the bottom: date, description ("Delivery #SUP-INV 552, 6 items" / "Paid · Cash" / "Returned 2 items · Faulty" / "Refund received · Cash"), you got (deliveries), you paid / returned, balance after. `Paid` rows also show their stored payment reference and note as a muted secondary line under the description when present; the `Paid` description itself is clickable and opens a read-only Payment details sheet (amount, method, payment date, cashier, device, branch, reference and note), consistent with delivery rows; the delivery's paid-now payment remains in Delivery details. The reference is also included in the A4/PDF/Shared/thermal statement (a muted line under the payment description) and in the statement CSV `reference` column; internal notes stay on-screen/details only. `From` / `To` date fields filter the ledger and its opening balance; `All time` clears them. A long ledger renders its newest 200 rows first and `Show older` appends the rest; CSV and the statement PDF keep every row of the selected range in the same newest → oldest order. Clicking a delivery row opens a read-only **Delivery details** dialog with the delivery date, supplier, invoice number, item lines (received, returned and line totals), other charges, total, paid now with method, note, supplier balance now and any linked returns. The same delivery opens as a read-only delivery peek from a product's Stock history "Delivery …" link (D-296); `Open delivery` opens this supplier page with the dialog (`/suppliers/:id?delivery=<purchaseId>`); closing it clears the parameter. Opening the dialog requires `purchase.create` or `cost.view`. Return ledger rows also carry a small `Share` action for their return-slip PDF. The dialog offers `Return items` (pre-linked to that delivery), `Print labels` (remaining quantity after linked returns) and `Share` (a delivery-slip PDF via Download / WhatsApp, or OS share when there is no usable supplier number); there is no export menu, because the delivery slip is the document a supplier needs. The slip uses the same Option B A4 layout as invoices, statements and supplier returns (white paper, thin navy rules, shop logo/address, supplier box, line table, totals and amount in words when enabled), with returned quantities on their lines and linked returns under a bold `Returns` row. Delivery line names come from the current product catalogue because `purchase_lines` has no name snapshot; renaming a product changes how old delivery details and slips read. The supplier statement CSV and statement PDF also include each delivery's item lines, like the customer statement includes bill lines. `Share` sends/downloads the same Option B A4 statement as the customer khata (shop logo, address, phone, debit/credit summary and ledger); `Print` uses the compact thermal statement on a thermal till and the same A4 page on an A4 till. The thermal statement and thermal return slip shorten a long delivery reference: generated `BKR-YYYYMMDD-XXXXXX` numbers print as `#XXXXXX` (the row already carries the date), the thermal statement shows that compact reference alone without shrinking the row font, and any other long reference keeps only its distinguishing tail, while short supplier-entered invoice numbers keep the `Delivery` label and the screen, A4 slip/statement and exports keep the full supplier invoice number.

## Record delivery (purchase)

| Field | Rules |
|---|---|
| Supplier invoice no | optional 0–30; when blank, Bikri generates a `BKR-YYYYMMDD-XXXXXX` reference from the delivery id and date |
| Date | default now; up to 30 days back |
| Lines | Each added product is a card: name, unit and computed line total, a clear qty stepper (`QtyInput` > 0), unit cost (`MoneyInput`, default last cost), remove ×, and "Also update sale price" with the sale price field. Like the Sell cart, the newest card is inserted at the top directly under the search box, so its qty/cost fields never require scrolling past a long delivery. The heading shows the live count (`3 items`) |
| Other charges | optional `MoneyInput` (freight/packing **on the supplier's invoice**, owed to the supplier) → `purchases.other_charges`, allocated to lines by `line_total` with `allocate()` → `charges_alloc`, `landed_unit_cost` ([02](../02-data-model.md#2-d1-schema-migration-0001_initsql)). Freight paid in cash to a transporter is **not** entered here: record it as an expense "Transport" |
| Total | Σ line totals + other charges (read-only) |
| Paid now | `MoneyInput` 0…total, method Cash / Bank-wallet / Card |
| Note | 0–200 |

Bundle products are excluded from the delivery product picker; record the component products instead. A bundle has no stock of its own ([screens/08](08-products.md#bundles-v11)).

Save writes: `purchases`, `purchase_lines`, `stock_movements` reason `purchase` with `unit_cost` = `landed_unit_cost`, product upserts `last_cost` (and `price` if chosen), `ledger_entries` supplier `+total` and `−paid_now`, `payments` out `purchase_paid_now` when paid now > 0. The stock cache (`stock_levels`) is updated in the same Dexie transaction, so the till that recorded the delivery shows the new quantities immediately, offline included. Other tills can only learn the delivery after it is pushed (5 s write debounce) and their next pull (60 s base, backing off to 5 min when idle); a slow connection delays that push and pull, never the recording till. Summary toast: "Delivery saved · 6 items · Rs 85,000 · you owe Rs 60,000" with an action `Print labels` (opens [screens/20](20-barcode-labels.md) with each line's received quantity, whole units only). A delivery has at most 60 lines ([03 §3](../03-sync.md#3-outbox)).

The delivery confirmation shows the item count, total and balance across the full message width. Print labels and Dismiss share the next row.

## Pay supplier

Amount (prefilled balance), method, reference, note → `payments` (out, `supplier_payment`) + `ledger_entries` (−amount). Cash payouts appear in day close as "Paid to suppliers" ([07 §8](../07-money-rules.md#8-day-close)). Opens drawer for cash.

## Return to supplier

Route `/suppliers/:id/return/new` (from supplier detail, or `Return items` on a delivery row, which pre-links that delivery). Permission `purchase.create`. Money rules: [07 §10](../07-money-rules.md#10-return-to-supplier). Writes recipe "Return to supplier" ([02 §5](../02-data-model.md#5-record-recipes-which-rows-each-action-writes)).

| Field | Rules |
|---|---|
| Linked delivery | optional select of this supplier's deliveries (last 180 days); when set, lines are picked from that delivery |
| Lines | linked: the delivery's lines with received qty, already returned qty, `Return qty` (`QtyInput`, max = received − returned); unlinked: product search/scan + qty (simple products only; a bundle is returned as its components). `Credit per unit` (`MoneyInput`, `cost.view` only) defaults to the line's landed cost (linked) or the product's average cost; users without `cost.view` cannot change it. Line total computed. Max 60 lines. Both line kinds use the delivery dialog's card design (D-357): name/unit/line-total header with the remove button, then a fields grid where the qty spans the full card width on phones (`col-span-2 sm:col-span-1`) so the count is readable at 390 px; an added unlinked line goes to the top of the list, directly under the search box, like a delivery line |
| Reason | chips "Faulty", "Wrong item", "Unsold / slow", "Expired", Other + text (required, 1–120) |
| Total credit | Σ line totals (read-only): "Rs 2,400 will be taken off what you owe" |
| Money back now | shown when the return leaves the supplier owing you (`suggested_refund` > 0): `MoneyInput` 0…total, prefilled with the suggestion, method Cash / Bank-wallet. 0 = keep it as an advance |
| Note | 0–200 |

On hand may go below zero (warning "Only 1 in stock", allowed like a sale). Save: one transaction; toast "Returned 2 items · Rs 2,400 · you owe Rs 57,600". Cash received opens the drawer and appears in this device's day close as "Refunds from suppliers (cash)". Prints a `SUPPLIER RETURN` slip ([06 §4.3](../06-printing.md#43-other-documents)) if auto-print is on for a thermal till. On an A4 till it opens the Option B A4 supplier-return preview after saving; the preview offers `Print` and `Share` (return-slip PDF via Download / WhatsApp, or OS share when there is no usable supplier number), and closing it returns to the supplier ledger. Thermal returns keep the existing auto-print path. `audit_log supplier_return`.

## Acceptance criteria

1. Delivery of 5 @ Rs 1,200 with stock 20 @ avg Rs 1,100 → on hand 25, avg cost Rs 1,120 after server recompute; last cost Rs 1,200.
2. Paid now Rs 5,500 cash appears in that device's day close under "Paid to suppliers" and reduces expected cash (vector D1).
3. Supplier balance = Σ deliveries − Σ payments − Σ paid now.
4. There is no "Supplier" expense category anywhere (REQ-B01).
5. Freight Rs 300 on lines worth Rs 6,000 and Rs 3,000 adds Rs 200 and Rs 100 to the lines' landed cost.
6. Return vectors S1–S3 ([07 §10](../07-money-rules.md#10-return-to-supplier)): S1 credits Rs 2,400 at the landed cost, avg cost stays Rs 1,120, on hand −2; S2 records Rs 550 cash received, supplier balance 0, and day close vector D3 shows it as "Refunds from suppliers (cash)"; S3 leaves an advance of Rs 36,200.
7. A linked return cannot exceed received − already returned in the UI; a return created offline on two tills that together exceed it is accepted and flagged `over_return` in Settings → Sync → Conflicts.
8. Supplier balance after a return = Σ deliveries − Σ payments − Σ paid now − Σ returns + Σ money received back.
9. `From` / `To` filters narrow the supplier ledger to that business-date range with the correct opening balance; `All time` clears them; CSV and statement PDF exports include each delivery's item lines.
10. A delivery saved without a supplier invoice number gets a `BKR-YYYYMMDD-XXXXXX` reference; clicking its ledger row opens the detail dialog with item lines, returns, totals and working CSV/PDF/share exports.
11. A supplier payment entered with a reference and note shows both under its ledger row; clicking the payment description opens the read-only Payment details sheet on desktop and phone. The reference also appears in the statement CSV, A4/PDF/Shared and thermal statement, while the internal note does not.
