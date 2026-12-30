import { Hono } from "hono";
import {
  SaveStorefrontConnectionInputSchema,
  UpdateStorefrontRestV1InputSchema,
  type CatalogImageItem,
  type StorefrontAssignedFilter,
  type StorefrontConnectionSummary,
  type StorefrontCustomerGroup,
  type StorefrontLiveProductDetail,
  type StorefrontPullCategoriesResult,
  type StorefrontPullProductsResult,
  type StorefrontPushModelResult,
  type StorefrontPushStepResult,
  type StorefrontRepairVariantsResult,
  type VariantRepairApplyItemResult,
  type VariantRepairApprovalSnapshot,
  type VariantRepairChangeItem,
  type VariantRepairCheckType,
} from "@omni-commerce/shared-contracts";
import { createTsoftRestTokenContext, decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";
import {
  buildUniqueVariantMatches,
  findUniqueVariantInList,
  normalizeStoreDomain,
  planTsoftV3VariantRepairs,
  tsoftBatchProductAction,
  tsoftCrossRelateProduct,
  tsoftDeleteProductImage,
  tsoftFetchAllCategories,
  tsoftFetchFilterGroupsAndOptions,
  tsoftFetchProductDealerSpecialPrice,
  tsoftFetchProductDesiFromVariants,
  tsoftFetchProductFilters,
  tsoftFetchProductImages,
  tsoftFetchProductImagesDetailed,
  tsoftFetchProductRelateds,
  tsoftFetchProductsDealerSpecialPricesBatch,
  tsoftFetchProductsPage,
  tsoftFetchSingleProduct,
  tsoftFetchVariantsByProductId,
  tsoftFindProductByCode,
  tsoftFindProductBySlug,
  tsoftFindVariantByBarcode,
  tsoftFindVariantByCode,
  tsoftPatchProduct,
  verifyVariantCodeForSkuBackfill,
  tsoftPatchProductWithDiscountFallback,
  tsoftPatchVariant,
  tsoftRequestAccessToken,
  tsoftResolveProductCodesByIds,
  tsoftResolveReachableImageUrls,
  tsoftSearchProducts,
  tsoftSortProductImages,
  tsoftTestConnection,
  tsoftUploadProductImage,
  tsoftV3ApplyVariantRepairs,
  tsoftV3CreateVariants,
  tsoftV3RollbackVariantRepairs,
  type TsoftProductRecord,
  type TsoftV3PlannedVariantRepair,
} from "./tsoft-v3.js";
import {
  PARENT_DISCOUNT_STATE_BARCODE,
  buildParentPriceAndDiscountAttrs,
  buildVariantPricePatchAttrs,
  computeRemainingVariantDiscountTl,
  matchesPriorErpDiscount,
  nextConfirmedErpSaleTl,
  planInvalidVariantDiscountRepairs,
  pricesDifferAt4Decimals,
  type PlannedInvalidVariantDiscountRepair,
} from "./pricing-policy.js";
import {
  tsoftV1FetchProductExtras,
  tsoftV1FetchProductsDealerBatch,
  tsoftV1FindProductByCode,
  tsoftV1SyncProductCategories,
  tsoftV1SyncProductFilters,
  tsoftV1TestConnection,
  tsoftV1UpdateDealerVisibilityAndPrice,
  tsoftV1UpdateProductDetails,
  tsoftV1UpdateRelatedProducts,
  type TSoftV1BatchProductExtras,
  type TSoftV1ProductExtras,
} from "./tsoft-v1.js";
import {
  acquireVariantAddLock,
  computeModelPriceContext,
  deletePersistentSubproductAddState,
  ensureStorefrontProductLinksTable,
  ensureStorefrontSubproductAddStateTable,
  ensureVariantRepairSnapshotsTable,
  queryModelErpSkus,
  readPersistentSubproductAddState,
  releaseVariantAddLock,
  resolveVariantVatExcludedPrices,
  upsertPersistentSubproductAddState,
} from "./outbox-drainer.js";

function isPlaceholderImageUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("data:")) return false;
  return /no-?image|resim-?yok|gorsel-?yok|urun-gorseli|yakinda|hazirlaniyor|placeholder|\/default\.(jpg|jpeg|png|webp)/i.test(
    trimmed,
  );
}

function normalizeImageCompareKey(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("data:")) return "";
  try {
    const u = new URL(trimmed);
    const cleanPath = u.pathname
      .toLowerCase()
      .replace(/\/[kbot]\//g, "/")
      .replace(/\/+/g, "/");
    const lastSeg = cleanPath.split("/").filter(Boolean).pop() ?? "";
    return lastSeg || cleanPath;
  } catch {
    const noQuery = trimmed.split("?")[0]?.toLowerCase() ?? "";
    const lastSeg = noQuery.split("/").filter(Boolean).pop() ?? "";
    return lastSeg || noQuery;
  }
}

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
  readonly default_category_id?: string | null;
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
  readonly restV1Username?: string;
  readonly restV1Password?: string;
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
  let hasRestV1 = false;
  let restV1UsernameMasked: string | undefined;
  try {
    const creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, encryptionKey)) as StorefrontCredentials;
    clientIdMasked = maskClientId(creds.clientId);
    if (creds.restV1Username?.trim() && creds.restV1Password?.trim()) {
      hasRestV1 = true;
      restV1UsernameMasked = maskClientId(creds.restV1Username.trim());
    }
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
    hasRestV1,
    ...(restV1UsernameMasked ? { restV1UsernameMasked } : {}),
    customerGroups: groups,
    ...(defaultDealerGroupId ? { defaultDealerGroupId } : {}),
    ...(row.default_category_id?.trim() ? { defaultCategoryId: row.default_category_id.trim() } : {}),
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
  const restV1User = parsed.data.restV1Username?.trim() || undefined;
  const restV1Pass = parsed.data.restV1Password?.trim() || undefined;
  const credsPayload: StorefrontCredentials = {
    clientId: parsed.data.clientId.trim(),
    clientSecret: parsed.data.clientSecret.trim(),
    ...(restV1User && restV1Pass ? { restV1Username: restV1User, restV1Password: restV1Pass } : {}),
  };
  const encryptedCreds = await sealSecret(JSON.stringify(credsPayload), c.env.ENCRYPTION_KEY);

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

storefrontRoutes.patch("/:id/default-category", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as { defaultCategoryId?: unknown } | null;
  if (!body || typeof body.defaultCategoryId !== "string") {
    return c.json({ ok: false, error: { code: "INVALID_INPUT", message: "defaultCategoryId metin olmalıdır.", retryable: false } }, 422);
  }
  const nextCategoryId = body.defaultCategoryId.trim();
  if (nextCategoryId.length > 64) {
    return c.json({ ok: false, error: { code: "INVALID_INPUT", message: "Kategori kimliği en fazla 64 karakter olabilir.", retryable: false } }, 422);
  }
  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }
  if (nextCategoryId) {
    const cat = await c.env.DB.prepare(
      `SELECT category_id FROM catalog_categories WHERE tenant_id = ? AND connection_id = ? AND category_id = ? AND is_active = 1 LIMIT 1`,
    )
      .bind(tenantId, row.erp_connection_id, nextCategoryId)
      .first<{ category_id: string }>();
    if (!cat) {
      return c.json(
        {
          ok: false,
          error: {
            code: "CATEGORY_NOT_FOUND",
            message: "Kategori bulunamadı. Önce kategorileri çekin.",
            retryable: false,
          },
        },
        422,
      );
    }
  }
  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE storefront_connections SET default_category_id = ?, updated_at = ? WHERE tenant_id = ? AND id = ?`,
  )
    .bind(nextCategoryId, nowIso, tenantId, id)
    .run();
  const updated = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  const summary = updated ? await toStorefrontSummary(updated, c.env.ENCRYPTION_KEY) : null;
  return c.json({ ok: true, data: { storefront: summary } });
});

storefrontRoutes.patch("/:id/rest-v1", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = UpdateStorefrontRestV1InputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ ok: false, error: { code: "INVALID_INPUT", message: "REST v1 bilgileri geçersiz.", retryable: false } }, 422);
  }

  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  const user = parsed.data.restV1Username.trim();
  const pass = parsed.data.restV1Password.trim();
  if ((user && !pass) || (!user && pass)) {
    return c.json(
      { ok: false, error: { code: "INVALID_INPUT", message: "REST v1 için kullanıcı adı ve şifre birlikte girilmelidir (kaldırmak için ikisini de boş bırakın).", retryable: false } },
      422,
    );
  }

  if (user && pass) {
    try {
      const v1TokenCtx = createTsoftRestTokenContext({
        db: c.env.DB,
        tenantId,
        encryptionKey: c.env.ENCRYPTION_KEY,
      });
      await tsoftV1TestConnection(v1TokenCtx, row.store_domain, user, pass);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "REST v1 girişi doğrulanamadı.";
      return c.json({ ok: false, error: { code: "TSOFT_V1_AUTH_FAILED", message: msg, retryable: true } }, 502);
    }
  }

  let existingCreds: StorefrontCredentials;
  try {
    existingCreds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, c.env.ENCRYPTION_KEY)) as StorefrontCredentials;
  } catch {
    return c.json({ ok: false, error: { code: "CREDENTIAL_ERROR", message: "Mevcut şifreli bilgiler çözülemedi.", retryable: false } }, 500);
  }

  const nextCreds: StorefrontCredentials = {
    clientId: existingCreds.clientId,
    clientSecret: existingCreds.clientSecret,
    ...(user && pass ? { restV1Username: user, restV1Password: pass } : {}),
  };
  const encryptedCreds = await sealSecret(JSON.stringify(nextCreds), c.env.ENCRYPTION_KEY);
  const nowIso = new Date().toISOString();

  await c.env.DB.prepare(
    `UPDATE storefront_connections SET encrypted_credentials_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?`,
  )
    .bind(encryptedCreds, nowIso, tenantId, id)
    .run();

  const updated = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  const summary = updated ? await toStorefrontSummary(updated, c.env.ENCRYPTION_KEY) : null;
  const message = user && pass
    ? "T-Soft REST v1 webservis bağlantısı doğrulandı ve şifrelenerek kaydedildi. Artık tüm ek kategoriler canlı çekilecek."
    : "REST v1 bilgileri kaldırıldı. Mağaza saf Admin API v3 modunda çalışacak.";
  return c.json({ ok: true, data: { storefront: summary, message } });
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
    let restV1Suffix = "";
    try {
      const creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, c.env.ENCRYPTION_KEY)) as StorefrontCredentials;
      if (creds.restV1Username?.trim() && creds.restV1Password?.trim()) {
        try {
          const v1TokenCtx = createTsoftRestTokenContext({
            db: c.env.DB,
            tenantId,
            encryptionKey: c.env.ENCRYPTION_KEY,
          });
          await tsoftV1TestConnection(v1TokenCtx, row.store_domain, creds.restV1Username, creds.restV1Password);
          restV1Suffix = " · REST v1: Bağlı";
        } catch (v1Err) {
          const v1Msg = v1Err instanceof Error ? v1Err.message : "hatalı";
          restV1Suffix = ` · REST v1 Hatası: ${v1Msg}`;
        }
      }
    } catch {
      // ignore
    }
    const message = `T-Soft Admin API v3 bağlantısı başarılı (${result.totalProducts} ürün, ${result.customerGroups.length} müşteri grubu bulundu)${restV1Suffix}.`;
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
  const rawExternalParam = c.req.param("externalProductId").trim();
  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, row);
    let externalProductId = rawExternalParam;
    if (!externalProductId || externalProductId === "resolve") {
      const qConnId = c.req.query("connectionId")?.trim() || row.erp_connection_id;
      const qGroupKey = c.req.query("groupKey")?.trim() || "";
      const qProductCode = c.req.query("productCode")?.trim() || "";
      const qColorCode = c.req.query("colorCode")?.trim() || "";
      const discovered = await resolveOrDiscoverExternalProductId(
        c.env.DB,
        row,
        token,
        c.env.ENCRYPTION_KEY,
        tenantId,
        qConnId,
        qGroupKey,
        qProductCode,
        qColorCode,
        null,
      );
      if (!discovered) {
        return c.json(
          { ok: false, error: { code: "NOT_FOUND", message: "Ürün mağazada eşleştirilemedi.", retryable: false } },
          404,
        );
      }
      externalProductId = discovered;
    }
    const groupsMeta = parseCustomerGroupsBlob(row.customer_groups_json);
    const resolvedDealerGroup =
      groupsMeta.groups.find((g) => g.id === groupsMeta.defaultDealerGroupId) ??
      [...groupsMeta.groups]
        .filter((g) => g.name.toLocaleLowerCase("tr").includes("bayi"))
        .sort((a, b) => Number(b.id) - Number(a.id))[0];
    const resolvedDealerGroupId = groupsMeta.defaultDealerGroupId || resolvedDealerGroup?.id || "";
    const resolvedDealerGroupName = resolvedDealerGroup?.name || "";

    let restV1User = "";
    let restV1Pass = "";
    try {
      const creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, c.env.ENCRYPTION_KEY)) as StorefrontCredentials;
      if (creds.restV1Username?.trim() && creds.restV1Password?.trim()) {
        restV1User = creds.restV1Username.trim();
        restV1Pass = creds.restV1Password.trim();
      }
    } catch {
      // ignore
    }

    const [
      singleProduct,
      productImages,
      relatedProducts,
      filterGroups,
      variantDesi,
      dealerSpecial,
      localCatRow,
    ] = await Promise.all([
      tsoftFetchSingleProduct(row.store_domain, row.api_version, token, externalProductId).catch(() => null),
      tsoftFetchProductImages(row.store_domain, row.api_version, token, externalProductId),
      tsoftFetchProductRelateds(row.store_domain, row.api_version, token, externalProductId),
      tsoftFetchFilterGroupsAndOptions(row.store_domain, row.api_version, token),
      tsoftFetchProductDesiFromVariants(row.store_domain, row.api_version, token, externalProductId),
      tsoftFetchProductDealerSpecialPrice(
        row.store_domain,
        row.api_version,
        token,
        externalProductId,
        resolvedDealerGroupId,
      ),
      c.env.DB.prepare(
        `SELECT category_ids_json FROM catalog_models WHERE tenant_id = ? AND connection_id = ? AND external_product_id = ? LIMIT 1`,
      )
        .bind(tenantId, row.erp_connection_id, externalProductId)
        .first<{ category_ids_json: string }>(),
    ]);

    const rawMergedImages =
      productImages.length > 0 ? productImages : (singleProduct?.images ?? []);

    let cachedCategoryIds: string[] = [];
    try {
      const parsedCats = JSON.parse(localCatRow?.category_ids_json || "[]") as unknown[];
      cachedCategoryIds = parsedCats.map((x) => String(x).trim()).filter((x) => /^\d+$/.test(x));
    } catch {
      cachedCategoryIds = [];
    }

    const [assignedFilters, verifiedImages, restV1Extras] = await Promise.all([
      tsoftFetchProductFilters(
        row.store_domain,
        row.api_version,
        token,
        externalProductId,
        filterGroups,
      ),
      tsoftResolveReachableImageUrls(row.store_domain, rawMergedImages, singleProduct?.slug, singleProduct?.name),
      restV1User && restV1Pass
        ? tsoftV1FetchProductExtras(
            createTsoftRestTokenContext({ db: c.env.DB, tenantId, encryptionKey: c.env.ENCRYPTION_KEY }),
            row.store_domain,
            restV1User,
            restV1Pass,
            externalProductId,
            singleProduct?.productCode,
            resolvedDealerGroupId,
            resolvedDealerGroupName,
          )
        : Promise.resolve<TSoftV1ProductExtras>({ categoryIds: [] }),
    ]);

    const primaryCat = singleProduct?.categoryId || restV1Extras.primaryCategoryId || "";
    const mergedCategorySet = new Set<string>();
    if (primaryCat) mergedCategorySet.add(primaryCat);
    for (const cid of singleProduct?.categoryIds ?? []) mergedCategorySet.add(cid);
    for (const cid of restV1Extras.categoryIds) mergedCategorySet.add(cid);
    if (restV1Extras.categoryIds.length === 0 && cachedCategoryIds.length > 1 && cachedCategoryIds.length < 25) {
      for (const cid of cachedCategoryIds) mergedCategorySet.add(cid);
    }
    const mergedCategoryIds = Array.from(mergedCategorySet);
    const primaryCategoryId = primaryCat || mergedCategoryIds[0] || "";

    const resolvedDealerPrice = dealerSpecial.price ?? restV1Extras.dealerPrice;
    const resolvedDealerActive = dealerSpecial.active ?? restV1Extras.dealerActive;
    const cleanV1Images = (restV1Extras.images ?? []).filter((img) => !isPlaceholderImageUrl(img.url));
    const cleanV3Images = verifiedImages.filter((img) => Boolean(img.url) && !isPlaceholderImageUrl(img.url));
    const v3NumericCandidates = rawMergedImages.filter((v3Img) => /^\d+$/.test(v3Img.id));
    const usedV3Ids = new Set<string>();
    const finalImages: CatalogImageItem[] =
      cleanV1Images.length > 0
        ? cleanV1Images.map((img, idx) => {
            const key = normalizeImageCompareKey(img.url);
            let matchedId: string | undefined;
            if (key) {
              const byKey = v3NumericCandidates.find(
                (cImg) => !usedV3Ids.has(cImg.id) && normalizeImageCompareKey(cImg.url) === key,
              );
              if (byKey) matchedId = byKey.id;
            }
            if (!matchedId && v3NumericCandidates.length === cleanV1Images.length) {
              const byIdx = v3NumericCandidates[idx];
              if (byIdx && !usedV3Ids.has(byIdx.id)) matchedId = byIdx.id;
            }
            if (!matchedId) {
              const nextUnused = v3NumericCandidates.find((cImg) => !usedV3Ids.has(cImg.id) && !cImg.url);
              if (nextUnused) matchedId = nextUnused.id;
            }
            if (matchedId) usedV3Ids.add(matchedId);
            return { ...img, id: matchedId ?? img.id };
          })
        : cleanV3Images;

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
      images: finalImages,
      relatedProducts,
      filterGroups,
      assignedFilters,
      ...(resolvedDealerPrice !== undefined ? { dealerPrice: resolvedDealerPrice } : {}),
      ...(resolvedDealerActive !== undefined ? { dealerActive: resolvedDealerActive } : {}),
      ...(resolvedDealerPrice === undefined && resolvedDealerActive === undefined && restV1Extras.dealerDebug
        ? { dealerDebug: restV1Extras.dealerDebug }
        : {}),
    };

    const shouldHealCategories = mergedCategoryIds.length > 0;
    const hasLiveDealerPrice = resolvedDealerPrice !== undefined;
    const hasLiveDealerActive = resolvedDealerActive !== undefined;
    const serializedFinalImages = JSON.stringify(finalImages);
    if (
      finalImages.length > 0 ||
      detail.name ||
      detail.descriptionHtml ||
      detail.desi > 0 ||
      detail.slug ||
      detail.seoTitle ||
      detail.seoDescription ||
      shouldHealCategories ||
      hasLiveDealerPrice ||
      hasLiveDealerActive
    ) {
      await c.env.DB.prepare(
        `UPDATE catalog_models
         SET custom_title = CASE WHEN (custom_title IS NULL OR custom_title = '') AND ? != '' THEN ? ELSE custom_title END,
             description_html = CASE WHEN ? != '' THEN ? ELSE description_html END,
             images_json = CASE WHEN ? != '[]' THEN ? ELSE images_json END,
             desi = CASE WHEN ? > 0 THEN ? ELSE desi END,
             category_ids_json = CASE WHEN ? != '[]' THEN ? ELSE category_ids_json END,
             primary_category_id = CASE WHEN ? != '' THEN ? ELSE primary_category_id END,
             seo_title = CASE WHEN (seo_title IS NULL OR seo_title = '') AND ? != '' THEN ? ELSE seo_title END,
             seo_description = CASE WHEN (seo_description IS NULL OR seo_description = '') AND ? != '' THEN ? ELSE seo_description END,
             seo_slug = CASE WHEN ? != '' THEN ? ELSE seo_slug END,
             external_product_code = CASE WHEN (external_product_code IS NULL OR external_product_code = '') AND ? != '' THEN ? ELSE external_product_code END,
             dealer_price_minor = CASE WHEN ? = 1 AND ? > 0 AND dealer_price_minor = 0 THEN ? ELSE dealer_price_minor END,
             dealer_active = CASE WHEN ? = 1 THEN ? ELSE dealer_active END,
             updated_at = ?
         WHERE tenant_id = ? AND connection_id = ? AND external_product_id = ?`,
      )
        .bind(
          detail.name,
          detail.name,
          detail.descriptionHtml,
          detail.descriptionHtml,
          serializedFinalImages,
          serializedFinalImages,
          detail.desi,
          detail.desi,
          shouldHealCategories ? JSON.stringify(mergedCategoryIds) : "[]",
          shouldHealCategories ? JSON.stringify(mergedCategoryIds) : "[]",
          primaryCategoryId,
          primaryCategoryId,
          detail.seoTitle,
          detail.seoTitle,
          detail.seoDescription,
          detail.seoDescription,
          detail.slug,
          detail.slug,
          detail.productCode,
          detail.productCode,
          hasLiveDealerPrice ? 1 : 0,
          hasLiveDealerPrice ? Math.round((resolvedDealerPrice ?? 0) * 100) : 0,
          hasLiveDealerPrice ? Math.round((resolvedDealerPrice ?? 0) * 100) : 0,
          hasLiveDealerActive ? 1 : 0,
          resolvedDealerActive ? 1 : 0,
          new Date().toISOString(),
          tenantId,
          row.erp_connection_id,
          externalProductId,
        )
        .run()
        .catch(() => null);
    }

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

    if (categories.length > 0) {
      await c.env.DB.prepare(`DELETE FROM catalog_categories WHERE tenant_id = ? AND connection_id = ?`)
        .bind(tenantId, row.erp_connection_id)
        .run();
    }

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
  const maxPages = Math.min(4, Math.max(1, Number(body.maxPages ?? 4) || 4));

  const row = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!row) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, row);

    const groupsMeta = parseCustomerGroupsBlob(row.customer_groups_json);
    const resolvedDealerGroup =
      groupsMeta.groups.find((g) => g.id === groupsMeta.defaultDealerGroupId) ??
      [...groupsMeta.groups]
        .filter((g) => g.name.toLocaleLowerCase("tr").includes("bayi"))
        .sort((a, b) => Number(b.id) - Number(a.id))[0];
    const resolvedDealerGroupId = groupsMeta.defaultDealerGroupId || resolvedDealerGroup?.id || "";
    const resolvedDealerGroupName = resolvedDealerGroup?.name || "";

    let restV1User = "";
    let restV1Pass = "";
    try {
      const creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, c.env.ENCRYPTION_KEY)) as StorefrontCredentials;
      if (creds.restV1Username?.trim() && creds.restV1Password?.trim()) {
        restV1User = creds.restV1Username.trim();
        restV1Pass = creds.restV1Password.trim();
      }
    } catch {
      // ignore
    }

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
    let lastPageProcessed = startPage;
    let totalPages = startPage;
    let totalStoreProducts = 0;
    let fetchedProducts = 0;
    let matchedModels = 0;
    let updatedModels = 0;
    const nowIso = new Date().toISOString();
    const pendingStatements: D1PreparedStatement[] = [];
    const batchMatchedPairs: Array<{ prod: TsoftProductRecord; matched: ErpModelRef }> = [];

    for (let step = 0; step < maxPages; step += 1) {
      const pageRes = await tsoftFetchProductsPage(row.store_domain, row.api_version, token, currentPage, 50);
      lastPageProcessed = currentPage;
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
          const dashIdx = pCodeUp.lastIndexOf("-");
          const explicitColorSuffix = dashIdx > 0 ? pCodeUp.slice(dashIdx + 1).trim() : "";
          const baseCandidate = cCodeUp || (dashIdx > 0 ? pCodeUp.slice(0, dashIdx).trim() : pCodeUp);
          const candidates = baseCandidate ? byProductCodeList.get(baseCandidate) : undefined;
          if (candidates && candidates.length === 1) {
            const onlyCand = candidates[0]!;
            const candColorUp = onlyCand.colorCode.trim().toUpperCase();
            // Do not collide two different explicit color suffixes (e.g. MODEL-89 vs MODEL-81)
            if (!explicitColorSuffix || !candColorUp || candColorUp === "STD" || candColorUp === explicitColorSuffix) {
              matched = onlyCand;
            }
          } else if (candidates && candidates.length > 1) {
            const nameNorm = normalizeMatchText(`${prod.name} ${prod.productCode}`);
            matched = candidates.find((cand) => {
              const candColorUp = cand.colorCode.trim().toUpperCase();
              if (explicitColorSuffix && candColorUp && candColorUp !== "STD" && candColorUp !== explicitColorSuffix) {
                return false;
              }
              return cand.colorNorm.length >= 2 && nameNorm.includes(cand.colorNorm);
            });
          }
        }

        if (!matched) continue;
        batchMatchedPairs.push({ prod, matched });
      }

      if (currentPage >= totalPages) break;
      currentPage += 1;
    }

    const batchProductIds = batchMatchedPairs.map((p) => p.prod.id);
    const withTimeout = <T,>(promise: Promise<T>, fallback: T, ms: number): Promise<T> =>
      Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

    const v1BatchMap =
      restV1User && restV1Pass && batchProductIds.length > 0
        ? await withTimeout(
            tsoftV1FetchProductsDealerBatch(
              createTsoftRestTokenContext({ db: c.env.DB, tenantId, encryptionKey: c.env.ENCRYPTION_KEY }),
              row.store_domain,
              restV1User,
              restV1Pass,
              batchProductIds,
              resolvedDealerGroupId,
              resolvedDealerGroupName,
            ),
            new Map<string, TSoftV1BatchProductExtras>(),
            6000,
          )
        : new Map<string, TSoftV1BatchProductExtras>();

    const v3SpecialMap =
      !(restV1User && restV1Pass) && resolvedDealerGroupId && batchProductIds.length > 0
        ? await withTimeout(
            tsoftFetchProductsDealerSpecialPricesBatch(
              row.store_domain,
              row.api_version,
              token,
              batchProductIds,
              resolvedDealerGroupId,
            ),
            new Map<string, { price?: number; active?: boolean }>(),
            4000,
          )
        : new Map<string, { price?: number; active?: boolean }>();

    for (const { prod, matched } of batchMatchedPairs) {
      matchedModels += 1;

      const v1Entry = v1BatchMap.get(prod.id);
      const v3Special = v3SpecialMap.get(prod.id);
      const resolvedDealerActive = v3Special?.active ?? v1Entry?.dealerActive;
      const resolvedDealerPrice = v3Special?.price ?? v1Entry?.dealerPrice;
      const hasDealerActive = resolvedDealerActive !== undefined;
      const hasDealerPrice = resolvedDealerPrice !== undefined && resolvedDealerPrice > 0;
      const dealerPriceMinor = hasDealerPrice ? Math.round(resolvedDealerPrice * 100) : 0;
      const cleanV1Images = (v1Entry?.images ?? []).filter((img) => !isPlaceholderImageUrl(img.url));
      const cleanV3Images = prod.images.filter((img) => Boolean(img.url) && !isPlaceholderImageUrl(img.url));
      const mergedImages = cleanV1Images.length > 0 ? cleanV1Images : cleanV3Images;

      const catIds = prod.categoryId ? [prod.categoryId] : [];
      pendingStatements.push(
        c.env.DB.prepare(
          `INSERT INTO catalog_models (
             tenant_id, connection_id, group_key, product_code, color_code,
             custom_title, description_html, is_published, dealer_active, dealer_price_minor, images_json,
             category_ids_json, primary_category_id, seo_title, seo_description, seo_slug,
             related_codes_json, external_product_id, external_product_code, external_synced_at,
             updated_by, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'tsoft_v3', ?)
           ON CONFLICT(tenant_id, connection_id, group_key) DO UPDATE SET
             custom_title = CASE WHEN excluded.custom_title != '' THEN excluded.custom_title ELSE catalog_models.custom_title END,
             description_html = CASE WHEN excluded.description_html != '' THEN excluded.description_html ELSE catalog_models.description_html END,
             is_published = excluded.is_published,
             dealer_active = CASE WHEN ? = 1 THEN excluded.dealer_active ELSE catalog_models.dealer_active END,
             dealer_price_minor = CASE WHEN ? = 1 AND catalog_models.dealer_price_minor = 0 THEN excluded.dealer_price_minor ELSE catalog_models.dealer_price_minor END,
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
          hasDealerActive && resolvedDealerActive ? 1 : 0,
          dealerPriceMinor,
          JSON.stringify(mergedImages),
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
          hasDealerActive ? 1 : 0,
          hasDealerPrice ? 1 : 0,
        ),
      );
      updatedModels += 1;
    }

    const batchChunk = 30;
    for (let i = 0; i < pendingStatements.length; i += batchChunk) {
      await c.env.DB.batch(pendingStatements.slice(i, i + batchChunk));
    }

    const hasMore = lastPageProcessed < totalPages;
    const message = `Sayfa ${startPage}-${lastPageProcessed}/${totalPages}: ${fetchedProducts} T-Soft ürünü okundu, ${matchedModels} ERP modeli eşleşip güncellendi.`;
    await c.env.DB.prepare(
      `UPDATE storefront_connections SET last_sync_at = ?, last_sync_status = 'ok', last_sync_message = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ?`,
    )
      .bind(nowIso, message, nowIso, tenantId, id)
      .run();

    const data: StorefrontPullProductsResult = {
      startPage,
      lastPageProcessed,
      totalPages,
      totalStoreProducts,
      fetchedProducts,
      matchedModels,
      updatedModels,
      hasMore,
      nextPage: lastPageProcessed + 1,
      message,
    };
    return c.json({ ok: true, data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "T-Soft ürünleri çekilemedi.";
    return c.json({ ok: false, error: { code: "TSOFT_PULL_PRODS_FAILED", message: msg, retryable: true } }, 502);
  }
});

