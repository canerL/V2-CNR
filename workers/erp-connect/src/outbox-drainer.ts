import { decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";
import type { OutboxClearResult, OutboxDrainResult } from "@omni-commerce/shared-contracts";
import {
  tsoftFetchVariantsByProductId,
  tsoftFindProductByCode,
  tsoftFindVariantByBarcode,
  tsoftPatchProduct,
  tsoftPatchVariant,
  tsoftRequestAccessToken,
  type TsoftVariantRecord,
} from "./tsoft-v3.js";
import { tsoftV1CreatePassiveDraftProduct } from "./tsoft-v1.js";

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
}

interface StorefrontCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly restV1Username?: string;
  readonly restV1Password?: string;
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
      `SELECT s.barcode, s.product_code, s.color_code, s.color_name, s.stock_quantity,
              s.site_list_minor, s.site_sale_minor, s.vat_rate_bps,
              (s.product_code || '::' || COALESCE(NULLIF(s.color_code, ''), NULLIF(s.color_name, ''), 'STD')) AS group_key,
              m.external_product_id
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
      stock_quantity: number;
      site_list_minor: number;
      site_sale_minor: number;
      vat_rate_bps: number;
      group_key: string;
      external_product_id: string | null;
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

    const variantsCacheByProductId = new Map<string, readonly TsoftVariantRecord[]>();
    const touchedParents = new Map<string, string>(); // productId -> groupKey

    for (const item of batchItems) {
      const outcome = itemOutcomes.get(item.id)!;
      let payload: OutboxPayload = {};
      try {
        payload = JSON.parse(item.payload_json) as OutboxPayload;
      } catch {
        payload = {};
      }

      const skuMeta = skuMetaByBarcode.get(item.barcode);
      const stockQty = Math.max(
        0,
        Math.round(
          typeof payload.stockQuantity === "number"
            ? payload.stockQuantity
            : (skuMeta?.stock_quantity ?? 0),
        ),
      );
      const siteListMinor =
        typeof payload.siteListMinor === "number" ? payload.siteListMinor : (skuMeta?.site_list_minor ?? 0);
      const siteSaleMinor =
        typeof payload.siteSaleMinor === "number" ? payload.siteSaleMinor : (skuMeta?.site_sale_minor ?? 0);

      try {
        let matchedVariant: TsoftVariantRecord | null = null;
        const mappedProductId = skuMeta?.external_product_id?.trim() ?? "";

        if (mappedProductId) {
          let cachedList = variantsCacheByProductId.get(mappedProductId);
          if (!cachedList) {
            cachedList = await tsoftFetchVariantsByProductId(sf.store_domain, sf.api_version, token, mappedProductId);
            variantsCacheByProductId.set(mappedProductId, cachedList);
          }
          matchedVariant =
            cachedList.find((v) => v.barcode === item.barcode || v.code === item.barcode) ?? null;
        }

        if (!matchedVariant) {
          matchedVariant = await tsoftFindVariantByBarcode(sf.store_domain, sf.api_version, token, item.barcode);
        }

        if (!matchedVariant) {
          sfSkipped += 1;
          skipped += 1;
          outcome.skipped += 1;
          continue;
        }

        const variantAttrs: Record<string, unknown> = {
          stock: stockQty,
        };

        if (item.change_type !== "stock_zeroed") {
          // T-Soft stores product & variant prices VAT-excluded and adds VAT on storefront display
          const vatRateBps =
            typeof skuMeta?.vat_rate_bps === "number" && skuMeta.vat_rate_bps >= 0
              ? skuMeta.vat_rate_bps
              : 1000;
          const vatDiv = 1 + vatRateBps / 10000;
          const listTl = siteListMinor > 0 ? Number(((siteListMinor / 100) / vatDiv).toFixed(4)) : 0;
          const saleTl = siteSaleMinor > 0 ? Number(((siteSaleMinor / 100) / vatDiv).toFixed(4)) : 0;
          if (!protectZeroPrice || listTl > 0) {
            if (listTl > 0) variantAttrs.salePrice = listTl;
          }
          if (!protectZeroPrice || saleTl > 0) {
            if (saleTl > 0) {
              variantAttrs.salePriceDiscount = saleTl;
              if (!variantAttrs.salePrice) variantAttrs.salePrice = saleTl;
            }
          }
        }

        await tsoftPatchVariant(sf.store_domain, sf.api_version, token, matchedVariant.id, variantAttrs);

        sfSent += 1;
        sent += 1;
        outcome.sent += 1;
        if (stockQty === 0) zeroed += 1;
        const parentProductId = matchedVariant.productId || mappedProductId;
        if (parentProductId && skuMeta?.group_key) {
          touchedParents.set(parentProductId, skuMeta.group_key);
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

    // Update parent product total stock & prices once per touched model
    for (const [productId, groupKey] of touchedParents.entries()) {
      try {
        const agg = await db
          .prepare(
            `SELECT SUM(stock_quantity) AS total_stock, MAX(site_list_minor) AS list_m, MAX(site_sale_minor) AS sale_m, MAX(vat_rate_bps) AS vat_bps
             FROM erp_sku_state
             WHERE tenant_id = ? AND connection_id = ?
               AND (product_code || '::' || COALESCE(NULLIF(color_code, ''), NULLIF(color_name, ''), 'STD')) = ?`,
          )
          .bind(tenantId, connectionId, groupKey)
          .first<{ total_stock: number | null; list_m: number | null; sale_m: number | null; vat_bps: number | null }>();
        if (agg) {
          const vatBps =
            typeof agg.vat_bps === "number" && agg.vat_bps >= 0
              ? agg.vat_bps
              : 1000;
          const vatDiv = 1 + vatBps / 10000;
          const parentAttrs: Record<string, unknown> = {
            stock: Math.max(0, Math.round(Number(agg.total_stock ?? 0))),
          };
          if (agg.list_m && agg.list_m > 0) parentAttrs.price = Number(((agg.list_m / 100) / vatDiv).toFixed(4));
          if (agg.sale_m && agg.sale_m > 0) parentAttrs.discountPrice = Number(((agg.sale_m / 100) / vatDiv).toFixed(4));
          await tsoftPatchProduct(sf.store_domain, sf.api_version, token, productId, parentAttrs);
        }
      } catch {
        // Parent summary sync is best-effort; variant stock/price is already updated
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
              encrypted_credentials_json, cached_token_encrypted, token_expires_at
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
                color_code,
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
         GROUP BY product_code, color_code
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

  const defaultCatRow = await db
    .prepare(
      `SELECT category_id FROM catalog_categories
       WHERE tenant_id = ? AND connection_id = ? AND is_active = 1
       ORDER BY sort_order ASC, category_id ASC
       LIMIT 1`,
    )
    .bind(tenantId, connectionId)
    .first<{ category_id: string }>()
    .catch(() => null);
  const defaultCategoryId = defaultCatRow?.category_id?.trim() ?? "";

  let checked = 0;
  let created = 0;
  let linked = 0;
  let failed = 0;
  const createdCodes: string[] = [];
  const errorNotes: string[] = [];

  for (const sf of storefronts) {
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
      const colorCode = cand.norm_color_code.trim();
      const isStdColor = !colorCode || colorCode.toUpperCase() === "STD";
      const groupKey = `${productCode}::${isStdColor ? (cand.color_name?.trim() || "STD") : colorCode}`;

      const skusRes = await db
        .prepare(
          `SELECT barcode, size_name, size_code, stock_quantity, site_list_minor, site_sale_minor
           FROM erp_sku_state
           WHERE tenant_id = ? AND connection_id = ? AND product_code = ?
             AND (
               (? = 1 AND (color_code IS NULL OR TRIM(color_code) = '' OR UPPER(TRIM(color_code)) = 'STD'))
               OR (? = 0 AND UPPER(TRIM(color_code)) = UPPER(?))
             )
           ORDER BY CAST(size_name AS REAL) ASC, size_name ASC, barcode ASC`,
        )
        .bind(tenantId, connectionId, productCode, isStdColor ? 1 : 0, isStdColor ? 1 : 0, colorCode)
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
        isStdColor ? undefined : colorCode,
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
            isStdColor ? "" : colorCode,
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

      const displayTitle = cand.color_name?.trim()
        ? `${cand.product_name.trim()} - ${cand.color_name.trim()}`
        : cand.product_name.trim();
      const vatPct =
        typeof cand.vat_rate_bps === "number" && cand.vat_rate_bps >= 0
          ? Math.round(cand.vat_rate_bps / 100)
          : 10;
      const vatDiv = 1 + vatPct / 100;
      const listPriceTl = Number((((cand.site_list_minor > 0 ? cand.site_list_minor : cand.site_sale_minor) / 100) / vatDiv).toFixed(4));
      const salePriceTl = cand.site_sale_minor > 0 ? Number(((cand.site_sale_minor / 100) / vatDiv).toFixed(4)) : listPriceTl;

      const draftRes = await tsoftV1CreatePassiveDraftProduct({
        storeDomain: sf.store_domain,
        username: v1User,
        password: v1Pass,
        productCode,
        ...(isStdColor ? {} : { colorCode }),
        ...(cand.color_name?.trim() ? { colorName: cand.color_name.trim() } : {}),
        productName: displayTitle,
        sellingPrice: listPriceTl,
        discountedPrice: salePriceTl,
        vatPercent: vatPct,
        currency: cand.currency || "TRY",
        totalStock: cand.total_stock,
        ...(defaultCategoryId ? { defaultCategoryId } : {}),
        variants: variants.map((v) => ({
          barcode: v.barcode,
          sizeLabel: v.size_name || v.size_code || "STD",
          ...(v.size_code?.trim() ? { sizeCode: v.size_code.trim() } : {}),
          stock: v.stock_quantity,
          listPrice: v.site_list_minor > 0 ? Number(((v.site_list_minor / 100) / vatDiv).toFixed(4)) : listPriceTl,
          salePrice: v.site_sale_minor > 0 ? Number(((v.site_sale_minor / 100) / vatDiv).toFixed(4)) : salePriceTl,
        })),
      });

      if (draftRes.ok && draftRes.externalProductId) {
        await db
          .prepare(
            `INSERT INTO catalog_models (
               tenant_id, connection_id, group_key, product_code, color_code,
               is_published, external_product_id, external_product_code, external_synced_at, updated_by, updated_at
             ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 'tsoft_auto_draft', ?)
             ON CONFLICT(tenant_id, connection_id, group_key) DO UPDATE SET
               is_published = 0,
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
            isStdColor ? "" : colorCode,
            draftRes.externalProductId,
            draftRes.externalProductCode,
            nowIso,
            nowIso,
          )
          .run()
          .catch(() => null);
        if (draftRes.created) {
          created += 1;
          createdCodes.push(draftRes.externalProductCode);
        } else {
          linked += 1;
        }
      } else {
        failed += 1;
        errorNotes.push(`${productCode}: ${draftRes.errorMsg ?? "oluşturulamadı"}`);
      }
    }
  }

  const detailMsg =
    created > 0 || linked > 0 || failed > 0
      ? [
          `Pasif taslak aktarımı: ${created} yeni ürün açıldı`,
          linked > 0 ? `${linked} mevcut ürün eşleştirildi` : "",
          failed > 0 ? `${failed} hata (${errorNotes.slice(0, 2).join("; ")})` : "",
          createdCodes.length > 0 ? `[${createdCodes.join(", ")}]` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "T-Soft'ta eksik yeni ürün bulunamadı (veya REST v1 bilgisi eksik).";

  if (created > 0 || linked > 0 || failed > 0) {
    const durationMs = Date.now() - startedAt;
    const status: "success" | "partial" | "error" = failed > 0 ? (created > 0 || linked > 0 ? "partial" : "error") : "success";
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
