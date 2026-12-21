CREATE TABLE IF NOT EXISTS erp_connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  label TEXT NOT NULL,
  account_code TEXT,
  provider_code TEXT NOT NULL DEFAULT 'korgun_soap',
  encrypted_secrets TEXT NOT NULL,
  encryption_iv TEXT NOT NULL,
  config_json TEXT NOT NULL,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  auto_sync_enabled INTEGER NOT NULL DEFAULT 0,
  last_sync_at TEXT,
  last_sync_status TEXT,
  last_sync_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_erp_connections_tenant
  ON erp_connections (tenant_id, is_enabled, auto_sync_enabled);

CREATE TABLE IF NOT EXISTS erp_sku_state (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  barcode TEXT NOT NULL,
  product_code TEXT NOT NULL DEFAULT '',
  product_name TEXT NOT NULL DEFAULT '',
  color_code TEXT NOT NULL DEFAULT '',
  color_name TEXT NOT NULL DEFAULT '',
  size_code TEXT NOT NULL DEFAULT '',
  size_name TEXT NOT NULL DEFAULT '',
  stock_quantity INTEGER NOT NULL DEFAULT 0,
  site_list_minor INTEGER NOT NULL DEFAULT 0,
  site_sale_minor INTEGER NOT NULL DEFAULT 0,
  marketplace_list_minor INTEGER NOT NULL DEFAULT 0,
  marketplace_sale_minor INTEGER NOT NULL DEFAULT 0,
  dealer_minor INTEGER NOT NULL DEFAULT 0,
  vat_rate_bps INTEGER NOT NULL DEFAULT 1000,
  currency TEXT NOT NULL DEFAULT 'TRY',
  payload_hash TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, connection_id, barcode)
);

CREATE INDEX IF NOT EXISTS idx_erp_sku_state_lookup
  ON erp_sku_state (tenant_id, connection_id, product_code, stock_quantity);

CREATE TABLE IF NOT EXISTS erp_sync_outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  target_channel TEXT NOT NULL DEFAULT 'all',
  barcode TEXT NOT NULL,
  change_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_erp_sync_outbox_status
  ON erp_sync_outbox (tenant_id, connection_id, status, created_at);

CREATE TABLE IF NOT EXISTS erp_sync_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  trigger_source TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL,
  fetched_rows INTEGER NOT NULL DEFAULT 0,
  changed_rows INTEGER NOT NULL DEFAULT 0,
  zeroed_rows INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_erp_sync_logs_recent
  ON erp_sync_logs (tenant_id, connection_id, created_at DESC);

CREATE TABLE IF NOT EXISTS erp_sync_errors (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  barcode TEXT,
  stage TEXT NOT NULL,
  error_code TEXT NOT NULL,
  error_message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_erp_sync_errors_recent
  ON erp_sync_errors (tenant_id, connection_id, created_at DESC);

CREATE TABLE IF NOT EXISTS erp_runtime_kv (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  kv_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, connection_id, kv_key)
);

INSERT OR IGNORE INTO user_department_permissions (tenant_id, user_id, department_code, granted_by_user_id)
SELECT tenant_id, id, 'connect', id
FROM users
WHERE role = 'super_admin';
