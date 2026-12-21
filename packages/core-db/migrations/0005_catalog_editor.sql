CREATE TABLE IF NOT EXISTS catalog_models (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  group_key TEXT NOT NULL,
  product_code TEXT NOT NULL DEFAULT '',
  color_code TEXT NOT NULL DEFAULT '',
  custom_title TEXT NOT NULL DEFAULT '',
  description_html TEXT NOT NULL DEFAULT '',
  desi REAL NOT NULL DEFAULT 0,
  is_published INTEGER NOT NULL DEFAULT 1,
  dealer_active INTEGER NOT NULL DEFAULT 0,
  dealer_group_code TEXT NOT NULL DEFAULT 'T9',
  dealer_price_minor INTEGER NOT NULL DEFAULT 0,
  images_json TEXT NOT NULL DEFAULT '[]',
  category_ids_json TEXT NOT NULL DEFAULT '[]',
  primary_category_id TEXT NOT NULL DEFAULT '',
  seo_title TEXT NOT NULL DEFAULT '',
  seo_description TEXT NOT NULL DEFAULT '',
  seo_slug TEXT NOT NULL DEFAULT '',
  related_codes_json TEXT NOT NULL DEFAULT '[]',
  filters_json TEXT NOT NULL DEFAULT '[]',
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, connection_id, group_key)
);

CREATE INDEX IF NOT EXISTS idx_catalog_models_filter
  ON catalog_models (tenant_id, connection_id, is_published, dealer_active);

CREATE TABLE IF NOT EXISTS catalog_categories (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  parent_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  full_path TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, connection_id, category_id)
);

CREATE INDEX IF NOT EXISTS idx_catalog_categories_tree
  ON catalog_categories (tenant_id, connection_id, parent_id, sort_order);
