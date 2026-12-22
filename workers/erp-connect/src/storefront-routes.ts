import { Hono } from "hono";
import {
  SaveStorefrontConnectionInputSchema,
  UpdateStorefrontRestV1InputSchema,
  type StorefrontAssignedFilter,
  type StorefrontConnectionSummary,
  type StorefrontCustomerGroup,
  type StorefrontLiveProductDetail,
  type StorefrontPullCategoriesResult,
  type StorefrontPullProductsResult,
  type StorefrontPushModelResult,
  type StorefrontPushStepResult,
} from "@omni-commerce/shared-contracts";
import { decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";
import {
  normalizeStoreDomain,
  tsoftBatchProductAction,
  tsoftCrossRelateProduct,
  tsoftFetchAllCategories,
  tsoftFetchFilterGroupsAndOptions,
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
import {
  tsoftV1FetchProductExtras,
  tsoftV1SyncProductCategories,
  tsoftV1SyncProductFilters,
  tsoftV1TestConnection,
  tsoftV1UpdateDealerVisibilityAndPrice,
  tsoftV1UpdateProductDetails,
  type TSoftV1ProductExtras,
} from "./tsoft-v1.js";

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
      await tsoftV1TestConnection(row.store_domain, user, pass);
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
          await tsoftV1TestConnection(row.store_domain, creds.restV1Username, creds.restV1Password);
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
    const finalImages =
      restV1Extras.images && restV1Extras.images.length > 0 ? restV1Extras.images : verifiedImages;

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
      relatedProducts: relatedProducts.filter((r) => r.id !== externalProductId),
      filterGroups,
      assignedFilters,
      ...(resolvedDealerPrice !== undefined ? { dealerPrice: resolvedDealerPrice } : {}),
      ...(resolvedDealerActive !== undefined ? { dealerActive: resolvedDealerActive } : {}),
      ...(resolvedDealerPrice === undefined && resolvedDealerActive === undefined && restV1Extras.dealerDebug
        ? { dealerDebug: restV1Extras.dealerDebug }
        : {}),
    };

    const shouldHealCategories = restV1Extras.categoryIds.length > 0;
    const hasLiveDealerPrice = resolvedDealerPrice !== undefined;
    const hasLiveDealerActive = resolvedDealerActive !== undefined;
    if (
      verifiedImages.length > 0 ||
      detail.descriptionHtml ||
      detail.desi > 0 ||
      detail.slug ||
      shouldHealCategories ||
      hasLiveDealerPrice ||
      hasLiveDealerActive
    ) {
      await c.env.DB.prepare(
        `UPDATE catalog_models
         SET description_html = CASE WHEN ? != '' THEN ? ELSE description_html END,
             images_json = CASE WHEN ? != '[]' THEN ? ELSE images_json END,
             desi = CASE WHEN ? > 0 THEN ? ELSE desi END,
             category_ids_json = CASE WHEN ? != '[]' THEN ? ELSE category_ids_json END,
             primary_category_id = CASE WHEN ? != '' THEN ? ELSE primary_category_id END,
             seo_slug = CASE WHEN ? != '' THEN ? ELSE seo_slug END,
             dealer_price_minor = CASE WHEN ? = 1 AND ? > 0 AND dealer_price_minor = 0 THEN ? ELSE dealer_price_minor END,
             dealer_active = CASE WHEN ? = 1 THEN (CASE WHEN dealer_price_minor > 0 OR ? > 0 THEN ? ELSE 0 END) ELSE dealer_active END,
             updated_at = ?
         WHERE tenant_id = ? AND connection_id = ? AND external_product_id = ?`,
      )
        .bind(
          detail.descriptionHtml,
          detail.descriptionHtml,
          JSON.stringify(verifiedImages),
          JSON.stringify(verifiedImages),
          detail.desi,
          detail.desi,
          shouldHealCategories ? JSON.stringify(mergedCategoryIds) : "[]",
          shouldHealCategories ? JSON.stringify(mergedCategoryIds) : "[]",
          primaryCategoryId,
          primaryCategoryId,
          detail.slug,
          detail.slug,
          hasLiveDealerPrice ? 1 : 0,
          hasLiveDealerPrice ? Math.round((resolvedDealerPrice ?? 0) * 100) : 0,
          hasLiveDealerPrice ? Math.round((resolvedDealerPrice ?? 0) * 100) : 0,
          hasLiveDealerActive ? 1 : 0,
          hasLiveDealerPrice ? Math.round((resolvedDealerPrice ?? 0) * 100) : 0,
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
        desi: number;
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
    const errors: string[] = [];
    let resolvedV1ProductCode: string | undefined;

    let tsoftProductStep: StorefrontPushStepResult | null = null;
    let tsoftDescriptionStep: StorefrontPushStepResult | null = null;
    let tsoftCategoriesStep: StorefrontPushStepResult | null = null;
    let tsoftRelatedStep: StorefrontPushStepResult | null = null;
    let tsoftFiltersStep: StorefrontPushStepResult | null = null;
    let tsoftDealerPriceStep: StorefrontPushStepResult | null = null;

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

    // 1. T-Soft v3 core product PATCH (name, SEO, slug, visibility, primaryCategory, relatedProductIds, stock/prices)
    if (Object.keys(patchAttrs).length > 0) {
      try {
        await tsoftPatchProduct(sfRow.store_domain, sfRow.api_version, token, externalId, patchAttrs);
        const msg = body.flags?.pushRelated
          ? "Ürün bilgileri, SEO & ilişkili ürünler güncellendi"
          : "Ürün bilgileri, SEO & durum güncellendi";
        actionsApplied.push(msg);
        tsoftProductStep = { ok: true, message: msg, response: { externalProductId: externalId, sentFields: Object.keys(patchAttrs) } };
        if (body.flags?.pushRelated) {
          tsoftRelatedStep = {
            ok: true,
            message: `${numericRelatedIds.length} ilişkili ürün güncellendi`,
            response: { relatedProductIds: numericRelatedIds },
          };
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Ürün PATCH hatası";
        errors.push(`Ürün Bilgileri: ${errMsg}`);
        tsoftProductStep = { ok: false, error: errMsg, response: { sentFields: Object.keys(patchAttrs) } };
        if (body.flags?.pushRelated) {
          tsoftRelatedStep = { ok: false, error: errMsg };
        }
      }
    }

    // 2. T-Soft REST v1 product/updateProducts (description HTML, desi, manual SEO SeoSettingsId=2)
    const hasDescription = typeof catRow.description_html === "string";
    const hasDesi = Number.isFinite(catRow.desi) && catRow.desi > 0;
    const hasManualSeo = Boolean(catRow.seo_title?.trim() || catRow.seo_description?.trim());
    if (hasDescription || hasDesi || hasManualSeo) {
      try {
        if (restV1User && restV1Pass) {
          const detailRes = await tsoftV1UpdateProductDetails({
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
      let catIds: string[] = [];
      try {
        catIds = JSON.parse(catRow.category_ids_json || "[]") as string[];
      } catch {
        catIds = [];
      }
      const cleanCatIds = catIds.filter((cid: string) => /^\d+$/.test(cid));
      try {
        if (restV1User && restV1Pass) {
          const catSync = await tsoftV1SyncProductCategories({
            storeDomain: sfRow.store_domain,
            username: restV1User,
            password: restV1Pass,
            externalProductId: externalId,
            ...(resolvedV1ProductCode ? { productCode: resolvedV1ProductCode } : {}),
            primaryCategoryId: catRow.primary_category_id || cleanCatIds[0] || "",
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

    // 4. Cross-relate related products (if enabled)
    if (body.flags?.pushRelated && body.flags?.crossRelate && numericRelatedIds.length > 0) {
      try {
        await tsoftCrossRelateProduct(sfRow.store_domain, sfRow.api_version, token, externalId, "related");
        const msg = "İlişkili ürünler çapraz (karşılıklı) bağlandı";
        actionsApplied.push(msg);
        tsoftRelatedStep = {
          ok: true,
          message: `${numericRelatedIds.length} ilişkili ürün güncellendi & çapraz bağlandı`,
          response: { relatedProductIds: numericRelatedIds, crossRelated: true },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Çapraz ilişkilendirme hatası";
        errors.push(`İlişkili Ürünler (Çapraz): ${errMsg}`);
        tsoftRelatedStep = {
          ok: false,
          error: errMsg,
          response: { relatedProductIds: numericRelatedIds, crossRelated: false },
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

  const [sfRow, catRow] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .bind(tenantId, id)
      .first<StorefrontDbRow>(),
    c.env.DB.prepare(`SELECT * FROM catalog_models WHERE tenant_id = ? AND connection_id = ? AND group_key = ? LIMIT 1`)
      .bind(tenantId, body.connectionId, body.groupKey)
      .first<{
        dealer_active: number;
        dealer_group_code: string;
        dealer_price_minor: number;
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
          message: "Bu ürün henüz T-Soft ile eşleşmemiş. Önce Mağaza sekmesinden 'Ürün & Görselleri Çek' çalıştırın.",
          retryable: false,
        },
      },
      422,
    );
  }

  const sfGroupsMeta = parseCustomerGroupsBlob(sfRow.customer_groups_json);
  const groupCode = (body.dealerGroupId || catRow.dealer_group_code || sfGroupsMeta.defaultDealerGroupId || "").replace(/\D/g, "");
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
      : catRow.dealer_price_minor;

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
    const externalId = catRow.external_product_id;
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
      const v1Res = await tsoftV1UpdateDealerVisibilityAndPrice({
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
       WHERE tenant_id = ? AND connection_id = ? AND group_key = ?`,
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

  const [sfRow, catRow] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM storefront_connections WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .bind(tenantId, id)
      .first<StorefrontDbRow>(),
    c.env.DB.prepare(`SELECT is_published, external_product_id FROM catalog_models WHERE tenant_id = ? AND connection_id = ? AND group_key = ? LIMIT 1`)
      .bind(tenantId, body.connectionId, body.groupKey)
      .first<{
        is_published: number;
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
          message: "Bu ürün henüz T-Soft ile eşleşmemiş. Önce Mağaza sekmesinden 'Ürün & Görselleri Çek' çalıştırın.",
          retryable: false,
        },
      },
      422,
    );
  }

  const nextPublished = body.isPublished;
  const externalId = catRow.external_product_id;

  try {
    const token = await getValidStorefrontToken(c.env.DB, c.env.ENCRYPTION_KEY, sfRow);
    await tsoftPatchProduct(sfRow.store_domain, sfRow.api_version, token, externalId, {
      visibility: nextPublished ? 1 : 0,
    });

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE catalog_models
       SET is_published = ?,
           external_synced_at = ?,
           updated_at = ?
       WHERE tenant_id = ? AND connection_id = ? AND group_key = ?`,
    )
      .bind(nextPublished ? 1 : 0, nowIso, nowIso, tenantId, body.connectionId, body.groupKey)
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
