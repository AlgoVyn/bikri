# 06 — Printing

Code lives in `packages/printer` (pure, testable) and `apps/pos/src/print` (device access, settings, job queue).

## 0. Printer-agnostic design (decision D-023)

The shop has **not chosen a printer model yet**, so Bikri must work with any ESC/POS-compatible thermal receipt printer and must not depend on one vendor or model:

- **Two direct transports, both first-class:** WebUSB (printer-class USB device) and Web Serial (USB virtual COM port / RS-232). The setup wizard (§8) tries both and keeps whichever works.
- **Two paper widths, both first-class:** 58 mm and 80 mm (80 mm is the default and the recommendation). Width drives characters per line and raster width:

  | Paper | Chars per line (Font A) | Raster width (dots) | Raster bytes/row |
  |---|---|---|---|
  | 58 mm | **32** | **384** | 48 |
  | 80 mm | **48** | **576** | 72 |

  Both values are editable per device (`kv.printer.chars_per_line`, `kv.printer.dots`) because some 80 mm printers print 42 chars / 512 dots; the test print ruler shows the right value. 44/76/112 mm stay as "advanced" presets (§2).
- **Fallback without any driver work:** browser print (`window.print()` from a hidden iframe) with 58 mm / 80 mm page CSS (§5.3). Works on every browser and every printer that has an OS driver, but cannot kick the drawer and is slower.
- **One printer per till, two document formats (D-330, D-331):** `kv.printer.kind` is `thermal` or `a4`. A thermal till uses the ESC/POS receipt/quote/refund/void/day-close slips; an A4 till uses one Option B A4 document family (sale invoice, quotation, refund, cancellation notice, supplier return, statements and Z-report). A4 pages go through the system/OS print dialog or the paired print agent's driver mode; the agent protocol accepts `paperMm: 210` for this. Long documents paginate onto real A4 sheets instead of growing one canvas. An A4 till does not auto-print and its prints are not stored in `print_jobs`.
- **Only standard ESC/POS commands** (§3). No vendor SDKs, no vendor-specific commands. Optional features that some printers lack (cut, QR, status) are switchable in settings and fail soft.
- **Urdu and any non-ASCII text are printed as raster images** (§6), so the printer needs no Urdu font or code page.
- Requirements: Chrome or Edge (WebUSB and Web Serial are Chromium-only) on a **secure context** — `https://algovyn.com/bikri/` is HTTPS, and `http://localhost` works for development.

### 0.1 Choosing a printer (help text, also in Settings → Printer → "Which printer should I buy?")

Bikri does not recommend a brand or model. When buying, check:

1. **ESC/POS compatible** (stated on the box or spec sheet). This is what Bikri speaks.
2. **USB connection** (USB-B or USB-C). Ethernet/Wi-Fi-only or Bluetooth-only printers are not supported in v1. A model that also offers a serial/virtual COM port driver gives a second way to connect (Web Serial).
3. **80 mm paper** recommended (48 characters per line, room for item names and Urdu). 58 mm works too (32 characters) and is cheaper.
4. **Raster image printing (`GS v 0`)** — needed for the logo and for Urdu; almost all thermal ESC/POS printers support it, but confirm with the test print before relying on Urdu receipts.
5. **Auto-cutter** (optional but useful) and a **cash-drawer port (RJ11/RJ12)** if a drawer will be used.
6. **Windows driver note:** on Windows the vendor driver usually claims the USB device, which blocks WebUSB; then either use Web Serial (if the driver offers a COM port), replace the driver with WinUSB (Zadig), or use browser print. Ask the seller whether a "virtual COM port" driver exists.
7. Bring a laptop with Chrome to the shop if possible and run Bikri's **Test print** before paying.

Urdu is never printed with the printer's own fonts, so "Urdu support" on the printer box does not matter.

## 1. Pipeline

```mermaid
flowchart LR
  S[Sale / refund / day close / statement] --> L[buildReceiptModel]
  L --> P{Output}
  P -->|thermal ESC/POS (raster on, default)| R[raster text (Inter/Noto) + logo + rules → GS v 0]
  P -->|thermal text-only (raster=false)| T[encodeEscPosText + logo raster]
  P -->|system / A4| H[renderReceiptHtml → window.print]
  P -->|share| I[renderReceiptCanvas → PNG → Web Share / download]
  T --> X[transport: WebUSB or Web Serial]
  R --> X
```

`buildReceiptModel(input, settings) → ReceiptModel` is pure: it turns a sale (with lines, payments, shop, branch, staff, customer) into an ordered list of blocks:

```ts
type Block =
  | { t: 'logo' }
  | { t: 'text'; text: string; align?: 'left'|'center'|'right'; bold?: boolean; size?: 'small'|'normal'|'double'|'double-height'; nowrap?: boolean; cells?: { text: string; align?: 'start'|'end' }[] }  // 'small' = Font B (§4.4)
  | { t: 'pair'; left: string; right: string; bold?: boolean; size?: 'small'|'normal'|'double'|'double-height' }       // label ... value
  | { t: 'entry'; left: string; right: string; bold?: boolean; size?: 'small'|'normal'|'double'|'double-height' }
  | { t: 'item'; name: string; qty: string; price?: string; amount: string; spanPrice?: boolean; detail?: string; breakdown?: string; bold?: boolean }
  | { t: 'rule'; char: '-'|'=' }
  | { t: 'qr'; data: string }
  | { t: 'feed'; lines: number }
  | { t: 'cut' }
  | { t: 'drawer' }
  | { t: 'image'; source: RasterSource; dither?: boolean };
```