/**
 * Resolves the T-Soft external_product_id for a model from D1 (including legacy group_key forms
 * and product_code+color_code), and if still missing, looks up the model's variant barcodes live
 * on T-Soft v3 and caches the discovered external_product_id back into catalog_models.
 */
async function resolveOrDiscoverExternalProductId(
  db: D1Database,
  sfRow: StorefrontDbRow,
  token: string,
  encryptionKey: string,
  tenantId: string,
  connectionId: string,
  groupKey: string,
  productCode: string,
  colorCode: string,
  existingExternalId?: string | null,
): Promise<string | null> {
  const altGroupKey = groupKey.includes("::") ? groupKey.replace("::", "__") : groupKey.replace("__", "::");
  const stdLegacyKey = productCode ? `${productCode}__STD` : altGroupKey;

  await ensureStorefrontProductLinksTable(db);
  const sfLink = await db
    .prepare(
      `SELECT external_product_id FROM storefront_product_links
       WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND group_key IN (?, ?)
       LIMIT 1`,
    )
    .bind(tenantId, connectionId, sfRow.id, groupKey, altGroupKey)
    .first<{ external_product_id: string }>()
    .catch(() => null);
  if (sfLink?.external_product_id?.trim()) {
    return sfLink.external_product_id.trim();
  }

  const sfCountRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM storefront_connections
       WHERE tenant_id = ? AND erp_connection_id = ? AND is_enabled = 1`,
    )
    .bind(tenantId, connectionId)
    .first<{ cnt: number }>()
    .catch(() => ({ cnt: 1 }));
  const isSingleStorefront = Number(sfCountRow?.cnt ?? 1) <= 1;

  const existing = (existingExternalId ?? "").trim();
  if (existing && isSingleStorefront) return existing;

  const persistDiscovered = async (foundId: string, foundCode?: string): Promise<string> => {
    const nowIso = new Date().toISOString();
    const cleanCode = (foundCode ?? "").trim();
    await db
      .prepare(
        `INSERT INTO storefront_product_links (
           tenant_id, connection_id, storefront_id, group_key, external_product_id, external_product_code, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, connection_id, storefront_id, group_key) DO UPDATE SET
           external_product_id = excluded.external_product_id,
           external_product_code = CASE
             WHEN storefront_product_links.external_product_id != excluded.external_product_id THEN excluded.external_product_code
             WHEN excluded.external_product_code != '' THEN excluded.external_product_code
             ELSE storefront_product_links.external_product_code
           END,
           updated_at = excluded.updated_at`,
      )
      .bind(tenantId, connectionId, sfRow.id, groupKey, foundId, cleanCode, nowIso)
      .run()
      .catch(() => null);
    if (isSingleStorefront) {
      const upd = await db
        .prepare(
          `UPDATE catalog_models
           SET external_product_id = ?,
               external_product_code = CASE WHEN ? != '' THEN ? ELSE external_product_code END,
               external_synced_at = ?,
               updated_at = ?
           WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?)`,
        )
        .bind(foundId, cleanCode, cleanCode, nowIso, nowIso, tenantId, connectionId, groupKey, altGroupKey)
        .run()
        .catch(() => null);
      if (!upd || (upd.meta?.changes ?? 0) === 0) {
        await db
          .prepare(
            `INSERT INTO catalog_models (
               tenant_id, connection_id, group_key, product_code, color_code,
               external_product_id, external_product_code, external_synced_at, updated_by, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'tsoft_live_link', ?)
             ON CONFLICT(tenant_id, connection_id, group_key) DO UPDATE SET
               external_product_id = excluded.external_product_id,
               external_product_code = CASE WHEN excluded.external_product_code != '' THEN excluded.external_product_code ELSE catalog_models.external_product_code END,
               external_synced_at = excluded.external_synced_at,
               updated_at = excluded.updated_at`,
          )
          .bind(tenantId, connectionId, groupKey, productCode, colorCode, foundId, cleanCode, nowIso, nowIso)
          .run()
          .catch(() => null);
      }
    }
    return foundId;
  };

  if (productCode) {
    // 1) Check D1 catalog_models ONLY in single-storefront setups (multi-storefront uses storefront_product_links above)
    if (isSingleStorefront) {
      const hasSpecificColor = Boolean(colorCode && colorCode.toUpperCase() !== "STD");
      const linked = await db
        .prepare(
          `SELECT external_product_id, external_product_code FROM catalog_models
           WHERE tenant_id = ? AND connection_id = ?
             AND (
               group_key IN (?, ?)
               OR (
                 product_code = ?
                 AND (
                   (? = 1 AND UPPER(color_code) = UPPER(?))
                   OR (? = 0 AND (group_key = ? OR color_code = '' OR UPPER(color_code) = 'STD'))
                 )
               )
             )
             AND external_product_id IS NOT NULL AND external_product_id != ''
           ORDER BY CASE WHEN group_key = ? THEN 0 WHEN UPPER(color_code) = UPPER(?) THEN 1 ELSE 2 END
           LIMIT 1`,
        )
        .bind(
          tenantId,
          connectionId,
          groupKey,
          altGroupKey,
          productCode,
          hasSpecificColor ? 1 : 0,
          colorCode,
          hasSpecificColor ? 1 : 0,
          stdLegacyKey,
          groupKey,
          colorCode,
        )
        .first<{ external_product_id: string | null; external_product_code: string | null }>()
        .catch(() => null);
      if (linked?.external_product_id?.trim()) {
        return persistDiscovered(linked.external_product_id.trim(), linked.external_product_code ?? undefined);
      }
    }

    // 2) Live T-Soft v3 product lookup by Webservis Kodu (productCode-colorCode)
    if (token) {
      const byCodeV3 = await tsoftFindProductByCode(
        sfRow.store_domain,
        sfRow.api_version,
        token,
        productCode,
        colorCode,
      ).catch(() => null);
      if (byCodeV3?.id) {
        return persistDiscovered(byCodeV3.id, byCodeV3.productCode);
      }
    }

    // 3) Live T-Soft REST v1 product lookup by ProductCode (works for passive products too)
    try {
      const rawCreds = await unsealSecret(sfRow.encrypted_credentials_json, encryptionKey);
      const parsedCreds = JSON.parse(rawCreds) as StorefrontCredentials;
      const v1User = parsedCreds.restV1Username?.trim() ?? "";
      const v1Pass = parsedCreds.restV1Password?.trim() ?? "";
      if (v1User && v1Pass) {
        const v1TokenCtx = createTsoftRestTokenContext({ db, tenantId, encryptionKey });
        const byCodeV1 = await tsoftV1FindProductByCode(
          v1TokenCtx,
          sfRow.store_domain,
          v1User,
          v1Pass,
          productCode,
          colorCode,
        ).catch(() => null);
        if (byCodeV1?.id) {
          return persistDiscovered(byCodeV1.id, byCodeV1.productCode);
        }
      }
    } catch {
      // Ignore REST v1 credential error
    }

    // 4) Fallback: Live T-Soft v3 variant lookup by ERP barcodes
    if (token) {
      const skuRes = await db
        .prepare(
          `SELECT barcode FROM erp_sku_state
           WHERE tenant_id = ? AND connection_id = ? AND product_code = ?
             AND (? = '' OR UPPER(color_code) = UPPER(?) OR UPPER(color_name) = UPPER(?))
           ORDER BY stock_quantity DESC
           LIMIT 4`,
        )
        .bind(tenantId, connectionId, productCode, colorCode, colorCode, colorCode)
        .all<{ barcode: string }>()
        .catch(() => ({ results: [] as { barcode: string }[] }));

      for (const sku of skuRes.results) {
        const bc = sku.barcode?.trim();
        if (!bc) continue;
        const variant = await tsoftFindVariantByBarcode(sfRow.store_domain, sfRow.api_version, token, bc).catch(
          () => null,
        );
        if (variant?.productId) {
          return persistDiscovered(variant.productId);
        }
      }
    }
  }

  return null;
}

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
      pushImages?: boolean;
      pushCategories?: boolean;
      pushStockPrices?: boolean;
      pushDealerPrice?: boolean;
      pushRelated?: boolean;
      crossRelate?: boolean;
      pushFilters?: boolean;
    };
    filterAssignments?: readonly (StorefrontAssignedFilter & { inputType?: "multi" | "single" | "decimal" })[];
    images?: readonly CatalogImageItem[];
  } | null;

  if (!body?.connectionId || !body.groupKey) {
    return c.json({ ok: false, error: { code: "INVALID_PAYLOAD", message: "connectionId ve groupKey gerekli.", retryable: false } }, 400);
  }

  const altGroupKey = body.groupKey.includes("::")
    ? body.groupKey.replace("::", "__")
    : body.groupKey.replace("__", "::");
  const [parsedProdCode, parsedColorCode] = body.groupKey.includes("::")
    ? body.groupKey.split("::")
    : body.groupKey.split("__");
  const stdLegacyKey = parsedProdCode ? `${parsedProdCode}__STD` : altGroupKey;

  const [sfRow, catRow] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .bind(tenantId, id)
      .first<StorefrontDbRow>(),
    c.env.DB.prepare(
      `SELECT * FROM catalog_models
       WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?, ?)
       ORDER BY CASE WHEN external_product_id IS NOT NULL AND external_product_id != '' THEN 0 ELSE 1 END,
                CASE WHEN group_key = ? THEN 0 WHEN group_key = ? THEN 1 ELSE 2 END
       LIMIT 1`,
    )
      .bind(tenantId, body.connectionId, body.groupKey, altGroupKey, stdLegacyKey, body.groupKey, altGroupKey)
      .first<{
        custom_title: string;
        description_html: string;
        desi: number;
        is_published: number;
        dealer_active: number;
        dealer_group_code: string;
        dealer_price_minor: number;
        images_json?: string;
        category_ids_json: string;
        primary_category_id: string;
        seo_title: string;
        seo_description: string;
        seo_slug: string;
        related_codes_json: string;
        external_product_id?: string;
        external_product_code?: string;
      }>(),
  ]);

  if (!sfRow) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
    const externalId = await resolveOrDiscoverExternalProductId(
      c.env.DB,
      sfRow,
      token,
      c.env.ENCRYPTION_KEY,
      tenantId,
      body.connectionId,
      body.groupKey,
      parsedProdCode ?? "",
      parsedColorCode ?? "",
      catRow?.external_product_id,
    );
    if (!catRow || !externalId) {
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
    const actionsApplied: string[] = [];
    const errors: string[] = [];
    let resolvedV1ProductCode: string | undefined;

    let tsoftProductStep: StorefrontPushStepResult | null = null;
    let tsoftDescriptionStep: StorefrontPushStepResult | null = null;
    let tsoftCategoriesStep: StorefrontPushStepResult | null = null;
    let tsoftRelatedStep: StorefrontPushStepResult | null = null;
    let tsoftFiltersStep: StorefrontPushStepResult | null = null;
    let tsoftDealerPriceStep: StorefrontPushStepResult | null = null;
    let tsoftImagesStep: StorefrontPushStepResult | null = null;

    let restV1User = "";
    let restV1Pass = "";
    try {
      const rawCreds = await unsealSecret(sfRow.encrypted_credentials_json, c.env.ENCRYPTION_KEY);
      const parsedCreds = JSON.parse(rawCreds) as StorefrontCredentials;
      restV1User = parsedCreds.restV1Username?.trim() ?? "";
      restV1Pass = parsedCreds.restV1Password?.trim() ?? "";
    } catch {
      // Ignore credential parse error
    }

    let parsedCatIds: string[] = [];
    try {
      parsedCatIds = JSON.parse(catRow.category_ids_json || "[]") as string[];
    } catch {
      parsedCatIds = [];
    }
    const cleanCatIds = parsedCatIds.map((cid) => String(cid).trim()).filter((cid) => /^\d+$/.test(cid));
    const rawPrimaryCatId = (catRow.primary_category_id || "").trim();
    const effectivePrimaryCategoryId =
      cleanCatIds.length > 0
        ? (cleanCatIds.includes(rawPrimaryCatId) ? rawPrimaryCatId : (cleanCatIds[0] ?? ""))
        : (/^\d+$/.test(rawPrimaryCatId) ? rawPrimaryCatId : "");
    if (effectivePrimaryCategoryId && effectivePrimaryCategoryId !== rawPrimaryCatId) {
      await c.env.DB.prepare(
        `UPDATE catalog_models SET primary_category_id = ?, updated_at = ?
         WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?)`,
      )
        .bind(effectivePrimaryCategoryId, new Date().toISOString(), tenantId, body.connectionId, body.groupKey, altGroupKey)
        .run()
        .catch(() => null);
    }

    const patchAttrs: Record<string, unknown> = {};
    if (catRow.custom_title) patchAttrs.name = catRow.custom_title;
    if (catRow.seo_title) patchAttrs.seoTitle = catRow.seo_title;
    if (catRow.seo_description) patchAttrs.seoDescription = catRow.seo_description;
    if (catRow.seo_slug) patchAttrs.slug = catRow.seo_slug;
    const wantsDeactivate = body.flags?.pushActive === true && catRow.is_published !== 1;
    const wantsActivate = body.flags?.pushActive === true && catRow.is_published === 1;
    // Deactivation (visibility=0) runs independently of stock/variant sync; activation (visibility=1) waits until stock & price are verified
    const deferActivationUntilStockVerified = wantsActivate && body.flags?.pushStockPrices === true;
    if (wantsDeactivate || (wantsActivate && !deferActivationUntilStockVerified)) {
      patchAttrs.visibility = catRow.is_published === 1 ? 1 : 0;
    }
    if (body.flags?.pushCategories && effectivePrimaryCategoryId && /^\d+$/.test(effectivePrimaryCategoryId)) {
      patchAttrs.categoryId = Number(effectivePrimaryCategoryId);
    }

    const orderedRelatedIds: number[] = [];
    const nonSelfRelatedIds: number[] = [];
    let relatedIncludesSelf = false;
    const selfNum = Number(externalId);
    if (body.flags?.pushRelated) {
      let rawIds: string[] = [];
      try {
        rawIds = JSON.parse(catRow.related_codes_json || "[]") as string[];
      } catch {
        rawIds = [];
      }
      const seen = new Set<number>();
      for (const r of rawIds) {
        const s = String(r).trim();
        if (!/^\d+$/.test(s)) continue;
        const n = Number(s);
        if (seen.has(n)) continue;
        seen.add(n);
        orderedRelatedIds.push(n);
        if (n === selfNum) {
          relatedIncludesSelf = true;
        } else {
          nonSelfRelatedIds.push(n);
        }
      }
      // T-Soft Admin API v3 returns HTTP 422 if a product's own ID is in relatedProductIds.
      // When the list includes self and REST v1 credentials are available, Step 4 writes RelatedProductsBlock1 via REST v1.
      if (!relatedIncludesSelf || !(restV1User && restV1Pass)) {
        patchAttrs.relatedProductIds = nonSelfRelatedIds;
      }
    }

    // Verify target product identity BEFORE any write when stock/price sync is requested (prevents writing to stale/mismatched product links)
    type ManualErpSkuRow = {
      barcode: string;
      color_name: string;
      color_code: string;
      size_name: string;
      size_code: string;
      stock_quantity: number;
      site_list_minor: number;
      site_sale_minor: number;
      vat_rate_bps: number;
    };
    let preloadedErpSkus: ManualErpSkuRow[] = [];
    let preloadedLiveVariants: Awaited<ReturnType<typeof tsoftFetchVariantsByProductId>> | null = null;
    let preloadedMatch: ReturnType<typeof buildUniqueVariantMatches<ManualErpSkuRow>> | null = null;
    let variantFetchError = "";
    if (body.flags?.pushStockPrices) {
      try {
        const [skuRows, liveVariants] = await Promise.all([
          queryModelErpSkus(c.env.DB, tenantId, body.connectionId, body.groupKey),
          tsoftFetchVariantsByProductId(sfRow.store_domain, sfRow.api_version, token, externalId),
        ]);
        preloadedErpSkus = skuRows;
        preloadedLiveVariants = liveVariants;
        const skuByKey = new Map(preloadedErpSkus.map((s) => [s.barcode.trim().toUpperCase(), s]));
        preloadedMatch = buildUniqueVariantMatches(liveVariants, skuByKey);
        if (preloadedErpSkus.length > 0 && liveVariants.length > 0 && preloadedMatch.matchedByVariantId.size === 0) {
          return c.json(
            {
              ok: false,
              error: {
                code: "STALE_STOREFRONT_LINK",
                message: `Hedef mağazadaki ürün (${externalId}) bu ERP modelinin hiçbir bedeniyle eşleşmedi. Eski bağlantı nedeniyle yazma işlemi durduruldu.`,
                retryable: false,
              },
            },
            422,
          );
        }
      } catch (fetchErr) {
        // Do not block deactivation (visibility=0) when variant fetch fails; skip stock/price sync and hold activation
        variantFetchError = fetchErr instanceof Error ? fetchErr.message : "Varyant listesi okunamadı";
        errors.push(`Varyantlar: ${variantFetchError}`);
        if (deferActivationUntilStockVerified) {
          errors.push("Satışa açma işlemi stok ve fiyat doğrulanamadığı için bekletildi.");
        }
      }
    }

    // Note: when pushStockPrices is enabled, parent stock & prices are written at the end of Step 1b
    // after verifying live variants and any newly added sizes so parent stock never includes unadded sizes.

    const pushedRelatedViaV3 = body.flags?.pushRelated === true && patchAttrs.relatedProductIds !== undefined;

    // 1. T-Soft v3 core product PATCH (name, SEO, slug, visibility, primaryCategory, relatedProductIds, stock/prices)
    if (Object.keys(patchAttrs).length > 0) {
      try {
        await tsoftPatchProduct(sfRow.store_domain, sfRow.api_version, token, externalId, patchAttrs);
        const msg = pushedRelatedViaV3
          ? "Ürün bilgileri, SEO & ilişkili ürünler güncellendi"
          : "Ürün bilgileri, SEO & durum güncellendi";
        actionsApplied.push(msg);
        tsoftProductStep = { ok: true, message: msg, response: { externalProductId: externalId, sentFields: Object.keys(patchAttrs) } };
        if (pushedRelatedViaV3) {
          tsoftRelatedStep = {
            ok: true,
            message: relatedIncludesSelf
              ? `${nonSelfRelatedIds.length} ilişkili ürün v3 ile güncellendi (ana ürünün eklenmesi için REST v1 bilgileri gerekir)`
              : `${nonSelfRelatedIds.length} ilişkili ürün güncellendi`,
            response: { relatedProductIds: nonSelfRelatedIds },
          };
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Ürün PATCH hatası";
        errors.push(`Ürün Bilgileri: ${errMsg}`);
        tsoftProductStep = { ok: false, error: errMsg, response: { sentFields: Object.keys(patchAttrs) } };
        if (pushedRelatedViaV3) {
          tsoftRelatedStep = { ok: false, error: errMsg };
        }
      }
    }

    // 1b. When pushStockPrices is enabled, sync ALL live variants' VAT-excluded price & stock (including 0-stock sizes) + add missing ERP sizes
    if (body.flags?.pushStockPrices && preloadedLiveVariants && preloadedMatch) {
      try {
        const erpSkus = preloadedErpSkus;
        const liveVariants = preloadedLiveVariants;
        const modelCtx = computeModelPriceContext(erpSkus);
        const { modelListTl, modelSaleTl } = modelCtx;

        const { matchedByVariantId, conflictedVariantIds } = preloadedMatch;
        const liveKeySet = new Set<string>();
        const existingSubCodes = new Set<string>();
        const confirmedStockByVariantId = new Map<string, number>();
        let updatedVariants = 0;
        let unmatchedPriceOnly = 0;
        let conflictedSkipped = 0;
        let variantErrors = 0;
        let firstVariantErr = "";
        await ensureStorefrontSubproductAddStateTable(c.env.DB);
        const priorParentState = await readPersistentSubproductAddState(c.env.DB, {
          tenantId,
          connectionId: body.connectionId,
          storefrontId: sfRow.id,
          externalProductId: externalId,
          barcode: PARENT_DISCOUNT_STATE_BARCODE,
        }).catch(() => null);
        const priorParentErpDiscountTl = priorParentState?.confirmedSaleTl ?? null;
        const hadPriorParentErpDiscount = Boolean(priorParentErpDiscountTl !== null && priorParentErpDiscountTl > 0);
        const finalVariantsForParent: Array<{
          readonly stock: number;
          readonly salePrice: number | null;
          readonly salePriceDiscount: number | null;
        }> = [];

        for (const lv of liveVariants) {
          for (const rawKey of [lv.barcode, lv.sku, lv.variantCode, lv.code]) {
            const k = rawKey.trim().toUpperCase();
            if (k) liveKeySet.add(k);
          }
          if (lv.sku) existingSubCodes.add(lv.sku.toUpperCase());
          if (lv.code) existingSubCodes.add(lv.code.toUpperCase());
          if (conflictedVariantIds.has(lv.id)) {
            conflictedSkipped += 1;
            finalVariantsForParent.push({ stock: lv.stock, salePrice: lv.salePrice, salePriceDiscount: lv.salePriceDiscount });
            continue;
          }
          const sku = matchedByVariantId.get(lv.id);
          const resolvedV = resolveVariantVatExcludedPrices(sku, modelCtx);
          const { listTl, saleTl } = resolvedV;
          const skuBcUpper = sku?.barcode.trim().toUpperCase() ?? "";
          const priorVState = skuBcUpper
            ? await readPersistentSubproductAddState(c.env.DB, {
                tenantId,
                connectionId: body.connectionId,
                storefrontId: sfRow.id,
                externalProductId: externalId,
                barcode: skuBcUpper,
              }).catch(() => null)
            : null;
          const priorVSaleTl = priorVState?.confirmedSaleTl ?? null;
          const hadPriorVDiscount = matchesPriorErpDiscount(lv.salePriceDiscount, priorVSaleTl);
          // NEVER zero stock of an unmatched T-Soft variant; only send stock when unique ERP match is verified
          const vPricePatch = buildVariantPricePatchAttrs({
            currentSalePrice: lv.salePrice,
            currentSalePriceDiscount: lv.salePriceDiscount,
            desired: resolvedV,
            protectZeroPrice: true,
            canClearDiscount: hadPriorVDiscount,
            priorErpDiscountTl: priorVSaleTl,
          });
          const vAttrs: Record<string, unknown> = { ...vPricePatch.attrs };
          const desiredStock = sku ? Math.max(0, Math.round(sku.stock_quantity)) : null;
          if (desiredStock !== null && lv.stock !== desiredStock) {
            vAttrs.stock = desiredStock;
          }
          // Backfill missing Alt Ürün Kodu (sku) from verified variantCode on exact ERP barcode match (fail-closed uniqueness check)
          if (
            sku &&
            skuBcUpper &&
            lv.barcode.trim().toUpperCase() === skuBcUpper &&
            lv.sku.trim().length === 0 &&
            lv.variantCode.trim().length > 0 &&
            lv.variantCode.trim().toUpperCase() !== skuBcUpper
          ) {
            const candidateSku = lv.variantCode.trim();
            const candidateUpper = candidateSku.toUpperCase();
            const codeCheck = verifyVariantCodeForSkuBackfill({
              candidateVariantCode: candidateSku,
              barcode: sku.barcode,
              mainProductCode: catRow.external_product_code ?? "",
              productCode: parsedProdCode ?? "",
              colorCode: sku.color_code || parsedColorCode || "",
              sizeCode: sku.size_code,
              sizeName: sku.size_name,
            });
            const hasSiblingCollision = codeCheck.ok && liveVariants.some(
              (other) =>
                other.id !== lv.id &&
                (other.sku.trim().toUpperCase() === candidateUpper || other.variantCode.trim().toUpperCase() === candidateUpper),
            );
            if (!codeCheck.ok) {
              errors.push(`Varyant (${sku.barcode}): ${codeCheck.reason ?? `Webservis Kodu beklenen ERP koduyla uyuşmuyor ("${candidateSku}").`}`);
            } else if (hasSiblingCollision) {
              errors.push(`Varyant (${sku.barcode}): Alt Ürün Kodu (sku) çakışması — "${candidateSku}" aynı üründe başka bir varyantta kullanılıyor.`);
            } else {
              try {
                const owner = await tsoftFindVariantByCode(sfRow.store_domain, sfRow.api_version, token, candidateSku, lv.id);
                if (owner && owner.id !== lv.id) {
                  errors.push(`Varyant (${sku.barcode}): Alt Ürün Kodu (sku) çakışması — "${candidateSku}" mağazada başka bir varyantta (#${owner.id}) kullanılıyor.`);
                } else {
                  vAttrs.sku = candidateSku;
                }
              } catch (skuCheckErr) {
                errors.push(`Varyant (${sku.barcode}): Alt Ürün Kodu benzersizlik kontrolü doğrulanamadı: ${skuCheckErr instanceof Error ? skuCheckErr.message : "Servis hatası"}`);
              }
            }
          }
          if (resolvedV.invalidDiscount && resolvedV.invalidReason) {
            errors.push(`Varyant (${sku?.barcode || lv.id}): ${resolvedV.invalidReason}`);
          }
          if (Object.keys(vAttrs).length === 0) {
            if (desiredStock !== null) confirmedStockByVariantId.set(lv.id, desiredStock);
            finalVariantsForParent.push({
              stock: desiredStock ?? lv.stock,
              salePrice: lv.salePrice,
              salePriceDiscount: lv.salePriceDiscount,
            });
            if (sku && skuBcUpper) {
              const effList = resolvedV.hasValidErpPrice && listTl > 0 ? listTl : lv.salePrice;
              const effSale = nextConfirmedErpSaleTl(resolvedV, priorVState?.confirmedSaleTl);
              await upsertPersistentSubproductAddState(c.env.DB, {
                tenantId,
                connectionId: body.connectionId,
                storefrontId: sfRow.id,
                externalProductId: externalId,
                barcode: skuBcUpper,
                status: "confirmed",
                confirmedStock: desiredStock,
                confirmedListTl: effList,
                confirmedSaleTl: effSale,
              }).catch(() => null);
            }
            continue;
          }
          try {
            await tsoftPatchVariant(sfRow.store_domain, sfRow.api_version, token, lv.id, vAttrs);
            updatedVariants += 1;
            if (desiredStock !== null) confirmedStockByVariantId.set(lv.id, desiredStock);
            const resultingPrice = typeof vAttrs.salePrice === "number" ? vAttrs.salePrice : lv.salePrice;
            const resultingDiscount = typeof vAttrs.salePriceDiscount === "number" ? vAttrs.salePriceDiscount : lv.salePriceDiscount;
            finalVariantsForParent.push({
              stock: desiredStock ?? lv.stock,
              salePrice: resultingPrice,
              salePriceDiscount: resultingDiscount,
            });
            if (!sku) {
              unmatchedPriceOnly += 1;
            } else if (skuBcUpper) {
              const effList = resolvedV.hasValidErpPrice && listTl > 0 ? listTl : lv.salePrice;
              const effSale = nextConfirmedErpSaleTl(resolvedV, priorVState?.confirmedSaleTl);
              await upsertPersistentSubproductAddState(c.env.DB, {
                tenantId,
                connectionId: body.connectionId,
                storefrontId: sfRow.id,
                externalProductId: externalId,
                barcode: skuBcUpper,
                status: "confirmed",
                confirmedStock: desiredStock,
                confirmedListTl: effList,
                confirmedSaleTl: effSale,
              }).catch(() => null);
            }
          } catch (vErr) {
            variantErrors += 1;
            finalVariantsForParent.push({ stock: lv.stock, salePrice: lv.salePrice, salePriceDiscount: lv.salePriceDiscount });
            const vErrMsg = `[${sfRow.label || sfRow.store_domain}] Varyant (${sku?.barcode || lv.barcode || lv.id}): ${vErr instanceof Error ? vErr.message : "Varyant güncelleme hatası"}`;
            if (!firstVariantErr) firstVariantErr = vErrMsg;
          }
        }
        if (updatedVariants > 0) {
          actionsApplied.push(
            unmatchedPriceOnly > 0
              ? `${updatedVariants} varyant güncellendi (${unmatchedPriceOnly} ERP'de eşleşmeyen varyantın stoğu korundu, sadece fiyatı güncellendi)`
              : `${updatedVariants} varyant stok & KDV hariç fiyatı güncellendi (0 stoklular dahil)`,
          );
        }
        if (conflictedSkipped > 0) {
          errors.push(`Varyantlar: ${conflictedSkipped} varyantta çakışan barkod/stok kodu tespit edildiği için stok güncellemesi engellendi.`);
        }
        if (variantErrors > 0) {
          errors.push(`Varyantlar (${variantErrors} adet): ${firstVariantErr}`);
        }

        // Add missing ERP sizes that do not exist yet on THIS storefront via Admin API v3 (explicit Renk/Beden + Webservis Kodu)
        const confirmedAddedBarcodes = new Set<string>();
        let missingAddFailed = false;
        if (erpSkus.length > 0) {
          const missingSkus = erpSkus.filter(
            (s) => s.barcode.trim().length > 0 && !liveKeySet.has(s.barcode.trim().toUpperCase()),
          );
          let mainCode = "";
          if (missingSkus.length > 0) {
            await ensureStorefrontProductLinksTable(c.env.DB);
            const sfLinkRow = await c.env.DB.prepare(
              `SELECT external_product_id, external_product_code FROM storefront_product_links
               WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND group_key IN (?, ?)
               LIMIT 1`,
            )
              .bind(tenantId, body.connectionId, sfRow.id, body.groupKey, altGroupKey)
              .first<{ external_product_id: string; external_product_code: string }>()
              .catch(() => null);
            const pairedCode =
              sfLinkRow?.external_product_id?.trim() === externalId
                ? (sfLinkRow.external_product_code ?? "").trim()
                : "";
            mainCode = (pairedCode || resolvedV1ProductCode || "").trim();
            if (!mainCode) {
              const liveProd = await tsoftFetchSingleProduct(sfRow.store_domain, sfRow.api_version, token, externalId).catch(() => null);
              mainCode = (liveProd?.productCode ?? "").trim();
              if (mainCode) {
                await c.env.DB.prepare(
                  `INSERT INTO storefront_product_links (tenant_id, connection_id, storefront_id, group_key, external_product_id, external_product_code, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(tenant_id, connection_id, storefront_id, group_key) DO UPDATE SET
                     external_product_id = excluded.external_product_id,
                     external_product_code = excluded.external_product_code,
                     updated_at = excluded.updated_at`,
                )
                  .bind(tenantId, body.connectionId, sfRow.id, body.groupKey, externalId, mainCode, new Date().toISOString())
                  .run()
                  .catch(() => null);
              }
            }
          }
          if (missingSkus.length > 0 && mainCode) {
            await ensureStorefrontSubproductAddStateTable(c.env.DB);
            const manualLockOwner = crypto.randomUUID();
            const lockedMissing: typeof missingSkus = [];
            for (const s of missingSkus) {
              const acquired = await acquireVariantAddLock(c.env.DB, {
                tenantId,
                storefrontId: sfRow.id,
                externalProductId: externalId,
                barcode: s.barcode.trim().toUpperCase(),
                ownerToken: manualLockOwner,
              });
              if (acquired) {
                lockedMissing.push(s);
              } else {
                missingAddFailed = true;
                errors.push(`[${sfRow.label || sfRow.store_domain}] Eksik Beden (${s.barcode.trim()}): Eşzamanlı başka bir ekleme işlemi sürüyor.`);
              }
            }
            if (lockedMissing.length > 0) {
              try {
                // Re-fetch fresh live T-Soft variants AND check shared storefront_subproduct_add_state INSIDE the lock!
                const freshLiveVariants = await tsoftFetchVariantsByProductId(sfRow.store_domain, sfRow.api_version, token, externalId);
                const freshSubCodes = new Set<string>();
                for (const ev of freshLiveVariants) {
                  if (ev.sku) freshSubCodes.add(ev.sku.toUpperCase());
                  if (ev.code) freshSubCodes.add(ev.code.toUpperCase());
                }
                const skusToCreate: typeof missingSkus = [];
                let syncedExistingCount = 0;
                for (const s of lockedMissing) {
                  const bc = s.barcode.trim().toUpperCase();
                  const desiredStock = Math.max(0, Math.round(s.stock_quantity));
                  const { listTl, saleTl } = resolveVariantVatExcludedPrices(s, modelCtx);
                  const freshMatch = findUniqueVariantInList(freshLiveVariants, bc);
                  if (freshMatch.conflicted) {
                    missingAddFailed = true;
                    errors.push(`[${sfRow.label || sfRow.store_domain}] Eksik Beden (${s.barcode.trim()}): T-Soft üzerinde birden fazla varyantla çakıştığı için ekleme durduruldu.`);
                    continue;
                  }
                  if (freshMatch.variant) {
                    // Already created by concurrent/prior path -> PATCH stock/price instead of duplicate POST!
                    const patchAttrs: Record<string, unknown> = { stock: desiredStock };
                    if (listTl > 0) patchAttrs.salePrice = listTl;
                    if (saleTl > 0) {
                      patchAttrs.salePriceDiscount = saleTl;
                      if (!patchAttrs.salePrice) patchAttrs.salePrice = saleTl;
                    }
                    await tsoftPatchVariant(sfRow.store_domain, sfRow.api_version, token, freshMatch.variant.id, patchAttrs);
                    confirmedStockByVariantId.set(freshMatch.variant.id, desiredStock);
                    confirmedAddedBarcodes.add(bc);
                    syncedExistingCount += 1;
                    const effList = listTl > 0 ? listTl : (saleTl > 0 ? saleTl : freshMatch.variant.salePrice);
                    const effSale = saleTl > 0 ? saleTl : null;
                    await upsertPersistentSubproductAddState(c.env.DB, {
                      tenantId,
                      connectionId: body.connectionId,
                      storefrontId: sfRow.id,
                      externalProductId: externalId,
                      barcode: bc,
                      status: "confirmed",
                      confirmedStock: desiredStock,
                      confirmedListTl: effList,
                      confirmedSaleTl: effSale,
                    });
                    continue;
                  }
                  const priorState = await readPersistentSubproductAddState(c.env.DB, {
                    tenantId,
                    connectionId: body.connectionId,
                    storefrontId: sfRow.id,
                    externalProductId: externalId,
                    barcode: bc,
                  });
                  if (priorState?.status === "confirmed") {
                    // Previously confirmed on T-Soft but not yet visible in GET list -> never send duplicate POST!
                    const stockMatches = priorState.confirmedStock !== null && priorState.confirmedStock === desiredStock;
                    const listMatches = listTl <= 0 || (priorState.confirmedListTl !== null && Math.abs(priorState.confirmedListTl - listTl) < 0.0001);
                    const saleMatches = saleTl <= 0 || (priorState.confirmedSaleTl !== null && Math.abs(priorState.confirmedSaleTl - saleTl) < 0.0001);
                    if (stockMatches && listMatches && saleMatches) {
                      confirmedAddedBarcodes.add(bc);
                    } else {
                      missingAddFailed = true;
                      errors.push(`[${sfRow.label || sfRow.store_domain}] Eksik Beden (${s.barcode.trim()}): Beden önceden oluşturuldu ancak güncel stok/fiyat V3 üzerinde henüz doğrulanamadığı için yeniden denenecek.`);
                    }
                    continue;
                  }
                  if (priorState?.status === "pending_verify") {
                    // Uncertain prior POST outcome -> never send duplicate POST before live verification!
                    missingAddFailed = true;
                    errors.push(`[${sfRow.label || sfRow.store_domain}] Eksik Beden (${s.barcode.trim()}): Önceki beden ekleme sonucu belirsiz; çift kayıt önlemek için doğrulama yeniden denenecek.`);
                    continue;
                  }
                  await upsertPersistentSubproductAddState(c.env.DB, {
                    tenantId,
                    connectionId: body.connectionId,
                    storefrontId: sfRow.id,
                    externalProductId: externalId,
                    barcode: bc,
                    status: "pending_verify",
                    confirmedStock: null,
                    confirmedListTl: null,
                    confirmedSaleTl: null,
                  });
                  skusToCreate.push(s);
                }
                if (syncedExistingCount > 0) {
                  actionsApplied.push(`${syncedExistingCount} beden T-Soft'ta zaten mevcut olduğu için güncellendi`);
                }
                if (skusToCreate.length > 0) {
                  let addRes: Awaited<ReturnType<typeof tsoftV3CreateVariants>>;
                  try {
                    addRes = await tsoftV3CreateVariants({
                      storeDomain: sfRow.store_domain,
                      apiVersion: sfRow.api_version,
                      accessToken: token,
                      productId: externalId,
                      mainProductCode: mainCode,
                      colorName: erpSkus[0]?.color_name || erpSkus[0]?.color_code || "STANDART",
                      defaultListPrice: modelListTl,
                      defaultSalePrice: modelSaleTl,
                      existingVariants: freshLiveVariants,
                      existingSubCodes: freshSubCodes,
                      forceActive: true,
                      variants: skusToCreate.map((s) => {
                        const vp = resolveVariantVatExcludedPrices(s, modelCtx);
                        return {
                          barcode: s.barcode.trim(),
                          sizeLabel: s.size_name || s.size_code || "STD",
                          ...(s.size_code?.trim() ? { sizeCode: s.size_code.trim() } : {}),
                          stock: Math.max(0, Math.round(s.stock_quantity)),
                          listPrice: vp.listTl,
                          salePrice: vp.isDiscounted ? vp.saleTl : 0,
                        };
                      }),
                    });
                  } catch (manualCreateErr) {
                    // Unexpected throw has unknown POST status -> fail-closed: KEEP pending_verify!
                    addRes = {
                      ok: false,
                      createdCount: 0,
                      createdBarcodes: [],
                      failedCount: skusToCreate.length,
                      postAttempted: true,
                      postAttemptedBarcodes: skusToCreate.map((s) => s.barcode.trim().toUpperCase()),
                      errorMsg: manualCreateErr instanceof Error ? manualCreateErr.message : "Varyant oluşturulamadı.",
                    };
                  }
                  const createdSet = new Set(addRes.createdBarcodes.map((b) => b.trim().toUpperCase()));
                  const attemptedSet = addRes.postAttemptedBarcodes
                    ? new Set(addRes.postAttemptedBarcodes.map((b) => b.trim().toUpperCase()))
                    : null;
                  for (const s of skusToCreate) {
                    const bc = s.barcode.trim().toUpperCase();
                    if (createdSet.has(bc)) {
                      const resolvedCreated = resolveVariantVatExcludedPrices(s, modelCtx);
                      const { listTl, saleTl } = resolvedCreated;
                      const sentList = listTl > 0 ? listTl : (saleTl > 0 ? saleTl : null);
                      const sentSale = resolvedCreated.isDiscounted && saleTl > 0 ? saleTl : null;
                      confirmedAddedBarcodes.add(bc);
                      await upsertPersistentSubproductAddState(c.env.DB, {
                        tenantId,
                        connectionId: body.connectionId,
                        storefrontId: sfRow.id,
                        externalProductId: externalId,
                        barcode: bc,
                        status: "confirmed",
                        confirmedStock: Math.max(0, Math.round(s.stock_quantity)),
                        confirmedListTl: sentList,
                        confirmedSaleTl: sentSale,
                      });
                    } else {
                      const wasPostAttempted = attemptedSet ? attemptedSet.has(bc) : Boolean(addRes.postAttempted);
                      if (!wasPostAttempted) {
                        await deletePersistentSubproductAddState(c.env.DB, {
                          tenantId,
                          connectionId: body.connectionId,
                          storefrontId: sfRow.id,
                          externalProductId: externalId,
                          barcode: bc,
                        });
                      }
                    }
                  }
                  if (addRes.createdCount > 0) {
                    actionsApplied.push(`${addRes.createdCount} eksik ERP bedeni T-Soft'a eklendi`);
                  }
                  if (!addRes.ok) {
                    missingAddFailed = true;
                    errors.push(`[${sfRow.label || sfRow.store_domain}] Eksik Beden Ekleme: ${addRes.errorMsg ?? "Varyant oluşturulamadı."}`);
                  }
                }
              } finally {
                for (const s of lockedMissing) {
                  await releaseVariantAddLock(c.env.DB, {
                    tenantId,
                    storefrontId: sfRow.id,
                    externalProductId: externalId,
                    barcode: s.barcode.trim().toUpperCase(),
                    ownerToken: manualLockOwner,
                  });
                }
              }
            }
          }
        }

        // Compute parent product total stock:
        // - Variant products: sum storefront-verified variants (preserving live stock on rejected updates) + confirmed newly added sizes
        // - Variantless products (liveVariants.length === 0): if variant add failed, preserve parent stock (omit stock); otherwise use ERP stock (or newly added variants)
        const parentStockPriceAttrs: Record<string, unknown> = {};
        if (liveVariants.length > 0) {
          let verifiedTotalStock = 0;
          for (const lv of liveVariants) {
            if (confirmedStockByVariantId.has(lv.id)) {
              verifiedTotalStock += Math.max(0, Math.round(confirmedStockByVariantId.get(lv.id)!));
            } else {
              verifiedTotalStock += Math.max(0, Math.round(lv.stock));
            }
          }
          for (const s of erpSkus) {
            const bc = s.barcode.trim().toUpperCase();
            if (bc && !liveKeySet.has(bc) && confirmedAddedBarcodes.has(bc)) {
              verifiedTotalStock += Math.max(0, Math.round(s.stock_quantity));
            }
          }
          parentStockPriceAttrs.stock = verifiedTotalStock;
        } else if (confirmedAddedBarcodes.size > 0) {
          let confirmedNewStock = 0;
          for (const s of erpSkus) {
            const bc = s.barcode.trim().toUpperCase();
            if (bc && confirmedAddedBarcodes.has(bc)) {
              confirmedNewStock += Math.max(0, Math.round(s.stock_quantity));
            }
          }
          parentStockPriceAttrs.stock = confirmedNewStock;
        } else if (!missingAddFailed) {
          // Pure variantless product (no failed variant addition): write ERP total stock directly
          let erpTotalStock = 0;
          for (const s of erpSkus) {
            erpTotalStock += Math.max(0, Math.round(s.stock_quantity));
          }
          parentStockPriceAttrs.stock = erpTotalStock;
        }
        // Note: when liveVariants.length === 0 && missingAddFailed, stock is intentionally omitted to preserve existing parent stock on T-Soft.
        let currentManualParent: Awaited<ReturnType<typeof tsoftFetchSingleProduct>> = null;
        try {
          currentManualParent = await tsoftFetchSingleProduct(sfRow.store_domain, sfRow.api_version, token, externalId);
          if (!currentManualParent) {
            throw new Error(`Ana ürün (#${externalId}) T-Soft üzerinden okunamadı.`);
          }
        } catch (parentReadErr) {
          await upsertPersistentSubproductAddState(c.env.DB, {
            tenantId,
            connectionId: body.connectionId,
            storefrontId: sfRow.id,
            externalProductId: externalId,
            barcode: PARENT_DISCOUNT_STATE_BARCODE,
            status: "pending_verify",
            confirmedStock: null,
            confirmedListTl: priorParentState?.confirmedListTl ?? null,
            confirmedSaleTl: priorParentErpDiscountTl,
          }).catch(() => null);
          throw parentReadErr;
        }
        const remainingVariantDiscountTl = computeRemainingVariantDiscountTl(finalVariantsForParent);
        const manualParentDecision = buildParentPriceAndDiscountAttrs({
          currentParent: currentManualParent,
          modelCtx,
          hadPriorErpDiscount: hadPriorParentErpDiscount,
          priorParentErpDiscountTl,
          hasRemainingVariantDiscount: remainingVariantDiscountTl > 0,
          remainingVariantDiscountTl,
        });
        Object.assign(parentStockPriceAttrs, manualParentDecision.priceAttrs);
        if (deferActivationUntilStockVerified) {
          if (variantErrors === 0 && conflictedSkipped === 0 && !missingAddFailed) {
            parentStockPriceAttrs.visibility = 1;
            actionsApplied.push("Stok ve fiyat doğrulandıktan sonra ürün satışa açıldı");
          } else {
            errors.push("Stok/varyant güncellemesinde hata oluştuğu için ürün satışa açılmadı.");
          }
        }
        const desiredParentErpSaleTl = modelCtx.hasAnyValidDiscount && modelSaleTl > 0 ? modelSaleTl : null;
        const desiredParentListTl = modelCtx.hasValidErpPrice && modelListTl > 0 ? modelListTl : (currentManualParent?.price ?? null);
        if (Object.keys(parentStockPriceAttrs).length > 0 || manualParentDecision.showWithDiscount !== undefined) {
          try {
            const patchRes = await tsoftPatchProductWithDiscountFallback(
              sfRow.store_domain,
              sfRow.api_version,
              token,
              externalId,
              parentStockPriceAttrs,
              manualParentDecision.showWithDiscount,
            );
            if (!patchRes.showWithDiscountSaved && patchRes.showWithDiscountError) {
              errors.push(`İndirimli Göster (showWithDiscount): ${patchRes.showWithDiscountError}`);
              await upsertPersistentSubproductAddState(c.env.DB, {
                tenantId,
                connectionId: body.connectionId,
                storefrontId: sfRow.id,
                externalProductId: externalId,
                barcode: PARENT_DISCOUNT_STATE_BARCODE,
                status: "pending_verify",
                confirmedStock: null,
                confirmedListTl: desiredParentListTl,
                confirmedSaleTl: modelCtx.hasAnyValidDiscount && modelSaleTl > 0
                  ? (patchRes.priceSaved ? modelSaleTl : priorParentErpDiscountTl)
                  : priorParentErpDiscountTl,
              }).catch(() => null);
            } else {
              await upsertPersistentSubproductAddState(c.env.DB, {
                tenantId,
                connectionId: body.connectionId,
                storefrontId: sfRow.id,
                externalProductId: externalId,
                barcode: PARENT_DISCOUNT_STATE_BARCODE,
                status: "confirmed",
                confirmedStock: null,
                confirmedListTl: desiredParentListTl,
                confirmedSaleTl: desiredParentErpSaleTl,
              }).catch(() => null);
            }
          } catch (parentPatchErr) {
            await upsertPersistentSubproductAddState(c.env.DB, {
              tenantId,
              connectionId: body.connectionId,
              storefrontId: sfRow.id,
              externalProductId: externalId,
              barcode: PARENT_DISCOUNT_STATE_BARCODE,
              status: "pending_verify",
              confirmedStock: null,
              confirmedListTl: desiredParentListTl,
              confirmedSaleTl: priorParentErpDiscountTl,
            }).catch(() => null);
            throw parentPatchErr;
          }
        } else if (currentManualParent !== null) {
          await upsertPersistentSubproductAddState(c.env.DB, {
            tenantId,
            connectionId: body.connectionId,
            storefrontId: sfRow.id,
            externalProductId: externalId,
            barcode: PARENT_DISCOUNT_STATE_BARCODE,
            status: "confirmed",
            confirmedStock: null,
            confirmedListTl: desiredParentListTl,
            confirmedSaleTl: desiredParentErpSaleTl,
          }).catch(() => null);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Varyant güncelleme hatası";
        errors.push(`Varyantlar: ${errMsg}`);
      }
    }

    const pushV1TokenCtx = createTsoftRestTokenContext({
      db: c.env.DB,
      tenantId,
      encryptionKey: c.env.ENCRYPTION_KEY,
    });

    // 2. T-Soft REST v1 product/updateProducts (description HTML, desi, manual SEO SeoSettingsId=2)
    const hasDescription = typeof catRow.description_html === "string";
    const hasDesi = Number.isFinite(catRow.desi) && catRow.desi > 0;
    const hasManualSeo = Boolean(catRow.seo_title?.trim() || catRow.seo_description?.trim());
    if (hasDescription || hasDesi || hasManualSeo) {
      try {
        if (restV1User && restV1Pass) {
          const detailRes = await tsoftV1UpdateProductDetails({
            tokenCtx: pushV1TokenCtx,
            storeDomain: sfRow.store_domain,
            username: restV1User,
            password: restV1Pass,
            externalProductId: externalId,
            ...(hasDescription ? { descriptionHtml: catRow.description_html } : {}),
            ...(hasDesi ? { desi: catRow.desi } : {}),
            ...(catRow.seo_title?.trim() ? { seoTitle: catRow.seo_title.trim() } : {}),
            ...(catRow.seo_description?.trim() ? { seoDescription: catRow.seo_description.trim() } : {}),
          });
          if (detailRes.productCode) resolvedV1ProductCode = detailRes.productCode;
          if (!detailRes.updated) {
            const errMsg = detailRes.errorMsg || "Ürün açıklaması T-Soft'a gönderilemedi.";
            errors.push(`Açıklama/SEO (v1): ${errMsg}`);
            tsoftDescriptionStep = { ok: false, error: errMsg, response: detailRes.rawResponse };
          } else {
            const parts: string[] = [];
            if (hasDescription) parts.push("açıklama");
            if (hasDesi) parts.push("desi");
            if (hasManualSeo) parts.push("manuel SEO");
            const msg = `REST v1 ile ${parts.join(", ")} güncellendi`;
            actionsApplied.push(msg);
            tsoftDescriptionStep = { ok: true, message: msg, response: detailRes.rawResponse };
          }
        } else if (hasDescription && catRow.description_html.trim().length > 0) {
          await tsoftPatchProduct(sfRow.store_domain, sfRow.api_version, token, externalId, {
            translations: { tr: { description: catRow.description_html } },
          });
          actionsApplied.push("Ürün açıklaması (v3) güncellendi");
          tsoftDescriptionStep = { ok: true, message: "Ürün açıklaması (v3) güncellendi" };
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Açıklama/SEO gönderim hatası";
        errors.push(`Açıklama/SEO: ${errMsg}`);
        tsoftDescriptionStep = { ok: false, error: errMsg };
      }
    }

    // 3. Categories sync (REST v1 addCategory / removeCategory / DefaultCategoryCode, automatic v3 batch fallback)
    if (body.flags?.pushCategories) {
      try {
        if (restV1User && restV1Pass) {
          const catSync = await tsoftV1SyncProductCategories({
            tokenCtx: pushV1TokenCtx,
            storeDomain: sfRow.store_domain,
            username: restV1User,
            password: restV1Pass,
            externalProductId: externalId,
            ...(resolvedV1ProductCode ? { productCode: resolvedV1ProductCode } : {}),
            primaryCategoryId: effectivePrimaryCategoryId,
            categoryIds: cleanCatIds,
          });

          let totalAdded = catSync.added;
          let totalRemoved = catSync.removed;
          let usedV3Fallback = false;
          const v3FallbackLog: { added: string[]; removed: string[]; errors: string[] } = {
            added: [],
            removed: [],
            errors: [],
          };

          if (!catSync.ok && (catSync.failedAddIds.length > 0 || catSync.failedRemoveIds.length > 0)) {
            usedV3Fallback = true;
            for (const cid of catSync.failedAddIds) {
              try {
                await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "categoryAssignment", {
                  categoryId: Number(cid),
                });
                totalAdded += 1;
                v3FallbackLog.added.push(cid);
              } catch (fbErr) {
                v3FallbackLog.errors.push(`Ekleme #${cid}: ${fbErr instanceof Error ? fbErr.message : "hata"}`);
              }
            }
            for (const cid of catSync.failedRemoveIds) {
              try {
                await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "removeCategory", {
                  categoryId: Number(cid),
                });
                totalRemoved += 1;
                v3FallbackLog.removed.push(cid);
              } catch (fbErr) {
                v3FallbackLog.errors.push(`Çıkarma #${cid}: ${fbErr instanceof Error ? fbErr.message : "hata"}`);
              }
            }
          }

          const combinedRaw =
            usedV3Fallback && catSync.rawResponse && typeof catSync.rawResponse === "object"
              ? { ...(catSync.rawResponse as Record<string, unknown>), v3Fallback: v3FallbackLog }
              : catSync.rawResponse;

          const fullyRecovered =
            usedV3Fallback && !catSync.primaryFailed && v3FallbackLog.errors.length === 0;

          if (!catSync.ok && !fullyRecovered) {
            const errMsg =
              v3FallbackLog.errors.length > 0
                ? `${catSync.errorMsg || "Kategori eşitleme hatası"} | v3 yedek: ${v3FallbackLog.errors.join(", ")}`
                : catSync.errorMsg || "Kategori eşitleme hatası";
            errors.push(`Kategoriler: ${errMsg}`);
            tsoftCategoriesStep = { ok: false, error: errMsg, response: combinedRaw };
          } else {
            const summaryParts: string[] = [];
            if (catSync.primaryUpdated) summaryParts.push("ana kategori güncellendi");
            if (totalAdded > 0) summaryParts.push(`${totalAdded} eklendi`);
            if (totalRemoved > 0) summaryParts.push(`${totalRemoved} çıkarıldı`);
            if (usedV3Fallback) summaryParts.push("Admin API v3 yedek");
            const msg = summaryParts.length > 0
              ? `Kategoriler eşitlendi (${summaryParts.join(", ")})`
              : `Kategoriler güncel (${cleanCatIds.length} kategori)`;
            actionsApplied.push(msg);
            tsoftCategoriesStep = { ok: true, message: msg, response: combinedRaw };
          }
        } else {
          const extraCats = cleanCatIds.filter((cid: string) => cid !== catRow.primary_category_id);
          const failedCats: string[] = [];
          let okCount = 0;
          for (const cid of extraCats) {
            try {
              await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "categoryAssignment", {
                categoryId: Number(cid),
              });
              okCount += 1;
            } catch (catErr) {
              failedCats.push(`${cid}: ${catErr instanceof Error ? catErr.message : "hata"}`);
            }
          }
          if (failedCats.length > 0) {
            const errMsg = `Bazı kategoriler atanamadı: ${failedCats.slice(0, 3).join(" | ")}`;
            errors.push(`Kategoriler (v3): ${errMsg}`);
            tsoftCategoriesStep = { ok: false, error: errMsg, response: { okCount, failedCats } };
          } else {
            const msg = `Kategoriler (v3) gönderildi (${okCount} ek kategori)`;
            actionsApplied.push(msg);
            tsoftCategoriesStep = { ok: true, message: msg, response: { okCount } };
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Kategori gönderim hatası";
        errors.push(`Kategoriler: ${errMsg}`);
        tsoftCategoriesStep = { ok: false, error: errMsg };
      }
    }

    // 4. Related products (REST v1 when self-referencing) & Cross-relate
    if (body.flags?.pushRelated && relatedIncludesSelf && restV1User && restV1Pass) {
      try {
        const idStrings = orderedRelatedIds.map((n) => String(n));
        const codeMap = await tsoftResolveProductCodesByIds(sfRow.store_domain, sfRow.api_version, token, idStrings);
        const selfCode = codeMap.get(externalId) || resolvedV1ProductCode || "";
        if (selfCode && !codeMap.has(externalId)) {
          codeMap.set(externalId, selfCode);
        }
        const orderedCodes: string[] = [];
        const seenCodes = new Set<string>();
        for (const idStr of idStrings) {
          const code = codeMap.get(idStr)?.trim();
          if (!code || seenCodes.has(code)) continue;
          seenCodes.add(code);
          orderedCodes.push(code);
        }

        if (!selfCode || orderedCodes.length === 0) {
          throw new Error("İlişkili ürünlerin T-Soft web servis kodları çözümlenemedi.");
        }

        const v1Updates: Array<{ productCode: string; relatedProductCodes: readonly string[] }> = [
          { productCode: selfCode, relatedProductCodes: orderedCodes },
        ];
        if (body.flags?.crossRelate) {
          for (const siblingCode of orderedCodes) {
            if (siblingCode === selfCode) continue;
            v1Updates.push({
              productCode: siblingCode,
              relatedProductCodes: [siblingCode, ...orderedCodes.filter((c) => c !== siblingCode)],
            });
          }
        }

        const v1Rel = await tsoftV1UpdateRelatedProducts({
          tokenCtx: pushV1TokenCtx,
          storeDomain: sfRow.store_domain,
          username: restV1User,
          password: restV1Pass,
          updates: v1Updates,
        });
        if (!v1Rel.ok) {
          throw new Error(v1Rel.errorMsg || "REST v1 ilişkili ürün güncellemesi başarısız.");
        }
        const msg = body.flags?.crossRelate
          ? `${orderedCodes.length} ilişkili ürün (ana ürün dahil) güncellendi & çapraz bağlandı`
          : `${orderedCodes.length} ilişkili ürün (ana ürün dahil) güncellendi`;
        actionsApplied.push(msg);
        tsoftRelatedStep = {
          ok: true,
          message: msg,
          response: {
            mode: "rest-v1-related-block1",
            relatedProductIds: orderedRelatedIds,
            relatedProductCodes: orderedCodes,
            crossRelated: Boolean(body.flags?.crossRelate),
            updatedProducts: v1Rel.updatedCount,
          },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "İlişkili ürün güncelleme hatası";
        errors.push(`İlişkili Ürünler: ${errMsg}`);
        tsoftRelatedStep = {
          ok: false,
          error: errMsg,
          response: { relatedProductIds: orderedRelatedIds, crossRelated: false },
        };
      }
    } else if (body.flags?.pushRelated && body.flags?.crossRelate && nonSelfRelatedIds.length > 0) {
      try {
        await tsoftCrossRelateProduct(sfRow.store_domain, sfRow.api_version, token, externalId, "related");
        const msg = "İlişkili ürünler çapraz (karşılıklı) bağlandı";
        actionsApplied.push(msg);
        tsoftRelatedStep = {
          ok: true,
          message: `${nonSelfRelatedIds.length} ilişkili ürün güncellendi & çapraz bağlandı`,
          response: { relatedProductIds: nonSelfRelatedIds, crossRelated: true },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Çapraz ilişkilendirme hatası";
        errors.push(`İlişkili Ürünler (Çapraz): ${errMsg}`);
        tsoftRelatedStep = {
          ok: false,
          error: errMsg,
          response: { relatedProductIds: nonSelfRelatedIds, crossRelated: false },
        };
      }
    }

    // 5. Filters sync (REST v1 filter/setFilterValues & deleteGroupFromProduct, automatic v3 filterAssignment fallback)
    if (body.flags?.pushFilters && Array.isArray(body.filterAssignments) && body.filterAssignments.length > 0) {
      const applyV3FilterAssignments = async (
        items: typeof body.filterAssignments,
      ): Promise<{ applied: number; removed: number; errors: string[] }> => {
        let applied = 0;
        let removed = 0;
        const v3Errors: string[] = [];
        for (const fa of items ?? []) {
          if (!/^\d+$/.test(fa.groupId)) continue;
          const groupId = Number(fa.groupId);
          const numericOpts = fa.optionIds
            .filter((o: string) => /^\d+$/.test(o))
            .map((o: string) => Number(o));
          try {
            if (numericOpts.length === 0 && !fa.decimalValue) {
              await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "filterAssignment", {
                type: "remove",
                groupId,
              });
              removed += 1;
              continue;
            }
            if (fa.inputType === "decimal" && fa.decimalValue) {
              await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "filterAssignment", {
                type: "add",
                groupId,
                decimalValue: Number(fa.decimalValue),
              });
              applied += 1;
            } else if (fa.inputType === "single" && numericOpts[0] !== undefined) {
              await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "filterAssignment", {
                type: "add",
                groupId,
                single: numericOpts[0],
              });
              applied += 1;
            } else if (numericOpts.length > 0) {
              await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "filterAssignment", {
                type: "add",
                groupId,
                multi: numericOpts,
              });
              applied += 1;
            }
          } catch (fbErr) {
            v3Errors.push(`Grup #${fa.groupId}: ${fbErr instanceof Error ? fbErr.message : "hata"}`);
          }
        }
        return { applied, removed, errors: v3Errors };
      };

      try {
        if (restV1User && restV1Pass) {
          const filterSync = await tsoftV1SyncProductFilters({
            tokenCtx: pushV1TokenCtx,
            storeDomain: sfRow.store_domain,
            username: restV1User,
            password: restV1Pass,
            externalProductId: externalId,
            ...(resolvedV1ProductCode ? { productCode: resolvedV1ProductCode } : {}),
            assignments: body.filterAssignments,
          });
          const failedGroupIdSet = new Set([
            ...filterSync.failedSetGroupIds,
            ...filterSync.failedDeleteGroupIds,
          ]);
          if (!filterSync.ok && failedGroupIdSet.size > 0) {
            const fallbackItems = body.filterAssignments.filter((fa) => failedGroupIdSet.has(fa.groupId));
            const fbRes = await applyV3FilterAssignments(fallbackItems);
            const combinedRaw =
              filterSync.rawResponse && typeof filterSync.rawResponse === "object"
                ? { ...(filterSync.rawResponse as Record<string, unknown>), v3Fallback: fbRes }
                : { v3Fallback: fbRes };
            if (fbRes.errors.length === 0) {
              const totalApplied = filterSync.appliedGroups + fbRes.applied;
              const totalRemoved = filterSync.removedGroups + fbRes.removed;
              const msg = `${totalApplied} filtre grubu atandı${totalRemoved > 0 ? `, ${totalRemoved} grup kaldırıldı` : ""} (Admin API v3 yedek)`;
              actionsApplied.push(msg);
              tsoftFiltersStep = { ok: true, message: msg, response: combinedRaw };
            } else {
              const errMsg = `${filterSync.errorMsg || "Filtre güncelleme hatası"} | v3 yedek: ${fbRes.errors.join(", ")}`;
              errors.push(`Filtreler: ${errMsg}`);
              tsoftFiltersStep = { ok: false, error: errMsg, response: combinedRaw };
            }
          } else if (!filterSync.ok) {
            const errMsg = filterSync.errorMsg || "Filtre güncelleme hatası";
            errors.push(`Filtreler: ${errMsg}`);
            tsoftFiltersStep = { ok: false, error: errMsg, response: filterSync.rawResponse };
          } else {
            const msg = `${filterSync.appliedGroups} filtre grubu atandı${filterSync.removedGroups > 0 ? `, ${filterSync.removedGroups} grup kaldırıldı` : ""}`;
            actionsApplied.push(msg);
            tsoftFiltersStep = { ok: true, message: msg, response: filterSync.rawResponse };
          }
        } else {
          const v3Res = await applyV3FilterAssignments(body.filterAssignments);
          if (v3Res.errors.length > 0) {
            const errMsg = v3Res.errors.join(" | ");
            errors.push(`Filtreler (v3): ${errMsg}`);
            tsoftFiltersStep = { ok: false, error: errMsg, response: v3Res };
          } else {
            const msg = `${v3Res.applied} filtre grubu gönderildi${v3Res.removed > 0 ? `, ${v3Res.removed} grup kaldırıldı` : ""}`;
            actionsApplied.push(msg);
            tsoftFiltersStep = { ok: true, message: msg, response: v3Res };
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Filtre gönderim hatası";
        errors.push(`Filtreler: ${errMsg}`);
        tsoftFiltersStep = { ok: false, error: errMsg };
      }
    }

    // 6. Dealer special price & customer group visibility
    if (body.flags?.pushDealerPrice && /^\d+$/.test(catRow.dealer_group_code)) {
      try {
        const groupId = Number(catRow.dealer_group_code);
        const effectiveDealerActive = catRow.dealer_price_minor > 0 && catRow.dealer_active === 1;
        const sfGroupsMeta = parseCustomerGroupsBlob(sfRow.customer_groups_json);
        const matchedGroup = sfGroupsMeta.groups.find((g) => g.id === catRow.dealer_group_code);
        let visibilityApplied = false;
        let priceApplied = false;
        let priceNote = "";
        if (restV1User && restV1Pass) {
          const v1Res = await tsoftV1UpdateDealerVisibilityAndPrice({
            tokenCtx: pushV1TokenCtx,
            storeDomain: sfRow.store_domain,
            username: restV1User,
            password: restV1Pass,
            externalProductId: externalId,
            dealerGroupId: catRow.dealer_group_code,
            ...(matchedGroup?.name ? { dealerGroupName: matchedGroup.name } : {}),
            dealerActive: effectiveDealerActive,
            ...(catRow.dealer_price_minor > 0 ? { dealerPrice: Number((catRow.dealer_price_minor / 100).toFixed(2)) } : {}),
          });
          visibilityApplied = v1Res.verified;
          priceApplied = v1Res.priceUpdated;
          priceNote = v1Res.priceDebug ?? "";
        }
        if (!visibilityApplied) {
          await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "customerGroupVisibility", {
            customerGroupId: groupId,
            status: effectiveDealerActive,
          });
        }
        if (!priceApplied) {
          if (effectiveDealerActive && catRow.dealer_price_minor > 0) {
            const v3PriceOk = await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "addSpecialPrice", {
              customerGroupId: groupId,
              specialPriceType: "direct_value_manual",
              specialPriceValue: Number((catRow.dealer_price_minor / 100).toFixed(2)),
            })
              .then(() => true)
              .catch(() => false);
            priceApplied = v3PriceOk;
          } else if (!effectiveDealerActive) {
            await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "removeSpecialPrice", {
              customerGroupId: groupId,
            }).catch(() => null);
          }
        }
        const msg = priceApplied
          ? "Bayi fiyat & görünürlüğü gönderildi"
          : `Bayi görünürlüğü gönderildi${priceNote ? ` (fiyat: ${priceNote})` : ""}`;
        actionsApplied.push(msg);
        tsoftDealerPriceStep = {
          ok: true,
          message: msg,
          response: { dealerGroupId: catRow.dealer_group_code, dealerActive: effectiveDealerActive, priceApplied, priceNote },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Bayi fiyat/görünürlük hatası";
        errors.push(`Bayi Fiyatı: ${errMsg}`);
        tsoftDealerPriceStep = { ok: false, error: errMsg };
      }
    }

    // 7. Product images upload, deletion & sort order sync (T-Soft v3 /catalog/product-images)
    if (body.flags?.pushImages) {
      let rawDesiredImages: CatalogImageItem[] = [];
      if (Array.isArray(body.images)) {
        rawDesiredImages = body.images.filter(
          (img): img is CatalogImageItem =>
            Boolean(img && typeof img.url === "string" && img.url.trim().length > 0),
        );
      } else {
        try {
          rawDesiredImages = JSON.parse(catRow.images_json || "[]") as CatalogImageItem[];
        } catch {
          rawDesiredImages = [];
        }
      }
      const desiredImages = rawDesiredImages.filter((img) => Boolean(img?.url?.trim()));
      try {
        const liveFetch = await tsoftFetchProductImagesDetailed(
          sfRow.store_domain,
          sfRow.api_version,
          token,
          externalId,
        );
        const liveImages = liveFetch.images;
        const liveById = new Map<string, CatalogImageItem>();
        const liveNumericList: CatalogImageItem[] = [];
        for (const li of liveImages) {
          if (/^\d+$/.test(li.id)) {
            liveById.set(li.id, li);
            liveNumericList.push(li);
          }
        }

        // 1-to-1 matching so deleting one copy of a duplicate image deletes its extra live ID
        const keepLiveIds = new Set<string>();
        const desiredMatchedLiveId: Array<string | null> = desiredImages.map(() => null);
        // Pass 1: exact numeric ID match
        for (let i = 0; i < desiredImages.length; i += 1) {
          const img = desiredImages[i]!;
          if (img.url.startsWith("data:")) continue;
          if (/^\d+$/.test(img.id) && liveById.has(img.id) && !keepLiveIds.has(img.id)) {
            keepLiveIds.add(img.id);
            desiredMatchedLiveId[i] = img.id;
          }
        }
        // Pass 2: normalized URL/filename match against remaining unused live IDs
        for (let i = 0; i < desiredImages.length; i += 1) {
          if (desiredMatchedLiveId[i]) continue;
          const img = desiredImages[i]!;
          if (img.url.startsWith("data:")) continue;
          const key = normalizeImageCompareKey(img.url);
          if (!key) continue;
          const found = liveNumericList.find(
            (li) => !keepLiveIds.has(li.id) && normalizeImageCompareKey(li.url) === key,
          );
          if (found) {
            keepLiveIds.add(found.id);
            desiredMatchedLiveId[i] = found.id;
          }
        }

        let deletedCount = 0;
        const deletedIds: string[] = [];
        let uploadedCount = 0;
        let skippedDuplicateCount = 0;
        let skippedBrokenCount = 0;
        const imgErrors: string[] = [];

        for (const [liveId] of liveById) {
          if (!keepLiveIds.has(liveId)) {
            try {
              await tsoftDeleteProductImage(sfRow.store_domain, sfRow.api_version, token, liveId);
              deletedCount += 1;
              deletedIds.push(liveId);
            } catch (delErr) {
              imgErrors.push(`Silme #${liveId}: ${delErr instanceof Error ? delErr.message : "hata"}`);
            }
          }
        }

        const finalOrderedIds: number[] = [];
        for (let idx = 0; idx < desiredImages.length; idx += 1) {
          const img = desiredImages[idx];
          if (!img || !img.url?.trim()) continue;
          const matchedId = desiredMatchedLiveId[idx];
          if (matchedId) {
            finalOrderedIds.push(Number(matchedId));
            continue;
          }
          if (!img.url.trim().startsWith("data:") && isPlaceholderImageUrl(img.url)) {
            skippedBrokenCount += 1;
            continue;
          }
          try {
            const uploaded = await tsoftUploadProductImage(
              sfRow.store_domain,
              sfRow.api_version,
              token,
              externalId,
              img.url,
              idx + 1,
            );
            uploadedCount += 1;
            if (/^\d+$/.test(uploaded.id)) {
              finalOrderedIds.push(Number(uploaded.id));
            }
          } catch (upErr) {
            const rawErr = upErr instanceof Error ? upErr.message : "yüklenemedi";
            const lowerErr = rawErr.toLocaleLowerCase("tr");
            const isDeadExternalUrl =
              !img.url.trim().startsWith("data:") &&
              (lowerErr.includes("http 404") || lowerErr.includes("http 410"));
            if (
              lowerErr.includes("daha önce yüklenmiş") ||
              lowerErr.includes("already uploaded") ||
              lowerErr.includes("already exists")
            ) {
              skippedDuplicateCount += 1;
            } else if (isDeadExternalUrl) {
              skippedBrokenCount += 1;
            } else {
              imgErrors.push(`Görsel #${idx + 1}: ${rawErr}`);
            }
          }
        }

        // Guard: if v3 returned 0 live images yet T-Soft rejected uploads as already uploaded, report it clearly
        if (liveImages.length === 0 && skippedDuplicateCount > 0 && deletedCount === 0 && uploadedCount === 0) {
          const diag = liveFetch.errors.length > 0 ? ` (${liveFetch.errors[0]})` : "";
          imgErrors.push(`T-Soft v3 canlı görsel listesi alınamadı${diag}; silme/sıralama yapılamadı.`);
        }

        let sorted = false;
        if (finalOrderedIds.length > 1) {
          sorted = await tsoftSortProductImages(sfRow.store_domain, sfRow.api_version, token, finalOrderedIds);
        }

        const refreshedFetch = await tsoftFetchProductImagesDetailed(
          sfRow.store_domain,
          sfRow.api_version,
          token,
          externalId,
        );
        const refreshedRaw = refreshedFetch.images;
        const refreshedWithUrls = refreshedRaw.filter((img) => Boolean(img.url));
        let refreshedImages: CatalogImageItem[] =
          refreshedWithUrls.length > 0
            ? Array.from(await tsoftResolveReachableImageUrls(sfRow.store_domain, refreshedWithUrls))
            : [];

        // Always prefer REST v1 working CDN URLs merged with v3 numeric IDs (same as live-product)
        if (restV1User && restV1Pass) {
          const v1After = await tsoftV1FetchProductExtras(
            pushV1TokenCtx,
            sfRow.store_domain,
            restV1User,
            restV1Pass,
            externalId,
            resolvedV1ProductCode,
          ).catch(() => ({ categoryIds: [], images: [] } as TSoftV1ProductExtras));
          const v1Imgs = (v1After.images ?? []).filter((img) => Boolean(img.url));
          if (v1Imgs.length > 0) {
            const usedIds = new Set<string>();
            const v3Nums = refreshedRaw.filter((i) => /^\d+$/.test(i.id));
            refreshedImages = v1Imgs.map((img, idx) => {
              const key = normalizeImageCompareKey(img.url);
              let matchedId = key
                ? v3Nums.find((cImg) => !usedIds.has(cImg.id) && normalizeImageCompareKey(cImg.url) === key)?.id
                : undefined;
              if (!matchedId && v3Nums.length === v1Imgs.length && v3Nums[idx] && !usedIds.has(v3Nums[idx]!.id)) {
                matchedId = v3Nums[idx]!.id;
              }
              if (!matchedId) {
                const nextUnused = v3Nums.find((cImg) => !usedIds.has(cImg.id));
                if (nextUnused) matchedId = nextUnused.id;
              }
              if (matchedId) usedIds.add(matchedId);
              return { ...img, id: matchedId ?? img.id };
            });
          }
        }

        const safeToPersistImages = refreshedImages.length > 0 || (desiredImages.length === 0 && imgErrors.length === 0);
        if (safeToPersistImages) {
          await c.env.DB.prepare(
            `UPDATE catalog_models SET images_json = ?, updated_at = ?
             WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?)`,
          )
            .bind(
              JSON.stringify(refreshedImages),
              new Date().toISOString(),
              tenantId,
              body.connectionId,
              body.groupKey,
              altGroupKey,
            )
            .run()
            .catch(() => null);
        }

        if (imgErrors.length > 0 && uploadedCount === 0 && deletedCount === 0) {
          const errMsg = imgErrors.slice(0, 3).join(" | ");
          errors.push(`Görseller: ${errMsg}`);
          tsoftImagesStep = {
            ok: false,
            error: errMsg,
            response: {
              liveSource: liveFetch.source,
              liveBeforeCount: liveImages.length,
              liveErrors: liveFetch.errors,
              uploadedCount,
              deletedCount,
              deletedIds,
              skippedDuplicateCount,
              skippedBrokenCount,
              imgErrors,
            },
          };
        } else {
          const parts: string[] = [];
          if (uploadedCount > 0) parts.push(`${uploadedCount} yüklendi`);
          if (deletedCount > 0) parts.push(`${deletedCount} silindi`);
          if (skippedBrokenCount > 0) parts.push(`${skippedBrokenCount} kırık URL temizlendi`);
          if (sorted) parts.push("sıra güncellendi");
          const msg =
            parts.length > 0
              ? `Görseller eşitlendi (${parts.join(", ")})`
              : `Görseller güncel (${refreshedImages.length} görsel)`;
          actionsApplied.push(msg);
          if (imgErrors.length > 0) {
            errors.push(`Görseller (kısmi): ${imgErrors.slice(0, 2).join(" | ")}`);
          }
          tsoftImagesStep = {
            ok: imgErrors.length === 0,
            message: msg,
            ...(imgErrors.length > 0 ? { error: imgErrors.join(" | ") } : {}),
            response: {
              liveSource: liveFetch.source,
              liveBeforeCount: liveImages.length,
              uploadedCount,
              deletedCount,
              deletedIds,
              skippedDuplicateCount,
              skippedBrokenCount,
              sorted,
              liveCount: refreshedImages.length,
              ...(safeToPersistImages ? { images: refreshedImages } : {}),
            },
          };
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Görsel gönderim hatası";
        errors.push(`Görseller: ${errMsg}`);
        tsoftImagesStep = { ok: false, error: errMsg };
      }
    }

    const allSucceeded = errors.length === 0;
    const result: StorefrontPushModelResult = {
      pushed: actionsApplied.length > 0,
      allSucceeded,
      externalProductId: externalId,
      actionsApplied,
      errors,
      message: allSucceeded
        ? `T-Soft (#${externalId}) güncellendi: ${actionsApplied.join(", ") || "Değişiklik yok"}.`
        : `T-Soft (#${externalId}) kısmi/hatalı güncelleme: ${errors.join(" | ")}`,
      results: {
        dbSaved: true,
        tsoftProduct: tsoftProductStep,
        tsoftDescription: tsoftDescriptionStep,
        tsoftCategories: tsoftCategoriesStep,
        tsoftRelated: tsoftRelatedStep,
        tsoftFilters: tsoftFiltersStep,
        tsoftDealerPrice: tsoftDealerPriceStep,
        tsoftImages: tsoftImagesStep,
      },
    };
    return c.json({ ok: true, data: result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "T-Soft güncelleme hatası.";
    return c.json({ ok: false, error: { code: "TSOFT_PUSH_FAILED", message: msg, retryable: true } }, 502);
  }
});

