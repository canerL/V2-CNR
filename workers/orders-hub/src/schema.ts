const ordersSchemaReadyDbs = new WeakSet<D1Database>();

export async function ensureOrdersHubSchema(db: D1Database): Promise<void> {
  if (ordersSchemaReadyDbs.has(db)) return;

  const statements = [
    `CREATE TABLE IF NOT EXISTS order_channel_connections (
       id TEXT NOT NULL,
       tenant_id TEXT NOT NULL,
       provider TEXT NOT NULL,
       label TEXT NOT NULL,
       code_prefix TEXT NOT NULL DEFAULT '',
       badge_color TEXT NOT NULL DEFAULT '#4f46e5',
       encrypted_credentials_json TEXT NOT NULL,
       is_enabled INTEGER NOT NULL DEFAULT 1,
       last_status TEXT,
       last_message TEXT,
       created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, id)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_packing (
       tenant_id TEXT NOT NULL,
       order_code TEXT NOT NULL,
       channel_label TEXT NOT NULL DEFAULT '',
       customer_name TEXT NOT NULL DEFAULT '',
       customer_sub TEXT NOT NULL DEFAULT '',
       cargo TEXT NOT NULL DEFAULT '',
       tracking_number TEXT NOT NULL DEFAULT '',
       desi REAL NOT NULL DEFAULT 1,
       actor TEXT NOT NULL DEFAULT '',
       item_count INTEGER NOT NULL DEFAULT 0,
       packed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, order_code)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_scan_errors (
       id TEXT NOT NULL,
       tenant_id TEXT NOT NULL,
       order_code TEXT NOT NULL,
       channel_label TEXT NOT NULL DEFAULT '',
       customer_name TEXT NOT NULL DEFAULT '',
       actor TEXT NOT NULL DEFAULT '',
       error_message TEXT NOT NULL,
       created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, id)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_label_prints (
       tenant_id TEXT NOT NULL,
       order_code TEXT NOT NULL,
       printed_by TEXT NOT NULL DEFAULT '',
       printed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, order_code)
     )`,
    // Separate from cached payloads: a deleted label must still fence older in-flight DHL replies.
    `CREATE TABLE IF NOT EXISTS orders_dhl_label_state (
       tenant_id TEXT NOT NULL,
       package_key TEXT NOT NULL,
       request_id TEXT NOT NULL,
       label_version TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (tenant_id, package_key)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_label_cache (
       tenant_id TEXT NOT NULL,
       order_code TEXT NOT NULL,
       source TEXT NOT NULL,
       format TEXT NOT NULL,
       payload TEXT NOT NULL,
       cargo TEXT NOT NULL DEFAULT '',
       tracking_number TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, order_code)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_picklist_prints (
       tenant_id TEXT NOT NULL,
       order_code TEXT NOT NULL,
       scope TEXT NOT NULL DEFAULT 'normal',
       printed_by TEXT NOT NULL DEFAULT '',
       printed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, order_code)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_cancellations (
       tenant_id TEXT NOT NULL,
       order_code TEXT NOT NULL,
       channel_label TEXT NOT NULL DEFAULT '',
       customer_name TEXT NOT NULL DEFAULT '',
       cancel_stage TEXT NOT NULL DEFAULT 'İşlem yapılmadı',
       cancel_reason TEXT,
       cargo TEXT,
       detected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       acknowledged_at TEXT,
       acknowledged_by TEXT,
       deleted_at TEXT,
       PRIMARY KEY (tenant_id, order_code)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_label_margins (
       tenant_id TEXT NOT NULL,
       carrier_key TEXT NOT NULL,
       offset_x_mm REAL NOT NULL DEFAULT 0,
       offset_y_mm REAL NOT NULL DEFAULT 0,
       scale_pct REAL NOT NULL DEFAULT 100,
       updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, carrier_key)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_product_meta_cache (
       tenant_id TEXT NOT NULL,
       lookup_key TEXT NOT NULL,
       product_code TEXT NOT NULL DEFAULT '',
       external_product_id TEXT NOT NULL DEFAULT '',
       canonical_name TEXT NOT NULL DEFAULT '',
       kalip_code TEXT NOT NULL DEFAULT '',
       size_label TEXT NOT NULL DEFAULT '',
       desi REAL NOT NULL DEFAULT 0,
       updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, lookup_key)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_dhl_prereg (
       tenant_id TEXT NOT NULL,
       order_code TEXT NOT NULL,
       registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, order_code)
     )`,
    `CREATE TABLE IF NOT EXISTS orders_hub_settings (
       tenant_id TEXT NOT NULL,
       setting_key TEXT NOT NULL,
       setting_value TEXT NOT NULL,
       updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       PRIMARY KEY (tenant_id, setting_key)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_orders_packing_tenant_packed ON orders_packing (tenant_id, packed_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_orders_scan_errors_tenant_created ON orders_scan_errors (tenant_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_orders_cancellations_tenant_detected ON orders_cancellations (tenant_id, detected_at DESC)`,
  ];

  await db.batch(statements.map((sql) => db.prepare(sql)));
  // Safe additive migrations for existing databases (zero data loss, backward compatible)
  const additiveMigrations = [
    `ALTER TABLE orders_cancellations ADD COLUMN cancel_reason TEXT`,
    `ALTER TABLE orders_cancellations ADD COLUMN cargo TEXT`,
    `ALTER TABLE orders_cancellations ADD COLUMN package_key TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_cancellations ADD COLUMN channel_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_cancellations ADD COLUMN raw_order_code TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_cancellations ADD COLUMN shipment_package_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_cancellations ADD COLUMN display_order_code TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_prints ADD COLUMN package_key TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_prints ADD COLUMN channel_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_prints ADD COLUMN raw_order_code TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_prints ADD COLUMN shipment_package_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_prints ADD COLUMN tracking_number TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_prints ADD COLUMN print_count INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE orders_label_cache ADD COLUMN package_key TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_cache ADD COLUMN channel_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_cache ADD COLUMN raw_order_code TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_cache ADD COLUMN shipment_package_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_cache ADD COLUMN dhl_reference TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_label_cache ADD COLUMN dhl_piece_barcode TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_picklist_prints ADD COLUMN package_key TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_picklist_prints ADD COLUMN channel_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_picklist_prints ADD COLUMN raw_order_code TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_picklist_prints ADD COLUMN shipment_package_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_packing ADD COLUMN package_key TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_packing ADD COLUMN channel_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_packing ADD COLUMN shipment_package_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_packing ADD COLUMN display_order_code TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_packing ADD COLUMN manual_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE orders_packing ADD COLUMN tsoft_sync_status TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_product_meta_cache ADD COLUMN external_product_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_product_meta_cache ADD COLUMN size_label TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders_product_meta_cache ADD COLUMN desi REAL NOT NULL DEFAULT 0`,
  ];
  for (const sql of additiveMigrations) {
    await db
      .prepare(sql)
      .run()
      .catch(() => null);
  }
  await db
    .batch([
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_label_prints_pkg ON orders_label_prints (tenant_id, package_key)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_label_cache_pkg ON orders_label_cache (tenant_id, package_key)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_picklist_prints_pkg ON orders_picklist_prints (tenant_id, package_key)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_cancellations_pkg ON orders_cancellations (tenant_id, package_key)`),
    ])
    .catch(() => null);
  ordersSchemaReadyDbs.add(db);
}