Separator rules (`{ t: 'rule', char: '-' | '=' }`) are solid full-width lines in every output: ESC/POS prints a 2-dot (thin) or 4-dot (double) full-width `GS v 0` raster line plus a one-line feed, HTML/system print and the on-screen preview draw a CSS border, and shared images/PDFs draw a filled canvas line. Repeated ASCII dashes are never sent to a printer. Printer settings default to raster output so every text line, logo and rule reaches the printer as an Inter/Noto bitmap and matches the preview's font and spacing. Printers that answered **No** to the wizard's Urdu-raster question save `kv.printer.raster = false`; their ASCII text lines and rules fall back to ESC/POS text mode and PC437 horizontal box-drawing bytes (`0xC4` / `0xCD`) repeated to `chars_per_line`, so text-only printers still print full lines without `GS v 0`.

The same model feeds every output, and the Settings live preview renders it with `renderReceiptHtml` at the chosen width.

## 2. Paper widths

| Setting | Characters per line (Font A 12×24) | Printable dots | Raster bytes/line | Notes |
|---|---|---|---|---|
| 44 mm | 24 | 288 | 36 | rare handheld printers |
| 58 mm | 32 | 384 | 48 | common Bluetooth/USB |
| 76 mm | 40 | 512 | 64 | impact printers (raster may be unsupported — then text only) |
| **80 mm (default)** | 48 | 576 | 72 | recommended counter printer |
| 112 mm | 69 | 832 | 104 | wide receipt printers |

Stored per device in `kv.printer`: `paper_mm` is the **physical paper/head width** and `chars_per_line` is the **printer's current printable line width**. They are not the same when an 80 mm printer is still set to 58 mm: `paper_mm = 80`, `chars_per_line = 32`, `dots = 384`. `chars_per_line` and `dots` can also be overridden for 180 dpi heads (42 characters / 512 dots). Defaults: 80 mm → 48 / 576, 58 mm → 32 / 384. 44/76/112 mm are advanced presets, not tested in v1.

Bikri derives the full head width (`paperDots`) and centres the print area on it:

| Paper | Characters | Print dots | Left margin | Use |
|---|---|---|---|---|
| 80 mm / 203 dpi | 48 | 576 | 0 | full 72 mm receipt |
| 80 mm / 180 dpi | 42 | 512 | 0 | full 64 mm receipt |
| **80 mm** | **32** | **384** | **96** | **printer still set to 58 mm; centred 48 mm receipt** |
| **80 mm** | **24** | **288** | **144** | **printer column setting is 24; centred 36 mm receipt** |
| 58 mm | 32 | 384 | 0 | true 58 mm printer |

When the print area is narrower than the paper, every ESC/POS job sends `GS L <left margin>` and then `GS W <print dots>`, so the narrower receipt sits in the middle of the paper instead of against the left edge. A true 58 mm profile (paper 58, print 58) and a full-width 80 mm profile do **not** send these commands: they keep the printer's native width/margin, which is what the printer's own 58 mm setting expects. Bikri never writes the printer's NVRAM: to use the full 72 mm, set the printer's own **Printing Width Selection** to 80 mm and choose 48 characters in Bikri (D-207).

## 3. ESC/POS command reference

All bytes hex. `n` etc. are single bytes.

| Purpose | Bytes | Notes |
|---|---|---|
| Initialise | `1B 40` | Start of every job; also resets `GS L`/`GS W` |
| Code page | `1B 74 n` | `n=0` PC437 (default); Bikri sends ASCII only in text mode |
| Line spacing | `1B 33 n` | `n=36` dots for normal Font A text (1.5× the 24-dot cell), `26` for Font B small (1.5× the 17-dot cell); `72` while `double`/`double-height` is active, reset afterwards |
| Left margin | `1D 4C nL nH` | Sent only when the print area is narrower than the paper: `96` = `60 00` for an 80 mm head with a 58 mm/32-column area, `144` = `90 00` for 24 columns |
| Print area width | `1D 57 nL nH` | Sent only with the left margin above (`576` = `40 02`, `512` = `00 02`, `384` = `80 01`, `288` = `20 01`) |
| Align | `1B 61 n` | 0 left, 1 centre, 2 right |
| Bold on/off | `1B 45 01` / `1B 45 00` | |
| Size | `1D 21 n` | `00` normal, `11` double width+height, `01` double height |
| Font B / Font A | `1B 4D 01` / `1B 4D 00` | Font B (9×17: 42 chars at 58 mm, 64 at 80 mm) for `size: 'small'`; always switch back to Font A after the line. A printer without Font B prints it in Font A, which still fits |
| Line feed | `0A` | |
| Feed n lines | `1B 64 n` | |
| Raster image | `1D 76 30 00 xL xH yL yH d…` | width **bytes** = xL + xH·256 = `ceil(dots/8)` (pad the last byte with white bits), height rows = yL + yH·256; send bands of ≤ 255 rows |
| QR model 2 | `1D 28 6B 04 00 31 41 32 00` | select model |
| QR size | `1D 28 6B 03 00 31 43 n` | module size n = 6 (80 mm) / 4 (58 mm) |
| QR error level | `1D 28 6B 03 00 31 45 31` | level M |
| QR store | `1D 28 6B pL pH 31 50 30 d…` | pL/pH = len(data)+3 |
| QR print | `1D 28 6B 03 00 31 51 30` | |
| Partial cut with feed | `1D 56 42 00` | feeds to cutter then cuts |
| Full cut | `1D 56 41 00` | if partial unsupported |
| Drawer kick pin 2 | `1B 70 00 19 FA` | 25×2 ms on, 250×2 ms off |
| Drawer kick pin 5 | `1B 70 01 19 FA` | setting "Drawer pin" |
| Status (optional) | `10 04 01` | real-time status; only over Serial, ignore if no reply in 300 ms |

