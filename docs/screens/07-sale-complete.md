# 07 — Sale complete

Step 2 of the pay modal. Shown after the sale is saved.

## Reference

| Dukaan | What to learn |
|---|---|
| ![Dukaan web-sale-complete](../reference/dukaan/web-sale-complete.png) | Big tick, change to give, next sale |
| ![Dukaan app-sale-done](../reference/dukaan/app-sale-done.png) | Desktop done screen with print/share |
| ![Dukaan web-receipt-printed](../reference/dukaan/web-receipt-printed.png) | Receipt preview |
| ![Dukaan app-receipt-exported](../reference/dukaan/app-receipt-exported.png) | Exported receipt (Bikri: shop logo at top — REQ-B03; only a small "Powered by AlgoVyn" line at the bottom, D-085) |

## Layout

Centered: success icon, "Sale saved · INV-A-1042", `Change to give Rs 7,000` (very large, only when change > 0), then for udhaar "Rs 3,000 written in Ali's khata · now owes Rs 8,000". Print status for a thermal till: queued / printing / printed / failed. Buttons: `New sale` (primary, Enter / N); the print action (P) is `Print receipt` before the first print, disabled while a job is queued or printing, `Retry print` for a failed job, and `Print again` after a successful print. A4 uses `Print invoice` and opens the A4 preview. A system-print receipt is shown as **Sent to print dialog**, not **Printed**, and does not mark a later receipt REPRINT. Older jobs without a recorded completion route display **Print not confirmed**. Other actions: `Share` (one sheet: receipt image or A4 invoice PDF; WhatsApp when the customer has a phone, otherwise Web Share/download), `Open bill` (goes to bill detail). A4 tills do not auto-print on this screen.

The receipt preview, receipt image and A4 PDF use the bundle block from [06 §4.1](../06-printing.md#41-sale-receipt-80-mm-48-columns): one bundle header and the component names/quantities underneath, no component prices (when the shop turns off **Show bundle contents on customer documents**, only the priced bundle header prints). This screen itself shows only the sale total, change and khata amount; the bundle header is never a second total.

The modal auto-closes to an empty Sell screen after 8 s if auto-close is on (Settings → Display; default off), and immediately on any scan (the scanned item starts the next sale).

## Acceptance criteria

1. Scanning a barcode on this screen closes it and adds the item to a new cart.
2. `Share` with `Receipt image` produces a PNG identical to the thermal layout (with logo) and opens an empty `https://wa.me/92300…` chat for customers with phones while saving the PNG to attach (no duplicate text message); choosing `A4 invoice PDF` saves/shares the Option B A4 invoice file only.
3. The first thermal print shows an original; the REPRINT mark appears only after a successful sale print. Retry uses the failed job, and A4 preview offers fit-to-page and zoom before printing.
4. Change amount matches the pay step exactly.
