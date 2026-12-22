import type { ErpPriceFieldMapping, ErpProviderCode } from "@omni-commerce/shared-contracts";
import { decryptAesGcm, sha256Hex } from "@omni-commerce/core-security";
import {
  fetchKorgunInventory,
  toMinorUnits,
  type KorgunConnectionSecrets,
  type RawErpProductRow,
} from "./adapters/korgun-soap.js";

export interface StoredConnectionConfig {
  readonly soapNamespace: string;
  readonly locations: readonly string[];
  readonly stockOperation: string;
  readonly catalogOperation: string;
  readonly priceFieldMapping: ErpPriceFieldMapping;
  readonly currency: "TRY" | "USD" | "EUR" | "GBP";
  readonly defaultVatRateBps: number;
  readonly zeroStockMinCatalogCount: number;
  readonly protectZeroPrice: boolean;
  readonly syncIntervalMinutes: number;
}

export interface ErpConnectionDbRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly label: string;
  readonly account_code: string | null;
  readonly provider_code: ErpProviderCode;
  readonly encrypted_secrets: string;
  readonly encryption_iv: string;
  readonly config_json: string;
  readonly is_enabled: number;
  readonly auto_sync_enabled: number;
  readonly last_sync_at: string | null;
  readonly last_sync_status: string | null;
  readonly last_sync_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ExistingSkuState {
  readonly barcode: string;
  readonly stock_quantity: number;
  readonly site_list_minor: number;
  readonly site_sale_minor: number;
  readonly marketplace_list_minor: number;
  readonly marketplace_sale_minor: number;
  readonly dealer_minor: number;
  readonly vat_rate_bps: number;
  readonly payload_hash: string;
  readonly last_movement_at: string | null;
  readonly last_movement_source: string | null;
}

let ensuredLastMovementColumns = false;

export async function ensureLastMovementColumns(db: D1Database): Promise<void> {
  if (ensuredLastMovementColumns) return;
  try {
    await db.prepare(`ALTER TABLE erp_sku_state ADD COLUMN last_movement_at TEXT`).run();
  } catch {
    // Column already exists
  }
  try {
    await db.prepare(`ALTER TABLE erp_sku_state ADD COLUMN last_movement_source TEXT`).run();
  } catch {
    // Column already exists
  }
  ensuredLastMovementColumns = true;
}

export interface SyncExecutionResult {
  readonly status: "success" | "partial" | "skipped" | "error";
  readonly fetchedRows: number;
  readonly changedRows: number;
  readonly zeroedRows: number;
  readonly errorCount: number;
  readonly durationMs: number;
  readonly message: string;
}

function pickPriceMinor(
  row: RawErpProductRow,
  fieldName: string,
  previousMinor: number,
  protectZeroPrice: boolean,
): number {
  const direct = row.fields[fieldName];
  let raw = direct;
  if (raw === undefined) {
    const target = fieldName.toLowerCase();
    for (const [k, v] of Object.entries(row.fields)) {
      if (k.toLowerCase() === target) {
        raw = v;
        break;
      }
    }
  }
  const parsedMinor = toMinorUnits(raw);
  if (parsedMinor === 0 && protectZeroPrice && previousMinor > 0) {
    return previousMinor;
  }
  return parsedMinor;
}

async function runBatchedStatements(
  db: D1Database,
  statements: readonly D1PreparedStatement[],
  chunkSize = 50,
): Promise<void> {
  for (let i = 0; i < statements.length; i += chunkSize) {
    const slice = statements.slice(i, i + chunkSize);
    if (slice.length > 0) {
      await db.batch([...slice]);
    }
  }
}

