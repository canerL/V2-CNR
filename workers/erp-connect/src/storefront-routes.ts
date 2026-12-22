import { Hono } from "hono";
import {
  SaveStorefrontConnectionInputSchema,
  type StorefrontAssignedFilter,
  type StorefrontConnectionSummary,
  type StorefrontCustomerGroup,
  type StorefrontLiveProductDetail,
  type StorefrontPullCategoriesResult,
  type StorefrontPullProductsResult,
  type StorefrontPushModelResult,
} from "@omni-commerce/shared-contracts";
import { decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";
import {
  normalizeStoreDomain,
  tsoftBatchProductAction,
  tsoftCrossRelateProduct,
  tsoftFetchAllCategories,
  tsoftFetchFilterGroupsAndOptions,
  tsoftFetchProductCategoryIds,
  tsoftFetchProductDealerSpecialPrice,
  tsoftFetchProductDesiFromVariants,
  tsoftFetchProductFilters,
  tsoftFetchProductImages,
  tsoftFetchProductRelateds,
  tsoftFetchProductsPage,
  tsoftFetchSingleProduct,
  tsoftPatchProduct,
  tsoftRequestAccessToken,
  tsoftResolveReachableImageUrls,
  tsoftSearchProducts,
  tsoftTestConnection,
} from "./tsoft-v3.js";

export interface StorefrontRouteBindings {
  readonly ENVIRONMENT?: string;
  readonly ENCRYPTION_KEY?: string;
  readonly DB?: D1Database;
}

export interface StorefrontContextVars {
  tenantId: string;
  actor: string;
  correlationId: string;
}

interface StorefrontDbRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly erp_connection_id: string;
  readonly label: string;
  readonly provider_code: "tsoft_v3";
  readonly store_domain: string;
  readonly api_version: string;
  readonly encrypted_credentials_json: string;
  readonly cached_token_encrypted: string | null;
  readonly token_expires_at: string | null;
  readonly customer_groups_json: string;
  readonly is_enabled: number;
  readonly last_sync_at: string | null;
  readonly last_sync_status: string | null;
  readonly last_sync_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface StorefrontCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

interface ParsedGroupsMeta {
  readonly groups: readonly StorefrontCustomerGroup[];
  readonly defaultDealerGroupId?: string;
}

function parseCustomerGroupsBlob(raw: string | null | undefined): ParsedGroupsMeta {
  try {
    const parsed = JSON.parse(raw || "[]") as
      | StorefrontCustomerGroup[]
      | { groups?: StorefrontCustomerGroup[]; defaultDealerGroupId?: string };
    if (Array.isArray(parsed)) {
      return { groups: parsed };
    }
    const groups = Array.isArray(parsed?.groups) ? parsed.groups : [];
    const defaultDealerGroupId =
      typeof parsed?.defaultDealerGroupId === "string" && parsed.defaultDealerGroupId.trim()
        ? parsed.defaultDealerGroupId.trim()
        : undefined;
    return {
      groups,
      ...(defaultDealerGroupId ? { defaultDealerGroupId } : {}),
    };
  } catch {
    return { groups: [] };
  }
}

function serializeCustomerGroupsBlob(
  groups: readonly StorefrontCustomerGroup[],
  defaultDealerGroupId?: string,
): string {
  return JSON.stringify({
    groups,
    ...(defaultDealerGroupId ? { defaultDealerGroupId } : {}),
  });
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

function maskClientId(raw: string): string {
  if (raw.length <= 8) return "****";
  return `${raw.slice(0, 4)}...${raw.slice(-4)}`;
}

async function toStorefrontSummary(
  row: StorefrontDbRow,
  encryptionKey: string,
): Promise<StorefrontConnectionSummary> {
  let clientIdMasked = "****";
  try {
    const creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, encryptionKey)) as StorefrontCredentials;
    clientIdMasked = maskClientId(creds.clientId);
  } catch {
    clientIdMasked = "****";
  }
  const { groups, defaultDealerGroupId } = parseCustomerGroupsBlob(row.customer_groups_json);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    erpConnectionId: row.erp_connection_id,
    label: row.label,
    providerCode: row.provider_code,
    storeDomain: row.store_domain,
    apiVersion: row.api_version,
    clientIdMasked,
    customerGroups: groups,
    ...(defaultDealerGroupId ? { defaultDealerGroupId } : {}),
    isEnabled: row.is_enabled === 1,
    ...(row.last_sync_at ? { lastSyncAt: row.last_sync_at } : {}),
    ...(row.last_sync_status ? { lastSyncStatus: row.last_sync_status } : {}),
    ...(row.last_sync_message ? { lastSyncMessage: row.last_sync_message } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getValidStorefrontToken(
  db: D1Database,
  encryptionKey: string,
  row: StorefrontDbRow,
  forceRefresh = false,
): Promise<string> {
  if (!forceRefresh && row.cached_token_encrypted && row.token_expires_at) {
    const expMs = new Date(row.token_expires_at).getTime();
    if (expMs > Date.now() + 60_000) {
      try {
        return await unsealSecret(row.cached_token_encrypted, encryptionKey);
      } catch {
        // fallback to fresh token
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

function normalizeMatchText(val: string): string {
  return val
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ş/g, "s")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .replace(/[^a-z0-9]/g, "");
}

export const storefrontRoutes = new Hono<{
  Bindings: StorefrontRouteBindings;
  Variables: StorefrontContextVars;
}>();

storefrontRoutes.get("/", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: true, data: { storefronts: [] } });
  }
  const tenantId = c.get("tenantId");
  const erpConnectionId = c.req.query("erpConnectionId")?.trim();
  try {
    const stmt = erpConnectionId
      ? c.env.DB.prepare(
          `SELECT * FROM storefront_connections WHERE tenant_id = ? AND erp_connection_id = ? ORDER BY created_at DESC`,
        ).bind(tenantId, erpConnectionId)
      : c.env.DB.prepare(
          `SELECT * FROM storefront_connections WHERE tenant_id = ? ORDER BY created_at DESC`,
        ).bind(tenantId);
    const rows = await stmt.all<StorefrontDbRow>();
    const storefronts = await Promise.all(rows.results.map((r) => toStorefrontSummary(r, c.env.ENCRYPTION_KEY!)));
    return c.json({ ok: true, data: { storefronts } });
  } catch {
    return c.json({ ok: true, data: { storefronts: [] } });
  }
});

storefrontRoutes.post("/", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "CONFIG_ERROR", message: "DB veya ENCRYPTION_KEY eksik.", retryable: false } },
      503,
    );
  }
  const tenantId = c.get("tenantId");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = SaveStorefrontConnectionInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "INVALID_STOREFRONT", message: "Mağaza bağlantı bilgileri eksik veya geçersiz.", retryable: false } },
      422,
    );
  }

  let domain: string;
  try {
    domain = normalizeStoreDomain(parsed.data.storeDomain);
  } catch (err) {
    return c.json(
      { ok: false, error: { code: "INVALID_DOMAIN", message: err instanceof Error ? err.message : "Geçersiz alan adı", retryable: false } },
      422,
    );
  }

  const id = parsed.data.id ?? `sf_${crypto.randomUUID().slice(0, 12)}`;
  const nowIso = new Date().toISOString();
  const encryptedCreds = await sealSecret(
    JSON.stringify({ clientId: parsed.data.clientId.trim(), clientSecret: parsed.data.clientSecret.trim() }),
    c.env.ENCRYPTION_KEY,
  );

  await c.env.DB.prepare(
    `INSERT INTO storefront_connections (
       id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version,
       encrypted_credentials_json, cached_token_encrypted, token_expires_at, is_enabled, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?)
     ON CONFLICT(tenant_id, id) DO UPDATE SET
       erp_connection_id = excluded.erp_connection_id,
       label = excluded.label,
       provider_code = excluded.provider_code,
       store_domain = excluded.store_domain,
       api_version = excluded.api_version,
       encrypted_credentials_json = excluded.encrypted_credentials_json,
       cached_token_encrypted = NULL,
       token_expires_at = NULL,
       updated_at = excluded.updated_at`,
  )
    .bind(
      id,
      tenantId,
      parsed.data.erpConnectionId,
      parsed.data.label.trim(),
      parsed.data.providerCode,
      domain,
      parsed.data.apiVersion.trim() || "2026-01",
      encryptedCreds,
      nowIso,
      nowIso,
    )
    .run();

  const saved = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!saved) {
    return c.json({ ok: false, error: { code: "SAVE_FAILED", message: "Kayıt okunamadı.", retryable: true } }, 500);
  }
  const summary = await toStorefrontSummary(saved, c.env.ENCRYPTION_KEY);
  return c.json({ ok: true, data: { storefront: summary } }, 201);
});