## 4. Receipt templates

**Branding is per shop (multi-tenant, [13](13-multi-tenancy.md)).** Every receipt, label and A4 invoice takes its shop name, address, phone, NTN, logo, header and footer only from the active shop's own `shop` / `branches` rows and `kv.logo_bitmap`, passed per call (`ReceiptShop`), never from module-level state or a deployment setting; a till holds one shop's database only (D-073), so there is nothing else to pick from. The only platform branding is the small **"Powered by AlgoVyn"** line at the bottom of customer receipts (§4.4, D-085). Printer settings (`kv.printer`) are per device.

Money format on receipts: `Rs 40,000` when whole rupees, `Rs 3,459.77` when paisa ≠ 0; grouping per `shop.number_grouping`. Text mode uses ASCII only (`x` not `×`, `-` not `·`).

### 4.1 Sale receipt, 80 mm (48 columns)

```
                [ LOGO raster ]
               BIKRI ELECTRONICS                  <- double size, bold, centre
           Shop 12, Hall Road, Lahore             <- address, centre
               Tel: 0300 1234567                  <- phone, centre
            Open daily 11am to 10pm               <- receipt_header (if set)
------------------------------------------------
                  SALE RECEIPT
------------------------------------------------
Bill                                  INV-A-1042
Date                            27-10-2026 14:05
Cashier                                    Adnan
Customer                           Bilal Hussain
------------------------------------------------
ITEM                        PRICE  QTY    AMOUNT
------------------------------------------------
Samsung A15 4/128 Blue     42,000    1    40,000
USB-C cable 1m                450    2       900
------------------------------------------------
Subtotal (3 items)                     Rs 40,900
Discount                                 -Rs 500
================================================
TOTAL                                  Rs 40,400  <- bold, double height
================================================
Cash                                   Rs 40,400  <- one row per method (if show_payment_details)
Amount tendered                        Rs 41,000
Change                                    Rs 600
         Remark: Deliver after 6 pm              <- sales.note, centred, wraps at 48
------------------------------------------------
Warranty: Samsung A15 - 365 days (till            <- lines with sale_lines.warranty_until set,
27-10-2027)                                       <- wrapped at 48 like any text block
------------------------------------------------
         Shukriya! Phir tashreef laiye.           <- receipt_footer, centre
                [ QR: bill id ]                   <- optional setting "QR on receipt"
               Powered by AlgoVyn                 <- always; Font B (small), centre, last line (§4.4)
<feed 3><cut><drawer if cash and drawer enabled>
```

**Bundle block.** A bundle sale prints one priced header and the component lines underneath, inside the same item table:

```
Starter Pack               53,500    2   107,000
  Samsung Galaxy A15 128 GB          2
  Type-C fast charger 25W            2
  Clear phone cover                  2
  Tempered glass                     2
```

- Header: the bundle name in the item column, the net per-bundle price in the price column, the number of bundles in the qty column (or in the 58 mm `<qty> x <net bundle price>` breakdown line), and `(bundle_price − bundle_discount) × bundle_qty` in the amount column, including when `show_bundle_items = 0`. The header is bold when its component rows are shown and normal weight when `show_bundle_items = 0`; this net price is the only price printed for the group, so it reconciles with `Subtotal = Σ line.net`. A manual per-pack bundle discount is reflected in this net header (and in "You saved" when enabled) rather than itemised as a separate row. Do not print the word `Bundle` on the receipt.
- Component rows: two-space indent, component name, then the **total** component quantity (`per-bundle qty × bundle qty`) under the QTY column. On 42+ columns the component name spans the item + price columns (because a component has no price) so long component names stay on one indented line, and the amount stays blank; no `x` prefix is printed on columns. 58 mm prints `  <name> x <qty>` on its own line. No component prices. If a component has more than one per bundle, append `(n each)` only when it fits; otherwise the total qty is enough.
- The bundle product itself is never printed as an item and never adds a separate amount. The totals block remains `Subtotal = Σ line.net`; the bundle header/component rows must not be summed again.
- A bundle with zero tracked components still prints its component names when bundle items are shown; the stock warning is a UI concern, not a receipt line.
- **Shop setting `show_bundle_items`.** Default `1`. When `0` (**Show bundle contents on customer documents**), print only the priced bundle header above; omit the indented component rows and any component warranty lines. The switch applies to every customer-facing output: thermal and A4 sale, quotation and refund documents, shared receipt/quote text/files, and customer statements (CSV, thermal, A4/PDF/Share). Internal screens, reports, stock history, audits, exports and backups always keep the full component breakdown.

Conditional rows: `Sales tax 17%` after Discount when `tax_rate_bp > 0` and the sale is tax-exclusive; for a tax-inclusive sale (`sales.tax_inclusive = 1`) no tax row is added, instead `Includes Sales tax 17%   Rs 1,700` is printed right after `TOTAL`; `Rounding` when `rounding ≠ 0`; `Credit (on ledger)` plus `Ledger balance now` when the bill has an udhaar part (English wording, on thermal receipts and A4 invoices alike; Urdu keeps ادھار); `Remark: <text>` when the sale has a note; `Card`/`Bank/wallet` rows with reference when used; `Customer` row only when a customer is attached; payment rows are hidden when `show_payment_details = 0`.

