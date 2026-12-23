# 15 — Day close

**Route** `/day-close`. Permission `dayclose.create`; seeing the expected amount before counting needs `dayclose.view_expected` (otherwise **blind count**). Per **device** (each drawer is closed separately). Formula: [07 §8](../07-money-rules.md#8-day-close) (REQ-B01).

## Reference

| Dukaan | What to learn |
|---|---|
| ![Dukaan web-day-close](../reference/dukaan/web-day-close.png) | Count cash, expected vs counted |
| ![Dukaan app-day-close](../reference/dukaan/app-day-close.png) | Desktop day close with breakdown |
| ![Dukaan app-day-close-b](../reference/dukaan/app-day-close-b.png) | Another day close state |
| ![Dukaan app-day-close-correct](../reference/dukaan/app-day-close-correct.png) | "Drawer is correct" |
| ![Dukaan app-day-closed](../reference/dukaan/app-day-closed.png) | Closed summary |

**Dukaan bug fixed by Bikri**: Dukaan's expected cash ignores money paid to suppliers from the drawer, so the drawer looks short by exactly that amount. Bikri subtracts `supplier_cash_out` (and adds `supplier_cash_in`, cash a supplier pays back for returned goods).

## Layout

Header: device name, period "From Mon 26 Oct, 9:02 AM to now", cashier. When the open period covers more than one unclosed business date (the business dates after the previous close, or since enrolment for a first close), a warning card above the count states **Open period** — "Covers 18 Dec 2026 – 20 Dec 2026 (3 days)" — and explains that one drawer count and Z-report cover all these business days; earlier days do not get separate day-close records. A normal next-day close counts as one day and shows no multi-day warning. Sales recorded after the previous close on an already-closed business date are labelled as **Post-close sales** (with their recording dates) and included in the period's expected cash rather than counted as another missed close; the same label appears on Home attention. The warning distinguishes the number of missed close business dates from the date range of included activity. Users who can see the expected amount also see an informational per-day table (date, bills, gross sales, cash sale payments) for the days with activity on this till; for blind-count users the table stays hidden until they enter the count and press Next, matching the Check section.

Steps:

1. **Count cash**: until a count is entered, show “Not counted yet” and disable Close day. An empty drawer can be confirmed explicitly or entered as zero in Total mode. The denomination grid for PKR notes and coins — 5000, 1000, 500, 100, 75 (commemorative, hidden by default), 50, 20, 10, coins 5, 2, 1 — each a count input with row total; or a single "Total counted" `MoneyInput` (toggle). Counted total shown large.
2. **Check** (after `Next`, or live for users with view_expected):

| Line | Amount |
|---|---:|
| Opening cash | 5,000 |
| + Cash sales | 43,000 |
| + Udhaar received in cash | 500 |
| + Cash put in | 0 |
| + Refunds from suppliers (cash) | 0 |
| − Refunds & cancelled bills (cash) | 3,460 |
| − Cash expenses | 300 |
| − **Paid to suppliers (cash)** | 5,500 |
| − Cash taken out | 0 |
| **= Expected in drawer** | **39,240** |
| Counted | 39,200 |
| **Difference** | **Short Rs 40** (red) / Over (amber) / "Drawer is correct" (green) |

Each line is clickable to see the underlying records.

3. **Note** (required if |difference| ≥ Rs 100) sits next to `Close day` for a count with a variance that requires a note. The sticky footer shows counted, expected and difference only after the count is known and the blind-count step has been passed.

Also shown (informational, not part of cash): card total, bank/wallet total by provider, udhaar given, bills count, refunds count.

## Writes

One `day_closes` row with every component (CHECK constraint enforces the formula), denominations JSON, note; `audit_log day_close_difference` when |difference| ≥ Rs 100; forces sync. Prints a Z-report on the receipt printer (all lines above + per-method totals + "Closed by") unless **Printer → Print Z-report after day close** is off; **Print Z-report** on the closed-day screen previews the thermal Z-report before queueing it; an A4 till opens the Option B A4 Z-report preview, and the PDF export is that A4 page for both profiles; the A4 page keeps the counted-denomination breakdown. Offers PDF/CSV export. Next period starts at this close; next opening cash = this counted cash (owner can record "Took home" as a pay-out before closing).

## States

- Unsynced ops from this device: allowed; banner "3 changes not synced yet — figures are from this device".
- Already closed in the last 10 minutes: confirm "Close again?".
- Open period covers more than one unclosed business date: warning card with covered dates and day count, per-day activity table (hidden before the count for blind-count users) and a "Close N days together?" confirmation explaining that one counted amount and one Z-report cover all days and earlier days get no separate close records. Closing still writes one `day_closes` row for the whole period and never fabricates rows for earlier days. A normal next-day close and a same-day re-close each count as one day.
- Earlier open business days with sales: Home shows one attention item grouping every previous business date with non-void sales since this device's last close (e.g. "2 open days not closed on this device: 18 Dec, 19 Dec", or "Day 18 Dec was not closed on this device" for one day). Clicking opens `/day-close`; the period simply continues.

## Acceptance criteria

1. Vector D1 produces exactly the table above and a stored row passing the CHECK.
2. Vector D2 (Dukaan screenshot case) shows "Drawer is correct".
3. Vector D3: Rs 550 cash received back from a supplier (return S2) is added to expected cash; the drawer is correct.
4. A cashier without view_expected sees the expected amount only after entering the count.
5. Change returned to customers is never counted (cash sales use applied amounts).
6. Two devices close independently; each only includes its own records.
7. Z-report prints at 58 mm and 80 mm per [06](../06-printing.md).
8. An open period covering more than one unclosed business date shows its covered dates, day count and per-day activity (hidden before the count for blind-count users), warns that one count/Z-report covers all days, and requires confirmation before closing; a normal next-day close or same-day re-close counts as one day with no multi-day warning; closing stores one `day_closes` row with no fabricated rows for earlier days.
9. Home groups every earlier business date with non-void sales activity since the last close into one day-close attention item and clears it after the period is closed.