storefrontRoutes.post("/:id/toggle-dealer", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as {
    connectionId?: string;
    groupKey?: string;
    dealerActive?: boolean;
    dealerPriceMinor?: number;
    dealerGroupId?: string;
  } | null;

  if (!body?.connectionId || !body.groupKey || typeof body.dealerActive !== "boolean") {
    return c.json({ ok: false, error: { code: "INVALID_PAYLOAD", message: "connectionId, groupKey ve dealerActive gerekli.", retryable: false } }, 400);
  }

  const altGroupKey = body.groupKey.includes("::")
    ? body.groupKey.replace("::", "__")
    : body.groupKey.replace("__", "::");
  const [parsedProdCode, parsedColorCode] = body.groupKey.includes("::")
    ? body.groupKey.split("::")
    : body.groupKey.split("__");
  const stdLegacyKey = parsedProdCode ? `${parsedProdCode}__STD` : altGroupKey;

  const [sfRow, catRow] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .bind(tenantId, id)
      .first<StorefrontDbRow>(),
    c.env.DB.prepare(
      `SELECT * FROM catalog_models
       WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?, ?)
       ORDER BY CASE WHEN external_product_id IS NOT NULL AND external_product_id != '' THEN 0 ELSE 1 END,
                CASE WHEN group_key = ? THEN 0 WHEN group_key = ? THEN 1 ELSE 2 END
       LIMIT 1`,
    )
      .bind(tenantId, body.connectionId, body.groupKey, altGroupKey, stdLegacyKey, body.groupKey, altGroupKey)
      .first<{
        group_key: string;
        dealer_active: number;
        dealer_group_code: string;
        dealer_price_minor: number;
        external_product_id?: string;
      }>(),
  ]);

  if (!sfRow) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  const prefetchedToken = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow).catch(() => "");
  const resolvedExternalId = await resolveOrDiscoverExternalProductId(
    c.env.DB,
    sfRow,
    prefetchedToken,
    c.env.ENCRYPTION_KEY,
    tenantId,
    body.connectionId,
    body.groupKey,
    parsedProdCode ?? "",
    parsedColorCode ?? "",
    catRow?.external_product_id,
  );

  if (!resolvedExternalId) {
    return c.json(
      {
        ok: false,
        error: {
          code: "NO_EXTERNAL_ID",
          message: "Bu ürün henüz T-Soft ile eşleşmemiş. Önce Mağaza sekmesinden 'Ürün & Görselleri Çek' çalıştırın.",
          retryable: false,
        },
      },
      422,
    );
  }

  const sfGroupsMeta = parseCustomerGroupsBlob(sfRow.customer_groups_json);
  const pickNumericGroupId = (raw: string | null | undefined): string => {
    const trimmed = (raw ?? "").trim();
    return /^\d+$/.test(trimmed) ? trimmed : "";
  };
  const groupCode =
    pickNumericGroupId(body.dealerGroupId) ||
    pickNumericGroupId(catRow?.dealer_group_code) ||
    pickNumericGroupId(sfGroupsMeta.defaultDealerGroupId);
  if (!groupCode) {
    return c.json(
      {
        ok: false,
        error: {
          code: "NO_DEALER_GROUP",
          message: "Varsayılan bayi üye grubu tanımlı değil. Mağaza ayarlarından bayi grubunu seçin.",
          retryable: false,
        },
      },
      422,
    );
  }

  const effectivePriceMinor =
    typeof body.dealerPriceMinor === "number" && body.dealerPriceMinor > 0
      ? Math.round(body.dealerPriceMinor)
      : (catRow?.dealer_price_minor ?? 0);

  if (body.dealerActive && effectivePriceMinor <= 0) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ZERO_DEALER_PRICE",
          message: "Bağlantılı satış fiyatı 0 TL olan üründe bayi görünürlüğü aktif edilemez.",
          retryable: false,
        },
      },
      422,
    );
  }

  const effectiveActive = body.dealerActive && effectivePriceMinor > 0;

  try {
    const externalId = resolvedExternalId;
    const groupId = Number(groupCode);
    let restV1User = "";
    let restV1Pass = "";
    try {
      const rawCreds = await unsealSecret(sfRow.encrypted_credentials_json, c.env.ENCRYPTION_KEY);
      const parsedCreds = JSON.parse(rawCreds) as StorefrontCredentials;
      restV1User = parsedCreds.restV1Username?.trim() ?? "";
      restV1Pass = parsedCreds.restV1Password?.trim() ?? "";
    } catch {
      // Ignore credential parse error; fallback to v3 below
    }
    const matchedGroup = sfGroupsMeta.groups.find((g) => g.id === groupCode);

    let visibilityApplied = false;
    let priceApplied = false;
    let verifiedDisplay = "";
    let priceNote = "";
    if (restV1User && restV1Pass) {
      const toggleV1TokenCtx = createTsoftRestTokenContext({
        db: c.env.DB,
        tenantId,
        encryptionKey: c.env.ENCRYPTION_KEY,
      });
      const v1Res = await tsoftV1UpdateDealerVisibilityAndPrice({
        tokenCtx: toggleV1TokenCtx,
        storeDomain: sfRow.store_domain,
        username: restV1User,
        password: restV1Pass,
        externalProductId: externalId,
        dealerGroupId: groupCode,
        ...(matchedGroup?.name ? { dealerGroupName: matchedGroup.name } : {}),
        dealerActive: effectiveActive,
        ...(effectivePriceMinor > 0 ? { dealerPrice: Number((effectivePriceMinor / 100).toFixed(2)) } : {}),
      });
      verifiedDisplay = v1Res.updatedDisplay;
      visibilityApplied = v1Res.verified;
      priceApplied = v1Res.priceUpdated;
      priceNote = v1Res.priceDebug ?? "";
    }

    if (!visibilityApplied || !priceApplied) {
      const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
      if (!visibilityApplied) {
        await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "customerGroupVisibility", {
          customerGroupId: groupId,
          status: effectiveActive,
        });
      }
      if (!priceApplied) {
        if (effectiveActive && effectivePriceMinor > 0) {
          const v3PriceOk = await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "addSpecialPrice", {
            customerGroupId: groupId,
            specialPriceType: "direct_value_manual",
            specialPriceValue: Number((effectivePriceMinor / 100).toFixed(2)),
          })
            .then(() => true)
            .catch(() => false);
          priceApplied = v3PriceOk;
        } else if (!effectiveActive) {
          await tsoftBatchProductAction(sfRow.store_domain, sfRow.api_version, token, externalId, "removeSpecialPrice", {
            customerGroupId: groupId,
          }).catch(() => null);
        }
      }
    }

    await c.env.DB.prepare(
      `UPDATE catalog_models
       SET dealer_active = ?,
           dealer_group_code = ?,
           dealer_price_minor = CASE WHEN ? > 0 THEN ? ELSE dealer_price_minor END,
           updated_at = ?
       WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?)`,
    )
      .bind(
        effectiveActive ? 1 : 0,
        groupCode,
        effectivePriceMinor,
        effectivePriceMinor,
        new Date().toISOString(),
        tenantId,
        body.connectionId,
        body.groupKey,
        altGroupKey,
      )
      .run();

    return c.json({
      ok: true,
      data: {
        dealerActive: effectiveActive,
        externalProductId: externalId,
        message: effectiveActive
          ? `T-Soft (#${externalId}) bayi görünürlüğü AKTİF yapıldı${verifiedDisplay ? ` (${verifiedDisplay})` : ""}${!priceApplied && priceNote ? ` · Fiyat notu: ${priceNote}` : ""}.`
          : `T-Soft (#${externalId}) bayi görünürlüğü PASİF yapıldı${verifiedDisplay ? ` (${verifiedDisplay})` : ""}.`,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "T-Soft bayi görünürlüğü güncellenemedi.";
    return c.json({ ok: false, error: { code: "TSOFT_DEALER_TOGGLE_FAILED", message: msg, retryable: true } }, 502);
  }
});

