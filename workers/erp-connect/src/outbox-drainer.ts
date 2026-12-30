import { createTsoftRestTokenContext, decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";
import type { OutboxClearResult, OutboxDrainResult } from "@omni-commerce/shared-contracts";
import {
  buildUniqueVariantMatches,
  findUniqueVariantInList,
  tsoftFetchSingleProduct,
  tsoftFetchVariantsByProductId,
  tsoftFindProductByCode,
  tsoftFindVariantByBarcode,
  tsoftFindVariantByCode,
  tsoftPatchProductWithDiscountFallback,
  tsoftPatchVariant,
  tsoftRequestAccessToken,
  tsoftV3CreateVariants,
  verifyVariantCodeForSkuBackfill,
  type TsoftVariantRecord,
} from "./tsoft-v3.js";
import { tsoftV1CreatePassiveDraftProduct } from "./tsoft-v1.js";
import {
  PARENT_DISCOUNT_STATE_BARCODE,
  buildParentPriceAndDiscountAttrs,
  buildVariantPricePatchAttrs,
  computeModelPriceContext,
  computeRemainingVariantDiscountTl,
  matchesPriorErpDiscount,
  nextConfirmedErpSaleTl,
  pricesDifferAt4Decimals,
  resolveVariantVatExcludedPrices,
  type ErpSkuPriceInput,
  type ModelPriceContext,
} from "./pricing-policy.js";

export { computeModelPriceContext, resolveVariantVatExcludedPrices, type ErpSkuPriceInput, type ModelPriceContext };

interface OutboxRow {
  readonly id: string;
  readonly barcode: string;
  readonly change_type: string;
  readonly payload_json: string;
  readonly retry_count: number;
  readonly created_at: string;
}

interface OutboxPayload {
  readonly barcode?: string;
  readonly stockQuantity?: number;
  readonly siteListMinor?: number;
  readonly siteSaleMinor?: number;
  readonly marketplaceListMinor?: number;
  readonly marketplaceSaleMinor?: number;
  readonly dealerMinor?: number;
}

interface StorefrontDbRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly erp_connection_id: string;
  readonly label: string;
  readonly store_domain: string;
  readonly api_version: string;
  readonly encrypted_credentials_json: string;
  readonly cached_token_encrypted: string | null;
  readonly token_expires_at: string | null;
  readonly default_category_id?: string | null;
}

interface StorefrontCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly restV1Username?: string;
  readonly restV1Password?: string;
}

const readyProductLinksDbs = new WeakSet<D1Database>();
const readySubproductAddStateDbs = new WeakSet<D1Database>();
const readyVariantAddLocksDbs = new WeakSet<D1Database>();
const readyVariantRepairSnapshotsDbs = new WeakSet<D1Database>();

export interface ModelErpSkuRow {
  readonly barcode: string;
  readonly product_name: string;
  readonly color_name: string;
  readonly color_code: string;
  readonly size_name: string;
  readonly size_code: string;
  readonly stock_quantity: number;
  readonly site_list_minor: number;
  readonly site_sale_minor: number;
  readonly vat_rate_bps: number;
}

export function normalizeLegacyGroupKey(groupKey: string): { readonly canonical: string; readonly alt: string } {
  const trimmed = groupKey.trim();
  const canonical = trimmed.includes("::") ? trimmed : trimmed.replace("__", "::");
  const alt = canonical.replace("::", "__");
  return { canonical, alt };
}

/**
 * Shared helper that loads ERP SKUs for a model from `erp_sku_state` WITHOUT referencing any nonexistent
 * `group_key` column, supporting both `::` and legacy `__` keys and empty-`color_code` models via `color_name`.
 */
export async function queryModelErpSkus(
  db: D1Database,
  tenantId: string,
  connectionId: string,
  groupKey: string,
  fallbackProductCode?: string,
  fallbackColorCode?: string,
): Promise<ModelErpSkuRow[]> {
  const { canonical, alt } = normalizeLegacyGroupKey(groupKey);
  const res = await db
    .prepare(
      `SELECT barcode, product_name, color_name, color_code, size_name, size_code,
              stock_quantity, site_list_minor, site_sale_minor, vat_rate_bps
       FROM erp_sku_state
       WHERE tenant_id = ? AND connection_id = ?
         AND (
           (product_code || '::' || COALESCE(NULLIF(TRIM(color_code), ''), NULLIF(TRIM(color_name), ''), 'STD')) IN (?, ?)
           OR UPPER(product_code || '::' || COALESCE(NULLIF(TRIM(color_code), ''), NULLIF(TRIM(color_name), ''), 'STD')) = UPPER(?)
         )
       ORDER BY CAST(size_name AS REAL) ASC, size_name ASC, barcode ASC`,
    )
    .bind(tenantId, connectionId, canonical, alt, canonical)
    .all<ModelErpSkuRow>();
  if (res.results.length > 0) {
    return res.results;
  }
  const pc = (fallbackProductCode ?? "").trim();
  const cc = (fallbackColorCode ?? "").trim();
  if (pc && cc) {
    const fallbackRes = await db
      .prepare(
        `SELECT barcode, product_name, color_name, color_code, size_name, size_code,
                stock_quantity, site_list_minor, site_sale_minor, vat_rate_bps
         FROM erp_sku_state
         WHERE tenant_id = ? AND connection_id = ? AND product_code = ?
           AND UPPER(COALESCE(NULLIF(TRIM(color_code), ''), NULLIF(TRIM(color_name), ''), 'STD')) = UPPER(?)
         ORDER BY CAST(size_name AS REAL) ASC, size_name ASC, barcode ASC`,
      )
      .bind(tenantId, connectionId, pc, cc)
      .all<ModelErpSkuRow>();
    return fallbackRes.results;
  }
  return [];
}

export async function ensureVariantAddLockTable(db: D1Database): Promise<void> {
  if (readyVariantAddLocksDbs.has(db)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS tsoft_variant_add_locks (
         tenant_id TEXT NOT NULL,
         storefront_id TEXT NOT NULL,
         external_product_id TEXT NOT NULL,
         barcode TEXT NOT NULL,
         owner_token TEXT NOT NULL,
         expires_at TEXT NOT NULL,
         created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         PRIMARY KEY (tenant_id, storefront_id, external_product_id, barcode)
       )`,
    )
    .run();
  readyVariantAddLocksDbs.add(db);
}

export async function acquireVariantAddLock(
  db: D1Database,
  params: {
    readonly tenantId: string;
    readonly storefrontId: string;
    readonly externalProductId: string;
    readonly barcode: string;
    readonly ownerToken: string;
    readonly ttlMs?: number;
  },
): Promise<boolean> {
  await ensureVariantAddLockTable(db);
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + (params.ttlMs ?? 120_000)).toISOString();
  const normBc = params.barcode.trim().toUpperCase();
  // Clean up expired lock for this key first
  await db
    .prepare(
      `DELETE FROM tsoft_variant_add_locks
       WHERE tenant_id = ? AND storefront_id = ? AND external_product_id = ? AND barcode = ?
         AND expires_at <= ?`,
    )
    .bind(params.tenantId, params.storefrontId, params.externalProductId, normBc, nowIso)
    .run();
  const ins = await db
    .prepare(
      `INSERT OR IGNORE INTO tsoft_variant_add_locks (
         tenant_id, storefront_id, external_product_id, barcode, owner_token, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(params.tenantId, params.storefrontId, params.externalProductId, normBc, params.ownerToken, expiresAt, nowIso)
    .run();
  return Number(ins.meta?.changes ?? 0) > 0;
}

export async function releaseVariantAddLock(
  db: D1Database,
  params: {
    readonly tenantId: string;
    readonly storefrontId: string;
    readonly externalProductId: string;
    readonly barcode: string;
    readonly ownerToken: string;
  },
): Promise<void> {
  await ensureVariantAddLockTable(db);
  await db
    .prepare(
      `DELETE FROM tsoft_variant_add_locks
       WHERE tenant_id = ? AND storefront_id = ? AND external_product_id = ? AND barcode = ? AND owner_token = ?`,
    )
    .bind(params.tenantId, params.storefrontId, params.externalProductId, params.barcode.trim().toUpperCase(), params.ownerToken)
    .run()
    .catch(() => null);
}

export async function ensureVariantRepairSnapshotsTable(db: D1Database): Promise<void> {
  if (readyVariantRepairSnapshotsDbs.has(db)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS variant_repair_snapshots (
         id TEXT PRIMARY KEY,
         batch_id TEXT NOT NULL,
         tenant_id TEXT NOT NULL,
         connection_id TEXT NOT NULL,
         storefront_id TEXT NOT NULL,
         group_key TEXT NOT NULL,
         product_code TEXT NOT NULL,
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
       )`,
    )
    .run();
  const extraCols = [
    "ALTER TABLE variant_repair_snapshots ADD COLUMN repair_kind TEXT NOT NULL DEFAULT 'variant_code'",
    "ALTER TABLE variant_repair_snapshots ADD COLUMN old_sale_price REAL",
    "ALTER TABLE variant_repair_snapshots ADD COLUMN old_sale_price_discount REAL",
    "ALTER TABLE variant_repair_snapshots ADD COLUMN new_sale_price REAL",
    "ALTER TABLE variant_repair_snapshots ADD COLUMN new_sale_price_discount REAL",
    "ALTER TABLE variant_repair_snapshots ADD COLUMN old_show_with_discount INTEGER",
    "ALTER TABLE variant_repair_snapshots ADD COLUMN new_show_with_discount INTEGER",
  ];
  for (const sql of extraCols) {
    await db.prepare(sql).run().catch(() => null);
  }
  readyVariantRepairSnapshotsDbs.add(db);
}

export async function ensureStorefrontProductLinksTable(db: D1Database): Promise<void> {
  if (readyProductLinksDbs.has(db)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS storefront_product_links (
         tenant_id TEXT NOT NULL,
         connection_id TEXT NOT NULL,
         storefront_id TEXT NOT NULL,
         group_key TEXT NOT NULL,
         external_product_id TEXT NOT NULL,
         external_product_code TEXT NOT NULL DEFAULT '',
         updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         PRIMARY KEY (tenant_id, connection_id, storefront_id, group_key)
       )`,
    )
    .run();
  readyProductLinksDbs.add(db);
}

export async function ensureStorefrontSubproductAddStateTable(db: D1Database): Promise<void> {
  if (readySubproductAddStateDbs.has(db)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS storefront_subproduct_add_state (
         tenant_id TEXT NOT NULL,
         connection_id TEXT NOT NULL,
         storefront_id TEXT NOT NULL,
         external_product_id TEXT NOT NULL,
         barcode TEXT NOT NULL,
         status TEXT NOT NULL,
         confirmed_stock INTEGER,
         confirmed_list_tl REAL,
         confirmed_sale_tl REAL,
         updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         PRIMARY KEY (tenant_id, connection_id, storefront_id, external_product_id, barcode)
       )`,
    )
    .run();

  const infoRes = await db
    .prepare(`PRAGMA table_info(storefront_subproduct_add_state)`)
    .all<{ name: string; notnull: number; dflt_value: string | null }>();
  const cols = infoRes.results ?? [];
  const stockCol = cols.find((c) => c.name === "confirmed_stock");
  const hasListCol = cols.some((c) => c.name === "confirmed_list_tl");
  const hasSaleCol = cols.some((c) => c.name === "confirmed_sale_tl");
  const legacyNotNullOrDefaultStock = Boolean(
    stockCol &&
      (Number(stockCol.notnull) === 1 ||
        (stockCol.dflt_value !== null && String(stockCol.dflt_value).trim() !== "")),
  );

  if (legacyNotNullOrDefaultStock) {
    // Rebuild legacy table so confirmed_stock is nullable (no NOT NULL DEFAULT 0) and old unknown rows become NULL
    await db.prepare(`DROP TABLE IF EXISTS storefront_subproduct_add_state_v2`).run();
    await db
      .prepare(
        `CREATE TABLE storefront_subproduct_add_state_v2 (
           tenant_id TEXT NOT NULL,
           connection_id TEXT NOT NULL,
           storefront_id TEXT NOT NULL,
           external_product_id TEXT NOT NULL,
           barcode TEXT NOT NULL,
           status TEXT NOT NULL,
           confirmed_stock INTEGER,
           confirmed_list_tl REAL,
           confirmed_sale_tl REAL,
           updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           PRIMARY KEY (tenant_id, connection_id, storefront_id, external_product_id, barcode)
         )`,
      )
      .run();
    if (hasListCol && hasSaleCol) {
      await db
        .prepare(
          `INSERT INTO storefront_subproduct_add_state_v2
             (tenant_id, connection_id, storefront_id, external_product_id, barcode, status, confirmed_stock, confirmed_list_tl, confirmed_sale_tl, updated_at)
           SELECT tenant_id, connection_id, storefront_id, external_product_id, barcode, status,
                  CASE WHEN confirmed_list_tl IS NULL AND confirmed_sale_tl IS NULL AND confirmed_stock = 0 THEN NULL ELSE confirmed_stock END,
                  confirmed_list_tl, confirmed_sale_tl, updated_at
           FROM storefront_subproduct_add_state`,
        )
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO storefront_subproduct_add_state_v2
             (tenant_id, connection_id, storefront_id, external_product_id, barcode, status, confirmed_stock, confirmed_list_tl, confirmed_sale_tl, updated_at)
           SELECT tenant_id, connection_id, storefront_id, external_product_id, barcode, status,
                  NULL, NULL, NULL, updated_at
           FROM storefront_subproduct_add_state`,
        )
        .run();
    }
    await db.prepare(`DROP TABLE storefront_subproduct_add_state`).run();
    await db.prepare(`ALTER TABLE storefront_subproduct_add_state_v2 RENAME TO storefront_subproduct_add_state`).run();
  } else {
    if (!stockCol) {
      await db.prepare(`ALTER TABLE storefront_subproduct_add_state ADD COLUMN confirmed_stock INTEGER`).run();
    }
    if (!hasListCol) {
      await db.prepare(`ALTER TABLE storefront_subproduct_add_state ADD COLUMN confirmed_list_tl REAL`).run();
    }
    if (!hasSaleCol) {
      await db.prepare(`ALTER TABLE storefront_subproduct_add_state ADD COLUMN confirmed_sale_tl REAL`).run();
    }
  }
  readySubproductAddStateDbs.add(db);
}

export interface PersistentSubproductAddState {
  readonly status: string;
  readonly confirmedStock: number | null;
  readonly confirmedListTl: number | null;
  readonly confirmedSaleTl: number | null;
}

export async function readPersistentSubproductAddState(
  db: D1Database,
  params: {
    readonly tenantId: string;
    readonly connectionId: string;
    readonly storefrontId: string;
    readonly externalProductId: string;
    readonly barcode: string;
  },
): Promise<PersistentSubproductAddState | null> {
  await ensureStorefrontSubproductAddStateTable(db);
  const row = await db
    .prepare(
      `SELECT status, confirmed_stock, confirmed_list_tl, confirmed_sale_tl FROM storefront_subproduct_add_state
       WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND external_product_id = ? AND barcode = ?
       LIMIT 1`,
    )
    .bind(params.tenantId, params.connectionId, params.storefrontId, params.externalProductId, params.barcode.trim().toUpperCase())
    .first<{
      status: string;
      confirmed_stock: number | null;
      confirmed_list_tl: number | null;
      confirmed_sale_tl: number | null;
    }>();
  if (!row?.status) return null;
  return {
    status: row.status,
    confirmedStock:
      typeof row.confirmed_stock === "number" && Number.isFinite(row.confirmed_stock)
        ? Math.max(0, Math.round(row.confirmed_stock))
        : null,
    confirmedListTl:
      typeof row.confirmed_list_tl === "number" && Number.isFinite(row.confirmed_list_tl)
        ? row.confirmed_list_tl
        : null,
    confirmedSaleTl:
      typeof row.confirmed_sale_tl === "number" && Number.isFinite(row.confirmed_sale_tl)
        ? row.confirmed_sale_tl
        : null,
  };
}

