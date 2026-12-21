CREATE TABLE IF NOT EXISTS storefront_connections (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  erp_connection_id TEXT NOT NULL,
  label TEXT NOT NULL,
  provider_code TEXT NOT NULL DEFAULT 'tsoft_v3',
  store_domain TEXT NOT NULL,
  api_version TEXT NOT NULL DEFAULT '2026-01',
  encrypted_credentials_json TEXT NOT NULL,
  cached_token_encrypted TEXT,
  token_expires_at TEXT,
  customer_groups_json TEXT NOT NULL DEFAULT '[]',
  is_enabled INTEGER NOT NULL DEFAULT 1,
  last_sync_at TEXT,
  last_sync_status TEXT,
  last_sync_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_storefront_connections_erp
  ON storefront_connections (tenant_id, erp_connection_id);

ALTER TABLE catalog_models ADD COLUMN external_product_id TEXT NOT NULL DEFAULT '';
ALTER TABLE catalog_models ADD COLUMN external_product_code TEXT NOT NULL DEFAULT '';
ALTER TABLE catalog_models ADD COLUMN external_synced_at TEXT;
