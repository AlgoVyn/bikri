# 12 — Customers (udhaar / khata)

**Visible name:** **Customers** in English and Roman Urdu, **گاہک** in Urdu. English keeps the credit concept as **Credit** (Urdu/Roman Urdu keep **Udhaar**/khata); the route stays `/udhaar`.

**Routes** `/udhaar` (customers), `/udhaar/:customerId` (statement), `/udhaar/chase` (chase list), modals: new/edit customer, receive payment, promise. Permissions: `payment.receive`, `party.edit`, `party.delete`. Balance rules: [07 §5](../07-money-rules.md#5-customer-and-supplier-balances). On ≥ 1280 px the customer list and the selected khata share one master–detail screen (the list is centred full-width until one is picked, with no empty placeholder); below 1280 px the statement is a full page with a back arrow.

## Reference

| Dukaan | What to learn |
|---|---|
| ![Dukaan web-udhaar-customers](../reference/dukaan/web-udhaar-customers.png) | Customer list with "owes you" totals |
| ![Dukaan app-udhaar-new-customer](../reference/dukaan/app-udhaar-new-customer.png) | New customer: name, phone (optional), address, note, credit limit ("warns, never stops a sale") |
| ![Dukaan web-udhaar-statement](../reference/dukaan/web-udhaar-statement.png) | Khata with running balance |
| ![Dukaan app-udhaar-statement](../reference/dukaan/app-udhaar-statement.png) | Desktop statement, Received money / Send reminder |
| ![Dukaan web-udhaar-receive-payment](../reference/dukaan/web-udhaar-receive-payment.png) | Receive payment |
| ![Dukaan app-udhaar-receive-payment](../reference/dukaan/app-udhaar-receive-payment.png) | Desktop receive payment |
| ![Dukaan app-udhaar-chase-list](../reference/dukaan/app-udhaar-chase-list.png) | Chase list grouped by age, with promises |
| ![Dukaan app-udhaar-reminder-bug](../reference/dukaan/app-udhaar-reminder-bug.png) | **Anti-pattern**: "Send reminder" opened an unrelated page. Bikri must open WhatsApp correctly (REQ-B04) |

## Customers list

Header cards: **Total owed to you** Rs 1,24,500 (Σ positive balances), customers owing (count), received this month. Toolbar: search (name/phone), filter `All / Owes / Over limit / In credit / Promise due`, sort (`Balance`, `Oldest unpaid`, `Name`, `Last activity`, `Credit limit`, `Promise`) with a direction button, `+ New customer` (N), `Chase list`, `Export CSV`. `/udhaar` accepts `?filter=all|owes|over_limit|in_credit|promise_due` (used by Home's over-limit attention link) and preserves search, filter, sort and page across detail/subpage round-trips for the unlocked staff session (`D-355`). Every table header also sorts: the first click uses the column's natural order (Balance highest, Oldest unpaid first, names A–Z, Credit limit highest, Promise earliest) and clicking it again reverses it; the arrow shows the direction.

Rows use one table header (`Customer`, `Balance`, `Oldest unpaid`, `Credit limit`, `Promise`) and compact cells: name, optional contact person, and phone; the balance amount only (green `In credit` for a negative balance; a zero balance shows only grey `Settled`, never `Rs 0`; screen readers still hear "Owes you Rs …" for positive balances); oldest unpaid age (`Today`, `1 day`, `45 days`); credit-limit bar with percent and limit (or `No limit`); next promise date as a pill (amber when due). Below 640 px the row stacks into a compact card with the same information. Click → statement.

## New / edit customer

| Field | Rules |
|---|---|
| Name | required 1–60; the customer/account name (use the company name for a business) |
| Contact person | optional 0–60; the person to call for a company customer |
| Phone | `PhoneInput`, optional; duplicate phone warning with link to existing customer |
| Address | 0–120 |
| Note | 0–200 |
| Credit limit | `MoneyInput`, optional; hint "Warns at checkout, never stops a sale" |
| Hard limit | switch (owner only): "Block udhaar above the limit unless a manager approves" |
| Opening balance | `MoneyInput` (create only): "Already owes from before Bikri" → `ledger_entries` source `opening` |

Changing the limit writes `audit_log credit_limit_change`. Delete: only when balance = 0 (`party.delete`).

## Statement (khata)

Header: name, optional contact person, phone (tap → `tel:`) with the address below it, balance (large), limit, oldest unpaid, promise. Buttons: `Receive money` (R), **`Print`** as its own button (previews the thermal statement or Option B A4 statement, depending on the till's printer type), `Share` (one sheet: `Payment reminder` or `Statement PDF`; WhatsApp when a phone exists, otherwise Web Share/download), and a `More` menu with `Add promise`, `Edit`, `Sell to {name}`, and `Export CSV`.

Table (newest → oldest, with the carry-forward opening balance row at the bottom): date, description ("Bill INV-A-1042 (3 items)" link (opens a read-only bill peek, D-296) / "Payment received · Cash" / "Refund on INV-A-1042" / "Opening balance"), debit (gave), credit (got), **balance after each entry**. Payment rows also show their stored reference and note as a muted secondary line under the description when present; the payment description itself is a link that opens a read-only Payment details sheet (amount, method, payment date, cashier, device, branch, reference and note), matching how bill rows open their peek. The reference is also included in the A4/PDF/Shared/thermal statement (a muted line under the payment description) and in the statement CSV `reference` column; internal notes stay on-screen/details only so they are not sent to customers. Per-customer statement date ranges persist in memory during the unlocked staff session (`D-355`). On desktop the table uses the detail pane's scroll rather than a third nested scrollbar (nor a document scrollbar behind the master–detail panes), and its header stays sticky. A long khata renders its newest 200 rows first; `Show older` appends the rows before them and the carry-forward opening balance updates to match. Date range filter (the selected date is shown only inside the field, with no separate hint line), `Export CSV`, `Print` (follows the printer type: the compact thermal slip or the Option B A4 statement; each entry is `DD/MM/YY · short description` with one signed amount, and the total is the statement closing balance). CSV, statement PDF, print and Share always use every non-cancelled row in the range in the same newest → oldest order. A **cancelled bill stays in the on-screen history** with a `Cancelled` pill on its bill row, followed by its reversing cancellation row, so the running balance still adds up; CSV, statement PDF, print and Share leave both the cancelled bill and its reversal out, and the pair nets to zero so exported balances are unchanged. The statement PDF is an Option B A4 page (the preview uses the same image): shop logo (or initial mark), name, address and phone in the header; a customer/period strip; opening, total debit, total credit and closing cards; a ruled debit/credit/balance ledger; and a generated-by footer. Every CSV, statement PDF, A4/thermal print and Share export includes bill details: each sale row is followed by one indented line per `sale_lines` entry using `name × qty · unit price each — line amount` in CSV, the statement PDF and Share, while thermal printing uses the compact one-line form `name xqty @unit price =line amount` and truncates a long name so each item stays on one line. Bill details load only for that export, not for the on-screen statement.

### Reminder message (REQ-B04)

`Share` → `Payment reminder` builds the text below and opens `https://wa.me/<E.164 without +>?text=<encodeURIComponent(message)>` in a new tab/app; `Statement PDF` attaches the Option B A4 statement. The greeting uses the contact person when present, otherwise the customer/account name. Message templates (editable in Settings → Udhaar), defaults:

- English: `Assalam-o-Alaikum {name}, your balance at {shop} is Rs {balance} (as of {date}). Please clear it at your convenience. Thank you!`
- Roman Urdu: `Assalam-o-Alaikum {name}, {shop} par aap ka baqaya Rs {balance} hai ({date}). Meharbani kar ke jald ada kar dein. Shukriya!`
- Urdu: `السلام علیکم {name}، {shop} پر آپ کا بقایا {balance} روپے ہے ({date})۔ مہربانی کر کے جلد ادا کر دیں۔ شکریہ!`

Without a phone the reminder's WhatsApp button is disabled with "Add a phone number to send on WhatsApp"; `Statement PDF` remains available for Web Share/download. A4 statements use the Option B layout; the thermal statement keeps the compact slip.

## Receive payment

Fields: amount (`MoneyInput`, prefilled with balance, selects all), method (Cash / Bank-wallet + provider / Card), reference (optional, shown for every method), date (default now; back-dating up to 7 days needs owner), note. Shows "Balance after: Rs 890". Overpayment allowed with confirm "Customer will be in credit Rs 200". Writes recipe "Customer payment"; prints a payment receipt if enabled; opens drawer for cash.

## Promises and chase list

Promise: date (required, ≥ today), amount (optional = whole balance), note. Status becomes `kept` automatically when payments since the promise ≥ promised amount (or balance ≤ 0); `broken` the day after the date if not kept (computed locally each morning; written as an upsert by the first device that notices, idempotent).

Chase list groups customers with balance > 0 by oldest-unpaid age: **0–7 days**, **8–30**, **31–60**, **60+**, plus a top group **Promise due today / overdue**. Each row: name, optional contact person, balance amount, age, last payment date, buttons `Remind` (wa.me), `Call`, `Promise`, `Receive`. The first (most urgent) row's `Receive` is the one filled primary; the rest are quiet. Group totals shown. Export CSV.

## Acceptance criteria

1. Sale with Rs 3,000 udhaar then a Rs 2,110 cash payment gives statement rows newest first with balance column 890 → 3,000 (balancing to 890 today).
2. Reminder opens exactly `https://wa.me/923001234567?text=Assalam-o-Alaikum%20Ali%2C…` (Playwright intercepts the popup URL).
3. Customer without phone: reminder disabled.
4. Promise of Rs 2,000 for tomorrow, payment Rs 2,000 today → promise `kept`.
5. Chase list group totals sum to "Total owed to you".
6. Over-limit sale shows warning on pay screen; with hard limit it requires manager PIN.
7. Customer list and statement export to CSV and statement to PDF offline; the statement `Print` action follows the configured printer type (thermal slip or Option B A4 statement).
8. Statement CSV, statement PDF, print and Share always list each sale's item name, quantity and line amount under its invoice row; a bundle prints one priced pack header (name, pack quantity, group total) with each component's name and total quantity unpriced underneath unless the shop turns off **Show bundle contents on customer documents** (then only the priced pack header prints) — never component allocations as individual prices, and the header reconciles with the component net total once. Item labels are localized in English, Urdu and Roman Urdu. The on-screen statement stays invoice-only and has no include-details option.
9. A cancelled bill appears in the screen history with a `Cancelled` pill and its reversal row; CSV/statement PDF/print/Share never include the bill or its reversal, and the exported balance is unchanged.
10. A company customer `Acme` with contact person `Sana` is searchable by `Sana`, shows `Sana` in the list and statement header, uses `Sana` in the reminder greeting, and exports `contact_name=Sana` in the customer CSV.
11. A customer payment entered with a reference (available for cash, bank/wallet and card) and note shows both under its statement row; clicking the payment description opens the read-only Payment details sheet on desktop and phone. The reference also appears in the statement CSV, A4/PDF/Shared and thermal statement, while the internal note does not.