export async function upsertPersistentSubproductAddState(
  db: D1Database,
  params: {
    readonly tenantId: string;
    readonly connectionId: string;
    readonly storefrontId: string;
    readonly externalProductId: string;
    readonly barcode: string;
    readonly status: "confirmed" | "pending_verify";
    readonly confirmedStock: number | null;
    readonly confirmedListTl: number | null;
    readonly confirmedSaleTl: number | null;
  },
): Promise<void> {
  await ensureStorefrontSubproductAddStateTable(db);
  const stockVal = params.confirmedStock === null ? null : Math.max(0, Math.round(params.confirmedStock));
  const listVal = params.confirmedListTl !== null && params.confirmedListTl > 0 ? params.confirmedListTl : null;
  const saleVal = params.confirmedSaleTl !== null && params.confirmedSaleTl > 0 ? params.confirmedSaleTl : null;
  await db
    .prepare(
      `INSERT INTO storefront_subproduct_add_state (tenant_id, connection_id, storefront_id, external_product_id, barcode, status, confirmed_stock, confirmed_list_tl, confirmed_sale_tl, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, connection_id, storefront_id, external_product_id, barcode) DO UPDATE SET
         status = excluded.status,
         confirmed_stock = excluded.confirmed_stock,
         confirmed_list_tl = excluded.confirmed_list_tl,
         confirmed_sale_tl = excluded.confirmed_sale_tl,
         updated_at = excluded.updated_at`,
    )
    .bind(
      params.tenantId,
      params.connectionId,
      params.storefrontId,
      params.externalProductId,
      params.barcode.trim().toUpperCase(),
      params.status,
      stockVal,
      listVal,
      saleVal,
      new Date().toISOString(),
    )
    .run();
}

export async function deletePersistentSubproductAddState(
  db: D1Database,
  params: {
    readonly tenantId: string;
    readonly connectionId: string;
    readonly storefrontId: string;
    readonly externalProductId: string;
    readonly barcode: string;
  },
): Promise<void> {
  await ensureStorefrontSubproductAddStateTable(db);
  await db
    .prepare(
      `DELETE FROM storefront_subproduct_add_state
       WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND external_product_id = ? AND barcode = ?`,
    )
    .bind(params.tenantId, params.connectionId, params.storefrontId, params.externalProductId, params.barcode.trim().toUpperCase())
    .run()
    .catch(() => null);
}

// Pricing calculations & discount rules are centralized in ./pricing-policy.ts

function collectVariantKeys(variant: TsoftVariantRecord, out: Set<string>): void {
  for (const raw of [variant.barcode, variant.sku, variant.variantCode, variant.code]) {
    const k = raw.trim().toUpperCase();
    if (k) out.add(k);
  }
}

async function sealSecret(plaintext: string, encryptionKey: string): Promise<string> {
  const enc = await encryptAesGcm(plaintext, encryptionKey);
  return JSON.stringify(enc);
}

async function unsealSecret(blob: string, encryptionKey: string): Promise<string> {
  const parsed = JSON.parse(blob) as {
    ciphertextBase64Url?: string;
    ivBase64Url?: string;
    ciphertext?: string;
    iv?: string;
  };
  const ct = parsed.ciphertextBase64Url ?? parsed.ciphertext ?? "";
  const iv = parsed.ivBase64Url ?? parsed.iv ?? "";
  return decryptAesGcm(ct, iv, encryptionKey);
}

async function getValidStorefrontToken(
  db: D1Database,
  encryptionKey: string,
  row: StorefrontDbRow,
): Promise<string> {
  if (row.cached_token_encrypted && row.token_expires_at) {
    const expMs = new Date(row.token_expires_at).getTime();
    if (expMs > Date.now() + 60_000) {
      try {
        return await unsealSecret(row.cached_token_encrypted, encryptionKey);
      } catch {
        // Fallback to fresh token
      }
    }
  }
  const creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, encryptionKey)) as StorefrontCredentials;
  const tokenRes = await tsoftRequestAccessToken(row.store_domain, row.api_version, creds.clientId, creds.clientSecret);
  const encToken = await sealSecret(tokenRes.accessToken, encryptionKey);
  await db
    .prepare(
      `UPDATE storefront_connections
       SET cached_token_encrypted = ?, token_expires_at = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ?`,
    )
    .bind(encToken, tokenRes.expiresAt, new Date().toISOString(), row.tenant_id, row.id)
    .run();
  return tokenRes.accessToken;
}

export async function clearPendingOutbox(
  db: D1Database,
  tenantId: string,
  connectionId: string,
): Promise<OutboxClearResult> {
  const nowIso = new Date().toISOString();
  const countRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM erp_sync_outbox
       WHERE tenant_id = ? AND connection_id = ? AND status = 'pending'`,
    )
    .bind(tenantId, connectionId)
    .first<{ cnt: number }>();

  const pendingCount = Number(countRow?.cnt ?? 0);
  if (pendingCount === 0) {
    return {
      clearedCount: 0,
      message: "Gönderim kuyruğunda temizlenecek bekleyen kayıt yok.",
    };
  }

  await db
    .prepare(
      `UPDATE erp_sync_outbox
       SET status = 'cleared', last_error = 'Kullanıcı tarafından temizlendi', updated_at = ?
       WHERE tenant_id = ? AND connection_id = ? AND status = 'pending'`,
    )
    .bind(nowIso, tenantId, connectionId)
    .run();

  await db
    .prepare(
      `INSERT INTO erp_sync_logs (
         id, tenant_id, connection_id, trigger_source, status,
         fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
       ) VALUES (?, ?, ?, 'outbox_manual', 'success', ?, 0, 0, 0, 0, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      tenantId,
      connectionId,
      pendingCount,
      `Gönderim kuyruğu temizlendi: ${pendingCount} bekleyen kayıt kapatıldı.`,
      nowIso,
    )
    .run();

  return {
    clearedCount: pendingCount,
    message: `${pendingCount} bekleyen kuyruk kaydı temizlendi. Bundan sonra yalnızca yeni stok/fiyat değişimleri aktarılacak.`,
  };
}