storefrontRoutes.post("/:id/toggle-active", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as {
    connectionId?: string;
    groupKey?: string;
    isPublished?: boolean;
  } | null;

  if (!body?.connectionId || !body.groupKey || typeof body.isPublished !== "boolean") {
    return c.json(
      { ok: false, error: { code: "INVALID_PAYLOAD", message: "connectionId, groupKey ve isPublished gerekli.", retryable: false } },
      400,
    );
  }

  const altGroupKey = body.groupKey.includes("::")
    ? body.groupKey.replace("::", "__")
    : body.groupKey.replace("__", "::");
  const [parsedProdCode, parsedColorCode] = body.groupKey.includes("::")
    ? body.groupKey.split("::")
    : body.groupKey.split("__");
  const stdLegacyKey = parsedProdCode ? `${parsedProdCode}__STD` : altGroupKey;

  const [sfRow, catRow] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .bind(tenantId, id)
      .first<StorefrontDbRow>(),
    c.env.DB.prepare(
      `SELECT group_key, is_published, external_product_id FROM catalog_models
       WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?, ?)
       ORDER BY CASE WHEN external_product_id IS NOT NULL AND external_product_id != '' THEN 0 ELSE 1 END,
                CASE WHEN group_key = ? THEN 0 WHEN group_key = ? THEN 1 ELSE 2 END
       LIMIT 1`,
    )
      .bind(tenantId, body.connectionId, body.groupKey, altGroupKey, stdLegacyKey, body.groupKey, altGroupKey)
      .first<{
        group_key: string;
        is_published: number;
        external_product_id?: string;
      }>(),
  ]);

  if (!sfRow) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  const nextPublished = body.isPublished;

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
    const externalId = await resolveOrDiscoverExternalProductId(
      c.env.DB,
      sfRow,
      token,
      c.env.ENCRYPTION_KEY,
      tenantId,
      body.connectionId,
      body.groupKey,
      parsedProdCode ?? "",
      parsedColorCode ?? "",
      catRow?.external_product_id,
    );
    if (!externalId) {
      return c.json(
        {
          ok: false,
          error: {
            code: "NO_EXTERNAL_ID",
            message: "Bu ürün henüz T-Soft ile eşleşmemiş. Önce Mağaza sekmesinden 'Ürün & Görselleri Çek' çalıştırın.",
            retryable: false,
          },
        },
        422,
      );
    }
    await tsoftPatchProduct(sfRow.store_domain, sfRow.api_version, token, externalId, {
      visibility: nextPublished ? 1 : 0,
    });

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE catalog_models
       SET is_published = ?,
           external_synced_at = ?,
           updated_at = ?
       WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?)`,
    )
      .bind(nextPublished ? 1 : 0, nowIso, nowIso, tenantId, body.connectionId, body.groupKey, altGroupKey)
      .run();

    return c.json({
      ok: true,
      data: {
        isPublished: nextPublished,
        externalProductId: externalId,
        message: nextPublished
          ? `T-Soft (#${externalId}) ürünü AKTİF yapıldı.`
          : `T-Soft (#${externalId}) ürünü PASİF yapıldı.`,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "T-Soft ürün durumu güncellenemedi.";
    return c.json({ ok: false, error: { code: "TSOFT_ACTIVE_TOGGLE_FAILED", message: msg, retryable: true } }, 502);
  }
});

