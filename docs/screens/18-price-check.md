# 18 — Price

Modal from hotkey `Ctrl+Shift+P` (and the search palette). Everyone. Customers often ask "how much is this?" without buying. Product hits in the search overlay (`/`, `Ctrl+K` or the account menu row) also show the selling price, so the shell no longer has a separate Price button.

## Reference

| Dukaan | What to learn |
|---|---|
| ![Dukaan app-home](../reference/dukaan/app-home.png) | "Price" is a Home quick action |

## Layout

Large search/scan field (autofocus). Typing a name searches automatically after a short pause (a status line says "Press Enter to search" until the result arrives); scanners still commit the exact code on Enter. Result card: photo, name (English + Urdu), price (very large), stock ("12 in stock" / "Out of stock" / hidden if not tracked), other barcodes; with `cost.view`: avg cost and margin small. Buttons `Add to cart` (Enter; adds to the active Sell cart), `Scan another` (clears), `Close` (Esc). Unknown barcode: "Not found" + `Add product` (with `catalog.edit`).

On narrow cards the photo sits beside the name, followed by a full-width price and stock. Keep the sign, currency, grouped digits and paisa together in both directions.

A bundle barcode shows the bundle name, bundle price and a compact `Items: phone ×1 · charger ×1 · case ×1 · protector ×1` list; the component barcodes show the component price, not the bundle. The price check never expands the bundle into separate priced lines.

## Acceptance criteria

1. Scanning shows the card in < 100 ms after the Enter suffix.
2. Nothing is written; no audit.
3. Cashier never sees cost.
