import type {
  WarehouseTsoftOrderStatusOption,
  WarehouseTsoftStoreSetting,
  WarehouseTsoftSyncStatus,
} from "@omni-commerce/shared-contracts";
import { isTsoftPendingStatus } from "./adapters.js";
import { unsealSecret } from "./crypto.js";

const TSOFT_V3_SETTING_PREFIX = "warehouse_tsoft_packed_status:";
const TSOFT_V3_TIMEOUT_MS = 10_000;
const TSOFT_PERMISSION_ERROR_MSG = "T-Soft API anahtarında read_orders ve write_order_status izinlerini kontrol edin";
const TSOFT_STATUS_UNVERIFIED_MSG = "Sipariş durumu doğrulanamadı, tekrar deneyin";
const TSOFT_PROGRESSED_SKIPPED_MSG = "Sipariş T-Soft'ta ilerlemiş, durum değiştirilmedi";

interface StorefrontV3Row {
  readonly id: string;
  readonly label: string;
  readonly store_domain: string;
  readonly api_version: string;
  readonly encrypted_credentials_json: string;
  readonly cached_token_encrypted: string | null;
  readonly token_expires_at: string | null;
  readonly is_enabled: number;
}

interface TsoftV3Session {
  readonly storefrontId: string;
  readonly channelId: string;
  readonly label: string;
  readonly storeDomain: string;
  readonly apiVersion: string;
  readonly accessToken: string;
}

interface TsoftV3RequestContext {
  readonly tenantId: string;
  readonly row: StorefrontV3Row;
  readonly encryptionKey: string;
  session: TsoftV3Session;
  hasRefreshed: boolean;
}

const tokenCache = new Map<string, { readonly token: string; readonly expiresAt: number }>();

export function clearTsoftWarehouseTokenCache(): void {
  tokenCache.clear();
}

export function tsoftPackedStatusSettingKey(channelId: string): string {
  return `${TSOFT_V3_SETTING_PREFIX}${channelId.trim()}`;
}

function normalizeStoreDomain(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim();
  if (!cleaned || !cleaned.includes(".")) return "";
  return cleaned;
}

function buildV3BaseUrl(storeDomain: string, apiVersion: string): string {
  const version = (apiVersion || "2026-01").trim();
  return `https://${storeDomain}/api/v3/admin/${version}`;
}

function buildTokenCacheKey(tenantId: string, storefrontId: string, storeDomain: string): string {
  return `${tenantId}:${storefrontId}:${storeDomain}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readStr(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function isStatusCancelledOrReturned(nameOrCode: string): boolean {
  const norm = nameOrCode.toLocaleLowerCase("tr-TR");
  return /iptal|cancel|iade|return/.test(norm);
}

export async function loadTsoftPackedStatusSetting(
  db: D1Database,
  tenantId: string,
  channelId: string,
): Promise<string | null> {
  const trimmed = channelId.trim();
  if (!trimmed.startsWith("sf_")) return null;
  try {
    const row = await db
      .prepare(
        `SELECT setting_value FROM orders_hub_settings
         WHERE tenant_id = ? AND setting_key = ? LIMIT 1`,
      )
      .bind(tenantId, tsoftPackedStatusSettingKey(trimmed))
      .first<{ setting_value: string | null }>();
    const val = (row?.setting_value ?? "").trim();
    return val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

export async function saveTsoftPackedStatusSetting(
  db: D1Database,
  tenantId: string,
  channelId: string,
  targetStatusId: string | null,
): Promise<void> {
  const key = tsoftPackedStatusSettingKey(channelId);
  const val = (targetStatusId ?? "").trim();
  if (!val) {
    await db
      .prepare(`DELETE FROM orders_hub_settings WHERE tenant_id = ? AND setting_key = ?`)
      .bind(tenantId, key)
      .run();
    return;
  }
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO orders_hub_settings (tenant_id, setting_key, setting_value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(tenant_id, setting_key) DO UPDATE SET
         setting_value = excluded.setting_value,
         updated_at = excluded.updated_at`,
    )
    .bind(tenantId, key, val, nowIso)
    .run();
}