storefrontRoutes.patch("/:id/dealer-group", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as { defaultDealerGroupId?: string } | null;
  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }
  const existing = parseCustomerGroupsBlob(row.customer_groups_json);
  const nextDefault = body?.defaultDealerGroupId?.trim() || undefined;
  const serialized = serializeCustomerGroupsBlob(existing.groups, nextDefault);
  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE storefront_connections SET customer_groups_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?`,
  )
    .bind(serialized, nowIso, tenantId, id)
    .run();
  const updated = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  const summary = updated ? await toStorefrontSummary(updated, c.env.ENCRYPTION_KEY) : null;
  return c.json({ ok: true, data: { storefront: summary } });
});

storefrontRoutes.delete("/:id", async (c) => {
  if (!c.env.DB) {
    return c.json({ ok: false, error: { code: "DB_UNAVAILABLE", message: "DB yok.", retryable: true } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  await c.env.DB.prepare(`DELETE FROM storefront_connections WHERE tenant_id = ? AND id = ?`).bind(tenantId, id).run();
  return c.json({ ok: true, data: { deleted: true } });
});

storefrontRoutes.post("/:id/test", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }
  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, row, true);
    const result = await tsoftTestConnection(row.store_domain, row.api_version, token);
    const prevMeta = parseCustomerGroupsBlob(row.customer_groups_json);
    const nowIso = new Date().toISOString();
    const message = `T-Soft Admin API v3 bağlantısı başarılı (${result.totalProducts} ürün, ${result.customerGroups.length} müşteri grubu bulundu).`;
    await c.env.DB.prepare(
      `UPDATE storefront_connections
       SET customer_groups_json = ?, last_sync_at = ?, last_sync_status = 'ok', last_sync_message = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ?`,
    )
      .bind(
        serializeCustomerGroupsBlob(result.customerGroups, prevMeta.defaultDealerGroupId),
        nowIso,
        message,
        nowIso,
        tenantId,
        id,
      )
      .run();
    return c.json({
      ok: true,
      data: {
        totalProducts: result.totalProducts,
        customerGroups: result.customerGroups,
        message,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "T-Soft bağlantı testi başarısız.";
    return c.json({ ok: false, error: { code: "TSOFT_TEST_FAILED", message: msg, retryable: true } }, 502);
  }
});

storefrontRoutes.get("/:id/image-proxy", async (c) => {
  if (!c.env.DB) {
    return c.text("DB unavailable", 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const rawUrl = c.req.query("url")?.trim() ?? "";
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    return c.text("Invalid image URL", 400);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return c.text("Malformed URL", 400);
  }
  const host = parsedUrl.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(":")
  ) {
    return c.text("Forbidden host", 403);
  }

  const row = await c.env.DB.prepare(`SELECT store_domain FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<{ store_domain: string }>();
  if (!row) {
    return c.text("Storefront not found", 404);
  }

  try {
    const upstream = await fetch(parsedUrl.toString(), {
      method: "GET",
      redirect: "follow",
      headers: {
        Referer: `https://${row.store_domain}/`,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
    });
    if (!upstream.ok) {
      return c.text(`Upstream ${upstream.status}`, 502);
    }
    const contentType = upstream.headers.get("content-type") ?? "image/jpeg";
    if (!contentType.toLowerCase().startsWith("image/")) {
      return c.text("Upstream did not return an image", 502);
    }
    const bytes = await upstream.arrayBuffer();
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch {
    return c.text("Image proxy fetch failed", 502);
  }
});

