import { decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";
import type { OutboxClearResult, OutboxDrainResult } from "@omni-commerce/shared-contracts";
import {
  tsoftFetchVariantsByProductId,
  tsoftFindVariantByBarcode,
  tsoftPatchProduct,
  tsoftPatchVariant,
  tsoftRequestAccessToken,
  type TsoftVariantRecord,
} from "./tsoft-v3.js";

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

  const batchItems = Array.from(latestByBarcode.values()).slice(0, Math.max(1, maxBarcodes));

  // Fetch local SKU state + mapped external_product_id for the batch
  const barcodePlaceholders = batchItems.map(() => "?").join(",");
  const skuMetaRes = await db
    .prepare(
      `SELECT s.barcode, s.product_code, s.color_code, s.color_name, s.stock_quantity,
              s.site_list_minor, s.site_sale_minor,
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
      group_key: string;
      external_product_id: string | null;
    }>();

  const skuMetaByBarcode = new Map(skuMetaRes.results.map((r) => [r.barcode, r]));

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  let zeroed = 0;

  // Use the primary active storefront (or iterate all linked enabled storefronts)
  for (const sf of storefronts) {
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
      failed += batchItems.length;
      continue;
    }

    const variantsCacheByProductId = new Map<string, readonly TsoftVariantRecord[]>();
    const touchedParents = new Map<string, string>(); // productId -> groupKey

    for (const item of batchItems) {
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
          skipped += 1;
          await db
            .prepare(
              `UPDATE erp_sync_outbox
               SET status = 'skipped', last_error = ?, updated_at = ?
               WHERE tenant_id = ? AND connection_id = ? AND id = ?`,
            )
            .bind("T-Soft mağazasında eşleşen barkod bulunamadı", new Date().toISOString(), tenantId, connectionId, item.id)
            .run();
          continue;
        }

        const variantAttrs: Record<string, unknown> = {
          stock: stockQty,
        };

        if (item.change_type !== "stock_zeroed") {
          const listTl = siteListMinor > 0 ? Number((siteListMinor / 100).toFixed(2)) : 0;
          const saleTl = siteSaleMinor > 0 ? Number((siteSaleMinor / 100).toFixed(2)) : 0;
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

        sent += 1;
        if (stockQty === 0) zeroed += 1;
        const parentProductId = matchedVariant.productId || mappedProductId;
        if (parentProductId && skuMeta?.group_key) {
          touchedParents.set(parentProductId, skuMeta.group_key);
        }

        await db
          .prepare(
            `UPDATE erp_sync_outbox
             SET status = 'sent', last_error = NULL, updated_at = ?
             WHERE tenant_id = ? AND connection_id = ? AND id = ?`,
          )
          .bind(new Date().toISOString(), tenantId, connectionId, item.id)
          .run();
      } catch (err) {
        failed += 1;
        const errMsg = err instanceof Error ? err.message : "T-Soft güncelleme hatası";
        const nextRetry = (item.retry_count ?? 0) + 1;
        const nextStatus = nextRetry >= 5 ? "failed" : "pending";
        await db
          .prepare(
            `UPDATE erp_sync_outbox
             SET status = ?, retry_count = ?, last_error = ?, updated_at = ?
             WHERE tenant_id = ? AND connection_id = ? AND id = ?`,
          )
          .bind(nextStatus, nextRetry, errMsg.slice(0, 500), new Date().toISOString(), tenantId, connectionId, item.id)
          .run();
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
            `SELECT SUM(stock_quantity) AS total_stock, MAX(site_list_minor) AS list_m, MAX(site_sale_minor) AS sale_m
             FROM erp_sku_state
             WHERE tenant_id = ? AND connection_id = ?
               AND (product_code || '::' || COALESCE(NULLIF(color_code, ''), NULLIF(color_name, ''), 'STD')) = ?`,
          )
          .bind(tenantId, connectionId, groupKey)
          .first<{ total_stock: number | null; list_m: number | null; sale_m: number | null }>();
        if (agg) {
          const parentAttrs: Record<string, unknown> = {
            stock: Math.max(0, Math.round(Number(agg.total_stock ?? 0))),
          };
          if (agg.list_m && agg.list_m > 0) parentAttrs.price = Number((agg.list_m / 100).toFixed(2));
          if (agg.sale_m && agg.sale_m > 0) parentAttrs.discountPrice = Number((agg.sale_m / 100).toFixed(2));
          await tsoftPatchProduct(sf.store_domain, sf.api_version, token, productId, parentAttrs);
        }
      } catch {
        // Parent summary sync is best-effort; variant stock/price is already updated
      }
    }

    const sfStatus = failed > 0 ? (sent > 0 ? "partial" : "error") : "success";
    await db
      .prepare(
        `UPDATE storefront_connections
         SET last_sync_at = ?, last_sync_status = ?, last_sync_message = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ?`,
      )
      .bind(
        new Date().toISOString(),
        sfStatus,
        `Outbox: ${sent} güncellendi, ${skipped} atlandı, ${failed} hata`,
        new Date().toISOString(),
        tenantId,
        sf.id,
      )
      .run();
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
