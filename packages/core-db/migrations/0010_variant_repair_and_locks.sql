-- Variant add concurrency locks (prevents duplicate manual + auto add requests for same storefront/product/barcode)
CREATE TABLE IF NOT EXISTS tsoft_variant_add_locks (
  tenant_id TEXT NOT NULL,
  storefront_id TEXT NOT NULL,
  external_product_id TEXT NOT NULL,
  barcode TEXT NOT NULL,
  owner_token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, storefront_id, external_product_id, barcode)
);

CREATE INDEX IF NOT EXISTS idx_tsoft_variant_add_locks_exp
  ON tsoft_variant_add_locks (expires_at);

-- Persistent rollback snapshots for in-place variant repair (separate old/new option IDs, SKU, and variantCode)
CREATE TABLE IF NOT EXISTS variant_repair_snapshots (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  storefront_id TEXT NOT NULL,
  group_key TEXT NOT NULL,
  product_code TEXT NOT NULL DEFAULT '',
  external_product_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  barcode TEXT NOT NULL,
  old_type_id1 INTEGER,
  old_type_id2 INTEGER,
  old_sku TEXT NOT NULL DEFAULT '',
  old_variant_code TEXT NOT NULL DEFAULT '',
  new_type_id1 INTEGER,
  new_type_id2 INTEGER,
  new_sku TEXT NOT NULL DEFAULT '',
  new_variant_code TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'applied',
  applied_by TEXT NOT NULL DEFAULT 'system',
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  rolled_back_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_variant_repair_snapshots_batch
  ON variant_repair_snapshots (tenant_id, connection_id, storefront_id, batch_id);
