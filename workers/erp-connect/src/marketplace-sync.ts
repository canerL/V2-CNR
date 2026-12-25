import { decryptAesGcm } from "@omni-commerce/core-security";
import type { MarketplaceChannelToggleResult } from "@omni-commerce/shared-contracts";

export interface MarketplaceSkuInput {
  readonly barcode: string;
  readonly productCode?: string;
  readonly colorCode?: string;
  readonly stockQuantity: number;
  readonly marketplaceListMinor: number;
  readonly marketplaceSaleMinor: number;
}

interface EnabledMarketplaceChannel {
  readonly id: string;
  readonly provider: "trendyol" | "hepsiburada" | "n11";
  readonly label: string;
  readonly credentials: Readonly<Record<string, string>>;
}

interface CachedSkuMapping {
  readonly externalSku: string;
  readonly sellerSku: string;
}

let marketplaceColumnReady = false;
let erpSettingsTableReady = false;
let marketplaceSkuMapTableReady = false;

const SKU_MAP_TTL_MS = 6 * 60 * 60 * 1000;

export async function ensureMarketplaceActiveColumn(db: D1Database): Promise<void> {
  if (marketplaceColumnReady) return;
  try {
    await db.prepare(`ALTER TABLE catalog_models ADD COLUMN marketplace_active INTEGER`).run();
  } catch {
    // Column already exists or catalog_models not yet created
  }
  marketplaceColumnReady = true;
}

export async function ensureErpSettingsTable(db: D1Database): Promise<void> {
  if (erpSettingsTableReady) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS erp_tenant_settings (
         tenant_id TEXT NOT NULL,
         setting_key TEXT NOT NULL,
         value_text TEXT NOT NULL,
         updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         PRIMARY KEY (tenant_id, setting_key)
       )`,
    )
    .run();
  erpSettingsTableReady = true;
}

async function ensureMarketplaceSkuMapTable(db: D1Database): Promise<void> {
  if (marketplaceSkuMapTableReady) return;
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS marketplace_sku_map (
         tenant_id TEXT NOT NULL,
         channel_id TEXT NOT NULL,
         lookup_key TEXT NOT NULL,
         external_sku TEXT NOT NULL DEFAULT '',
         seller_sku TEXT NOT NULL DEFAULT '',
         updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         PRIMARY KEY (tenant_id, channel_id, lookup_key)
       )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS marketplace_sku_map_meta (
         tenant_id TEXT NOT NULL,
         channel_id TEXT NOT NULL,
         synced_at TEXT NOT NULL,
         item_count INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (tenant_id, channel_id)
       )`,
    ),
  ]);
  marketplaceSkuMapTableReady = true;
}

export async function getMarketplaceToggleSetting(db: D1Database, tenantId: string): Promise<boolean> {
  try {
    await ensureErpSettingsTable(db);
    const row = await db
      .prepare(
        `SELECT value_text FROM erp_tenant_settings
         WHERE tenant_id = ? AND setting_key = 'marketplace_active_toggle' LIMIT 1`,
      )
      .bind(tenantId)
      .first<{ value_text: string }>();
    if (!row) return true; // Default: active
    return row.value_text !== "false" && row.value_text !== "0";
  } catch {
    return true;
  }
}

export async function setMarketplaceToggleSetting(
  db: D1Database,
  tenantId: string,
  enabled: boolean,
): Promise<boolean> {
  await ensureErpSettingsTable(db);
  await db
    .prepare(
      `INSERT INTO erp_tenant_settings (tenant_id, setting_key, value_text, updated_at)
       VALUES (?, 'marketplace_active_toggle', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(tenant_id, setting_key) DO UPDATE SET
         value_text = excluded.value_text,
         updated_at = excluded.updated_at`,
    )
    .bind(tenantId, enabled ? "true" : "false")
    .run();
  return enabled;
}

async function unsealChannelCredentials(blob: string, encryptionKey: string): Promise<Record<string, string>> {
  const parsed = JSON.parse(blob) as {
    ciphertextBase64Url?: string;
    ivBase64Url?: string;
    ciphertext?: string;
    iv?: string;
  };
  const ct = parsed.ciphertextBase64Url ?? parsed.ciphertext ?? "";
  const iv = parsed.ivBase64Url ?? parsed.iv ?? "";
  const plain = await decryptAesGcm(ct, iv, encryptionKey);
  return JSON.parse(plain) as Record<string, string>;
}

