-- bikri:allow-destructive
-- Backfill the pre-Title-Case default tax label and align the schema default (D-403, D-404).
-- SQLite cannot alter a column default in place, so this reviewed table rebuild gives
-- existing databases the same `tax_label DEFAULT 'Sales Tax'` that fresh databases
-- receive from 0001. Columns, constraints, rows and triggers are preserved.
-- Only the exact legacy default is changed; custom shop labels stay verbatim. Publishing
-- the full row through change_log lets existing tills update without a snapshot.
-- No wire shape changes, so schema version stays 12.
CREATE TABLE shop_new (
  tenant_id           TEXT NOT NULL REFERENCES tenants(id),
  id                    TEXT NOT NULL CHECK (id = 'shop'),
  name                  TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  business_type         TEXT NOT NULL CHECK (business_type IN ('grocery','general','pharmacy','clothing','electronics','mobile','bakery','hardware','other')),
  phone                 TEXT NOT NULL,
  address               TEXT NOT NULL CHECK (length(address) BETWEEN 1 AND 120),
  currency              TEXT NOT NULL DEFAULT 'PKR' CHECK (currency = 'PKR'),
  timezone              TEXT NOT NULL DEFAULT 'Asia/Karachi',
  receipt_header        TEXT NOT NULL DEFAULT '' CHECK (length(receipt_header) <= 120),
  receipt_footer        TEXT NOT NULL DEFAULT 'Shukriya! Phir tashreef laiye.' CHECK (length(receipt_footer) <= 160),
  show_payment_details  INTEGER NOT NULL DEFAULT 1 CHECK (show_payment_details IN (0,1)),
  show_cashier_on_receipt INTEGER NOT NULL DEFAULT 1 CHECK (show_cashier_on_receipt IN (0,1)),
  logo_key              TEXT,
  tax_rate_bp           INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bp BETWEEN 0 AND 5000),
  tax_label             TEXT NOT NULL DEFAULT 'Sales Tax',
  tax_mode              TEXT NOT NULL DEFAULT 'exclusive' CHECK (tax_mode IN ('exclusive','inclusive')),
  round_total_to        INTEGER NOT NULL DEFAULT 100 CHECK (round_total_to IN (1,100,500,1000)),
  cost_method           TEXT NOT NULL DEFAULT 'avg' CHECK (cost_method IN ('avg','last')),
  show_cost_on_till     INTEGER NOT NULL DEFAULT 0 CHECK (show_cost_on_till IN (0,1)),
  number_grouping       TEXT NOT NULL DEFAULT 'intl' CHECK (number_grouping IN ('intl','lakh')),
  refund_rounding       TEXT NOT NULL DEFAULT 'nearest' CHECK (refund_rounding IN ('nearest','down','none')),
  city                  TEXT NOT NULL DEFAULT '' CHECK (length(city) <= 40),
  ntn                   TEXT NOT NULL DEFAULT '',
  strn                  TEXT NOT NULL DEFAULT '',
  receipt_language      TEXT NOT NULL DEFAULT 'app' CHECK (receipt_language IN ('app','en','ur')),
  show_you_saved        INTEGER NOT NULL DEFAULT 0 CHECK (show_you_saved IN (0,1)),
  print_warranty        INTEGER NOT NULL DEFAULT 1 CHECK (print_warranty IN (0,1)),
  default_credit_limit  INTEGER CHECK (default_credit_limit >= 0),
  setup_completed_at    INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  deleted_at            INTEGER,
  rev                   INTEGER NOT NULL DEFAULT 1,
  updated_by            TEXT,
  show_shop_name_on_receipt INTEGER NOT NULL DEFAULT 1 CHECK (show_shop_name_on_receipt IN (0,1)),
  show_logo_on_receipt  INTEGER NOT NULL DEFAULT 1 CHECK (show_logo_on_receipt IN (0,1)),
  show_bundle_items     INTEGER NOT NULL DEFAULT 1 CHECK (show_bundle_items IN (0,1)),
  PRIMARY KEY (tenant_id, id)
) STRICT;

