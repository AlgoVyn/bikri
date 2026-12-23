# 04 — Home and app shell

**Route** `/`. Landing page for owners and managers after unlock; cashiers land on `/sell` but can open Home.

## Reference

| Dukaan | What to learn |
|---|---|
| ![Dukaan app-home](../reference/dukaan/app-home.png) | Today's figures + quick action tiles |
| ![Dukaan app-home-b](../reference/dukaan/app-home-b.png) | Same, later in the day |
| ![Dukaan app-home-first-run](../reference/dukaan/app-home-first-run.png) | First-run state with "add products" prompt |
| ![Dukaan web-home](../reference/dukaan/web-home.png) | Web demo home |
| ![Dukaan web-theme-dark](../reference/dukaan/web-theme-dark.png) | Dark theme |

## App shell (all screens after unlock)

- **Rail** (desktop ≥ 1024 px: brand-navy vertical rail at the start edge, 88 px, with the Bikri mark and the BIKRI wordmark; tablet/mobile: surface bottom bar with 5 items + "More"): Home, Sell, Products, Sales, Udhaar, Suppliers, Expenses, Reports. Settings opens from the account menu. Desktop items get extra vertical padding so labels and icons are not crowded. Labels stay on one line; the rail scrolls with the wheel/trackpad but its scrollbar is hidden. The active desktop item has a white/10 panel and a teal indicator. Items the user can't access are hidden. Each item has a tooltip with its hotkey (Ctrl+Shift+1…Ctrl+Shift+9).
- **Desktop shell (≥ 1024 px): rail-only.** The 88 px brand rail is the whole chrome. Clicking the **Bikri mark/wordmark** collapses the rail to an icon-only 64 px column and clicking it again expands it (device-local `bikri.rail_compact`); there is no separate compact button. The nav follows, then the **staff/status avatar** at the bottom. The avatar's status dot summarises sync health (green synced, amber offline/stale, red error/failed printer); a shop with no printer yet stays green, and its menu shows both sync and printer states in words, with links to Settings → Sync / Printer, and the **Settings** row itself. There is no Price button: product hits in search show the selling price. There is no top bar on desktop: page headers start at the page padding, and desktop master–detail workspaces fill the viewport with independently scrolling list and detail panes. The account menu and its search entry are available from the rail on every screen, including Sell.
- **Account menu:** one compact identity header (staff name; role · shop on the first line, device on the second, each part direction-isolated so Urdu keeps the role first and both lines truncate), one combined sync/printer status row that expands to the two Settings links, then Settings, Language (current value opens the three language choices), Search, Help & shortcuts, and Lock / switch user. The desktop rail opens it as a popover; phones and tablets below 1024 px open it as a bottom sheet with a close control.
- **Top bar (below 1024 px only):** 56 px surface with the screen title and the staff avatar with its status dot. The avatar opens the account menu as a bottom sheet. There is no amount-privacy eye in the bar; the Today card on Home owns that control. Sync and printer detail live in that menu. This applies to phones and tablets, **including Sell**; Sell's own search box starts below it.
- **Search overlay:** one fixed panel opened by the account menu row, `/` or `Ctrl+K`; it searches products, customers and bills by invoice no and filters the command list in the same results list, and product rows show the selling price. `?` opens the same overlay in the keyboard-shortcut mode.
- **Sync badge** states ([03 §7](../03-sync.md#7-status-shown-to-the-user)): `Synced` (green check), `Syncing…` (spinner), `n waiting` (muted, offline or pending), `Sync problem` (red; click opens Settings → Sync). Tooltip shows last successful sync time. The printer pill is neutral “No printer” (accessible label “Printer not set up”), green “Printer ready” or red “Print failed”, never colour-only.
- **No separate offline banner**: on the desktop rail, offline is shown only by the **avatar status dot** and the account-menu status row (`Offline` / `n waiting`); there is no text pill on the rail. The phone top bar keeps the compact `Offline` / `Waiting to sync` pill without a pending count; the count stays in the account menu and Settings → Sync. There is no amber “Offline” bar. Read-only and support banners still appear when those states apply.
- **Update prompt**: a short **Update** item at the foot of the desktop rail (refresh icon with a teal dot) and the same button in the phone/tablet top bar; its tooltip says "Update ready". It never auto-reloads during a sale.
- **Read-only banner** (warning colours, not dismissable, every screen including the PIN lock) while `kv.tenant_status.status = 'read_only'`, text `tenant.readOnly.banner`; actions that would save business data are hidden or disabled and show `tenant.readOnly.blocked` ([13 §7.2](../13-multi-tenancy.md#72-shop-status-active-read-only-suspended-d-080)).
- **Support access banner** (info colours, every screen) while `kv.support.until` is in the future: `tenant.support.banner` with time and reason, and `End now` for an owner on an admin device ([13 §7.5](../13-multi-tenancy.md#75-operator-support-access-d-084)).

## Home layout

1. **Welcome header**: "Welcome back, {name}" and the business date, with the branch as a chip at the end edge.
2. **Setup strip**: a compact **Get started** card with progress, the next incomplete step and its action, shown above the hero once the catalogue exists; the full three-step card is used only while the catalogue is empty.
3. **New sale hero** (right column on ≥ 1024 px; first on phones): a large primary-subtle card with a receipt icon, `New sale`, the hint "Tap to ring up items or scan a barcode" and a chevron; opens Sell. On desktop it is the compact quick action beside the register; on phones it leads the page.
4. **Quick actions** (left/main column below Today on ≥ 1024 px; after Today on phones; 1 column on phones / 2 from 640 px): Day close, Products, Sales, Quotations, Udhaar, Suppliers, Expenses, Reports. Each is a card with an icon, title and a short description ("Scan a barcode", "Manage stock", "Bills & refunds", "Price offers & conversion", …); shortcuts are in the tooltip and the `?` shortcut sheet. Settings is not repeated here; it opens from the account menu.
5. **Today** (leads the main column on ≥ 1024 px; directly below the hero on phones): the card title **Today** with the privacy eye immediately after it and the last bill time at the end edge of the title row, showing its date when the last bill was not today; **Gross sales** (gross sales billed today, always `≥ 0`) with the bill count as a plain pill beside it when bills > 0, paired side by side with **Refunds** and its refund count pill when refunds > 0. **Net sales** stays in Reports, even on days with refunds (`D-361`). Profit is available there to users with `cost.view`. A credit strip follows with Credit given, Credit received and Credit bills (the count of today's bills that used credit, even if later refunded the same day), three across from 640 px and expandable from **Credit details** on phones; the count is 18 px so it stays lighter than the money. A separate drawer footer on a subtle `surface-2` band holds Cash in drawer (only with `dayclose.view_expected`) with the hint "Expected · since last close" and a full-width `Day close` row when the user has `dayclose.create`. The register stays a single card rather than four separate tiles; separating the business-day figures from the till's drawer makes the two time scopes explicit, and its width on desktop makes the money the first thing the owner reads.
6. **Attention list** (main column, max 5): tracked products that are low (at or below `min_stock_milli`) or out of stock (`on hand ≤ 0`) ("12 items low on stock", opens `/products?stock=low`), batches expiring in 30 days (v2), udhaar promises due today, customers over limit (opens `/udhaar?filter=over_limit`), failed print jobs, sync conflicts (owner), all earlier business days with sales activity since this device's last close grouped into one day-close item ("Day 18 Dec was not closed on this device" or "2 open days not closed on this device: 18 Dec, 19 Dec", opens `/day-close`), and separately a post-close sales item for sales recorded after the previous close on an already-closed business date ("Post-close sales on 18 Dec — include them in the next close", opens `/day-close`). Card with a leading status dot and a chevron.
7. **Recent bills** (right column below the hero on ≥ 1024 px; below quick actions on phones): the shop’s last 5 bills, newest first (invoice, time, total, method chips), in a card with a `View all` link to Sales; click a row for bill detail. Empty state inside the card. Bills from every till in the shop appear; the invoice prefix shows the device.

## Privacy mode

The eye in the Home **Today** card header hides only that card's amounts and remembers the choice in `localStorage['bikri.home_today_hidden']`; it is device-local, never synced and works offline. It is separate from the device-wide privacy setting, so the rest of the app stays readable while the register figures are covered.

A device-wide privacy mode remains available from `Ctrl+Shift+H` and Settings → Scanner & display (`kv.ui.prefs.privacyMode`); it has no rail or top-bar eye. It masks every browsing screen and works offline.

- **Masked by the Today eye:** only Gross sales, Refunds, Cash in drawer and Credit given/received inside the Home Today card. Counts (bill count, refund count), last-bill time and the Day close link stay visible.
- **Masked by device-wide privacy:** Home, Reports, Sales history/detail, bill detail, Udhaar, Suppliers, Expenses, Day close, product cost/margin/stock value; every money value becomes a fixed `Rs ••••` / `−Rs ••••` (never proportional to the amount), and margin/delta percentages become `••%`. Charts are replaced by an “Amounts hidden” panel because bar heights and trend lines leak performance. The real value is not rendered, so screenshots and DOM inspection do not reveal it.
- **Never masked** in the selling flow (Sell, Pay, Sale complete), Price check or any printed receipt/label, PDF/CSV/exported or WhatsApp-reminder output: those amounts are needed to serve the customer and are already customer-facing.
- Counts, quantities, stock levels, dates and invoice numbers stay visible. This is shoulder-surfing privacy, not access control: the PIN lock and permissions (`cost.view`, `report.view`) still enforce who may see what.
- The Today eye shows an eye-off state while enabled; toggling off restores the Today amounts.

## States

- First run (0 products): replace the hero/register with a card "Add your first products" with buttons `Add product`, `Import spreadsheet`, `Add from suggested list` (electronics starter list: charger, cable, earbuds, power bank, screen protector, back cover — names only, user sets prices), followed by quick actions and the empty Recent bills card.
- Cashier without `dayclose.view_expected`: drawer cash hidden (not blurred). Profit is never shown on Home for any role.
- Offline: figures computed from local data, a small "as of this device" pill next to the date.

## Acceptance criteria

1. Gross sales, refunds and credit figures match Reports for today on the same device and branch. The Today card omits the Net sales label and amount, including when the only activity is a refund from an earlier day.
2. Hidden rail items are not reachable by URL either (redirect to `/` with toast "You don't have access").
3. `N` from Home opens Sell with focus in search.
4. Low-stock attention item counts only products with `track_stock = 1` that are at or below their low-stock alert or out of stock, and opens `/products?stock=low` pre-filtered to the same low/out list; over-limit attention opens `/udhaar?filter=over_limit`.
5. Layout works at 390×844, 768×1024, 1280×800 and 1920×1080 without horizontal scroll.
6. The Today eye hides only the Today card amounts and persists across reload; `Ctrl+Shift+H` (or Settings → Scanner & display) masks every amount on Home/Reports/Sales/Udhaar/Suppliers/Expenses/Day close. Sell, Pay, Sale complete and Price check keep their prices, and print/export output is never masked.
7. The desktop rail is 88 px wide (64 px compact), labels never wrap, nav items have comfortable vertical spacing, and the rail remains scrollable with no visible scrollbar. Clicking the Bikri mark toggles compact; the staff/status avatar sits at the bottom; Settings and Search are reachable only from the account menu.
8. The day-close attention item groups every earlier unclosed business date with non-void sales since this device's last close, formats the dates in the active language/time zone, and clears once the period is closed; post-close activity on a closed business date is reported with the same Post-close sales label used on Day close instead of as a missed close.