Column layout (42+ columns, 80 mm): columns are `ITEM / PRICE / QTY / AMOUNT` (QTY follows PRICE so bundle component names can span item + price). At 48 columns the item name is cols 1–23 (wrap to further lines, max 2), price cols 24–33 right-aligned, qty cols 34–38 right-aligned, amount cols 39–48 right-aligned; at 42 columns it is 17/10/5/10 (the sample above follows the 48-column layout exactly; text before `<-` is the printed line, at most 48 columns). The `ITEM / PRICE / QTY / AMOUNT` header is bold, as is the stacked 58 mm `ITEM / AMOUNT` header, and a rule separates the header from the first item. The unit price sits in the price column and the amount column is the plain grouped number **without the `Rs ` prefix** (line net after any line discount); overall totals, payments and Subtotal keep `Rs`. 80 mm and 42+ column receipts do **not** print the second `<qty> x <unit price>` line. 42+ column profiles use a 1.25× larger thermal body font (20 px at 512/576 dots vs 16 px on 58 mm / 32 columns; system print 2.500 mm at 80 mm / 48 and 2.857 mm at 42; preview 11.25 px vs 9 px) with the same 1.5× line height (2× Urdu). 58 mm / stacked layouts keep `Rs` item amounts and the 4-space-indented `<qty> x <unit price>[ -<discount>]` breakdown line. `pair` blocks: label left, value right, at least one space between; if too long, value on the next line right-aligned.

### 4.2 Sale receipt, 58 mm (32 columns)

```
         [ LOGO ]
     BIKRI ELECTRONICS
   Shop 12, Hall Road, Lahore
      Tel: 0300 1234567
--------------------------------
          SALE RECEIPT
--------------------------------
Bill                  INV-A-1042
Date            27-10-2026 14:05
Cashier                    Adnan
--------------------------------
ITEM                      AMOUNT
--------------------------------
Samsung A15 4/128 Blue
    1 x 42,000 -2,000  Rs 40,000
USB-C cable 1m
    2 x 450                Rs 900
--------------------------------
Subtotal (3)           Rs 40,900
Discount                 -Rs 500
================================
TOTAL                  Rs 40,400
================================
Cash                   Rs 40,400
Tendered               Rs 41,000
Change                    Rs 600
--------------------------------
 Shukriya! Phir tashreef laiye.
       Powered by AlgoVyn
```

58 mm always uses the two-line item format: an `ITEM ... AMOUNT` header row, a separator rule, name line (wrap at 32), then a 4-space-indented `<qty> x <unit price>[ -<discount>]` left and amount right. The sale, quotation and refund tables on stacked paper all show the `ITEM`/`AMOUNT` header with the separator rule below it.

A bundle at 58 mm uses the same block: the bundle name, then ` <bundle qty> x <net bundle price>` on the left and the group amount right-aligned on the next line (the amount moves to its own right-aligned line when the name wraps), then each component as `  <name> x <total qty>` without a price; when `show_bundle_items = 0`, keep only the header block. At 80 mm / 42+ columns the net per-bundle price is in the price column, the bundle quantity is under QTY, and each component name spans the item + price columns with its total quantity under the QTY column and no amount. Wrap a long bundle name over two lines; do not split the amount across the component block. The component quantities are the total for the whole group, not the per-bundle quantity.

### 4.3 Other documents

| Document | Title line | Differences |
|---|---|---|
| Refund receipt | `REFUND RECEIPT` | Shows original bill no and date, refunded lines with qty (and the original unit price in the 80 mm / 42+ price column when known), exact amount, rounding, money paid back and method (omitted when 0), `Taken off ledger` and `Ledger balance now` when there is an udhaar part, reason. A whole-bundle return prints one bundle-name header with the returned whole-bundle quantity and the group refund amount, with the component names/quantities underneath unless `show_bundle_items = 0`; component prices and the word `Bundle` are omitted. Components cannot appear as separate refund lines for a bundle |
| Cancellation notice | `BILL CANCELLED` | Original bill no, reason, replacement bill no if reissued |
| Day close summary | `DAY CLOSE` | Device, staff, period, each formula line, expected, counted, difference, denominations |
| Customer/supplier statement | `KHATA STATEMENT` | Uses the sale receipt header style: logo, bold shop name (double/double-height), shop address and phone, a rule, bold centred statement title, a rule, then key/value rows for **Customer** (plus contact name), **Phone**, **Statement period**, and **As of** (the selected `to` date or today when open-ended/all-time), then a rule before the table. Each entry prints date, description, signed amount and the closing balance is the bold double-height **Total** row — no duplicated top **Balance** heading because Total carries the closing balance. Bundle items print one priced pack header with component names/quantities unpriced underneath in the active language unless `show_bundle_items = 0` (customer statements), which keeps only the priced pack header. The entry table starts with a bold `Date / Description` and `Amount` header row on both widths, separated from the first entry by a rule; rows use the standard body text size on 58 mm and 80 mm (no smaller Font B grid). Proportional renderers (HTML, PNG/PDF, preview, raster receipts) fit roughly 1.5× the legacy character cells per line thanks to Inter; each entry keeps the date/description start and signed amount on the first line and only truly overlong descriptions wrap onto following left-aligned lines instead of pushing the amount onto its own right-aligned line. Supplier delivery rows keep the `Delivery` label with compact references (`#XXXXXX` or the distinguishing tail) without changing row font size. Usually shared as image, printable |
| Quotation | `QUOTATION` | Quote no (`QTN-…`), date, `Valid until`, customer, staff, item lines and the bundle block, totals, terms, `This is a quotation, not a tax invoice` and `Prices valid until <date>`. No payments, change or udhaar rows; not a fiscal document |
| Supplier payment slip | `PAYMENT TO SUPPLIER` | Supplier, amount, method, note, balance after |
| Supplier return slip | `RETURN TO SUPPLIER` | Supplier, linked delivery no (concise reference on thermal, keeping the distinguishing tail / `BKR-YYYYMMDD-XXXXXX` suffix), lines with qty and credit, total credit, money received back and method, reason, balance after |
| Barcode labels | — | Not ESC/POS: printed through the browser print dialog on a label printer or A4 sticker sheet, Code 128, see [screens/20](screens/20-barcode-labels.md) |
| Test page (no "Powered by" line) | `BIKRI TEST PRINT` | Paper width ruler `123456789012…`, bold/double sample, an Urdu raster line `اردو ٹیسٹ پرنٹ`, QR, "If the drawer opened, the drawer works", then cut |