async function loadEnabledStorefronts(db: D1Database, tenantId: string): Promise<StorefrontV3Row[]> {
  try {
    const res = await db
      .prepare(
        `SELECT id, label, store_domain, api_version, encrypted_credentials_json,
                cached_token_encrypted, token_expires_at, is_enabled
         FROM storefront_connections
         WHERE tenant_id = ? AND is_enabled = 1
         ORDER BY created_at ASC`,
      )
      .bind(tenantId)
      .all<StorefrontV3Row>();
    return res.results;
  } catch {
    return [];
  }
}

async function loadStorefrontByChannelId(
  db: D1Database,
  tenantId: string,
  channelId: string,
): Promise<StorefrontV3Row | null> {
  if (!channelId.startsWith("sf_")) return null;
  const storefrontId = channelId.slice(3).trim();
  if (!storefrontId) return null;
  try {
    const row = await db
      .prepare(
        `SELECT id, label, store_domain, api_version, encrypted_credentials_json,
                cached_token_encrypted, token_expires_at, is_enabled
         FROM storefront_connections
         WHERE tenant_id = ? AND id = ? AND is_enabled = 1
         LIMIT 1`,
      )
      .bind(tenantId, storefrontId)
      .first<StorefrontV3Row>();
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * Acquires a T-Soft v3 Admin API Bearer token without writing to storefront_connections.
 * Uses cached D1 token if valid (unless forceFresh is true), otherwise calls POST /auth/client-tokens.
 */
async function authenticateStorefrontV3(
  tenantId: string,
  row: StorefrontV3Row,
  encryptionKey: string,
  forceFresh = false,
): Promise<
  | { readonly ok: true; readonly session: TsoftV3Session }
  | { readonly ok: false; readonly authRejected?: boolean | undefined; readonly message: string }
> {
  const storeDomain = normalizeStoreDomain(row.store_domain);
  if (!storeDomain) {
    return { ok: false, message: "T-Soft mağaza alan adı geçersiz." };
  }
  const apiVersion = (row.api_version || "2026-01").trim();
  const cacheKey = buildTokenCacheKey(tenantId, row.id, storeDomain);

  if (forceFresh) {
    tokenCache.delete(cacheKey);
  } else {
    const mem = tokenCache.get(cacheKey);
    if (mem && mem.expiresAt > Date.now() + 60_000) {
      return {
        ok: true,
        session: {
          storefrontId: row.id,
          channelId: `sf_${row.id}`,
          label: row.label ? `T-Soft (${row.label})` : "T-Soft",
          storeDomain,
          apiVersion,
          accessToken: mem.token,
        },
      };
    }

    if (row.cached_token_encrypted && row.token_expires_at) {
      const expMs = Date.parse(row.token_expires_at);
      if (Number.isFinite(expMs) && expMs > Date.now() + 60_000) {
        try {
          const cachedToken = (await unsealSecret(row.cached_token_encrypted, encryptionKey)).trim();
          if (cachedToken) {
            tokenCache.set(cacheKey, { token: cachedToken, expiresAt: expMs });
            return {
              ok: true,
              session: {
                storefrontId: row.id,
                channelId: `sf_${row.id}`,
                label: row.label ? `T-Soft (${row.label})` : "T-Soft",
                storeDomain,
                apiVersion,
                accessToken: cachedToken,
              },
            };
          }
        } catch {
          // Fall through to client-tokens request
        }
      }
    }
  }

  let creds: { clientId?: string; clientSecret?: string };
  try {
    creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, encryptionKey)) as {
      clientId?: string;
      clientSecret?: string;
    };
  } catch {
    return { ok: false, message: "T-Soft v3 istemci kimlik bilgileri çözülemedi." };
  }

  const clientId = (creds.clientId || "").trim();
  const clientSecret = (creds.clientSecret || "").trim();
  if (!clientId || !clientSecret) {
    return { ok: false, message: "T-Soft v3 clientId veya clientSecret eksik." };
  }

  const baseUrl = buildV3BaseUrl(storeDomain, apiVersion);
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/auth/client-tokens`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.api+json",
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify({
        data: {
          type: "client-tokens",
          attributes: { clientId, clientSecret },
        },
      }),
      signal: AbortSignal.timeout(TSOFT_V3_TIMEOUT_MS),
    });
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      message: isTimeout
        ? "T-Soft v3 kimlik doğrulama zaman aşımına uğradı."
        : "T-Soft v3 kimlik doğrulama bağlantı hatası.",
    };
  }

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        authRejected: true,
        message: TSOFT_PERMISSION_ERROR_MSG,
      };
    }
    return {
      ok: false,
      message: `T-Soft v3 token alınamadı (HTTP ${res.status}).`,
    };
  }

  const parsed = (await res.json().catch(() => null)) as {
    data?: { attributes?: { accessToken?: string; expiresIn?: number } };
  } | null;
  const accessToken = (parsed?.data?.attributes?.accessToken || "").trim();
  if (!accessToken) {
    return { ok: false, message: "T-Soft v3 token yanıtında accessToken bulunamadı." };
  }
  const expiresIn = Number(parsed?.data?.attributes?.expiresIn ?? 3600);
  tokenCache.set(cacheKey, {
    token: accessToken,
    expiresAt: Date.now() + Math.max(300, expiresIn - 300) * 1000,
  });

  return {
    ok: true,
    session: {
      storefrontId: row.id,
      channelId: `sf_${row.id}`,
      label: row.label ? `T-Soft (${row.label})` : "T-Soft",
      storeDomain,
      apiVersion,
      accessToken,
    },
  };
}

/**
 * Performs a T-Soft v3 Admin API request with at-most-once token refresh on HTTP 401/403.
 * Never writes to storefront_connections.
 */
async function fetchTsoftV3WithTokenRefresh(
  ctx: TsoftV3RequestContext,
  url: string,
  buildInit: (accessToken: string) => RequestInit,
): Promise<
  | { readonly ok: true; readonly response: Response }
  | { readonly ok: false; readonly authRejected: true; readonly message: string }
  | { readonly ok: false; readonly authRejected: false; readonly isTimeout: boolean; readonly message: string }
> {
  const execFetch = async (
    accessToken: string,
  ): Promise<
    | { readonly ok: true; readonly response: Response }
    | { readonly ok: false; readonly isTimeout: boolean }
  > => {
    try {
      const response = await fetch(url, {
        ...buildInit(accessToken),
        signal: AbortSignal.timeout(TSOFT_V3_TIMEOUT_MS),
      });
      return { ok: true, response };
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      return { ok: false, isTimeout };
    }
  };

  const first = await execFetch(ctx.session.accessToken);
  if (!first.ok) {
    return {
      ok: false,
      authRejected: false,
      isTimeout: first.isTimeout,
      message: first.isTimeout ? "T-Soft v3 isteği zaman aşımına uğradı." : "T-Soft v3 bağlantı hatası oluştu.",
    };
  }

  if (first.response.status !== 401 && first.response.status !== 403) {
    return { ok: true, response: first.response };
  }

  // HTTP 401 or 403: refresh at most once per operation, skipping memory cache and D1 cached token
  if (ctx.hasRefreshed) {
    return { ok: false, authRejected: true, message: TSOFT_PERMISSION_ERROR_MSG };
  }

  ctx.hasRefreshed = true;
  const cacheKey = buildTokenCacheKey(ctx.tenantId, ctx.row.id, ctx.session.storeDomain);
  tokenCache.delete(cacheKey);

  const freshAuth = await authenticateStorefrontV3(ctx.tenantId, ctx.row, ctx.encryptionKey, true);
  if (!freshAuth.ok) {
    if (freshAuth.authRejected) {
      return { ok: false, authRejected: true, message: TSOFT_PERMISSION_ERROR_MSG };
    }
    return { ok: false, authRejected: false, isTimeout: false, message: freshAuth.message };
  }

  ctx.session = freshAuth.session;
  const second = await execFetch(ctx.session.accessToken);
  if (!second.ok) {
    return {
      ok: false,
      authRejected: false,
      isTimeout: second.isTimeout,
      message: second.isTimeout ? "T-Soft v3 isteği zaman aşımına uğradı." : "T-Soft v3 bağlantı hatası oluştu.",
    };
  }

  if (second.response.status === 401 || second.response.status === 403) {
    return { ok: false, authRejected: true, message: TSOFT_PERMISSION_ERROR_MSG };
  }

  return { ok: true, response: second.response };
}

async function fetchTsoftV3OrderStatusesWithContext(
  ctx: TsoftV3RequestContext,
): Promise<
  | { readonly ok: true; readonly statuses: readonly WarehouseTsoftOrderStatusOption[] }
  | { readonly ok: false; readonly authRejected?: boolean | undefined; readonly message: string }
> {
  const baseUrl = buildV3BaseUrl(ctx.session.storeDomain, ctx.session.apiVersion);
  const fetchRes = await fetchTsoftV3WithTokenRefresh(ctx, `${baseUrl}/order/order-statuses`, (accessToken) => ({
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
    },
  }));

  if (!fetchRes.ok) {
    return {
      ok: false,
      authRejected: fetchRes.authRejected,
      message: fetchRes.authRejected
        ? TSOFT_PERMISSION_ERROR_MSG
        : fetchRes.isTimeout
          ? "T-Soft durum listesi zaman aşımına uğradı."
          : "T-Soft durum listesi alınamadı (bağlantı hatası).",
    };
  }

  const res = fetchRes.response;
  if (!res.ok) {
    return {
      ok: false,
      message: `T-Soft durum listesi alınamadı (HTTP ${res.status}).`,
    };
  }

  const json = asRecord(await res.json().catch(() => ({})));
  const rawList = asArray(json.data);
  const statuses: WarehouseTsoftOrderStatusOption[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    const attrs = asRecord(rec.attributes);
    const id = readStr(rec.id || attrs.id);
    if (!id) continue;
    const name = readStr(attrs.name || attrs.title || attrs.statusName || attrs.label) || `Durum #${id}`;
    const rawActive = attrs.isActive ?? attrs.active ?? attrs.status;
    const rawPassive = attrs.isPassive ?? attrs.passive;
    let isActive = true;
    if (rawActive === false || rawActive === 0 || rawActive === "0" || rawActive === "false") {
      isActive = false;
    }
    if (rawPassive === true || rawPassive === 1 || rawPassive === "1" || rawPassive === "true") {
      isActive = false;
    }
    statuses.push({ id, name, isActive });
  }
  return { ok: true, statuses };
}