INSERT INTO shop_new (
  tenant_id, id, name, business_type, phone, address, currency, timezone,
  receipt_header, receipt_footer, show_payment_details, show_cashier_on_receipt,
  logo_key, tax_rate_bp, tax_label, tax_mode, round_total_to, cost_method,
  show_cost_on_till, number_grouping, refund_rounding, city, ntn, strn,
  receipt_language, show_you_saved, print_warranty, default_credit_limit,
  setup_completed_at, created_at, updated_at, deleted_at, rev, updated_by,
  show_shop_name_on_receipt, show_logo_on_receipt, show_bundle_items
)
SELECT
  tenant_id, id, name, business_type, phone, address, currency, timezone,
  receipt_header, receipt_footer, show_payment_details, show_cashier_on_receipt,
  logo_key, tax_rate_bp, tax_label, tax_mode, round_total_to, cost_method,
  show_cost_on_till, number_grouping, refund_rounding, city, ntn, strn,
  receipt_language, show_you_saved, print_warranty, default_credit_limit,
  setup_completed_at, created_at, updated_at, deleted_at, rev, updated_by,
  show_shop_name_on_receipt, show_logo_on_receipt, show_bundle_items
FROM shop;

DROP TABLE shop;
ALTER TABLE shop_new RENAME TO shop;

CREATE TRIGGER shop_timezone_shape_insert
BEFORE INSERT ON shop
WHEN length(NEW.timezone) < 1 OR length(NEW.timezone) > 64
BEGIN
  SELECT RAISE(ABORT, 'shop timezone is malformed');
END;

CREATE TRIGGER shop_timezone_shape_update
BEFORE UPDATE OF timezone ON shop
WHEN length(NEW.timezone) < 1 OR length(NEW.timezone) > 64
BEGIN
  SELECT RAISE(ABORT, 'shop timezone is malformed');
END;

INSERT INTO change_log (tenant_id, tbl, row_id, op, row_json, device_id, at)
SELECT
  s.tenant_id,
  'shop',
  s.id,
  'upsert',
  json_insert(
    json_insert(
      json_object(
        'id', s.id,
        'name', s.name,
        'business_type', s.business_type,
        'phone', s.phone,
        'address', s.address,
        'currency', s.currency,
        'timezone', s.timezone,
        'receipt_header', s.receipt_header,
        'receipt_footer', s.receipt_footer,
        'show_payment_details', s.show_payment_details,
        'show_cashier_on_receipt', s.show_cashier_on_receipt,
        'logo_key', s.logo_key,
        'tax_rate_bp', s.tax_rate_bp,
        'tax_label', 'Sales Tax',
        'tax_mode', s.tax_mode,
        'round_total_to', s.round_total_to
      ),
      '$.cost_method', s.cost_method,
      '$.show_cost_on_till', s.show_cost_on_till,
      '$.number_grouping', s.number_grouping,
      '$.refund_rounding', s.refund_rounding,
      '$.city', s.city,
      '$.ntn', s.ntn,
      '$.strn', s.strn,
      '$.receipt_language', s.receipt_language,
      '$.show_you_saved', s.show_you_saved,
      '$.print_warranty', s.print_warranty,
      '$.default_credit_limit', s.default_credit_limit,
      '$.setup_completed_at', s.setup_completed_at,
      '$.created_at', s.created_at,
      '$.updated_at', s.updated_at,
      '$.deleted_at', s.deleted_at
    ),
    '$.rev', s.rev + 1,
    '$.updated_by', s.updated_by,
    '$.show_shop_name_on_receipt', s.show_shop_name_on_receipt,
    '$.show_logo_on_receipt', s.show_logo_on_receipt,
    '$.show_bundle_items', s.show_bundle_items
  ),
  NULL,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM shop s
WHERE s.tax_label = 'Sales tax';

UPDATE shop
SET tax_label = 'Sales Tax', rev = rev + 1
WHERE tax_label = 'Sales tax';