A quotation uses the same shop header/footer, item table, bundle block and 58/80 mm rules as a sale, but its title is `QUOTATION` and it has a `Valid until` row. It prints no payment, change or udhaar rows; the total is the quote total. A bundle prints one priced header and (unless the shop hides bundle contents on customer documents) the component names/quantities underneath, never component prices. The quote number is `QTN-<device_code>-<seq>`, never an invoice number.

### 4.4 "Powered by AlgoVyn" line (D-085)

Owner decision (27 Oct 2026, supersedes the "no vendor branding" part of REQ-B03): every **customer receipt** ends with one small line `Powered by AlgoVyn`, centred, after the footer and the optional QR, before the feed and cut.
- Documents: sale receipt (also reprints and the reissued bill of a cancel-and-reissue), refund receipt, cancellation notice, quotation slip, and their shared image and A4 versions. Not on internal slips (day close, supplier payment and return slips), barcode labels or the test page.
- ESC/POS text fallback (`raster=false`): block `{ t: 'text', text: 'Powered by AlgoVyn', align: 'center', size: 'small' }` → `1B 61 01`, `1B 4D 01`, text, `0A`, `1B 4D 00`, `1B 61 00`. Same on 58 mm and 80 mm (18 characters fit every width).
- Raster receipts (default English and Urdu, §6): the same line drawn in Inter at about 70 % of the body size, centred, as the last row of the bitmap.
- Browser print (`window.print` fallback, §5.3) and the Settings preview: `<p class="powered-by">Powered by AlgoVyn</p>` with `.powered-by { text-align: center; font-size: 8px; margin-top: 2mm }` (58 mm and 80 mm CSS) and 9 pt on A4.
- Always the English words "Powered by AlgoVyn" (the company name, spelled exactly so), in every receipt language. Not a shop setting in v1: Settings → Receipt shows it in the preview with the note "Added by AlgoVyn".
- Golden files: the T-019 byte snapshots (`sale-basic` at 58 and 80 mm, §10) and the E2E receipt text snapshot include this line.

## 5. Transports

### 5.1 WebUSB (Windows/Linux/ChromeOS/macOS, Android with USB OTG)

```ts
// Example only
const device = await navigator.usb.requestDevice({ filters: [{ classCode: 7 }] }); // printer class
await device.open();
if (device.configuration === null) await device.selectConfiguration(1);
const iface = device.configuration!.interfaces.find(i => i.alternates[0].interfaceClass === 7)!;
await device.claimInterface(iface.interfaceNumber);
const ep = iface.alternates[0].endpoints.find(e => e.direction === 'out' && e.type === 'bulk')!;
for (const chunk of chunks(bytes, 4096)) await device.transferOut(ep.endpointNumber, chunk);
```

- Store `vendorId`, `productId`, `serialNumber` in `kv.printer`; on startup reconnect with `navigator.usb.getDevices()` (no prompt).
- Many cheap ESC/POS printers report a vendor-specific class (`0xFF`) instead of printer class 7, so the picker shows a **"Show all USB devices"** button next to the printer-class picker from the start, and the wizard uses `filters: []` automatically if the first picker was cancelled with nothing listed. After `open()`, pick the first interface with a bulk OUT endpoint if none has class 7.
- **Windows:** the vendor printer driver claims the device, so `claimInterface` fails with `SecurityError`/`NetworkError`. The setup screen explains: either install the WinUSB driver for the printer with Zadig (link in help), or use Web Serial (many printers expose a virtual COM port), or use System printing. Trade-off to state in the help: replacing the driver with WinUSB makes the printer **disappear from Windows printing**, so System printing (browser fallback) no longer works for that printer; choose either WebUSB (WinUSB driver) or Windows driver + Web Serial/System printing.
- **Linux:** the kernel `usblp` driver claims USB printers; the help text gives a udev rule granting the user access to the printer's vendor ID and a modprobe line to blacklist (or unbind) `usblp`, otherwise `claimInterface` fails.

### 5.2 Web Serial (USB-serial / virtual COM / RS-232)

```ts
const port = await navigator.serial.requestPort();
await port.open({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' });
const writer = port.writable!.getWriter();
await writer.write(bytes); writer.releaseLock();
```

Baud choices: 9600 (default), 19200, 38400, 115200; flow control none (default) or hardware (offered by the wizard if prints come out garbled or truncated). Remember the port via `navigator.serial.getPorts()` (store `usbVendorId`/`usbProductId` from `port.getInfo()` to pick the right port on startup). By default ESC/POS receipts over Serial keep ASCII lines in printer text mode (with raster rules and non-ASCII lines) because full-raster receipts are several times larger and would take seconds to tens of seconds per receipt, even at 115200 baud. Set `kv.printer.serial_raster_text = true` (or `rasterText` for the encoder) to opt into all-raster Inter text on a fast Serial link; USB and print-agent raw receipts still use all-raster text by default.

### 5.3 System printing (fallback; also for A4/office printers)