storefrontRoutes.get("/:id/live-product/:externalProductId", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const externalProductId = c.req.param("externalProductId").trim();
  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, row);
    const groupsMeta = parseCustomerGroupsBlob(row.customer_groups_json);
    const resolvedDealerGroupId =
      groupsMeta.defaultDealerGroupId ||
      [...groupsMeta.groups]
        .filter((g) => g.name.toLocaleLowerCase("tr").includes("bayi"))
        .sort((a, b) => Number(b.id) - Number(a.id))[0]?.id ||
      "";

    const [
      singleProduct,
      productImages,
      relatedProducts,
      filterGroups,
      variantDesi,
      extraCategoryIds,
      dealerSpecial,
    ] = await Promise.all([
      tsoftFetchSingleProduct(row.store_domain, row.api_version, token, externalProductId).catch(() => null),
      tsoftFetchProductImages(row.store_domain, row.api_version, token, externalProductId),
      tsoftFetchProductRelateds(row.store_domain, row.api_version, token, externalProductId),
      tsoftFetchFilterGroupsAndOptions(row.store_domain, row.api_version, token),
      tsoftFetchProductDesiFromVariants(row.store_domain, row.api_version, token, externalProductId),
      tsoftFetchProductCategoryIds(row.store_domain, row.api_version, token, externalProductId),
      tsoftFetchProductDealerSpecialPrice(
        row.store_domain,
        row.api_version,
        token,
        externalProductId,
        resolvedDealerGroupId,
      ),
    ]);

    const rawMergedImages =
      productImages.length > 0 ? productImages : (singleProduct?.images ?? []);

    const [assignedFilters, verifiedImages] = await Promise.all([
      tsoftFetchProductFilters(
        row.store_domain,
        row.api_version,
        token,
        externalProductId,
        filterGroups,
      ),
      tsoftResolveReachableImageUrls(row.store_domain, rawMergedImages, singleProduct?.slug),
    ]);

    const mergedCategorySet = new Set<string>();
    if (singleProduct?.categoryId) mergedCategorySet.add(singleProduct.categoryId);
    for (const cid of singleProduct?.categoryIds ?? []) mergedCategorySet.add(cid);
    for (const cid of extraCategoryIds) mergedCategorySet.add(cid);
    const mergedCategoryIds = Array.from(mergedCategorySet);
    const primaryCategoryId = singleProduct?.categoryId || mergedCategoryIds[0] || "";

    const detail: StorefrontLiveProductDetail = {
      externalProductId,
      name: singleProduct?.name ?? "",
      productCode: singleProduct?.productCode ?? "",
      descriptionHtml: singleProduct?.descriptionHtml ?? "",
      desi: singleProduct && singleProduct.desi > 0 ? singleProduct.desi : variantDesi,
      visibility: singleProduct?.visibility ?? true,
      primaryCategoryId,
      categoryIds: mergedCategoryIds,
      seoTitle: singleProduct?.seoTitle ?? "",
      seoDescription: singleProduct?.seoDescription ?? "",
      slug: singleProduct?.slug ?? "",
      images: verifiedImages,
      relatedProducts,
      filterGroups,
      assignedFilters,
      ...(dealerSpecial.price !== undefined ? { dealerPrice: dealerSpecial.price } : {}),
      ...(dealerSpecial.active !== undefined ? { dealerActive: dealerSpecial.active } : {}),
    };

    return c.json({ ok: true, data: detail });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Canlı mağaza ürün bilgisi okunamadı.";
    return c.json({ ok: false, error: { code: "TSOFT_LIVE_PRODUCT_FAILED", message: msg, retryable: true } }, 502);
  }
});