function encodeBasicAuth(user: string, pass: string): string {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

function roundPrice(minor: number): number {
  return Number((minor / 100).toFixed(2));
}

function resolvePrices(sku: MarketplaceSkuInput): { readonly listPrice: number; readonly salePrice: number } {
  const sale = Math.max(0, roundPrice(sku.marketplaceSaleMinor));
  const rawList = Math.max(0, roundPrice(sku.marketplaceListMinor));
  const list = rawList >= sale ? rawList : sale;
  return { listPrice: list, salePrice: sale };
}

function extractShortError(rawText: string, status: number): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as {
      message?: unknown;
      error?: unknown;
      reasons?: ReadonlyArray<unknown>;
      errors?: ReadonlyArray<{ message?: unknown }>;
    };
    if (Array.isArray(parsed.reasons) && parsed.reasons.length > 0) {
      return `HTTP ${status}: ${parsed.reasons.map((r) => String(r)).join("; ").slice(0, 160)}`;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return `HTTP ${status}: ${parsed.message.trim().slice(0, 160)}`;
    }
    if (Array.isArray(parsed.errors) && parsed.errors[0] && typeof parsed.errors[0].message === "string") {
      return `HTTP ${status}: ${parsed.errors[0].message.trim().slice(0, 160)}`;
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return `HTTP ${status}: ${parsed.error.trim().slice(0, 160)}`;
    }
  } catch {
    // Non-JSON response
  }
  return `HTTP ${status}: ${trimmed.replace(/\s+/g, " ").slice(0, 140)}`;
}

async function loadCachedSkuMappings(
  db: D1Database,
  tenantId: string,
  channelId: string,
  keys: readonly string[],
): Promise<{ readonly fresh: boolean; readonly map: Map<string, CachedSkuMapping> }> {
  await ensureMarketplaceSkuMapTable(db);
  const meta = await db
    .prepare(
      `SELECT synced_at FROM marketplace_sku_map_meta
       WHERE tenant_id = ? AND channel_id = ? LIMIT 1`,
    )
    .bind(tenantId, channelId)
    .first<{ synced_at: string }>();

  const fresh = Boolean(meta?.synced_at && Date.now() - Date.parse(meta.synced_at) < SKU_MAP_TTL_MS);
  const map = new Map<string, CachedSkuMapping>();
  const upperKeys = Array.from(new Set(keys.map((k) => k.trim().toUpperCase()).filter(Boolean)));
  if (upperKeys.length === 0) return { fresh, map };

  const placeholders = upperKeys.map(() => "?").join(", ");
  const rows = await db
    .prepare(
      `SELECT lookup_key, external_sku, seller_sku
       FROM marketplace_sku_map
       WHERE tenant_id = ? AND channel_id = ? AND lookup_key IN (${placeholders})`,
    )
    .bind(tenantId, channelId, ...upperKeys)
    .all<{ lookup_key: string; external_sku: string; seller_sku: string }>();

  for (const r of rows.results) {
    map.set(r.lookup_key, { externalSku: r.external_sku, sellerSku: r.seller_sku });
  }
  return { fresh, map };
}

async function saveSkuMappingsBatch(
  db: D1Database,
  tenantId: string,
  channelId: string,
  entries: ReadonlyArray<{ readonly lookupKey: string; readonly externalSku: string; readonly sellerSku: string }>,
  markFullSyncComplete: boolean,
): Promise<void> {
  await ensureMarketplaceSkuMapTable(db);
  const nowIso = new Date().toISOString();
  const dedup = new Map<string, { externalSku: string; sellerSku: string }>();
  for (const e of entries) {
    const k = e.lookupKey.trim().toUpperCase();
    if (!k) continue;
    dedup.set(k, { externalSku: e.externalSku.trim(), sellerSku: e.sellerSku.trim() });
  }
  const list = Array.from(dedup.entries());
  const CHUNK = 80;
  for (let i = 0; i < list.length; i += CHUNK) {
    const slice = list.slice(i, i + CHUNK);
    await db.batch(
      slice.map(([lookupKey, val]) =>
        db
          .prepare(
            `INSERT INTO marketplace_sku_map (tenant_id, channel_id, lookup_key, external_sku, seller_sku, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(tenant_id, channel_id, lookup_key) DO UPDATE SET
               external_sku = excluded.external_sku,
               seller_sku = excluded.seller_sku,
               updated_at = excluded.updated_at`,
          )
          .bind(tenantId, channelId, lookupKey, val.externalSku, val.sellerSku, nowIso),
      ),
    );
  }
  if (markFullSyncComplete) {
    await db
      .prepare(
        `INSERT INTO marketplace_sku_map_meta (tenant_id, channel_id, synced_at, item_count)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(tenant_id, channel_id) DO UPDATE SET
           synced_at = excluded.synced_at,
           item_count = excluded.item_count`,
      )
      .bind(tenantId, channelId, nowIso, list.length)
      .run();
  }
}

