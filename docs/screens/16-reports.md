# 16 — Reports

**Route** `/reports`. Permission `report.view` (cashier: today only); profit figures need `cost.view`; export needs `export.data`. Formulas: [07 §9](../07-money-rules.md#9-reports-formulas). Computed on the device from Dexie (works offline, REQ-B02). Quotations are not sales and never appear in these tabs or in day close; they have their own list at [21](21-quotations.md).

## Reference

| Dukaan | What to learn |
|---|---|
| ![Dukaan web-reports](../reference/dukaan/web-reports.png) | Summary cards |
| ![Dukaan app-reports-today](../reference/dukaan/app-reports-today.png) | Today |
| ![Dukaan app-reports-7d](../reference/dukaan/app-reports-7d.png) | 7 days with chart |
| ![Dukaan app-reports-7d-b](../reference/dukaan/app-reports-7d-b.png) | 7 days, lower part (best sellers, payment mix) |
| ![Dukaan app-reports-custom-range](../reference/dukaan/app-reports-custom-range.png) | Custom range picker |

Bikri difference: every report exports to CSV and PDF (Dukaan has no export).

## Layout

Toolbar: range chips Today / Yesterday / 7 days / 30 days / This month / Last month / Custom (date range picker, no length limit; dates before the shop's first business day or after today are clamped, and a range over two years shows a non-blocking "may take a moment" note); the range is remembered on this device; branch (v2) and device filters; `Export ▾` (CSV of the current tab, PDF of the summary).

Tabs:
1. **Summary**: a first row of four KPI cards (Net sales, Profit — or Average bill when the user cannot see cost — Bills, Expenses) with amounts that step down for narrow cards and long figures (28 px for a short amount on a wide desktop, never below 13 px) so a paisa amount always stays inside its card; a compact secondary row for Gross sales and Refunds (when there are refunds in the range), Average bill, Net profit, Margin and Tax collected; daily bar chart (sold, profit line); payment mix donut (cash/card/bank-wallet/udhaar); udhaar given vs received with the refund count/amount shown once. The hourly chart appears only for a single day with 3 or more active hours; one active hour renders as a compact text row, not a near-empty card ([07 §9](../07-money-rules.md#9-reports-formulas)).
2. **Products**: best sellers by qty and revenue, slow movers (no sale in 30 days with stock > 0), profit by product (`cost.view`), by category, by brand.
3. **Stock**: stock value (avg cost), low stock, out of stock, negative stock exceptions, stock movement summary by reason, supplier returns (count always; credit and return difference only with `cost.view` — informational, not in profit).
4. **Udhaar**: total owed, aging buckets (same as chase list), top debtors.
5. **Staff** shows bills, gross sales, discounts given, refunds, cancellations and net sales by cashier. On phones each record starts with the cashier and net sales, followed by labelled values.
6. **Day closes**: list of closes with expected, counted, difference and note; totals of shorts/overs. Without `dayclose.view_expected` the expected/counted/difference columns and the expected/counted/shorts/overs totals are hidden; the list keeps date, device, cashier and note.
7. **Expenses**: total and by category, plus the itemised expense entries (date, category, payee, note, amount) so payee/note remain visible in the report.

Table headers and cells share one start alignment (left in English/Roman Urdu, right in Urdu), matching the main lists (D-214); amounts stay tabular and never truncate. On phones the top row pairs the full-width Report section picker with Export, and the active range button directly below opens a bordered filter card for presets, custom dates and the device filter. When refunds exist in the range (including refund-only days), the secondary metrics row pairs **Gross sales** with the refund count and amount while keeping the four top KPI cards compact and uniform. Charts and PDF use the same sales terms. CSV retains the historical field names below. Summary cards stay two-up, long KPI amounts step down at narrow widths and for long figures rather than spilling into the next card, and chart labels stay readable (never below 10 px); charts are simple SVG components (no heavy chart library; < 30 KB gz). Large ranges compute in a Web Worker with a progress indicator.

**Bundles.** Reports stay component-level: sold, profit, tax, best sellers and stock value use the real component sale lines; the cost-weighted split is the component revenue ([07 §3.4](../07-money-rules.md#34-bundles-v11)). A bundle product's own last-14/30-day figure sums each group's `bundle_qty` (so two bundles in one group count as two) and the group line finals. A separate `Bundles` tab/report (sold bundles, revenue, margin per bundle) is a later task, not part of the first bundle release.

**Tied results (D-393).** When quantities, revenue or profit tie, sort by the product or group key in ascending order before selecting the top ten. Use the same order for tied rows in the Products CSV. Staff with equal sales and identical display names are ordered by staff ID. Reading dates from cache in a different order must leave the rankings and CSV unchanged.

## CSV columns

`Export CSV` exports the current tab. Amounts are always rupees with two decimals (`43000.00`), quantities are decimal (`2.5`), and text is quoted when needed. Without `cost.view` the cost/profit columns are omitted.

| Tab | Header |
|---|---|
| Summary | `date,bills,sold,gross_profit,expenses,net_profit,udhaar_given,udhaar_received,tax_collected,cash,card,bank_wallet,udhaar` (one row per day, then `TOTAL`) |
| Products | `product,sku,qty_sold,revenue,cost,profit,margin_pct` (without `cost.view`: `product,sku,qty_sold,revenue`) |
| Stock | `product,sku,on_hand,min_stock,avg_cost,stock_value,status` (without `cost.view`: `product,sku,on_hand,min_stock,status`) |
| Udhaar | `bucket,name,phone,balance,age_days,promise_date` |
| Staff | `cashier,bills,sold,discounts,refunds,refunded_amount,cancelled_bills,cancelled_amount,net_sold` |
| Day closes | `date,device,cashier,expected,counted,difference,note` (without `dayclose.view_expected`: `date,device,cashier,note`) |
| Expenses | `category,amount,share_pct` |

The summary PDF (and Share) is built with the other exports in T-049; this screen ships the CSV of every tab.

## PDF

Generated with pdf-lib on the device: A4 portrait, shop logo + name, range, generated at/by, summary table, chart as embedded PNG, page numbers; Urdu text rendered via an embedded Noto Naskh Arabic subset.

## Acceptance criteria

1. "Today" Sold equals the sum of that day's bill totals minus refunds made that day.
2. Profit for T2 sale with costs Rs 38,000 and Rs 2,500 = (3,954,023 − 3,800,000) + (345,977 − 250,000) paisa = Rs 2,500.00.
3. A refund today of a bill from yesterday reduces today's sold, not yesterday's.
4. Cashier sees only Today and no profit cards or cost-derived supplier-return figures; day-close cash columns and totals need `dayclose.view_expected`.
5. 90-day report with 20,000 bills renders in < 2 s on the reference PC.
6. CSV share columns documented per tab are present and amounts are in rupees with 2 decimals (`43000.00`) — CSV never contains paisa integers.