storefrontRoutes.get("/:id/search-products", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const q = c.req.query("q")?.trim() ?? "";
  const mode = c.req.query("mode")?.trim() ?? "search";
  if (!q) {
    return c.json({ ok: true, data: { products: [] } });
  }
  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }
  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, row);
    const searchFields =
      mode === "prefix" ? "productCode,catalogCode,name" : "name,productCode,catalogCode,barcode";
    const products = await tsoftSearchProducts(row.store_domain, row.api_version, token, q, searchFields);
    return c.json({ ok: true, data: { products } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Mağaza ürün araması başarısız.";
    return c.json({ ok: false, error: { code: "TSOFT_SEARCH_FAILED", message: msg, retryable: true } }, 502);
  }
});

storefrontRoutes.post("/:id/pull-categories", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, row);
    const { categories, pagesProcessed } = await tsoftFetchAllCategories(row.store_domain, row.api_version, token, 20);
    const nowIso = new Date().toISOString();

    const chunkSize = 40;
    for (let i = 0; i < categories.length; i += chunkSize) {
      const slice = categories.slice(i, i + chunkSize);
      const stmts = slice.map((cat) =>
        c.env.DB!.prepare(
          `INSERT INTO catalog_categories (
             tenant_id, connection_id, category_id, parent_id, name, full_path, sort_order, is_active, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tenant_id, connection_id, category_id) DO UPDATE SET
             parent_id = excluded.parent_id,
             name = excluded.name,
             full_path = excluded.full_path,
             sort_order = excluded.sort_order,
             is_active = excluded.is_active,
             updated_at = excluded.updated_at`,
        ).bind(
          tenantId,
          row.erp_connection_id,
          cat.categoryId,
          cat.parentId,
          cat.name,
          cat.fullPath,
          cat.sortOrder,
          cat.isActive ? 1 : 0,
          nowIso,
        ),
      );
      await c.env.DB.batch(stmts);
    }

    const message = `${categories.length} kategori T-Soft'tan çekildi (${pagesProcessed} sayfa).`;
    await c.env.DB.prepare(
      `UPDATE storefront_connections SET last_sync_at = ?, last_sync_status = 'ok', last_sync_message = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ?`,
    )
      .bind(nowIso, message, nowIso, tenantId, id)
      .run();

    const data: StorefrontPullCategoriesResult = {
      totalFetched: categories.length,
      savedCount: categories.length,
      pagesProcessed,
      message,
    };
    return c.json({ ok: true, data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Kategoriler çekilemedi.";
    return c.json({ ok: false, error: { code: "TSOFT_PULL_CATS_FAILED", message: msg, retryable: true } }, 502);
  }
});