export async function listWarehouseTsoftStoreSettings(
  db: D1Database,
  tenantId: string,
  encryptionKey: string,
): Promise<readonly WarehouseTsoftStoreSetting[]> {
  const rows = await loadEnabledStorefronts(db, tenantId);
  const results = await Promise.all(
    rows.map(async (row): Promise<WarehouseTsoftStoreSetting> => {
      const channelId = `sf_${row.id}`;
      const label = row.label ? `T-Soft (${row.label})` : "T-Soft";
      const storeDomain = normalizeStoreDomain(row.store_domain);
      const selectedStatusId = await loadTsoftPackedStatusSetting(db, tenantId, channelId);
      const auth = await authenticateStorefrontV3(tenantId, row, encryptionKey);
      if (!auth.ok) {
        return {
          channelId,
          storefrontId: row.id,
          label,
          storeDomain,
          selectedStatusId,
          statuses: [],
          error: auth.message,
        };
      }
      const ctx: TsoftV3RequestContext = {
        tenantId,
        row,
        encryptionKey,
        session: auth.session,
        hasRefreshed: false,
      };
      const statusesRes = await fetchTsoftV3OrderStatusesWithContext(ctx);
      if (!statusesRes.ok) {
        return {
          channelId,
          storefrontId: row.id,
          label,
          storeDomain,
          selectedStatusId,
          statuses: [],
          error: statusesRes.message,
        };
      }
      return {
        channelId,
        storefrontId: row.id,
        label,
        storeDomain,
        selectedStatusId,
        statuses: statusesRes.statuses,
        error: null,
      };
    }),
  );
  return results;
}

