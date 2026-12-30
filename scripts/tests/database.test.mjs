/**
 * Database & Migration test suite (npm.cmd run test:database)
 * Verifies real SQL migrations (0001..0010), legacy-to-new upgrade, idempotency,
 * schema guards (no group_key on erp_sku_state), tenant isolation, and atomic locks.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export { ensureLastMovementColumns } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/delta-engine.ts"))};
export {
  queryModelErpSkus,
  ensureVariantAddLockTable,
  acquireVariantAddLock,
  releaseVariantAddLock,
  ensureVariantRepairSnapshotsTable,
  ensureStorefrontProductLinksTable,
  ensureStorefrontSubproductAddStateTable,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/outbox-drainer.ts"))};
export { ensureOrdersHubSchema } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/schema.ts"))};
`);

const suite = createSuite("VERITABANI & MIGRATION TESTLERI (DATABASE)");

// 1. Fresh install: all 13 migrations apply cleanly
await suite.test("Yeni kurulum: 0001..0013 tum migration dosyalari gercek SQLite uzerinde hatasiz uygulanir", () => {
  const { sqlite, migrationCount } = createRealD1();
  assert.equal(migrationCount, 13, `13 migration bekleniyordu, ${migrationCount} uygulandi`);

  const tables = new Set(
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
  );
  for (const required of [
    "tenants",
    "users",
    "erp_connections",
    "erp_sku_state",
    "erp_sync_outbox",
    "erp_sync_logs",
    "catalog_models",
    "storefront_connections",
    "tsoft_variant_add_locks",
    "variant_repair_snapshots",
    "hr_employees",
    "tsoft_rest_tokens",
  ]) {
    assert.ok(tables.has(required), `Zorunlu tablo eksik: ${required}`);
  }
});

// 2. Legacy upgrade path (0001..0004 -> seed data -> apply 0005..0013) with ZERO data loss
await suite.test("Eski surumden guncelleme: 0001..0004 uzerine 0005..0013 uygulaninca mevcut veriler korunur", async () => {
  const db = createRealD1({ maxMigration: 4 });
  assert.equal(db.migrationCount, 4);

  // Seed legacy data before migrations 0005..0013
  await db.d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('legacy-erp', 'tenant-legacy', 'Eski ERP', 'ACC-OLD', 'korgun_soap', 'enc', 'iv', '{}', 1)`,
    )
    .run();
  await db.d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES ('tenant-legacy', 'legacy-erp', '868000001', 'LEGACY1', 'Eski Urun', 'SYH', 'SİYAH', '41', '41', 12, 150000, 120000, 'old-hash')`,
    )
    .run();

  // Apply remaining migrations 0005..0013
  const upgraded = db.applyMigrationsFrom(5);
  assert.equal(upgraded.length, 9, "0005..0013 arasi 9 migration uygulanmali");

  // Verify legacy row is 100% preserved and new column last_movement_at exists
  const row = await db.d1
    .prepare(`SELECT barcode, stock_quantity, site_sale_minor, last_movement_at FROM erp_sku_state WHERE tenant_id = 'tenant-legacy' AND barcode = '868000001'`)
    .first();
  assert.equal(row?.barcode, "868000001");
  assert.equal(row?.stock_quantity, 12);
  assert.equal(row?.site_sale_minor, 120000);
  assert.equal(row?.last_movement_at, null);
});

// 3. Idempotent runtime ensure* helpers can be run repeatedly without failure
await suite.test("Idempotency: runtime ensure* tablo/kolon olusturuculari tekrarli calistirmada hata vermez", async () => {
  const { d1 } = createRealD1();
  for (let i = 0; i < 2; i++) {
    await mod.ensureLastMovementColumns(d1);
    await mod.ensureVariantAddLockTable(d1);
    await mod.ensureVariantRepairSnapshotsTable(d1);
    await mod.ensureStorefrontProductLinksTable(d1);
    await mod.ensureStorefrontSubproductAddStateTable(d1);
    await mod.ensureOrdersHubSchema(d1);
  }
});

// 4. Permanent guard for "no such column: group_key" on erp_sku_state
await suite.test("Sema korumasi: erp_sku_state tablosunda group_key yoktur ve queryModelErpSkus tum anahtar formatlariyla calisir", async () => {
  const { d1, sqlite } = createRealD1();
  const cols = sqlite.prepare("PRAGMA table_info(erp_sku_state)").all().map((c) => c.name);
  assert.ok(!cols.includes("group_key"), "erp_sku_state tablosunda group_key kolonu olmamali");

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-1', 't-1', 'ERP', 'A1', 'korgun_soap', '{}', 'iv', '{}', 1)`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES
         ('t-1', 'erp-1', '8681', 'M100', 'Model 100', 'SYH', 'SİYAH', '40', '40', 5, 10000, 9000, 'h1'),
         ('t-1', 'erp-1', '8682', 'M200', 'Model 200', '', 'MAVİ', '41', '41', 3, 10000, 9000, 'h2')`,
    )
    .run();

  const r1 = await mod.queryModelErpSkus(d1, "t-1", "erp-1", "M100::SYH");
  const r2 = await mod.queryModelErpSkus(d1, "t-1", "erp-1", "M100__SYH");
  const r3 = await mod.queryModelErpSkus(d1, "t-1", "erp-1", "M200::MAVİ");
  assert.equal(r1.length, 1);
  assert.equal(r2.length, 1);
  assert.equal(r3.length, 1);
  assert.equal(r3[0].barcode, "8682");
});

// 5. Multi-tenant isolation across core tables
await suite.test("Firma izolasyonu: Tenant A sorgulari Tenant B verilerine erisemez", async () => {
  const { d1 } = createRealD1();
  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES
         ('erp-a', 'tenant-A', 'ERP A', 'A', 'korgun_soap', '{}', 'iv', '{}', 1),
         ('erp-b', 'tenant-B', 'ERP B', 'B', 'korgun_soap', '{}', 'iv', '{}', 1)`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES
         ('tenant-A', 'erp-a', '868-A', 'PA', 'Urun A', 'SYH', 'SİYAH', '40', '40', 10, 10000, 10000, 'ha'),
         ('tenant-B', 'erp-b', '868-B', 'PB', 'Urun B', 'SYH', 'SİYAH', '40', '40', 20, 20000, 20000, 'hb')`,
    )
    .run();

  const aRows = await mod.queryModelErpSkus(d1, "tenant-A", "erp-a", "PA::SYH");
  const crossRows = await mod.queryModelErpSkus(d1, "tenant-A", "erp-b", "PB::SYH");
  assert.equal(aRows.length, 1);
  assert.equal(crossRows.length, 0, "Tenant A, Tenant B verisini gorememeli");
});

// 6. Atomic lock contention, expiry takeover & automatic cleanup
await suite.test("Eszamanli kilit ve otomatik temizleme: suresi dolan kilit silinir ve yeniden alinabilir", async () => {
  const { d1 } = createRealD1();
  const ok1 = await mod.acquireVariantAddLock(d1, {
    tenantId: "t-1",
    storefrontId: "sf-1",
    externalProductId: "500",
    barcode: "868500",
    ownerToken: "owner-A",
  });
  const ok2 = await mod.acquireVariantAddLock(d1, {
    tenantId: "t-1",
    storefrontId: "sf-1",
    externalProductId: "500",
    barcode: "868500",
    ownerToken: "owner-B",
  });
  assert.equal(ok1, true);
  assert.equal(ok2, false, "Aktif kilit varken ikinci istek engellenmeli");

  // Wrong owner cannot release lock
  await mod.releaseVariantAddLock(d1, {
    tenantId: "t-1",
    storefrontId: "sf-1",
    externalProductId: "500",
    barcode: "868500",
    ownerToken: "owner-B",
  });
  const stillLocked = await mod.acquireVariantAddLock(d1, {
    tenantId: "t-1",
    storefrontId: "sf-1",
    externalProductId: "500",
    barcode: "868500",
    ownerToken: "owner-B",
  });
  assert.equal(stillLocked, false, "Baska sahip kilidi serbest birakamamali");

  // Expire the lock in DB -> next acquire automatically cleans up expired row and succeeds
  await d1
    .prepare(`UPDATE tsoft_variant_add_locks SET expires_at = '2020-01-01T00:00:00.000Z' WHERE barcode = '868500'`)
    .run();
  const okAfterExpiry = await mod.acquireVariantAddLock(d1, {
    tenantId: "t-1",
    storefrontId: "sf-1",
    externalProductId: "500",
    barcode: "868500",
    ownerToken: "owner-B",
  });
  assert.equal(okAfterExpiry, true, "Suresi dolan kilit otomatik temizlenip yeni sahip tarafindan alinabilmeli");
});

suite.finish();