storefrontRoutes.post("/:id/pull-products", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { startPage?: number; maxPages?: number };
  const startPage = Math.max(1, Number(body.startPage ?? 1) || 1);
  const maxPages = Math.min(12, Math.max(1, Number(body.maxPages ?? 8) || 8));

  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, row);

    const erpRows = await c.env.DB.prepare(
      `SELECT barcode, product_code, color_code, color_name
       FROM erp_sku_state WHERE tenant_id = ? AND connection_id = ?`,
    )
      .bind(tenantId, row.erp_connection_id)
      .all<{ barcode: string; product_code: string; color_code: string; color_name: string }>();

    interface ErpModelRef {
      groupKey: string;
      productCode: string;
      colorCode: string;
      colorNorm: string;
    }

    const byBarcode = new Map<string, ErpModelRef>();
    const byExactCode = new Map<string, ErpModelRef>();
    const byProductCodeList = new Map<string, ErpModelRef[]>();
    const seenGroups = new Set<string>();

    for (const r of erpRows.results) {
      const groupKey = `${r.product_code || r.barcode}::${r.color_code || r.color_name || "STD"}`;
      const ref: ErpModelRef = {
        groupKey,
        productCode: r.product_code,
        colorCode: r.color_code,
        colorNorm: normalizeMatchText(r.color_name || r.color_code),
      };
      if (r.barcode) byBarcode.set(r.barcode.trim().toUpperCase(), ref);
      if (!seenGroups.has(groupKey)) {
        seenGroups.add(groupKey);
        const pcUp = (r.product_code || "").trim().toUpperCase();
        const ccUp = (r.color_code || "").trim().toUpperCase();
        if (pcUp && ccUp) {
          byExactCode.set(`${pcUp}-${ccUp}`, ref);
          byExactCode.set(`${pcUp}_${ccUp}`, ref);
          byExactCode.set(`${pcUp}${ccUp}`, ref);
        }
        if (pcUp) {
          const list = byProductCodeList.get(pcUp) ?? [];
          list.push(ref);
          byProductCodeList.set(pcUp, list);
        }
      }
    }

    let currentPage = startPage;
    let totalPages = startPage;
    let totalStoreProducts = 0;
    let fetchedProducts = 0;
    let matchedModels = 0;
    let updatedModels = 0;
    const nowIso = new Date().toISOString();
    const pendingStatements: D1PreparedStatement[] = [];

    for (let step = 0; step < maxPages; step += 1) {
      const pageRes = await tsoftFetchProductsPage(row.store_domain, row.api_version, token, currentPage, 50);
      totalPages = pageRes.lastPage;
      totalStoreProducts = pageRes.total;
      fetchedProducts += pageRes.products.length;

      for (const prod of pageRes.products) {
        let matched: ErpModelRef | undefined;

        const pCodeUp = prod.productCode.trim().toUpperCase();
        const cCodeUp = prod.catalogCode.trim().toUpperCase();
        const bCodeUp = prod.barcode.trim().toUpperCase();

        if (pCodeUp && byExactCode.has(pCodeUp)) {
          matched = byExactCode.get(pCodeUp);
        } else if (bCodeUp && byBarcode.has(bCodeUp)) {
          matched = byBarcode.get(bCodeUp);
        }

        if (!matched) {
          const baseCandidate = cCodeUp || (pCodeUp.includes("-") ? pCodeUp.split("-")[0] : pCodeUp);
          const candidates = baseCandidate ? byProductCodeList.get(baseCandidate) : undefined;
          if (candidates && candidates.length === 1) {
            matched = candidates[0];
          } else if (candidates && candidates.length > 1) {
            const nameNorm = normalizeMatchText(`${prod.name} ${prod.productCode}`);
            matched = candidates.find((cand) => cand.colorNorm.length >= 2 && nameNorm.includes(cand.colorNorm));
          }
        }

        if (!matched) continue;
        matchedModels += 1;

        const catIds = prod.categoryId ? [prod.categoryId] : [];
        pendingStatements.push(
          c.env.DB.prepare(
            `INSERT INTO catalog_models (
               tenant_id, connection_id, group_key, product_code, color_code,
               custom_title, description_html, is_published, images_json,
               category_ids_json, primary_category_id, seo_title, seo_description, seo_slug,
               related_codes_json, external_product_id, external_product_code, external_synced_at,
               updated_by, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'tsoft_v3', ?)
             ON CONFLICT(tenant_id, connection_id, group_key) DO UPDATE SET
               custom_title = CASE WHEN excluded.custom_title != '' THEN excluded.custom_title ELSE catalog_models.custom_title END,
               description_html = CASE WHEN excluded.description_html != '' THEN excluded.description_html ELSE catalog_models.description_html END,
               is_published = excluded.is_published,
               images_json = CASE WHEN excluded.images_json != '[]' THEN excluded.images_json ELSE catalog_models.images_json END,
               category_ids_json = CASE WHEN excluded.category_ids_json != '[]' AND catalog_models.category_ids_json = '[]' THEN excluded.category_ids_json ELSE catalog_models.category_ids_json END,
               primary_category_id = CASE WHEN excluded.primary_category_id != '' THEN excluded.primary_category_id ELSE catalog_models.primary_category_id END,
               seo_title = CASE WHEN excluded.seo_title != '' THEN excluded.seo_title ELSE catalog_models.seo_title END,
               seo_description = CASE WHEN excluded.seo_description != '' THEN excluded.seo_description ELSE catalog_models.seo_description END,
               seo_slug = CASE WHEN excluded.seo_slug != '' THEN excluded.seo_slug ELSE catalog_models.seo_slug END,
               related_codes_json = CASE WHEN excluded.related_codes_json != '[]' THEN excluded.related_codes_json ELSE catalog_models.related_codes_json END,
               external_product_id = excluded.external_product_id,
               external_product_code = excluded.external_product_code,
               external_synced_at = excluded.external_synced_at,
               updated_at = excluded.updated_at
             WHERE NOT (
               catalog_models.is_published = 1
               AND catalog_models.external_product_id != ''
               AND catalog_models.external_product_id != excluded.external_product_id
               AND excluded.is_published = 0
             )`,
          ).bind(
            tenantId,
            row.erp_connection_id,
            matched.groupKey,
            matched.productCode,
            matched.colorCode,
            prod.name,
            prod.descriptionHtml,
            prod.visibility ? 1 : 0,
            JSON.stringify(prod.images),
            JSON.stringify(catIds),
            prod.categoryId,
            prod.seoTitle,
            prod.seoDescription,
            prod.slug,
            JSON.stringify(prod.relatedProductIds),
            prod.id,
            prod.productCode,
            nowIso,
            nowIso,
          ),
        );
        updatedModels += 1;
      }

      if (currentPage >= totalPages) break;
      currentPage += 1;
    }

    const batchChunk = 30;
    for (let i = 0; i < pendingStatements.length; i += batchChunk) {
      await c.env.DB.batch(pendingStatements.slice(i, i + batchChunk));
    }

    const hasMore = currentPage < totalPages;
    const message = `Sayfa ${startPage}-${currentPage}/${totalPages}: ${fetchedProducts} T-Soft ürünü okundu, ${matchedModels} ERP modeli eşleşip güncellendi.`;
    await c.env.DB.prepare(
      `UPDATE storefront_connections SET last_sync_at = ?, last_sync_status = 'ok', last_sync_message = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ?`,
    )
      .bind(nowIso, message, nowIso, tenantId, id)
      .run();

    const data: StorefrontPullProductsResult = {
      startPage,
      lastPageProcessed: currentPage,
      totalPages,
      totalStoreProducts,
      fetchedProducts,
      matchedModels,
      updatedModels,
      hasMore,
      nextPage: currentPage + 1,
      message,
    };
    return c.json({ ok: true, data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "T-Soft ürünleri çekilemedi.";
    return c.json({ ok: false, error: { code: "TSOFT_PULL_PRODS_FAILED", message: msg, retryable: true } }, 502);
  }
});

