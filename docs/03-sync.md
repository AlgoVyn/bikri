# 03 — Sync

## 1. Principles

1. **Local first.** The till reads and writes only IndexedDB. The network is used only to exchange ops.
2. **Append-only money.** Ledger tables (see [02 §1.1](02-data-model.md#11-table-kinds)) never conflict: each row is created once on one device with a ULID.
3. **Idempotent push.** Every action has a ULID `tx_id` and every op has a ULID `op_id`; the server records the applied transaction receipt and ignores repeats.
4. **One ordered change stream per database, read per tenant.** The server appends every applied change to `change_log` with an autoincrement `seq` and the tenant's `tenant_id`; a till pulls only its own tenant's rows by cursor (`seq` values of one tenant have gaps where other tenants' changes sit, which is fine).
5. **Server is the meeting point, not the authority for selling.** The server never rejects a valid sale because of stock or credit.
6. **A till belongs to exactly one tenant.** The tenant comes from the device token on every request (never from the body). Every read and write the sync handlers make is scoped to that tenant ([13 §5](13-multi-tenancy.md#5-tenant-scoping-rules-for-implementers)); the till's Dexie database holds only that tenant ([02 §3](02-data-model.md#3-dexie-schema-till)).

## 2. Op format

```ts
// packages/core/src/schemas/sync.ts (example)
// every op also carries tx_id: the outbox's transaction id (D-054), so the server can keep one user action together (read-only cutoff, 13 §7.2)
type Op =
  | { op_id: string; tx_id: string; tbl: LedgerTable; kind: 'insert'; row: Record<string, unknown> }
  | { op_id: string; tx_id: string; tbl: MasterTable; kind: 'upsert'; row: Record<string, unknown>;
      base_rev: number;            // 0 when creating
      changed_fields: string[] }   // fields the user changed (empty when creating)
  | { op_id: string; tx_id: string; tbl: MasterTable; kind: 'delete'; row_id: string; base_rev: number };
```

- `row` contains **all columns of the table known to that app version** except server-managed ones (`rev`, and `products.avg_cost`, which the server ignores on input). `row` never contains `tenant_id`; if it does, the server drops the key and uses the token's tenant. `bundle_items` is an ordinary master table; a bundle product is an ordinary `products` row with `kind='bundle'`.
- `kind: 'delete'` sets `deleted_at` (soft delete).
- The op envelope is validated with Zod on the server; the till writes typed `WireOp`s and the revoked-device import parser checks the file shape. The row itself is checked structurally by the Worker (known columns, scalar/safe-integer values, bounded strings) and by the D1 `STRICT`/`CHECK`/foreign-key constraints; the client checks pulled rows with `assertServerRow`. There are no per-table Zod row schemas ([D-170](decisions.md#decisions-log), [04 §4](04-api.md#4-request-validation)).
- Allowed `tbl` values: the master and ledger tables of [02 §1.1](02-data-model.md#11-table-kinds) only; any server-owned or unknown table → `rejected` / `UNKNOWN_TABLE`. On ledger inserts the server ignores client values for derived columns (`sales.status`).
- `change_log.op` is `upsert` for every insert or update (including a ledger row's first insert) and `delete` for soft deletes.

**Push result handling (client):** `applied` → delete the outbox entry; `conflict_merged` → delete it (the merged row arrives with the next pull); `rejected` → keep it with `status: 'failed'`, `last_error = error_code`, never auto-retried (Settings → Sync offers Retry after the user fixes the data, or owner Discard); ops missing from `results` → stay `pending`. HTTP 401 `DEVICE_REVOKED` → stop syncing ([§8](#8-device-revocation-and-data-loss-window)); 403 `TENANT_READ_ONLY` → enter read-only mode, keep every op pending ([13 §7.2](13-multi-tenancy.md#72-shop-status-active-read-only-suspended-d-080)); 409 → show "Update the app"; 413/5xx/network → backoff (§6), nothing changes locally.

## 3. Outbox

- Every repository write adds one outbox entry per row in the **same Dexie transaction** as the row itself: `{ seq (auto), op_id (ULID), tx_id (ULID shared by the transaction), tbl, kind, row_id, row, base_rev, changed_fields, created_at, status: 'pending', attempts: 0 }`.
- Several edits of the same master row while still pending are **coalesced**: the newer op replaces the older pending op's `row`, unions `changed_fields`, keeps the older `base_rev`. An op that has **ever been sent** (`sent_at` set) is never coalesced again: a lost response may have left its transaction in `applied_tx`, so the newer edit gets a fresh op id and `base_rev`. A later pull applies or merges it normally.
- Every entry carries `tx_id` (one ULID per Dexie transaction, i.e. per user action). Entries are pushed in `seq` order, in batches of up to **200 ops** and **512 KB** of JSON, and a batch is only cut **between** transactions, so all rows of one action (a refund with its payment and ledger entry, an override with its audit row) always arrive in the same push. To guarantee that, no transaction may write more than 200 ops: bills, refunds, deliveries and supplier returns are limited to **60 lines** (≤ ~190 ops), product import writes chunks of 50 rows and bulk price update chunks of 100 products per transaction. A bundle create/edit writes one product, at most 20 `bundle_items` and its audit rows, well inside the limit; a bundle sale is just its component sale lines and stock movements. The repository layer asserts this limit in tests.
- After a successful push, acknowledged entries are deleted (not kept) and `kv_runtime.last_push_at` is set. Settlement writes the live rows, `pull_shadow` changes and revision updates as one `bulkPut`/`bulkDelete` pass per store instead of one `put`/`update` per op; a batch's restore-point rule is unchanged. A push with no pending or sending row skips the reclaim transaction entirely (two indexed counts and return).
- An entry rejected by the server (`result: 'rejected'`) stays with `status: 'failed'` and `last_error`; the avatar status dot turns red and Settings → Sync lists failed ops with the error and a "Discard" (owner only) or "Retry" action. Failed ops do not block later ops. Retry reads the rejected transaction through the `tx_id` index and rewrites its rows in one `bulkPut`.

### Owner recovery of rejected sales (D-367)

Settings → Sync offers **Recover sales and closes** for failed sale transactions on this till with `CONSTRAINT_FAILED` or `FORBIDDEN`. The owner reviews invoice numbers and counts. On confirmation the repository checks the current staff row, writable device and reviewed op ids again in one transaction. It requeues those bills and subsequent failed day closes with fresh op ids, keeping their original sequence, transaction ids, timestamps and row data. Offline approvals survive reconnect. A new rejection removes approval so an ordinary Retry cannot inherit it.

The Worker requires the same tenant, till, transaction and full set of rejected op ids from the retained receipt. New sale rejection receipts store an internal SHA-256 digest of the ordered rows and original op timestamps. Earlier receipts have no digest and require the approving owner to be the recorded seller. An entry-day sale can retain its original date after later pulls. A simple line may retain a higher average-cost snapshot if the same push did not calculate its cost. The normal checks still apply to intentionally backdated sales, lower costs, bundles, payments, stock, permissions and drawer totals. Each recovered sale writes a server audit named `sale_recovered` and republishes affected products at their existing revision. A replay uses the applied receipt. Closes use ordinary validation, with the preceding payments available in sequence.

## 4. Protocol

API paths in this doc are relative to the `/bikri` base path (full URL `https://algovyn.com/bikri/api/...`, see [01 §1.1](01-architecture.md#11-url-layout-and-the-path-convention-used-in-these-docs)).

### 4.1 Push — `POST /api/sync/push`

Request:
```json
{
  "device_id": "01JC0Z8K3V7R1M2Q4S6T8V0X2Y",
  "schema_version": 11,
  "app_version": "1.2.26",
  "ops": [
    { "op_id": "01JC1A...", "tbl": "sales", "kind": "insert", "row": { "id": "01JC1A...", "invoice_no": "INV-A-1042", "...": "..." } },
    { "op_id": "01JC1B...", "tbl": "products", "kind": "upsert", "base_rev": 3, "changed_fields": ["price"], "row": { "id": "01J9...", "price": 155000, "...": "..." } }
  ]
}
```

Server algorithm (`apps/api/src/sync/applyOps.ts`). `T` = the tenant of the authenticated device; every statement below binds `tenant_id = T` (through `tenantDb`, [13 §5](13-multi-tenancy.md#5-tenant-scoping-rules-for-implementers)):
0. Tenant gate: tenant `status` must be `active` or `read_only` (`suspended` → `403 TENANT_SUSPENDED`; `maintenance` → `503 MAINTENANCE`); a push from a `support` device → `403 FORBIDDEN`; today's `tenant_usage` row is read with the device-token lookup (one D1 query, no extra round trip): at or above `daily_write_budget` → `503 TENANT_QUOTA` with `Retry-After` until 00:00 UTC ([13 §6](13-multi-tenancy.md#6-free-tier-budget-per-shop)). The client keeps its ops in all these cases.
   - **Read-only cutoff** ([13 §7.2](13-multi-tenancy.md#72-shop-status-active-read-only-suspended-d-080), D-080): ops are eligible only when their transaction's `created_at` is at or before `read_only_seen_at + 10 min`; before the device has learned the status (`read_only_seen_at IS NULL`) the server uses `status_changed_at + 10 min` instead, and it records `read_only_seen_at = now` in the same batch — including when every op is ineligible and the push ends in 403, so a later `/me` or pull cannot widen the window. The rest are not processed and are omitted from `results` (step 7), so they stay pending on the till. No eligible op → `403 TENANT_READ_ONLY`. After the first refusal, the till pulls and retries once against the acknowledged cutoff. A second refusal holds that queue while pulls continue. Reactivation, a changed queue or a manual sync permits another attempt.
1. Reject if `schema_version` < server `MIN_CLIENT_SCHEMA` (Worker var) → `409 SCHEMA_OUTDATED` (client must update the app first; it keeps the ops). Clients with `MIN_CLIENT_SCHEMA ≤ schema_version ≤ SCHEMA_VERSION` are accepted, which is what makes additive migrations safe while old cached tills are still running ([09 §5](09-backups-and-ops.md#5-routine-operations)). `MIN_CLIENT_SCHEMA` is raised only when a migration is not backward compatible.
2. Validate the whole **body envelope** with Zod (`PushBody` in `apps/api/src/sync/opSchema.ts`); reject the batch on structural errors (`400`). Row payloads are not parsed with per-table Zod schemas: `writableColumns` applies the known-column allow-list, `checkOp` applies the scalar/safe-integer/4,000-character and table-specific checks, then D1 enforces `STRICT`, `CHECK` and composite foreign keys ([D-170](decisions.md#decisions-log), [04 §4](04-api.md#4-request-validation)). A sale whose `business_date` is earlier than the op's business date must carry a `sale_backdated` audit row in the same batch; the Worker checks the recorder's `sale.backdate`, the attributed staff/date/reason and the no-future-date rule ([D-173](decisions.md#decisions-log), [D-174](decisions.md#decisions-log)). Bundle master rows and sale-line bundle groups get the extra structural/recipe checks in [04 §5](04-api.md#5-server-side-checks-beyond-the-request-envelope).
3. Look up the transaction receipt in `applied_tx` by `tx_id` (one row per user action, with the per-op answers in `results_json`, chunked by 100 because D1 allows 100 bound parameters). An applied receipt answers every op in its transaction without re-applying. A **rejected** receipt answers only the op ids it names; a Retry after a fix generates fresh op ids and is allowed to re-plan. If a guarded write is lost in the retry round, re-read the receipt before re-planning: a concurrent retry may have committed between the first read and the batch.
   Transactions are processed in **push order** (the outbox's `seq`), the order the till performed them; a delivery rung before a sale must be planned before that sale so its average cost is the one the sale was checked against. Foreign-key safety inside one request comes from sorting the **statements** of the batch parents-first (see step 5), not from reordering transactions.

4. For each remaining op, build statements:
   - **insert (ledger):** `INSERT INTO <tbl> (tenant_id, ...) VALUES (?1, ...) ON CONFLICT(tenant_id, id) DO NOTHING`. A row whose references point at ids that exist only in another tenant fails the composite foreign keys and is `rejected` / `FOREIGN_KEY`. Check-constraint failures abort the batch (step 5) and end up as op `rejected` with `CONSTRAINT_FAILED`.
   - **upsert (master):** read current rows (one batched read before building writes). If absent → insert with `rev = 1`. If the row exists → update only `changed_fields` plus `updated_at`/`updated_by` (never every column in `row`: a permitted `last_cost` update must not smuggle in a price change), `rev = rev + 1`. If `current.rev != base_rev` → **merge** the same field list and insert a `sync_conflicts` row with `resolution = 'merged'`. Result `conflict_merged`.
   - **Optimistic guard (D1 has no interactive transactions):** every UPDATE carries `WHERE tenant_id = ?1 AND id = ?2 AND rev = ?<rev read in this request> AND NOT EXISTS (SELECT 1 FROM applied_tx WHERE tenant_id = ?1 AND tx_id = ?<tx> AND result = 'applied')`. The transaction guard closes the race where a concurrent retry of the same action commits after this request read the receipt; a rejected receipt does not block a Retry with fresh op ids. After the batch, any guarded UPDATE whose `meta.changes = 0` means another push changed (or applied) the row in between; re-read the receipt and the current revision, then apply the op once as a merge or answer it from the receipt.
   - **delete (master):** set `deleted_at = now`, `rev = rev + 1` (no-op if already deleted).
   - Permission check per op ([05 §5](05-auth-and-roles.md#5-server-side-enforcement)); failure → `rejected` / `FORBIDDEN`.
   - Append `change_log (tenant_id, tbl, row_id, op, row_json, device_id, at)` with the row **as stored**, built inside the same batch with `INSERT INTO change_log (...) SELECT tenant_id, ?, id, ?, json_object('id', id, 'name_en', name_en, …all columns except tenant_id…), ?, ? FROM <tbl> WHERE tenant_id = ?1 AND id = ?` placed after the write (generated per table from `packages/db/src/tables.ts`; `json_object` takes at most 32 arguments per call in D1, so tables with more than 16 columns nest `json_insert(json_object(…16 pairs…), …up to 15 more pairs…)`).
   - Side effects: recompute `sales.status` for refunds/voids; recompute `products.avg_cost` for movements with `unit_cost` ([07 §7](07-money-rules.md#7-cost-weighted-average)) and append their `change_log` rows; raise `devices.last_invoice_seq` for an applied sale and `devices.last_quote_seq` for an accepted quote. Every server-authored insert/update also carries the same applied-tx guard, and the one `applied_tx` receipt is appended **after** the side effects. A concurrent retry that loses the main `ON CONFLICT` therefore writes no stock movement, audit row, conflict or cost update either.
5. Execute everything in **one `db.batch()`** (atomic; a batch counts as one query against the free plan's **50 queries per Worker invocation** limit). The statements are sorted parents-first (D-104), so foreign keys hold without `PRAGMA defer_foreign_keys`. If the batch fails as a whole (e.g. a CHECK or FK violation), **bisect**: split the failing ops in halves and retry each half as its own batch, recursively, until the bad op(s) are isolated and marked `rejected` (record the rejection in one `applied_tx` row so the same ids are not retried; a Retry with fresh op ids may re-plan). Stop when the request has used 40 D1 calls.
6. Usage: the last statement of every batch is `INSERT INTO tenant_usage (tenant_id, day, pushes, rows_written, rows_read) VALUES (?1, <UTC day>, 1, ?, ?) ON CONFLICT (tenant_id, day) DO UPDATE SET` the three counters `+ excluded.…`, with the rows the previous batches of this request reported in D1's `meta` (the counter lags by one batch; good enough for a budget).
7. Ops that were not processed (call budget exhausted, or a guarded update lost twice) are simply **omitted from `results`**; the client keeps them `pending` and sends them again on the next push. The response always lists results in the same order as the processed ops.

Response:
```json
{
  "results": [
    { "op_id": "01JC1A...", "result": "applied" },
    { "op_id": "01JC1B...", "result": "conflict_merged", "server_rev": 5 }
  ],
  "server_time": 1793050000000,
  "latest_seq": 48213,
  "tenant_status": { "status": "active", "since": null },
  "support": null
}
```

### 4.2 Pull — `GET /api/sync/pull?since=<seq>&limit=500`

The till sends `X-Bikri-Schema: <CLIENT_SCHEMA_VERSION>`; a value below `MIN_CLIENT_SCHEMA` (or a missing header) answers `409 SCHEMA_OUTDATED`, so an old cached till cannot write data it does not understand into IndexedDB (it must update before pulling).

**Bundle rollout gate.** A client whose `X-Bikri-Schema` is below the bundle schema does not receive `products` rows with `kind='bundle'` or any `bundle_items` rows from pull or snapshot. The pull advances its cursor over those changes; the old client therefore cannot add a bundle as a normal product and under-count component stock. A new till's bundle sale is still pulled by an old till as ordinary component lines (the old client ignores the extra `bundle_*` columns); the old till can read the bill but the Worker rejects a refund that touches only part of a `bundle_group` ([04 §5](04-api.md#5-server-side-checks-beyond-the-request-envelope)). A whole-bill refund/void still works because it includes every component line. An old client cannot reissue a bundle bill: the new sale must reproduce the replaced sale's bundle groups, so the Worker rejects a `replaces_sale_id` reissue that drops the bundle metadata. The gate is removed after the 14-day client compatibility window.

**Quotation rollout gate.** A client whose `X-Bikri-Schema` is below client schema 10 does not receive `quotations` or `quotation_lines` rows from pull or snapshot; the pull advances its cursor over those changes. The old till therefore sees no quotes and cannot edit or convert one. A quote converted on a new till produces an ordinary sale, which an old till pulls normally; the old till simply cannot see the quote link. The gate is removed after the 14-day client compatibility window.

```sql
SELECT seq, tbl, row_id, op, row_json FROM change_log WHERE tenant_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3;  -- index change_log_tenant_seq
```

The page and the tenant's `change_log_floor` are read in one `db.batch()` (two D1 round trips per poll including the token lookup), and the response embeds SQLite's stored `row_json` directly instead of parsing and re-stringifying every row. If `since < tenants.change_log_floor` of the caller's tenant (those changes were pruned, [§4.4](#44-retention-pruning-and-stale-tills)), the server answers `410 SNAPSHOT_REQUIRED` with `details: { change_log_floor }` and the till runs a snapshot ([§4.3](#43-snapshot--get-apisyncsnapshot)) instead.

Response:
```json
{
  "changes": [
    { "seq": 48190, "tbl": "products", "op": "upsert", "row": { "id": "01J9...", "rev": 5, "avg_cost": 112000, "...": "..." } },
    { "seq": 48191, "tbl": "sales", "op": "upsert", "row": { "id": "01JC1A...", "status": "part_refunded", "...": "..." } }
  ],
  "next_since": 48191,
  "has_more": true,
  "server_time": 1793050000000,
  "restore_epoch": "1",
  "restore_point_at": 0,
  "poll_after_ms": 60000,
  "tenant_status": { "status": "active", "since": null },
  "support": null
}
```

`restore_epoch`, `restore_point_at`, `poll_after_ms`, `tenant_status` and `support` are the caller's tenant's values (`tenants` row); a restore, status change or support grant of one shop never disturbs the tills of another. The till saves `tenant_status` and `support` in `kv` and switches read-only mode and the banners on or off ([13 §7.2](13-multi-tenancy.md#72-shop-status-active-read-only-suspended-d-080), [§7.5](13-multi-tenancy.md#75-operator-support-access-d-084)). If `restore_epoch` differs from `kv.restore_epoch` (the pull response also carries `restore_point_at`, epoch ms of the data the server was restored to), the client runs **restore recovery** before anything else:
1. Re-enqueue every ledger row **this device created** (`device_id` = own id) with `created_at ≥ restore_point_at` as fresh `insert` ops (new `op_id`s; the server ignores rows it already has via `ON CONFLICT(id) DO NOTHING`). A tenant with a real restore point (`restore_point_at > 0`) treats rows created at or after that point as recovery rows, so their original action day is still accepted for the backdate, void and cashier-reversal rules even after the recovery snapshot advances the device's pull watermark. Also re-send every master row created, updated or deleted after the restore point (new customers, products, staff, …) as `upsert`/`delete` ops; without them the recovered ledger rows would fail their foreign keys or permissions, and the restore would silently discard work done after the restore point. Master rows already pending in the outbox keep their original op. A new staff row is grouped with the rows that reference it, because the Worker plans one push against the state before the push.
2. Keep the outbox; clear all synced tables and caches; run a snapshot ([§4.3](#43-snapshot--get-apisyncsnapshot)); then push the outbox.
3. Never lower the invoice or quote counter: `kv.invoice_seq = max(kv.invoice_seq, max local sales.invoice_seq for this device, devices.last_invoice_seq)` and `kv.quote_seq = max(kv.quote_seq, max local quotations.quote_seq for this device, devices.last_quote_seq)`, so no invoice or quote number is ever issued twice.
4. Save the new `kv.restore_epoch`.

This turns the restore "loss window" into: only rows created on devices that no longer exist (or whose browser data was cleared) are lost. See [09 §3](09-backups-and-ops.md#3-restore-procedures).

Client merge (`apps/pos/src/sync/pull.ts`), one Dexie transaction per page:
- For each change, skip it if the row's `id` has a **pending** outbox op that is newer (local edit wins locally until the push result arrives; the next pull brings the merged row).
- Otherwise `put` the row (full replace). For ledger rows, also update `stock_levels` / `party_balances` caches **only if the row was not already present** (rows created on this device are already counted).
- A skipped server row is stored in local-only `pull_shadow` (`[tbl+id]` → `{ row, source: 'local' | 'server' }`). A `local` shadow is the pre-edit restore point; a `server` shadow is the pulled row parked while a local op is pending. When the pending op is acknowledged, delete a local shadow. Apply a server shadow if its `rev` is at least the `server_rev` of the acknowledged op (and newer than the local row): the cursor is already past that `change_log` row, so waiting for the next pull can leave stale fields forever. If another op for the same row is still pending, keep (or replace with the applied row) the shadow so discarding that newer op has the correct restore point. When an op is `rejected` and later discarded, write the shadow row locally unless a newer op still owns the row, so the till never keeps a value the server refused and never overwrites newer work.
- Save `kv.pull_cursor = next_since`. If `has_more`, fetch the next page immediately.
- When two tills void the same bill offline, the server void wins. Remove the losing local void, its payouts, credit reversal, restocks, audits and matching outbox entries, then rebuild caches. Keep any replacement invoice and its children for owner review in [Settings → Sync](screens/17-settings.md). Confirming a separate sale gives that document fresh transport ids and clears the outgoing `replaces_sale_id` so normal sale checks apply.
- `devices` and `sync_conflicts` rows are also pulled (read-only on the till), so bills can show an over-refund warning and Settings → Sync can list conflicts offline. A bill looks its conflicts up by the `[tbl+row_id]` Dexie index (the conflicted refund/line/void id), not by parsing every conflict's `fields_json`. Local retention trims resolved conflicts after 90 days; `needs_owner` rows stay until acknowledged.

Initial sync (new device, restore, or a till whose cursor is older than the prune floor) always uses the **snapshot** below, never `pull?since=0`, because `change_log` older than 30 days is pruned.

### 4.3 Snapshot — `GET /api/sync/snapshot`

Requires the same `X-Bikri-Schema` header as pull. A consistent-enough copy of every synced table, paged per table, followed by a normal pull from the snapshot's cursor.

1. `GET /api/sync/snapshot` (no query) → `200 { "snapshot_seq": 48213, "tables": [ { "tbl": "shop", "rows": 0 }, { "tbl": "products", "rows": 0 }, … ] }`. `snapshot_seq` = `MAX(seq) FROM change_log WHERE tenant_id = ?1` (or the tenant's `change_log_floor` if it has no log rows) read **before** any rows. The start deliberately does **not** run `COUNT(*)` per table: that pass reads every row, is charged to the same per-shop read budget as the pages, and made a large snapshot (or the owner export) block itself before the first page. `rows` is `0`/unknown; progress is reported as rows downloaded. Tables, in this order (parents before children): `shop`, `branches`, `devices`, `staff`, `categories`, `products`, `bundle_items`, `product_barcodes`, `customers`, `suppliers`, `expense_categories`, `promises`, `sales`, `quotations`, `quotation_lines`, then the remaining ledger tables of [02 §1.1](02-data-model.md#11-table-kinds), then `sync_conflicts`. The quote tables sit after `sales` because `quotations.converted_sale_id` is a composite FK to a sale; they are master rows but are the one exception to master-before-ledger order. Soft-deleted master rows are included (history refers to them). `devices` rows exclude `token_hash` and `enrolled_by`. No row carries `tenant_id`.
2. For each table: `GET /api/sync/snapshot?tbl=<tbl>&after=<id>&limit=500` → `200 { "tbl": "products", "rows": [ {…}, … ], "next_after": "01J9…", "has_more": true }` from `SELECT <columns except tenant_id> FROM <tbl> WHERE tenant_id = ?1 AND id > ?2 ORDER BY id LIMIT ?3` (primary key `(tenant_id, id)`) (`limit` 1–1000). Rows have exactly the shape of `change_log.row_json`. For a client below the bundle schema, `bundle_items` is skipped and product pages add `AND kind <> 'bundle'`; for a client below schema 10, `quotations` and `quotation_lines` are skipped.
3. Pull, snapshot and restore recovery share the per-tenant Web Lock `bikri-pull-<tenant_id>`, so two tabs cannot advance the same cursor or clear tables under each other. The till writes each page in one Dexie transaction with the **same merge rules as pull** (§4.2: rows with a pending outbox op are skipped into `pull_shadow`; nothing is deleted), and saves progress in `kv_runtime.snapshot_state = { seq, tables, index, after, done }` so an interrupted snapshot resumes where it stopped (also after a reload). The next page is fetched while the current page is written to IndexedDB. Selling keeps working during a snapshot: the till's existing data stays in place and is only overwritten row by row.
4. Snapshot pages do not maintain `stock_levels` / `party_balances` row by row; when all tables are done the till rebuilds both caches once from the local movements and ledger rows (02 §3.2), sets `kv.pull_cursor = snapshot_seq`, deletes `kv_runtime.snapshot_state`, sets `kv.last_full_sync_at`, then pulls normally. A restore recovery skips that rebuild and lets the recovered-outbox replay do it once, so the two never run back to back. Changes written while the snapshot was running have `seq > snapshot_seq`, so the pull re-applies them in order; pages read later may already contain newer rows, which the pull simply rewrites with the same or newer values.

Progress UI: full-screen on a new device ("Downloading shop data… 12,400 rows"), a non-blocking banner on a till that already has data. Cost: one Worker request per 500 rows; a 300,000-row shop is ~600 requests and 300,000 D1 rows read (inside the daily free limits, but 6 % of the account's read budget: snapshots of large shops count against the shared budget, [13 §6](13-multi-tenancy.md#6-free-tier-budget-per-shop)). The owner server export uses the same paging and also reports downloaded rows.

### 4.4 Retention, pruning and stale tills

A Worker **Cron Trigger** (`"triggers": { "crons": ["0 22 * * *"] }` = 03:00 Asia/Karachi, two hours before the 05:05 PKT nightly D1 export; 1 of the account's 5 free cron triggers) runs `apps/api/src/cron/prune.ts` in the Worker's `scheduled()` handler:

The prune covers **all tenants in one run** (still one cron trigger), with per-tenant floors, and stays within the Free plan's 50 D1 queries per invocation and the account's daily write cap: it reads today's total `tenant_usage.rows_written`, leaves 10,000 rows of headroom below the 100,000/day limit, and stops before a write would cross that budget. A run that stops early continues the next night:

1. `cutoff = now − 30 days`. Each tenant's latest `change_log_watermarks` row at or before the cutoff day gives its `target`; the run records today's `MAX(seq)` per tenant only when it advanced past the latest stored watermark. The first run after deploy derives the cutoff mark once from that tenant's log. No per-row `(tenant_id, at, seq)` index is kept.
2. Per tenant, delete in chunks, each chunk one `db.batch()` that also moves that tenant's floor: `DELETE FROM change_log WHERE tenant_id = ?t AND seq > ?floor AND seq <= ?upto` (`upto` = the 5,000th seq above the floor, capped at `target`, and the chunk is shrunk to the remaining write budget) + `UPDATE tenants SET change_log_floor = ?upto WHERE id = ?t`. At most 50,000 rows per night across tenants; tenants are served round-robin from where the last run stopped (`meta.prune_cursor`), so one big shop cannot starve the others.
3. Delete `applied_tx` rows older than 90 days (index `applied_tx_at`, chunked by `rowid` in 5,000-row batches, up to 20,000 per run). Receipts are kept 3× longer than the change log so a till that was offline for weeks and re-sends a transaction whose acknowledgement it never received is still answered from `applied_tx`; ledger inserts would be harmless anyway (`ON CONFLICT(tenant_id, id) DO NOTHING`).
4. `DELETE FROM enrolment_codes WHERE expires_at < now − 1 day`; `DELETE FROM owner_email_codes WHERE expires_at < now − 1 day`; `DELETE FROM owner_export_restarts WHERE created_at < now − 1 day`; `DELETE FROM tenant_usage WHERE day < <today − 90 days>`. For tenants whose `support_until` has passed and that still have non-revoked support devices: revoke them, set `support_until = NULL` and `support_reason = ''` in the same batch, and write `support_access_end` (`ended_by: 'expiry'`) if no `/api/me` call did it first ([13 §7.5](13-multi-tenancy.md#75-operator-support-access-d-084)). `sync_conflicts`, `audit_log` and all ledger and master rows are never pruned here; the till separately trims its own resolved `sync_conflicts` copies after 90 days (D-308).
5. Tenant deletion ([13 §7.4](13-multi-tenancy.md#74-delete-a-tenant)): for tenants with `status = 'deleting'`, one probe batch skips empty tables, then delete their rows child tables first, paging by each table's tenant-leading key (`id` normally; `seq` for `change_log`, `tx_id` for `applied_tx`, `day` for `change_log_watermarks`, `(branch_id, device_code)` for `branch_device_codes`, `expires_at` for `enrolment_codes`) in 2,000-row chunks, at most 20,000 rows per night in total, and their R2 objects under `t/<tenant_id>/` (list + delete). The delete also includes `branch_device_codes`. When every table is empty, set `status = 'deleted'`, `deleted_at = now`.
6. Set `meta.last_prune_at`; log counts per tenant and the actual `rows_written` from D1's `meta` (Workers Logs). The cron uses only I/O (no CPU-heavy work), within the 10 ms CPU limit; rows deleted count as D1 rows written and are charged to the account's shared budget, not to a tenant's `daily_write_budget`.

**A till offline for more than 30 days** keeps selling normally (everything is local). When it comes back online:
1. If the server answers `409 SCHEMA_OUTDATED`, the PWA update is applied first (the rail already shows **Update**; it reloads when no cart is open).
2. It **pushes its outbox first** (push never depends on the pull cursor), so its own sales reach the server.
3. Its pull gets `410 SNAPSHOT_REQUIRED` → it runs the snapshot (§4.3) as a background banner ("Bringing this till up to date… 45%") and then continues pulling. No local data is cleared; pending local edits are protected exactly as in a pull.
4. Home warns early: no successful pull for **7 days** → amber card "This till hasn't received updates for 7 days"; for **25 days** → red card "Connect to the internet within 5 days to avoid a full re-download". These are warnings only; nothing stops working.

## 5. Conflict rules

| Data | Rule |
|---|---|
| Ledger rows (sales, lines, payments, refunds, voids, ledger entries, stock movements, purchases, expenses, cash moves, day closes, audit) | No conflicts possible: created once with a ULID; duplicates ignored by the `applied_tx` receipt and `ON CONFLICT(id) DO NOTHING`. |
| Master rows | Optimistic `base_rev`. Same rev → full update. Different rev → field-level merge of `changed_fields` (last pushed wins per field); recorded in `sync_conflicts`. |
| Quotations | Master rows, so concurrent header/line edits merge field by field; the Worker re-validates the header totals against the non-deleted lines. `converted` and `cancelled` are terminal: a later edit is rejected, but a second offline conversion is accepted because both sales are real — the quote points to the latest sale and both conversions remain in `audit_log`. A quote is never allowed to block a sale. |
| Bundle recipe and kind | `bundle_items` is an ordinary master table with `base_rev`; concurrent recipe edits merge per item and are audited (`bundle_change`). A product kind change is rejected while it is an active component or has a recipe, and a component delete is blocked while an active bundle uses it. No nesting. A recipe edit affects new carts only; held carts keep their snapshot. |
| Whole-bundle refunds | All component lines of a touched `bundle_group` must arrive in the same action with the same `k` whole bundles and a cumulative quantity that is a multiple of each per-bundle quantity; a partial group is `CONSTRAINT_FAILED`. Two tills refunding more whole bundles than remain are still accepted as real money events and flagged `over_refund`, exactly like normal lines. |
| `products.avg_cost` | Server-owned. Client values are ignored on push; tills receive the server value on pull. |
| `products.last_cost` | Set by the delivery recipe as a normal `upsert` with `changed_fields: ['last_cost']`. |
| `sales.status` | Derived; recomputed on both sides; never pushed as a change. |
| Stock count | Stored as a delta (`count` = counted − on-hand at that moment on that device), so concurrent offline sales elsewhere still add up correctly. |
| Invoice numbers | `<bill_prefix>-<device_code>-<seq>`, `seq` comes from `kv.invoice_seq` (last issued number on this device; next bill uses +1). Set to `devices.last_invoice_seq` on enrolment (0 for a new device) and **never decreased** (restore recovery above). Two devices of a shop can never produce the same number because device codes are unique per branch and never reused; numbers are unique per tenant (`UNIQUE (tenant_id, invoice_no)`), so two shops may both have `INV-A-1`. |
| Quote numbers | `QTN-<device_code>-<seq>`, `seq` comes from `kv.quote_seq` (a separate counter, never the invoice counter; next quote uses +1). Set to `devices.last_quote_seq` on enrolment and **never decreased** (restore recovery above); `UNIQUE (tenant_id, quote_no)` means two shops may both have `QTN-A-1`. A quote number is never reused after cancel/expiry. |
| Staff, branches, shop, devices | Owner-only edits (server rejects others). `devices` is server-owned. |
| Deletes vs. edits | A delete always wins over a concurrent edit (row stays soft-deleted; the edit's fields are applied but `deleted_at` stays set). |
| Unique conflicts (same SKU or barcode created on two devices offline) | Second op is `rejected` with `UNIQUE_VIOLATION`; the till shows it in Settings → Sync and on the product with "Change SKU/barcode and retry". |
| Negative stock | Allowed. Products with on-hand < 0 appear in Reports → Stock exceptions. |
| Over-refund / refund-after-void (two tills act on the same bill offline) | Both rows are **accepted** (the money already left a drawer — real events are never rejected). The server records a `sync_conflicts` row (`kind = 'over_refund'`, or `'refund_after_void'`, with both row IDs; a **void arriving after a refund** is accepted and flagged the same way); the shop owner sees it in Settings → Sync → Conflicts and on the bill, and settles it manually (e.g. a pay-in). Stock restock is capped at the quantity sold with one shared limit across `refund_return` and `void_return` movements (based on actual negative sale movements); the D1 trigger resolves the incoming document to its sale once and sums both document kinds plus negative `entry_fix` corrections for that same tenant/sale/product. If a client-sent return movement would exceed the remaining quantity, the Worker inserts a server-authored negative `entry_fix` adjustment (`corrects_id` links the offset movement) in the same batch and publishes it in `change_log`; restore recovery excludes generated corrections and the Worker recomputes them, so the accepted money event and all tills' stock stay bounded. |
| Over-return to a supplier (more returned against a delivery line than was received) | Accepted, `sync_conflicts` `kind = 'over_return'`, shown in Settings → Sync → Conflicts. |
| Credit limit exceeded on two devices offline | Allowed (limit is a warning unless `hard_limit`); the second device's sale still syncs. |

## 6. Scheduling

| Trigger | Action |
|---|---|
| After any local write | debounce 5 s, then push; resets the idle poll to the base interval |
| Every `poll_after_ms` (60 s default) while visible | push (if pending) then pull; each empty pull doubles the interval up to 5 min |
| Hidden tab | sync continues at the 5 min hidden interval; a pull with rows resets the visible interval |
| `online` event | push then pull |
| `visibilitychange` → visible | pull immediately and reset the idle interval; a push deferred during the Share grace runs first |
| `pagehide` (tab closed or navigated away) | best-effort push of pending ops |
| Day close saved | push + pull immediately; show result in the day-close success view |
| Manual "Sync now" (account menu → status → Sync / Settings → Sync) | push + pull |
| Push/pull HTTP error | exponential backoff: 5 s, 15 s, 60 s, 5 min (max); reset on success |

No Background Sync in v1: pushes happen only while the app is open (the counter PC keeps Bikri open all day). Sync keeps running while the tab is hidden (minimised window, another app in front, locked tablet screen), so other tills and the owner's phone see stock and balances without waiting for the till to return. The one exception is a short 30 s grace after the sale-complete **Share** button opens WhatsApp or the OS share sheet in another tab: Chromium can suspend a request started while hidden until its HTTP/3 connection idles out (`QUIC_NETWORK_IDLE_TIMEOUT`), so those cycles wait for `visibilitychange` → visible or the next poll after the grace. A `pagehide` flushes pending ops best-effort.

**Clock check:** every response carries `server_time`. If `|device clock − server_time| > 5 min`, the avatar status shows an amber warning and its menu explains "This PC's clock is wrong — fix the date/time"; Home also shows an attention card. Ledger rows still use the device clock (`created_at`, `business_date` in `shop.timezone`), because selling must work offline; the warning stops a wrong clock from silently putting bills on the wrong business date.

**Pending report and app version:** every till request sends `X-Bikri-App: <APP_VERSION>` and `X-Bikri-Pending: <pending_op_count>;<oldest_pending_created_at or 0>`; the Worker stores them in `devices.app_version`, `devices.pending_ops` and `devices.oldest_pending_at` for Settings → Devices and the operator console, at most once per 15 minutes (and only when a reported value changed). `devices.last_seen_at` itself means “last completed download” and advances only after a completed pull; `devices.prev_seen_at` keeps the previous watermark for the freshness checks.

## 7. Status shown to the user

The staff/status avatar (bottom of the desktop rail, top bar on phones/tablets) carries the status dot and its menu shows the same state in words:

| State | Dot | Detail in the account menu |
|---|---|---|
| synced | green dot | "Synced 2 min ago · 0 waiting" |
| pending | green dot (amber if stale) | "12 changes waiting · last sync 14 min ago" (no count on dot or phone pill) |
| offline | amber dot | "Offline · 12 changes saved on this device" |
| error | red dot | "Sync problem: <message> · Open details" |
| outdated | blue dot | "Update the app to keep syncing" (on `SCHEMA_OUTDATED`) |
| downloading | blue dot + % | "Downloading shop data… 45%" (snapshot running, §4.3) |
| read-only | grey dot | "This shop is read-only · n changes waiting" (`tenant_status = read_only`; pulls continue, new changes are blocked, [13 §7.2](13-multi-tenancy.md#72-shop-status-active-read-only-suspended-d-080)) |

If pending ops are older than 24 h, Home shows a warning card: "This till hasn't synced since <time>. Connect to the internet so your data is backed up."

## 8. Device revocation and data loss window

A revoked device gets `401 DEVICE_REVOKED`; it stops syncing, shows "This device was removed by the owner", and offers "Export unsynced data" (`bikri-unsynced-<device_code>-<YYYYMMDD-HHmm>.json`: `{ format: 'bikri-unsynced', version: 2, tenant_id, device_id, ops: [...] }`) so nothing is silently lost. The shop owner imports that file on an **admin device** in **Settings → Devices → Import unsynced ops** (`POST /api/shop/import-ops`), or the operator in the console (`POST /api/admin/tenants/:id/import-ops`); not through a normal push, because the till push path rejects rows whose `device_id` is not the caller's ([04 §5](04-api.md#5-server-side-checks-beyond-the-request-envelope)). Both endpoints accept ops only for a **revoked** device **of the same tenant** (a `device_id` of another tenant → `404 NOT_FOUND`), keep the original `op_id`s (so a second import is a no-op) and validate them exactly like a push.

## 9. Test cases (must exist in `apps/api` and `apps/pos` tests)

1. Same push sent twice → second response all `applied`, no duplicate rows, `change_log` unchanged.
2. Two devices edit product price offline (base_rev 3) → both pushes succeed, final price = last pushed, `sync_conflicts` has 1 row, both devices converge after pull.
3. Device A edits price, device B edits name, both from rev 3 → final row has both changes.
4. Device A deletes product, device B edits it → row stays deleted.
5. Sale referencing a customer created in the same batch, ops in reverse order → batch succeeds (deferred FKs).
6. Push with one invalid op (bad CHECK) among 10 → 9 applied, 1 rejected.
7. Push with schema_version 0 when the server's `MIN_CLIENT_SCHEMA` is 1 → 409, outbox unchanged.
8. Pull with 1,200 changes → 3 pages, cursor ends at max seq, local caches correct.
9. Offline for 3 days with 400 sales, then reconnect → all ops pushed in batches of ≤ 200 ops (about 16 requests), stock levels match server-computed sums.
10. Stock count on device A while device B sells offline → final on-hand = counted − B's sales after the count.
11. Push of 200 ops with 2 invalid ops at positions 17 and 150 → bisection isolates both as `rejected`, the other 198 are `applied`, and the request makes ≤ 40 D1 calls.
12. Two pushes for the same product arrive concurrently with the same `base_rev` → exactly one full update; the other becomes a guarded-update miss and is re-applied as a merge (`rev` ends at base + 2, one `sync_conflicts` row).
13. Restore recovery: server restored to a point before 3 sales of device A were synced; after the new `restore_epoch`, device A re-sends them, the server has all 3, and A's next invoice number is higher than any it issued before. The same recovery keeps the next quote number higher than every local quote sequence.
14. A till on `schema_version = SCHEMA_VERSION − 1` (≥ `MIN_CLIENT_SCHEMA`) pushes a product upsert without a newly added column → accepted, the new column keeps its value.
15. Import of a revoked device's unsynced-ops file through `/api/shop/import-ops` (admin device) or `/api/admin/tenants/:id/import-ops` → applied with original `op_id`s; importing it twice changes nothing; the same ops pushed with another till's token → `FORBIDDEN`; the file imported by another tenant's admin device → `404`.
16. Prune: with `change_log` rows of two tenants older and newer than 30 days, running `scheduled()` deletes only the old ones, sets each tenant's `tenants.change_log_floor` to the highest `seq` deleted **for that tenant**, and removes `applied_tx` older than 90 days only; a second run the same night deletes nothing; a pull of tenant B is not sent `410` because of rows pruned for tenant A.
17. Pull with `since` below `change_log_floor` → `410 SNAPSHOT_REQUIRED`; the till runs the snapshot and ends with the same row set and caches as a till that never went offline (compare table by table).
18. Snapshot interrupted after 2 of 31 tables (network off) and the app reloaded → resumes from `kv_runtime.snapshot_state`, no row downloaded twice into a wrong state, pending local edits kept (`pull_shadow`).
19. Till offline 35 days with 300 sales in the outbox → on reconnect it pushes all 300 first, then snapshots, then pulls; server and till agree on stock and balances.
20. Rows written by another till while a snapshot is running (after `snapshot_seq`) are present on the snapshotting till after its first pull.
21. Tenant isolation of sync (also part of [10 §8](10-testing.md#8-cross-tenant-isolation-suite-mandatory)): tenants A and B both create a product with the same ULID and an `INV-A-1` sale → both applied, each tenant pulls only its own rows; a pull or snapshot with B's token never returns an A row; a B push of a sale referencing A's customer id → `rejected` / `FOREIGN_KEY`; a B upsert with A's product id creates or edits only B's row; a `tenant_id: "A"` key inside a B row is ignored.
22. Restore epoch per tenant: a new `restore_epoch` on tenant A triggers restore recovery on A's tills only.
23. Quota: tenant A at its `daily_write_budget` gets `503 TENANT_QUOTA` and keeps its ops; tenant B's push in the same minute is applied.
24. Read-only cutoff: tenant A made read-only while device A1 is offline with 30 sales → A1's first push applies all 30 and the response carries `read_only`; A1 then refuses new sales locally; a forged later push from A1 with a sale created 1 hour after `read_only_seen_at` → that op is omitted from `results` (stays pending) and a push with only such ops gets `403 TENANT_READ_ONLY`; a refund whose `payments` row is in the same `tx_id` is never split; pull and snapshot keep working; after reactivation the held-back op is applied.
25. Support devices: a push or file upload from a `kind = 'support'` device → `403 FORBIDDEN`; pull and snapshot work; after `expires_at` the token gets `401 DEVICE_REVOKED`.
26. Bundle master sync: a bundle product (`kind='bundle'`, `track_stock=0`) and its 20 `bundle_items` sync to a second till; the recipe, per-bundle quantity and sort order match; deleting a component is rejected while the bundle is active; a nested bundle is rejected.
27. Bundle rollout gate: a client below the bundle schema pulls and snapshots after a new till created a bundle → no bundle product and no `bundle_items` rows, but the component products are present; the cursor advances. A bundle sale made on the new till is pulled by the old till as component lines, and a partial component refund attempted by the old till is rejected.
28. Bundle sale validation: a valid component group `qty_i = per_bundle_qty × bundle_qty`, `Σ net = bundle_price × bundle_qty` is accepted without `catalog.edit`; a missing component line, a wrong quantity, a wrong group total, a mixed `bundle_id`, or a component that is not in the current recipe (fresh sale) is rejected. A sale rung before the recipe edit, or by a device that had not seen it, is accepted against the snapshot.
29. Whole-bundle refund: refunding every component line with the same `k` succeeds and restocks all tracked components; omitting one component, using a different `k` on one line, or refunding a non-multiple quantity is `CONSTRAINT_FAILED`. Refunding 1 of 3 then 2 of 3 returns the component line finals exactly.
30. Bundle edit/reissue: a sale made before a recipe/price edit is accepted with its old snapshot; a fresh sale with an old snapshot is rejected; a void-and-reissue with `replaces_sale_id` pointing at the original bundle sale is accepted against the original snapshot.
31. Quotation sync: a till creates a quote with a bundle line group, prints it, edits it, then converts it; a second till receives the quote and converts it offline too. Both sales are accepted, the quote ends `converted` and points to the latest sale, both `quote_convert` audit rows exist, and the conversion never fails because the quote already changed. An old client below schema 10 pulls/snapshots and receives neither quote table, while the normal sale is still pulled.


**In-flight ops and restore recovery.** The client marks a pushed batch `sending` and stamps `sent_at`; a till never coalesces a new edit into it, and a transport failure returns it to `pending` without clearing `sent_at`, so the next edit still gets a fresh op id. Inside the exclusive `bikri-push` Web Lock every `sending` row is reclaimed immediately, because no other tab can be pushing; without Web Locks only claims older than two minutes are reclaimed, and a fresh claim stops the push instead of letting newer `pending` ops overtake their prerequisite (for example a product before its owner `staff` row). A duplicate push is safe because the Worker answers it from `applied_tx`. Discarding a rejected transaction also removes its local rows and rebuilds the caches. Restore recovery re-sends the child lines of every recovered sale, refund, purchase and supplier return, not just the headers. **Quotation recovery** treats a quote as one document: a header created after the restore point is re-sent together with every active and soft-deleted line in one transaction (a new quote must be `open` because the Worker rejects a new terminal quote), and a converted or cancelled quote is recovered as an open document first, then as a terminal-transition unit after its converted sale (or its cancellation) has been pushed. A terminal quote whose conversion/cancellation predates the restore point is already in the restored server copy and is not re-sent. A quote created on another device is left to that device. A sale invoice keeps its original bill prefix (the device code and suffix are still checked; uniqueness is the guard).

**Read-only cutoff and pull quarantine.** Each pushed op carries its outbox `created_at`; a read-only shop accepts a transaction only when its ops were queued inside the grace window, including deletes and master-data edits. A device enrolled while the shop is read-only starts with `read_only_seen_at = now`. If one pulled row cannot be written, the till retries the page row-by-row, records the failure under `kv.pull_errors` (shown in Settings → Sync) and advances the cursor so the rest of the shop keeps syncing.