export async function drainOutboxToStorefronts(
  db: D1Database,
  encryptionKey: string,
  tenantId: string,
  connectionId: string,
  triggerSource: "outbox_cron" | "outbox_manual",
  maxBarcodes = 15,
): Promise<OutboxDrainResult> {
  const startedAt = Date.now();
  const nowIso = new Date().toISOString();

  // Recover stale 'processing' rows older than 5 minutes in case a previous worker run timed out
  const staleBeforeIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  await db
    .prepare(
      `UPDATE erp_sync_outbox
       SET status = 'pending', updated_at = ?
       WHERE tenant_id = ? AND connection_id = ? AND status = 'processing' AND updated_at < ?`,
    )
    .bind(nowIso, tenantId, connectionId, staleBeforeIso)
    .run();

  const pendingRowsRes = await db
    .prepare(
      `SELECT id, barcode, change_type, payload_json, retry_count, created_at
       FROM erp_sync_outbox
       WHERE tenant_id = ? AND connection_id = ? AND status = 'pending'
       ORDER BY created_at ASC
       LIMIT 250`,
    )
    .bind(tenantId, connectionId)
    .all<OutboxRow>();

  const pendingRows = pendingRowsRes.results;
  if (pendingRows.length === 0) {
    return {
      processed: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      zeroed: 0,
      superseded: 0,
      remainingPending: 0,
      durationMs: Date.now() - startedAt,
      message: "Gönderim kuyruğunda bekleyen kayıt yok.",
    };
  }

  const sfRowsRes = await db
    .prepare(
      `SELECT id, tenant_id, erp_connection_id, label, store_domain, api_version,
              encrypted_credentials_json, cached_token_encrypted, token_expires_at
       FROM storefront_connections
       WHERE tenant_id = ? AND erp_connection_id = ? AND is_enabled = 1
       ORDER BY created_at ASC`,
    )
    .bind(tenantId, connectionId)
    .all<StorefrontDbRow>();

  const storefronts = sfRowsRes.results;
  if (storefronts.length === 0) {
    const remRow = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM erp_sync_outbox
         WHERE tenant_id = ? AND connection_id = ? AND status = 'pending'`,
      )
      .bind(tenantId, connectionId)
      .first<{ cnt: number }>();
    return {
      processed: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      zeroed: 0,
      superseded: 0,
      remainingPending: Number(remRow?.cnt ?? pendingRows.length),
      durationMs: Date.now() - startedAt,
      message: "Bu ERP bağlantısına bağlı aktif T-Soft mağazası bulunamadı.",
    };
  }

  // Check zero-price protection setting on ERP connection
  let protectZeroPrice = true;
  try {
    const erpRow = await db
      .prepare(`SELECT config_json FROM erp_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .bind(tenantId, connectionId)
      .first<{ config_json: string }>();
    if (erpRow?.config_json) {
      const cfg = JSON.parse(erpRow.config_json) as { protectZeroPrice?: boolean };
      if (typeof cfg.protectZeroPrice === "boolean") protectZeroPrice = cfg.protectZeroPrice;
    }
  } catch {
    protectZeroPrice = true;
  }

  // Deduplicate pending rows by barcode: keep latest row, mark older duplicates as superseded
  const latestByBarcode = new Map<string, OutboxRow>();
  const supersededIds: string[] = [];
  for (const row of pendingRows) {
    const prev = latestByBarcode.get(row.barcode);
    if (prev) {
      supersededIds.push(prev.id);
    }
    latestByBarcode.set(row.barcode, row);
  }

  if (supersededIds.length > 0) {
    const chunkSize = 80;
    for (let i = 0; i < supersededIds.length; i += chunkSize) {
      const chunk = supersededIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(",");
      await db
        .prepare(
          `UPDATE erp_sync_outbox
           SET status = 'superseded', updated_at = ?
           WHERE tenant_id = ? AND connection_id = ? AND id IN (${placeholders})`,
        )
        .bind(nowIso, tenantId, connectionId, ...chunk)
        .run();
    }
  }

  const candidateBatchItems = Array.from(latestByBarcode.values()).slice(0, Math.max(1, maxBarcodes));

  // Atomically claim batch rows as 'processing' so concurrent cron/manual drains cannot double-send
  const batchItems: OutboxRow[] = [];
  for (const item of candidateBatchItems) {
    const claimRes = await db
      .prepare(
        `UPDATE erp_sync_outbox
         SET status = 'processing', updated_at = ?
         WHERE tenant_id = ? AND connection_id = ? AND id = ? AND status = 'pending'`,
      )
      .bind(nowIso, tenantId, connectionId, item.id)
      .run();
    if ((claimRes.meta?.changes ?? 0) > 0) {
      batchItems.push(item);
    }
  }

  if (batchItems.length === 0) {
    const remRow = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM erp_sync_outbox
         WHERE tenant_id = ? AND connection_id = ? AND status = 'pending'`,
      )
      .bind(tenantId, connectionId)
      .first<{ cnt: number }>();
    return {
      processed: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      zeroed: 0,
      superseded: supersededIds.length,
      remainingPending: Number(remRow?.cnt ?? 0),
      durationMs: Date.now() - startedAt,
      message: "Bekleyen kayıtlar başka bir aktarım işlemi tarafından işleniyor.",
    };
  }

  // Fetch local SKU state + mapped external_product_id for the batch
  const barcodePlaceholders = batchItems.map(() => "?").join(",");
  const skuMetaRes = await db
    .prepare(
      `SELECT s.barcode, s.product_code, s.color_code, s.color_name, s.size_name, s.size_code, s.stock_quantity,
              s.site_list_minor, s.site_sale_minor, s.vat_rate_bps, s.updated_at,
              (s.product_code || '::' || COALESCE(NULLIF(s.color_code, ''), NULLIF(s.color_name, ''), 'STD')) AS group_key,
              m.external_product_id,
              m.external_product_code
       FROM erp_sku_state s
       LEFT JOIN catalog_models m
         ON m.tenant_id = s.tenant_id
        AND m.connection_id = s.connection_id
        AND m.group_key = (s.product_code || '::' || COALESCE(NULLIF(s.color_code, ''), NULLIF(s.color_name, ''), 'STD'))
       WHERE s.tenant_id = ? AND s.connection_id = ? AND s.barcode IN (${barcodePlaceholders})`,
    )
    .bind(tenantId, connectionId, ...batchItems.map((b) => b.barcode))
    .all<{
      barcode: string;
      product_code: string;
      color_code: string;
      color_name: string;
      size_name: string;
      size_code: string;
      stock_quantity: number;
      site_list_minor: number;
      site_sale_minor: number;
      vat_rate_bps: number;
      updated_at: string;
      group_key: string;
      external_product_id: string | null;
      external_product_code: string | null;
    }>();

  const skuMetaByBarcode = new Map(skuMetaRes.results.map((r) => [r.barcode, r]));

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  let zeroed = 0;

  const itemOutcomes = new Map<
    string,
    { sent: number; skipped: number; failed: number; lastError: string | null }
  >();
  for (const item of batchItems) {
    itemOutcomes.set(item.id, { sent: 0, skipped: 0, failed: 0, lastError: null });
  }

  // Iterate all linked enabled storefronts with isolated per-storefront counters
  for (const sf of storefronts) {
    let sfSent = 0;
    let sfSkipped = 0;
    let sfFailed = 0;

    let token: string;
    try {
      token = await getValidStorefrontToken(db, encryptionKey, sf);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "T-Soft token alınamadı";
      await db
        .prepare(
          `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
           VALUES (?, ?, ?, NULL, 'outbox_push', 'TSOFT_AUTH_ERROR', ?, ?)`,
        )
        .bind(crypto.randomUUID(), tenantId, connectionId, `${sf.label}: ${errMsg}`, nowIso)
        .run();
      sfFailed += batchItems.length;
      failed += batchItems.length;
      for (const item of batchItems) {
        const outcome = itemOutcomes.get(item.id);
        if (outcome) {
          outcome.failed += 1;
          outcome.lastError = `${sf.label}: ${errMsg}`.slice(0, 500);
        }
      }
      await db
        .prepare(
          `UPDATE storefront_connections
           SET last_sync_at = ?, last_sync_status = 'error', last_sync_message = ?, updated_at = ?
           WHERE tenant_id = ? AND id = ?`,
        )
        .bind(
          new Date().toISOString(),
          `Outbox: 0 güncellendi, 0 atlandı, ${sfFailed} hata (${errMsg.slice(0, 120)})`,
          new Date().toISOString(),
          tenantId,
          sf.id,
        )
        .run();
      continue;
    }

    let sfV1User = "";
    let sfV1Pass = "";
    try {
      const sfCreds = JSON.parse(await unsealSecret(sf.encrypted_credentials_json, encryptionKey)) as StorefrontCredentials;
      sfV1User = sfCreds.restV1Username?.trim() ?? "";
      sfV1Pass = sfCreds.restV1Password?.trim() ?? "";
    } catch {
      // REST v1 credentials optional
    }

    await ensureStorefrontProductLinksTable(db);
    const sfGroupKeys = Array.from(
      new Set(Array.from(skuMetaByBarcode.values()).map((m) => m.group_key).filter(Boolean)),
    );
    const sfLinkByGroupKey = new Map<string, { externalProductId: string; externalProductCode: string }>();
    if (sfGroupKeys.length > 0) {
      const gkPlaceholders = sfGroupKeys.map(() => "?").join(",");
      const linksRes = await db
        .prepare(
          `SELECT group_key, external_product_id, external_product_code
           FROM storefront_product_links
           WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND group_key IN (${gkPlaceholders})`,
        )
        .bind(tenantId, connectionId, sf.id, ...sfGroupKeys)
        .all<{ group_key: string; external_product_id: string; external_product_code: string }>()
        .catch(() => ({ results: [] as Array<{ group_key: string; external_product_id: string; external_product_code: string }> }));
      for (const lr of linksRes.results) {
        if (lr.external_product_id.trim()) {
          sfLinkByGroupKey.set(lr.group_key, {
            externalProductId: lr.external_product_id.trim(),
            externalProductCode: lr.external_product_code.trim(),
          });
        }
      }
    }

    await ensureStorefrontSubproductAddStateTable(db);
    const variantsCacheByProductId = new Map<string, readonly TsoftVariantRecord[]>();
    const patchedVariantIds = new Set<string>();
    const confirmedStockByVariantId = new Map<string, number>();
    const failedVariantIds = new Set<string>();
    const touchedParents = new Map<string, string>(); // verified sf productId -> groupKey
    const attemptedSubProductKeys = new Set<string>(); // `${productId}::${BARCODE}`
    const addedSubProductKeys = new Set<string>(); // `${productId}::${BARCODE}` confirmed via explicit V1 success or V3 read-back
    const confirmedAddedStateByKey = new Map<
      string,
      { readonly stock: number | null; readonly listTl: number | null; readonly saleTl: number | null }
    >();
    const unverifiedTotalParentIds = new Set<string>();
    const confirmedStateMatchesDesired = (
      confirmedStock: number | null,
      confirmedListTl: number | null,
      confirmedSaleTl: number | null,
      desiredStock: number,
      desiredListTl: number,
      desiredSaleTl: number,
    ): boolean => {
      if (confirmedStock === null || confirmedStock !== desiredStock) return false;
      if (desiredListTl > 0 && (confirmedListTl === null || pricesDifferAt4Decimals(confirmedListTl, desiredListTl))) return false;
      if (desiredSaleTl > 0 && (confirmedSaleTl === null || pricesDifferAt4Decimals(confirmedSaleTl, desiredSaleTl))) return false;
      return true;
    };
    const readPersistentAddState = async (
      productId: string,
      barcodeUpper: string,
    ): Promise<{
      readonly status: string;
      readonly confirmedStock: number | null;
      readonly confirmedListTl: number | null;
      readonly confirmedSaleTl: number | null;
    } | null> => {
      const row = await db
        .prepare(
          `SELECT status, confirmed_stock, confirmed_list_tl, confirmed_sale_tl FROM storefront_subproduct_add_state
           WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND external_product_id = ? AND barcode = ?
           LIMIT 1`,
        )
        .bind(tenantId, connectionId, sf.id, productId, barcodeUpper)
        .first<{
          status: string;
          confirmed_stock: number | null;
          confirmed_list_tl: number | null;
          confirmed_sale_tl: number | null;
        }>();
      if (!row?.status) return null;
      return {
        status: row.status,
        confirmedStock:
          typeof row.confirmed_stock === "number" && Number.isFinite(row.confirmed_stock)
            ? Math.max(0, Math.round(row.confirmed_stock))
            : null,
        confirmedListTl:
          typeof row.confirmed_list_tl === "number" && Number.isFinite(row.confirmed_list_tl)
            ? row.confirmed_list_tl
            : null,
        confirmedSaleTl:
          typeof row.confirmed_sale_tl === "number" && Number.isFinite(row.confirmed_sale_tl)
            ? row.confirmed_sale_tl
            : null,
      };
    };
    const upsertPersistentAddState = async (
      productId: string,
      barcodeUpper: string,
      status: "confirmed" | "pending_verify",
      confirmedStock: number | null,
      confirmedListTl: number | null,
      confirmedSaleTl: number | null,
    ): Promise<void> => {
      const stockVal = confirmedStock === null ? null : Math.max(0, Math.round(confirmedStock));
      const listVal = confirmedListTl !== null && confirmedListTl > 0 ? confirmedListTl : null;
      const saleVal = confirmedSaleTl !== null && confirmedSaleTl > 0 ? confirmedSaleTl : null;
      await db
        .prepare(
          `INSERT INTO storefront_subproduct_add_state (tenant_id, connection_id, storefront_id, external_product_id, barcode, status, confirmed_stock, confirmed_list_tl, confirmed_sale_tl, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tenant_id, connection_id, storefront_id, external_product_id, barcode) DO UPDATE SET
             status = excluded.status,
             confirmed_stock = excluded.confirmed_stock,
             confirmed_list_tl = excluded.confirmed_list_tl,
             confirmed_sale_tl = excluded.confirmed_sale_tl,
             updated_at = excluded.updated_at`,
        )
        .bind(tenantId, connectionId, sf.id, productId, barcodeUpper, status, stockVal, listVal, saleVal, new Date().toISOString())
        .run();
    };
    const deletePersistentAddState = async (productId: string, barcodeUpper: string): Promise<void> => {
      await db
        .prepare(
          `DELETE FROM storefront_subproduct_add_state
           WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND external_product_id = ? AND barcode = ?`,
        )
        .bind(tenantId, connectionId, sf.id, productId, barcodeUpper)
        .run()
        .catch(() => null);
    };
    const modelSkusCacheByGroupKey = new Map<
      string,
      Array<{
        barcode: string;
        product_code: string;
        color_code: string;
        color_name: string;
        size_name: string;
        size_code: string;
        stock_quantity: number;
        site_list_minor: number;
        site_sale_minor: number;
        vat_rate_bps: number;
      }>
    >();
    const loadModelSkus = async (groupKey: string) => {
      const cached = modelSkusCacheByGroupKey.get(groupKey);
      if (cached) return cached;
      const res = await db
        .prepare(
          `SELECT barcode, product_code, color_code, color_name, size_name, size_code,
                  stock_quantity, site_list_minor, site_sale_minor, vat_rate_bps
           FROM erp_sku_state
           WHERE tenant_id = ? AND connection_id = ?
             AND (product_code || '::' || COALESCE(NULLIF(color_code, ''), NULLIF(color_name, ''), 'STD')) = ?
           ORDER BY stock_quantity DESC, barcode ASC`,
        )
        .bind(tenantId, connectionId, groupKey)
        .all<{
          barcode: string;
          product_code: string;
          color_code: string;
          color_name: string;
          size_name: string;
          size_code: string;
          stock_quantity: number;
          site_list_minor: number;
          site_sale_minor: number;
          vat_rate_bps: number;
        }>()
        .catch(() => ({ results: [] }));
      modelSkusCacheByGroupKey.set(groupKey, res.results);
      return res.results;
    };
    const priorErpDiscountByProductId = new Set<string>();
    const priorVariantErpDiscountTlByProductId = new Map<string, number>();
    const outboxItemIdsByProductId = new Map<string, Set<string>>();
    const markParentTouched = (productId: string, groupKey: string, outboxItemId: string): void => {
      touchedParents.set(productId, groupKey);
      let itemIds = outboxItemIdsByProductId.get(productId);
      if (!itemIds) {
        itemIds = new Set<string>();
        outboxItemIdsByProductId.set(productId, itemIds);
      }
      itemIds.add(outboxItemId);
    };
    const variantFinalStateById = new Map<
      string,
      { stock: number; salePrice: number | null; salePriceDiscount: number | null }
    >();

    for (const item of batchItems) {
      const outcome = itemOutcomes.get(item.id)!;
      let payload: OutboxPayload = {};
      try {
        payload = JSON.parse(item.payload_json) as OutboxPayload;
      } catch {
        payload = {};
      }

      const skuMeta = skuMetaByBarcode.get(item.barcode);
      // Guard against stale outbox rows reverting newer ERP prices/stock
      const isStaleOutbox = Boolean(
        skuMeta?.updated_at && item.created_at && skuMeta.updated_at > item.created_at,
      );
      const stockQty = Math.max(
        0,
        Math.round(
          isStaleOutbox
            ? (skuMeta?.stock_quantity ?? 0)
            : typeof payload.stockQuantity === "number"
              ? payload.stockQuantity
              : (skuMeta?.stock_quantity ?? 0),
        ),
      );
      const siteListMinor = isStaleOutbox
        ? (skuMeta?.site_list_minor ?? 0)
        : typeof payload.siteListMinor === "number" && payload.siteListMinor >= 0
          ? payload.siteListMinor
          : (skuMeta?.site_list_minor ?? 0);
      const siteSaleMinor = isStaleOutbox
        ? (skuMeta?.site_sale_minor ?? 0)
        : typeof payload.siteSaleMinor === "number" && payload.siteSaleMinor >= 0
          ? payload.siteSaleMinor
          : (skuMeta?.site_sale_minor ?? 0);

      try {
        // Load full model SKUs BEFORE first variant match so empty-barcode SKU/variantCode conflicts are caught before any write
        const rawModelSkus = skuMeta?.group_key ? await loadModelSkus(skuMeta.group_key) : [];
        const normalizedItemBc = item.barcode.trim().toUpperCase();
        const allModelErpKeys = new Set<string>([normalizedItemBc]);
        for (const s of rawModelSkus) {
          const k = s.barcode.trim().toUpperCase();
          if (k) allModelErpKeys.add(k);
        }

        let matchedVariant: TsoftVariantRecord | null = null;
        let matchConflicted = false;
        const sfSpecificLink = skuMeta?.group_key ? sfLinkByGroupKey.get(skuMeta.group_key) : undefined;
        // Never reuse shared catalog_models.external_product_id across multiple storefronts
        const mappedProductId =
          sfSpecificLink?.externalProductId ||
          (storefronts.length === 1 ? (skuMeta?.external_product_id?.trim() ?? "") : "");

        if (mappedProductId) {
          let cachedList = variantsCacheByProductId.get(mappedProductId);
          if (!cachedList) {
            cachedList = await tsoftFetchVariantsByProductId(sf.store_domain, sf.api_version, token, mappedProductId);
            variantsCacheByProductId.set(mappedProductId, cachedList);
          }
          const uniqueHit = findUniqueVariantInList(cachedList, item.barcode, allModelErpKeys);
          matchedVariant = uniqueHit.variant;
          matchConflicted = uniqueHit.conflicted;
        }

        if (!matchedVariant && !matchConflicted) {
          const directHit = await tsoftFindVariantByBarcode(sf.store_domain, sf.api_version, token, item.barcode);
          if (directHit) {
            if (directHit.productId) {
              let parentVariants = variantsCacheByProductId.get(directHit.productId);
              if (!parentVariants) {
                parentVariants = await tsoftFetchVariantsByProductId(sf.store_domain, sf.api_version, token, directHit.productId);
                variantsCacheByProductId.set(directHit.productId, parentVariants);
              }
              const verifiedHit = findUniqueVariantInList(parentVariants, item.barcode, allModelErpKeys);
              matchedVariant = verifiedHit.variant;
              matchConflicted = verifiedHit.conflicted;
            } else {
              matchedVariant = directHit;
            }
          }
        }

        if (matchConflicted) {
          sfFailed += 1;
          failed += 1;
          outcome.failed += 1;
          outcome.lastError = "Çakışan barkod/stok kodu eşleşmesi nedeniyle stok güncellemesi engellendi.";
          continue;
        }

        // Unified model-aware VAT-excluded price computation BEFORE first write (same logic across normal, zero-stock, new-size, and manual paths)
        const itemVatBps =
          typeof skuMeta?.vat_rate_bps === "number" && skuMeta.vat_rate_bps >= 0
            ? skuMeta.vat_rate_bps
            : 1000;
        const effectiveSkuList: ErpSkuPriceInput[] =
          rawModelSkus.length > 0
            ? rawModelSkus.map((s) =>
                s.barcode.trim().toUpperCase() === normalizedItemBc
                  ? {
                      stock_quantity: stockQty,
                      site_list_minor: siteListMinor,
                      site_sale_minor: siteSaleMinor,
                      vat_rate_bps: itemVatBps,
                    }
                  : s,
              )
            : [
                {
                  stock_quantity: stockQty,
                  site_list_minor: siteListMinor,
                  site_sale_minor: siteSaleMinor,
                  vat_rate_bps: itemVatBps,
                },
              ];
        const modelCtx = computeModelPriceContext(effectiveSkuList);
        const resolvedVariantPrice = resolveVariantVatExcludedPrices(
          {
            stock_quantity: stockQty,
            site_list_minor: siteListMinor,
            site_sale_minor: siteSaleMinor,
            vat_rate_bps: itemVatBps,
          },
          modelCtx,
        );
        const { listTl, saleTl } = resolvedVariantPrice;

        if (!matchedVariant) {
          // If this is a brand-new ERP size for an existing product on THIS storefront,
          // verify the parent product across ALL sibling barcodes (in batches) on THIS storefront and add the new size via V3.
          if (skuMeta?.group_key) {
            const siblingRows = rawModelSkus.filter((s) => s.barcode.trim().toUpperCase() !== normalizedItemBc);
            const siblingMap = new Map(siblingRows.map((r) => [r.barcode.trim().toUpperCase(), r]));
            let verifiedParentId = "";
            let siblingProbeErrored = false;
            if (mappedProductId && siblingMap.size > 0) {
              const cachedList = variantsCacheByProductId.get(mappedProductId) ?? [];
              const sibCheck = buildUniqueVariantMatches(cachedList, siblingMap);
              if (sibCheck.matchedByVariantId.size > 0) {
                verifiedParentId = mappedProductId;
              }
            }
            if (!verifiedParentId && siblingRows.length > 0) {
              const PROBE_BATCH_SIZE = 4;
              for (let i = 0; i < siblingRows.length && !verifiedParentId; i += PROBE_BATCH_SIZE) {
                const batch = siblingRows.slice(i, i + PROBE_BATCH_SIZE);
                const results = await Promise.all(
                  batch.map(async (sib) => {
                    const sibBc = sib.barcode.trim();
                    if (!sibBc) return { productId: "", errored: false };
                    try {
                      const liveSib = await tsoftFindVariantByBarcode(sf.store_domain, sf.api_version, token, sibBc);
                      return { productId: liveSib?.productId ?? "", errored: false };
                    } catch {
                      return { productId: "", errored: true };
                    }
                  }),
                );
                for (const r of results) {
                  if (r.productId) {
                    verifiedParentId = r.productId;
                    break;
                  }
                  if (r.errored) siblingProbeErrored = true;
                }
              }
            }
            if (verifiedParentId) {
              const attemptKey = `${verifiedParentId}::${normalizedItemBc}`;
              if (addedSubProductKeys.has(attemptKey)) {
                const prevState = confirmedAddedStateByKey.get(attemptKey);
                if (
                  prevState &&
                  confirmedStateMatchesDesired(prevState.stock, prevState.listTl, prevState.saleTl, stockQty, listTl, saleTl)
                ) {
                  sfSent += 1;
                  sent += 1;
                  outcome.sent += 1;
                  if (stockQty === 0) zeroed += 1;
                  markParentTouched(verifiedParentId, skuMeta.group_key, item.id);
                  continue;
                }
                // Creation confirmed in this run with a different stock/price; do not mark new update as sent until V3 PATCH succeeds
                unverifiedTotalParentIds.add(verifiedParentId);
                sfFailed += 1;
                failed += 1;
                outcome.failed += 1;
                outcome.lastError = `Beden oluşturuldu ancak güncel stok (${stockQty}) veya fiyat henüz T-Soft V3 üzerinde doğrulanamadı; yeniden denenecek.`;
                markParentTouched(verifiedParentId, skuMeta.group_key, item.id);
                continue;
              }
              // Cross-run deduplication: separate creation confirmation from stock & price confirmation
              const priorAddState = await readPersistentAddState(verifiedParentId, normalizedItemBc);
              if (priorAddState && (priorAddState.status === "confirmed" || priorAddState.status === "pending_verify")) {
                const liveCheck = await tsoftFindVariantByBarcode(sf.store_domain, sf.api_version, token, item.barcode);
                if (liveCheck && (!liveCheck.productId || liveCheck.productId === verifiedParentId)) {
                  // Variant is now visible on V3 — apply latest stock & price via PATCH instead of skipping!
                  const patchAttrs: Record<string, unknown> = { stock: stockQty };
                  if (!protectZeroPrice || listTl > 0) {
                    if (listTl > 0) patchAttrs.salePrice = listTl;
                  }
                  if (!protectZeroPrice || saleTl > 0) {
                    if (saleTl > 0) {
                      patchAttrs.salePriceDiscount = saleTl;
                      if (!patchAttrs.salePrice) patchAttrs.salePrice = saleTl;
                    }
                  }
                  await tsoftPatchVariant(sf.store_domain, sf.api_version, token, liveCheck.id, patchAttrs);
                  patchedVariantIds.add(liveCheck.id);
                  confirmedStockByVariantId.set(liveCheck.id, stockQty);
                  addedSubProductKeys.add(attemptKey);
                  attemptedSubProductKeys.add(attemptKey);
                  const effList = listTl > 0 ? listTl : (saleTl > 0 ? saleTl : liveCheck.salePrice);
                  const effSale = nextConfirmedErpSaleTl(resolvedVariantPrice, priorAddState.confirmedSaleTl);
                  confirmedAddedStateByKey.set(attemptKey, { stock: stockQty, listTl: effList, saleTl: effSale });
                  await upsertPersistentAddState(verifiedParentId, normalizedItemBc, "confirmed", stockQty, effList, effSale);
                  sfSent += 1;
                  sent += 1;
                  outcome.sent += 1;
                  if (stockQty === 0) zeroed += 1;
                  markParentTouched(verifiedParentId, skuMeta.group_key, item.id);
                  continue;
                }
                if (priorAddState.status === "confirmed") {
                  // Previously confirmed creation, V3 list is still lagging — never send duplicate add
                  addedSubProductKeys.add(attemptKey);
                  attemptedSubProductKeys.add(attemptKey);
                  confirmedAddedStateByKey.set(attemptKey, {
                    stock: priorAddState.confirmedStock,
                    listTl: priorAddState.confirmedListTl,
                    saleTl: priorAddState.confirmedSaleTl,
                  });
                  if (
                    confirmedStateMatchesDesired(
                      priorAddState.confirmedStock,
                      priorAddState.confirmedListTl,
                      priorAddState.confirmedSaleTl,
                      stockQty,
                      listTl,
                      saleTl,
                    )
                  ) {
                    // Requested stock AND prices match what was last confirmed on T-Soft — safe to mark sent
                    sfSent += 1;
                    sent += 1;
                    outcome.sent += 1;
                    if (stockQty === 0) zeroed += 1;
                    markParentTouched(verifiedParentId, skuMeta.group_key, item.id);
                    continue;
                  }
                  // Stock or price differs (or legacy row has null/unknown values): do NOT mark sent and do NOT overwrite parent stock with unverified total
                  unverifiedTotalParentIds.add(verifiedParentId);
                  sfFailed += 1;
                  failed += 1;
                  outcome.failed += 1;
                  outcome.lastError = "Beden önceden oluşturuldu ancak güncel stok/fiyat V3 üzerinde henüz doğrulanamadığı için yeniden denenecek.";
                  markParentTouched(verifiedParentId, skuMeta.group_key, item.id);
                  continue;
                }
                // Ambiguous prior add still not visible on V3 — retry verification later instead of duplicate add
                unverifiedTotalParentIds.add(verifiedParentId);
                attemptedSubProductKeys.add(attemptKey);
                sfFailed += 1;
                failed += 1;
                outcome.failed += 1;
                outcome.lastError = "Önceki beden ekleme sonucu belirsiz; çift kayıt önlemek için doğrulama yeniden denenecek.";
                continue;
              }
              // Pair-checked link: only reuse cached productCode when externalProductId matches verifiedParentId
              let mainCode =
                sfSpecificLink?.externalProductId === verifiedParentId
                  ? (sfSpecificLink.externalProductCode ?? "")
                  : "";
              if (!mainCode) {
                const liveProd = await tsoftFetchSingleProduct(sf.store_domain, sf.api_version, token, verifiedParentId);
                mainCode = (liveProd?.productCode ?? "").trim();
              }
              if (mainCode) {
                sfLinkByGroupKey.set(skuMeta.group_key, {
                  externalProductId: verifiedParentId,
                  externalProductCode: mainCode,
                });
                await db
                  .prepare(
                    `INSERT INTO storefront_product_links (tenant_id, connection_id, storefront_id, group_key, external_product_id, external_product_code, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(tenant_id, connection_id, storefront_id, group_key) DO UPDATE SET
                       external_product_id = excluded.external_product_id,
                       external_product_code = CASE
                         WHEN storefront_product_links.external_product_id != excluded.external_product_id THEN excluded.external_product_code
                         WHEN excluded.external_product_code != '' THEN excluded.external_product_code
                         ELSE storefront_product_links.external_product_code
                       END,
                       updated_at = excluded.updated_at`,
                  )
                  .bind(tenantId, connectionId, sf.id, skuMeta.group_key, verifiedParentId, mainCode, new Date().toISOString())
                  .run()
                  .catch(() => null);
                const existingSubCodes = new Set<string>();
                let existingParentVariants = variantsCacheByProductId.get(verifiedParentId);
                if (!existingParentVariants) {
                  // Never swallow read errors here; retry on service failure instead of guessing existing sub-codes
                  existingParentVariants = await tsoftFetchVariantsByProductId(sf.store_domain, sf.api_version, token, verifiedParentId);
                  variantsCacheByProductId.set(verifiedParentId, existingParentVariants);
                }
                for (const ev of existingParentVariants) {
                  if (ev.sku) existingSubCodes.add(ev.sku.toUpperCase());
                  if (ev.code) existingSubCodes.add(ev.code.toUpperCase());
                }
                // Shared atomic lock across outbox + manual push to prevent duplicate concurrent variant adds (B4)
                const lockOwner = crypto.randomUUID();
                const lockAcquired = await acquireVariantAddLock(db, {
                  tenantId,
                  storefrontId: sf.id,
                  externalProductId: verifiedParentId,
                  barcode: normalizedItemBc,
                  ownerToken: lockOwner,
                });
                if (!lockAcquired) {
                  unverifiedTotalParentIds.add(verifiedParentId);
                  sfFailed += 1;
                  failed += 1;
                  outcome.failed += 1;
                  outcome.lastError = "Bu barkod için eşzamanlı başka bir beden ekleme işlemi sürüyor; yeniden denenecek.";
                  continue;
                }
                let handledInsideLock: "sent" | "failed" | "none" = "none";
                let lockedFailureMsg = "";
                let addRes: Awaited<ReturnType<typeof tsoftV3CreateVariants>> | null = null;
                const sentListTl = listTl > 0 ? listTl : (saleTl > 0 ? saleTl : null);
                const sentSaleTl = resolvedVariantPrice.isDiscounted && saleTl > 0 ? saleTl : null;
                try {
                  // Re-fetch fresh live T-Soft variants AND re-read shared persistent state INSIDE the lock!
                  const freshParentVariants = await tsoftFetchVariantsByProductId(
                    sf.store_domain,
                    sf.api_version,
                    token,
                    verifiedParentId,
                  );
                  variantsCacheByProductId.set(verifiedParentId, freshParentVariants);
                  const freshSubCodes = new Set<string>();
                  for (const ev of freshParentVariants) {
                    if (ev.sku) freshSubCodes.add(ev.sku.toUpperCase());
                    if (ev.code) freshSubCodes.add(ev.code.toUpperCase());
                  }
                  const freshMatch = findUniqueVariantInList(freshParentVariants, normalizedItemBc);
                  if (freshMatch.conflicted) {
                    unverifiedTotalParentIds.add(verifiedParentId);
                    handledInsideLock = "failed";
                    lockedFailureMsg = "Bu barkod T-Soft üzerinde birden fazla varyantla çakıştığı için ekleme durduruldu.";
                  } else if (freshMatch.variant) {
                    // Another concurrent path already created this variant on T-Soft -> PATCH instead of duplicate POST!
                    const patchAttrs: Record<string, unknown> = { stock: stockQty };
                    if (!protectZeroPrice || listTl > 0) {
                      if (listTl > 0) patchAttrs.salePrice = listTl;
                    }
                    if (!protectZeroPrice || saleTl > 0) {
                      if (saleTl > 0) {
                        patchAttrs.salePriceDiscount = saleTl;
                        if (!patchAttrs.salePrice) patchAttrs.salePrice = saleTl;
                      }
                    }
                    await tsoftPatchVariant(sf.store_domain, sf.api_version, token, freshMatch.variant.id, patchAttrs);
                    patchedVariantIds.add(freshMatch.variant.id);
                    confirmedStockByVariantId.set(freshMatch.variant.id, stockQty);
                    addedSubProductKeys.add(attemptKey);
                    attemptedSubProductKeys.add(attemptKey);
                    const effList = listTl > 0 ? listTl : (saleTl > 0 ? saleTl : freshMatch.variant.salePrice);
                    const effSale = nextConfirmedErpSaleTl(resolvedVariantPrice, priorAddState?.confirmedSaleTl);
                    confirmedAddedStateByKey.set(attemptKey, { stock: stockQty, listTl: effList, saleTl: effSale });
                    await upsertPersistentAddState(verifiedParentId, normalizedItemBc, "confirmed", stockQty, effList, effSale);
                    variantsCacheByProductId.delete(verifiedParentId);
                    handledInsideLock = "sent";
                  } else {
                    // Not visible live yet -> re-check shared persistent state inside lock (handles lagging visibility & uncertain POSTs)
                    const lockedPriorState = await readPersistentAddState(verifiedParentId, normalizedItemBc);
                    if (lockedPriorState?.status === "confirmed") {
                      addedSubProductKeys.add(attemptKey);
                      attemptedSubProductKeys.add(attemptKey);
                      confirmedAddedStateByKey.set(attemptKey, {
                        stock: lockedPriorState.confirmedStock,
                        listTl: lockedPriorState.confirmedListTl,
                        saleTl: lockedPriorState.confirmedSaleTl,
                      });
                      if (
                        confirmedStateMatchesDesired(
                          lockedPriorState.confirmedStock,
                          lockedPriorState.confirmedListTl,
                          lockedPriorState.confirmedSaleTl,
                          stockQty,
                          listTl,
                          saleTl,
                        )
                      ) {
                        handledInsideLock = "sent";
                      } else {
                        unverifiedTotalParentIds.add(verifiedParentId);
                        handledInsideLock = "failed";
                        lockedFailureMsg = "Beden önceden oluşturuldu ancak güncel stok/fiyat V3 üzerinde henüz doğrulanamadığı için yeniden denenecek.";
                      }
                    } else if (lockedPriorState?.status === "pending_verify") {
                      unverifiedTotalParentIds.add(verifiedParentId);
                      attemptedSubProductKeys.add(attemptKey);
                      handledInsideLock = "failed";
                      lockedFailureMsg = "Önceki beden ekleme sonucu belirsiz; çift kayıt önlemek için doğrulama yeniden denenecek.";
                    } else {
                      attemptedSubProductKeys.add(attemptKey);
                      await upsertPersistentAddState(verifiedParentId, normalizedItemBc, "pending_verify", null, null, null);
                      try {
                        addRes = await tsoftV3CreateVariants({
                          storeDomain: sf.store_domain,
                          apiVersion: sf.api_version,
                          accessToken: token,
                          productId: verifiedParentId,
                          mainProductCode: mainCode,
                          colorName: skuMeta.color_name || skuMeta.color_code || "STANDART",
                          defaultSalePrice: saleTl > 0 ? saleTl : listTl,
                          existingVariants: freshParentVariants,
                          existingSubCodes: freshSubCodes,
                          forceActive: true,
                          variants: [
                            {
                              barcode: item.barcode.trim(),
                              sizeLabel: skuMeta.size_name || skuMeta.size_code || "STD",
                              ...(skuMeta.size_code?.trim() ? { sizeCode: skuMeta.size_code.trim() } : {}),
                              stock: stockQty,
                              listPrice: listTl,
                              salePrice: saleTl > 0 ? saleTl : listTl,
                            },
                          ],
                        });
                      } catch (createErr) {
                        // Unexpected throw has unknown POST status -> fail-closed: KEEP pending_verify until live T-Soft confirms!
                        addRes = {
                          ok: false,
                          createdCount: 0,
                          createdBarcodes: [],
                          failedCount: 1,
                          postAttempted: true,
                          postAttemptedBarcodes: [normalizedItemBc],
                          errorMsg: createErr instanceof Error ? createErr.message : "V3 varyant ekleme hatası",
                        };
                      }
                      const confirmedCreated = Boolean(addRes && addRes.ok && addRes.createdCount > 0);
                      const attemptedBarcodes = addRes?.postAttemptedBarcodes
                        ? new Set(addRes.postAttemptedBarcodes.map((b) => b.trim().toUpperCase()))
                        : null;
                      const wasPostAttempted = attemptedBarcodes
                        ? attemptedBarcodes.has(normalizedItemBc)
                        : Boolean(addRes?.postAttempted);
                      if (confirmedCreated) {
                        addedSubProductKeys.add(attemptKey);
                        confirmedAddedStateByKey.set(attemptKey, {
                          stock: stockQty,
                          listTl: sentListTl,
                          saleTl: sentSaleTl,
                        });
                        // Commit confirmed state BEFORE releasing lock so waiting callers immediately see it
                        await upsertPersistentAddState(verifiedParentId, normalizedItemBc, "confirmed", stockQty, sentListTl, sentSaleTl);
                        variantsCacheByProductId.delete(verifiedParentId);
                        handledInsideLock = "sent";
                      } else if (addRes && !wasPostAttempted) {
                        // Failed strictly BEFORE any POST was sent -> safe to clear pending_verify (B5)
                        await deletePersistentAddState(verifiedParentId, normalizedItemBc);
                      }
                      // If wasPostAttempted === true and not confirmed -> KEEP pending_verify so next run verifies live T-Soft before any POST!
                    }
                  }
                } finally {
                  await releaseVariantAddLock(db, {
                    tenantId,
                    storefrontId: sf.id,
                    externalProductId: verifiedParentId,
                    barcode: normalizedItemBc,
                    ownerToken: lockOwner,
                  });
                }
                if (handledInsideLock === "sent") {
                  sfSent += 1;
                  sent += 1;
                  outcome.sent += 1;
                  if (stockQty === 0) zeroed += 1;
                  markParentTouched(verifiedParentId, skuMeta.group_key, item.id);
                  continue;
                }
                if (handledInsideLock === "failed") {
                  sfFailed += 1;
                  failed += 1;
                  outcome.failed += 1;
                  outcome.lastError = lockedFailureMsg;
                  markParentTouched(verifiedParentId, skuMeta.group_key, item.id);
                  continue;
                }
                const addErr = `[${sf.label || sf.store_domain}] ${addRes?.errorMsg ?? "Yeni beden T-Soft'a eklenemedi."}`;
                sfFailed += 1;
                failed += 1;
                outcome.failed += 1;
                outcome.lastError = addErr.slice(0, 500);
                await db
                  .prepare(
                    `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                     VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_SUBPRODUCT_ADD_ERROR', ?, ?)`,
                  )
                  .bind(crypto.randomUUID(), tenantId, connectionId, item.barcode, addErr.slice(0, 500), new Date().toISOString())
                  .run()
                  .catch(() => null);
                continue;
              }
            } else if (siblingProbeErrored) {
              // Incomplete sibling verification must retry rather than close as skipped
              sfFailed += 1;
              failed += 1;
              outcome.failed += 1;
              outcome.lastError = "Kardeş beden doğrulaması tamamlanamadığı için yeni beden aktarımı yeniden denenecek.";
              continue;
            }
          }
          // Never touch parent product when this storefront did not verify a live variant match
          sfSkipped += 1;
          skipped += 1;
          outcome.skipped += 1;
          continue;
        }

        const parentProductId = matchedVariant.productId || mappedProductId;
        const priorVariantState =
          parentProductId && normalizedItemBc
            ? await readPersistentAddState(parentProductId, normalizedItemBc)
            : null;
        const priorVariantSaleTl = priorVariantState?.confirmedSaleTl ?? null;
        const hadPriorVariantErpDiscount = priorVariantSaleTl !== null && priorVariantSaleTl > 0;
        if (hadPriorVariantErpDiscount && parentProductId) {
          priorErpDiscountByProductId.add(parentProductId);
          const prevMax = priorVariantErpDiscountTlByProductId.get(parentProductId) ?? 0;
          if (priorVariantSaleTl > prevMax) {
            priorVariantErpDiscountTlByProductId.set(parentProductId, priorVariantSaleTl);
          }
        }

        const pricePatch = buildVariantPricePatchAttrs({
          currentSalePrice: matchedVariant.salePrice,
          currentSalePriceDiscount: matchedVariant.salePriceDiscount,
          desired: resolvedVariantPrice,
          protectZeroPrice,
          canClearDiscount: hadPriorVariantErpDiscount && matchesPriorErpDiscount(matchedVariant.salePriceDiscount, priorVariantSaleTl),
          priorErpDiscountTl: priorVariantSaleTl,
        });
        const variantAttrs: Record<string, unknown> = { ...pricePatch.attrs };
        if (matchedVariant.stock !== stockQty) {
          variantAttrs.stock = stockQty;
        }
        // Backfill missing Alt Ürün Kodu (sku) from verified variantCode on exact ERP barcode match (fail-closed uniqueness check)
        if (
          normalizedItemBc &&
          matchedVariant.barcode.trim().toUpperCase() === normalizedItemBc &&
          matchedVariant.sku.trim().length === 0 &&
          matchedVariant.variantCode.trim().length > 0 &&
          matchedVariant.variantCode.trim().toUpperCase() !== normalizedItemBc
        ) {
          const candidateSku = matchedVariant.variantCode.trim();
          const codeCheck = verifyVariantCodeForSkuBackfill({
            candidateVariantCode: candidateSku,
            barcode: item.barcode,
            mainProductCode: skuMeta?.external_product_code ?? "",
            productCode: skuMeta?.product_code ?? "",
            colorCode: skuMeta?.color_code ?? "",
            sizeCode: skuMeta?.size_code ?? "",
            sizeName: skuMeta?.size_name ?? "",
          });
          if (!codeCheck.ok) {
            await db
              .prepare(
                `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                 VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_VARIANT_SKU_MISMATCH', ?, ?)`,
              )
              .bind(
                crypto.randomUUID(),
                tenantId,
                connectionId,
                item.barcode,
                (codeCheck.reason ?? `Webservis Kodu beklenen ERP koduyla uyuşmuyor: "${candidateSku}"`).slice(0, 500),
                new Date().toISOString(),
              )
              .run()
              .catch(() => null);
          } else {
          try {
            const owner = await tsoftFindVariantByCode(sf.store_domain, sf.api_version, token, candidateSku, matchedVariant.id);
            if (owner && owner.id !== matchedVariant.id) {
              await db
                .prepare(
                  `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                   VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_VARIANT_SKU_CONFLICT', ?, ?)`,
                )
                .bind(
                  crypto.randomUUID(),
                  tenantId,
                  connectionId,
                  item.barcode,
                  `Alt Ürün Kodu (sku) çakışması: "${candidateSku}" mağazada başka bir varyantta (#${owner.id}) kullanılıyor.`,
                  new Date().toISOString(),
                )
                .run()
                .catch(() => null);
            } else {
              variantAttrs.sku = candidateSku;
            }
          } catch (skuCheckErr) {
            await db
              .prepare(
                `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                 VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_VARIANT_SKU_CHECK_ERROR', ?, ?)`,
              )
              .bind(
                crypto.randomUUID(),
                tenantId,
                connectionId,
                item.barcode,
                `Alt Ürün Kodu (sku) benzersizlik kontrolü doğrulanamadı: ${skuCheckErr instanceof Error ? skuCheckErr.message : "Servis hatası"}`.slice(0, 500),
                new Date().toISOString(),
              )
              .run()
              .catch(() => null);
          }
          }
        }

        if (resolvedVariantPrice.invalidDiscount && resolvedVariantPrice.invalidReason) {
          await db
            .prepare(
              `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
               VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_INVALID_DISCOUNT_PRICE', ?, ?)`,
            )
            .bind(crypto.randomUUID(), tenantId, connectionId, item.barcode, resolvedVariantPrice.invalidReason.slice(0, 500), new Date().toISOString())
            .run()
            .catch(() => null);
        }

        if (Object.keys(variantAttrs).length > 0) {
          await tsoftPatchVariant(sf.store_domain, sf.api_version, token, matchedVariant.id, variantAttrs);
        }
        patchedVariantIds.add(matchedVariant.id);
        confirmedStockByVariantId.set(matchedVariant.id, stockQty);
        const resultingVarPrice = typeof variantAttrs.salePrice === "number" ? variantAttrs.salePrice : matchedVariant.salePrice;
        const resultingVarDiscount = typeof variantAttrs.salePriceDiscount === "number" ? variantAttrs.salePriceDiscount : matchedVariant.salePriceDiscount;
        variantFinalStateById.set(matchedVariant.id, {
          stock: stockQty,
          salePrice: resultingVarPrice,
          salePriceDiscount: resultingVarDiscount,
        });

        sfSent += 1;
        sent += 1;
        outcome.sent += 1;
        if (stockQty === 0) zeroed += 1;
        if (parentProductId && normalizedItemBc) {
          // Refresh persistent confirmed stock & price on every successful variant update so stale add-state never reverts parent stock
          const patchedList = resolvedVariantPrice.hasValidErpPrice && listTl > 0 ? listTl : matchedVariant.salePrice;
          const patchedSale = nextConfirmedErpSaleTl(resolvedVariantPrice, priorVariantSaleTl);
          await upsertPersistentAddState(parentProductId, normalizedItemBc, "confirmed", stockQty, patchedList, patchedSale);
        }
        if (parentProductId && skuMeta?.group_key) {
          markParentTouched(parentProductId, skuMeta.group_key, item.id);
          if (sfSpecificLink?.externalProductId !== parentProductId) {
            // Product ID changed on this storefront — wipe stale externalProductCode in cache & DB
            sfLinkByGroupKey.set(skuMeta.group_key, {
              externalProductId: parentProductId,
              externalProductCode: "",
            });
            await db
              .prepare(
                `INSERT INTO storefront_product_links (tenant_id, connection_id, storefront_id, group_key, external_product_id, external_product_code, updated_at)
                 VALUES (?, ?, ?, ?, ?, '', ?)
                 ON CONFLICT(tenant_id, connection_id, storefront_id, group_key) DO UPDATE SET
                   external_product_id = excluded.external_product_id,
                   external_product_code = CASE
                     WHEN storefront_product_links.external_product_id != excluded.external_product_id THEN ''
                     ELSE storefront_product_links.external_product_code
                   END,
                   updated_at = excluded.updated_at`,
              )
              .bind(tenantId, connectionId, sf.id, skuMeta.group_key, parentProductId, new Date().toISOString())
              .run()
              .catch(() => null);
          }
        }
      } catch (err) {
        sfFailed += 1;
        failed += 1;
        const errMsg = err instanceof Error ? err.message : "T-Soft güncelleme hatası";
        outcome.failed += 1;
        outcome.lastError = errMsg.slice(0, 500);
        await db
          .prepare(
            `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
             VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_VARIANT_PATCH_ERROR', ?, ?)`,
          )
          .bind(crypto.randomUUID(), tenantId, connectionId, item.barcode, errMsg.slice(0, 500), new Date().toISOString())
          .run();
      }
    }

    // Update verified parent product total stock & prices AND propagate latest prices to sibling variants (never zeroing unmatched variants)
    for (const [productId, groupKey] of touchedParents.entries()) {
      let priorParentErpDiscountTl: number | null = null;
      let priorParentListTl: number | null = null;
      try {
        const [modelSkus, modelMeta] = await Promise.all([
          loadModelSkus(groupKey),
          db
            .prepare(
              `SELECT external_product_code FROM catalog_models
               WHERE tenant_id = ? AND connection_id = ? AND group_key = ? LIMIT 1`,
            )
            .bind(tenantId, connectionId, groupKey)
            .first<{ external_product_code: string | null }>(),
        ]);
        if (modelSkus.length === 0) continue;

        let liveVariants = variantsCacheByProductId.get(productId);
        if (!liveVariants) {
          // Throws on API error or truncated page so we never run missing-size detection or parent stock write on partial data
          liveVariants = await tsoftFetchVariantsByProductId(sf.store_domain, sf.api_version, token, productId);
          variantsCacheByProductId.set(productId, liveVariants);
        }
        const erpByKey = new Map(modelSkus.map((s) => [s.barcode.trim().toUpperCase(), s]));
        const { matchedByVariantId, conflictedVariantIds } = buildUniqueVariantMatches(liveVariants, erpByKey);
        // Safety guard: confirm at least one live variant on this storefront uniquely matches this ERP model before touching parent/siblings
        if (matchedByVariantId.size === 0) continue;

        const modelCtx = computeModelPriceContext(modelSkus);
        const { modelListTl, modelSaleTl } = modelCtx;

        // Read parent ERP discount history BEFORE sibling updates can clear variant confirmed_sale_tl
        const priorParentState = await readPersistentAddState(productId, PARENT_DISCOUNT_STATE_BARCODE);
        if (priorParentState) {
          priorParentErpDiscountTl = priorParentState.confirmedSaleTl;
          priorParentListTl = priorParentState.confirmedListTl;
          if (priorParentErpDiscountTl !== null && priorParentErpDiscountTl > 0) {
            priorErpDiscountByProductId.add(productId);
          }
        } else {
          const fromVariants = priorVariantErpDiscountTlByProductId.get(productId) ?? 0;
          if (fromVariants > 0) {
            priorParentErpDiscountTl = fromVariants;
            priorErpDiscountByProductId.add(productId);
          } else if (modelCtx.shouldClearDiscount) {
            const priorDiscountBeforeSibs = await db
              .prepare(
                `SELECT MAX(confirmed_sale_tl) AS max_sale FROM storefront_subproduct_add_state
                 WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND external_product_id = ? AND confirmed_sale_tl > 0`,
              )
              .bind(tenantId, connectionId, sf.id, productId)
              .first<{ max_sale: number | null }>()
              .catch(() => null);
            if (typeof priorDiscountBeforeSibs?.max_sale === "number" && priorDiscountBeforeSibs.max_sale > 0) {
              priorParentErpDiscountTl = priorDiscountBeforeSibs.max_sale;
              priorErpDiscountByProductId.add(productId);
            }
          }
        }

        const finalVariantsForParent: Array<{
          stock: number;
          salePrice: number | null;
          salePriceDiscount: number | null;
        }> = [];
        const liveKeySet = new Set<string>();
        const existingSubCodes = new Set<string>();
        for (const lv of liveVariants) {
          collectVariantKeys(lv, liveKeySet);
          if (lv.sku) existingSubCodes.add(lv.sku.toUpperCase());
          if (lv.code) existingSubCodes.add(lv.code.toUpperCase());
          if (patchedVariantIds.has(lv.id)) {
            const patchedFinal = variantFinalStateById.get(lv.id) ?? {
              stock: lv.stock,
              salePrice: lv.salePrice,
              salePriceDiscount: lv.salePriceDiscount,
            };
            finalVariantsForParent.push(patchedFinal);
            continue;
          }
          // On conflicted barcode/SKU matches, refuse to touch stock or price
          if (conflictedVariantIds.has(lv.id)) {
            finalVariantsForParent.push({
              stock: lv.stock,
              salePrice: lv.salePrice,
              salePriceDiscount: lv.salePriceDiscount,
            });
            continue;
          }
          const erpSku = matchedByVariantId.get(lv.id);
          const resolvedSib = resolveVariantVatExcludedPrices(erpSku, modelCtx);
          const sibBcUpper = erpSku?.barcode.trim().toUpperCase() ?? "";
          const priorSibState = sibBcUpper ? await readPersistentAddState(productId, sibBcUpper) : null;
          const priorSibSaleTl = priorSibState?.confirmedSaleTl ?? null;
          const hadPriorSibDiscount = priorSibSaleTl !== null && priorSibSaleTl > 0;
          if (hadPriorSibDiscount) priorErpDiscountByProductId.add(productId);
          // NEVER zero stock of an unmatched T-Soft variant; only send stock when unique ERP match is verified
          const desiredStock = erpSku ? Math.max(0, Math.round(erpSku.stock_quantity)) : null;
          const stockDiff = desiredStock !== null && lv.stock !== desiredStock;
          const sibPricePatch = buildVariantPricePatchAttrs({
            currentSalePrice: lv.salePrice,
            currentSalePriceDiscount: lv.salePriceDiscount,
            desired: resolvedSib,
            protectZeroPrice,
            canClearDiscount: hadPriorSibDiscount && matchesPriorErpDiscount(lv.salePriceDiscount, priorSibSaleTl),
            priorErpDiscountTl: priorSibSaleTl,
          });
          let sibBackfillSku: string | null = null;
          if (
            sibBcUpper &&
            lv.barcode.trim().toUpperCase() === sibBcUpper &&
            lv.sku.trim().length === 0 &&
            lv.variantCode.trim().length > 0 &&
            lv.variantCode.trim().toUpperCase() !== sibBcUpper
          ) {
            const candidateSku = lv.variantCode.trim();
            const candidateUpper = candidateSku.toUpperCase();
            const codeCheck = verifyVariantCodeForSkuBackfill({
              candidateVariantCode: candidateSku,
              barcode: erpSku?.barcode || lv.barcode,
              mainProductCode: modelMeta?.external_product_code ?? "",
              productCode: erpSku?.product_code ?? "",
              colorCode: erpSku?.color_code ?? "",
              sizeCode: erpSku?.size_code ?? "",
              sizeName: erpSku?.size_name ?? "",
            });
            const siblingCollision = codeCheck.ok && liveVariants.some(
              (other) =>
                other.id !== lv.id &&
                (other.sku.trim().toUpperCase() === candidateUpper || other.variantCode.trim().toUpperCase() === candidateUpper),
            );
            if (!codeCheck.ok) {
              await db
                .prepare(
                  `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                   VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_VARIANT_SKU_MISMATCH', ?, ?)`,
                )
                .bind(
                  crypto.randomUUID(),
                  tenantId,
                  connectionId,
                  erpSku?.barcode || lv.barcode,
                  (codeCheck.reason ?? `Webservis Kodu beklenen ERP koduyla uyuşmuyor: "${candidateSku}"`).slice(0, 500),
                  new Date().toISOString(),
                )
                .run()
                .catch(() => null);
            } else if (siblingCollision) {
              await db
                .prepare(
                  `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                   VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_VARIANT_SKU_CONFLICT', ?, ?)`,
                )
                .bind(
                  crypto.randomUUID(),
                  tenantId,
                  connectionId,
                  erpSku?.barcode || lv.barcode,
                  `Alt Ürün Kodu (sku) çakışması: "${candidateSku}" aynı üründe başka bir varyantta kullanılıyor.`,
                  new Date().toISOString(),
                )
                .run()
                .catch(() => null);
            } else {
              try {
                const owner = await tsoftFindVariantByCode(sf.store_domain, sf.api_version, token, candidateSku, lv.id);
                if (owner && owner.id !== lv.id) {
                  await db
                    .prepare(
                      `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                       VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_VARIANT_SKU_CONFLICT', ?, ?)`,
                    )
                    .bind(
                      crypto.randomUUID(),
                      tenantId,
                      connectionId,
                      erpSku?.barcode || lv.barcode,
                      `Alt Ürün Kodu (sku) çakışması: "${candidateSku}" mağazada başka bir varyantta (#${owner.id}) kullanılıyor.`,
                      new Date().toISOString(),
                    )
                    .run()
                    .catch(() => null);
                } else {
                  sibBackfillSku = candidateSku;
                }
              } catch {
                // Fail-closed: skip sku backfill when uniqueness check cannot be verified
              }
            }
          }
          if (!stockDiff && !sibPricePatch.priceChanged && !sibPricePatch.discountChanged && !sibBackfillSku) {
            finalVariantsForParent.push({
              stock: desiredStock ?? lv.stock,
              salePrice: lv.salePrice,
              salePriceDiscount: lv.salePriceDiscount,
            });
            if (desiredStock !== null) {
              confirmedStockByVariantId.set(lv.id, desiredStock);
              if (sibBcUpper) {
                const effSibList = resolvedSib.hasValidErpPrice && resolvedSib.listTl > 0 ? resolvedSib.listTl : lv.salePrice;
                const effSibSale = nextConfirmedErpSaleTl(resolvedSib, priorSibSaleTl);
                await upsertPersistentAddState(
                  productId,
                  sibBcUpper,
                  "confirmed",
                  desiredStock,
                  effSibList,
                  effSibSale,
                );
              }
            }
            continue;
          }
          const sibAttrs: Record<string, unknown> = { ...sibPricePatch.attrs };
          if (stockDiff && desiredStock !== null) sibAttrs.stock = desiredStock;
          if (sibBackfillSku) sibAttrs.sku = sibBackfillSku;
          if (Object.keys(sibAttrs).length === 0) {
            finalVariantsForParent.push({
              stock: desiredStock ?? lv.stock,
              salePrice: lv.salePrice,
              salePriceDiscount: lv.salePriceDiscount,
            });
            continue;
          }
          try {
            await tsoftPatchVariant(sf.store_domain, sf.api_version, token, lv.id, sibAttrs);
            patchedVariantIds.add(lv.id);
            const resultingSibPrice = typeof sibAttrs.salePrice === "number" ? sibAttrs.salePrice : lv.salePrice;
            const resultingSibDiscount = typeof sibAttrs.salePriceDiscount === "number" ? sibAttrs.salePriceDiscount : lv.salePriceDiscount;
            finalVariantsForParent.push({
              stock: desiredStock ?? lv.stock,
              salePrice: resultingSibPrice,
              salePriceDiscount: resultingSibDiscount,
            });
            if (desiredStock !== null) {
              confirmedStockByVariantId.set(lv.id, desiredStock);
              if (sibBcUpper) {
                const effList = resolvedSib.hasValidErpPrice && resolvedSib.listTl > 0 ? resolvedSib.listTl : lv.salePrice;
                const effSale = nextConfirmedErpSaleTl(resolvedSib, priorSibSaleTl);
                await upsertPersistentAddState(productId, sibBcUpper, "confirmed", desiredStock, effList, effSale);
              }
            }
          } catch (sibErr) {
            failedVariantIds.add(lv.id);
            finalVariantsForParent.push({
              stock: lv.stock,
              salePrice: lv.salePrice,
              salePriceDiscount: lv.salePriceDiscount,
            });
            sfFailed += 1;
            failed += 1;
            const sibErrMsg = `[${sf.label || sf.store_domain}] Varyant (${erpSku?.barcode || lv.barcode || lv.id}) güncellenemedi: ${sibErr instanceof Error ? sibErr.message : "PATCH hatası"}`;
            await db
              .prepare(
                `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                 VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_SIBLING_PATCH_ERROR', ?, ?)`,
              )
              .bind(crypto.randomUUID(), tenantId, connectionId, erpSku?.barcode || lv.barcode || lv.id, sibErrMsg.slice(0, 500), new Date().toISOString())
              .run()
              .catch(() => null);
          }
        }

        let hasUnverifiedTotal = unverifiedTotalParentIds.has(productId);

        // Add missing ERP sizes that do not exist yet on this T-Soft product via Admin API v3 (with cross-run persistent dedup + exact barcode check)
        if (modelSkus.length > 0) {
          const candidateMissing = modelSkus.filter((s) => {
            const bc = s.barcode.trim().toUpperCase();
            if (!bc || liveKeySet.has(bc)) return false;
            const attemptKey = `${productId}::${bc}`;
            return !attemptedSubProductKeys.has(attemptKey) && !addedSubProductKeys.has(attemptKey);
          });
          const missingSkus: typeof candidateMissing = [];
          for (const s of candidateMissing) {
            const bc = s.barcode.trim().toUpperCase();
            const attemptKey = `${productId}::${bc}`;
            const desiredStock = Math.max(0, Math.round(s.stock_quantity));
            const resolvedMissing = resolveVariantVatExcludedPrices(s, modelCtx);
            const { listTl: desiredListTl, saleTl: desiredSaleTl } = resolvedMissing;
            const priorState = await readPersistentAddState(productId, bc);
            // Verify exact barcode on target storefront before deciding to add (handles lagging V3 list across runs)
            const liveExact = await tsoftFindVariantByBarcode(sf.store_domain, sf.api_version, token, s.barcode.trim()).catch(() => null);
            if (liveExact && (!liveExact.productId || liveExact.productId === productId)) {
              addedSubProductKeys.add(attemptKey);
              attemptedSubProductKeys.add(attemptKey);
              let confirmedStockVal = Math.max(0, Math.round(liveExact.stock));
              let confirmedListVal = liveExact.salePrice;
              let confirmedSaleVal = nextConfirmedErpSaleTl(resolvedMissing, priorState?.confirmedSaleTl);
              if (
                confirmedStockVal !== desiredStock ||
                pricesDifferAt4Decimals(liveExact.salePrice, desiredListTl) ||
                (desiredSaleTl > 0 && pricesDifferAt4Decimals(liveExact.salePriceDiscount, desiredSaleTl))
              ) {
                const exAttrs: Record<string, unknown> = { stock: desiredStock };
                if (desiredListTl > 0) exAttrs.salePrice = desiredListTl;
                if (desiredSaleTl > 0) {
                  exAttrs.salePriceDiscount = desiredSaleTl;
                  if (!exAttrs.salePrice) exAttrs.salePrice = desiredSaleTl;
                }
                try {
                  await tsoftPatchVariant(sf.store_domain, sf.api_version, token, liveExact.id, exAttrs);
                  patchedVariantIds.add(liveExact.id);
                  confirmedStockVal = desiredStock;
                  if (desiredListTl > 0) confirmedListVal = desiredListTl;
                  confirmedSaleVal = nextConfirmedErpSaleTl(resolvedMissing, priorState?.confirmedSaleTl);
                } catch {
                  confirmedSaleVal = priorState?.confirmedSaleTl ?? null;
                  sfFailed += 1;
                  failed += 1;
                }
              }
              confirmedAddedStateByKey.set(attemptKey, {
                stock: confirmedStockVal,
                listTl: confirmedListVal,
                saleTl: confirmedSaleVal,
              });
              await upsertPersistentAddState(productId, bc, "confirmed", confirmedStockVal, confirmedListVal, confirmedSaleVal);
              continue;
            }
            if (priorState?.status === "confirmed") {
              // Previously confirmed by V1; V3 list still lagging or variant temporarily missing — never send duplicate V1 add
              addedSubProductKeys.add(attemptKey);
              attemptedSubProductKeys.add(attemptKey);
              confirmedAddedStateByKey.set(attemptKey, {
                stock: priorState.confirmedStock,
                listTl: priorState.confirmedListTl,
                saleTl: priorState.confirmedSaleTl,
              });
              if (
                !confirmedStateMatchesDesired(
                  priorState.confirmedStock,
                  priorState.confirmedListTl,
                  priorState.confirmedSaleTl,
                  desiredStock,
                  desiredListTl,
                  desiredSaleTl,
                )
              ) {
                // Unverified stock/price or unknown legacy row — do not send unverified parent total
                hasUnverifiedTotal = true;
                sfFailed += 1;
                failed += 1;
              }
              continue;
            }
            if (priorState?.status === "pending_verify") {
              // Previous ambiguous V1 add still unconfirmed on V3 — do NOT duplicate add and do NOT send unverified parent total
              hasUnverifiedTotal = true;
              attemptedSubProductKeys.add(attemptKey);
              sfFailed += 1;
              failed += 1;
              continue;
            }
            missingSkus.push(s);
          }
          // Read (externalProductId, externalProductCode) as a pair; never reuse code from a different productId
          const cachedLink = sfLinkByGroupKey.get(groupKey);
          let sfLinkCode = cachedLink?.externalProductId === productId ? (cachedLink.externalProductCode ?? "") : "";
          if (missingSkus.length > 0 && !sfLinkCode) {
            const liveProd = await tsoftFetchSingleProduct(sf.store_domain, sf.api_version, token, productId).catch(() => null);
            sfLinkCode = (liveProd?.productCode ?? "").trim();
            if (sfLinkCode) {
              sfLinkByGroupKey.set(groupKey, { externalProductId: productId, externalProductCode: sfLinkCode });
              await db
                .prepare(
                  `INSERT INTO storefront_product_links (tenant_id, connection_id, storefront_id, group_key, external_product_id, external_product_code, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(tenant_id, connection_id, storefront_id, group_key) DO UPDATE SET
                     external_product_id = excluded.external_product_id,
                     external_product_code = excluded.external_product_code,
                     updated_at = excluded.updated_at`,
                )
                .bind(tenantId, connectionId, sf.id, groupKey, productId, sfLinkCode, new Date().toISOString())
                .run()
                .catch(() => null);
            }
          }
          const mainCode = (sfLinkCode || (storefronts.length === 1 && cachedLink?.externalProductId === productId ? (modelMeta?.external_product_code ?? "") : "")).trim();
          if (missingSkus.length > 0 && mainCode) {
            const batchLockOwner = crypto.randomUUID();
            const lockedSkus: typeof missingSkus = [];
            for (const s of missingSkus) {
              const bc = s.barcode.trim().toUpperCase();
              const acquired = await acquireVariantAddLock(db, {
                tenantId,
                storefrontId: sf.id,
                externalProductId: productId,
                barcode: bc,
                ownerToken: batchLockOwner,
              });
              if (acquired) {
                lockedSkus.push(s);
              } else {
                hasUnverifiedTotal = true;
              }
            }
            if (lockedSkus.length > 0) {
              let addRes: Awaited<ReturnType<typeof tsoftV3CreateVariants>> | null = null;
              let unconfirmedCount = 0;
              const skusToCreate: typeof missingSkus = [];
              try {
                // Re-fetch fresh live T-Soft variants AND re-check shared persistent state INSIDE the lock!
                const freshLiveVariants = await tsoftFetchVariantsByProductId(sf.store_domain, sf.api_version, token, productId);
                const freshSubCodes = new Set<string>();
                for (const ev of freshLiveVariants) {
                  if (ev.sku) freshSubCodes.add(ev.sku.toUpperCase());
                  if (ev.code) freshSubCodes.add(ev.code.toUpperCase());
                }
                for (const s of lockedSkus) {
                  const bc = s.barcode.trim().toUpperCase();
                  const attemptKey = `${productId}::${bc}`;
                  const freshMatch = findUniqueVariantInList(freshLiveVariants, bc);
                  if (freshMatch.conflicted) {
                    hasUnverifiedTotal = true;
                    continue;
                  }
                  if (freshMatch.variant) {
                    const desiredStock = Math.max(0, Math.round(s.stock_quantity));
                    const { listTl, saleTl } = resolveVariantVatExcludedPrices(s, modelCtx);
                    const patchAttrs: Record<string, unknown> = { stock: desiredStock };
                    if (!protectZeroPrice || listTl > 0) {
                      if (listTl > 0) patchAttrs.salePrice = listTl;
                    }
                    if (!protectZeroPrice || saleTl > 0) {
                      if (saleTl > 0) {
                        patchAttrs.salePriceDiscount = saleTl;
                        if (!patchAttrs.salePrice) patchAttrs.salePrice = saleTl;
                      }
                    }
                    await tsoftPatchVariant(sf.store_domain, sf.api_version, token, freshMatch.variant.id, patchAttrs);
                    confirmedStockByVariantId.set(freshMatch.variant.id, desiredStock);
                    const effList = listTl > 0 ? listTl : (saleTl > 0 ? saleTl : freshMatch.variant.salePrice);
                    const effSale = saleTl > 0 ? saleTl : null;
                    addedSubProductKeys.add(attemptKey);
                    confirmedAddedStateByKey.set(attemptKey, { stock: desiredStock, listTl: effList, saleTl: effSale });
                    await upsertPersistentAddState(productId, bc, "confirmed", desiredStock, effList, effSale);
                    continue;
                  }
                  const lockedPrior = await readPersistentAddState(productId, bc);
                  if (lockedPrior?.status === "confirmed" || lockedPrior?.status === "pending_verify") {
                    // Already confirmed (lagging) or uncertain prior POST -> never send duplicate POST!
                    hasUnverifiedTotal = true;
                    continue;
                  }
                  attemptedSubProductKeys.add(attemptKey);
                  await upsertPersistentAddState(productId, bc, "pending_verify", null, null, null);
                  skusToCreate.push(s);
                }
                if (skusToCreate.length > 0) {
                  try {
                    addRes = await tsoftV3CreateVariants({
                      storeDomain: sf.store_domain,
                      apiVersion: sf.api_version,
                      accessToken: token,
                      productId,
                      mainProductCode: mainCode,
                      colorName: modelSkus[0]?.color_name || modelSkus[0]?.color_code || "STANDART",
                      defaultSalePrice: modelSaleTl > 0 ? modelSaleTl : modelListTl,
                      existingVariants: freshLiveVariants,
                      existingSubCodes: freshSubCodes,
                      forceActive: true,
                      variants: skusToCreate.map((s) => {
                        const { listTl, saleTl } = resolveVariantVatExcludedPrices(s, modelCtx);
                        return {
                          barcode: s.barcode.trim(),
                          sizeLabel: s.size_name || s.size_code || "STD",
                          ...(s.size_code?.trim() ? { sizeCode: s.size_code.trim() } : {}),
                          stock: Math.max(0, Math.round(s.stock_quantity)),
                          listPrice: listTl,
                          salePrice: saleTl > 0 ? saleTl : listTl,
                        };
                      }),
                    });
                  } catch (batchCreateErr) {
                    // Unexpected throw has unknown POST status -> fail-closed: KEEP pending_verify!
                    addRes = {
                      ok: false,
                      createdCount: 0,
                      createdBarcodes: [],
                      failedCount: skusToCreate.length,
                      postAttempted: true,
                      postAttemptedBarcodes: skusToCreate.map((s) => s.barcode.trim().toUpperCase()),
                      errorMsg: batchCreateErr instanceof Error ? batchCreateErr.message : "V3 varyant ekleme hatası",
                    };
                  }
                  const createdSet = new Set(addRes.createdBarcodes.map((b) => b.trim().toUpperCase()));
                  const attemptedSet = addRes.postAttemptedBarcodes
                    ? new Set(addRes.postAttemptedBarcodes.map((b) => b.trim().toUpperCase()))
                    : null;
                  for (const s of skusToCreate) {
                    const bc = s.barcode.trim().toUpperCase();
                    if (createdSet.has(bc)) {
                      const createdStock = Math.max(0, Math.round(s.stock_quantity));
                      const resolvedCreated = resolveVariantVatExcludedPrices(s, modelCtx);
                      const { listTl, saleTl } = resolvedCreated;
                      const sentList = listTl > 0 ? listTl : (saleTl > 0 ? saleTl : null);
                      const sentSale = resolvedCreated.isDiscounted && saleTl > 0 ? saleTl : null;
                      const attemptKey = `${productId}::${bc}`;
                      addedSubProductKeys.add(attemptKey);
                      confirmedAddedStateByKey.set(attemptKey, { stock: createdStock, listTl: sentList, saleTl: sentSale });
                      await upsertPersistentAddState(productId, bc, "confirmed", createdStock, sentList, sentSale);
                    } else {
                      const wasPostAttempted = attemptedSet ? attemptedSet.has(bc) : Boolean(addRes.postAttempted);
                      if (!wasPostAttempted) {
                        await deletePersistentAddState(productId, bc);
                      }
                      unconfirmedCount += 1;
                    }
                  }
                }
              } finally {
                for (const s of lockedSkus) {
                  await releaseVariantAddLock(db, {
                    tenantId,
                    storefrontId: sf.id,
                    externalProductId: productId,
                    barcode: s.barcode.trim().toUpperCase(),
                    ownerToken: batchLockOwner,
                  });
                }
              }
              if (unconfirmedCount > 0) {
                sfFailed += 1;
                failed += 1;
                const addErr = `[${sf.label || sf.store_domain}] ${unconfirmedCount} eksik beden eklenemedi: ${addRes?.errorMsg ?? "V3 ekleme hatası"}`;
                await db
                  .prepare(
                    `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                     VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_SUBPRODUCT_ADD_ERROR', ?, ?)`,
                  )
                  .bind(crypto.randomUUID(), tenantId, connectionId, skusToCreate[0]?.barcode ?? groupKey, addErr.slice(0, 500), new Date().toISOString())
                  .run()
                  .catch(() => null);
              }
            }
          }
        }

        // Read current parent product to manage stock, prices, and showWithDiscount without unnecessary writes
        const currentParent = await tsoftFetchSingleProduct(sf.store_domain, sf.api_version, token, productId);
        if (!currentParent) {
          throw new Error(`Ana ürün (#${productId}) T-Soft üzerinden okunamadı.`);
        }
        const hadPriorParentErpDiscount =
          (priorParentErpDiscountTl !== null && priorParentErpDiscountTl > 0) || priorErpDiscountByProductId.has(productId);
        const remainingVariantDiscountTl = computeRemainingVariantDiscountTl(finalVariantsForParent);

        const parentDecision = buildParentPriceAndDiscountAttrs({
          currentParent,
          modelCtx,
          hadPriorErpDiscount: hadPriorParentErpDiscount,
          priorParentErpDiscountTl,
          hasRemainingVariantDiscount: remainingVariantDiscountTl > 0,
          remainingVariantDiscountTl,
        });
        // Compute parent product total stock strictly when all active/added sizes are verified; skip writing stock if total is unverified
        const parentAttrs: Record<string, unknown> = { ...parentDecision.priceAttrs };
        let verifiedTotalStockForState: number | null = null;
        if (!hasUnverifiedTotal) {
          let verifiedTotalStock = 0;
          for (const lv of liveVariants) {
            if (confirmedStockByVariantId.has(lv.id)) {
              verifiedTotalStock += Math.max(0, Math.round(confirmedStockByVariantId.get(lv.id)!));
            } else {
              // Failed, conflicted, or unmatched variant: preserve storefront's verified live stock
              verifiedTotalStock += Math.max(0, Math.round(lv.stock));
            }
          }
          for (const s of modelSkus) {
            const bc = s.barcode.trim().toUpperCase();
            const attemptKey = `${productId}::${bc}`;
            if (bc && !liveKeySet.has(bc) && addedSubProductKeys.has(attemptKey)) {
              const addedState = confirmedAddedStateByKey.get(attemptKey);
              if (addedState && addedState.stock !== null) {
                verifiedTotalStock += Math.max(0, Math.round(addedState.stock));
              } else {
                hasUnverifiedTotal = true;
              }
            }
          }
          if (!hasUnverifiedTotal) {
            verifiedTotalStockForState = verifiedTotalStock;
            if (!currentParent || currentParent.stock !== verifiedTotalStock) {
              parentAttrs.stock = verifiedTotalStock;
            }
          }
        }
        const desiredParentErpSaleTl =
          modelCtx.hasAnyValidDiscount && modelSaleTl > 0 ? modelSaleTl : null;
        const desiredParentListTl =
          modelCtx.hasValidErpPrice && modelListTl > 0 ? modelListTl : (currentParent?.price ?? priorParentListTl);

        if (Object.keys(parentAttrs).length > 0 || parentDecision.showWithDiscount !== undefined) {
          const patchRes = await tsoftPatchProductWithDiscountFallback(
            sf.store_domain,
            sf.api_version,
            token,
            productId,
            parentAttrs,
            parentDecision.showWithDiscount,
          );
          if (!patchRes.showWithDiscountSaved && patchRes.showWithDiscountError) {
            sfFailed += 1;
            failed += 1;
            const swdErr = `[${sf.label || sf.store_domain}] Ana ürün (${productId}) fiyat güncellendi ancak showWithDiscount ayarlanamadı: ${patchRes.showWithDiscountError}`;
            await upsertPersistentAddState(
              productId,
              PARENT_DISCOUNT_STATE_BARCODE,
              "pending_verify",
              verifiedTotalStockForState,
              desiredParentListTl,
              patchRes.priceSaved ? desiredParentErpSaleTl : priorParentErpDiscountTl,
            );
            const affectedIds = outboxItemIdsByProductId.get(productId);
            if (affectedIds) {
              for (const itemId of affectedIds) {
                const out = itemOutcomes.get(itemId);
                if (out) {
                  out.failed += 1;
                  out.lastError = swdErr.slice(0, 500);
                }
              }
            }
            await db
              .prepare(
                `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                 VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_SHOW_WITH_DISCOUNT_ERROR', ?, ?)`,
              )
              .bind(crypto.randomUUID(), tenantId, connectionId, groupKey, swdErr.slice(0, 500), new Date().toISOString())
              .run()
              .catch(() => null);
          } else {
            await upsertPersistentAddState(
              productId,
              PARENT_DISCOUNT_STATE_BARCODE,
              "confirmed",
              verifiedTotalStockForState,
              desiredParentListTl,
              desiredParentErpSaleTl,
            );
          }
        } else if (currentParent !== null) {
          await upsertPersistentAddState(
            productId,
            PARENT_DISCOUNT_STATE_BARCODE,
            "confirmed",
            verifiedTotalStockForState,
            desiredParentListTl,
            desiredParentErpSaleTl,
          );
        }
      } catch (parentErr) {
        sfFailed += 1;
        failed += 1;
        const pErrMsg = `[${sf.label || sf.store_domain}] Ana ürün/varyant özeti güncellenemedi (${productId}): ${parentErr instanceof Error ? parentErr.message : "Servis hatası"}`;
        await upsertPersistentAddState(
          productId,
          PARENT_DISCOUNT_STATE_BARCODE,
          "pending_verify",
          null,
          priorParentListTl,
          priorParentErpDiscountTl,
        ).catch(() => null);
        const affectedIds = outboxItemIdsByProductId.get(productId);
        if (affectedIds) {
          for (const itemId of affectedIds) {
            const out = itemOutcomes.get(itemId);
            if (out) {
              out.failed += 1;
              out.lastError = pErrMsg.slice(0, 500);
            }
          }
        }
        await db
          .prepare(
            `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
             VALUES (?, ?, ?, ?, 'outbox_push', 'TSOFT_PARENT_SYNC_ERROR', ?, ?)`,
          )
          .bind(crypto.randomUUID(), tenantId, connectionId, groupKey, pErrMsg.slice(0, 500), new Date().toISOString())
          .run()
          .catch(() => null);
      }
    }

    const sfStatus = sfFailed > 0 ? (sfSent > 0 ? "partial" : "error") : "success";
    await db
      .prepare(
        `UPDATE storefront_connections
         SET last_sync_at = ?, last_sync_status = ?, last_sync_message = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ?`,
      )
      .bind(
        new Date().toISOString(),
        sfStatus,
        `Outbox: ${sfSent} güncellendi, ${sfSkipped} atlandı, ${sfFailed} hata`,
        new Date().toISOString(),
        tenantId,
        sf.id,
      )
      .run();
  }

  // Finalize each claimed outbox row once based on aggregated outcomes across all linked storefronts
  const finalizedAt = new Date().toISOString();
  for (const item of batchItems) {
    const outcome = itemOutcomes.get(item.id);
    if (!outcome) continue;
    if (outcome.failed > 0) {
      const nextRetry = (item.retry_count ?? 0) + 1;
      const nextStatus = nextRetry >= 5 ? "failed" : "pending";
      await db
        .prepare(
          `UPDATE erp_sync_outbox
           SET status = ?, retry_count = ?, last_error = ?, updated_at = ?
           WHERE tenant_id = ? AND connection_id = ? AND id = ?`,
        )
        .bind(nextStatus, nextRetry, outcome.lastError ?? "T-Soft güncelleme hatası", finalizedAt, tenantId, connectionId, item.id)
        .run();
    } else if (outcome.sent > 0) {
      await db
        .prepare(
          `UPDATE erp_sync_outbox
           SET status = 'sent', last_error = NULL, updated_at = ?
           WHERE tenant_id = ? AND connection_id = ? AND id = ?`,
        )
        .bind(finalizedAt, tenantId, connectionId, item.id)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE erp_sync_outbox
           SET status = 'skipped', last_error = ?, updated_at = ?
           WHERE tenant_id = ? AND connection_id = ? AND id = ?`,
        )
        .bind("T-Soft mağazasında eşleşen barkod bulunamadı", finalizedAt, tenantId, connectionId, item.id)
        .run();
    }
  }

  const remRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM erp_sync_outbox
       WHERE tenant_id = ? AND connection_id = ? AND status = 'pending'`,
    )
    .bind(tenantId, connectionId)
    .first<{ cnt: number }>();

  const remainingPending = Number(remRow?.cnt ?? 0);
  const durationMs = Date.now() - startedAt;
  const processed = batchItems.length;
  const status: "success" | "partial" | "error" =
    failed > 0 ? (sent > 0 || skipped > 0 ? "partial" : "error") : "success";
  const message = `T-Soft aktarım: ${sent} güncellendi, ${skipped} eşleşmedi, ${failed} hata${supersededIds.length > 0 ? `, ${supersededIds.length} mükerrer elendi` : ""} (Kalan kuyruk: ${remainingPending}).`;

  await db
    .prepare(
      `INSERT INTO erp_sync_logs (
         id, tenant_id, connection_id, trigger_source, status,
         fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      tenantId,
      connectionId,
      triggerSource,
      status,
      processed,
      sent,
      zeroed,
      failed,
      durationMs,
      message,
      new Date().toISOString(),
    )
    .run();

  return {
    processed,
    sent,
    skipped,
    failed,
    zeroed,
    superseded: supersededIds.length,
    remainingPending,
    durationMs,
    message,
  };
}

export interface AutoDraftCronResult {
  readonly checked: number;
  readonly created: number;
  readonly linked: number;
  readonly failed: number;
  readonly createdCodes: readonly string[];
  readonly message: string;
}

/**
 * Cron helper: detects active-stock, priced ERP models that have no T-Soft storefront link yet,
 * double-checks T-Soft v3 (code + barcode) to avoid duplicates, and creates a passive (IsActive=0)
 * draft product with all size/barcode sub-products via REST v1.
 */
export async function autoCreateMissingDraftProducts(
  db: D1Database,
  encryptionKey: string,
  tenantId: string,
  connectionId: string,
  maxModels = 3,
  searchQuery = "",
): Promise<AutoDraftCronResult> {
  const startedAt = Date.now();
  const trimmedSearch = searchQuery.trim();
  const normalizedSearchTr = trimmedSearch.toLocaleLowerCase("tr");
  const normalizedSearchAscii = trimmedSearch.toLowerCase();
  const storefrontsRes = await db
    .prepare(
      `SELECT id, tenant_id, erp_connection_id, label, store_domain, api_version,
              encrypted_credentials_json, cached_token_encrypted, token_expires_at, default_category_id
       FROM storefront_connections
       WHERE tenant_id = ? AND erp_connection_id = ? AND is_enabled = 1`,
    )
    .bind(tenantId, connectionId)
    .all<StorefrontDbRow>();

  const storefronts = storefrontsRes.results;
  if (storefronts.length === 0) {
    return { checked: 0, created: 0, linked: 0, failed: 0, createdCodes: [], message: "Aktif mağaza bağlantısı bulunamadı." };
  }

  const [linkedRowsRes, groupedErpRes] = await Promise.all([
    db
      .prepare(
        `SELECT group_key, product_code, color_code
         FROM catalog_models
         WHERE tenant_id = ? AND connection_id = ?
           AND external_product_id IS NOT NULL AND external_product_id != ''`,
      )
      .bind(tenantId, connectionId)
      .all<{ group_key: string; product_code: string; color_code: string }>(),
    db
      .prepare(
        `SELECT product_code,
                COALESCE(NULLIF(TRIM(color_code), ''), NULLIF(TRIM(color_name), ''), 'STD') AS color_code,
                MAX(product_name) AS product_name,
                MAX(color_name) AS color_name,
                SUM(stock_quantity) AS total_stock,
                MAX(site_list_minor) AS site_list_minor,
                MAX(site_sale_minor) AS site_sale_minor,
                MAX(vat_rate_bps) AS vat_rate_bps,
                MAX(currency) AS currency,
                MAX(last_synced_at) AS last_synced_at
         FROM erp_sku_state
         WHERE tenant_id = ? AND connection_id = ?
           AND product_code != ''
         GROUP BY product_code, COALESCE(NULLIF(TRIM(color_code), ''), NULLIF(TRIM(color_name), ''), 'STD')
         HAVING SUM(stock_quantity) > 0 AND (MAX(site_sale_minor) > 0 OR MAX(site_list_minor) > 0)
         ORDER BY MAX(last_synced_at) DESC`,
      )
      .bind(tenantId, connectionId)
      .all<{
        product_code: string;
        color_code: string;
        product_name: string;
        color_name: string;
        total_stock: number;
        site_list_minor: number;
        site_sale_minor: number;
        vat_rate_bps: number;
        currency: string;
        last_synced_at: string;
      }>(),
  ]);

  const linkedKeySet = new Set<string>();
  for (const row of linkedRowsRes.results) {
    if (row.group_key) linkedKeySet.add(row.group_key.toUpperCase());
    const pc = (row.product_code ?? "").trim().toUpperCase();
    const cc = (row.color_code ?? "").trim().toUpperCase() || "STD";
    if (pc) linkedKeySet.add(`${pc}::${cc}`);
  }

  const limit = Math.max(1, Math.min(10, maxModels));
  const candidates: Array<{
    product_code: string;
    norm_color_code: string;
    product_name: string;
    color_name: string;
    total_stock: number;
    site_list_minor: number;
    site_sale_minor: number;
    vat_rate_bps: number;
    currency: string;
    last_synced_at: string;
  }> = [];

  for (const row of groupedErpRes.results) {
    const pc = (row.product_code ?? "").trim();
    if (!pc) continue;
    const rawColor = (row.color_code ?? "").trim();
    const normColor = rawColor || "STD";
    if (trimmedSearch) {
      const hayTr = `${pc} ${row.product_name ?? ""} ${row.color_name ?? ""} ${rawColor}`.toLocaleLowerCase("tr");
      const hayAscii = `${pc} ${row.product_name ?? ""} ${row.color_name ?? ""} ${rawColor}`.toLowerCase();
      if (!hayTr.includes(normalizedSearchTr) && !hayAscii.includes(normalizedSearchAscii)) {
        continue;
      }
      // When searching a specific product, always re-verify live against T-Soft so products
      // deleted on T-Soft (whose stale external_product_id remained in D1) can be recreated.
    } else {
      const key1 = `${pc}::${rawColor || (row.color_name ?? "").trim() || "STD"}`.toUpperCase();
      const key2 = `${pc}::${normColor}`.toUpperCase();
      if (linkedKeySet.has(key1) || linkedKeySet.has(key2)) continue;
    }
    candidates.push({
      product_code: pc,
      norm_color_code: normColor,
      product_name: row.product_name,
      color_name: row.color_name,
      total_stock: row.total_stock,
      site_list_minor: row.site_list_minor,
      site_sale_minor: row.site_sale_minor,
      vat_rate_bps: row.vat_rate_bps,
      currency: row.currency,
      last_synced_at: row.last_synced_at,
    });
    if (candidates.length >= limit) break;
  }

  if (candidates.length === 0) {
    return {
      checked: 0,
      created: 0,
      linked: 0,
      failed: 0,
      createdCodes: [],
      message: trimmedSearch
        ? `"${trimmedSearch}" araması için stoklu ve fiyatlı ERP ürünü bulunamadı.`
        : "T-Soft'ta eksik stoklu yeni ERP ürünü bulunamadı.",
    };
  }

  let checked = 0;
  let created = 0;
  let linked = 0;
  let failed = 0;
  let partialVariantDrafts = 0;
  const createdCodes: string[] = [];
  const errorNotes: string[] = [];
  const noCategoryNotes: string[] = [];

  const v1TokenCtx = createTsoftRestTokenContext({ db, tenantId, encryptionKey });

  for (const sf of storefronts) {
    const defaultCategoryId = (sf.default_category_id ?? "").trim();
    let skippedNoCategoryForSf = 0;
    let creds: StorefrontCredentials;
    try {
      creds = JSON.parse(await unsealSecret(sf.encrypted_credentials_json, encryptionKey)) as StorefrontCredentials;
    } catch {
      continue;
    }
    const v1User = creds.restV1Username?.trim() ?? "";
    const v1Pass = creds.restV1Password?.trim() ?? "";
    if (!v1User || !v1Pass) continue;

    let token = "";
    try {
      token = await getValidStorefrontToken(db, encryptionKey, sf);
    } catch {
      continue;
    }

    for (const cand of candidates) {
      checked += 1;
      const productCode = cand.product_code.trim();
      const effectiveColorKey = cand.norm_color_code.trim() || "STD";
      const isStdColor = effectiveColorKey.toUpperCase() === "STD";
      const groupKey = `${productCode}::${effectiveColorKey}`;

      // B2: Match strictly on effective color key (color_code fallback to color_name) so empty-color_code models with distinct colors never merge
      const skusRes = await db
        .prepare(
          `SELECT barcode, size_name, size_code, stock_quantity, site_list_minor, site_sale_minor
           FROM erp_sku_state
           WHERE tenant_id = ? AND connection_id = ? AND product_code = ?
             AND UPPER(COALESCE(NULLIF(TRIM(color_code), ''), NULLIF(TRIM(color_name), ''), 'STD')) = UPPER(?)
           ORDER BY CAST(size_name AS REAL) ASC, size_name ASC, barcode ASC`,
        )
        .bind(tenantId, connectionId, productCode, effectiveColorKey)
        .all<{
          barcode: string;
          size_name: string;
          size_code: string;
          stock_quantity: number;
          site_list_minor: number;
          site_sale_minor: number;
        }>();

      const variants = skusRes.results;
      if (variants.length === 0) continue;

      // Pre-flight check on T-Soft v3 (code + first 2 barcodes) to link existing products instead of duplicating
      let existingId = "";
      let existingCode = "";
      let existingVisible = false;
      const byCode = await tsoftFindProductByCode(
        sf.store_domain,
        sf.api_version,
        token,
        productCode,
        isStdColor ? undefined : effectiveColorKey,
      ).catch(() => null);
      if (byCode?.id) {
        existingId = byCode.id;
        existingCode = byCode.productCode;
        existingVisible = byCode.visibility;
      } else {
        for (const v of variants.slice(0, 2)) {
          const bc = v.barcode?.trim();
          if (!bc) continue;
          const foundVar = await tsoftFindVariantByBarcode(sf.store_domain, sf.api_version, token, bc).catch(() => null);
          if (foundVar?.productId) {
            existingId = foundVar.productId;
            break;
          }
        }
      }

      const nowIso = new Date().toISOString();
      if (existingId) {
        await db
          .prepare(
            `INSERT INTO catalog_models (
               tenant_id, connection_id, group_key, product_code, color_code,
               is_published, external_product_id, external_product_code, external_synced_at, updated_by, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'tsoft_auto_link', ?)
             ON CONFLICT(tenant_id, connection_id, group_key) DO UPDATE SET
               external_product_id = excluded.external_product_id,
               external_product_code = CASE WHEN excluded.external_product_code != '' THEN excluded.external_product_code ELSE catalog_models.external_product_code END,
               external_synced_at = excluded.external_synced_at,
               updated_at = excluded.updated_at`,
          )
          .bind(
            tenantId,
            connectionId,
            groupKey,
            productCode,
            isStdColor ? "" : effectiveColorKey,
            existingVisible ? 1 : 0,
            existingId,
            existingCode,
            nowIso,
            nowIso,
          )
          .run()
          .catch(() => null);
        linked += 1;
        continue;
      }

      if (!defaultCategoryId) {
        skippedNoCategoryForSf += 1;
        continue;
      }

      const displayTitle = cand.color_name?.trim()
        ? `${cand.product_name.trim()} - ${cand.color_name.trim()}`
        : cand.product_name.trim();
      const vatPct =
        typeof cand.vat_rate_bps === "number" && cand.vat_rate_bps >= 0
          ? Math.round(cand.vat_rate_bps / 100)
          : 10;
      const draftModelCtx = computeModelPriceContext(
        variants.length > 0
          ? variants.map((v) => ({
              stock_quantity: v.stock_quantity,
              site_list_minor: v.site_list_minor,
              site_sale_minor: v.site_sale_minor,
              vat_rate_bps: cand.vat_rate_bps,
            }))
          : [
              {
                stock_quantity: cand.total_stock,
                site_list_minor: cand.site_list_minor,
                site_sale_minor: cand.site_sale_minor,
                vat_rate_bps: cand.vat_rate_bps,
              },
            ],
      );
      const listPriceTl = draftModelCtx.modelListTl;
      const salePriceTl = draftModelCtx.modelSaleTl;

      const draftVariantsInput = variants.map((v) => {
        const vp = resolveVariantVatExcludedPrices(
          {
            stock_quantity: v.stock_quantity,
            site_list_minor: v.site_list_minor,
            site_sale_minor: v.site_sale_minor,
            vat_rate_bps: cand.vat_rate_bps,
          },
          draftModelCtx,
        );
        return {
          barcode: v.barcode,
          sizeLabel: v.size_name || v.size_code || "STD",
          ...(v.size_code?.trim() ? { sizeCode: v.size_code.trim() } : {}),
          stock: v.stock_quantity,
          listPrice: vp.listTl > 0 ? vp.listTl : listPriceTl,
          salePrice: vp.isDiscounted ? vp.saleTl : 0,
        };
      });

      const draftRes = await tsoftV1CreatePassiveDraftProduct({
        tokenCtx: v1TokenCtx,
        storeDomain: sf.store_domain,
        username: v1User,
        password: v1Pass,
        productCode,
        ...(isStdColor ? {} : { colorCode: effectiveColorKey }),
        ...(cand.color_name?.trim() ? { colorName: cand.color_name.trim() } : {}),
        productName: displayTitle,
        sellingPrice: listPriceTl,
        ...(draftModelCtx.hasAnyValidDiscount && salePriceTl > 0 ? { discountedPrice: salePriceTl } : {}),
        vatPercent: vatPct,
        currency: cand.currency || "TRY",
        totalStock: cand.total_stock,
        defaultCategoryId,
        strictDefaultCategory: true,
        skipSubProducts: true,
        variants: draftVariantsInput,
      });

      let resolvedExternalId = draftRes.externalProductId;
      if (draftRes.ok && !resolvedExternalId && draftRes.externalProductCode) {
        const v3Lookup = await tsoftFindProductByCode(
          sf.store_domain,
          sf.api_version,
          token,
          draftRes.externalProductCode,
        ).catch(() => null);
        if (v3Lookup?.id) {
          resolvedExternalId = v3Lookup.id;
        }
      }

      if (draftRes.ok && resolvedExternalId) {
        let variantsIncomplete = false;
        if (draftRes.created && draftVariantsInput.length > 0) {
          const v3VarRes = await tsoftV3CreateVariants({
            storeDomain: sf.store_domain,
            apiVersion: sf.api_version,
            accessToken: token,
            productId: resolvedExternalId,
            mainProductCode: draftRes.externalProductCode,
            colorName: cand.color_name?.trim() || (isStdColor ? "STANDART" : effectiveColorKey) || "STANDART",
            defaultListPrice: listPriceTl,
            defaultSalePrice: salePriceTl,
            variants: draftVariantsInput,
          }).catch((vErr) => ({
            ok: false,
            createdCount: 0,
            createdBarcodes: [] as readonly string[],
            failedCount: draftVariantsInput.length,
            postAttempted: false,
            errorMsg: vErr instanceof Error ? vErr.message : "V3 varyant oluşturma hatası",
          }));
          const createdBarcodeSet = new Set(v3VarRes.createdBarcodes.map((b) => b.trim().toUpperCase()));
          if (createdBarcodeSet.size > 0) {
            for (const dv of draftVariantsInput) {
              const dvBc = dv.barcode.trim().toUpperCase();
              if (!createdBarcodeSet.has(dvBc)) continue;
              await upsertPersistentSubproductAddState(db, {
                tenantId,
                connectionId,
                storefrontId: sf.id,
                externalProductId: resolvedExternalId,
                barcode: dvBc,
                status: "confirmed",
                confirmedStock: dv.stock,
                confirmedListTl: dv.listPrice > 0 ? dv.listPrice : null,
                confirmedSaleTl: dv.salePrice > 0 ? dv.salePrice : null,
              }).catch(() => null);
            }
          }
          if (!v3VarRes.ok || v3VarRes.createdCount < draftVariantsInput.length) {
            variantsIncomplete = true;
            partialVariantDrafts += 1;
            failed += 1;
            errorNotes.push(
              `${draftRes.externalProductCode} (varyant ${v3VarRes.createdCount}/${draftVariantsInput.length}): ${v3VarRes.errorMsg ?? "eksik varyant"}`,
            );
          }
        }
        let showWithDiscountIncomplete = false;
        // Apply exact parent price, discountPrice & showWithDiscount via v3 WITHOUT touching visibility (keeps passive draft passive!)
        if (draftRes.created && draftModelCtx.hasValidErpPrice) {
          const draftParentAttrs: Record<string, unknown> = {};
          if (listPriceTl > 0) draftParentAttrs.price = listPriceTl;
          if (draftModelCtx.hasAnyValidDiscount && salePriceTl > 0) {
            draftParentAttrs.discountPrice = salePriceTl;
          }
          try {
            const draftPatchRes = await tsoftPatchProductWithDiscountFallback(
              sf.store_domain,
              sf.api_version,
              token,
              resolvedExternalId,
              draftParentAttrs,
              draftModelCtx.hasAnyValidDiscount ? true : undefined,
            );
            if (!draftPatchRes.showWithDiscountSaved && draftPatchRes.showWithDiscountError) {
              showWithDiscountIncomplete = true;
              failed += 1;
              const swdErr = `[${sf.label || sf.store_domain}] Taslak ürün (${draftRes.externalProductCode}) oluşturuldu ancak showWithDiscount ayarlanamadı: ${draftPatchRes.showWithDiscountError}`;
              errorNotes.push(`${draftRes.externalProductCode} (showWithDiscount): ${draftPatchRes.showWithDiscountError}`);
              await db
                .prepare(
                  `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                   VALUES (?, ?, ?, ?, 'auto_draft_cron', 'TSOFT_SHOW_WITH_DISCOUNT_ERROR', ?, ?)`,
                )
                .bind(crypto.randomUUID(), tenantId, connectionId, groupKey, swdErr.slice(0, 500), new Date().toISOString())
                .run()
                .catch(() => null);
            }
          } catch (draftPatchErr) {
            showWithDiscountIncomplete = true;
            failed += 1;
            const patchErrMsg = draftPatchErr instanceof Error ? draftPatchErr.message : "V3 fiyat/showWithDiscount güncelleme hatası";
            const swdErr = `[${sf.label || sf.store_domain}] Taslak ürün (${draftRes.externalProductCode}) oluşturuldu ancak fiyat/showWithDiscount güncellenemedi: ${patchErrMsg}`;
            errorNotes.push(`${draftRes.externalProductCode} (fiyat/showWithDiscount): ${patchErrMsg}`);
            await db
              .prepare(
                `INSERT INTO erp_sync_errors (id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at)
                 VALUES (?, ?, ?, ?, 'auto_draft_cron', 'TSOFT_SHOW_WITH_DISCOUNT_ERROR', ?, ?)`,
              )
              .bind(crypto.randomUUID(), tenantId, connectionId, groupKey, swdErr.slice(0, 500), new Date().toISOString())
              .run()
              .catch(() => null);
          }
          await upsertPersistentSubproductAddState(db, {
            tenantId,
            connectionId,
            storefrontId: sf.id,
            externalProductId: resolvedExternalId,
            barcode: PARENT_DISCOUNT_STATE_BARCODE,
            status: showWithDiscountIncomplete ? "pending_verify" : "confirmed",
            confirmedStock: cand.total_stock,
            confirmedListTl: listPriceTl > 0 ? listPriceTl : null,
            confirmedSaleTl: draftModelCtx.hasAnyValidDiscount && salePriceTl > 0 ? salePriceTl : null,
          }).catch(() => null);
        }
        const draftCatsJson = draftRes.created ? JSON.stringify([defaultCategoryId]) : "[]";
        const draftPrimaryCat = draftRes.created ? defaultCategoryId : "";
        await db
          .prepare(
            `INSERT INTO catalog_models (
               tenant_id, connection_id, group_key, product_code, color_code,
               is_published, category_ids_json, primary_category_id,
               external_product_id, external_product_code, external_synced_at, updated_by, updated_at
             ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'tsoft_auto_draft', ?)
             ON CONFLICT(tenant_id, connection_id, group_key) DO UPDATE SET
               is_published = 0,
               category_ids_json = CASE WHEN (catalog_models.category_ids_json IS NULL OR catalog_models.category_ids_json = '' OR catalog_models.category_ids_json = '[]') AND excluded.category_ids_json != '[]' THEN excluded.category_ids_json ELSE catalog_models.category_ids_json END,
               primary_category_id = CASE WHEN (catalog_models.primary_category_id IS NULL OR catalog_models.primary_category_id = '') AND excluded.primary_category_id != '' THEN excluded.primary_category_id ELSE catalog_models.primary_category_id END,
               external_product_id = excluded.external_product_id,
               external_product_code = CASE WHEN excluded.external_product_code != '' THEN excluded.external_product_code ELSE catalog_models.external_product_code END,
               external_synced_at = excluded.external_synced_at,
               updated_at = excluded.updated_at`,
          )
          .bind(
            tenantId,
            connectionId,
            groupKey,
            productCode,
            isStdColor ? "" : effectiveColorKey,
            draftCatsJson,
            draftPrimaryCat,
            resolvedExternalId,
            draftRes.externalProductCode,
            nowIso,
            nowIso,
          )
          .run()
          .catch(() => null);
        if (draftRes.created) {
          created += 1;
          const partialFlags = [
            variantsIncomplete ? "kısmi varyant" : "",
            showWithDiscountIncomplete ? "showWithDiscount hatası" : "",
          ].filter(Boolean);
          createdCodes.push(
            partialFlags.length > 0 ? `${draftRes.externalProductCode} (${partialFlags.join(", ")})` : draftRes.externalProductCode,
          );
        } else {
          linked += 1;
        }
      } else {
        failed += 1;
        errorNotes.push(`${productCode}: ${draftRes.errorMsg ?? "oluşturulamadı"}`);
      }
    }
    if (skippedNoCategoryForSf > 0) {
      const sfDisplayName = sf.label?.trim() || sf.store_domain;
      noCategoryNotes.push(
        `${skippedNoCategoryForSf} yeni ürün açılmadı: ${sfDisplayName} için yeni ürün kategorisi seçilmemiş.`,
      );
    }
  }

  const detailMsg =
    created > 0 || linked > 0 || failed > 0
      ? [
          `Pasif taslak aktarımı: ${created} yeni ürün açıldı`,
          partialVariantDrafts > 0 ? `${partialVariantDrafts} üründe eksik/hatalı varyant` : "",
          linked > 0 ? `${linked} mevcut ürün eşleştirildi` : "",
          failed > 0 ? `${failed} hata (${errorNotes.slice(0, 2).join("; ")})` : "",
          ...noCategoryNotes,
          createdCodes.length > 0 ? `[${createdCodes.join(", ")}]` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : noCategoryNotes.length > 0
        ? noCategoryNotes.join(" · ")
        : "T-Soft'ta eksik yeni ürün bulunamadı (veya REST v1 bilgisi eksik).";

  if (created > 0 || linked > 0 || failed > 0) {
    const durationMs = Date.now() - startedAt;
    const status: "success" | "partial" | "error" =
      failed > 0 || partialVariantDrafts > 0 ? (created > 0 || linked > 0 ? "partial" : "error") : "success";
    await db
      .prepare(
        `INSERT INTO erp_sync_logs (
           id, tenant_id, connection_id, trigger_source, status,
           fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
         ) VALUES (?, ?, ?, 'auto_draft_cron', ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        tenantId,
        connectionId,
        status,
        checked,
        created + linked,
        failed,
        durationMs,
        detailMsg.slice(0, 500),
        new Date().toISOString(),
      )
      .run()
      .catch(() => null);
  }

  return { checked, created, linked, failed, createdCodes, message: detailMsg };
}