- Render `renderReceiptHtml(model, { widthMm })` into a hidden iframe and call `iframe.contentWindow.print()` (i.e. `window.print()` of the receipt document). The iframe stays mounted until the window fires `afterprint` (or a 60 s fallback), because removing it immediately cancels the asynchronous print dialog on Safari/Firefox/mobile.
- `logoUrl` accepts only a PNG/JPEG/WebP base64 data URL or a same-origin path; the iframe is same-origin, so `javascript:` and SVG data URLs are dropped.
- CSS by paper width, embedded by `renderReceiptHtml` (`packages/printer/src/html.ts`); the font size is `body width ÷ (chars_per_line × factor)` where `factor` is `0.75` normally and `0.60` on 42+ column / 80 mm profiles (1.25× larger), and Latin text uses **Inter** at medium (500) weight with tabular numerals (Noto Naskh Arabic UI for Urdu), matching the receipt preview, shared image/PDF, and raster lines; before printing the till appends `fitPageCss()` so the page is as long as the receipt (`80mm auto` is not valid CSS) (D-087):
  ```css
  /* 80 mm */ @page { size: 80mm 297mm; margin: 0 } body { width: 72mm; margin: 0 4mm; font: 2.500mm/1.5 'Inter', system-ui, sans-serif; font-weight: 500; font-variant-numeric: tabular-nums }  /* 72mm ÷ (48 × 0.60); 42 chars → 2.857mm */
  /* 58 mm */ @page { size: 58mm 297mm; margin: 0 } body { width: 48mm; margin: 0 5mm; font: 2.000mm/1.5 'Inter', system-ui, sans-serif; font-weight: 500; font-variant-numeric: tabular-nums }  /* 48mm ÷ (32 × 0.75) */
  img.logo { max-width: 40%; } .urdu { font-family: 'Noto Naskh Arabic UI'; direction: rtl; line-height: 2 }
  .rule { border-top: 1px solid #000; height: 0; margin: 1.2mm 0 } .rule.rule-double { border-top-width: 2px }
  ```
  Urdu prints as real text here (the OS driver rasterises it), so no bitmap step is needed. A4: the till's `kind = 'a4'` profile renders the Option B canvas (`apps/pos/src/print/a4Document.ts`) at A4 width, shows every page in a preview, and prints through the system/OS dialog with `@page { size: A4; margin: 0 }`; when a driver-mode agent is paired it sends each page as a 210 mm PNG instead.
- For silent printing on the counter PC: launch Chrome with `--kiosk-printing` and set the thermal printer as the Windows default with paper size "80 × 297 mm" or "Receipt". Settings → Printer → System tab shows these steps.
- Drawer kick is impossible via system printing unless the Windows driver has "open drawer after print" — the help text says so.

### 5.4 Bluetooth

v1 does not implement a Bluetooth transport. Android users use System printing with the printer vendor's print service app, or a USB OTG cable with WebUSB. (Web Bluetooth only reaches BLE printers; most cheap printers are classic SPP.) Revisit in v2.

> **Implemented as `apps/print-agent`:** a local print agent uses the installed OS print queue directly — Windows spooler `RAW` or CUPS `lp -o raw` — avoiding both the Windows USB-driver conflict and the system-print dialog. It restores drawer/cut/QR and reports spooler status for network and shared printers. See [14-print-agent](14-print-agent.md).

## 6. Logo and Urdu raster rendering

- Before drawing, `await document.fonts.load('24px "Noto Naskh Arabic UI"')` (and Inter); canvas text silently falls back to a system font if the web font is not loaded yet. Render on the main thread's `OffscreenCanvas` (fonts loaded in the document are available there; a worker would need its own `FontFace`).
- `renderReceiptCanvas(blocks, { dots, paperDots, charsPerLine, itemLayout, logo, padding })` draws the receipt on an HTML canvas `paperDots` wide (plus padding): Inter for Latin in the shared image/PDF, receipt preview, system HTML print and raster lines (JetBrains Mono is no longer used for thermal receipts), Noto Naskh Arabic UI for Urdu (line height 2), black on white, RTL text aligned right. Default raw ESC/POS receipts rasterise every text line with Inter/Noto so their printed font, weight and `RECEIPT_LINE_HEIGHT = 1.5` (2 for Urdu) match the preview; only `kv.printer.raster = false` keeps ASCII lines in the printer's built-in text font with `ESC 3 36` spacing. 42+ column thermal profiles (80 mm 42/48, 112 mm 69) draw the body at 20 px (1.25× the 16 px legacy size) across raster, shared image/PDF, system HTML and preview; 58 mm/32 and 80 mm/32/24 keep 16 px. Rules are raster in both modes. Naskh Urdu rows use `RECEIPT_RTL_LINE_HEIGHT = 2` across thermal raster, system HTML and shared image/PDF. Proportional renderers (shared image/PDF, thermal raster and system HTML) draw `double` at 2× and `double-height` at 1.5× width and height, and shared image/PDF rows reserve the matching 1.5× row height (2× for `double`), so glyph proportions stay natural without extra gaps or dominating the receipt; only raw ESC/POS text mode uses height-only (`1D 21 01`) double-height with unchanged column width.
- Logo (REQ-B03): uploaded in Settings → Receipt; on device it is cropped/resized to ≤ 576 px wide and stored as a colour RGBA bitmap on white (`kv.logo_bitmap`) with the colour PNG sent to `file_queue`/R2 and cached locally for repair. Thermal ESC/POS output scales the logo to max 40% of `dots` width and max 80 px height and Floyd–Steinberg dithers it to 1-bit at print time (the packed `GS v 0` bytes are cached in memory by logo pixels and dot width); thermal statements use a smaller 25% / 64 px mark. A4 documents/statements, shared receipt images/PDFs and on-screen previews draw the colour logo; physical thermal printers remain monochrome. Legacy grey `kv.logo_bitmap` values are upgraded automatically from the cached/queued/R2 PNG when available; a missing bitmap is lazily repaired from the cached PNG without waiting on the network. The shop-level **Show logo on receipts** switch can hide it from every receipt without deleting the upload.
- Text rasters use a simple threshold at 50% luminance (crisper than dithering). `thresholdPackedRgba` checks opacity lazily and uses an exact integer-luma single-channel fast path for opaque grayscale pixels (including the normal black/white Urdu canvas) instead of the general alpha-blended luma path, and `GS v 0` bands are written straight into the ESC/POS buffer; both keep the bytes identical to the general path.
- 1-bit conversion: each row packed MSB-first, 1 = black, row length = `dots/8` bytes. Sent as `GS v 0` bands of at most 255 rows.
- Mode rules: `language = 'ur'` → whole receipt as image. `language = 'en'` or `'roman-ur'` with `raster` on (the default) → every text line, logo and rule is rasterised on USB and print-agent raw; Serial keeps ASCII lines in text mode for throughput unless `kv.printer.serial_raster_text = true` is set, while rules and non-ASCII lines rasterise; with `kv.printer.raster = false`, ASCII lines stay in text mode and any line containing non-ASCII characters (e.g. an Urdu product name) is rendered as a raster line in place. Raster text rows trim blank top/bottom rows and emit `ESC J n` dot feeds, and `GS v 0` bytes are written straight into a pre-sized buffer. The raw encoder receives preloaded printer settings, logo and language from the queue job.
- Performance target: 80 mm Urdu receipt with 5 items rendered + sent in < 2.5 s on a 4-year-old i3.