function normalizeTurkishSeoSlug(raw: string): string {
  const trMap: Record<string, string> = {
    ç: "c",
    Ç: "c",
    ğ: "g",
    Ğ: "g",
    ı: "i",
    İ: "i",
    I: "i",
    ö: "o",
    Ö: "o",
    ş: "s",
    Ş: "s",
    ü: "u",
    Ü: "u",
  };
  return raw
    .trim()
    .replace(/^\/+/, "")
    .replace(/[çÇğĞıİIöÖşŞüÜ]/g, (ch) => trMap[ch] ?? ch)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

storefrontRoutes.post("/:id/check-slug", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "SERVER_MISCONFIGURED", message: "DB eksik.", retryable: true } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as {
    slug?: string;
    currentGroupKey?: string;
    currentExternalProductId?: string;
  };

  const rawSlug = typeof body.slug === "string" ? body.slug.trim() : "";
  const normalizedSlug = normalizeTurkishSeoSlug(rawSlug);
  const formatValid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalizedSlug);
  if (!normalizedSlug || !formatValid) {
    return c.json({
      ok: true,
      data: {
        normalizedSlug,
        formatValid: false,
        available: false,
        checkedLive: false,
        message: "Geçersiz link formatı. Sadece küçük İngilizce harf, rakam ve tire (-) kullanılabilir.",
      },
    });
  }

  const sfRow = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!sfRow) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }

  const currentGroupKey = (body.currentGroupKey ?? "").trim();
  const altGroupKey = currentGroupKey.includes("::") ? currentGroupKey.replace("::", "__") : currentGroupKey.replace("__", "::");
  const currentExtId = (body.currentExternalProductId ?? "").trim();

  // 1. Check local D1 catalog_models first
  const d1Matches = await c.env.DB.prepare(
    `SELECT group_key, product_code, custom_title, external_product_id, seo_slug
     FROM catalog_models
     WHERE tenant_id = ? AND connection_id = ?
       AND LOWER(TRIM(REPLACE(seo_slug, '/', ''))) = ?
     LIMIT 5`,
  )
    .bind(tenantId, sfRow.erp_connection_id, normalizedSlug)
    .all<{
      group_key: string;
      product_code: string;
      custom_title: string;
      external_product_id: string;
      seo_slug: string;
    }>();

  let conflictTitle = "";
  let conflictCode = "";
  let conflictProductId = "";
  for (const m of d1Matches.results) {
    const isSameGroup = Boolean(currentGroupKey) && (m.group_key === currentGroupKey || m.group_key === altGroupKey);
    const isSameExt = Boolean(currentExtId) && m.external_product_id.trim() === currentExtId;
    if (!isSameGroup && !isSameExt) {
      conflictTitle = m.custom_title || m.product_code || m.group_key;
      conflictCode = m.product_code || "";
      conflictProductId = m.external_product_id || "";
      break;
    }
  }

  // 2. Live check on T-Soft v3 if no local conflict found
  let checkedLive = false;
  if (!conflictTitle) {
    try {
      const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
      checkedLive = true;
      const liveMatch = await tsoftFindProductBySlug(sfRow.store_domain, sfRow.api_version, token, normalizedSlug);
      if (liveMatch && (!currentExtId || liveMatch.id !== currentExtId)) {
        conflictTitle = liveMatch.name || liveMatch.productCode || `#${liveMatch.id}`;
        conflictCode = liveMatch.productCode;
        conflictProductId = liveMatch.id;
      }
    } catch {
      // Keep D1 check result if live T-Soft token/query fails
    }
  }

  if (conflictTitle) {
    let suggestedSlug = `${normalizedSlug}-2`;
    for (let n = 2; n <= 9; n++) {
      const cand = `${normalizedSlug}-${n}`;
      const taken = await c.env.DB.prepare(
        `SELECT 1 AS hit FROM catalog_models
         WHERE tenant_id = ? AND connection_id = ? AND LOWER(TRIM(seo_slug)) = ? LIMIT 1`,
      )
        .bind(tenantId, sfRow.erp_connection_id, cand)
        .first<{ hit: number }>()
        .catch(() => null);
      if (!taken) {
        suggestedSlug = cand;
        break;
      }
    }
    return c.json({
      ok: true,
      data: {
        normalizedSlug,
        formatValid: true,
        available: false,
        checkedLive,
        conflictTitle,
        conflictCode,
        conflictProductId,
        suggestedSlug,
        message: `Bu SEO linki başka bir üründe kullanılıyor: ${conflictTitle}`,
      },
    });
  }

  return c.json({
    ok: true,
    data: {
      normalizedSlug,
      formatValid: true,
      available: true,
      checkedLive,
      message: checkedLive
        ? "Geçerli link formatı · T-Soft'ta kullanılabilir"
        : "Geçerli link formatı · Kullanılabilir",
    },
  });
});