export async function validateAndSaveWarehouseTsoftStatus(params: {
  readonly db: D1Database;
  readonly tenantId: string;
  readonly encryptionKey: string;
  readonly channelId: string;
  readonly targetStatusId: string | null;
}): Promise<
  | { readonly ok: true; readonly channelId: string; readonly selectedStatusId: string | null }
  | { readonly ok: false; readonly httpStatus: 400 | 404 | 422 | 502; readonly code: string; readonly message: string }
> {
  const row = await loadStorefrontByChannelId(params.db, params.tenantId, params.channelId);
  if (!row) {
    return {
      ok: false,
      httpStatus: 404,
      code: "STOREFRONT_NOT_FOUND",
      message: "Seçilen T-Soft mağazası bu firmada bulunamadı veya pasif.",
    };
  }

  if (!params.targetStatusId) {
    await saveTsoftPackedStatusSetting(params.db, params.tenantId, params.channelId, null);
    return { ok: true, channelId: params.channelId, selectedStatusId: null };
  }

  const auth = await authenticateStorefrontV3(params.tenantId, row, params.encryptionKey);
  if (!auth.ok) {
    return {
      ok: false,
      httpStatus: 502,
      code: "TSOFT_AUTH_FAILED",
      message: auth.message,
    };
  }

  const ctx: TsoftV3RequestContext = {
    tenantId: params.tenantId,
    row,
    encryptionKey: params.encryptionKey,
    session: auth.session,
    hasRefreshed: false,
  };
  const statusesRes = await fetchTsoftV3OrderStatusesWithContext(ctx);
  if (!statusesRes.ok) {
    return {
      ok: false,
      httpStatus: 502,
      code: "TSOFT_STATUS_LIST_FAILED",
      message: statusesRes.message,
    };
  }

  const matched = statusesRes.statuses.find((s) => s.id === params.targetStatusId);
  if (!matched) {
    return {
      ok: false,
      httpStatus: 422,
      code: "INVALID_TSOFT_STATUS",
      message: "Seçilen durum ID'si T-Soft durum listesinde bulunamadı.",
    };
  }
  if (!matched.isActive) {
    return {
      ok: false,
      httpStatus: 422,
      code: "INACTIVE_TSOFT_STATUS",
      message: "Seçilen T-Soft sipariş durumu aktif değil; yalnızca aktif durumlar seçilebilir.",
    };
  }

  await saveTsoftPackedStatusSetting(params.db, params.tenantId, params.channelId, matched.id);
  return { ok: true, channelId: params.channelId, selectedStatusId: matched.id };
}

