import { decryptAesGcm } from "@omni-commerce/core-security";
import type { MarketplaceChannelToggleResult } from "@omni-commerce/shared-contracts";

export interface MarketplaceSkuInput {
  readonly barcode: string;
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

let marketplaceColumnReady = false;

export async function ensureMarketplaceActiveColumn(db: D1Database): Promise<void> {
  if (marketplaceColumnReady) return;
  try {
    await db.prepare(`ALTER TABLE catalog_models ADD COLUMN marketplace_active INTEGER`).run();
  } catch {
    // Column already exists or catalog_models not yet created
  }
  marketplaceColumnReady = true;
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
      errors?: ReadonlyArray<{ message?: unknown }>;
    };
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
    // order_channel_connections table may not exist yet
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
  const apiBase = rawBase && /^https:\/\/[a-z0-9.-]*trendyol\.com$/i.test(rawBase)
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

async function pushHepsiburadaToggle(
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

  const listingBase = "https://listing-external.hepsiburada.com";
  const endpoint = marketplaceActive
    ? `${listingBase}/listings/merchantid/${encodeURIComponent(merchantId)}/inventory-uploads`
    : `${listingBase}/listings/merchantid/${encodeURIComponent(merchantId)}/stock-uploads`;

  const payload = skus.map((sku) => {
    if (!marketplaceActive) {
      return {
        merchantSku: sku.barcode,
        availableStock: 0,
      };
    }
    const { salePrice } = resolvePrices(sku);
    return {
      merchantSku: sku.barcode,
      availableStock: Math.max(0, Math.floor(sku.stockQuantity)),
      ...(salePrice > 0 ? { price: salePrice } : {}),
    };
  });

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Basic ${encodeBasicAuth(username, password)}`,
        "User-Agent": userAgent,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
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
        ? `${skus.length} varyant satışa açıldı`
        : `${skus.length} varyant satışa kapatıldı (stok=0)`,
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

async function pushN11Toggle(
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
  const apiBase = rawBase && /^https:\/\/[a-z0-9.-]*n11\.com$/i.test(rawBase)
    ? rawBase
    : "https://api.n11.com";
  const url = `${apiBase}/ms/product/tasks/price-stock-update`;

  const n11Skus = skus.map((sku) => {
    if (!marketplaceActive) {
      return {
        stockCode: sku.barcode,
        quantity: 0,
      };
    }
    const { listPrice, salePrice } = resolvePrices(sku);
    return {
      stockCode: sku.barcode,
      quantity: Math.max(0, Math.floor(sku.stockQuantity)),
      ...(salePrice > 0 ? { listPrice, salePrice, currencyType: "TL" } : {}),
    };
  });

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        appKey,
        appSecret,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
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
      const json = JSON.parse(text) as { id?: unknown };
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
        ? `${skus.length} varyant satışa açıldı`
        : `${skus.length} varyant satışa kapatıldı (stok=0)`,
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
      if (ch.provider === "hepsiburada") return pushHepsiburadaToggle(ch, skus, marketplaceActive);
      return pushN11Toggle(ch, skus, marketplaceActive);
    }),
  );

  return {
    channelCount: channels.length,
    results,
  };
}