export async function runErpConnectionSync(
  db: D1Database,
  encryptionKey: string,
  tenantId: string,
  connectionId: string,
  triggerSource: "manual" | "cron",
): Promise<SyncExecutionResult> {
  const startedAt = Date.now();
  const nowIso = new Date(startedAt).toISOString();
  const todayIso = nowIso.slice(0, 10);

  await ensureLastMovementColumns(db);

  const conn = await db
    .prepare(`SELECT * FROM erp_connections WHERE id = ? AND tenant_id = ? LIMIT 1`)
    .bind(connectionId, tenantId)
    .first<ErpConnectionDbRow>();

  if (!conn) {
    throw new Error("ERP bağlantısı bulunamadı.");
  }

  const config = JSON.parse(conn.config_json) as StoredConnectionConfig;

  try {
    const decryptedJson = await decryptAesGcm(conn.encrypted_secrets, conn.encryption_iv, encryptionKey);
    const secrets = JSON.parse(decryptedJson) as KorgunConnectionSecrets;

    if (conn.provider_code !== "korgun_soap") {
      throw new Error(`Bu ERP adaptörü henüz aktif değil: ${conn.provider_code}`);
    }

    // Load cached WSDL parameter map if available
    const kvRow = await db
      .prepare(
        `SELECT value_json FROM erp_runtime_kv WHERE tenant_id = ? AND connection_id = ? AND kv_key = 'wsdl_param_map' LIMIT 1`,
      )
      .bind(tenantId, connectionId)
      .first<{ value_json: string }>();

    const cachedParamMap = kvRow
      ? (JSON.parse(kvRow.value_json) as Record<string, readonly string[]>)
      : undefined;

    const fetched = await fetchKorgunInventory(
      secrets,
      {
        soapNamespace: config.soapNamespace,
        locations: config.locations,
        stockOperation: config.stockOperation,
        catalogOperation: config.catalogOperation,
      },
      cachedParamMap,
    );

    if (fetched.discoveredParamMap) {
      await db
        .prepare(
          `INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json, updated_at)
           VALUES (?, ?, 'wsdl_param_map', ?, ?)
           ON CONFLICT(tenant_id, connection_id, kv_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .bind(tenantId, connectionId, JSON.stringify(fetched.discoveredParamMap), nowIso)
        .run();
    }

    // Load current SKU state for this tenant + connection
    const existingRes = await db
      .prepare(
        `SELECT barcode, stock_quantity, site_list_minor, site_sale_minor,
                marketplace_list_minor, marketplace_sale_minor, dealer_minor,
                vat_rate_bps, payload_hash, last_movement_at, last_movement_source
         FROM erp_sku_state
         WHERE tenant_id = ? AND connection_id = ?`,
      )
      .bind(tenantId, connectionId)
      .all<ExistingSkuState>();

    const existingMap = new Map<string, ExistingSkuState>();
    for (const row of existingRes.results) {
      existingMap.set(row.barcode, row);
    }

    const seenBarcodes = new Set<string>();
    const writeStatements: D1PreparedStatement[] = [];
    let changedRows = 0;

    for (const row of fetched.rows) {
      seenBarcodes.add(row.barcode);
      const prev = existingMap.get(row.barcode);

      const siteListMinor = pickPriceMinor(
        row,
        config.priceFieldMapping.siteListField,
        prev?.site_list_minor ?? 0,
        config.protectZeroPrice,
      );
      const siteSaleMinor = pickPriceMinor(
        row,
        config.priceFieldMapping.siteSaleField,
        prev?.site_sale_minor ?? 0,
        config.protectZeroPrice,
      );
      const marketplaceListMinor = pickPriceMinor(
        row,
        config.priceFieldMapping.marketplaceListField,
        prev?.marketplace_list_minor ?? 0,
        config.protectZeroPrice,
      );
      const marketplaceSaleMinor = pickPriceMinor(
        row,
        config.priceFieldMapping.marketplaceSaleField,
        prev?.marketplace_sale_minor ?? 0,
        config.protectZeroPrice,
      );
      const dealerMinor = pickPriceMinor(
        row,
        config.priceFieldMapping.dealerField,
        prev?.dealer_minor ?? 0,
        config.protectZeroPrice,
      );

      const vatRateBps =
        row.vatRatePercent !== null && row.vatRatePercent >= 0
          ? Math.round(row.vatRatePercent * 100)
          : (prev?.vat_rate_bps ?? config.defaultVatRateBps);

      const hashInput = [
        row.stockQuantity,
        siteListMinor,
        siteSaleMinor,
        marketplaceListMinor,
        marketplaceSaleMinor,
        dealerMinor,
        vatRateBps,
      ].join("|");
      const payloadHash = await sha256Hex(hashInput);
      const stockChanged = prev !== undefined && prev.stock_quantity !== row.stockQuantity;
      const effectiveLastMovementAt =
        row.lastMovementAt ?? (stockChanged ? todayIso : (prev?.last_movement_at ?? null));
      const effectiveLastMovementSource =
        row.lastMovementAt || stockChanged ? "erp" : (prev?.last_movement_source ?? null);

      if (!prev || prev.payload_hash !== payloadHash) {
        changedRows += 1;
        writeStatements.push(
          db
            .prepare(
              `INSERT INTO erp_sku_state (
                 tenant_id, connection_id, barcode, product_code, product_name,
                 color_code, color_name, size_code, size_name,
                 stock_quantity, site_list_minor, site_sale_minor,
                 marketplace_list_minor, marketplace_sale_minor, dealer_minor,
                 vat_rate_bps, currency, payload_hash, is_active, last_synced_at,
                 last_movement_at, last_movement_source, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
               ON CONFLICT(tenant_id, connection_id, barcode) DO UPDATE SET
                 product_code = excluded.product_code,
                 product_name = excluded.product_name,
                 color_code = excluded.color_code,
                 color_name = excluded.color_name,
                 size_code = excluded.size_code,
                 size_name = excluded.size_name,
                 stock_quantity = excluded.stock_quantity,
                 site_list_minor = excluded.site_list_minor,
                 site_sale_minor = excluded.site_sale_minor,
                 marketplace_list_minor = excluded.marketplace_list_minor,
                 marketplace_sale_minor = excluded.marketplace_sale_minor,
                 dealer_minor = excluded.dealer_minor,
                 vat_rate_bps = excluded.vat_rate_bps,
                 currency = excluded.currency,
                 payload_hash = excluded.payload_hash,
                 is_active = 1,
                 last_synced_at = excluded.last_synced_at,
                 last_movement_at = COALESCE(excluded.last_movement_at, erp_sku_state.last_movement_at),
                 last_movement_source = COALESCE(excluded.last_movement_source, erp_sku_state.last_movement_source),
                 updated_at = excluded.updated_at`,
            )
            .bind(
              tenantId,
              connectionId,
              row.barcode,
              row.productCode,
              row.productName,
              row.colorCode,
              row.colorName,
              row.sizeCode,
              row.sizeName,
              row.stockQuantity,
              siteListMinor,
              siteSaleMinor,
              marketplaceListMinor,
              marketplaceSaleMinor,
              dealerMinor,
              vatRateBps,
              config.currency,
              payloadHash,
              nowIso,
              effectiveLastMovementAt,
              effectiveLastMovementSource,
              nowIso,
            ),
        );

        writeStatements.push(
          db
            .prepare(
              `INSERT INTO erp_sync_outbox (
                 id, tenant_id, connection_id, target_channel, barcode, change_type, payload_json, status, created_at, updated_at
               ) VALUES (?, ?, ?, 'all', ?, ?, ?, 'pending', ?, ?)`,
            )
            .bind(
              crypto.randomUUID(),
              tenantId,
              connectionId,
              row.barcode,
              prev ? "sku_updated" : "sku_created",
              JSON.stringify({
                barcode: row.barcode,
                stockQuantity: row.stockQuantity,
                siteListMinor,
                siteSaleMinor,
                marketplaceListMinor,
                marketplaceSaleMinor,
                dealerMinor,
                vatRateBps,
                currency: config.currency,
              }),
              nowIso,
              nowIso,
            ),
        );
      } else if (row.lastMovementAt && row.lastMovementAt !== prev.last_movement_at) {
        writeStatements.push(
          db
            .prepare(
              `UPDATE erp_sku_state
               SET last_movement_at = ?, last_movement_source = 'erp', updated_at = ?
               WHERE tenant_id = ? AND connection_id = ? AND barcode = ?`,
            )
            .bind(row.lastMovementAt, nowIso, tenantId, connectionId, row.barcode),
        );
      }
    }

    // Zero-stock protection guard: only zero out missing SKUs when catalog count meets minimum threshold
    let zeroedRows = 0;
    let guardNote = "";

    if (fetched.rows.length >= config.zeroStockMinCatalogCount) {
      for (const [barcode, prev] of existingMap.entries()) {
        if (!seenBarcodes.has(barcode) && prev.stock_quantity > 0) {
          zeroedRows += 1;
          const zeroHash = await sha256Hex(
            [
              0,
              prev.site_list_minor,
              prev.site_sale_minor,
              prev.marketplace_list_minor,
              prev.marketplace_sale_minor,
              prev.dealer_minor,
              prev.vat_rate_bps,
            ].join("|"),
          );

          writeStatements.push(
            db
              .prepare(
                `UPDATE erp_sku_state
                 SET stock_quantity = 0, payload_hash = ?, last_synced_at = ?,
                     last_movement_at = ?, last_movement_source = 'erp', updated_at = ?
                 WHERE tenant_id = ? AND connection_id = ? AND barcode = ?`,
              )
              .bind(zeroHash, nowIso, todayIso, nowIso, tenantId, connectionId, barcode),
          );

          writeStatements.push(
            db
              .prepare(
                `INSERT INTO erp_sync_outbox (
                   id, tenant_id, connection_id, target_channel, barcode, change_type, payload_json, status, created_at, updated_at
                 ) VALUES (?, ?, ?, 'all', ?, 'stock_zeroed', ?, 'pending', ?, ?)`,
              )
              .bind(
                crypto.randomUUID(),
                tenantId,
                connectionId,
                barcode,
                JSON.stringify({ barcode, stockQuantity: 0 }),
                nowIso,
                nowIso,
              ),
          );
        }
      }
    } else if (existingMap.size > 0 && config.zeroStockMinCatalogCount > 0) {
      guardNote = ` (Sıfır stok koruması devrede: gelen ${fetched.rows.length} satır < eşik ${config.zeroStockMinCatalogCount})`;
    }

    await runBatchedStatements(db, writeStatements, 50);

    const durationMs = Date.now() - startedAt;
    const message =
      `Çekim tamamlandı: ${fetched.rows.length} satır okundu, ${changedRows} değişim, ${zeroedRows} stok sıfırlama.${guardNote}`;

    await db.batch([
      db
        .prepare(
          `INSERT INTO erp_sync_logs (
             id, tenant_id, connection_id, trigger_source, status,
             fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
           ) VALUES (?, ?, ?, ?, 'success', ?, ?, ?, 0, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          tenantId,
          connectionId,
          triggerSource,
          fetched.rows.length,
          changedRows,
          zeroedRows,
          durationMs,
          message,
          nowIso,
        ),
      db
        .prepare(
          `UPDATE erp_connections
           SET last_sync_at = ?, last_sync_status = 'success', last_sync_message = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ?`,
        )
        .bind(nowIso, message, nowIso, connectionId, tenantId),
    ]);

    return {
      status: "success",
      fetchedRows: fetched.rows.length,
      changedRows,
      zeroedRows,
      errorCount: 0,
      durationMs,
      message,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const errorMessage = err instanceof Error ? err.message : "Bilinmeyen ERP senkronizasyon hatası.";

    await db.batch([
      db
        .prepare(
          `INSERT INTO erp_sync_errors (
             id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at
           ) VALUES (?, ?, ?, NULL, 'fetch_and_delta', 'ERP_SYNC_FAILED', ?, ?)`,
        )
        .bind(crypto.randomUUID(), tenantId, connectionId, errorMessage.slice(0, 500), nowIso),
      db
        .prepare(
          `INSERT INTO erp_sync_logs (
             id, tenant_id, connection_id, trigger_source, status,
             fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
           ) VALUES (?, ?, ?, ?, 'error', 0, 0, 0, 1, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          tenantId,
          connectionId,
          triggerSource,
          durationMs,
          errorMessage.slice(0, 500),
          nowIso,
        ),
      db
        .prepare(
          `UPDATE erp_connections
           SET last_sync_at = ?, last_sync_status = 'error', last_sync_message = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ?`,
        )
        .bind(nowIso, errorMessage.slice(0, 500), nowIso, connectionId, tenantId),
    ]);

    return {
      status: "error",
      fetchedRows: 0,
      changedRows: 0,
      zeroedRows: 0,
      errorCount: 1,
      durationMs,
      message: errorMessage,
    };
  }
}