async function loadEnabledMarketplaceChannels(
  db: D1Database,
  tenantId: string,
  encryptionKey: string,
): Promise<readonly EnabledMarketplaceChannel[]> {
  try {
    const rows = await db
      .prepare(
        `SELECT id, provider, label, encrypted_credentials_json
         FROM order_channel_connections
         WHERE tenant_id = ? AND is_enabled = 1 AND provider IN ('trendyol', 'hepsiburada', 'n11')
         ORDER BY created_at ASC`,
      )
      .bind(tenantId)
      .all<{
        id: string;
        provider: "trendyol" | "hepsiburada" | "n11";
        label: string;
        encrypted_credentials_json: string;
      }>();

    const resolved: EnabledMarketplaceChannel[] = [];
    for (const row of rows.results) {
      try {
        const credentials = await unsealChannelCredentials(row.encrypted_credentials_json, encryptionKey);
        resolved.push({
          id: row.id,
          provider: row.provider,
          label: row.label,
          credentials,
        });
      } catch {
        // Skip unreadable channel credentials
      }
    }
    return resolved;
  } catch {
    return [];
  }
}

async function pushTrendyolToggle(
  channel: EnabledMarketplaceChannel,
  skus: readonly MarketplaceSkuInput[],
  marketplaceActive: boolean,
): Promise<MarketplaceChannelToggleResult> {
  const supplierId = (channel.credentials.supplierId || "").trim();
  const apiKey = (channel.credentials.apiKey || "").trim();
  const apiSecret = (channel.credentials.apiSecret || "").trim();
  if (!supplierId || !apiKey || !apiSecret) {
    return {
      channelId: channel.id,
      provider: "trendyol",
      label: channel.label,
      ok: false,
      status: 400,
      message: "Trendyol API bilgileri eksik.",
    };
  }

  const rawBase = (channel.credentials.apiBaseUrl || "").trim().replace(/\/+$/, "");
  const apiBase =
    rawBase && /^https:\/\/[a-z0-9.-]*trendyol\.com$/i.test(rawBase)
      ? rawBase
      : "https://apigw.trendyol.com";
  const url = `${apiBase}/integration/inventory/sellers/${encodeURIComponent(supplierId)}/products/price-and-inventory`;

  const items = skus.map((sku) => {
    if (!marketplaceActive) {
      return { barcode: sku.barcode, quantity: 0 };
    }
    const { listPrice, salePrice } = resolvePrices(sku);
    return {
      barcode: sku.barcode,
      quantity: Math.max(0, Math.floor(sku.stockQuantity)),
      ...(salePrice > 0 ? { listPrice, salePrice } : {}),
    };
  });

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${encodeBasicAuth(apiKey, apiSecret)}`,
        "User-Agent": `${supplierId} - SelfIntegration`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        channelId: channel.id,
        provider: "trendyol",
        label: channel.label,
        ok: false,
        status: res.status,
        message: extractShortError(text, res.status),
      };
    }
    let batchId: string | undefined;
    try {
      const json = JSON.parse(text) as { batchRequestId?: unknown };
      if (typeof json.batchRequestId === "string" && json.batchRequestId.trim()) {
        batchId = json.batchRequestId.trim();
      }
    } catch {
      // Ignore parse error
    }
    return {
      channelId: channel.id,
      provider: "trendyol",
      label: channel.label,
      ok: true,
      status: res.status,
      message: marketplaceActive
        ? `${skus.length} varyant satışa açıldı`
        : `${skus.length} varyant satışa kapatıldı (stok=0)`,
      ...(batchId ? { batchId } : {}),
    };
  } catch (err) {
    return {
      channelId: channel.id,
      provider: "trendyol",
      label: channel.label,
      ok: false,
      status: 504,
      message: err instanceof Error ? err.message : "Trendyol bağlantı hatası",
    };
  }
}

interface HepsiburadaMpopItem {
  readonly hbSku?: unknown;
  readonly hepsiburadaSku?: unknown;
  readonly HepsiburadaSku?: unknown;
  readonly merchantSku?: unknown;
  readonly MerchantSku?: unknown;
  readonly barcode?: unknown;
  readonly Barcode?: unknown;
}

async function lookupHepsiburadaByBarcodes(
  db: D1Database,
  tenantId: string,
  channelId: string,
  merchantId: string,
  headers: Readonly<Record<string, string>>,
  barcodes: readonly string[],
): Promise<Map<string, CachedSkuMapping>> {
  const mpopBase = "https://mpop.hepsiburada.com";
  const memMap = new Map<string, CachedSkuMapping>();
  const allEntries: Array<{ lookupKey: string; externalSku: string; sellerSku: string }> = [];
  const uniqueBarcodes = Array.from(new Set(barcodes.map((b) => b.trim()).filter(Boolean))).slice(0, 24);
  const BATCH_SIZE = 6;

  for (let i = 0; i < uniqueBarcodes.length; i += BATCH_SIZE) {
    const batch = uniqueBarcodes.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (bc) => {
        const url = `${mpopBase}/product/api/products/all-products-of-merchant/${encodeURIComponent(merchantId)}?barcode=${encodeURIComponent(bc)}&page=0&size=20`;
        try {
          const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
          if (!res.ok) return { bc, items: [] as readonly HepsiburadaMpopItem[] };
          const json = (await res.json().catch(() => ({}))) as {
            data?: readonly HepsiburadaMpopItem[];
            content?: readonly HepsiburadaMpopItem[];
          };
          const items = Array.isArray(json.data)
            ? json.data
            : Array.isArray(json.content)
              ? json.content
              : [];
          return { bc, items };
        } catch {
          return { bc, items: [] as readonly HepsiburadaMpopItem[] };
        }
      }),
    );

    for (const { bc, items } of results) {
      for (const item of items) {
        const hbSku = String(item.hbSku ?? item.hepsiburadaSku ?? item.HepsiburadaSku ?? "").trim();
        const mSku = String(item.merchantSku ?? item.MerchantSku ?? "").trim();
        const itemBc = String(item.barcode ?? item.Barcode ?? bc).trim();
        if (!hbSku || !mSku) continue;
        const mapping: CachedSkuMapping = { externalSku: hbSku, sellerSku: mSku };
        const keys = new Set<string>([mSku.toUpperCase(), itemBc.toUpperCase(), bc.toUpperCase()]);
        for (const k of keys) {
          if (!k) continue;
          memMap.set(k, mapping);
          allEntries.push({ lookupKey: k, externalSku: hbSku, sellerSku: mSku });
        }
      }
    }
  }

  if (allEntries.length > 0) {
    await saveSkuMappingsBatch(db, tenantId, channelId, allEntries, false).catch(() => null);
  }
  return memMap;
}

async function syncHepsiburadaListingMap(
  db: D1Database,
  tenantId: string,
  channelId: string,
  merchantId: string,
  headers: Readonly<Record<string, string>>,
  targetKeys: ReadonlySet<string>,
): Promise<Map<string, CachedSkuMapping>> {
  const listingBase = "https://listing-external.hepsiburada.com";
  const allEntries: Array<{ lookupKey: string; externalSku: string; sellerSku: string }> = [];
  const memMap = new Map<string, CachedSkuMapping>();
  const LIMIT = 100;
  const MAX_PAGES = 30;
  const BATCH_SIZE = 6;
  const deadline = Date.now() + 11000;
  let reachedEnd = false;

  for (let startPage = 0; startPage < MAX_PAGES; startPage += BATCH_SIZE) {
    if (Date.now() >= deadline) break;
    const pageIndices: number[] = [];
    for (let p = startPage; p < Math.min(startPage + BATCH_SIZE, MAX_PAGES); p += 1) {
      pageIndices.push(p);
    }

    const pageResults = await Promise.all(
      pageIndices.map(async (page) => {
        const url = `${listingBase}/listings/merchantid/${encodeURIComponent(merchantId)}?offset=${page * LIMIT}&limit=${LIMIT}`;
        try {
          const res = await fetch(url, { headers, signal: AbortSignal.timeout(7000) });
          if (!res.ok) return { page, ok: false, status: res.status, listings: [] as ReadonlyArray<HepsiburadaMpopItem> };
          const json = (await res.json().catch(() => ({}))) as {
            listings?: ReadonlyArray<HepsiburadaMpopItem>;
          };
          const listings = Array.isArray(json.listings) ? json.listings : [];
          return { page, ok: true, status: res.status, listings };
        } catch {
          return { page, ok: false, status: 504, listings: [] as ReadonlyArray<HepsiburadaMpopItem> };
        }
      }),
    );

    let stopLoop = false;
    for (const r of pageResults) {
      if (!r.ok) {
        if (r.page === 0) {
          throw new Error(`Hepsiburada listeleme okunamadı (HTTP ${r.status})`);
        }
        stopLoop = true;
        continue;
      }
      for (const item of r.listings) {
        const hbSku = String(item.hepsiburadaSku ?? item.HepsiburadaSku ?? "").trim();
        const mSku = String(item.merchantSku ?? item.MerchantSku ?? "").trim();
        const bc = String(item.barcode ?? item.Barcode ?? "").trim();
        if (!hbSku || !mSku) continue;
        const mapping: CachedSkuMapping = { externalSku: hbSku, sellerSku: mSku };
        memMap.set(mSku.toUpperCase(), mapping);
        allEntries.push({ lookupKey: mSku.toUpperCase(), externalSku: hbSku, sellerSku: mSku });
        if (bc && bc.toUpperCase() !== mSku.toUpperCase()) {
          memMap.set(bc.toUpperCase(), mapping);
          allEntries.push({ lookupKey: bc.toUpperCase(), externalSku: hbSku, sellerSku: mSku });
        }
      }
      if (r.listings.length < LIMIT) {
        reachedEnd = true;
        stopLoop = true;
      }
    }

    const foundAllTargets = targetKeys.size > 0 && Array.from(targetKeys).every((k) => memMap.has(k));
    if (stopLoop || foundAllTargets) break;
  }

  if (allEntries.length > 0) {
    await saveSkuMappingsBatch(db, tenantId, channelId, allEntries, reachedEnd).catch(() => null);
  }
  return memMap;
}

async function pushHepsiburadaToggle(
  db: D1Database,
  tenantId: string,
  channel: EnabledMarketplaceChannel,
  skus: readonly MarketplaceSkuInput[],
  marketplaceActive: boolean,
): Promise<MarketplaceChannelToggleResult> {
  const merchantId = (channel.credentials.merchantId || "").trim();
  const username = (channel.credentials.username || merchantId).trim();
  const password = (channel.credentials.password || channel.credentials.secretKey || "").trim();
  const userAgent = (channel.credentials.userAgent || "OmniCommerce_dev").trim();
  if (!merchantId || !password) {
    return {
      channelId: channel.id,
      provider: "hepsiburada",
      label: channel.label,
      ok: false,
      status: 400,
      message: "Hepsiburada API bilgileri eksik.",
    };
  }

  const headers: Record<string, string> = {
    Authorization: `Basic ${encodeBasicAuth(username, password)}`,
    "User-Agent": userAgent,
    Accept: "application/json",
    "Content-Type": "application/json",
  };

  try {
    const lookupKeys = skus.map((s) => s.barcode.trim().toUpperCase());
    const { fresh, map } = await loadCachedSkuMappings(db, tenantId, channel.id, lookupKeys);
    const missingBarcodes = skus
      .map((s) => s.barcode.trim())
      .filter((bc) => bc.length > 0 && !map.has(bc.toUpperCase()));

    if (missingBarcodes.length > 0) {
      const mpopHits = await lookupHepsiburadaByBarcodes(db, tenantId, channel.id, merchantId, headers, missingBarcodes);
      for (const k of lookupKeys) {
        const hit = mpopHits.get(k);
        if (hit) map.set(k, hit);
      }
    }

    const stillMissing = new Set(lookupKeys.filter((k) => !map.has(k)));
    if (stillMissing.size > 0 && !fresh) {
      const synced = await syncHepsiburadaListingMap(db, tenantId, channel.id, merchantId, headers, stillMissing);
      for (const k of lookupKeys) {
        const hit = synced.get(k);
        if (hit) map.set(k, hit);
      }
    }

    // Deduplicate by HepsiburadaSku (Hepsiburada rejects entire batch on duplicate HepsiburadaSku)
    const seenHbSkus = new Set<string>();
    const payload: Array<Record<string, string | number>> = [];
    for (const sku of skus) {
      const hit = map.get(sku.barcode.trim().toUpperCase());
      if (!hit || !hit.externalSku) continue;
      if (seenHbSkus.has(hit.externalSku)) continue;
      seenHbSkus.add(hit.externalSku);

      if (!marketplaceActive) {
        // PascalCase is mandatory on Hepsiburada Listing API; lowercase returns 200 and silently ignores rows
        payload.push({
          HepsiburadaSku: hit.externalSku,
          MerchantSku: hit.sellerSku,
          AvailableStock: 0,
        });
      } else {
        const { salePrice } = resolvePrices(sku);
        payload.push({
          HepsiburadaSku: hit.externalSku,
          MerchantSku: hit.sellerSku,
          AvailableStock: Math.max(0, Math.floor(sku.stockQuantity)),
          ...(salePrice > 0 ? { Price: salePrice } : {}),
        });
      }
    }

    if (payload.length === 0) {
      return {
        channelId: channel.id,
        provider: "hepsiburada",
        label: channel.label,
        ok: false,
        status: 404,
        message: "Hepsiburada listelemelerinde bu barkodlarla eşleşen ürün bulunamadı.",
      };
    }

    const listingBase = "https://listing-external.hepsiburada.com";
    const endpoint = marketplaceActive
      ? `${listingBase}/listings/merchantid/${encodeURIComponent(merchantId)}/inventory-uploads`
      : `${listingBase}/listings/merchantid/${encodeURIComponent(merchantId)}/stock-uploads`;

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        channelId: channel.id,
        provider: "hepsiburada",
        label: channel.label,
        ok: false,
        status: res.status,
        message: extractShortError(text, res.status),
      };
    }
    let batchId: string | undefined;
    try {
      const json = JSON.parse(text) as { id?: unknown };
      if (typeof json.id === "string" && json.id.trim()) {
        batchId = json.id.trim();
      }
    } catch {
      // Ignore parse error
    }
    return {
      channelId: channel.id,
      provider: "hepsiburada",
      label: channel.label,
      ok: true,
      status: res.status,
      message: marketplaceActive
        ? `${payload.length} varyant satışa açıldı`
        : `${payload.length} varyant satışa kapatıldı (stok=0)`,
      ...(batchId ? { batchId } : {}),
    };
  } catch (err) {
    return {
      channelId: channel.id,
      provider: "hepsiburada",
      label: channel.label,
      ok: false,
      status: 504,
      message: err instanceof Error ? err.message : "Hepsiburada bağlantı hatası",
    };
  }
}

interface N11ProductQueryItem {
  readonly n11ProductId?: unknown;
  readonly stockCode?: unknown;
  readonly barcode?: unknown;
}

async function lookupN11ByMainIds(
  db: D1Database,
  tenantId: string,
  channelId: string,
  apiBase: string,
  headers: Readonly<Record<string, string>>,
  skus: readonly MarketplaceSkuInput[],
): Promise<Map<string, CachedSkuMapping>> {
  const memMap = new Map<string, CachedSkuMapping>();
  const allEntries: Array<{ lookupKey: string; externalSku: string; sellerSku: string }> = [];
  const mainIds = new Set<string>();
  for (const s of skus) {
    const pc = (s.productCode || "").trim();
    const cc = (s.colorCode || "").trim();
    if (pc && cc) mainIds.add(`${pc}-${cc}`);
    if (pc) mainIds.add(pc);
  }
  const candidates = Array.from(mainIds).slice(0, 6);
  if (candidates.length === 0) return memMap;

  const results = await Promise.all(
    candidates.map(async (mainId) => {
      const url = `${apiBase}/ms/product-query?productMainId=${encodeURIComponent(mainId)}&page=0&size=250`;
      try {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
        if (!res.ok) return [] as readonly N11ProductQueryItem[];
        const json = (await res.json().catch(() => ({}))) as {
          content?: readonly N11ProductQueryItem[];
        };
        return Array.isArray(json.content) ? json.content : [];
      } catch {
        return [] as readonly N11ProductQueryItem[];
      }
    }),
  );

  for (const content of results) {
    for (const item of content) {
      const stockCode = String(item.stockCode ?? "").trim();
      const barcode = String(item.barcode ?? "").trim();
      const n11Id = String(item.n11ProductId ?? "").trim();
      if (!stockCode) continue;
      const mapping: CachedSkuMapping = { externalSku: n11Id, sellerSku: stockCode };
      memMap.set(stockCode.toUpperCase(), mapping);
      allEntries.push({ lookupKey: stockCode.toUpperCase(), externalSku: n11Id, sellerSku: stockCode });
      if (barcode && barcode.toUpperCase() !== stockCode.toUpperCase()) {
        memMap.set(barcode.toUpperCase(), mapping);
        allEntries.push({ lookupKey: barcode.toUpperCase(), externalSku: n11Id, sellerSku: stockCode });
      }
    }
  }

  if (allEntries.length > 0) {
    await saveSkuMappingsBatch(db, tenantId, channelId, allEntries, false).catch(() => null);
  }
  return memMap;
}

async function syncN11ProductMap(
  db: D1Database,
  tenantId: string,
  channelId: string,
  apiBase: string,
  headers: Readonly<Record<string, string>>,
  targetKeys: ReadonlySet<string>,
): Promise<Map<string, CachedSkuMapping>> {
  const allEntries: Array<{ lookupKey: string; externalSku: string; sellerSku: string }> = [];
  const memMap = new Map<string, CachedSkuMapping>();
  const SIZE = 250;
  const MAX_PAGES = 24;
  const BATCH_SIZE = 6;
  const deadline = Date.now() + 11000;
  let reachedEnd = false;

  for (let startPage = 0; startPage < MAX_PAGES; startPage += BATCH_SIZE) {
    if (Date.now() >= deadline) break;
    const pageIndices: number[] = [];
    for (let p = startPage; p < Math.min(startPage + BATCH_SIZE, MAX_PAGES); p += 1) {
      pageIndices.push(p);
    }

    const pageResults = await Promise.all(
      pageIndices.map(async (page) => {
        const url = `${apiBase}/ms/product-query?page=${page}&size=${SIZE}`;
        try {
          const res = await fetch(url, { headers, signal: AbortSignal.timeout(7000) });
          if (!res.ok) {
            return { page, ok: false, status: res.status, content: [] as readonly N11ProductQueryItem[], totalPages: 1 };
          }
          const json = (await res.json().catch(() => ({}))) as {
            content?: readonly N11ProductQueryItem[];
            totalPages?: unknown;
          };
          const content = Array.isArray(json.content) ? json.content : [];
          const totalPages = typeof json.totalPages === "number" ? json.totalPages : 1;
          return { page, ok: true, status: res.status, content, totalPages };
        } catch {
          return { page, ok: false, status: 504, content: [] as readonly N11ProductQueryItem[], totalPages: 1 };
        }
      }),
    );

    let stopLoop = false;
    for (const r of pageResults) {
      if (!r.ok) {
        if (r.page === 0) {
          throw new Error(`N11 ürün listesi okunamadı (HTTP ${r.status})`);
        }
        stopLoop = true;
        continue;
      }
      for (const item of r.content) {
        const stockCode = String(item.stockCode ?? "").trim();
        const barcode = String(item.barcode ?? "").trim();
        const n11Id = String(item.n11ProductId ?? "").trim();
        if (!stockCode) continue;
        const mapping: CachedSkuMapping = { externalSku: n11Id, sellerSku: stockCode };
        memMap.set(stockCode.toUpperCase(), mapping);
        allEntries.push({ lookupKey: stockCode.toUpperCase(), externalSku: n11Id, sellerSku: stockCode });
        if (barcode && barcode.toUpperCase() !== stockCode.toUpperCase()) {
          memMap.set(barcode.toUpperCase(), mapping);
          allEntries.push({ lookupKey: barcode.toUpperCase(), externalSku: n11Id, sellerSku: stockCode });
        }
      }
      if (r.content.length < SIZE || r.page + 1 >= r.totalPages) {
        reachedEnd = true;
        stopLoop = true;
      }
    }

    const foundAllTargets = targetKeys.size > 0 && Array.from(targetKeys).every((k) => memMap.has(k));
    if (stopLoop || foundAllTargets) break;
  }

  if (allEntries.length > 0) {
    await saveSkuMappingsBatch(db, tenantId, channelId, allEntries, reachedEnd).catch(() => null);
  }
  return memMap;
}

async function pushN11Toggle(
  db: D1Database,
  tenantId: string,
  channel: EnabledMarketplaceChannel,
  skus: readonly MarketplaceSkuInput[],
  marketplaceActive: boolean,
): Promise<MarketplaceChannelToggleResult> {
  const appKey = (channel.credentials.appKey || "").trim();
  const appSecret = (channel.credentials.appSecret || "").trim();
  if (!appKey || !appSecret) {
    return {
      channelId: channel.id,
      provider: "n11",
      label: channel.label,
      ok: false,
      status: 400,
      message: "N11 API bilgileri eksik.",
    };
  }

  const rawBase = (channel.credentials.apiBaseUrl || "").trim().replace(/\/+$/, "");
  const apiBase =
    rawBase && /^https:\/\/[a-z0-9.-]*n11\.com$/i.test(rawBase)
      ? rawBase
      : "https://api.n11.com";
  const headers: Record<string, string> = {
    appKey,
    appSecret,
    Accept: "application/json",
    "Content-Type": "application/json",
  };

  try {
    const lookupKeys = skus.map((s) => s.barcode.trim().toUpperCase());
    const { fresh, map } = await loadCachedSkuMappings(db, tenantId, channel.id, lookupKeys);
    const missingBeforeDirect = lookupKeys.filter((k) => !map.has(k));
    if (missingBeforeDirect.length > 0) {
      const directHits = await lookupN11ByMainIds(db, tenantId, channel.id, apiBase, headers, skus);
      for (const k of lookupKeys) {
        const hit = directHits.get(k);
        if (hit) map.set(k, hit);
      }
    }

    const stillMissing = new Set(lookupKeys.filter((k) => !map.has(k)));
    if (stillMissing.size > 0 && !fresh) {
      const synced = await syncN11ProductMap(db, tenantId, channel.id, apiBase, headers, stillMissing);
      for (const k of lookupKeys) {
        const hit = synced.get(k);
        if (hit) map.set(k, hit);
      }
    }

    const seenStockCodes = new Set<string>();
    const n11Skus: Array<Record<string, string | number>> = [];
    for (const sku of skus) {
      const hit = map.get(sku.barcode.trim().toUpperCase());
      const resolvedStockCode = hit?.sellerSku || "";
      if (!resolvedStockCode || seenStockCodes.has(resolvedStockCode)) continue;
      seenStockCodes.add(resolvedStockCode);

      if (!marketplaceActive) {
        n11Skus.push({
          stockCode: resolvedStockCode,
          quantity: 0,
        });
      } else {
        const { listPrice, salePrice } = resolvePrices(sku);
        n11Skus.push({
          stockCode: resolvedStockCode,
          quantity: Math.max(0, Math.floor(sku.stockQuantity)),
          ...(salePrice > 0 ? { listPrice, salePrice, currencyType: "TL" } : {}),
        });
      }
    }

    if (n11Skus.length === 0) {
      return {
        channelId: channel.id,
        provider: "n11",
        label: channel.label,
        ok: false,
        status: 404,
        message: "N11 ürünlerinde bu barkodlarla eşleşen stok kodu bulunamadı.",
      };
    }

    const url = `${apiBase}/ms/product/tasks/price-stock-update`;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        payload: {
          integrator: "ConnectPortal",
          skus: n11Skus,
        },
      }),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        channelId: channel.id,
        provider: "n11",
        label: channel.label,
        ok: false,
        status: res.status,
        message: extractShortError(text, res.status),
      };
    }
    let batchId: string | undefined;
    try {
      const json = JSON.parse(text) as { id?: unknown; status?: unknown; reasons?: ReadonlyArray<unknown> };
      if (typeof json.status === "string" && json.status.toUpperCase() === "REJECT") {
        const reason = Array.isArray(json.reasons) ? json.reasons.map((r) => String(r)).join("; ") : "N11 görevi reddetti";
        return {
          channelId: channel.id,
          provider: "n11",
          label: channel.label,
          ok: false,
          status: 400,
          message: reason,
        };
      }
      if (typeof json.id === "string" || typeof json.id === "number") {
        batchId = String(json.id);
      }
    } catch {
      // Ignore parse error
    }
    return {
      channelId: channel.id,
      provider: "n11",
      label: channel.label,
      ok: true,
      status: res.status,
      message: marketplaceActive
        ? `${n11Skus.length} varyant satışa açıldı`
        : `${n11Skus.length} varyant satışa kapatıldı (stok=0)`,
      ...(batchId ? { batchId } : {}),
    };
  } catch (err) {
    return {
      channelId: channel.id,
      provider: "n11",
      label: channel.label,
      ok: false,
      status: 504,
      message: err instanceof Error ? err.message : "N11 bağlantı hatası",
    };
  }
}

export async function pushMarketplaceActiveToggle(
  db: D1Database,
  encryptionKey: string,
  tenantId: string,
  skus: readonly MarketplaceSkuInput[],
  marketplaceActive: boolean,
): Promise<{
  readonly channelCount: number;
  readonly results: readonly MarketplaceChannelToggleResult[];
}> {
  const channels = await loadEnabledMarketplaceChannels(db, tenantId, encryptionKey);
  if (channels.length === 0) {
    return { channelCount: 0, results: [] };
  }

  const results = await Promise.all(
    channels.map((ch) => {
      if (ch.provider === "trendyol") return pushTrendyolToggle(ch, skus, marketplaceActive);
      if (ch.provider === "hepsiburada") return pushHepsiburadaToggle(db, tenantId, ch, skus, marketplaceActive);
      return pushN11Toggle(db, tenantId, ch, skus, marketplaceActive);
    }),
  );

  return {
    channelCount: channels.length,
    results,
  };
}