## 7. Cash drawer

- Settings → Printer → Drawer: "Open drawer for cash sales" (default on), pin 2 / pin 5.
- Drawer bytes are appended after the cut for: cash sales (any cash portion), cash refunds, pay-ins/pay-outs, and F9 "Open drawer" (permission `drawer.open`, logged `drawer_open`).
- Card/bank-wallet/udhaar-only sales do not open the drawer.

## 8. Printer setup and test print (per device)

Settings → Printer (layout and copy in [screens/17](screens/17-settings.md#printer-settingsdevice-this-device-only)) starts with the **printer type** (`Thermal receipt printer` / `A4 office printer`, D-330). A thermal till offers **Print service**, **USB**, **Serial** and **System** connections plus the **Set up printer** wizard; an A4 till offers `Test A4 invoice`, the A4 document switches (amount in words, logo, print via agent when paired), and `Set up print agent` on desktop/laptop browsers (a phone/tablet A4 till uses the system dialog).

Wizard steps:

1. **Paper width:** 80 mm (recommended) or 58 mm, with a picture of each roll; sets chars/line 48/32 and dots 576/384.
2. **Connection:** `Print service (recommended)` → local agent, OS print queue (raw ESC/POS or driver image); `USB (direct)` → WebUSB `requestDevice({ filters: [{ classCode: 7 }] })`, with "Show all USB devices" if nothing appears; `Serial / COM port` → `navigator.serial.requestPort()` + baud; `No direct connection` → System printing. Browsers without WebUSB/Web Serial (Firefox, Safari) see only System printing, with a note to use Chrome or Edge.
3. **Test print:** sends the test page (§4.3): ruler `1234567890…` exactly `chars_per_line` wide, bold/double sample, logo, Urdu raster line, QR, cut, then drawer kick if enabled. The screen asks three yes/no questions: *Did the ruler fit on one line?* (no → offer 42 chars / 512 dots for 80 mm, or the 58 mm preset), *Is the Urdu line readable?* (no → raster unsupported: switch receipt language to English; Save stores `raster: false` so ASCII lines and rules use the ESC/POS / PC437 text fallback), *Did the paper cut / drawer open?* (no → set cut to none / check drawer pin 2↔5).
4. **Save:** stores `kv.printer = { kind: 'thermal'|'a4', transport: 'usb'|'serial'|'system'|'agent', thermal_transport?: 'usb'|'serial'|'system'|'agent', thermal_agent?: { printerName, mode: 'raw'|'driver' }, a4_agent?: { printerName, mode: 'raw'|'driver' }, paper_mm, chars_per_line, dots, raster?: boolean, serial_raster_text?: boolean, usb?: {vendorId, productId, serialNumber}, serial?: {usbVendorId, usbProductId, baudRate, flowControl}, agent?: {url, token, agentId, printerName, mode: 'raw'|'driver'}, a4?: { amount_words?: boolean }, cut: 'partial'|'full'|'none', qr: boolean, drawer_pin: 2|5, status_query: boolean, auto_print: boolean, copies: 1|2|3, print_logo: boolean, print_day_close: boolean }`.

A successful agent pairing stores its token in `kv.printer_agent_pending` immediately (before Save): the agent has already consumed the one-time pairing code, so the wizard recovers this token after a cancel or reload instead of leaving the shop locked out with `agent_already_paired`. Save clears the pending copy.

If a USB `claimInterface` fails on Windows, the wizard explains the driver issue (§5.1) and offers Serial or System printing instead of failing.

Other fields: auto-print after sale (default on), copies (1–3), print logo on this device (on; the shop-level receipt switch can also hide it), print Z-report after day close (on), QR on receipt (off), drawer pin, cut type, preview at the chosen width.

### 8.1 A4 document family (D-330)

`packages/core/src/amountWords.ts` is the shared amount-in-words helper. The Option B canvas renders a sale invoice, quotation, refund receipt, cancellation notice, supplier return, supplier delivery slip and Z-report with the same header/table/totals language; the customer/supplier A4 statement is restyled to the same white-paper, thin-navy-rule look. The sale/quote/refund/void/return use the same shop header, NTN/STRN, bundle block (one priced header, component quantities, no component prices) and payment/khata rows as the thermal documents. Urdu A4 documents and statements mirror the block layout (header, party/details, table columns, totals, payment box, words/terms/footer); numeric cells stay left-to-right inside their mirrored columns. Every manual `Print` opens a preview first: the thermal receipt image then the queue/agent, or the A4 page then the system/OS dialog or paired agent; `Share` offers the A4 PDF. Long documents split onto real A4 pages with `Page X of Y`: the renderer chooses page breaks between table/ledger rows, never slicing a tall pre-rendered canvas. The first page carries the shop header, document/party details, table columns and starts the rows; page 2 onwards omits the first-page header, document title, party/details box and statement summary cards, continuing directly with the table column header and remaining rows. The final continuation page carries any totals/payment box/terms/footer, and the logo is not redrawn on continuation pages. Each page is one PNG for the agent and one page in the PDF; sharing an already-previewed document converts those preview pages to the PDF instead of drawing the document a second time. Multi-page agent sends are capped at 12 pages or 4 MiB per batch while the agent spools each accepted batch in a bounded background job, so a slow Windows GDI queue advances and reports progress without holding the submit request open. A4 documents honour the per-device `print_logo` and `a4.amount_words` switches, plus the shop receipt footer, inclusive-tax disclosure, shop-name/logo/cashier/payment visibility toggles and the business date of a late bill. Supplier statements use `Share` for the statement PDF (Download / WhatsApp, or OS share when the supplier has no usable number), the A4 supplier-return preview and return ledger rows can share the return-slip PDF, and delivery details share the delivery-slip PDF; suppliers have no reminder flow. An A4 till accepts only an agent that advertises 210 mm support; an older thermal-only agent falls back to the system dialog rather than failing the job. Agent setup itself is desktop-OS-only; a phone/tablet A4 till uses the system dialog.

## 9. Print job lifecycle and errors

REQ-B15: the sale is committed to IndexedDB **before** any print attempt. Only thermal jobs enter `print_jobs`; an A4 print is an on-demand system/OS dialog or a paired print-agent job and is not retried from the queue.

1. After the sale transaction commits, create `print_jobs { id, sale_id, kind: 'sale', status: 'queued' }` in a **separate** Dexie transaction (best effort: if it fails, the sale is still saved and can be reprinted from Sales). A quotation is never auto-printed: when the user taps `Print`, create `print_jobs { id, quotation_id, kind: 'quotation', status: 'queued' }`; a failed quote print is retried from the quotation detail or Settings → Printer → Recent prints. Refunds, cancellations and cancel-and-reissues are never auto-printed either (D-356): the saved refund and the cancelled bill's banner offer a manual `Print` preview (thermal receipt image or Option B A4 page), the cash drawer still kicks immediately for cash paid back, and a reissued bill's Pay screen starts with `Print receipt` unchecked so the cashier ticks it only when the replacement bill should print.
2. Print service picks jobs FIFO; status `printing`; base timeout 8 s per job (a USB job's timeout scales by payload size, and a serial job's write timeout scales to the payload at the configured baud rate plus 1 s). Print jobs are loaded with the printer settings, logo and receipt language once instead of re-reading them for each stage.
3. Success → `done`. Failure → `failed` with error code (`NO_PRINTER`, `PERMISSION`, `DISCONNECTED`, `TIMEOUT`, `PAPER_OUT` if status known).
4. UI on failure: a non-blocking toast "Receipt didn't print — <reason>" with **Retry** and **Print later**; the success sheet stays usable for the next sale.
5. Settings → Printer → Recent prints lists the last 50 jobs with Retry and Cancel print for failed jobs, and Cancel print for jobs still **Waiting**. A job left in `printing` by a closed tab is marked `INTERRUPTED` on the next start and can be retried or cancelled. Cancelling deletes only that local job (waiting or failed); a job that has started printing cannot be cancelled. Cancelling a failed job clears its failed-print indicator, Home attention and retry entry until the document is printed again; the document remains printable from its screen. The section also offers Cancel waiting (N) for all queued jobs.
6. Reprint from Sales → bill detail at any time; reprints print `REPRINT` under the title.

## 10. Tests

- `escpos.test.ts`: byte-exact snapshots for the 80 mm and 58 mm sale templates above (fixture sale in `e2e/fixtures/sale-basic.json`), with the default all-raster layout ending in the small "Powered by AlgoVyn" raster row (§4.4); text-only fallback style changes are covered separately. The day-close template snapshot has no powered-by line. Add a bundle sale fixture with a 4-component bundle at 80 mm and 58 mm and a whole-bundle refund receipt; assert the bundle header, indented components, no component prices and no double-counted total. Add a quotation template at both widths with a bundle line group, a `Valid until` row, no payment rows and the `Powered by AlgoVyn` line.
- `layout.test.ts`: long names wrap, amounts right-align, pair overflow, 24/32/40/42/48/69 widths, the 42+ price column without the qty x price detail line, and the 1.25× font factor at 42+ columns.
- `raster.test.ts`: 1-bit packing of a known 16×2 bitmap; band splitting at 255 rows.
- `transports.test.ts`: fake `navigator.usb` and `navigator.serial` record bytes; both produce identical bytes for the same job; chunking ≤ 4096 bytes; timeout → `TIMEOUT`.
- Manual hardware checklist (in [10 §6](10-testing.md#6-manual-hardware-checklist-before-each-release)): run on the printer the shop actually buys — WebUSB, Web Serial (if available), System printing at 58 and 80 mm, drawer pin.
