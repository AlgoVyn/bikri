# 05 — Sell

**Route** `/sell`. Permission `sale.create`. The most used screen: optimise for keyboard + barcode scanner on desktop and thumbs on phones. Performance budgets: [08 §7](../08-ux-guidelines.md#7-performance-budgets).

## Reference

| Dukaan | What to learn |
|---|---|
| ![Dukaan web-sell-empty](../reference/dukaan/web-sell-empty.png) | Empty cart, search focus, product grid |
| ![Dukaan web-sell-cart-line-discount](../reference/dukaan/web-sell-cart-line-discount.png) | Line discount Rs/% inline on a cart line |
| ![Dukaan app-sell-cart-discounts](../reference/dukaan/app-sell-cart-discounts.png) | Line + bill discount, totals block (Subtotal / Item discounts / Discount / Total to pay), Bill 1/2/3 tabs, Held bills, Quick sale |

Bikri differences: product photos on tiles (REQ-B10), "Below cost" flag (REQ-B14), no lag on input (REQ-B07), stock warning never blocks (REQ-C07).

## Layout (≥ 1024 px: two columns; < 1024 px: product area full screen with a sticky cart bar that expands into a sheet)

On desktop (≥ 1024 px) Sell has no global top bar because the rail-only shell has none on any screen; its own search box and cart start at the top of the content area, with Search, account and status available from the rail. On phones and tablets the standard top bar stays above Sell (and every other screen), so the Sell search and cart start below it.

**Start column (≈ 60%) — find products**
1. Search box (autofocus; placeholder "Search or scan — name, barcode, SKU"; shortcut F2 (shown in the `?` shortcut sheet)). Results replace the grid as you type. It is 40 px tall on desktop (48 px on touch), matching the cart tab height; there is no category filter row.
2. Product grid: compact elevated tiles 112×160 px min (140×180 px in Urdu; 40 px photo, or coloured initials if none), name (2 lines max), bold price, stock pill ("12 left", green when in stock, amber when ≤ `min_stock_milli`, red "Out" when ≤ 0, hidden if `track_stock = 0`), and a small badge with the quantity already in the active cart. Sorted by: selling frequency over 30 days on this device, then name. Virtualised.
There is no standalone action row below the product grid; held bills sit in the cart panel.

**End column (≈ 40%) — cart**
1. Cart tabs: compact single-line `Bill 1`, `Bill 2`, `Bill 3` (Ctrl+1/2/3) segmented tabs. Each shows its total (or `New bill`) at ≥640 px; below that the label and a dot marking a non-empty cart. The active tab uses the primary-subtle tonal fill with a primary border (never a filled primary action, so `Sell`/`Add items` owns the only filled primary). Each tab is an independent cart persisted in Dexie `carts` (survives reload and lock).
2. Customer row: compact 40–44 px row with a 24 px avatar, "Walk-in customer" or chosen customer name + balance ("Owes you Rs 5,890"), and a `Change` text button (search customers by name/contact/phone, `+ New customer`; the quick-add form has an optional contact person). Choosing a customer is optional except for udhaar.
3. Cart lines (newest on top, configurable) are compact divider-separated rows: a 44 px summary shows the expand chevron, the name, `qty × unit price` and the line total, with a × to remove. Badges sit inline in the summary: `−Rs 200` discount, `Below cost` (red), `Not enough stock` (amber, informational). Tapping a line (or ↑/↓) opens its editor below the summary: one aligned row with `QtyInput` and a unit-price override, each at least 44×44 px at 390 px. A `More options` disclosure under that row reveals the line `Discount` (with the built-in 44 px `Rs/%` toggle), the optional note (e.g. serial no / IMEI, 0–60 chars) and the cost hint; a line with a discount or note shows the badge/note in the summary without opening it. **Only one line is expanded at a time**; the line just scanned/added opens automatically so qty and price stay one tap away, while the other lines stay compact.
4. Totals block (exact labels, compact 13 px rows with a 20 px total): `Subtotal (n items)` = Σ gross, `Item discounts` (−, hidden if 0), an `Add discount` link (F3) when no bill discount is set, changing to a `Discount` row with its amount once set, `Sales tax 17%` (only if tax > 0 and `tax_mode = exclusive`), `Rounding` (only if ≠ 0), **`Total to pay`**; with `tax_mode = inclusive` a small muted line under the total: `Includes Sales tax 17%: Rs 1,700`. An `Add remarks` link sits next to `Add discount`; it opens a small popup for the optional whole-bill remark (0–120 chars). Once set, a muted `Remarks: …` row with `Edit` appears under the discount row; the text is saved in the cart and printed/shared as `Remark: …`. Figures from [07 §3](../07-money-rules.md#3-bill-totals).
5. Actions row: compact `Hold` (Ctrl+H / F4), `Held bills (n)` (F6) and `Clear` (Esc, confirm if > 0 lines) buttons, a quiet `Save quote` (opens [21](21-quotations.md)), with a shorter **`Sell`** (Enter / F8, primary) at the end of the same line; its amount stays in the totals block directly above, so the button does not repeat it. With an empty bill the same button reads **`Add items`** and focuses the search, so there is no separate `Add a product to take payment` row.

## Adding items

| Input | Result |
|---|---|
| Scan barcode matching a non-deleted `product_barcodes.barcode` (or a product `sku`) | Adds 1 (or increments the existing line); beep (WebAudio, 60 ms) |
| Scan unknown barcode | Toast "No product with barcode 8964000…" with `Add product` (prefills barcode; needs `catalog.edit`) and `Quick sale` |
| Type + Enter with exactly 1 result | Adds it |
| Type + ↓/↑ + Enter | Adds highlighted result |
| After adding from a typed search | The query stays in the box and is selected, so another result can be added; a barcode scan replaces the selection and clears the box after the add |
| `*` then number in search (e.g. `3*` before scan) | Sets quantity for the next add |
| Tap tile | Adds 1 |
| Quick sale (F7) | Dialog: description (default "Item"), price (`MoneyInput`, required > 0), qty; adds a line with `product_id = null`, no stock movement, cost 0 |

Same product added twice merges into one line unless the line has a note or a price override.

## Bundles (v1.1)

A bundle is a product with `kind='bundle'`, `track_stock=0` and a fixed recipe ([08](08-products.md#bundles-v11)). The cart treats it as **one block**, but the bill stores one component sale line per item ([02 §2.16](../02-data-model.md#216-bundles-migration-0017_bundlessql)).

- **Tile:** the normal product tile with a pale monogram, the standard price and stock pill, and a muted `Bundle · N items` line under the name. No gradient, separate badge or special tile. The stock pill is the derived bundle availability (lowest tracked component stock ÷ per-bundle quantity); "Out" only when a tracked component cannot make one bundle. The bundle's own `track_stock=0` must **not** hide the pill: bundle kind overrides the normal untracked-product rule. If every component is untracked, hide the pill and append `· Made to order` to the `Bundle · N items` line.
- **Adding:** one bundle line is added, followed by its component rows:
  - header: chevron, name, a small neutral `Bundle` pill, `1 × Rs 56,500 · N items`, an amber `Only 3 in stock` badge when relevant, the line total (the bundle price), and a × that removes the whole block;
  - component rows: indented, name + total quantity only. No unit price, discount, note or remove control per component.
- **Changing:** the bundle header has one whole-unit quantity stepper, an editable bundle price and the normal `More options` group discount (the existing `QtyInput`, `MoneyInput` and Rs/% discount field in the expanded area); changing the quantity multiplies every component quantity and the group total, and changing the price or discount re-runs the component split at the new group total. A price below the bundle shelf price follows the normal price-override rule (`catalog.edit` or a manager override); the bundle discount counts in the staff discount limit and "You saved". Removing the bundle removes all component rows. Adding the same bundle again merges only if the bundle id, price and recipe snapshot match; a loose component product stays a separate line.
- **Held bills:** the group and its recipe/price snapshot are stored in the local cart. On resume or payment, if the bundle price or recipe changed (or the bundle was deleted) and the till has seen the change, show "This bundle changed — update or remove it" with those two actions. If the till had not pulled the change, the server accepts the old snapshot with the normal freshness rule.
- **Totals:** the totals block and the sale total use the component line nets; the bundle header is not a second total. The bundle saving is not a line or bill discount and does not count against the cashier's discount limit. A tiny bundle-rounding residual may appear in the sale detail as "Bundle rounding"; it is a rounding artifact, not a bundle saving or a manual discount. The cart shows the pre-discount subtotal and separate genuine item and bundle discounts. Component allocation rounding is excluded from all three figures, the staff limit and “You saved”. The stored component amounts stay unchanged.
- **One-off combinations:** keep using normal lines + a bill discount; ad-hoc bundle grouping is not part of v1.1.

Cart limit: a bundle with N components uses N of the 60 lines; a bundle may have at most 20 components. The existing 60-line message still applies. `Subtotal (n items)` counts component units (a 4-component bundle ×2 is 8 items); the bundle header shows `Bundle ×2`, so the count is not a second total.

## Validation and warnings (never block unless stated)

| Rule | UX |
|---|---|
| Qty > on hand (track_stock) | amber badge "Only 2 in stock" — sale allowed (REQ-C07) |
| Line below cost (07 §3.2) | red badge "Below cost!"; Sell requires `sale.below_cost` or override |
| Bundle group below cost | the group header shows "Below cost!" when the bundle total is below total component cost; the normal `sale.below_cost`/override applies. A profitable bundle must not show it (cost-weighted split + floor) |
| Total discount > staff limit | Sell opens override (07 §3.1) |
| Price override below sale price | requires `catalog.edit` or override |
| Bundle price | editable as one group total; below the shelf bundle price requires `catalog.edit` or an override. Component prices are derived by `priceBundle()` and are not editable individually |
| Line discount > gross | capped, field shows red border with "Max Rs 500" |
| Empty cart | The primary action reads `Add items` and focuses the search instead of opening payment; it becomes `Sell` with the first line |
| 60 lines in the cart | adding another line is blocked: "A bill can have 60 lines — take payment and start a second bill" (keeps one bill's sync ops ≤ 200, [03 §3](../03-sync.md#3-outbox)); a bundle with N components uses N lines |
| Bundle component stock | amber `Only X in stock` on the bundle header, where X is the derived bundle availability; sale allowed (REQ-C07) |
| Bundle edit while held | "This bundle changed — update or remove it" when the price/recipe changed and the till has seen the change |
| Bundle component edit/remove | no control; only the whole bundle qty/removal. A component cannot be refunded or removed separately |
| Quantity 0 | line removed (a bundle qty of 0 removes the whole group) |

Cost and margin are never shown here, except a small "Cost Rs 1,120 · margin 12%" in the expanded line for users with `cost.view` when `shop.show_cost_on_till = 1`.

## Held bills (F6)

Hold (Ctrl+H) moves the active cart into `held_bills` with an optional label (default: customer name or "Held 10:42") and clears the tab. Held bills panel lists label, time, item count, total, staff; `Resume` (into the active tab if empty, else asks which tab), `Delete` (confirm). Held bills are local to the device and expire after 7 days (warning on Home).

## Quotations (v1.2)

`Save quote` turns the current cart into a customer price offer; the full flow is in [screens/21](21-quotations.md). It opens the Save quotation dialog (customer, valid until, note/terms) and writes a `quotations`/`quotation_lines` document, never a sale. Quote mode, opened from Quotations or when editing an existing quote, shows a banner above the cart tabs; `Save quote` is the primary action and the `Sell` button is hidden. A saved quote can be converted to a normal sale from its detail page, which reopens this cart with the quoted prices. `Ctrl+S` saves the quote in quote mode.

## Recording a past sale

A cart opened from **Sales → Record past sale** shows a warning banner above the cart tabs: "Recording a past sale · <date> · <staff>", the reason, and `Cancel past sale`. Everything else is the normal Sell flow; on payment the sale uses the chosen business date and attributes the sale to the chosen cashier, while the owner is recorded as the recorder in `audit_log sale_backdated` ([10](10-sales-and-bill-detail.md#record-a-past-sale), [D-173](../decisions.md#decisions-log)). The owner is never asked for a time of day: `created_at` is the entry time, `business_date` is the chosen date.

## States

- No products: empty state "No products yet" + `Add product` and `Quick sale`.
- Search no results: "Nothing matches 'xyz'" + `Quick sale "xyz"`.
- Offline: no change (fully local), sync badge shows waiting count.
- Device not set to a branch: blocked with "Ask the owner to assign this device to a branch".

## Hotkeys

`F2`/`Ctrl+F` search, `Ctrl+1–3` cart tabs, `↑/↓` move in results or lines (the open line editor follows the selection; a bundle group moves as one block), `+`/`-` change qty of the selected line (the whole bundle when a bundle header is selected), `Delete` remove selected line (the whole bundle), `F3` bill discount, `Ctrl+H`/`F4` hold, `F6` held bills, `F7` quick sale, `Enter`/`F8` take payment (when search is empty), `Ctrl+S` save quote in quote mode, `F9` open drawer (`drawer.open`), `Esc` clear search → collapse line → clear cart (confirm), `N` new sale (clears current tab after confirm when not focused in an input).

## Acceptance criteria

1. Scanning the same barcode 3 times gives one line with qty 3 and beeps 3 times.
2. With 1,000 products, keystroke-to-results paint < 50 ms on the reference PC (REQ-B07; Playwright perf trace).
3. Cart from vector T2 ([07 §3.3](../07-money-rules.md#33-totals-test-vectors)) shows: Subtotal (2 items) Rs 45,500 · Item discounts −Rs 2,000 · Discount −Rs 500 · Total to pay Rs 43,000.
4. A line priced Rs 900 with avg cost Rs 1,000 shows "Below cost!" for a cashier, and Sell opens the manager override.
5. Three carts can be filled independently; reload keeps all three.
6. Hold, then resume on the same device restores lines, discounts and customer exactly.
7. Selling more than stock shows the amber badge and completes the sale; stock goes negative.
8. Quick sale "Repair labour Rs 500" completes with no stock movement.
9. RTL: in Urdu, cart is on the left, grid on the right, numbers remain LTR.
10. At 1920×1080 a 14-line bill shows all fourteen lines without scrolling while the active line's editor is open.
11. Adding "Starter Pack" (4 components) shows one bundle header (`Bundle`, `1 × Rs 56,500 · 4 items`, total Rs 56,500) and four indented component rows with quantities only; a following loose cable adds a normal line; the total is bundle + cable.
12. Changing the bundle qty to 2 doubles every component quantity and the bundle total; removing the bundle removes the header and all four components; no component has its own remove, price or discount control.
13. A bundle whose phone component has 3 in stock shows "Only 3 in stock" and still completes; after the sale the phone, charger, case and protector each go down by the bundle quantity; a component with `track_stock=0` gets no movement.
14. A held bundle survives reload; changing the bundle's price/recipe on another till then resuming prompts "update or remove"; after updating, the new price is used; an offline till that had not pulled the change still syncs the old snapshot.
15. The receipt for a bundle sale prints one bundle header and the component names/quantities underneath (unless the shop turns off **Show bundle contents on customer documents**, which keeps only the priced header), with no component prices and no double-counted total ([06 §4.1](../06-printing.md#41-sale-receipt-80-mm-48-columns)).
16. English and Urdu at 1280×800 and 390×844: the group, components and warning mirror correctly; numbers stay LTR; the bundle hotkeys in §Hotkeys work.