/**
 * Single-product (when groupKey is provided) or bulk (when groupKey is omitted) in-place variant repair.
 * - mode="preview": strictly read-only, paginated (offset/limit), returns exact old -> new diff for broken variants only,
 *   with separate counters for unreadableProducts, unmatchedProducts, skippedConflictedVariants, and untouchedHealthyProducts.
 * - mode="apply": requires explicit approvedChanges snapshots from user confirmation bound to storefrontId + exact old/new values,
 *   re-verifies live T-Soft + ERP state against approved snapshots (aborting drifted rows), patches ONLY typeId1/typeId2/sku/variantCode,
 *   persists variant_repair_snapshots for rollback, and verifies every change via T-Soft read-back.
 * - mode="rollback": reverts previously applied variant_repair_snapshots by batchId (or snapshotIds) after verifying no post-repair drift.
 */
storefrontRoutes.post("/:id/repair-variants", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as {
    connectionId?: string;
    groupKey?: string;
    mode?: "preview" | "apply" | "rollback";
    checkTypes?: readonly VariantRepairCheckType[];
    approvedChanges?: readonly VariantRepairApprovalSnapshot[];
    batchId?: string;
    snapshotIds?: readonly string[];
    offset?: number;
    limit?: number;
  } | null;

  const connectionId = body?.connectionId?.trim() ?? "";
  const mode: "preview" | "apply" | "rollback" =
    body?.mode === "apply" ? "apply" : body?.mode === "rollback" ? "rollback" : "preview";
  const singleGroupKey = body?.groupKey?.trim() ?? "";

  const ALLOWED_CHECK_TYPES = new Set<VariantRepairCheckType>([
    "color_size",
    "ws_code",
    "missing_sku",
    "invalid_discount",
    "show_with_discount",
  ]);
  const LEGACY_DEFAULT_CHECKS: readonly VariantRepairCheckType[] = ["color_size", "ws_code", "missing_sku"];
  let selectedCheckTypes: VariantRepairCheckType[];
  if (Array.isArray(body?.checkTypes)) {
    selectedCheckTypes = Array.from(
      new Set(body.checkTypes.filter((t): t is VariantRepairCheckType => ALLOWED_CHECK_TYPES.has(t))),
    );
    if (mode !== "rollback" && selectedCheckTypes.length === 0) {
      return c.json(
        { ok: false, error: { code: "INVALID_PAYLOAD", message: "En az bir kontrol türü seçilmelidir.", retryable: false } },
        400,
      );
    }
  } else {
    selectedCheckTypes = [...LEGACY_DEFAULT_CHECKS];
    if (mode === "apply" && Array.isArray(body?.approvedChanges)) {
      if (body.approvedChanges.some((a) => a?.needsDiscountFix || a?.issueType === "invalid_discount")) {
        selectedCheckTypes.push("invalid_discount");
      }
      if (body.approvedChanges.some((a) => a?.needsShowWithDiscountFix || a?.issueType === "show_with_discount")) {
        selectedCheckTypes.push("show_with_discount");
      }
    }
  }
  const selectedCheckSet = new Set<VariantRepairCheckType>(selectedCheckTypes);
  const buildApprovalKey = (extId: string, vid: string, issueType?: VariantRepairCheckType): string => {
    if (issueType === "invalid_discount" || issueType === "show_with_discount") {
      return `${extId}::${vid}::${issueType}`;
    }
    return `${extId}::${vid}`;
  };
  if (!connectionId) {
    return c.json({ ok: false, error: { code: "INVALID_PAYLOAD", message: "connectionId gerekli.", retryable: false } }, 400);
  }

  const sfRow = await c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<StorefrontDbRow>();
  if (!sfRow) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }
  // A3: Verify storefront belongs to the requested ERP connection
  if (sfRow.erp_connection_id !== connectionId) {
    return c.json(
      {
        ok: false,
        error: {
          code: "STOREFRONT_CONNECTION_MISMATCH",
          message: "Seçilen mağaza bağlantısı belirtilen ERP bağlantısına ait değil.",
          retryable: false,
        },
      },
      400,
    );
  }

  await ensureStorefrontProductLinksTable(c.env.DB);
  await ensureVariantRepairSnapshotsTable(c.env.DB);

  // Mode: rollback
  if (mode === "rollback") {
    const batchId = body?.batchId?.trim() ?? "";
    const reqSnapshotIds = Array.isArray(body?.snapshotIds)
      ? body.snapshotIds.map((s) => String(s ?? "").trim()).filter(Boolean)
      : [];
    if (!batchId && reqSnapshotIds.length === 0) {
      return c.json(
        {
          ok: false,
          error: {
            code: "ROLLBACK_TARGET_REQUIRED",
            message: "Geri alma için batchId veya snapshotIds gerekli.",
            retryable: false,
          },
        },
        400,
      );
    }

    interface SnapshotDbRow {
      readonly id: string;
      readonly batch_id: string;
      readonly external_product_id: string;
      readonly variant_id: string;
      readonly barcode: string;
      readonly product_code: string;
      readonly old_type_id1: number | null;
      readonly old_type_id2: number | null;
      readonly old_sku: string;
      readonly old_variant_code: string;
      readonly new_type_id1: number | null;
      readonly new_type_id2: number | null;
      readonly new_sku: string;
      readonly new_variant_code: string;
      readonly repair_kind: string | null;
      readonly old_sale_price: number | null;
      readonly old_sale_price_discount: number | null;
      readonly new_sale_price: number | null;
      readonly new_sale_price_discount: number | null;
      readonly old_show_with_discount: number | null;
      readonly new_show_with_discount: number | null;
    }

    let snapRows: SnapshotDbRow[] = [];
    if (batchId) {
      const res = await c.env.DB.prepare(
        `SELECT id, batch_id, external_product_id, variant_id, barcode, product_code,
                old_type_id1, old_type_id2, old_sku, old_variant_code,
                new_type_id1, new_type_id2, new_sku, new_variant_code,
                repair_kind, old_sale_price, old_sale_price_discount, new_sale_price, new_sale_price_discount,
                old_show_with_discount, new_show_with_discount
         FROM variant_repair_snapshots
         WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND batch_id = ? AND status = 'applied'
         ORDER BY applied_at DESC`,
      )
        .bind(tenantId, connectionId, sfRow.id, batchId)
        .all<SnapshotDbRow>();
      snapRows = res.results;
      if (reqSnapshotIds.length > 0) {
        const allowSet = new Set(reqSnapshotIds);
        snapRows = snapRows.filter((r) => allowSet.has(r.id));
      }
    } else {
      const placeholders = reqSnapshotIds.map(() => "?").join(", ");
      const res = await c.env.DB.prepare(
        `SELECT id, batch_id, external_product_id, variant_id, barcode, product_code,
                old_type_id1, old_type_id2, old_sku, old_variant_code,
                new_type_id1, new_type_id2, new_sku, new_variant_code,
                repair_kind, old_sale_price, old_sale_price_discount, new_sale_price, new_sale_price_discount,
                old_show_with_discount, new_show_with_discount
         FROM variant_repair_snapshots
         WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ? AND status = 'applied'
           AND id IN (${placeholders})`,
      )
        .bind(tenantId, connectionId, sfRow.id, ...reqSnapshotIds)
        .all<SnapshotDbRow>();
      snapRows = res.results;
    }

    if (snapRows.length === 0) {
      return c.json(
        {
          ok: false,
          error: {
            code: "NO_ROLLBACK_SNAPSHOTS",
            message: "Geri alınabilecek uygulanmış onarım kaydı bulunamadı.",
            retryable: false,
          },
        },
        404,
      );
    }

    try {
      const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
      const byProduct = new Map<string, SnapshotDbRow[]>();
      for (const row of snapRows) {
        const list = byProduct.get(row.external_product_id) ?? [];
        list.push(row);
        byProduct.set(row.external_product_id, list);
      }

      let rolledBackCount = 0;
      let failedCount = 0;
      let skippedCount = 0;
      const rollbackResults: VariantRepairApplyItemResult[] = [];
      const nowIso = new Date().toISOString();

      for (const [extId, rows] of byProduct.entries()) {
        const structRows = rows.filter((r) => r.repair_kind !== "invalid_discount" && r.repair_kind !== "show_with_discount");
        const discountRows = rows.filter((r) => r.repair_kind === "invalid_discount");
        const swdRows = rows.filter((r) => r.repair_kind === "show_with_discount");

        if (structRows.length > 0) {
          const rbRes = await tsoftV3RollbackVariantRepairs({
            storeDomain: sfRow.store_domain,
            apiVersion: sfRow.api_version,
            accessToken: token,
            externalProductId: extId,
            snapshots: structRows.map((r) => ({
              snapshotId: r.id,
              externalProductId: r.external_product_id,
              variantId: r.variant_id,
              barcode: r.barcode,
              productCode: r.product_code,
              oldTypeId1: r.old_type_id1,
              oldTypeId2: r.old_type_id2,
              oldSku: r.old_sku,
              oldVariantCode: r.old_variant_code,
              newTypeId1: r.new_type_id1,
              newTypeId2: r.new_type_id2,
              newSku: r.new_sku,
              newVariantCode: r.new_variant_code,
            })),
          });
          rolledBackCount += rbRes.rolledBackCount;
          failedCount += rbRes.failedCount;
          for (const r of rbRes.results) {
            if (r.verified) {
              await c.env.DB.prepare(
                `UPDATE variant_repair_snapshots
                 SET status = 'rolled_back', rolled_back_at = ?
                 WHERE tenant_id = ? AND id = ?`,
              )
                .bind(nowIso, tenantId, r.snapshotId)
                .run();
            }
            rollbackResults.push({
              variantId: r.variantId,
              externalProductId: r.externalProductId,
              barcode: r.barcode,
              productCode: r.productCode,
              verified: r.verified,
              status: r.verified ? "repaired" : "failed",
              snapshotId: r.snapshotId,
              ...(r.error ? { error: r.error } : {}),
            });
          }
        }

        if (discountRows.length > 0) {
          let liveVariants: Awaited<ReturnType<typeof tsoftFetchVariantsByProductId>> = [];
          try {
            liveVariants = await tsoftFetchVariantsByProductId(sfRow.store_domain, sfRow.api_version, token, extId);
          } catch (err) {
            const msg = err instanceof Error ? err.message : "T-Soft varyantları okunamadı";
            for (const r of discountRows) {
              failedCount += 1;
              rollbackResults.push({
                variantId: r.variant_id,
                externalProductId: extId,
                barcode: r.barcode,
                productCode: r.product_code,
                verified: false,
                status: "failed",
                issueType: "invalid_discount",
                snapshotId: r.id,
                error: `Geri alma öncesi okuma hatası: ${msg}`,
              });
            }
            liveVariants = [];
          }
          if (liveVariants.length > 0) {
            const liveById = new Map(liveVariants.map((v) => [v.id, v]));
            const patchedIds: SnapshotDbRow[] = [];
            for (const r of discountRows) {
              const live = liveById.get(r.variant_id);
              if (!live) {
                failedCount += 1;
                rollbackResults.push({
                  variantId: r.variant_id,
                  externalProductId: extId,
                  barcode: r.barcode,
                  productCode: r.product_code,
                  verified: false,
                  status: "failed",
                  issueType: "invalid_discount",
                  snapshotId: r.id,
                  error: "Varyant T-Soft'ta bulunamadı.",
                });
                continue;
              }
              const drifted =
                (r.new_sale_price !== null && pricesDifferAt4Decimals(live.salePrice, r.new_sale_price)) ||
                (r.new_sale_price_discount !== null && pricesDifferAt4Decimals(live.salePriceDiscount, r.new_sale_price_discount));
              if (drifted) {
                failedCount += 1;
                skippedCount += 1;
                rollbackResults.push({
                  variantId: r.variant_id,
                  externalProductId: extId,
                  barcode: r.barcode,
                  productCode: r.product_code,
                  verified: false,
                  status: "skipped",
                  issueType: "invalid_discount",
                  snapshotId: r.id,
                  error: "Fiyat onarım sonrasında değiştirildiği için geri alma engellendi (mevcut değer korundu).",
                });
                continue;
              }
              const rbAttrs: Record<string, unknown> = {};
              if (r.old_sale_price !== null && pricesDifferAt4Decimals(live.salePrice, r.old_sale_price)) {
                rbAttrs.salePrice = r.old_sale_price;
              }
              if (r.old_sale_price_discount !== null && pricesDifferAt4Decimals(live.salePriceDiscount, r.old_sale_price_discount)) {
                rbAttrs.salePriceDiscount = r.old_sale_price_discount;
              }
              try {
                if (Object.keys(rbAttrs).length > 0) {
                  await tsoftPatchVariant(sfRow.store_domain, sfRow.api_version, token, r.variant_id, rbAttrs);
                }
                patchedIds.push(r);
              } catch (patchErr) {
                failedCount += 1;
                rollbackResults.push({
                  variantId: r.variant_id,
                  externalProductId: extId,
                  barcode: r.barcode,
                  productCode: r.product_code,
                  verified: false,
                  status: "failed",
                  issueType: "invalid_discount",
                  snapshotId: r.id,
                  error: patchErr instanceof Error ? patchErr.message : "Fiyat geri alma PATCH hatası",
                });
              }
            }
            if (patchedIds.length > 0) {
              let verifyMap = new Map<string, (typeof liveVariants)[number]>();
              try {
                const fresh = await tsoftFetchVariantsByProductId(sfRow.store_domain, sfRow.api_version, token, extId);
                verifyMap = new Map(fresh.map((v) => [v.id, v]));
              } catch {
                verifyMap = new Map();
              }
              for (const r of patchedIds) {
                const v = verifyMap.get(r.variant_id);
                const verified = Boolean(
                  v &&
                    (r.old_sale_price === null || !pricesDifferAt4Decimals(v.salePrice, r.old_sale_price)) &&
                    (r.old_sale_price_discount === null || !pricesDifferAt4Decimals(v.salePriceDiscount, r.old_sale_price_discount)),
                );
                if (verified) {
                  rolledBackCount += 1;
                  await c.env.DB.prepare(
                    `UPDATE variant_repair_snapshots SET status = 'rolled_back', rolled_back_at = ? WHERE tenant_id = ? AND id = ?`,
                  )
                    .bind(nowIso, tenantId, r.id)
                    .run();
                } else {
                  failedCount += 1;
                }
                rollbackResults.push({
                  variantId: r.variant_id,
                  externalProductId: extId,
                  barcode: r.barcode,
                  productCode: r.product_code,
                  verified,
                  status: verified ? "repaired" : "failed",
                  issueType: "invalid_discount",
                  snapshotId: r.id,
                  ...(!verified ? { error: "Geri alma sonrası T-Soft doğrulaması başarısız oldu." } : {}),
                });
              }
            }
          }
        }

        if (swdRows.length > 0) {
          for (const r of swdRows) {
            let liveParent: Awaited<ReturnType<typeof tsoftFetchSingleProduct>> | null = null;
            try {
              liveParent = await tsoftFetchSingleProduct(sfRow.store_domain, sfRow.api_version, token, extId);
            } catch {
              liveParent = null;
            }
            if (!liveParent) {
              failedCount += 1;
              rollbackResults.push({
                variantId: r.variant_id,
                externalProductId: extId,
                barcode: r.barcode,
                productCode: r.product_code,
                verified: false,
                status: "failed",
                issueType: "show_with_discount",
                snapshotId: r.id,
                error: "Ana ürün T-Soft'tan okunamadığı için İndirimli Göster geri alınamadı.",
              });
              continue;
            }
            const expectedNow = r.new_show_with_discount === 1;
            if (liveParent.showWithDiscount !== expectedNow) {
              failedCount += 1;
              skippedCount += 1;
              rollbackResults.push({
                variantId: r.variant_id,
                externalProductId: extId,
                barcode: r.barcode,
                productCode: r.product_code,
                verified: false,
                status: "skipped",
                issueType: "show_with_discount",
                snapshotId: r.id,
                error: "İndirimli Göster durumu onarım sonrasında değiştirildiği için geri alma engellendi.",
              });
              continue;
            }
            const restoreVal = r.old_show_with_discount === 1;
            try {
              const patchRes = await tsoftPatchProductWithDiscountFallback(
                sfRow.store_domain,
                sfRow.api_version,
                token,
                extId,
                {},
                restoreVal,
              );
              if (!patchRes.showWithDiscountSaved) {
                throw new Error(patchRes.showWithDiscountError || "İndirimli Göster geri alınamadı");
              }
              const readBack = await tsoftFetchSingleProduct(sfRow.store_domain, sfRow.api_version, token, extId);
              const verified = Boolean(readBack && readBack.showWithDiscount === restoreVal);
              if (verified) {
                rolledBackCount += 1;
                await c.env.DB.prepare(
                  `UPDATE variant_repair_snapshots SET status = 'rolled_back', rolled_back_at = ? WHERE tenant_id = ? AND id = ?`,
                )
                  .bind(nowIso, tenantId, r.id)
                  .run();
              } else {
                failedCount += 1;
              }
              rollbackResults.push({
                variantId: r.variant_id,
                externalProductId: extId,
                barcode: r.barcode,
                productCode: r.product_code,
                verified,
                status: verified ? "repaired" : "failed",
                issueType: "show_with_discount",
                snapshotId: r.id,
                ...(!verified ? { error: "İndirimli Göster geri alma sonrası T-Soft doğrulaması başarısız." } : {}),
              });
            } catch (rbErr) {
              failedCount += 1;
              rollbackResults.push({
                variantId: r.variant_id,
                externalProductId: extId,
                barcode: r.barcode,
                productCode: r.product_code,
                verified: false,
                status: "failed",
                issueType: "show_with_discount",
                snapshotId: r.id,
                error: rbErr instanceof Error ? rbErr.message : "İndirimli Göster geri alma hatası",
              });
            }
          }
        }
      }

      const rbResponse: StorefrontRepairVariantsResult = {
        mode: "rollback",
        ...(batchId ? { batchId } : {}),
        totalLinkedProducts: byProduct.size,
        offset: 0,
        limit: byProduct.size,
        hasMore: false,
        scannedProducts: byProduct.size,
        affectedProducts: byProduct.size,
        untouchedHealthyProducts: 0,
        unreadableProducts: 0,
        unmatchedProducts: 0,
        skippedConflictedVariants: 0,
        changes: [],
        repairedCount: rolledBackCount,
        failedCount,
        skippedCount,
        results: rollbackResults,
        message:
          failedCount === 0
            ? `${rolledBackCount} kayıt başarıyla eski haline geri alındı ve T-Soft'tan doğrulandı.`
            : `${rolledBackCount} kayıt geri alındı, ${failedCount} kayıt geri alınamadı${skippedCount > 0 ? ` (${skippedCount} atlandı)` : ""}.`,
      };
      return c.json({ ok: true, data: rbResponse });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Geri alma işlemi başarısız.";
      return c.json({ ok: false, error: { code: "TSOFT_ROLLBACK_FAILED", message: msg, retryable: true } }, 502);
    }
  }

  // Validate approvedChanges snapshot for mode="apply" (A3)
  const approvedByKey = new Map<string, VariantRepairApprovalSnapshot>();
  if (mode === "apply") {
    const rawApproved = Array.isArray(body?.approvedChanges) ? body.approvedChanges : [];
    for (const item of rawApproved) {
      if (!item || typeof item !== "object") continue;
      const vid = String(item.variantId ?? "").trim();
      const extId = String(item.externalProductId ?? "").trim();
      const sfId = String(item.storefrontId ?? "").trim();
      if (!vid || !extId || !sfId) continue;
      if (sfId !== sfRow.id) {
        return c.json(
          {
            ok: false,
            error: {
              code: "STOREFRONT_SNAPSHOT_MISMATCH",
              message: "Onaylanan değişikliklerden biri farklı bir mağaza kimliğine ait.",
              retryable: false,
            },
          },
          400,
        );
      }
      const inferredType: VariantRepairCheckType | undefined =
        item.issueType ??
        (item.needsDiscountFix ? "invalid_discount" : item.needsShowWithDiscountFix ? "show_with_discount" : undefined);
      approvedByKey.set(buildApprovalKey(extId, vid, inferredType), item);
    }
    if (approvedByKey.size === 0) {
      return c.json(
        {
          ok: false,
          error: {
            code: "APPROVAL_REQUIRED",
            message: "Kullanıcı onayı ve onaylanmış değişiklik listesi (approvedChanges) olmadan güncelleme yapılamaz.",
            retryable: false,
          },
        },
        400,
      );
    }
  }

  interface LinkedModelRow {
    readonly group_key: string;
    readonly product_code: string;
    readonly color_code: string;
    readonly custom_title: string;
    readonly external_product_id: string;
    readonly external_product_code: string;
  }

  // A3: Check how many enabled storefronts share this ERP connection so multi-storefront links never cross-contaminate
  const sfCountRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM storefront_connections
     WHERE tenant_id = ? AND erp_connection_id = ? AND is_enabled = 1`,
  )
    .bind(tenantId, connectionId)
    .first<{ cnt: number }>();
  const allowCatalogFallback = Number(sfCountRow?.cnt ?? 1) <= 1;

  const limit = Math.min(100, Math.max(1, Math.round(Number(body?.limit ?? 60))));
  const offset = Math.max(0, Math.round(Number(body?.offset ?? 0)));
  let totalLinkedProducts = 0;
  let targetModels: LinkedModelRow[] = [];

  if (singleGroupKey) {
    const altGroupKey = singleGroupKey.includes("::")
      ? singleGroupKey.replace("::", "__")
      : singleGroupKey.replace("__", "::");
    const row = allowCatalogFallback
      ? await c.env.DB.prepare(
          `SELECT cm.group_key,
                  cm.product_code,
                  cm.color_code,
                  cm.custom_title,
                  COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) AS external_product_id,
                  COALESCE(NULLIF(spl.external_product_code, ''), cm.external_product_code) AS external_product_code
           FROM catalog_models cm
           LEFT JOIN storefront_product_links spl
             ON spl.tenant_id = cm.tenant_id AND spl.connection_id = cm.connection_id
            AND spl.storefront_id = ? AND spl.group_key = cm.group_key
           WHERE cm.tenant_id = ? AND cm.connection_id = ? AND cm.group_key IN (?, ?)
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) IS NOT NULL
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) != ''
           ORDER BY CASE WHEN cm.group_key = ? THEN 0 ELSE 1 END
           LIMIT 1`,
        )
          .bind(sfRow.id, tenantId, connectionId, singleGroupKey, altGroupKey, singleGroupKey)
          .first<LinkedModelRow>()
      : await c.env.DB.prepare(
          `SELECT spl.group_key,
                  COALESCE(cm.product_code, '') AS product_code,
                  COALESCE(cm.color_code, '') AS color_code,
                  COALESCE(cm.custom_title, '') AS custom_title,
                  spl.external_product_id,
                  spl.external_product_code
           FROM storefront_product_links spl
           LEFT JOIN catalog_models cm
             ON cm.tenant_id = spl.tenant_id AND cm.connection_id = spl.connection_id AND cm.group_key = spl.group_key
           WHERE spl.tenant_id = ? AND spl.connection_id = ? AND spl.storefront_id = ? AND spl.group_key IN (?, ?)
             AND spl.external_product_id IS NOT NULL AND spl.external_product_id != ''
           ORDER BY CASE WHEN spl.group_key = ? THEN 0 ELSE 1 END
           LIMIT 1`,
        )
          .bind(tenantId, connectionId, sfRow.id, singleGroupKey, altGroupKey, singleGroupKey)
          .first<LinkedModelRow>();
    if (!row) {
      return c.json(
        {
          ok: false,
          error: {
            code: "NO_EXTERNAL_ID",
            message: "Bu ürün seçili T-Soft mağazasıyla eşleşmemiş olduğu için varyant onarımı yapılamaz.",
            retryable: false,
          },
        },
        422,
      );
    }
    targetModels = [row];
    totalLinkedProducts = 1;
  } else if (mode === "apply") {
    // Load strictly the storefront-linked models referenced by the user's approvedChanges
    const approvedExtIds = Array.from(new Set(Array.from(approvedByKey.values(), (a) => a.externalProductId)));
    const placeholders = approvedExtIds.map(() => "?").join(", ");
    const rows = allowCatalogFallback
      ? await c.env.DB.prepare(
          `SELECT cm.group_key,
                  cm.product_code,
                  cm.color_code,
                  cm.custom_title,
                  COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) AS external_product_id,
                  COALESCE(NULLIF(spl.external_product_code, ''), cm.external_product_code) AS external_product_code
           FROM catalog_models cm
           LEFT JOIN storefront_product_links spl
             ON spl.tenant_id = cm.tenant_id AND spl.connection_id = cm.connection_id
            AND spl.storefront_id = ? AND spl.group_key = cm.group_key
           WHERE cm.tenant_id = ? AND cm.connection_id = ?
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) IN (${placeholders})`,
        )
          .bind(sfRow.id, tenantId, connectionId, ...approvedExtIds)
          .all<LinkedModelRow>()
      : await c.env.DB.prepare(
          `SELECT spl.group_key,
                  COALESCE(cm.product_code, '') AS product_code,
                  COALESCE(cm.color_code, '') AS color_code,
                  COALESCE(cm.custom_title, '') AS custom_title,
                  spl.external_product_id,
                  spl.external_product_code
           FROM storefront_product_links spl
           LEFT JOIN catalog_models cm
             ON cm.tenant_id = spl.tenant_id AND cm.connection_id = spl.connection_id AND cm.group_key = spl.group_key
           WHERE spl.tenant_id = ? AND spl.connection_id = ? AND spl.storefront_id = ?
             AND spl.external_product_id IN (${placeholders})`,
        )
          .bind(tenantId, connectionId, sfRow.id, ...approvedExtIds)
          .all<LinkedModelRow>();
    targetModels = rows.results;
    totalLinkedProducts = targetModels.length;
  } else {
    const countRow = allowCatalogFallback
      ? await c.env.DB.prepare(
          `SELECT COUNT(*) AS cnt
           FROM catalog_models cm
           LEFT JOIN storefront_product_links spl
             ON spl.tenant_id = cm.tenant_id AND spl.connection_id = cm.connection_id
            AND spl.storefront_id = ? AND spl.group_key = cm.group_key
           WHERE cm.tenant_id = ? AND cm.connection_id = ?
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) IS NOT NULL
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) != ''`,
        )
          .bind(sfRow.id, tenantId, connectionId)
          .first<{ cnt: number }>()
      : await c.env.DB.prepare(
          `SELECT COUNT(*) AS cnt
           FROM storefront_product_links
           WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ?
             AND external_product_id IS NOT NULL AND external_product_id != ''`,
        )
          .bind(tenantId, connectionId, sfRow.id)
          .first<{ cnt: number }>();
    totalLinkedProducts = Number(countRow?.cnt ?? 0);

    const rows = allowCatalogFallback
      ? await c.env.DB.prepare(
          `SELECT cm.group_key,
                  cm.product_code,
                  cm.color_code,
                  cm.custom_title,
                  COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) AS external_product_id,
                  COALESCE(NULLIF(spl.external_product_code, ''), cm.external_product_code) AS external_product_code
           FROM catalog_models cm
           LEFT JOIN storefront_product_links spl
             ON spl.tenant_id = cm.tenant_id AND spl.connection_id = cm.connection_id
            AND spl.storefront_id = ? AND spl.group_key = cm.group_key
           WHERE cm.tenant_id = ? AND cm.connection_id = ?
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) IS NOT NULL
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) != ''
           ORDER BY cm.updated_at DESC, cm.group_key ASC
           LIMIT ? OFFSET ?`,
        )
          .bind(sfRow.id, tenantId, connectionId, limit, offset)
          .all<LinkedModelRow>()
      : await c.env.DB.prepare(
          `SELECT spl.group_key,
                  COALESCE(cm.product_code, '') AS product_code,
                  COALESCE(cm.color_code, '') AS color_code,
                  COALESCE(cm.custom_title, '') AS custom_title,
                  spl.external_product_id,
                  spl.external_product_code
           FROM storefront_product_links spl
           LEFT JOIN catalog_models cm
             ON cm.tenant_id = spl.tenant_id AND cm.connection_id = spl.connection_id AND cm.group_key = spl.group_key
           WHERE spl.tenant_id = ? AND spl.connection_id = ? AND spl.storefront_id = ?
             AND spl.external_product_id IS NOT NULL AND spl.external_product_id != ''
           ORDER BY spl.updated_at DESC, spl.group_key ASC
           LIMIT ? OFFSET ?`,
        )
          .bind(tenantId, connectionId, sfRow.id, limit, offset)
          .all<LinkedModelRow>();
    targetModels = rows.results;
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
    const batchUsedCodes = new Set<string>();
    const allChanges: VariantRepairChangeItem[] = [];
    const allCodeMismatches: string[] = [];
    const issueCounts: Record<VariantRepairCheckType, number> = {
      color_size: 0,
      ws_code: 0,
      missing_sku: 0,
      invalid_discount: 0,
      show_with_discount: 0,
    };
    const plannedByProduct = new Map<string, { readonly model: LinkedModelRow; readonly changes: TsoftV3PlannedVariantRepair[] }>();
    const plannedDiscountsByProduct = new Map<string, { readonly model: LinkedModelRow; readonly changes: VariantRepairChangeItem[]; readonly liveVariants: Awaited<ReturnType<typeof tsoftFetchVariantsByProductId>> }>();
    const plannedShowWithDiscountByProduct = new Map<string, { readonly model: LinkedModelRow; readonly change: VariantRepairChangeItem; readonly liveParent: TsoftProductRecord }>();

    const runStructCheck =
      selectedCheckSet.has("color_size") || selectedCheckSet.has("ws_code") || selectedCheckSet.has("missing_sku");
    const runDiscountCheck = selectedCheckSet.has("invalid_discount");
    const runShowWithDiscountCheck = selectedCheckSet.has("show_with_discount");

    let scannedProducts = 0;
    let affectedProducts = 0;
    let untouchedHealthyProducts = 0;
    let unreadableProducts = 0;
    let unmatchedProducts = 0;
    let skippedConflictedVariants = 0;

    for (const model of targetModels) {
      const extId = model.external_product_id.trim();
      if (!extId) continue;
      scannedProducts += 1;

      // A1: Load ERP SKUs via shared helper (never referencing nonexistent erp_sku_state.group_key)
      const erpSkus = await queryModelErpSkus(
        c.env.DB,
        tenantId,
        connectionId,
        model.group_key,
        model.product_code,
        model.color_code,
      );
      if (erpSkus.length === 0) {
        unmatchedProducts += 1;
        continue;
      }

      // A2: Separate unreadable (503/network) products from healthy products
      let liveVariants: Awaited<ReturnType<typeof tsoftFetchVariantsByProductId>>;
      try {
        liveVariants = await tsoftFetchVariantsByProductId(sfRow.store_domain, sfRow.api_version, token, extId);
      } catch {
        unreadableProducts += 1;
        continue;
      }
      if (liveVariants.length === 0) {
        unmatchedProducts += 1;
        continue;
      }

      let liveParent: TsoftProductRecord | null = null;
      let mainCode = model.external_product_code.trim();
      if (!mainCode || runShowWithDiscountCheck) {
        try {
          liveParent = await tsoftFetchSingleProduct(sfRow.store_domain, sfRow.api_version, token, extId);
        } catch {
          if (runShowWithDiscountCheck) {
            unreadableProducts += 1;
            continue;
          }
        }
        if (!mainCode) {
          mainCode = (liveParent?.productCode ?? "").trim();
        }
      }
      if (!mainCode) {
        const colorPart = model.color_code.trim();
        const pc = model.product_code.trim();
        mainCode = (
          colorPart && colorPart.toUpperCase() !== "STD" && !pc.toUpperCase().endsWith(`-${colorPart.toUpperCase()}`)
            ? `${pc.slice(0, Math.max(1, 30 - colorPart.length - 1))}-${colorPart}`
            : pc
        ).slice(0, 30);
      }

      const displayProductName = model.custom_title.trim() || erpSkus[0]?.product_name?.trim() || model.product_code;
      const productCodeClean = model.product_code || model.group_key.split("::")[0] || "";
      const defaultColorLabel = erpSkus[0]?.color_name?.trim() || model.color_code.trim() || "";
      let productMatchedUnique = 0;
      let productHadAnyChange = false;

      if (runStructCheck) {
        const plan = planTsoftV3VariantRepairs({
          storefrontId: sfRow.id,
          groupKey: model.group_key,
          productCode: productCodeClean,
          productName: displayProductName,
          externalProductId: extId,
          mainProductCode: mainCode,
          liveVariants,
          erpSkus: erpSkus.map((s) => ({
            barcode: s.barcode,
            colorName: s.color_name ?? "",
            colorCode: s.color_code ?? "",
            sizeName: s.size_name ?? "",
            sizeCode: s.size_code ?? "",
          })),
          batchUsedCodes,
          includeColorSize: selectedCheckSet.has("color_size"),
          includeWsCode: selectedCheckSet.has("ws_code"),
          includeMissingSku: selectedCheckSet.has("missing_sku"),
        });
        skippedConflictedVariants += plan.skippedConflictedVariants;
        productMatchedUnique = Math.max(productMatchedUnique, plan.matchedUniqueVariants);
        if (plan.codeMismatches && plan.codeMismatches.length > 0) {
          allCodeMismatches.push(...plan.codeMismatches);
        }
        if (plan.changes.length > 0) {
          productHadAnyChange = true;
          for (const ch of plan.changes) {
            allChanges.push(ch);
            const types = ch.issueTypes ?? (ch.issueType ? [ch.issueType] : []);
            for (const t of types) issueCounts[t] += 1;
          }
          plannedByProduct.set(extId, { model, changes: [...plan.changes] });
        }
      }

      if (runDiscountCheck) {
        const discPlan = planInvalidVariantDiscountRepairs({
          storefrontId: sfRow.id,
          groupKey: model.group_key,
          productCode: productCodeClean,
          productName: displayProductName,
          externalProductId: extId,
          liveVariants,
          erpSkus,
        });
        productMatchedUnique = Math.max(productMatchedUnique, discPlan.matchedUniqueVariants);
        if (!runStructCheck) {
          skippedConflictedVariants += discPlan.skippedConflictedVariants;
        }
        if (discPlan.changes.length > 0) {
          productHadAnyChange = true;
          const discItems: VariantRepairChangeItem[] = [];
          for (const d of discPlan.changes) {
            const item: VariantRepairChangeItem = {
              storefrontId: sfRow.id,
              groupKey: d.groupKey,
              productCode: d.productCode,
              productName: d.productName,
              externalProductId: d.externalProductId,
              variantId: d.variantId,
              barcode: d.barcode,
              oldColor: defaultColorLabel,
              newColor: defaultColorLabel,
              oldSize: d.sizeLabel,
              newSize: d.sizeLabel,
              oldWsCode: "",
              newWsCode: "",
              needsColorSizeFix: false,
              needsCodeFix: false,
              reasons: [d.reason],
              issueType: "invalid_discount",
              issueTypes: ["invalid_discount"],
              currentValue: `Satış: ${d.oldSalePrice} / İnd: ${d.oldSalePriceDiscount}`,
              proposedValue: `Satış: ${d.newSalePrice} / İnd: ${d.newSalePriceDiscount}`,
              needsDiscountFix: true,
              oldSalePrice: d.oldSalePrice,
              oldSalePriceDiscount: d.oldSalePriceDiscount,
              newSalePrice: d.newSalePrice,
              newSalePriceDiscount: d.newSalePriceDiscount,
            };
            allChanges.push(item);
            discItems.push(item);
            issueCounts.invalid_discount += 1;
          }
          plannedDiscountsByProduct.set(extId, { model, changes: discItems, liveVariants });
        }
      }

      if (runShowWithDiscountCheck && liveParent) {
        if (productMatchedUnique === 0) {
          const erpByBc = new Map(erpSkus.map((s) => [s.barcode.trim().toUpperCase(), s]));
          const { matchedByVariantId } = buildUniqueVariantMatches(liveVariants, erpByBc);
          productMatchedUnique = matchedByVariantId.size;
        }
        if (productMatchedUnique > 0) {
          // Equal prices (salePrice === salePriceDiscount) and corrupt higher prices (> salePrice) are NEVER real discounts;
          // valid manual campaigns (< salePrice && > 0) ARE real discounts.
          const validVariantDiscountTl = computeRemainingVariantDiscountTl(liveVariants);
          const parentHasRealDiscount =
            liveParent.discountPrice > 0 &&
            liveParent.price > 0 &&
            Math.round(liveParent.discountPrice * 10000) < Math.round(liveParent.price * 10000);
          const expectedShowWithDiscount = validVariantDiscountTl > 0 || parentHasRealDiscount;
          if (liveParent.showWithDiscount !== expectedShowWithDiscount) {
            productHadAnyChange = true;
            const currentLabel =
              liveParent.showWithDiscount === true
                ? "İndirimli Göster: Açık"
                : liveParent.showWithDiscount === false
                  ? "İndirimli Göster: Kapalı"
                  : "İndirimli Göster: Belirsiz";
            const proposedLabel = expectedShowWithDiscount ? "İndirimli Göster: Açık" : "İndirimli Göster: Kapalı";
            const swdItem: VariantRepairChangeItem = {
              storefrontId: sfRow.id,
              groupKey: model.group_key,
              productCode: productCodeClean,
              productName: displayProductName,
              externalProductId: extId,
              variantId: "__PARENT__",
              barcode: mainCode || productCodeClean,
              oldColor: defaultColorLabel,
              newColor: defaultColorLabel,
              oldSize: "Ana Ürün",
              newSize: "Ana Ürün",
              oldWsCode: mainCode,
              newWsCode: mainCode,
              needsColorSizeFix: false,
              needsCodeFix: false,
              reasons: [expectedShowWithDiscount ? "Geçerli indirim mevcut ancak İndirimli Göster kapalı" : "Geçerli indirim yok ancak İndirimli Göster açık"],
              issueType: "show_with_discount",
              issueTypes: ["show_with_discount"],
              currentValue: currentLabel,
              proposedValue: proposedLabel,
              needsShowWithDiscountFix: true,
              oldShowWithDiscount: liveParent.showWithDiscount,
              newShowWithDiscount: expectedShowWithDiscount,
            };
            allChanges.push(swdItem);
            issueCounts.show_with_discount += 1;
            plannedShowWithDiscountByProduct.set(extId, { model, change: swdItem, liveParent });
          }
        }
      }

      if (productMatchedUnique === 0) {
        unmatchedProducts += 1;
        continue;
      }
      if (!productHadAnyChange) {
        untouchedHealthyProducts += 1;
        continue;
      }
      affectedProducts += 1;
    }

    const hasMore = !singleGroupKey && offset + targetModels.length < totalLinkedProducts;

    if (mode === "preview") {
      const statusBits = [
        `${scannedProducts} ürün tarandı`,
        allChanges.length > 0 ? `${affectedProducts} üründe ${allChanges.length} hatalı kayıt bulundu` : "hatalı kayıt bulunmadı",
        `${untouchedHealthyProducts} sağlıklı`,
        unreadableProducts > 0 ? `${unreadableProducts} okunamadı` : "",
        unmatchedProducts > 0 ? `${unmatchedProducts} eşleşmedi` : "",
        allCodeMismatches.length > 0 ? `Kod uyuşmazlığı (${allCodeMismatches.length}): ${allCodeMismatches.slice(0, 3).join("; ")}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const previewRes: StorefrontRepairVariantsResult = {
        mode: "preview",
        totalLinkedProducts,
        offset,
        limit,
        hasMore,
        scannedProducts,
        affectedProducts,
        untouchedHealthyProducts,
        unreadableProducts,
        unmatchedProducts,
        skippedConflictedVariants,
        changes: allChanges,
        repairedCount: 0,
        failedCount: 0,
        skippedCount: 0,
        selectedCheckTypes,
        issueCounts,
        results: [],
        message: statusBits,
      };
      return c.json({ ok: true, data: previewRes });
    }

    // mode === "apply": bind user approval to exact previewed snapshot values; reject/skip drifted items (A3)
    const batchId = body?.batchId?.trim() || crypto.randomUUID();
    let repairedCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    const applyResults: VariantRepairApplyItemResult[] = [];
    const matchedApprovedKeys = new Set<string>();
    const appliedPlannedChanges: VariantRepairChangeItem[] = [];

    const snapshotMatchesPlan = (snap: VariantRepairApprovalSnapshot, plan: TsoftV3PlannedVariantRepair): string | null => {
      if (snap.barcode.trim().toUpperCase() !== plan.barcode.trim().toUpperCase()) {
        return `Barkod değişmiş (onaylanan ${snap.barcode}, güncel ${plan.barcode})`;
      }
      if (snap.needsColorSizeFix !== plan.needsColorSizeFix || snap.needsCodeFix !== plan.needsCodeFix) {
        return "Onarım kapsamı önizlemeden sonra değişmiş";
      }
      if (
        snap.oldColor.trim().toUpperCase() !== plan.oldColor.trim().toUpperCase() ||
        snap.newColor.trim().toUpperCase() !== plan.newColor.trim().toUpperCase() ||
        snap.oldSize.trim().toUpperCase() !== plan.oldSize.trim().toUpperCase() ||
        snap.newSize.trim().toUpperCase() !== plan.newSize.trim().toUpperCase()
      ) {
        return `Renk/Beden değerleri önizlemeden sonra değişmiş (onaylanan ${snap.oldColor}/${snap.oldSize}→${snap.newColor}/${snap.newSize}, güncel ${plan.oldColor}/${plan.oldSize}→${plan.newColor}/${plan.newSize})`;
      }
      if (
        snap.oldWsCode.trim().toUpperCase() !== plan.oldWsCode.trim().toUpperCase() ||
        snap.newWsCode.trim().toUpperCase() !== plan.newWsCode.trim().toUpperCase()
      ) {
        return `Webservis Kodu önizlemeden sonra değişmiş (onaylanan ${snap.oldWsCode}→${snap.newWsCode}, güncel ${plan.oldWsCode}→${plan.newWsCode})`;
      }
      return null;
    };

    // 1. Apply structural / Webservis Kodu / missing SKU repairs via tsoftV3ApplyVariantRepairs (never touches prices/stock)
    for (const [extId, entry] of plannedByProduct.entries()) {
      const verifiedToApply: TsoftV3PlannedVariantRepair[] = [];
      for (const ch of entry.changes) {
        const key = buildApprovalKey(extId, ch.variantId, ch.issueType);
        const snap = approvedByKey.get(key);
        if (!snap) continue;
        matchedApprovedKeys.add(key);
        const driftReason = snapshotMatchesPlan(snap, ch);
        if (driftReason) {
          failedCount += 1;
          skippedCount += 1;
          applyResults.push({
            variantId: ch.variantId,
            externalProductId: extId,
            barcode: ch.barcode,
            productCode: ch.productCode,
            verified: false,
            status: "skipped",
            ...(ch.issueType ? { issueType: ch.issueType } : {}),
            error: `Önizleme sonrası veri değiştiği için güncelleme engellendi: ${driftReason}`,
          });
          continue;
        }
        verifiedToApply.push(ch);
        appliedPlannedChanges.push(ch);
      }

      if (verifiedToApply.length === 0) continue;

      const res = await tsoftV3ApplyVariantRepairs({
        storeDomain: sfRow.store_domain,
        apiVersion: sfRow.api_version,
        accessToken: token,
        externalProductId: extId,
        plannedChanges: verifiedToApply,
      });
      repairedCount += res.repairedCount;
      failedCount += res.failedCount;
      const appliedAt = new Date().toISOString();

      for (const r of res.results) {
        let snapshotId: string | undefined;
        if (r.verified) {
          snapshotId = crypto.randomUUID();
          await c.env.DB.prepare(
            `INSERT INTO variant_repair_snapshots (
               id, batch_id, tenant_id, connection_id, storefront_id, group_key, product_code,
               external_product_id, variant_id, barcode,
               old_type_id1, old_type_id2, old_sku, old_variant_code,
               new_type_id1, new_type_id2, new_sku, new_variant_code,
               repair_kind, status, applied_by, applied_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'variant_code', 'applied', 'user', ?)`,
          )
            .bind(
              snapshotId,
              batchId,
              tenantId,
              connectionId,
              sfRow.id,
              entry.model.group_key,
              r.productCode,
              r.externalProductId,
              r.variantId,
              r.barcode,
              r.oldTypeId1 ?? null,
              r.oldTypeId2 ?? null,
              r.oldSku ?? "",
              r.oldVariantCode ?? "",
              r.newTypeId1 ?? null,
              r.newTypeId2 ?? null,
              r.newSku ?? "",
              r.newVariantCode ?? "",
              appliedAt,
            )
            .run();
        }
        const matchedItem = verifiedToApply.find((v) => v.variantId === r.variantId);
        applyResults.push({
          variantId: r.variantId,
          externalProductId: r.externalProductId,
          barcode: r.barcode,
          productCode: r.productCode,
          verified: r.verified,
          status: r.verified ? "repaired" : "failed",
          ...(matchedItem?.issueType ? { issueType: matchedItem.issueType } : {}),
          ...(snapshotId ? { snapshotId } : {}),
          ...(r.error ? { error: r.error } : {}),
        });
      }
    }

    // 2. Apply approved invalid_discount repairs (minimal price-only PATCH + read-back verification + snapshot)
    for (const [extId, entry] of plannedDiscountsByProduct.entries()) {
      const liveById = new Map(entry.liveVariants.map((v) => [v.id, v]));
      const patchedDiscounts: VariantRepairChangeItem[] = [];
      for (const ch of entry.changes) {
        const key = buildApprovalKey(extId, ch.variantId, "invalid_discount");
        const snap = approvedByKey.get(key);
        if (!snap) continue;
        matchedApprovedKeys.add(key);
        const live = liveById.get(ch.variantId);
        const drifted =
          !live ||
          snap.oldSalePrice === undefined ||
          snap.oldSalePriceDiscount === undefined ||
          snap.newSalePrice === undefined ||
          snap.newSalePriceDiscount === undefined ||
          pricesDifferAt4Decimals(live.salePrice, snap.oldSalePrice) ||
          pricesDifferAt4Decimals(live.salePriceDiscount, snap.oldSalePriceDiscount) ||
          pricesDifferAt4Decimals(ch.newSalePrice, snap.newSalePrice) ||
          pricesDifferAt4Decimals(ch.newSalePriceDiscount, snap.newSalePriceDiscount);
        if (drifted) {
          failedCount += 1;
          skippedCount += 1;
          applyResults.push({
            variantId: ch.variantId,
            externalProductId: extId,
            barcode: ch.barcode,
            productCode: ch.productCode,
            verified: false,
            status: "skipped",
            issueType: "invalid_discount",
            error: "Önizleme sonrası fiyat verisi değiştiği için güncelleme atlandı.",
          });
          continue;
        }
        const pricePatch: Record<string, unknown> = { salePriceDiscount: ch.newSalePriceDiscount };
        if (ch.newSalePrice !== undefined && pricesDifferAt4Decimals(live.salePrice, ch.newSalePrice)) {
          pricePatch.salePrice = ch.newSalePrice;
        }
        try {
          await tsoftPatchVariant(sfRow.store_domain, sfRow.api_version, token, ch.variantId, pricePatch);
          patchedDiscounts.push(ch);
          appliedPlannedChanges.push(ch);
        } catch (patchErr) {
          failedCount += 1;
          applyResults.push({
            variantId: ch.variantId,
            externalProductId: extId,
            barcode: ch.barcode,
            productCode: ch.productCode,
            verified: false,
            status: "failed",
            issueType: "invalid_discount",
            error: patchErr instanceof Error ? patchErr.message : "Fiyat PATCH hatası",
          });
        }
      }
      if (patchedDiscounts.length > 0) {
        let verifiedById = new Map<string, (typeof entry.liveVariants)[number]>();
        try {
          const fresh = await tsoftFetchVariantsByProductId(sfRow.store_domain, sfRow.api_version, token, extId);
          verifiedById = new Map(fresh.map((v) => [v.id, v]));
        } catch {
          verifiedById = new Map();
        }
        const appliedAt = new Date().toISOString();
        for (const ch of patchedDiscounts) {
          const v = verifiedById.get(ch.variantId);
          const verified = Boolean(
            v &&
              ch.newSalePrice !== undefined &&
              ch.newSalePriceDiscount !== undefined &&
              !pricesDifferAt4Decimals(v.salePrice, ch.newSalePrice) &&
              !pricesDifferAt4Decimals(v.salePriceDiscount, ch.newSalePriceDiscount),
          );
          let snapshotId: string | undefined;
          if (verified) {
            repairedCount += 1;
            snapshotId = crypto.randomUUID();
            await c.env.DB.prepare(
              `INSERT INTO variant_repair_snapshots (
                 id, batch_id, tenant_id, connection_id, storefront_id, group_key, product_code,
                 external_product_id, variant_id, barcode,
                 old_type_id1, old_type_id2, old_sku, old_variant_code,
                 new_type_id1, new_type_id2, new_sku, new_variant_code,
                 repair_kind, old_sale_price, old_sale_price_discount, new_sale_price, new_sale_price_discount,
                 status, applied_by, applied_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '', '', NULL, NULL, '', '', 'invalid_discount', ?, ?, ?, ?, 'applied', 'user', ?)`,
            )
              .bind(
                snapshotId,
                batchId,
                tenantId,
                connectionId,
                sfRow.id,
                entry.model.group_key,
                ch.productCode,
                extId,
                ch.variantId,
                ch.barcode,
                ch.oldSalePrice ?? null,
                ch.oldSalePriceDiscount ?? null,
                ch.newSalePrice ?? null,
                ch.newSalePriceDiscount ?? null,
                appliedAt,
              )
              .run();
          } else {
            failedCount += 1;
          }
          applyResults.push({
            variantId: ch.variantId,
            externalProductId: extId,
            barcode: ch.barcode,
            productCode: ch.productCode,
            verified,
            status: verified ? "repaired" : "failed",
            issueType: "invalid_discount",
            ...(snapshotId ? { snapshotId } : {}),
            ...(!verified ? { error: "Güncelleme sonrası T-Soft geri okuma doğrulaması başarısız oldu." } : {}),
          });
        }
      }
    }

    // 3. Apply approved show_with_discount repairs (only showWithDiscount flag + read-back verification + snapshot)
    for (const [extId, entry] of plannedShowWithDiscountByProduct.entries()) {
      const ch = entry.change;
      const key = buildApprovalKey(extId, ch.variantId, "show_with_discount");
      const snap = approvedByKey.get(key);
      if (!snap) continue;
      matchedApprovedKeys.add(key);
      const drifted =
        snap.oldShowWithDiscount !== entry.liveParent.showWithDiscount ||
        snap.newShowWithDiscount !== ch.newShowWithDiscount ||
        ch.newShowWithDiscount === undefined;
      if (drifted) {
        failedCount += 1;
        skippedCount += 1;
        applyResults.push({
          variantId: ch.variantId,
          externalProductId: extId,
          barcode: ch.barcode,
          productCode: ch.productCode,
          verified: false,
          status: "skipped",
          issueType: "show_with_discount",
          error: "Önizleme sonrası İndirimli Göster durumu değiştiği için güncelleme atlandı.",
        });
        continue;
      }
      try {
        const patchRes = await tsoftPatchProductWithDiscountFallback(
          sfRow.store_domain,
          sfRow.api_version,
          token,
          extId,
          {},
          ch.newShowWithDiscount,
        );
        if (!patchRes.showWithDiscountSaved) {
          throw new Error(patchRes.showWithDiscountError || "İndirimli Göster güncellenemedi");
        }
        const readBack = await tsoftFetchSingleProduct(sfRow.store_domain, sfRow.api_version, token, extId);
        const verified = Boolean(readBack && readBack.showWithDiscount === ch.newShowWithDiscount);
        let snapshotId: string | undefined;
        if (verified) {
          repairedCount += 1;
          appliedPlannedChanges.push(ch);
          snapshotId = crypto.randomUUID();
          await c.env.DB.prepare(
            `INSERT INTO variant_repair_snapshots (
               id, batch_id, tenant_id, connection_id, storefront_id, group_key, product_code,
               external_product_id, variant_id, barcode,
               old_type_id1, old_type_id2, old_sku, old_variant_code,
               new_type_id1, new_type_id2, new_sku, new_variant_code,
               repair_kind, old_show_with_discount, new_show_with_discount,
               status, applied_by, applied_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '', '', NULL, NULL, '', '', 'show_with_discount', ?, ?, 'applied', 'user', ?)`,
          )
            .bind(
              snapshotId,
              batchId,
              tenantId,
              connectionId,
              sfRow.id,
              entry.model.group_key,
              ch.productCode,
              extId,
              ch.variantId,
              ch.barcode,
              ch.oldShowWithDiscount === true ? 1 : 0,
              ch.newShowWithDiscount === true ? 1 : 0,
              new Date().toISOString(),
            )
            .run();
        } else {
          failedCount += 1;
        }
        applyResults.push({
          variantId: ch.variantId,
          externalProductId: extId,
          barcode: ch.barcode,
          productCode: ch.productCode,
          verified,
          status: verified ? "repaired" : "failed",
          issueType: "show_with_discount",
          ...(snapshotId ? { snapshotId } : {}),
          ...(!verified ? { error: "Güncelleme sonrası T-Soft geri okuma doğrulaması başarısız oldu." } : {}),
        });
      } catch (swdErr) {
        failedCount += 1;
        applyResults.push({
          variantId: ch.variantId,
          externalProductId: extId,
          barcode: ch.barcode,
          productCode: ch.productCode,
          verified: false,
          status: "failed",
          issueType: "show_with_discount",
          error: swdErr instanceof Error ? swdErr.message : "İndirimli Göster PATCH hatası",
        });
      }
    }

    // Any approved snapshot that was no longer in the freshly planned changes (drifted, unreadable, or disappeared) MUST fail/skip explicitly
    for (const [key, snap] of approvedByKey.entries()) {
      if (matchedApprovedKeys.has(key)) continue;
      failedCount += 1;
      skippedCount += 1;
      applyResults.push({
        variantId: snap.variantId,
        externalProductId: snap.externalProductId,
        barcode: snap.barcode,
        productCode: "",
        verified: false,
        status: "skipped",
        ...(snap.issueType ? { issueType: snap.issueType } : {}),
        error: "Onaylanan kayıt güncel taramada bulunamadı veya canlı/ERP verisi önizlemeden sonra değişmiş (güncelleme engellendi).",
      });
    }

    const applyResponse: StorefrontRepairVariantsResult = {
      mode: "apply",
      ...(repairedCount > 0 ? { batchId } : {}),
      totalLinkedProducts,
      offset,
      limit,
      hasMore: false,
      scannedProducts,
      affectedProducts,
      untouchedHealthyProducts,
      unreadableProducts,
      unmatchedProducts,
      skippedConflictedVariants,
      changes: appliedPlannedChanges,
      repairedCount,
      failedCount,
      skippedCount,
      selectedCheckTypes,
      issueCounts,
      results: applyResults,
      message:
        failedCount === 0 && repairedCount > 0
          ? `${repairedCount} kayıt yerinde güncellendi ve T-Soft'tan geri okuma ile doğrulandı.`
          : repairedCount === 0 && failedCount > 0
            ? `${failedCount} kayıt güncellenemedi veya önizleme sonrası değiştiği için atlandı.`
            : `${repairedCount} kayıt doğrulandı, ${failedCount} kayıt güncellenemedi${skippedCount > 0 ? ` (${skippedCount} atlandı)` : ""}.`,
    };
    return c.json({ ok: true, data: applyResponse });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Varyant onarım işlemi başarısız.";
    return c.json({ ok: false, error: { code: "TSOFT_REPAIR_FAILED", message: msg, retryable: true } }, 502);
  }
});