storefrontRoutes.post("/:id/push-model", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as {
    connectionId?: string;
    groupKey?: string;
    flags?: {
      pushActive?: boolean;
      pushCategories?: boolean;
      pushStockPrices?: boolean;
      pushDealerPrice?: boolean;
      pushRelated?: boolean;
      crossRelate?: boolean;
      pushFilters?: boolean;
    };
    filterAssignments?: readonly (StorefrontAssignedFilter & { inputType?: "multi" | "single" | "decimal" })[];
  } | null;

  if (!body?.connectionId || !body.groupKey) {
    return c.json({ ok: false, error: { code: "INVALID_PAYLOAD", message: "connectionId ve groupKey gerekli.", retryable: false } }, 400);
  }

  const [sfRow, catRow] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .bind(tenantId, id)
      .first<StorefrontDbRow>(),
    c.env.DB.prepare(`SELECT * FROM catalog_models WHERE tenant_id = ? AND connection_id = ? AND group_key = ? LIMIT 1`)
      .bind(tenantId, body.connectionId, body.groupKey)
      .first<{
        custom_title: string;
        description_html: string;
        is_published: number;
        dealer_active: number;
        dealer_group_code: string;
        dealer_price_minor: number;
        category_ids_json: string;
        primary_category_id: string;
        seo_title: string;
        seo_description: string;
        seo_slug: string;
        related_codes_json: string;
        external_product_id?: string;
      }>(),
  ]);

  if (!sfRow) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }
  if (!catRow?.external_product_id) {
    return c.json(
      {
        ok: false,
        error: {
          code: "NO_EXTERNAL_ID",
          message: "Bu model henüz T-Soft ürünüyle eşleşmedi. Önce Mağaza sekmesinden 'Ürün & Görselleri Çek' çalıştırın.",
          retryable: false,
        },
      },
      422,
    );
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
    const externalId = catRow.external_product_id;
    const actionsApplied: string[] = [];

    const patchAttrs: Record<string, unknown> = {};
    if (catRow.custom_title) patchAttrs.name = catRow.custom_title;
    if (catRow.seo_title) patchAttrs.seoTitle = catRow.seo_title;
    if (catRow.seo_description) patchAttrs.seoDescription = catRow.seo_description;
    if (catRow.seo_slug) patchAttrs.slug = catRow.seo_slug;
    if (body.flags?.pushActive) {
      patchAttrs.visibility = catRow.is_published === 1 ? 1 : 0;
    }
    if (body.flags?.pushCategories && catRow.primary_category_id && /^\d+$/.test(catRow.primary_category_id)) {
      patchAttrs.categoryId = Number(catRow.primary_category_id);
    }

    let numericRelatedIds: number[] = [];
    if (body.flags?.pushRelated) {
      let rawIds: string[] = [];
      try {
        rawIds = JSON.parse(catRow.related_codes_json || "[]") as string[];
      } catch {
        rawIds = [];
      }
      const seen = new Set<number>();
      const selfNum = Number(externalId);
      for (const r of rawIds) {
        const s = String(r).trim();
        if (!/^\d+$/.test(s)) continue;
        const n = Number(s);
        if (n === selfNum || seen.has(n)) continue;
        seen.add(n);
        numericRelatedIds.push(n);
      }
      patchAttrs.relatedProductIds = numericRelatedIds;
    }

    if (body.flags?.pushStockPrices) {
      const erpAgg = await c.env.DB.prepare(
        `SELECT SUM(stock_quantity) AS total_stock, MAX(site_list_minor) AS list_m, MAX(site_sale_minor) AS sale_m
         FROM erp_sku_state WHERE tenant_id = ? AND connection_id = ? AND (product_code || '::' || COALESCE(NULLIF(color_code, ''), NULLIF(color_name, ''), 'STD')) = ?`,
      )
        .bind(tenantId, body.connectionId, body.groupKey)
        .first<{ total_stock: number | null; list_m: number | null; sale_m: number | null }>();
      if (erpAgg) {
        patchAttrs.stock = Number(erpAgg.total_stock ?? 0);
        if (erpAgg.list_m && erpAgg.list_m > 0) patchAttrs.price = Number((erpAgg.list_m / 100).toFixed(2));
        if (erpAgg.sale_m && erpAgg.sale_m > 0) patchAttrs.discountPrice = Number((erpAgg.sale_m / 100).toFixed(2));
      }
    }

    if (Object.keys(patchAttrs).length > 0) {
      await tsoftPatchProduct(sfRow.store_domain, sfRow.api_version, token, externalId, patchAttrs);
      actionsApplied.push(body.flags?.pushRelated ? "Ürün bilgileri & ilişkili ürünler güncellendi" : "Ürün bilgileri/durum güncellendi");
    }

    if (body.flags?.pushCategories) {
      let catIds: string[] = [];
      try {
        catIds = JSON.parse(catRow.category_ids_json || "[]") as string[];
      } catch {
        catIds = [];
      }
      const extraCats = catIds.filter(
        (cid: string) => /^\d+$/.test(cid) && cid !== catRow.primary_category_id,
      );
      for (const cid of extraCats.slice(0, 15)) {
        try {
          await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "categoryAssignment", {
            categoryId: Number(cid),
          });
        } catch {
          // ignore if already assigned or non-leaf
        }
      }
    }

    if (body.flags?.pushRelated && body.flags?.crossRelate && numericRelatedIds.length > 0) {
      await tsoftCrossRelateProduct(sfRow.store_domain, sfRow.api_version, token, externalId, "related");
      actionsApplied.push("İlişkili ürünler çapraz (karşılıklı) bağlandı");
    }

    if (body.flags?.pushFilters && Array.isArray(body.filterAssignments) && body.filterAssignments.length > 0) {
      let appliedFilterGroups = 0;
      for (const fa of body.filterAssignments) {
        if (!/^\d+$/.test(fa.groupId)) continue;
        const groupId = Number(fa.groupId);
        const numericOpts = fa.optionIds
          .filter((o: string) => /^\d+$/.test(o))
          .map((o: string) => Number(o));
        if (numericOpts.length === 0 && !fa.decimalValue) {
          await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "filterAssignment", {
            type: "remove",
            groupId,
          });
          appliedFilterGroups += 1;
          continue;
        }
        if (fa.inputType === "decimal" && fa.decimalValue) {
          await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "filterAssignment", {
            type: "add",
            groupId,
            decimalValue: Number(fa.decimalValue),
          });
          appliedFilterGroups += 1;
        } else if (fa.inputType === "single" && numericOpts[0] !== undefined) {
          await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "filterAssignment", {
            type: "add",
            groupId,
            single: numericOpts[0],
          });
          appliedFilterGroups += 1;
        } else if (numericOpts.length > 0) {
          await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "filterAssignment", {
            type: "add",
            groupId,
            multi: numericOpts,
          });
          appliedFilterGroups += 1;
        }
      }
      if (appliedFilterGroups > 0) {
        actionsApplied.push(`${appliedFilterGroups} filtre grubu gönderildi`);
      }
    }

    if (body.flags?.pushDealerPrice && /^\d+$/.test(catRow.dealer_group_code)) {
      const groupId = Number(catRow.dealer_group_code);
      await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "customerGroupVisibility", {
        customerGroupId: groupId,
        status: catRow.dealer_active === 1,
      });
      if (catRow.dealer_price_minor > 0) {
        await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "addSpecialPrice", {
          customerGroupId: groupId,
          specialPriceType: "direct_value_manual",
          specialPriceValue: Number((catRow.dealer_price_minor / 100).toFixed(2)),
        });
      }
      actionsApplied.push("Bayi fiyat & görünürlüğü gönderildi");
    }

    const result: StorefrontPushModelResult = {
      pushed: true,
      externalProductId: externalId,
      actionsApplied,
      message: `T-Soft (#${externalId}) güncellendi: ${actionsApplied.join(", ") || "Değişiklik yok"}.`,
    };
    return c.json({ ok: true, data: result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "T-Soft güncelleme hatası.";
    return c.json({ ok: false, error: { code: "TSOFT_PUSH_FAILED", message: msg, retryable: true } }, 502);
  }
});