export interface TsoftOrderStatusSyncResult {
  readonly status: WarehouseTsoftSyncStatus;
  readonly message: string;
}

/**
 * Syncs a packed T-Soft order to the tenant's configured target orderStatusId via T-Soft Admin API v3:
 * 1) GET /order/orders?filter[orderNumber]=<rawOrderCode> — must match exactly 1 record with identical orderNumber
 * 2) Always fetch GET /order/order-statuses and verify currentStatusId exists in list (fail-closed if missing/error)
 * 3) Reject if order is cancelled/returned
 * 4) If already in targetStatusId -> mark synced without calling POST
 * 5) On retry ONLY (isRetry === true): if current status is no longer pending (isTsoftPendingStatus === false) -> skipped
 * 6) POST /order/orders/{id}/-actions/status with flat JSON { orderStatusId, currentStatusId, notifyCustomer: false }
 */
export async function syncTsoftOrderStatusOnPack(params: {
  readonly db: D1Database;
  readonly tenantId: string;
  readonly encryptionKey: string;
  readonly channelId: string;
  readonly rawOrderCode: string;
  readonly targetStatusId: string;
  readonly isRetry?: boolean | undefined;
}): Promise<TsoftOrderStatusSyncResult> {
  const row = await loadStorefrontByChannelId(params.db, params.tenantId, params.channelId);
  if (!row) {
    return {
      status: "failed",
      message: "T-Soft mağaza bağlantısı bulunamadı; paketleme kaydı korundu.",
    };
  }

  const auth = await authenticateStorefrontV3(params.tenantId, row, params.encryptionKey);
  if (!auth.ok) {
    return {
      status: "failed",
      message: auth.authRejected ? TSOFT_PERMISSION_ERROR_MSG : `${auth.message} Paketleme kaydı korundu.`,
    };
  }

  const ctx: TsoftV3RequestContext = {
    tenantId: params.tenantId,
    row,
    encryptionKey: params.encryptionKey,
    session: auth.session,
    hasRefreshed: false,
  };
  const baseUrl = buildV3BaseUrl(ctx.session.storeDomain, ctx.session.apiVersion);
  const rawOrderCode = params.rawOrderCode.trim();
  const targetStatusId = params.targetStatusId.trim();

  // 1) Fetch order from T-Soft v3 by orderNumber (with at-most-once 401/403 token refresh)
  const orderFetch = await fetchTsoftV3WithTokenRefresh(
    ctx,
    `${baseUrl}/order/orders?filter[orderNumber]=${encodeURIComponent(rawOrderCode)}`,
    (accessToken) => ({
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.api+json",
      },
    }),
  );

  if (!orderFetch.ok) {
    if (orderFetch.authRejected) {
      return { status: "failed", message: TSOFT_PERMISSION_ERROR_MSG };
    }
    return {
      status: "failed",
      message: orderFetch.isTimeout
        ? "T-Soft sipariş sorgusu zaman aşımına uğradı; paketleme kaydı korundu, tekrar denenebilir."
        : "T-Soft sipariş sorgusu bağlantı hatası verdi; paketleme kaydı korundu, tekrar denenebilir.",
    };
  }

  const orderRes = orderFetch.response;
  if (!orderRes.ok) {
    return {
      status: "failed",
      message: `T-Soft sipariş sorgusu başarısız (HTTP ${orderRes.status}); paketleme kaydı korundu.`,
    };
  }

  const orderJson = asRecord(await orderRes.json().catch(() => ({})));
  const records = asArray(orderJson.data);
  if (records.length !== 1) {
    return {
      status: "failed",
      message:
        records.length === 0
          ? "Sipariş T-Soft v3 üzerinde bulunamadı; durum güncellenmedi."
          : "T-Soft v3 üzerinde aynı sipariş numarasına sahip birden fazla kayıt döndü; güvenlik için durum güncellenmedi.",
    };
  }

  const rec = asRecord(records[0]);
  const attrs = asRecord(rec.attributes);
  const tsoftOrderId = readStr(rec.id);
  const returnedOrderNumber = readStr(attrs.orderNumber);
  if (!tsoftOrderId || returnedOrderNumber !== rawOrderCode) {
    return {
      status: "failed",
      message: "T-Soft v3 yanıtındaki sipariş numarası eşleşmedi; durum güncellenmedi.",
    };
  }

  const rawStatusField = attrs.orderStatus;
  const currentStatusId =
    typeof rawStatusField === "object" && rawStatusField !== null
      ? readStr(asRecord(rawStatusField).id)
      : readStr(rawStatusField);
  if (!currentStatusId) {
    return {
      status: "failed",
      message: "T-Soft v3 siparişinde mevcut durum kimliği okunamadı; durum güncellenmedi.",
    };
  }

  // 2) Always fetch status list via GET /order/order-statuses and verify currentStatusId is present
  const statusesRes = await fetchTsoftV3OrderStatusesWithContext(ctx);
  if (!statusesRes.ok) {
    if (statusesRes.authRejected) {
      return { status: "failed", message: TSOFT_PERMISSION_ERROR_MSG };
    }
    return { status: "failed", message: TSOFT_STATUS_UNVERIFIED_MSG };
  }

  const currentMeta = statusesRes.statuses.find((s) => s.id === currentStatusId);
  if (!currentMeta) {
    return { status: "failed", message: TSOFT_STATUS_UNVERIFIED_MSG };
  }

  // 3) Cancel / return safety check
  const inlineStatusName = readStr(
    attrs.orderStatusName ||
      attrs.statusName ||
      (typeof rawStatusField === "object" && rawStatusField !== null ? asRecord(rawStatusField).name : ""),
  );
  if (
    attrs.isCancelled === true ||
    attrs.cancelled === true ||
    attrs.isReturned === true ||
    attrs.returned === true ||
    (inlineStatusName && isStatusCancelledOrReturned(inlineStatusName)) ||
    isStatusCancelledOrReturned(currentMeta.name)
  ) {
    return {
      status: "failed",
      message: "Sipariş T-Soft'ta iptal veya iade durumunda olduğu için durum güncellenmedi.",
    };
  }

  // 4) Already at target status -> do not re-write
  if (currentStatusId === targetStatusId) {
    return {
      status: "synced",
      message: "Sipariş T-Soft'ta zaten hedef durumda; tekrar yazılmadı.",
    };
  }

  // 5) Retry-only progressed order guard: do not roll back orders that moved past pending states
  if (params.isRetry === true && !isTsoftPendingStatus(currentStatusId, currentMeta.name)) {
    return {
      status: "skipped",
      message: TSOFT_PROGRESSED_SKIPPED_MSG,
    };
  }

  // 6) POST /order/orders/{id}/-actions/status with flat JSON
  const orderStatusIdPayload = /^\d+$/.test(targetStatusId) ? Number(targetStatusId) : targetStatusId;
  const currentStatusIdPayload = /^\d+$/.test(currentStatusId) ? Number(currentStatusId) : currentStatusId;

  const postFetch = await fetchTsoftV3WithTokenRefresh(
    ctx,
    `${baseUrl}/order/orders/${encodeURIComponent(tsoftOrderId)}/-actions/status`,
    (accessToken) => ({
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.api+json, application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        orderStatusId: orderStatusIdPayload,
        currentStatusId: currentStatusIdPayload,
        notifyCustomer: false,
      }),
    }),
  );

  if (!postFetch.ok) {
    if (postFetch.authRejected) {
      return { status: "failed", message: TSOFT_PERMISSION_ERROR_MSG };
    }
    return {
      status: "failed",
      message: postFetch.isTimeout
        ? "T-Soft durum güncellemesi zaman aşımına uğradı; paketleme kaydı korundu, tekrar gönderilebilir."
        : "T-Soft durum güncellemesinde bağlantı hatası oluştu; paketleme kaydı korundu, tekrar gönderilebilir.",
    };
  }

  const postRes = postFetch.response;
  if (postRes.ok) {
    return {
      status: "synced",
      message: "T-Soft sipariş durumu güncellendi.",
    };
  }

  if (postRes.status === 409) {
    return {
      status: "failed",
      message: "T-Soft durum çakışması (HTTP 409): Sipariş durumu değişmiş olabilir; tekrar deneyebilirsiniz.",
    };
  }
  if (postRes.status === 422) {
    return {
      status: "failed",
      message: "T-Soft hedef durum geçişini kabul etmedi (HTTP 422); ayarları kontrol edin.",
    };
  }
  return {
    status: "failed",
    message: `T-Soft durum güncellemesi başarısız (HTTP ${postRes.status}); paketleme kaydı korundu.`,
  };
}