/**
 * Preview & user-approved bulk repair for existing variants whose T-Soft `salePriceDiscount` is strictly
 * greater than their VAT-excluded normal price (e.g. VAT-inclusive price leaked into `salePriceDiscount`).
 * Never deletes/recreates products or variants, never touches healthy products, valid manual campaigns,
 * stock, images, categories, SEO, color, size, barcode, or SKU.
 */
storefrontRoutes.post("/:id/repair-invalid-discounts", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json({ ok: false, error: { code: "CONFIG_ERROR", message: "DB veya anahtar eksik.", retryable: false } }, 503);
  }
  const tenantId = c.get("tenantId");
  const storefrontId = c.req.param("id");
  const body = await c.req
    .json<{
      readonly connectionId?: string;
      readonly mode?: "preview" | "apply";
      readonly groupKey?: string;
      readonly offset?: number;
      readonly limit?: number;
      readonly approvedChanges?: ReadonlyArray<{
        readonly externalProductId: string;
        readonly variantId: string;
        readonly barcode: string;
        readonly oldSalePrice: number;
        readonly oldSalePriceDiscount: number;
        readonly newSalePrice: number;
        readonly newSalePriceDiscount: number;
      }>;
    }>()
    .catch(() => null);
  const connectionId = body?.connectionId?.trim() ?? "";
  const mode = body?.mode === "apply" ? "apply" : "preview";
  if (!connectionId) {
    return c.json({ ok: false, error: { code: "VALIDATION_ERROR", message: "connectionId zorunludur.", retryable: false } }, 400);
  }

  const sfRow = await c.env.DB.prepare(
    `SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`,
  )
    .bind(tenantId, storefrontId)
    .first<StorefrontDbRow>();
  if (!sfRow) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Mağaza bağlantısı bulunamadı.", retryable: false } }, 404);
  }
  if (sfRow.erp_connection_id !== connectionId) {
    return c.json(
      { ok: false, error: { code: "CONNECTION_MISMATCH", message: "Mağaza bağlantısı seçili ERP bağlantısıyla eşleşmiyor.", retryable: false } },
      400,
    );
  }

  const approvedByKey = new Map<string, NonNullable<NonNullable<typeof body>["approvedChanges"]>[number]>();
  if (mode === "apply") {
    const rawApproved = Array.isArray(body?.approvedChanges) ? body.approvedChanges : [];
    if (rawApproved.length === 0) {
      return c.json(
        { ok: false, error: { code: "VALIDATION_ERROR", message: "Uygulama için önizlemeden onaylanmış en az bir varyant seçilmelidir.", retryable: false } },
        400,
      );
    }
    for (const snap of rawApproved) {
      const extId = String(snap?.externalProductId ?? "").trim();
      const varId = String(snap?.variantId ?? "").trim();
      if (extId && varId) approvedByKey.set(`${extId}::${varId}`, snap);
    }
    if (approvedByKey.size === 0) {
      return c.json(
        { ok: false, error: { code: "VALIDATION_ERROR", message: "Geçerli onay kaydı bulunamadı.", retryable: false } },
        400,
      );
    }
  }

  const singleGroupKey = body?.groupKey?.trim() ?? "";
  const offset = Math.max(0, Math.floor(Number(body?.offset ?? 0) || 0));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(body?.limit ?? 60) || 60)));

  interface DiscountLinkedModelRow {
    readonly group_key: string;
    readonly product_code: string;
    readonly color_code: string;
    readonly custom_title: string;
    readonly external_product_id: string;
  }

  const activeStorefrontsRes = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM storefront_connections WHERE tenant_id = ? AND erp_connection_id = ? AND is_enabled = 1`,
  )
    .bind(tenantId, connectionId)
    .first<{ cnt: number }>();
  const allowCatalogFallback = Number(activeStorefrontsRes?.cnt ?? 0) <= 1;

  let targetModels: DiscountLinkedModelRow[] = [];
  let totalLinkedProducts = 0;

  if (singleGroupKey) {
    const singleRow = allowCatalogFallback
      ? await c.env.DB.prepare(
          `SELECT cm.group_key, cm.product_code, cm.color_code, cm.custom_title,
                  COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) AS external_product_id
           FROM catalog_models cm
           LEFT JOIN storefront_product_links spl
             ON spl.tenant_id = cm.tenant_id AND spl.connection_id = cm.connection_id
            AND spl.storefront_id = ? AND spl.group_key = cm.group_key
           WHERE cm.tenant_id = ? AND cm.connection_id = ? AND cm.group_key = ?
           LIMIT 1`,
        )
          .bind(sfRow.id, tenantId, connectionId, singleGroupKey)
          .first<DiscountLinkedModelRow>()
      : await c.env.DB.prepare(
          `SELECT spl.group_key, COALESCE(cm.product_code, '') AS product_code, COALESCE(cm.color_code, '') AS color_code,
                  COALESCE(cm.custom_title, '') AS custom_title, spl.external_product_id
           FROM storefront_product_links spl
           LEFT JOIN catalog_models cm
             ON cm.tenant_id = spl.tenant_id AND cm.connection_id = spl.connection_id AND cm.group_key = spl.group_key
           WHERE spl.tenant_id = ? AND spl.connection_id = ? AND spl.storefront_id = ? AND spl.group_key = ?
           LIMIT 1`,
        )
          .bind(tenantId, connectionId, sfRow.id, singleGroupKey)
          .first<DiscountLinkedModelRow>();
    if (singleRow?.external_product_id?.trim()) {
      targetModels = [singleRow];
      totalLinkedProducts = 1;
    }
  } else {
    const countRow = allowCatalogFallback
      ? await c.env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM catalog_models cm
           LEFT JOIN storefront_product_links spl
             ON spl.tenant_id = cm.tenant_id AND spl.connection_id = cm.connection_id
            AND spl.storefront_id = ? AND spl.group_key = cm.group_key
           WHERE cm.tenant_id = ? AND cm.connection_id = ?
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) IS NOT NULL
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) != ''`,
        )
          .bind(sfRow.id, tenantId, connectionId)
          .first<{ cnt: number }>()
      : await c.env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM storefront_product_links
           WHERE tenant_id = ? AND connection_id = ? AND storefront_id = ?
             AND external_product_id IS NOT NULL AND external_product_id != ''`,
        )
          .bind(tenantId, connectionId, sfRow.id)
          .first<{ cnt: number }>();
    totalLinkedProducts = Number(countRow?.cnt ?? 0);
    const rows = allowCatalogFallback
      ? await c.env.DB.prepare(
          `SELECT cm.group_key, cm.product_code, cm.color_code, cm.custom_title,
                  COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) AS external_product_id
           FROM catalog_models cm
           LEFT JOIN storefront_product_links spl
             ON spl.tenant_id = cm.tenant_id AND spl.connection_id = cm.connection_id
            AND spl.storefront_id = ? AND spl.group_key = cm.group_key
           WHERE cm.tenant_id = ? AND cm.connection_id = ?
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) IS NOT NULL
             AND COALESCE(NULLIF(spl.external_product_id, ''), cm.external_product_id) != ''
           ORDER BY cm.updated_at DESC, cm.group_key ASC
           LIMIT ? OFFSET ?`,
        )
          .bind(sfRow.id, tenantId, connectionId, limit, offset)
          .all<DiscountLinkedModelRow>()
      : await c.env.DB.prepare(
          `SELECT spl.group_key, COALESCE(cm.product_code, '') AS product_code, COALESCE(cm.color_code, '') AS color_code,
                  COALESCE(cm.custom_title, '') AS custom_title, spl.external_product_id
           FROM storefront_product_links spl
           LEFT JOIN catalog_models cm
             ON cm.tenant_id = spl.tenant_id AND cm.connection_id = spl.connection_id AND cm.group_key = spl.group_key
           WHERE spl.tenant_id = ? AND spl.connection_id = ? AND spl.storefront_id = ?
             AND spl.external_product_id IS NOT NULL AND spl.external_product_id != ''
           ORDER BY spl.updated_at DESC, spl.group_key ASC
           LIMIT ? OFFSET ?`,
        )
          .bind(tenantId, connectionId, sfRow.id, limit, offset)
          .all<DiscountLinkedModelRow>();
    targetModels = rows.results;
  }

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
    const allChanges: PlannedInvalidVariantDiscountRepair[] = [];
    const plannedByProduct = new Map<string, { readonly model: DiscountLinkedModelRow; readonly changes: PlannedInvalidVariantDiscountRepair[] }>();

    let scannedProducts = 0;
    let affectedProducts = 0;
    let untouchedHealthyProducts = 0;
    let unreadableProducts = 0;
    let unmatchedProducts = 0;
    let skippedConflictedVariants = 0;

    for (const model of targetModels) {
      const extId = model.external_product_id.trim();
      if (!extId) continue;
      scannedProducts += 1;

      const erpSkus = await queryModelErpSkus(
        c.env.DB,
        tenantId,
        connectionId,
        model.group_key,
        model.product_code,
        model.color_code,
      );
      if (erpSkus.length === 0) {
        unmatchedProducts += 1;
        continue;
      }

      let liveVariants: Awaited<ReturnType<typeof tsoftFetchVariantsByProductId>>;
      try {
        liveVariants = await tsoftFetchVariantsByProductId(sfRow.store_domain, sfRow.api_version, token, extId);
      } catch {
        unreadableProducts += 1;
        continue;
      }
      if (liveVariants.length === 0) {
        unmatchedProducts += 1;
        continue;
      }

      const displayProductName = model.custom_title.trim() || erpSkus[0]?.product_name?.trim() || model.product_code;
      const plan = planInvalidVariantDiscountRepairs({
        storefrontId: sfRow.id,
        groupKey: model.group_key,
        productCode: model.product_code || model.group_key.split("::")[0] || "",
        productName: displayProductName,
        externalProductId: extId,
        liveVariants,
        erpSkus,
      });

      skippedConflictedVariants += plan.skippedConflictedVariants;
      if (plan.matchedUniqueVariants === 0) {
        unmatchedProducts += 1;
        continue;
      }
      if (plan.changes.length === 0) {
        untouchedHealthyProducts += 1;
        continue;
      }

      affectedProducts += 1;
      for (const ch of plan.changes) allChanges.push(ch);
      plannedByProduct.set(extId, { model, changes: [...plan.changes] });
    }

    const hasMore = !singleGroupKey && offset + targetModels.length < totalLinkedProducts;
    if (mode === "preview") {
      return c.json({
        ok: true,
        data: {
          mode: "preview",
          totalLinkedProducts,
          offset,
          limit,
          hasMore,
          scannedProducts,
          affectedProducts,
          untouchedHealthyProducts,
          unreadableProducts,
          unmatchedProducts,
          skippedConflictedVariants,
          changes: allChanges,
          repairedCount: 0,
          failedCount: 0,
          results: [],
          message: `${scannedProducts} ürün tarandı · ${allChanges.length > 0 ? `${affectedProducts} üründe ${allChanges.length} hatalı indirimli varyant bulundu` : "hatalı indirimli varyant bulunmadı"} · ${untouchedHealthyProducts} sağlıklı`,
        },
      });
    }

    // mode === "apply": enforce drift guard against preview snapshot, PATCH price-only, verify via read-back
    let repairedCount = 0;
    let failedCount = 0;
    const results: Array<{
      readonly variantId: string;
      readonly externalProductId: string;
      readonly barcode: string;
      readonly productCode: string;
      readonly verified: boolean;
      readonly error?: string;
    }> = [];
    const matchedApprovedKeys = new Set<string>();
    const appliedChanges: PlannedInvalidVariantDiscountRepair[] = [];

    for (const [extId, entry] of plannedByProduct.entries()) {
      const toPatch: PlannedInvalidVariantDiscountRepair[] = [];
      for (const ch of entry.changes) {
        const key = `${extId}::${ch.variantId}`;
        const snap = approvedByKey.get(key);
        if (!snap) continue;
        matchedApprovedKeys.add(key);
        const drifted =
          snap.barcode.trim().toUpperCase() !== ch.barcode.trim().toUpperCase() ||
          pricesDifferAt4Decimals(snap.oldSalePrice, ch.oldSalePrice) ||
          pricesDifferAt4Decimals(snap.oldSalePriceDiscount, ch.oldSalePriceDiscount) ||
          pricesDifferAt4Decimals(snap.newSalePrice, ch.newSalePrice) ||
          pricesDifferAt4Decimals(snap.newSalePriceDiscount, ch.newSalePriceDiscount);
        if (drifted) {
          failedCount += 1;
          results.push({
            variantId: ch.variantId,
            externalProductId: extId,
            barcode: ch.barcode,
            productCode: ch.productCode,
            verified: false,
            error: "Önizleme sonrası fiyat verisi değiştiği için güncelleme engellendi.",
          });
          continue;
        }
        toPatch.push(ch);
      }
      if (toPatch.length === 0) continue;

      const patchedForProduct: PlannedInvalidVariantDiscountRepair[] = [];
      for (const ch of toPatch) {
        const attrs: Record<string, unknown> = {};
        if (pricesDifferAt4Decimals(ch.oldSalePrice, ch.newSalePrice)) {
          attrs.salePrice = ch.newSalePrice;
        }
        if (pricesDifferAt4Decimals(ch.oldSalePriceDiscount, ch.newSalePriceDiscount)) {
          attrs.salePriceDiscount = ch.newSalePriceDiscount;
        }
        if (Object.keys(attrs).length === 0) continue;
        try {
          await tsoftPatchVariant(sfRow.store_domain, sfRow.api_version, token, ch.variantId, attrs);
          patchedForProduct.push(ch);
        } catch (patchErr) {
          failedCount += 1;
          results.push({
            variantId: ch.variantId,
            externalProductId: extId,
            barcode: ch.barcode,
            productCode: ch.productCode,
            verified: false,
            error: patchErr instanceof Error ? patchErr.message : "Varyant fiyat güncelleme hatası",
          });
        }
      }

      if (patchedForProduct.length > 0) {
        let freshVariants: readonly Awaited<ReturnType<typeof tsoftFetchVariantsByProductId>>[number][] | null = null;
        try {
          freshVariants = await tsoftFetchVariantsByProductId(sfRow.store_domain, sfRow.api_version, token, extId);
        } catch (readErr) {
          for (const ch of patchedForProduct) {
            failedCount += 1;
            results.push({
              variantId: ch.variantId,
              externalProductId: extId,
              barcode: ch.barcode,
              productCode: ch.productCode,
              verified: false,
              error: `Güncelleme sonrası T-Soft doğrulama okuması başarısız: ${readErr instanceof Error ? readErr.message : "Servis hatası"}`,
            });
          }
          continue;
        }
        const freshById = new Map(freshVariants.map((fv) => [fv.id, fv]));
        for (const ch of patchedForProduct) {
          const fv = freshById.get(ch.variantId);
          const priceOk = fv !== undefined && !pricesDifferAt4Decimals(fv.salePrice, ch.newSalePrice);
          const discOk = fv !== undefined && !pricesDifferAt4Decimals(fv.salePriceDiscount, ch.newSalePriceDiscount);
          if (fv && priceOk && discOk) {
            repairedCount += 1;
            appliedChanges.push(ch);
            await upsertPersistentSubproductAddState(c.env.DB, {
              tenantId,
              connectionId,
              storefrontId: sfRow.id,
              externalProductId: extId,
              barcode: ch.barcode,
              status: "confirmed",
              confirmedStock: fv.stock,
              confirmedListTl: ch.newSalePrice,
              confirmedSaleTl: ch.isRealDiscount ? ch.newSalePriceDiscount : null,
            }).catch(() => null);
            results.push({
              variantId: ch.variantId,
              externalProductId: extId,
              barcode: ch.barcode,
              productCode: ch.productCode,
              verified: true,
            });
          } else {
            failedCount += 1;
            results.push({
              variantId: ch.variantId,
              externalProductId: extId,
              barcode: ch.barcode,
              productCode: ch.productCode,
              verified: false,
              error: `Geri okuma doğrulaması başarısız (okunan ${fv?.salePrice ?? "?"}/${fv?.salePriceDiscount ?? "?"}, beklenen ${ch.newSalePrice}/${ch.newSalePriceDiscount}).`,
            });
          }
        }
      }
    }

    for (const [key, snap] of approvedByKey.entries()) {
      if (matchedApprovedKeys.has(key)) continue;
      failedCount += 1;
      results.push({
        variantId: snap.variantId,
        externalProductId: snap.externalProductId,
        barcode: snap.barcode,
        productCode: "",
        verified: false,
        error: "Onaylanan varyant güncel taramada bulunamadı veya canlı/ERP verisi önizlemeden sonra değişmiş (güncelleme engellendi).",
      });
    }

    return c.json({
      ok: true,
      data: {
        mode: "apply",
        totalLinkedProducts,
        offset,
        limit,
        hasMore: false,
        scannedProducts,
        affectedProducts,
        untouchedHealthyProducts,
        unreadableProducts,
        unmatchedProducts,
        skippedConflictedVariants,
        changes: appliedChanges,
        repairedCount,
        failedCount,
        results,
        message:
          failedCount === 0 && repairedCount > 0
            ? `${repairedCount} varyantın hatalı indirimli fiyatı düzeltildi ve doğrulandı.`
            : `${repairedCount} varyant doğrulandı, ${failedCount} varyant güncellenemedi/engellendi.`,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Hatalı indirimli fiyat onarımı başarısız.";
    return c.json({ ok: false, error: { code: "TSOFT_DISCOUNT_REPAIR_FAILED", message: msg, retryable: true } }, 502);
  }
});
