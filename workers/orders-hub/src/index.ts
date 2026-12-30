import { Hono, type Context, type Next } from "hono";
import {
  buildOrderPackageKey,
  normalizeWarehouseBarcode,
  parseOrderPackageKey,
  SaveOrderChannelConnectionInputSchema,
  WarehousePackCompleteRequestSchema,
  WarehouseScanErrorRequestSchema,
  WarehouseTsoftRetryRequestSchema,
  WarehouseTsoftStatusUpdateSchema,
  type AllOrdersResponse,
  type CargoLabelMargin,
  type CargoLabelResponse,
  type CargoQueryStep,
  type CargoQueryTraceResponse,
  type OrderBoardTab,
  type OrderChannelConnectionSummary,
  type OrderDetailResponse,
  type OrdersReportResponse,
  type UnifiedOrderRow,
  type WarehouseLookupResponse,
  type WarehouseMatchType,
  type WarehouseOrderLineItem,
  type WarehousePackageCandidate,
  type WarehousePackCompleteResponse,
  type WarehouseScanErrorResponse,
  type WarehouseTsoftRetryResponse,
  type WarehouseTsoftSyncStatus,
  type WarehouseVerificationState,
} from "@omni-commerce/shared-contracts";
import { createMaskedLogger, createTsoftRestTokenContext } from "@omni-commerce/core-security";
import { ensureOrdersHubSchema } from "./schema.js";
import { sealLabelPayload, sealSecret, unsealLabelPayload } from "./crypto.js";
import {
  buildFallbackLabelData,
  fetchHepsiburadaCommonLabel,
  fetchOrdersForChannel,
  fetchTrendyolCommonLabel,
  fetchTsoftOrderLines,
  formatCancelReasonTr,
  formatIstanbulDate,
  isIstanbulWeekday,
  loadTenantOrderChannels,
  testOrderChannelConnection,
  toOrderLineDetails,
  type AdapterOrderRecord,
  type FetchChannelOrdersOptions,
  type ResolvedChannelConfig,
} from "./adapters.js";
import { dhlOrderIdentity, lookupN11DhlShipment, fetchDhlMngOfficialLabel, fetchHepsijetOfficialLabel, hepsijetDeliveryRef } from "./carrierLabels.js";
import { buildBayiPicklist, buildNormalPicklist, dedupeOrdersByPackageKey } from "./picklist.js";
import { enrichPicklistOrders, enrichTsoftOrdersDesi } from "./picklistEnrich.js";
import {
  listWarehouseTsoftStoreSettings,
  loadTsoftPackedStatusSetting,
  syncTsoftOrderStatusOnPack,
  validateAndSaveWarehouseTsoftStatus,
} from "./tsoftWarehouseStatus.js";

export interface OrdersHubBindings {
  readonly ENVIRONMENT?: string;
  readonly ENCRYPTION_KEY?: string;
  readonly DB?: D1Database;
}

interface OrdersHubVars {
  tenantId: string;
  actor: string;
  role: string;
  correlationId: string;
}

const app = new Hono<{ Bindings: OrdersHubBindings; Variables: OrdersHubVars }>();

const WAREHOUSE_HUB_GET_PATHS = new Set([
  "/internal/health",
  "/internal/warehouse-overview",
  "/internal/warehouse-lookup",
]);

const WAREHOUSE_HUB_POST_PATHS = new Set([
  "/internal/warehouse-pack-complete",
  "/internal/warehouse-scan-error",
  "/internal/warehouse-tsoft-retry",
]);

const WAREHOUSE_ONLY_PATHS = new Set([
  "/internal/warehouse-overview",
  "/internal/warehouse-lookup",
  "/internal/warehouse-pack-complete",
  "/internal/warehouse-scan-error",
  "/internal/warehouse-tsoft-retry",
]);

app.use("/internal/*", async (c: Context<{ Bindings: OrdersHubBindings; Variables: OrdersHubVars }>, next: Next) => {
  if (c.req.path === "/internal/health") {
    await next();
    return;
  }
  const gatewayHeader = c.req.header("x-internal-gateway");
  const isWarehouseCaller = gatewayHeader === "omni-warehouse-hub";
  if (gatewayHeader !== "omni-api-gateway" && !isWarehouseCaller) {
    return c.json({ ok: false, error: { code: "FORBIDDEN", message: "Yetkisiz dahili erişim." } }, 403);
  }
  if (WAREHOUSE_ONLY_PATHS.has(c.req.path) && !isWarehouseCaller) {
    return c.json(
      { ok: false, error: { code: "FORBIDDEN", message: "Depo uç noktalarına yalnızca depo servisi üzerinden erişilebilir." } },
      403,
    );
  }
  if (isWarehouseCaller) {
    const method = c.req.method.toUpperCase();
    const allowedGet = (method === "GET" || method === "HEAD") && WAREHOUSE_HUB_GET_PATHS.has(c.req.path);
    const allowedPost = method === "POST" && WAREHOUSE_HUB_POST_PATHS.has(c.req.path);
    if (!allowedGet && !allowedPost) {
      return c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "Depo servisi bu dahili uç noktaya veya metoda erişemez." } },
        403,
      );
    }
  }
  const tenantId = c.req.header("x-internal-tenant-id")?.trim();
  if (!tenantId) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Kiracı bilgisi eksik." } }, 400);
  }
  c.set("tenantId", tenantId);
  c.set("actor", c.req.header("x-internal-actor")?.trim() || "system");
  c.set("role", c.req.header("x-internal-role")?.trim() || "operator");
  c.set("correlationId", c.req.header("x-correlation-id")?.trim() || crypto.randomUUID());
  await next();
  return;
});

const ISTANBUL_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function zplHasExactBarcodeFieldMatch(zpl: string, targetId: string): boolean {
  const normTarget = targetId.trim().toUpperCase();
  if (normTarget.length < 4 || !zpl) return false;
  const cmdRe = /\^([A-Z0-9@]{2})([\s\S]*?)(?=\^[A-Z0-9@]{2}|~[A-Z0-9]{2}|$)/gi;
  let activeBarcode: "linear" | "2d" | null = null;
  let match: RegExpExecArray | null;
  while ((match = cmdRe.exec(zpl)) !== null) {
    const cmd = `^${(match[1] || "").toUpperCase()}`;
    const arg = (match[2] || "").trim();
    if (cmd === "^FS" || cmd === "^XZ" || cmd === "^XA") {
      activeBarcode = null;
    } else if (
      cmd === "^BC" || cmd === "^B2" || cmd === "^B3" || cmd === "^B8" ||
      cmd === "^BE" || cmd === "^BI" || cmd === "^BK" || cmd === "^BL" || cmd === "^BU"
    ) {
      activeBarcode = "linear";
    } else if (cmd === "^BX" || cmd === "^BQ" || cmd === "^B7" || cmd === "^BD") {
      activeBarcode = "2d";
    } else if ((cmd === "^FD" || cmd === "^FV") && activeBarcode) {
      let val = arg.toUpperCase();
      if (activeBarcode === "linear") {
        val = val.replace(/^>[:;9]/, "").replace(/>[5678]/g, "");
        if (val === normTarget) return true;
      } else {
        if (val === normTarget) return true;
        const tokens = val.split(/[\x00-\x20|,;=:/\\{}[\]"'<>?]+/).filter(Boolean);
        if (tokens.some((tok) => tok === normTarget)) return true;
      }
      activeBarcode = null;
    }
  }
  return false;
}

/**
 * Returns true once `businessDays` full Mon-Fri days (excluding Saturday & Sunday in Europe/Istanbul)
 * have elapsed since `isoStart`.
 */
function hasElapsedBusinessDays(isoStart: string, businessDays: number, nowMs = Date.now()): boolean {
  const startMs = Date.parse(isoStart);
  if (!Number.isFinite(startMs) || nowMs <= startMs) return false;
  const requiredMs = businessDays * DAY_MS;
  let elapsedWeekdayMs = 0;
  let cursor = startMs + ISTANBUL_OFFSET_MS;
  const end = nowMs + ISTANBUL_OFFSET_MS;

  while (cursor < end && elapsedWeekdayMs < requiredMs) {
    const dayStart = Math.floor(cursor / DAY_MS) * DAY_MS;
    const nextDayStart = dayStart + DAY_MS;
    const sliceEnd = Math.min(end, nextDayStart);
    const dayOfWeek = new Date(dayStart).getUTCDay(); // 0 = Sunday, 6 = Saturday
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      elapsedWeekdayMs += sliceEnd - cursor;
    }
    cursor = sliceEnd;
  }

  return elapsedWeekdayMs >= requiredMs;
}

function requireEnv(c: Context<{ Bindings: OrdersHubBindings; Variables: OrdersHubVars }>): {
  db: D1Database;
  encryptionKey: string;
} {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    throw new Error("Orders Hub veritabanı veya şifreleme anahtarı (ENCRYPTION_KEY) yapılandırılmamış.");
  }
  return { db: c.env.DB, encryptionKey: c.env.ENCRYPTION_KEY };
}

function orderKeyFor(
  tenantId: string,
  o: Pick<AdapterOrderRecord, "channelId" | "rawOrderCode" | "orderCode" | "shipmentPackageId" | "trackingNumber">,
): string {
  return buildOrderPackageKey({
    tenantId,
    channelId: o.channelId,
    rawOrderCode: o.rawOrderCode || o.orderCode,
    orderCode: o.orderCode,
    shipmentPackageId: o.shipmentPackageId,
    trackingNumber: o.trackingNumber,
  });
}

interface OrderLookupRow {
  readonly order_code: string;
  readonly package_key?: string | null;
  readonly channel_id?: string | null;
  readonly shipment_package_id?: string | null;
}

interface OrderLookupIndex<T extends OrderLookupRow> {
  readonly byPackageKey: Map<string, T>;
  readonly byLegacyOrderCode: Map<string, T>;
}

interface OrderLookupContext {
  readonly orderCodeFreq: Map<string, number>;
  readonly rawOrderCodeFreq: Map<string, number>;
  readonly enabledOrderChannelCount: number;
  readonly channelPrefixById: Map<string, string>;
  readonly prefixFreq: Map<string, number>;
}

function getEffectiveChannelPrefix(ch: ResolvedChannelConfig): string {
  const defaultPrefix =
    ch.provider === "trendyol"
      ? "TY-"
      : ch.provider === "hepsiburada"
        ? "HB-"
        : ch.provider === "n11"
          ? "N11-"
          : ch.provider === "amazon"
            ? "AMZ-"
            : "";
  return (ch.codePrefix || defaultPrefix).trim().toUpperCase();
}

function buildOrderLookupIndex<T extends OrderLookupRow>(rows: readonly T[]): OrderLookupIndex<T> {
  const byPackageKey = new Map<string, T>();
  const byLegacyOrderCode = new Map<string, T>();
  for (const row of rows) {
    const pk = (row.package_key ?? "").trim();
    if (pk) {
      byPackageKey.set(pk, row);
    } else if (row.order_code.startsWith("v2|")) {
      byPackageKey.set(row.order_code, row);
    } else {
      byLegacyOrderCode.set(row.order_code, row);
    }
  }
  return { byPackageKey, byLegacyOrderCode };
}

function buildOrderCodeFrequencyMaps(
  orders: readonly AdapterOrderRecord[],
  channels: readonly ResolvedChannelConfig[] = [],
  extraDisplayCodes: readonly string[] = [],
): OrderLookupContext {
  const orderCodeFreq = new Map<string, number>();
  const rawOrderCodeFreq = new Map<string, number>();
  for (const o of orders) {
    orderCodeFreq.set(o.orderCode, (orderCodeFreq.get(o.orderCode) ?? 0) + 1);
    const rawKey = (o.rawOrderCode || o.orderCode).trim();
    rawOrderCodeFreq.set(rawKey, (rawOrderCodeFreq.get(rawKey) ?? 0) + 1);
  }
  for (const code of extraDisplayCodes) {
    const clean = code.trim();
    if (!clean || clean.startsWith("v2|")) continue;
    orderCodeFreq.set(clean, (orderCodeFreq.get(clean) ?? 0) + 1);
  }
  const enabledOrderChannels = channels.filter(
    (ch) => ch.isEnabled && ch.provider !== "dhl_mng" && ch.provider !== "hepsijet",
  );
  const channelPrefixById = new Map<string, string>();
  const prefixFreq = new Map<string, number>();
  for (const ch of enabledOrderChannels) {
    const effPrefix = getEffectiveChannelPrefix(ch);
    channelPrefixById.set(ch.id, effPrefix);
    prefixFreq.set(effPrefix, (prefixFreq.get(effPrefix) ?? 0) + 1);
  }
  return {
    orderCodeFreq,
    rawOrderCodeFreq,
    enabledOrderChannelCount: enabledOrderChannels.length,
    channelPrefixById,
    prefixFreq,
  };
}

function isUnambiguousLegacyMatch(
  ctx: OrderLookupContext,
  channelId: string,
  shipmentPackageId: string,
  candidate: OrderLookupRow,
  matchedViaPrefixedOrderCode: boolean,
): boolean {
  const rowChannelId = (candidate.channel_id ?? "").trim();
  if (rowChannelId) {
    if (rowChannelId !== channelId) return false;
  }
  const rowPkgId = (candidate.shipment_package_id ?? "").trim();
  if (rowPkgId && shipmentPackageId && rowPkgId !== shipmentPackageId) {
    return false;
  }
  // Explicit channel_id on the legacy row unambiguously ties it to that store
  if (rowChannelId && rowChannelId === channelId) {
    return true;
  }
  // Legacy row with no channel_id: only unambiguous if no other enabled store can produce the same code
  if (matchedViaPrefixedOrderCode) {
    const effPrefix = ctx.channelPrefixById.get(channelId) ?? "";
    return effPrefix.length > 0 && (ctx.prefixFreq.get(effPrefix) ?? 0) === 1;
  }
  return ctx.enabledOrderChannelCount <= 1;
}

/**
 * Looks up a DB record (print/cache/picklist/packing) by exact packageKey first.
 * Falls back to a legacy order_code-only record ONLY when that orderCode and rawOrderCode
 * are strictly unique across orders AND unambiguously attributable to a single store.
 */
function lookupOrderRecord<T extends OrderLookupRow>(
  index: OrderLookupIndex<T>,
  tenantId: string,
  order: AdapterOrderRecord,
  ctx: OrderLookupContext,
): T | undefined {
  const pkgKey = orderKeyFor(tenantId, order);
  const exact = index.byPackageKey.get(pkgKey);
  if (exact) return exact;

  const rawKey = (order.rawOrderCode || order.orderCode).trim();
  const isUnambiguousSingleOrder =
    (ctx.orderCodeFreq.get(order.orderCode) ?? 0) === 1 &&
    (ctx.rawOrderCodeFreq.get(rawKey) ?? 0) === 1;
  if (!isUnambiguousSingleOrder) return undefined;

  const byDisplay = index.byLegacyOrderCode.get(order.orderCode);
  if (byDisplay && isUnambiguousLegacyMatch(ctx, order.channelId, order.shipmentPackageId, byDisplay, order.orderCode !== rawKey)) {
    return byDisplay;
  }
  if (rawKey !== order.orderCode) {
    const byRaw = index.byLegacyOrderCode.get(rawKey);
    if (byRaw && isUnambiguousLegacyMatch(ctx, order.channelId, order.shipmentPackageId, byRaw, false)) {
      return byRaw;
    }
  }
  return undefined;
}

interface OrderPackageSelector {
  readonly packageKey?: string | undefined;
  readonly orderCode?: string | undefined;
  readonly channelId?: string | undefined;
  readonly shipmentPackageId?: string | undefined;
  readonly trackingNumber?: string | undefined;
}

type ResolveUniqueOrderResult =
  | { readonly ok: true; readonly order: AdapterOrderRecord; readonly packageKey: string }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly code: string; readonly message: string };

function validateTenantPackageKey(
  packageKey: string | undefined,
  authenticatedTenantId: string,
  allowedChannelIds?: ReadonlySet<string>,
): { readonly ok: true; readonly parsed: ReturnType<typeof parseOrderPackageKey> } | { readonly ok: false; readonly message: string } {
  const trimmed = (packageKey ?? "").trim();
  if (!trimmed) return { ok: true, parsed: null };
  const parsed = parseOrderPackageKey(trimmed);
  if (!parsed) return { ok: true, parsed: null };
  if (parsed.tenantId && parsed.tenantId !== authenticatedTenantId) {
    return { ok: false, message: "Yetkisiz firma verisine erişim engellendi." };
  }
  if (parsed.channelId && allowedChannelIds && !allowedChannelIds.has(parsed.channelId)) {
    return { ok: false, message: "İstenen mağaza veya satış kanalı bu firmaya ait değil." };
  }
  return { ok: true, parsed };
}

function resolveUniqueOrder(
  orders: readonly AdapterOrderRecord[],
  channels: readonly ResolvedChannelConfig[],
  authenticatedTenantId: string,
  selector: OrderPackageSelector,
): ResolveUniqueOrderResult {
  const allowedChannelIds = new Set(channels.map((ch) => ch.id));
  const pkgKey = (selector.packageKey ?? "").trim();
  const orderCode = (selector.orderCode ?? "").trim();
  const explicitChannelId = (selector.channelId ?? "").trim();
  const explicitPkgId = (selector.shipmentPackageId ?? "").trim();
  const explicitTracking = (selector.trackingNumber ?? "").trim();

  if (!pkgKey && !orderCode) {
    return { ok: false, status: 400, code: "BAD_REQUEST", message: "Sipariş veya paket kimliği gerekli." };
  }

  const keyCheck = validateTenantPackageKey(pkgKey, authenticatedTenantId, allowedChannelIds);
  if (!keyCheck.ok) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: keyCheck.message };
  }
  if (explicitChannelId && !allowedChannelIds.has(explicitChannelId)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "İstenen mağaza veya satış kanalı bu firmaya ait değil.",
    };
  }

  if (pkgKey) {
    const exactMatches = orders.filter((o) => orderKeyFor(authenticatedTenantId, o) === pkgKey);
    if (exactMatches.length === 1) {
      return { ok: true, order: exactMatches[0]!, packageKey: pkgKey };
    }
    if (exactMatches.length > 1) {
      return {
        ok: false,
        status: 409,
        code: "AMBIGUOUS_ORDER_PACKAGE",
        message:
          "Bu sipariş için paket ve takip numarası olmadan birden fazla kayıt eşleşti. Yanlış barkod seçilmesini önlemek için işlem durduruldu.",
      };
    }
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Seçilen sipariş paketi aktif listede bulunamadı.",
    };
  }

  const targetLower = orderCode.toLowerCase();
  let matches = orders.filter(
    (o) => o.orderCode.toLowerCase() === targetLower || o.rawOrderCode.toLowerCase() === targetLower,
  );
  if (explicitChannelId) {
    matches = matches.filter((o) => o.channelId === explicitChannelId);
  }
  if (explicitPkgId) {
    matches = matches.filter((o) => o.shipmentPackageId === explicitPkgId);
  }
  if (explicitTracking) {
    const trkLower = explicitTracking.toLowerCase();
    matches = matches.filter((o) => o.trackingNumber.toLowerCase() === trkLower);
  }

  if (matches.length === 1) {
    const chosen = matches[0]!;
    return { ok: true, order: chosen, packageKey: orderKeyFor(authenticatedTenantId, chosen) };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      status: 409,
      code: "AMBIGUOUS_ORDER_PACKAGE",
      message: `"${orderCode}" için ${matches.length} farklı paket veya kanal kaydı bulundu. Yanlış kargo barkodu seçilmesini önlemek için işlem durduruldu; lütfen kanal, paket numarası veya takip numarası belirterek tekrar deneyin.`,
    };
  }
  return {
    ok: false,
    status: 404,
    code: "NOT_FOUND",
    message: `"${orderCode}" aktif listede bulunamadı.`,
  };
}

app.get("/internal/health", (c) => {
  return c.json({
    ok: true,
    data: {
      service: "omni-commerce-orders-hub",
      environment: c.env.ENVIRONMENT ?? "production",
      hasDb: Boolean(c.env.DB),
      hasEncryptionKey: Boolean(c.env.ENCRYPTION_KEY),
    },
  });
});

// ---------- CHANNEL CONNECTIONS CRUD ----------

app.get("/internal/channels", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const channels = await loadTenantOrderChannels(db, tenantId, encryptionKey);
  const data: OrderChannelConnectionSummary[] = channels.map((ch) => ({
    id: ch.id,
    provider: ch.provider,
    label: ch.label,
    codePrefix: ch.codePrefix,
    badgeColor: ch.badgeColor,
    isEnabled: ch.isEnabled,
    source: ch.source,
    maskedHint: ch.maskedHint,
    lastStatus: ch.lastStatus,
    lastMessage: ch.lastMessage,
    updatedAt: ch.updatedAt,
  }));
  return c.json({ ok: true, data });
});

app.post("/internal/channels", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");

  const body = await c.req.json().catch(() => null);
  const parsed = SaveOrderChannelConnectionInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message || "Geçersiz veri." } },
      400,
    );
  }

  const input = parsed.data;
  const id = input.id || `och_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const encrypted = await sealSecret(JSON.stringify(input.credentials), encryptionKey);

  await db
    .prepare(
      `INSERT INTO order_channel_connections
         (id, tenant_id, provider, label, code_prefix, badge_color, encrypted_credentials_json, is_enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(tenant_id, id) DO UPDATE SET
         provider = excluded.provider,
         label = excluded.label,
         code_prefix = excluded.code_prefix,
         badge_color = excluded.badge_color,
         encrypted_credentials_json = excluded.encrypted_credentials_json,
         is_enabled = excluded.is_enabled,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    )
    .bind(
      id,
      tenantId,
      input.provider,
      input.label,
      input.codePrefix ?? "",
      input.badgeColor ?? "#4f46e5",
      encrypted,
      input.isEnabled ? 1 : 0,
    )
    .run();

  return c.json({ ok: true, data: { id } });
});

app.delete("/internal/channels/:id", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  await db
    .prepare(`DELETE FROM order_channel_connections WHERE tenant_id = ? AND id = ?`)
    .bind(tenantId, id)
    .run();
  return c.json({ ok: true, data: { deleted: true } });
});

app.post("/internal/channels/:id/test", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const id = c.req.param("id");
  const channels = await loadTenantOrderChannels(db, tenantId, encryptionKey);
  const target = channels.find((ch) => ch.id === id);
  if (!target) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Kanal bağlantısı bulunamadı." } }, 404);
  }
  const tokenCtx = createTsoftRestTokenContext({ db, tenantId, encryptionKey });
  const result = await testOrderChannelConnection(target, tokenCtx);
  if (target.source === "orders_hub") {
    await db
      .prepare(
        `UPDATE order_channel_connections
         SET last_status = ?, last_message = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE tenant_id = ? AND id = ?`,
      )
      .bind(result.ok ? "ok" : "error", result.message, tenantId, id)
      .run();
  }
  return c.json({ ok: result.ok, data: result, error: result.ok ? undefined : { code: "TEST_FAILED", message: result.message } });
});

// ---------- LIVE MULTI-CHANNEL AGGREGATION HELPER ----------

const N11_AUTO_APPROVE_SETTING_KEY = "n11_auto_approve_weekdays";

async function loadN11AutoApproveSetting(db: D1Database, tenantId: string): Promise<boolean> {
  try {
    const row = await db
      .prepare(
        `SELECT setting_value FROM orders_hub_settings
         WHERE tenant_id = ? AND setting_key = ? LIMIT 1`,
      )
      .bind(tenantId, N11_AUTO_APPROVE_SETTING_KEY)
      .first<{ setting_value: string | null }>();
    if (!row || typeof row.setting_value !== "string") return false;
    const normalized = row.setting_value.trim().toLowerCase();
    return normalized === "1" || normalized === "true";
  } catch {
    return false;
  }
}

app.get("/internal/settings/n11-auto-approve", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const enabled = await loadN11AutoApproveSetting(db, tenantId);
  return c.json({
    ok: true,
    data: {
      enabled,
      excludeWeekends: true,
      isWeekdayNow: isIstanbulWeekday(),
    },
  });
});

app.put("/internal/settings/n11-auto-approve", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
  if (!body || typeof body.enabled !== "boolean") {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "enabled (boolean) alanı gerekli." } }, 400);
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
    .bind(tenantId, N11_AUTO_APPROVE_SETTING_KEY, body.enabled ? "1" : "0", nowIso)
    .run();
  return c.json({
    ok: true,
    data: {
      enabled: body.enabled,
      excludeWeekends: true,
      isWeekdayNow: isIstanbulWeekday(),
    },
  });
});

app.get("/internal/settings/warehouse-tsoft-status", async (c) => {
  if (c.get("role") !== "super_admin") {
    return c.json(
      { ok: false, error: { code: "FORBIDDEN", message: "Bu ayara yalnızca tam yetkili yöneticiler erişebilir." } },
      403,
      { "Cache-Control": "no-store" },
    );
  }
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const stores = await listWarehouseTsoftStoreSettings(db, tenantId, encryptionKey);
  return c.json({ ok: true, data: { stores } }, 200, { "Cache-Control": "no-store" });
});

app.put("/internal/settings/warehouse-tsoft-status", async (c) => {
  if (c.get("role") !== "super_admin") {
    return c.json(
      { ok: false, error: { code: "FORBIDDEN", message: "Bu ayarı yalnızca tam yetkili yöneticiler değiştirebilir." } },
      403,
      { "Cache-Control": "no-store" },
    );
  }
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const rawBody = await c.req.json().catch(() => null);
  const parsed = WarehouseTsoftStatusUpdateSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: parsed.error.issues[0]?.message || "Geçersiz T-Soft durum ayarı.",
        },
      },
      400,
      { "Cache-Control": "no-store" },
    );
  }
  const res = await validateAndSaveWarehouseTsoftStatus({
    db,
    tenantId,
    encryptionKey,
    channelId: parsed.data.channelId,
    targetStatusId: parsed.data.targetStatusId,
  });
  if (!res.ok) {
    return c.json(
      { ok: false, error: { code: res.code, message: res.message } },
      res.httpStatus,
      { "Cache-Control": "no-store" },
    );
  }
  return c.json(
    { ok: true, data: { channelId: res.channelId, selectedStatusId: res.selectedStatusId } },
    200,
    { "Cache-Control": "no-store" },
  );
});

async function loadUnpackedRecentLabeledCodes(
  db: D1Database,
  tenantId: string,
): Promise<{ readonly packageKeys: ReadonlySet<string>; readonly legacyOrderCodes: ReadonlySet<string> }> {
  const cutoffIso = new Date(Date.now() - 3 * DAY_MS).toISOString();
  try {
    const [printsRes, cacheRes, packedRes] = await Promise.all([
      db
        .prepare(
          `SELECT order_code, package_key FROM orders_label_prints
           WHERE tenant_id = ? AND printed_at >= ?`,
        )
        .bind(tenantId, cutoffIso)
        .all<{ order_code: string; package_key: string | null }>(),
      db
        .prepare(
          `SELECT order_code, package_key FROM orders_label_cache
           WHERE tenant_id = ? AND created_at >= ?`,
        )
        .bind(tenantId, cutoffIso)
        .all<{ order_code: string; package_key: string | null }>(),
      db
        .prepare(`SELECT order_code, package_key, display_order_code FROM orders_packing WHERE tenant_id = ?`)
        .bind(tenantId)
        .all<{ order_code: string; package_key: string | null; display_order_code: string | null }>(),
    ]);
    const packedPackageKeys = new Set<string>();
    const packedLegacyCodes = new Set<string>();
    for (const r of packedRes.results) {
      const pk = (r.package_key ?? "").trim() || (r.order_code.startsWith("v2|") ? r.order_code : "");
      if (pk) packedPackageKeys.add(pk);
      if (!r.order_code.startsWith("v2|")) packedLegacyCodes.add(r.order_code);
      const display = (r.display_order_code ?? "").trim();
      if (display) packedLegacyCodes.add(display);
    }
    const packageKeys = new Set<string>();
    const legacyOrderCodes = new Set<string>();
    for (const r of [...printsRes.results, ...cacheRes.results]) {
      const pk = (r.package_key ?? "").trim() || (r.order_code.startsWith("v2|") ? r.order_code : "");
      if (pk) {
        if (!packedPackageKeys.has(pk)) packageKeys.add(pk);
      } else if (!packedLegacyCodes.has(r.order_code)) {
        legacyOrderCodes.add(r.order_code);
      }
    }
    return { packageKeys, legacyOrderCodes };
  } catch {
    return { packageKeys: new Set<string>(), legacyOrderCodes: new Set<string>() };
  }
}

interface AggregateLiveOrdersOptions extends FetchChannelOrdersOptions {
  readonly allowN11AutoApprove?: boolean;
  readonly onlyChannelId?: string;
}

function extractChannelIdFromPackageKey(packageKey: string): string {
  return parseOrderPackageKey(packageKey)?.channelId.trim() || "";
}

async function aggregateLiveOrders(
  db: D1Database,
  tenantId: string,
  encryptionKey: string,
  opts?: AggregateLiveOrdersOptions,
): Promise<{
  channels: ResolvedChannelConfig[];
  liveOrders: AdapterOrderRecord[];
  liveCancelled: AdapterOrderRecord[];
  warnings: string[];
  failedChannels: Array<{ readonly id: string; readonly label: string }>;
  cancellationFailedChannelIds: Set<string>;
}> {
  const shouldCheckAutoApprove = Boolean(opts?.allowN11AutoApprove) && !opts?.includeAllStatuses;
  const [channels, autoApproveN11Weekdays] = await Promise.all([
    loadTenantOrderChannels(db, tenantId, encryptionKey),
    shouldCheckAutoApprove ? loadN11AutoApproveSetting(db, tenantId) : Promise.resolve(false),
  ]);
  const activeChannels = channels.filter((c) => c.isEnabled);
  const targetChannelId = (opts?.onlyChannelId || "").trim();
  const scopedChannels =
    targetChannelId && activeChannels.some((c) => c.id === targetChannelId)
      ? activeChannels.filter((c) => c.id === targetChannelId)
      : activeChannels;
  const hasEnabledN11 = scopedChannels.some((c) => c.provider === "n11");
  const unpackedRefs =
    !opts?.includeAllStatuses && hasEnabledN11
      ? await loadUnpackedRecentLabeledCodes(db, tenantId)
      : undefined;
  const tokenCtx = opts?.tokenCtx ?? createTsoftRestTokenContext({ db, tenantId, encryptionKey });
  const effectiveOpts: FetchChannelOrdersOptions = {
    ...opts,
    tenantId,
    tokenCtx,
    autoApproveN11Weekdays,
    ...(unpackedRefs && unpackedRefs.legacyOrderCodes.size > 0
      ? { includeShippedOrderCodes: unpackedRefs.legacyOrderCodes }
      : {}),
    ...(unpackedRefs && unpackedRefs.packageKeys.size > 0
      ? { includeShippedPackageKeys: unpackedRefs.packageKeys }
      : {}),
  };
  const results = await Promise.all(scopedChannels.map((ch) => fetchOrdersForChannel(ch, effectiveOpts)));

  const liveOrders: AdapterOrderRecord[] = [];
  const liveCancelled: AdapterOrderRecord[] = [];
  const warnings: string[] = [];
  const failedChannels: Array<{ readonly id: string; readonly label: string }> = [];
  const cancellationFailedChannelIds = new Set<string>();

  for (let i = 0; i < results.length; i += 1) {
    const r = results[i]!;
    const ch = scopedChannels[i]!;
    liveOrders.push(...r.orders);
    liveCancelled.push(...r.cancelled);
    if (r.warning) warnings.push(r.warning);
    if (r.failed) failedChannels.push({ id: ch.id, label: ch.label });
    if (r.cancellationCheckFailed) cancellationFailedChannelIds.add(ch.id);
  }

  const enrichedOrders = await enrichTsoftOrdersDesi(db, tenantId, encryptionKey, channels, liveOrders, tokenCtx);
  enrichedOrders.sort((a, b) => b.dateMs - a.dateMs);
  return { channels, liveOrders: enrichedOrders, liveCancelled, warnings, failedChannels, cancellationFailedChannelIds };
}

function resolveDhlMarketplaceDesi(channels: readonly ResolvedChannelConfig[]): number {
  const dhlChannel =
    channels.find((ch) => ch.provider === "dhl_mng" && ch.isEnabled) ??
    channels.find((ch) => ch.provider === "dhl_mng");
  const raw = String(dhlChannel?.credentials.marketplaceDesi ?? "").trim();
  const parsed = Number(raw.replace(",", "."));
  if (raw !== "" && Number.isFinite(parsed)) {
    return Math.max(0, Math.min(500, Math.ceil(parsed)));
  }
  return 3;
}

function resolveEffectiveOrderDesi(order: AdapterOrderRecord, dhlMarketplaceDesi: number): number {
  const isMarketplace =
    order.channelProvider === "trendyol" ||
    order.channelProvider === "hepsiburada" ||
    order.channelProvider === "n11" ||
    order.channelProvider === "amazon";
  if (isMarketplace && order.cargo === "DHL") {
    return Math.max(dhlMarketplaceDesi, Math.ceil(Number(order.desi) || 0));
  }
  return order.desi;
}

const dhlPreRegCooldown = new Map<string, number>();

function isShippedN11Dhl(order: AdapterOrderRecord): boolean {
  return order.channelProvider === "n11" && detectOfficialCarrier(order.cargo) === "dhl" &&
    order.processStatus.trim().toLowerCase() === "shipped";
}

function isEligibleForDhlPreReg(order: AdapterOrderRecord): boolean {
  if (isShippedN11Dhl(order)) return false;
  if (!order.canPrintLabel) return false;
  if (detectOfficialCarrier(order.cargo) !== "dhl") return false;
  if (order.channelProvider === "tsoft_rest") return true;
  if (order.channelProvider === "trendyol" || order.channelProvider === "n11") {
    return (
      Boolean(order.trackingNumber) &&
      order.trackingNumber.toUpperCase() !== order.rawOrderCode.toUpperCase() &&
      /^[A-Za-z0-9_-]{4,24}$/.test(order.trackingNumber)
    );
  }
  return false;
}

async function scheduleDhlPreRegister(
  db: D1Database,
  tenantId: string,
  channels: readonly ResolvedChannelConfig[],
  pendingOrders: readonly AdapterOrderRecord[],
): Promise<void> {
  const dhlChannel = channels.find((ch) => ch.provider === "dhl_mng" && ch.isEnabled);
  if (!dhlChannel) return;

  const nowMs = Date.now();
  const candidates = pendingOrders.filter((o) => {
    if (!isEligibleForDhlPreReg(o)) return false;
    const pkgKey = orderKeyFor(tenantId, o);
    const exp = dhlPreRegCooldown.get(pkgKey) ?? 0;
    return exp <= nowMs;
  });
  if (candidates.length === 0) return;

  const limitedCandidates = candidates.slice(0, 30);
  const placeholders = limitedCandidates.map(() => "?").join(",");
  const keys = limitedCandidates.map((o) => orderKeyFor(tenantId, o));
  const alreadyKnown = new Set<string>();

  try {
    const [preregRes, cacheRes] = await Promise.all([
      db
        .prepare(
          `SELECT order_code FROM orders_dhl_prereg
           WHERE tenant_id = ? AND order_code IN (${placeholders})`,
        )
        .bind(tenantId, ...keys)
        .all<{ order_code: string }>(),
      db
        .prepare(
          `SELECT order_code, package_key FROM orders_label_cache
           WHERE tenant_id = ? AND (package_key IN (${placeholders}) OR order_code IN (${placeholders}))`,
        )
        .bind(tenantId, ...keys, ...keys)
        .all<{ order_code: string; package_key?: string | null }>(),
    ]);
    for (const r of preregRes.results) alreadyKnown.add(r.order_code);
    for (const r of cacheRes.results) alreadyKnown.add((r.package_key || "").trim() || r.order_code);
    for (const key of alreadyKnown) {
      dhlPreRegCooldown.set(key, nowMs + 6 * 60 * 60 * 1000);
    }
  } catch {
    return;
  }

  const todo = limitedCandidates.filter((o) => !alreadyKnown.has(orderKeyFor(tenantId, o))).slice(0, 6);
  if (todo.length === 0) return;

  for (const o of todo) {
    dhlPreRegCooldown.set(orderKeyFor(tenantId, o), nowMs + 120 * 1000);
  }

  const okKeys: string[] = [];
  for (let i = 0; i < todo.length; i += 2) {
    const batch = todo.slice(i, i + 2);
    await Promise.all(
      batch.map(async (order) => {
        try {
          const res = await fetchDhlMngOfficialLabel(dhlChannel, order, undefined, { preRegisterOnly: true });
          if (res.ok) {
            const pkgKey = orderKeyFor(tenantId, order);
            okKeys.push(pkgKey);
            dhlPreRegCooldown.set(pkgKey, Date.now() + 6 * 60 * 60 * 1000);
          }
        } catch {
          // Best-effort background pre-registration
        }
      }),
    );
  }

  if (okKeys.length > 0) {
    const nowIso = new Date().toISOString();
    const cutoffIso = new Date(Date.now() - 14 * DAY_MS).toISOString();
    try {
      await db.batch([
        db
          .prepare(`DELETE FROM orders_dhl_prereg WHERE tenant_id = ? AND registered_at < ?`)
          .bind(tenantId, cutoffIso),
        ...okKeys.map((key) =>
          db
            .prepare(
              `INSERT OR REPLACE INTO orders_dhl_prereg (tenant_id, order_code, registered_at)
               VALUES (?, ?, ?)`,
            )
            .bind(tenantId, key, nowIso),
        ),
      ]);
    } catch {
      // Ignore transient D1 write failure in background task
    }
  }
}

// ---------- MAIN ORDERS REPORT ----------

app.get("/internal/report", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");

  const tabRaw = c.req.query("tab") || "pending";
  const tab: OrderBoardTab =
    tabRaw === "done" || tabRaw === "errors" || tabRaw === "cancelled" ? tabRaw : "pending";
  const q = (c.req.query("q") || "").trim().toLocaleLowerCase("tr-TR");
  const forceRefresh = c.req.query("refresh") === "1";
  const isReadOnlyCaller =
    c.req.header("x-internal-gateway") === "omni-warehouse-hub" || c.req.query("readOnly") === "1";

  const [agg, packedRows, errorRows, labelPrintRows, picklistRows, cancelRows] = await Promise.all([
    aggregateLiveOrders(db, tenantId, encryptionKey, {
      forceRefresh,
      allowN11AutoApprove: !isReadOnlyCaller && tab === "pending",
    }),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id, display_order_code,
                channel_label, customer_name, customer_sub, cargo, tracking_number, desi, actor, item_count, packed_at
         FROM orders_packing WHERE tenant_id = ? ORDER BY packed_at DESC LIMIT 300`,
      )
      .bind(tenantId)
      .all<{
        order_code: string;
        package_key: string | null;
        channel_id: string | null;
        shipment_package_id: string | null;
        display_order_code: string | null;
        channel_label: string;
        customer_name: string;
        customer_sub: string;
        cargo: string;
        tracking_number: string;
        desi: number;
        actor: string;
        item_count: number;
        packed_at: string;
      }>(),
    db
      .prepare(
        `SELECT id, order_code, channel_label, customer_name, actor, error_message, created_at
         FROM orders_scan_errors WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 200`,
      )
      .bind(tenantId)
      .all<{
        id: string;
        order_code: string;
        channel_label: string;
        customer_name: string;
        actor: string;
        error_message: string;
        created_at: string;
      }>(),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id, printed_by, printed_at, print_count
         FROM orders_label_prints WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .all<{
        order_code: string;
        package_key: string | null;
        channel_id: string | null;
        shipment_package_id: string | null;
        printed_by: string;
        printed_at: string;
        print_count: number | null;
      }>(),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id, scope, printed_by, printed_at
         FROM orders_picklist_prints WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .all<{
        order_code: string;
        package_key: string | null;
        channel_id: string | null;
        shipment_package_id: string | null;
        scope: string;
        printed_by: string;
        printed_at: string;
      }>(),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, raw_order_code, shipment_package_id, display_order_code,
                channel_label, customer_name, cancel_stage, cancel_reason, cargo, detected_at, acknowledged_at, acknowledged_by, deleted_at
         FROM orders_cancellations
         WHERE tenant_id = ? AND (deleted_at IS NULL OR detected_at >= ?)
         ORDER BY detected_at DESC`,
      )
      .bind(tenantId, new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString())
      .all<{
        order_code: string;
        package_key: string | null;
        channel_id: string | null;
        raw_order_code: string | null;
        shipment_package_id: string | null;
        display_order_code: string | null;
        channel_label: string;
        customer_name: string;
        cancel_stage: string;
        cancel_reason: string | null;
        cargo: string | null;
        detected_at: string;
        acknowledged_at: string | null;
        acknowledged_by: string | null;
        deleted_at: string | null;
      }>(),
  ]);

  const packedIndex = buildOrderLookupIndex(packedRows.results);
  const labelIndex = buildOrderLookupIndex(labelPrintRows.results);
  const picklistIndex = buildOrderLookupIndex(picklistRows.results);
  const cancelIndex = buildOrderLookupIndex(cancelRows.results);
  const allLiveFreq = buildOrderCodeFrequencyMaps([...agg.liveOrders, ...agg.liveCancelled], agg.channels);

  // Auto-delete acknowledged cancellations after 2 business days (excluding Saturday & Sunday, Europe/Istanbul)
  const expiredAckCodes: string[] = [];
  const activeCancelRows = cancelRows.results.filter((r) => {
    if (r.deleted_at) return false;
    if (r.acknowledged_at && hasElapsedBusinessDays(r.acknowledged_at, 2)) {
      expiredAckCodes.push(r.order_code);
      return false;
    }
    return true;
  });
  const CANCEL_BATCH_SIZE = 50;
  if (!isReadOnlyCaller && expiredAckCodes.length > 0) {
    for (let i = 0; i < expiredAckCodes.length; i += CANCEL_BATCH_SIZE) {
      const chunk = expiredAckCodes.slice(i, i + CANCEL_BATCH_SIZE);
      await db
        .batch(
          chunk.map((code) =>
            db
              .prepare(
                `UPDATE orders_cancellations
                 SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE tenant_id = ? AND order_code = ? AND deleted_at IS NULL`,
              )
              .bind(tenantId, code),
          ),
        )
        .catch(() => null);
    }
  }

  // Persist newly detected cancellations & changed cancel reasons/cargo in batches of max 50
  const pendingCancelUpdates: D1PreparedStatement[] = [];
  const pendingCancelInserts: Array<{
    stmt: D1PreparedStatement;
    rowObj: (typeof activeCancelRows)[number];
  }> = [];
  const nowIso = new Date().toISOString();

  for (const co of agg.liveCancelled) {
    const pkgKey = orderKeyFor(tenantId, co);
    const existing = lookupOrderRecord(cancelIndex, tenantId, co, allLiveFreq);
    const liveReason = (co.cancelReason || "").trim() || null;
    const rawCargo = (co.cargo || "").trim();
    const liveCargo = rawCargo && rawCargo !== "-" ? rawCargo : null;
    if (existing) {
      if (!existing.deleted_at) {
        const nextReason = !existing.cancel_reason && liveReason ? liveReason : existing.cancel_reason;
        const nextCargo = !existing.cargo && liveCargo ? liveCargo : existing.cargo;
        if (nextReason !== existing.cancel_reason || nextCargo !== existing.cargo) {
          existing.cancel_reason = nextReason;
          existing.cargo = nextCargo;
          if (!isReadOnlyCaller) {
            pendingCancelUpdates.push(
              db
                .prepare(
                  `UPDATE orders_cancellations SET cancel_reason = ?, cargo = ? WHERE tenant_id = ? AND order_code = ?`,
                )
                .bind(nextReason, nextCargo, tenantId, existing.order_code),
            );
          }
        }
      }
      continue;
    }
    const stage = lookupOrderRecord(packedIndex, tenantId, co, allLiveFreq)
      ? "Paketlendi"
      : lookupOrderRecord(labelIndex, tenantId, co, allLiveFreq)
        ? "Kargo barkodu basıldı"
        : lookupOrderRecord(picklistIndex, tenantId, co, allLiveFreq)
          ? "Liste yazdırıldı"
          : "İşlem yapılmadı";
    const rowObj = {
      order_code: pkgKey,
      package_key: pkgKey,
      channel_id: co.channelId,
      raw_order_code: co.rawOrderCode,
      shipment_package_id: co.shipmentPackageId,
      display_order_code: co.orderCode,
      channel_label: co.channelLabel,
      customer_name: co.customerName,
      cancel_stage: stage,
      cancel_reason: liveReason,
      cargo: liveCargo,
      detected_at: nowIso,
      acknowledged_at: null,
      acknowledged_by: null,
      deleted_at: null,
    };
    cancelIndex.byPackageKey.set(pkgKey, rowObj);
    if (isReadOnlyCaller) {
      activeCancelRows.unshift(rowObj);
    } else {
      pendingCancelInserts.push({
        stmt: db
          .prepare(
            `INSERT OR IGNORE INTO orders_cancellations
               (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id, display_order_code,
                channel_label, customer_name, cancel_stage, cancel_reason, cargo)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            tenantId,
            pkgKey,
            pkgKey,
            co.channelId,
            co.rawOrderCode,
            co.shipmentPackageId,
            co.orderCode,
            co.channelLabel,
            co.customerName,
            stage,
            liveReason,
            liveCargo,
          ),
        rowObj,
      });
    }
  }

  if (!isReadOnlyCaller && pendingCancelUpdates.length > 0) {
    for (let i = 0; i < pendingCancelUpdates.length; i += CANCEL_BATCH_SIZE) {
      await db.batch(pendingCancelUpdates.slice(i, i + CANCEL_BATCH_SIZE)).catch(() => null);
    }
  }

  if (!isReadOnlyCaller && pendingCancelInserts.length > 0) {
    for (let i = 0; i < pendingCancelInserts.length; i += CANCEL_BATCH_SIZE) {
      const chunk = pendingCancelInserts.slice(i, i + CANCEL_BATCH_SIZE);
      const batchRes = await db.batch(chunk.map((item) => item.stmt)).catch(() => null);
      for (let idx = 0; idx < chunk.length; idx += 1) {
        const res = batchRes?.[idx];
        if (!res || (res.meta?.changes ?? 0) > 0) {
          activeCancelRows.unshift(chunk[idx]!.rowObj);
        }
      }
    }
  }

  const dhlMarketplaceDesi = resolveDhlMarketplaceDesi(agg.channels);

  // Build pending rows (exclude packed packages using exact packageKey / safe legacy fallback)
  const pendingRows: UnifiedOrderRow[] = agg.liveOrders
    .filter((o) => !lookupOrderRecord(packedIndex, tenantId, o, allLiveFreq))
    .map((o) => {
      const pkgKey = orderKeyFor(tenantId, o);
      const lp = lookupOrderRecord(labelIndex, tenantId, o, allLiveFreq);
      const pl = lookupOrderRecord(picklistIndex, tenantId, o, allLiveFreq);
      return {
        packageKey: pkgKey,
        orderCode: o.orderCode,
        rawOrderCode: o.rawOrderCode,
        channelId: o.channelId,
        channelLabel: o.channelLabel,
        channelProvider: o.channelProvider,
        channelColor: o.channelColor,
        dateStr: o.dateStr,
        dateMs: o.dateMs,
        processStatus: o.processStatus,
        customerName: o.customerName,
        customerSub: o.customerSub,
        desi: resolveEffectiveOrderDesi(o, dhlMarketplaceDesi),
        cargo: o.cargo,
        trackingNumber: o.trackingNumber,
        shipmentPackageId: o.shipmentPackageId,
        isBayi: o.isBayi,
        isCancelled: false,
        canPrintLabel: o.canPrintLabel,
        labelBlockedReason: o.labelBlockedReason,
        labelPrinted: Boolean(lp),
        labelPrintLegacy: Boolean(lp && !lp.package_key && !lp.order_code.startsWith("v2|")),
        labelPrintedAt: lp?.printed_at ?? null,
        labelPrintedBy: lp?.printed_by ?? null,
        labelPrintCount: lp ? Math.max(1, Number(lp.print_count ?? 1)) : 0,
        picklistPrinted: Boolean(pl),
        picklistPrintedAt: pl?.printed_at ?? null,
        picklistPrintedBy: pl?.printed_by ?? null,
        actor: null,
        packedAt: null,
        itemCount: o.items.reduce((s, i) => s + i.qty, 0),
        errorMessage: null,
        cancelStage: null,
        cancelAcknowledged: false,
        cancelAcknowledgedBy: null,
      };
    });

  const unprintedNormal = pendingRows.filter((r) => !r.isBayi && !r.picklistPrinted && !r.labelPrinted).length;
  const unprintedBayi = pendingRows.filter((r) => r.isBayi && !r.picklistPrinted).length;
  const unackedCancels = activeCancelRows.filter((r) => !r.acknowledged_at).length;

  const packedDisplayFreq = new Map<string, number>();
  for (const r of packedRows.results) {
    const dc = (r.display_order_code || "").trim() || r.order_code;
    packedDisplayFreq.set(dc, (packedDisplayFreq.get(dc) ?? 0) + 1);
  }
  const doneRows: UnifiedOrderRow[] = packedRows.results.map((r) => {
    const pkgKey = (r.package_key || "").trim() || r.order_code;
    const displayCode = (r.display_order_code || "").trim() || r.order_code;
    let lp = labelIndex.byPackageKey.get(pkgKey);
    if (!lp && (packedDisplayFreq.get(displayCode) ?? 0) === 1 && (allLiveFreq.orderCodeFreq.get(displayCode) ?? 0) <= 1) {
      const legacyCandidate = labelIndex.byLegacyOrderCode.get(displayCode);
      const rowCh = (r.channel_id || "").trim();
      const effPrefix = rowCh ? (allLiveFreq.channelPrefixById.get(rowCh) ?? "") : "";
      const hasUniquePrefix = effPrefix.length > 0 && displayCode.toUpperCase().startsWith(effPrefix);
      if (
        legacyCandidate &&
        isUnambiguousLegacyMatch(allLiveFreq, rowCh, (r.shipment_package_id || "").trim(), legacyCandidate, hasUniquePrefix)
      ) {
        lp = legacyCandidate;
      }
    }
    const parsedPkg = parseOrderPackageKey(pkgKey);
    const verifiedRawOrderCode =
      parsedPkg && (!parsedPkg.tenantId || parsedPkg.tenantId === tenantId) ? parsedPkg.rawOrderCode : "";
    const ms = Date.parse(r.packed_at) || 0;
    return {
      packageKey: pkgKey,
      orderCode: displayCode,
      rawOrderCode: verifiedRawOrderCode,
      channelId: r.channel_id || "",
      channelLabel: r.channel_label || "Kanal",
      channelProvider: "tsoft_rest",
      channelColor: "#10b981",
      dateStr: formatIstanbulDate(ms),
      dateMs: ms,
      processStatus: "Paketlendi",
      customerName: r.customer_name || "-",
      customerSub: r.customer_sub || "",
      desi: r.desi || 1,
      cargo: r.cargo || "-",
      trackingNumber: r.tracking_number || displayCode,
      shipmentPackageId: r.shipment_package_id || "",
      isBayi: false,
      isCancelled: false,
      canPrintLabel: true,
      labelBlockedReason: "",
      labelPrinted: Boolean(lp),
      labelPrintedAt: lp?.printed_at ?? null,
      labelPrintedBy: lp?.printed_by ?? null,
      labelPrintCount: lp ? Math.max(1, Number(lp.print_count ?? 1)) : 0,
      picklistPrinted: true,
      picklistPrintedAt: null,
      actor: r.actor,
      packedAt: r.packed_at,
      itemCount: r.item_count,
      errorMessage: null,
      cancelStage: null,
      cancelAcknowledged: false,
      cancelAcknowledgedBy: null,
    };
  });

  const scanErrorRows: UnifiedOrderRow[] = errorRows.results.map((r) => {
    const ms = Date.parse(r.created_at) || 0;
    return {
      packageKey: r.id,
      orderCode: r.order_code,
      rawOrderCode: r.order_code,
      channelId: "",
      channelLabel: r.channel_label || "Kanal",
      channelProvider: "tsoft_rest",
      channelColor: "#ef4444",
      dateStr: formatIstanbulDate(ms),
      dateMs: ms,
      processStatus: "Okutma Hatası",
      customerName: r.customer_name || "-",
      customerSub: "",
      desi: 0,
      cargo: "-",
      trackingNumber: "",
      shipmentPackageId: "",
      isBayi: false,
      isCancelled: false,
      canPrintLabel: false,
      labelBlockedReason: "",
      labelPrinted: false,
      labelPrintedAt: null,
      labelPrintedBy: null,
      labelPrintCount: 0,
      picklistPrinted: false,
      picklistPrintedAt: null,
      actor: r.actor,
      packedAt: null,
      itemCount: 0,
      errorMessage: r.error_message,
      cancelStage: null,
      cancelAcknowledged: false,
      cancelAcknowledgedBy: null,
    };
  });

  const cancelStageRank = (stage: string): number => {
    if (stage === "Paketlendi") return 0;
    if (stage === "Kargo barkodu basıldı") return 1;
    if (stage === "Liste yazdırıldı") return 2;
    return 3;
  };
  const sortedActiveCancelRows = [...activeCancelRows].sort((a, b) => {
    const aAck = Boolean(a.acknowledged_at);
    const bAck = Boolean(b.acknowledged_at);
    if (aAck !== bAck) return aAck ? 1 : -1;
    if (!aAck && !bAck) {
      const rankDiff = cancelStageRank(a.cancel_stage) - cancelStageRank(b.cancel_stage);
      if (rankDiff !== 0) return rankDiff;
    }
    const aMs = Date.parse(a.detected_at) || 0;
    const bMs = Date.parse(b.detected_at) || 0;
    if (bMs !== aMs) return bMs - aMs;
    if (b.detected_at !== a.detected_at) return b.detected_at > a.detected_at ? 1 : -1;
    return a.order_code.localeCompare(b.order_code);
  });
  const channelProviderById = new Map(agg.channels.map((ch) => [ch.id, ch.provider]));

  const cancelledListRows: UnifiedOrderRow[] = sortedActiveCancelRows.map((r) => {
    const ms = Date.parse(r.detected_at) || 0;
    const pkgKey = (r.package_key || "").trim() || r.order_code;
    const displayCode = (r.display_order_code || "").trim() || r.order_code;
    const resolvedProvider = (r.channel_id && channelProviderById.get(r.channel_id)) || "tsoft_rest";
    return {
      packageKey: pkgKey,
      orderCode: displayCode,
      rawOrderCode: (r.raw_order_code || "").trim() || displayCode,
      channelId: r.channel_id || "",
      channelLabel: r.channel_label || "Kanal",
      channelProvider: resolvedProvider,
      channelColor: "#ef4444",
      dateStr: formatIstanbulDate(ms, true),
      dateMs: ms,
      processStatus: "Müşteri İptal",
      customerName: r.customer_name || "-",
      customerSub: "",
      desi: 0,
      cargo: r.cargo || "-",
      trackingNumber: "",
      shipmentPackageId: r.shipment_package_id || "",
      isBayi: false,
      isCancelled: true,
      canPrintLabel: false,
      labelBlockedReason: "",
      labelPrinted: false,
      labelPrintedAt: null,
      labelPrintedBy: null,
      labelPrintCount: 0,
      picklistPrinted: false,
      picklistPrintedAt: null,
      actor: null,
      packedAt: null,
      itemCount: 0,
      errorMessage: null,
      cancelStage: r.cancel_stage,
      cancelReason: r.cancel_reason ? formatCancelReasonTr(r.cancel_reason) : null,
      cancelAcknowledged: Boolean(r.acknowledged_at),
      cancelAcknowledgedBy: r.acknowledged_by,
    };
  });

  let selectedRows =
    tab === "done"
      ? doneRows
      : tab === "errors"
        ? scanErrorRows
        : tab === "cancelled"
          ? cancelledListRows
          : pendingRows;

  if (q) {
    selectedRows = selectedRows.filter(
      (r) =>
        r.orderCode.toLocaleLowerCase("tr-TR").includes(q) ||
        r.rawOrderCode.toLocaleLowerCase("tr-TR").includes(q) ||
        r.shipmentPackageId.toLocaleLowerCase("tr-TR").includes(q) ||
        r.trackingNumber.toLocaleLowerCase("tr-TR").includes(q) ||
        r.customerName.toLocaleLowerCase("tr-TR").includes(q) ||
        r.customerSub.toLocaleLowerCase("tr-TR").includes(q) ||
        r.channelLabel.toLocaleLowerCase("tr-TR").includes(q),
    );
  }

  let hasMore = false;
  if (tab === "cancelled" && selectedRows.length > 500) {
    hasMore = true;
    selectedRows = selectedRows.slice(0, 500);
  }

  const channelNames = Array.from(new Set(pendingRows.map((r) => r.channelLabel))).sort((a, b) =>
    a.localeCompare(b, "tr"),
  );
  const carrierNames = Array.from(new Set(pendingRows.map((r) => r.cargo).filter((v) => v && v !== "-"))).sort((a, b) =>
    a.localeCompare(b, "tr"),
  );

  const response: OrdersReportResponse = {
    tab,
    rows: selectedRows,
    counts: {
      pending: pendingRows.length,
      done: doneRows.length,
      errors: scanErrorRows.length,
      cancelled: activeCancelRows.length,
      unprintedNormal,
      unprintedBayi,
      unackedCancels,
    },
    channels: channelNames,
    carriers: carrierNames,
    warnings: agg.warnings,
    fetchedAt: new Date().toISOString(),
    hasMore,
  };

  if (!isReadOnlyCaller) {
    try {
      c.executionCtx.waitUntil(runKvkkAutoCleanup(db, tenantId));
    } catch {
      // Non-blocking background KVKK cleanup
    }

    if (tab === "pending" && !q) {
      const pendingKeySet = new Set(pendingRows.map((r) => r.packageKey || r.orderCode));
      const pendingAdapterOrders = agg.liveOrders.filter((o) => pendingKeySet.has(orderKeyFor(tenantId, o)));
      if (pendingAdapterOrders.length > 0) {
        try {
          c.executionCtx.waitUntil(scheduleDhlPreRegister(db, tenantId, agg.channels, pendingAdapterOrders));
        } catch {
          // Non-blocking background pre-registration
        }
      }
    }
  }

  return c.json({ ok: true, data: response });
});

const kvkkCleanupLastRun = new Map<string, number>();
const kvkkCleanupInFlight = new Map<string, Promise<KvkkCleanupResult>>();
const KVKK_CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

export interface KvkkCleanupResult {
  readonly ok: boolean;
  readonly deletedLabels: number;
  readonly clearedNames: number;
}

async function runKvkkAutoCleanup(
  db: D1Database,
  tenantId: string,
  options?: { readonly skipInterval?: boolean },
): Promise<KvkkCleanupResult> {
  const existing = kvkkCleanupInFlight.get(tenantId);
  if (existing) return existing;

  if (!options?.skipInterval) {
    const lastRun = kvkkCleanupLastRun.get(tenantId) ?? 0;
    if (Date.now() - lastRun < KVKK_CLEANUP_INTERVAL_MS) {
      return { ok: true, deletedLabels: 0, clearedNames: 0 };
    }
  }

  const task = (async (): Promise<KvkkCleanupResult> => {
    try {
      const batchRes = await db.batch([
        db
          .prepare(
            `DELETE FROM orders_dhl_label_state
             WHERE tenant_id = ? AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-4 days')`,
          )
          .bind(tenantId),
        db
          .prepare(
            `DELETE FROM orders_label_cache
             WHERE tenant_id = ? AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 days')`,
          )
          .bind(tenantId),
        db
          .prepare(
            `UPDATE orders_cancellations
             SET customer_name = '[KVKK Temizlendi]'
             WHERE tenant_id = ?
               AND (acknowledged_at IS NOT NULL OR deleted_at IS NOT NULL)
               AND detected_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
               AND customer_name != '[KVKK Temizlendi]'`,
          )
          .bind(tenantId),
        db
          .prepare(
            `UPDATE orders_cancellations
             SET customer_name = '[KVKK Temizlendi]'
             WHERE tenant_id = ?
               AND detected_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-60 days')
               AND customer_name != '[KVKK Temizlendi]'`,
          )
          .bind(tenantId),
        db
          .prepare(
            `UPDATE orders_packing
             SET customer_name = '', customer_sub = ''
             WHERE tenant_id = ?
               AND packed_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
               AND (customer_name != '' OR customer_sub != '')`,
          )
          .bind(tenantId),
        db
          .prepare(
            `UPDATE orders_scan_errors
             SET customer_name = ''
             WHERE tenant_id = ?
               AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
               AND customer_name != ''`,
          )
          .bind(tenantId),
      ]);
      const deletedLabels = Number(batchRes[1]?.meta?.changes ?? 0);
      const clearedNames =
        Number(batchRes[2]?.meta?.changes ?? 0) +
        Number(batchRes[3]?.meta?.changes ?? 0) +
        Number(batchRes[4]?.meta?.changes ?? 0) +
        Number(batchRes[5]?.meta?.changes ?? 0);
      const at = new Date().toISOString();
      await db
        .prepare(
          `INSERT INTO orders_hub_settings (tenant_id, setting_key, setting_value, updated_at)
           VALUES (?, 'kvkk_cleanup_last', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           ON CONFLICT(tenant_id, setting_key) DO UPDATE SET
             setting_value = excluded.setting_value,
             updated_at = excluded.updated_at`,
        )
        .bind(tenantId, JSON.stringify({ at, labels: deletedLabels, names: clearedNames }))
        .run();
      kvkkCleanupLastRun.set(tenantId, Date.now());
      return { ok: true, deletedLabels, clearedNames };
    } catch {
      return { ok: false, deletedLabels: 0, clearedNames: 0 };
    }
  })();

  kvkkCleanupInFlight.set(tenantId, task);
  try {
    return await task;
  } finally {
    kvkkCleanupInFlight.delete(tenantId);
  }
}

// ---------- ALL-STATUS SALES ORDERS (NON-WAREHOUSE VIEW) ----------

function classifySalesOrderBucket(status: string, isCancelled: boolean): "active" | "shipped" | "cancelled" {
  const s = status.toLocaleLowerCase("tr-TR");
  if (isCancelled || s.includes("iptal") || s.includes("iade") || s.includes("cancel") || s.includes("return")) {
    return "cancelled";
  }
  if (s.includes("tamamlanmad") || s.includes("tamamlanmam")) {
    return "active";
  }
  if (
    s.includes("teslim") ||
    s.includes("tamamland") ||
    s.includes("kargoya verildi") ||
    s.includes("kargoda") ||
    s.includes("shipped") ||
    s.includes("delivered")
  ) {
    return "shipped";
  }
  return "active";
}

app.get("/internal/all-orders", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");

  const daysParam = Number(c.req.query("days") || "30");
  const days = Number.isFinite(daysParam) ? Math.min(365, Math.max(1, Math.round(daysParam))) : 30;
  const q = (c.req.query("q") || "").trim().toLocaleLowerCase("tr-TR");
  const forceRefresh = c.req.query("refresh") === "1";

  const agg = await aggregateLiveOrders(db, tenantId, encryptionKey, {
    includeAllStatuses: true,
    daysBack: days,
    forceRefresh,
  });

  const seen = new Set<string>();
  const allRows: UnifiedOrderRow[] = [];
  const dhlMarketplaceDesi = resolveDhlMarketplaceDesi(agg.channels);
  let activeCount = 0;
  let shippedCount = 0;
  let cancelledCount = 0;

  for (const o of agg.liveOrders) {
    const key = orderKeyFor(tenantId, o);
    if (seen.has(key)) continue;
    seen.add(key);

    const bucket = classifySalesOrderBucket(o.processStatus, o.isCancelled);
    if (bucket === "cancelled") cancelledCount += 1;
    else if (bucket === "shipped") shippedCount += 1;
    else activeCount += 1;

    allRows.push({
      packageKey: key,
      orderCode: o.orderCode,
      rawOrderCode: o.rawOrderCode,
      channelId: o.channelId,
      channelLabel: o.channelLabel,
      channelProvider: o.channelProvider,
      channelColor: o.channelColor,
      dateStr: o.dateStr,
      dateMs: o.dateMs,
      processStatus: o.processStatus,
      customerName: o.customerName,
      customerSub: o.customerSub,
      desi: resolveEffectiveOrderDesi(o, dhlMarketplaceDesi),
      cargo: o.cargo,
      trackingNumber: o.trackingNumber,
      shipmentPackageId: o.shipmentPackageId,
      isBayi: o.isBayi,
      isCancelled: bucket === "cancelled",
      canPrintLabel: o.canPrintLabel,
      labelBlockedReason: o.labelBlockedReason,
      labelPrinted: false,
      labelPrintedAt: null,
      labelPrintedBy: null,
      labelPrintCount: 0,
      picklistPrinted: false,
      picklistPrintedAt: null,
      actor: null,
      packedAt: null,
      itemCount: o.items.reduce((s, i) => s + i.qty, 0),
      errorMessage: null,
      cancelStage: null,
      cancelAcknowledged: false,
      cancelAcknowledgedBy: null,
      totalPrice: o.totalPrice ?? 0,
      currency: o.currency ?? "TRY",
      addressSummary: "",
      items: toOrderLineDetails(o.items),
    });
  }

  let filteredRows = allRows;
  if (q) {
    filteredRows = allRows.filter(
      (r) =>
        r.orderCode.toLocaleLowerCase("tr-TR").includes(q) ||
        r.rawOrderCode.toLocaleLowerCase("tr-TR").includes(q) ||
        r.shipmentPackageId.toLocaleLowerCase("tr-TR").includes(q) ||
        r.customerName.toLocaleLowerCase("tr-TR").includes(q) ||
        r.customerSub.toLocaleLowerCase("tr-TR").includes(q) ||
        r.channelLabel.toLocaleLowerCase("tr-TR").includes(q) ||
        r.processStatus.toLocaleLowerCase("tr-TR").includes(q) ||
        r.trackingNumber.toLocaleLowerCase("tr-TR").includes(q),
    );
  }

  const statuses = Array.from(new Set(allRows.map((r) => r.processStatus).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b, "tr"),
  );
  const channelNames = Array.from(new Set(allRows.map((r) => r.channelLabel))).sort((a, b) =>
    a.localeCompare(b, "tr"),
  );
  const carrierNames = Array.from(new Set(allRows.map((r) => r.cargo).filter((v) => v && v !== "-"))).sort((a, b) =>
    a.localeCompare(b, "tr"),
  );

  const response: AllOrdersResponse = {
    rows: filteredRows,
    counts: {
      total: allRows.length,
      active: activeCount,
      shipped: shippedCount,
      cancelled: cancelledCount,
    },
    statuses,
    channels: channelNames,
    carriers: carrierNames,
    warnings: agg.warnings,
    days,
    fetchedAt: new Date().toISOString(),
  };

  return c.json({ ok: true, data: response });
});

// ---------- INLINE ORDER DETAIL ----------

app.get("/internal/detail", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const packageKey = (c.req.query("packageKey") || "").trim();
  const orderCode = (c.req.query("order") || "").trim();
  const channelId = (c.req.query("channelId") || "").trim();
  const shipmentPackageId = (c.req.query("shipmentPackageId") || "").trim();
  const trackingNumber = (c.req.query("trackingNumber") || "").trim();

  if (!packageKey && !orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu veya paket kimliği gerekli." } }, 400);
  }

  const targetChannelId = channelId || extractChannelIdFromPackageKey(packageKey);
  const agg = await aggregateLiveOrders(db, tenantId, encryptionKey, {
    allowN11AutoApprove: false,
    ...(targetChannelId ? { onlyChannelId: targetChannelId } : {}),
  });
  const resolved = resolveUniqueOrder(
    [...agg.liveOrders, ...agg.liveCancelled],
    agg.channels,
    tenantId,
    { packageKey, orderCode, channelId, shipmentPackageId, trackingNumber },
  );
  if (!resolved.ok) {
    return c.json({ ok: false, error: { code: resolved.code, message: resolved.message } }, resolved.status);
  }
  const order = resolved.order;

  let items = order.items;
  if (items.length === 0 && order.channelProvider === "tsoft_rest") {
    const ch = agg.channels.find((x) => x.id === order.channelId);
    if (ch) {
      const tokenCtx = createTsoftRestTokenContext({ db, tenantId, encryptionKey });
      items = await fetchTsoftOrderLines(ch, order.rawOrderCode, tokenCtx).catch(() => []);
    }
  }

  const detail: OrderDetailResponse = {
    packageKey: resolved.packageKey,
    orderCode: order.orderCode,
    rawOrderCode: order.rawOrderCode,
    channelId: order.channelId,
    channelLabel: order.channelLabel,
    customerName: order.customerName,
    customerSub: order.customerSub,
    cargo: order.cargo,
    trackingNumber: order.trackingNumber,
    shipmentPackageId: order.shipmentPackageId,
    addressSummary: "",
    items: toOrderLineDetails(items),
  };

  return c.json({ ok: true, data: detail });
});

// ---------- CARGO LABEL & PRINT TRACKING ----------

function detectOfficialCarrier(cargo: string): "dhl" | "hepsijet" | null {
  const lower = cargo.toLocaleLowerCase("tr-TR");
  if (lower.includes("hepsijet") || lower.includes("hepsi jet")) return "hepsijet";
  if (lower.includes("dhl") || lower.includes("mng")) return "dhl";
  return null;
}

function getDefaultCarrierMargin(carrierKey: string): CargoLabelMargin {
  const detected = detectOfficialCarrier(carrierKey);
  if (detected === "dhl") return { offsetXMm: 5, offsetYMm: 3, scalePct: 95 };
  if (detected === "hepsijet") return { offsetXMm: 6, offsetYMm: 2, scalePct: 94 };
  return { offsetXMm: 0, offsetYMm: 0, scalePct: 100 };
}

function getCarrierZplLayout(carrierKey: string, sourceLabel: string): { zplSize: string; zplRotation: number } {
  const lowerSrc = sourceLabel.toLocaleLowerCase("tr-TR");
  if (lowerSrc.includes("dhl")) {
    return { zplSize: "4x4", zplRotation: 270 };
  }
  if (lowerSrc.includes("ortak barkod") || lowerSrc.includes("trendyol") || lowerSrc.includes("hepsiburada")) {
    return { zplSize: "4x6", zplRotation: 0 };
  }
  const detected = detectOfficialCarrier(carrierKey);
  if (detected === "dhl") return { zplSize: "4x4", zplRotation: 270 };
  if (detected === "hepsijet") return { zplSize: "4x3.1", zplRotation: 270 };
  return { zplSize: "4x6", zplRotation: 0 };
}

async function getCarrierMargin(db: D1Database, tenantId: string, carrierKey: string): Promise<CargoLabelMargin> {
  const row = await db
    .prepare(
      `SELECT offset_x_mm, offset_y_mm, scale_pct FROM orders_label_margins WHERE tenant_id = ? AND carrier_key = ? LIMIT 1`,
    )
    .bind(tenantId, carrierKey)
    .first<{ offset_x_mm: number; offset_y_mm: number; scale_pct: number }>();
  const def = getDefaultCarrierMargin(carrierKey);
  return {
    offsetXMm: row?.offset_x_mm ?? def.offsetXMm,
    offsetYMm: row?.offset_y_mm ?? def.offsetYMm,
    scalePct: row?.scale_pct ?? def.scalePct,
  };
}

function isDirectHepsijet(order: AdapterOrderRecord): boolean {
  return order.channelProvider !== "trendyol" && order.channelProvider !== "hepsiburada" &&
    detectOfficialCarrier(order.cargo) === "hepsijet";
}

function hasAmbiguousHepsijetRef(order: AdapterOrderRecord, live: readonly AdapterOrderRecord[]): boolean {
  if (!isDirectHepsijet(order)) return false;
  const ref = hepsijetDeliveryRef(order).toUpperCase();
  if (!ref) return true;
  const raw = (order.rawOrderCode || order.orderCode).trim().toUpperCase();
  const usesOrderCode = ref === raw || ref === order.orderCode.trim().toUpperCase();
  return live.some(other => other !== order && isDirectHepsijet(other) && (
    hepsijetDeliveryRef(other).toUpperCase() === ref ||
    (usesOrderCode && (other.rawOrderCode || other.orderCode).trim().toUpperCase() === raw)
  ));
}

const ambiguousHepsijetError = {
  code: "AMBIGUOUS_HEPSIJET_PACKAGE",
  message: "HepsiJet paketi için benzersiz takip numarası doğrulanamadı. Paket bilgilerini yenileyin.",
};

// Only the most recent carrier request for this tenant and package can publish a label.
// The state row contains no ZPL or recipient data and outlives a revoked cache row.
const initialLabelVersion = "legacy";
const staleLabelError = {
  code: "STALE_CARGO_LABEL",
  message: "Paketin barkodu başka bir işlemde değişti. Lütfen etiketi yeniden açın.",
};

async function readDhlLabelVersion(db: D1Database, tenantId: string, key: string): Promise<string> {
  const row = await db.prepare(
    "SELECT label_version FROM orders_dhl_label_state WHERE tenant_id = ? AND package_key = ?",
  ).bind(tenantId, key).first<{ label_version: string }>();
  return row?.label_version ?? initialLabelVersion;
}

// Read-only: never call a carrier, create a shipment or change print history here.
app.post("/internal/cargo-label/check-version", async (c) => {
  const { db } = requireEnv(c);
  const tenantId = c.get("tenantId");
  const body = await c.req.json<{ packageKey?: unknown; version?: unknown }>().catch(() => null);
  const key = body?.packageKey;
  if (typeof key !== "string" || key.length > 1024 || parseOrderPackageKey(key)?.tenantId !== tenantId ||
      typeof body?.version !== "string" || !body.version || body.version.length > 64) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Geçersiz etiket kimliği." } }, 400);
  }
  await ensureOrdersHubSchema(db);
  const current = await db.prepare(
    `SELECT COALESCE(state.label_version, ?) AS version
     FROM orders_label_cache AS cache
     LEFT JOIN orders_dhl_label_state AS state
       ON state.tenant_id = cache.tenant_id AND state.package_key = ?
     WHERE cache.tenant_id = ? AND (cache.package_key = ? OR cache.order_code = ?)
       AND cache.format = 'zpl' AND cache.payload != ''
       AND cache.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 days') LIMIT 1`,
  ).bind(initialLabelVersion, key, tenantId, key, key).first<{ version: string }>();
  return c.json({ ok: true, data: { valid: current?.version === body.version } });
});

app.get("/internal/cargo-label", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const packageKey = (c.req.query("packageKey") || "").trim();
  const orderCode = (c.req.query("order") || "").trim();
  const channelId = (c.req.query("channelId") || "").trim();
  const shipmentPackageId = (c.req.query("shipmentPackageId") || "").trim();
  const trackingNumber = (c.req.query("trackingNumber") || "").trim();
  const refresh = c.req.query("refresh") === "1";

  if (!packageKey && !orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu veya paket kimliği gerekli." } }, 400);
  }

  const targetChannelId = channelId || extractChannelIdFromPackageKey(packageKey);
  const agg = await aggregateLiveOrders(db, tenantId, encryptionKey, {
    allowN11AutoApprove: false,
    ...(refresh ? { forceRefresh: true } : {}),
    ...(targetChannelId ? { onlyChannelId: targetChannelId } : {}),
  });
  const orderCancelledError = {
    code: "ORDER_CANCELLED",
    message:
      "Bu paket iptal edilmiş; kargo etiketi basılmadı. İptal geri alındıysa Müşteri İptal listesinden kaydı silip tekrar deneyin.",
  };
  const isPackageCancelledForLabel = async (pkgKey: string): Promise<boolean> => {
    if (!pkgKey) return false;
    if (agg.liveCancelled.some((co) => orderKeyFor(tenantId, co) === pkgKey)) return true;
    const hit = await db
      .prepare(
        `SELECT 1 AS hit FROM orders_cancellations
         WHERE tenant_id = ? AND deleted_at IS NULL AND (package_key = ? OR order_code = ?)
         LIMIT 1`,
      )
      .bind(tenantId, pkgKey, pkgKey)
      .first<{ hit: number }>();
    return Boolean(hit);
  };

  const resolved = resolveUniqueOrder(agg.liveOrders, agg.channels, tenantId, {
    packageKey,
    orderCode,
    channelId,
    shipmentPackageId,
    trackingNumber,
  });
  if (!resolved.ok) {
    if (packageKey && resolved.status === 404 && (await isPackageCancelledForLabel(packageKey))) {
      return c.json({ ok: false, error: orderCancelledError }, 409);
    }
    return c.json({ ok: false, error: { code: resolved.code, message: resolved.message } }, resolved.status);
  }
  const order = resolved.order;
  const resolvedPkgKey = resolved.packageKey;
  if (await isPackageCancelledForLabel(resolvedPkgKey)) {
    return c.json({ ok: false, error: orderCancelledError }, 409);
  }
  // Reject ambiguous packages before cache lookup, label creation or fallback printing.
  if (hasAmbiguousHepsijetRef(order, agg.liveOrders)) {
    return c.json({ ok: false, error: ambiguousHepsijetError }, 409);
  }
  const hjRef = isDirectHepsijet(order) ? hepsijetDeliveryRef(order) : "";
  const isDirectDhl = (row: AdapterOrderRecord) =>
    detectOfficialCarrier(row.cargo) === "dhl";
  const dhl = isDirectDhl(order) ? dhlOrderIdentity(order) : null;
  if (dhl?.reference && agg.liveOrders.some(other => other !== order && isDirectDhl(other) &&
      dhlOrderIdentity(other).reference === dhl.reference)) {
    return c.json({ ok: false, error: { code: "AMBIGUOUS_DHL_REFERENCE",
      message: "DHL referansı birden fazla pakete ait. Yazdırma durduruldu." } }, 409);
  }
  const freq = buildOrderCodeFrequencyMaps(agg.liveOrders, agg.channels);
  const rawOrderKey = (order.rawOrderCode || order.orderCode).trim();
  const isUnambiguousSingleOrder =
    (freq.orderCodeFreq.get(order.orderCode) ?? 0) === 1 &&
    (freq.rawOrderCodeFreq.get(rawOrderKey) ?? 0) === 1;

  let printRow = await db
    .prepare(
      `SELECT printed_by, printed_at, print_count FROM orders_label_prints
       WHERE tenant_id = ? AND (package_key = ? OR order_code = ?) LIMIT 1`,
    )
    .bind(tenantId, resolvedPkgKey, resolvedPkgKey)
    .first<{ printed_by: string; printed_at: string; print_count: number | null }>();
  if (!printRow && isUnambiguousSingleOrder) {
    const legacyPrint = await db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id, printed_by, printed_at, print_count FROM orders_label_prints
         WHERE tenant_id = ? AND order_code = ? AND package_key = '' LIMIT 1`,
      )
      .bind(tenantId, order.orderCode)
      .first<{
        order_code: string;
        package_key: string | null;
        channel_id: string | null;
        shipment_package_id: string | null;
        printed_by: string;
        printed_at: string;
        print_count: number | null;
      }>();
    if (
      legacyPrint &&
      isUnambiguousLegacyMatch(freq, order.channelId, order.shipmentPackageId, legacyPrint, order.orderCode !== rawOrderKey)
    ) {
      printRow = legacyPrint;
    }
  }

  // Check 3-day cache first — keyed strictly by unique packageKey (never colliding across packages/channels)
  // Also retain a verified cached official label when refresh=1 fails on the same unchanged package.
  const shippedN11Dhl = isShippedN11Dhl(order);
  const labelVersion = dhl ? await readDhlLabelVersion(db, tenantId, resolvedPkgKey) : undefined;
  let verifiedCachedResponse: CargoLabelResponse | null = null;
  let legacyDhlOrderCode: string | null = null;
  let dhlReferenceChanged = false;
  {
    let cached = await db
      .prepare(
        `SELECT package_key, source, format, payload, cargo, tracking_number, dhl_reference, dhl_piece_barcode, created_at
         FROM orders_label_cache
         WHERE tenant_id = ? AND (package_key = ? OR order_code = ?) LIMIT 1`,
      )
      .bind(tenantId, resolvedPkgKey, resolvedPkgKey)
      .first<{
        source: string;
        format: "zpl" | "png" | "fallback";
        payload: string;
        cargo: string;
        tracking_number: string;
        package_key: string | null;
        dhl_reference: string;
        dhl_piece_barcode: string;
        created_at: string;
      }>();
    if (cached && cached.payload) {
      const decrypted = await unsealLabelPayload(cached.payload, encryptionKey);
      cached = decrypted === null ? null : { ...cached, payload: decrypted };
    }
    if (!cached && isUnambiguousSingleOrder && (!dhl || labelVersion === initialLabelVersion)) {
      const legacyCached = await db
        .prepare(
          `SELECT order_code, package_key, channel_id, shipment_package_id, source, format, payload, cargo, tracking_number, dhl_reference, dhl_piece_barcode, created_at
           FROM orders_label_cache
           WHERE tenant_id = ? AND order_code = ? AND package_key = '' LIMIT 1`,
        )
        .bind(tenantId, order.orderCode)
        .first<{
          order_code: string;
          package_key: string | null;
          channel_id: string | null;
          shipment_package_id: string | null;
          source: string;
          format: "zpl" | "png" | "fallback";
          payload: string;
          cargo: string;
          tracking_number: string;
          dhl_reference: string;
          dhl_piece_barcode: string;
          created_at: string;
        }>();
      if (
        legacyCached &&
        isUnambiguousLegacyMatch(freq, order.channelId, order.shipmentPackageId, legacyCached, order.orderCode !== rawOrderKey)
      ) {
        const decryptedLegacy = legacyCached.payload
          ? await unsealLabelPayload(legacyCached.payload, encryptionKey)
          : null;
        if (decryptedLegacy !== null) {
          cached = { ...legacyCached, payload: decryptedLegacy };
          if (dhl) legacyDhlOrderCode = legacyCached.order_code;
        }
      }
    }

    const carrierMatches = !cached?.cargo || !order.cargo || cached.cargo === order.cargo;
    const liveTrk = (hjRef || order.trackingNumber || "").trim().toUpperCase();
    const cachedTrk = (cached?.tracking_number || "").trim().toUpperCase();
    const hasDistinctLiveTracking =
      Boolean(liveTrk) &&
      liveTrk !== order.rawOrderCode.toUpperCase() &&
      liveTrk !== order.orderCode.toUpperCase();
    // DHL shipmentId and the marketplace reference are distinct identifiers.
    const storedRef = cached?.dhl_reference?.trim().toUpperCase();
    const secTrk = (order.secondaryTrackingNumber || "").trim().toUpperCase();
    const n11Shipment = dhl?.mpShort === "N11" && Boolean(order.shipmentPackageId) &&
      cached?.package_key === resolvedPkgKey &&
      (liveTrk === cachedTrk ||
        (Boolean(secTrk) &&
          (secTrk === cachedTrk ||
            storedRef === secTrk ||
            (cached?.format === "zpl" && zplHasExactBarcodeFieldMatch(cached.payload, secTrk))))) &&
      /^[0-9]{4,20}$/.test(liveTrk);
    dhlReferenceChanged = Boolean(dhl && !n11Shipment && storedRef && storedRef !== dhl.reference);
    const dhlMatches = dhl?.reference && cached?.format === "zpl" &&
      /\b(dhl|mng)\b/i.test(cached.source) && (n11Shipment || !storedRef || storedRef === dhl.reference) &&
      (dhl.mpShort || order.channelProvider === "hepsiburada"
        ? Boolean(
            storedRef ||
            cachedTrk === liveTrk ||
            (secTrk && (cachedTrk === secTrk || zplHasExactBarcodeFieldMatch(cached.payload, secTrk))) ||
            zplHasExactBarcodeFieldMatch(cached.payload, dhl.reference),
          )
        : !hasDistinctLiveTracking || cachedTrk === liveTrk);
    const trackingMatches = dhl ? dhlMatches :
      hjRef || (liveTrk && cachedTrk)
        ? cachedTrk === liveTrk
        : !hasDistinctLiveTracking ||
          (cached?.format === "zpl" && zplHasExactBarcodeFieldMatch(cached.payload, liveTrk));

    if (
      cached &&
      cached.format !== "fallback" &&
      (!hjRef || (cached.format === "zpl" && /^HepsiJet Resmi/i.test(cached.source))) &&
      cached.payload &&
      carrierMatches &&
      trackingMatches &&
      Date.now() - Date.parse(cached.created_at) < 3 * 24 * 3600 * 1000
    ) {
      let labelRef = dhl?.reference;
      let piece = storedRef ? cached.dhl_piece_barcode : "";
      if (n11Shipment) {
        labelRef = storedRef || labelRef;
        const matches = (id?: string) => Boolean(id && zplHasExactBarcodeFieldMatch(cached.payload, id));
        if (refresh || (!matches(liveTrk) && !matches(labelRef) && !matches(piece))) {
          const carrier = agg.channels.find(ch => ch.provider === "dhl_mng" && ch.isEnabled);
          const shipment = carrier
            ? await lookupN11DhlShipment(carrier, liveTrk, undefined, undefined, order.secondaryTrackingNumber)
            : null;
          if (!shipment || (!matches(liveTrk) && !matches(shipment.reference) && !matches(shipment.piece) && !matches(shipment.shipmentId))) {
            return c.json({ ok: false, error: { code: "UNVERIFIED_N11_DHL_LABEL",
              message: "N11 etiketi DHL gönderisiyle doğrulanamadı. DHL Online Şube üzerinden kontrol edin." } }, 409);
          }
          labelRef = shipment.reference || liveTrk;
          piece = shipment.piece;
        }
      }
      // Promote only a verified, unambiguous legacy hit so print checks use the full package key.
      if (legacyDhlOrderCode) {
        const promoted = await db.prepare(
          `UPDATE OR IGNORE orders_label_cache SET package_key = ?, order_code = ?
           WHERE tenant_id = ? AND order_code = ? AND package_key = '' AND created_at = ?`,
        ).bind(resolvedPkgKey, resolvedPkgKey, tenantId, legacyDhlOrderCode, cached.created_at).run();
        if (!promoted.meta.changes) return c.json({ ok: false, error: staleLabelError }, 409);
        legacyDhlOrderCode = null;
      }
      const margin = await getCarrierMargin(db, tenantId, order.cargo || cached.cargo || "default");
      const layout = getCarrierZplLayout(order.cargo || cached.cargo || "", cached.source || "");
      const base: CargoLabelResponse = {
        ...(labelVersion ? { labelVersion } : {}),
        packageKey: resolvedPkgKey,
        orderCode: order.orderCode,
        rawOrderCode: order.rawOrderCode,
        channelId: order.channelId,
        shipmentPackageId: order.shipmentPackageId,
        source: `${cached.source} (Önbellek)`,
        format: cached.format,
        ...(cached.format === "zpl" ? { zpl: cached.payload, zplSize: layout.zplSize, zplRotation: layout.zplRotation } : {}),
        ...(cached.format === "png" ? { imageDataUrl: cached.payload } : {}),
        official: true,
        cargo: order.cargo || cached.cargo,
        trackingNumber: cached.tracking_number || order.trackingNumber,
        ...(labelRef ? { dhlReference: labelRef, ...(piece ? { dhlPieceBarcode: piece } : {}) } : {}),
        customerName: order.customerName,
        desi: order.desi,
        margin,
        printedAt: printRow?.printed_at ?? null,
        printedBy: printRow?.printed_by ?? null,
        printCount: printRow ? Math.max(1, Number(printRow.print_count ?? 1)) : 0,
      };
      if (!refresh || shippedN11Dhl) {
        if (labelVersion && await readDhlLabelVersion(db, tenantId, resolvedPkgKey) !== labelVersion) {
          return c.json({ ok: false, error: staleLabelError }, 409);
        }
        return c.json({ ok: true, data: base });
      }
      verifiedCachedResponse = base;
    }
  }

  // A shipped package cannot be recreated using its new tracking number as a sale code.
  if (shippedN11Dhl) {
    return c.json({ ok: false, error: { code: "N11_DHL_ALREADY_SHIPPED",
      message: "Kargoya verilmiş N11 paketinin geçerli etiketi bulunamadı. DHL Online Şube üzerinden kontrol edin." } }, 409);
  }

  const channel = agg.channels.find((ch) => ch.id === order.channelId);
  const margin = await getCarrierMargin(db, tenantId, order.cargo || "default");

  // Reserve before contacting DHL. Never let a stale reader reclaim a changed version.
  const requestId = labelVersion ? crypto.randomUUID() : null;
  if (requestId && labelVersion) {
    const claim = await db.prepare(
      `INSERT INTO orders_dhl_label_state (tenant_id, package_key, request_id, label_version, updated_at)
       VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(tenant_id, package_key) DO UPDATE SET
         request_id = excluded.request_id, updated_at = excluded.updated_at
       WHERE orders_dhl_label_state.label_version = excluded.label_version`,
    ).bind(tenantId, resolvedPkgKey, requestId, labelVersion).run();
    if (!claim.meta.changes) return c.json({ ok: false, error: staleLabelError }, 409);
  }

  let format: "zpl" | "png" | "fallback" = "fallback";
  let source = "Referans Kargo Etiketi (Code128)";
  let zpl: string | undefined;
  let zplSize: string | undefined;
  let zplRotation: number | undefined;
  let imageDataUrl: string | undefined;
  let official = false;
  let pendingBranch = false;
  let note: string | undefined;
  let resolvedTracking = order.trackingNumber;
  let dhlReference = "";
  let dhlPieceBarcode = "";

  const carrierKey = detectOfficialCarrier(order.cargo);
  const isTrendyolDhl = channel?.provider === "trendyol" && carrierKey === "dhl";
  const isHepsiburadaDhl = channel?.provider === "hepsiburada" && carrierKey === "dhl";
  const isMarketplaceCommonLabel =
    (channel?.provider === "trendyol" && !isTrendyolDhl) ||
    (channel?.provider === "hepsiburada" && !isHepsiburadaDhl);

  if (channel?.provider === "trendyol" && !isTrendyolDhl) {
    const cargoLower = (order.cargo || "").toLocaleLowerCase("tr-TR");
    const supportsTrendyolCommonLabel =
      cargoLower.includes("trendyol") ||
      cargoLower.includes("tex") ||
      cargoLower.includes("aras");

    if (!order.trackingNumber) {
      note = "Trendyol kargo takip numarası henüz oluşmadı; takip kodu gelince tekrar deneyin.";
    } else if (supportsTrendyolCommonLabel) {
      const res = await fetchTrendyolCommonLabel(channel, order.trackingNumber);
      if (res.zpl) {
        format = "zpl";
        source = "Trendyol Ortak Barkod (ZPL)";
        zpl = res.zpl;
        zplSize = "4x6";
        zplRotation = 0;
        official = true;
      } else if (res.error) {
        note = res.error;
      }
    } else {
      source = `Trendyol Kampanya Kargo Etiketi (${order.cargo || "Code128"})`;
    }
  } else if (channel?.provider === "hepsiburada" && !isHepsiburadaDhl) {
    if (order.shipmentPackageId) {
      const res = await fetchHepsiburadaCommonLabel(channel, order.shipmentPackageId);
      if (res.imageDataUrl) {
        format = "png";
        source = "Hepsiburada Ortak Barkod (PNG)";
        imageDataUrl = res.imageDataUrl;
        official = true;
      } else if (res.zpl) {
        format = "zpl";
        source = "Hepsiburada Ortak Barkod (ZPL)";
        zpl = res.zpl;
        zplSize = "4x6";
        zplRotation = 0;
        official = true;
      } else if (res.error) {
        note = res.error;
      }
    } else {
      note = "Hepsiburada paket numarası henüz oluşmadı; paket kodu gelince tekrar deneyin.";
    }
  }

  let carrierFailureKind: string | undefined;
  let carrierReturnedShipmentId = "";

  // Direct carrier API (DHL eCommerce / MNG or HepsiJet) for non-common-label channels,
  // Trendyol + DHL eCommerce (TRND + marketPlaceSaleCode), and Hepsiburada + DHL eCommerce
  if (format === "fallback" && !isMarketplaceCommonLabel) {
    if (carrierKey === "dhl") {
      const dhlChannel = agg.channels.find((ch) => ch.provider === "dhl_mng" && ch.isEnabled);
      if (dhlChannel) {
        const res = await fetchDhlMngOfficialLabel(dhlChannel, order);
        if (res.ok && res.zpl) {
          format = "zpl";
          source = isTrendyolDhl
            ? "Trendyol DHL eCommerce Resmi Barkod (ZPL)"
            : isHepsiburadaDhl
              ? "Hepsiburada DHL eCommerce Resmi Barkod (ZPL)"
              : "DHL eCommerce Resmi Barkod (ZPL)";
          zpl = res.zpl;
          zplSize = res.zplSize;
          zplRotation = res.zplRotation;
          official = true;
          pendingBranch = false;
          note = undefined;
          resolvedTracking = res.shipmentId || res.barcode || order.trackingNumber;
          dhlReference = res.reference || "";
          dhlPieceBarcode = res.barcode || "";
        } else {
          pendingBranch = Boolean(res.pendingBranch);
          carrierFailureKind = res.failureKind;
          carrierReturnedShipmentId = (res.shipmentId || "").trim().toUpperCase();
          note = res.error || "DHL resmi barkodu alınamadı; referans etiket gösteriliyor.";
        }
      } else {
        note = "DHL / MNG Kargo API bağlantısı Kanallar ekranında tanımlı değil; referans etiket gösteriliyor.";
      }
    } else if (carrierKey === "hepsijet") {
      const hjChannel = agg.channels.find((ch) => ch.provider === "hepsijet" && ch.isEnabled);
      if (hjChannel) {
        const res = await fetchHepsijetOfficialLabel(hjChannel, order);
        if (res.ok && res.zpl) {
          format = "zpl";
          source = "HepsiJet Resmi Barkod (ZPL)";
          zpl = res.zpl;
          zplSize = res.zplSize;
          zplRotation = res.zplRotation;
          official = true;
          pendingBranch = false;
          note = undefined;
          resolvedTracking = res.barcode || order.trackingNumber;
        } else {
          note = res.error || "HepsiJet resmi barkodu alınamadı; referans etiket gösteriliyor.";
        }
      } else {
        note = "HepsiJet Kargo API bağlantısı Kanallar ekranında tanımlı değil; referans etiket gösteriliyor.";
      }
    }
  }

  // On refresh=1 failure, preserve the verified cached official label ONLY for transient API/connection errors
  // or when DHL confirms the exact same shipmentId is already barcoded — NEVER on referenceId/shipmentId/identity mismatch.
  const cachedTrkUpper = (verifiedCachedResponse?.trackingNumber || "").trim().toUpperCase();
  const sameDhlShipmentConfirmed =
    carrierFailureKind === "already_barcoded" &&
    Boolean(carrierReturnedShipmentId) &&
    Boolean(cachedTrkUpper) &&
    carrierReturnedShipmentId === cachedTrkUpper;
  const canPreserveCachedOnRefresh =
    carrierKey === "dhl"
      ? carrierFailureKind === "transient" || sameDhlShipmentConfirmed
      : carrierFailureKind !== "identity_mismatch";
  const invalidDhlIdentity = !official && requestId && (
    carrierFailureKind === "identity_mismatch" || dhlReferenceChanged ||
    (carrierFailureKind === "already_barcoded" && Boolean(carrierReturnedShipmentId) && !sameDhlShipmentConfirmed)
  );
  if (invalidDhlIdentity) {
    // Keep the version fence even when no payload exists. A late response must not resurrect it.
    const [revoked] = await db.batch([
      db.prepare(
        // Revoke the observed version even if a concurrent refresh only returned 503.
        // Never revoke a newer, successfully verified label.
        `UPDATE orders_dhl_label_state SET label_version = ?, request_id = ?
         WHERE tenant_id = ? AND package_key = ? AND label_version = ?`,
      ).bind(requestId, requestId, tenantId, resolvedPkgKey, labelVersion),
      db.prepare(
        `DELETE FROM orders_label_cache WHERE tenant_id = ?
           AND (package_key = ? OR (package_key = '' AND order_code IN (?, ?)))
           AND EXISTS (SELECT 1 FROM orders_dhl_label_state
                       WHERE tenant_id = ? AND package_key = ? AND request_id = ?)`,
      ).bind(tenantId, resolvedPkgKey, resolvedPkgKey, legacyDhlOrderCode, tenantId, resolvedPkgKey, requestId),
    ]);
    if (!revoked?.meta.changes) return c.json({ ok: false, error: staleLabelError }, 409);
  }
  if (!official && refresh && verifiedCachedResponse && canPreserveCachedOnRefresh && !invalidDhlIdentity) {
    if (labelVersion && await readDhlLabelVersion(db, tenantId, resolvedPkgKey) !== labelVersion) {
      return c.json({ ok: false, error: staleLabelError }, 409);
    }
    return c.json({
      ok: true,
      data: {
        ...verifiedCachedResponse,
        ...(note ? { note: `${note} Doğrulanmış mevcut resmi barkod korundu.` } : {}),
      },
    });
  }

  let orderWithItems = order;
  if (format === "fallback" && order.items.length === 0 && channel?.provider === "tsoft_rest") {
    const tokenCtx = createTsoftRestTokenContext({ db, tenantId, encryptionKey });
    const lines = await fetchTsoftOrderLines(channel, order.rawOrderCode, tokenCtx).catch(() => []);
    orderWithItems = { ...order, items: lines };
  }

  const fallbackData = format === "fallback" ? buildFallbackLabelData(orderWithItems) : undefined;

  // Only cache official ZPL / PNG labels, keyed strictly by unique packageKey
  if (official && (zpl || imageDataUrl)) {
    const cachePayload = format === "zpl" ? zpl || "" : imageDataUrl || "";
    const storedCachePayload = await sealLabelPayload(cachePayload, encryptionKey);
    const cacheWrite = db
      .prepare(
        `INSERT INTO orders_label_cache
           (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id,
            source, format, payload, cargo, tracking_number, dhl_reference, dhl_piece_barcode, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE ? IS NULL OR EXISTS (SELECT 1 FROM orders_dhl_label_state
                                    WHERE tenant_id = ? AND package_key = ? AND request_id = ?)
         ON CONFLICT(tenant_id, order_code) DO UPDATE SET
           package_key = excluded.package_key,
           channel_id = excluded.channel_id,
           raw_order_code = excluded.raw_order_code,
           shipment_package_id = excluded.shipment_package_id,
           source = excluded.source,
           format = excluded.format,
           payload = excluded.payload,
           cargo = excluded.cargo,
           tracking_number = excluded.tracking_number,
           dhl_reference = excluded.dhl_reference,
           dhl_piece_barcode = excluded.dhl_piece_barcode,
           created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .bind(
        tenantId,
        resolvedPkgKey,
        resolvedPkgKey,
        order.channelId,
        order.rawOrderCode,
        order.shipmentPackageId,
        source,
        format,
        storedCachePayload,
        order.cargo,
        resolvedTracking,
        dhlReference,
        dhlPieceBarcode,
        requestId, tenantId, resolvedPkgKey, requestId,
      );
    if (requestId) {
      const [written] = await db.batch([
        cacheWrite,
        db.prepare(
          `UPDATE orders_dhl_label_state SET label_version = request_id
           WHERE tenant_id = ? AND package_key = ? AND request_id = ?`,
        ).bind(tenantId, resolvedPkgKey, requestId),
      ]);
      if (!written?.meta.changes) return c.json({ ok: false, error: staleLabelError }, 409);
    } else {
      await cacheWrite.run().catch(() => null);
    }
  }

  const response: CargoLabelResponse = {
    ...(official && requestId ? { labelVersion: requestId } : {}),
    packageKey: resolvedPkgKey,
    orderCode: order.orderCode,
    rawOrderCode: order.rawOrderCode,
    channelId: order.channelId,
    shipmentPackageId: order.shipmentPackageId,
    source,
    format,
    ...(zpl ? { zpl, zplSize, zplRotation } : {}),
    ...(imageDataUrl ? { imageDataUrl } : {}),
    ...(fallbackData ? { fallbackData } : {}),
    official,
    ...(pendingBranch ? { pendingBranch } : {}),
    ...(note ? { note } : {}),
    cargo: order.cargo,
    trackingNumber: resolvedTracking,
    ...(dhlReference ? { dhlReference, dhlPieceBarcode } : {}),
    customerName: order.customerName,
    desi: order.desi,
    margin,
    printedAt: printRow?.printed_at ?? null,
    printedBy: printRow?.printed_by ?? null,
    printCount: printRow ? Math.max(1, Number(printRow.print_count ?? 1)) : 0,
  };

  return c.json({ ok: true, data: response });
});

// Read only the requested packages. Never fetch carrier data for tick updates.
app.post("/internal/cargo-label/print-status", async (c) => {
  const { db } = requireEnv(c);
  const tenantId = c.get("tenantId");
  const body = await c.req.json<{ packageKeys?: unknown }>().catch(() => null);
  const keys = body?.packageKeys;
  if (!Array.isArray(keys) || !keys.length || keys.length > 500 ||
      keys.some((key: unknown) => typeof key !== "string" || key.length > 1024)) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Paket listesi geçersiz." } }, 400);
  }
  const unique = [...new Set<string>(keys)];
  if (unique.some(key => parseOrderPackageKey(key)?.tenantId !== tenantId)) {
    return c.json({ ok: false, error: { code: "FORBIDDEN", message: "Paket kimliği doğrulanamadı." } }, 403);
  }
  await ensureOrdersHubSchema(db);
  const rows = await db.prepare(
    `SELECT COALESCE(NULLIF(package_key,''),order_code) AS packageKey,
            printed_by AS printedBy, printed_at AS printedAt, print_count AS printCount
       FROM orders_label_prints WHERE tenant_id = ? AND
       (package_key IN (SELECT value FROM json_each(?))
        OR (COALESCE(package_key,'') = '' AND order_code IN (SELECT value FROM json_each(?))))`,
  ).bind(tenantId, JSON.stringify(unique), JSON.stringify(unique)).all();
  c.header("Cache-Control", "no-store");
  return c.json({ ok: true, data: rows.results });
});

app.post("/internal/cargo-label/mark-printed", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const body = (await c.req.json().catch(() => ({}))) as {
    orderCode?: string;
    packageKey?: string;
    channelId?: string;
    rawOrderCode?: string;
    shipmentPackageId?: string;
    trackingNumber?: string;
  };
  const orderCode = (body.orderCode || "").trim();
  const explicitPkgKey = (body.packageKey || "").trim();
  const channelId = (body.channelId || "").trim();
  const rawOrderCode = (body.rawOrderCode || "").trim();
  const shipmentPackageId = (body.shipmentPackageId || "").trim();
  const trackingNumber = (body.trackingNumber || "").trim();

  if (!explicitPkgKey && !orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu veya paket kimliği gerekli." } }, 400);
  }

  // Server-side tenant & channel isolation verification
  if (explicitPkgKey || channelId) {
    const channels = await loadTenantOrderChannels(db, tenantId, encryptionKey);
    const allowedChannelIds = new Set(channels.map((ch) => ch.id));
    const check = validateTenantPackageKey(explicitPkgKey, tenantId, allowedChannelIds);
    if (!check.ok) {
      return c.json({ ok: false, error: { code: "FORBIDDEN", message: check.message } }, 403);
    }
    if (channelId && !allowedChannelIds.has(channelId)) {
      return c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "İstenen mağaza veya satış kanalı bu firmaya ait değil." } },
        403,
      );
    }
  }

  const storageKey =
    explicitPkgKey ||
    (channelId
      ? buildOrderPackageKey({
          tenantId,
          channelId,
          rawOrderCode: rawOrderCode || orderCode,
          orderCode,
          shipmentPackageId,
          trackingNumber,
        })
      : orderCode);

  const packageKeyCol = storageKey.startsWith("v2|") ? storageKey : "";

  await db
    .prepare(
      `INSERT INTO orders_label_prints
         (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id, tracking_number, printed_by, printed_at, print_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1)
       ON CONFLICT(tenant_id, order_code) DO UPDATE SET
         package_key = CASE WHEN excluded.package_key != '' THEN excluded.package_key ELSE orders_label_prints.package_key END,
         channel_id = CASE WHEN excluded.channel_id != '' THEN excluded.channel_id ELSE orders_label_prints.channel_id END,
         raw_order_code = CASE WHEN excluded.raw_order_code != '' THEN excluded.raw_order_code ELSE orders_label_prints.raw_order_code END,
         shipment_package_id = CASE WHEN excluded.shipment_package_id != '' THEN excluded.shipment_package_id ELSE orders_label_prints.shipment_package_id END,
         tracking_number = CASE WHEN excluded.tracking_number != '' THEN excluded.tracking_number ELSE orders_label_prints.tracking_number END,
         printed_by = excluded.printed_by,
         printed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         print_count = COALESCE(orders_label_prints.print_count, 1) + 1`,
    )
    .bind(
      tenantId,
      storageKey,
      packageKeyCol,
      channelId,
      rawOrderCode || orderCode,
      shipmentPackageId,
      trackingNumber,
      actor,
    )
    .run();

  const updated = await db
    .prepare(`SELECT print_count FROM orders_label_prints WHERE tenant_id = ? AND order_code = ? LIMIT 1`)
    .bind(tenantId, storageKey)
    .first<{ print_count: number | null }>();

  return c.json({
    ok: true,
    data: {
      orderCode: orderCode || storageKey,
      packageKey: packageKeyCol || storageKey,
      printed: true,
      printCount: Math.max(1, Number(updated?.print_count ?? 1)),
    },
  });
});

app.delete("/internal/cargo-label/mark-printed", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const packageKey = (c.req.query("packageKey") || "").trim();
  const orderCode = (c.req.query("order") || "").trim();
  if (!packageKey && !orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu veya paket kimliği gerekli." } }, 400);
  }
  const keyCheck = validateTenantPackageKey(packageKey, tenantId);
  if (!keyCheck.ok) {
    return c.json({ ok: false, error: { code: "FORBIDDEN", message: keyCheck.message } }, 403);
  }
  if (packageKey) {
    await db
      .prepare(`DELETE FROM orders_label_prints WHERE tenant_id = ? AND (package_key = ? OR order_code = ?)`)
      .bind(tenantId, packageKey, packageKey)
      .run();
  } else {
    await db
      .prepare(`DELETE FROM orders_label_prints WHERE tenant_id = ? AND order_code = ?`)
      .bind(tenantId, orderCode)
      .run();
  }
  return c.json({ ok: true, data: { orderCode: orderCode || packageKey, packageKey: packageKey || orderCode, printed: false } });
});

app.put("/internal/cargo-label/margin", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => ({}))) as {
    carrierKey?: string;
    offsetXMm?: number;
    offsetYMm?: number;
    scalePct?: number;
  };
  const carrierKey = (body.carrierKey || "default").trim();
  const offsetXMm = Number.isFinite(body.offsetXMm) ? Number(body.offsetXMm) : 0;
  const offsetYMm = Number.isFinite(body.offsetYMm) ? Number(body.offsetYMm) : 0;
  const scalePct = Number.isFinite(body.scalePct) ? Math.min(130, Math.max(70, Number(body.scalePct))) : 100;

  await db
    .prepare(
      `INSERT INTO orders_label_margins (tenant_id, carrier_key, offset_x_mm, offset_y_mm, scale_pct, updated_at)
       VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(tenant_id, carrier_key) DO UPDATE SET
         offset_x_mm = excluded.offset_x_mm,
         offset_y_mm = excluded.offset_y_mm,
         scale_pct = excluded.scale_pct,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    )
    .bind(tenantId, carrierKey, offsetXMm, offsetYMm, scalePct)
    .run();

  return c.json({ ok: true, data: { carrierKey, offsetXMm, offsetYMm, scalePct } });
});

// ---------- CARGO API DEBUG QUERY ----------

app.get("/internal/cargo-query", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const packageKey = (c.req.query("packageKey") || "").trim();
  const orderCode = (c.req.query("order") || "").trim();
  const channelId = (c.req.query("channelId") || "").trim();
  const shipmentPackageId = (c.req.query("shipmentPackageId") || "").trim();
  const trackingNumber = (c.req.query("trackingNumber") || "").trim();

  if (!packageKey && !orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sorgulanacak sipariş kodu gerekli." } }, 400);
  }

  const targetChannelId = channelId || extractChannelIdFromPackageKey(packageKey);
  const agg = await aggregateLiveOrders(db, tenantId, encryptionKey, {
    allowN11AutoApprove: false,
    ...(targetChannelId ? { onlyChannelId: targetChannelId } : {}),
  });
  const resolved = resolveUniqueOrder(agg.liveOrders, agg.channels, tenantId, {
    packageKey,
    orderCode,
    channelId,
    shipmentPackageId,
    trackingNumber,
  });

  if (!resolved.ok) {
    return c.json({ ok: false, error: { code: resolved.code, message: resolved.message } }, resolved.status);
  }
  const order = resolved.order;

  const channel = agg.channels.find((ch) => ch.id === order.channelId);
  const steps: CargoQueryStep[] = [
    {
      title: "Sipariş Kanal Eşleşmesi",
      method: "INTERNAL",
      url: `channel://${order.channelProvider}/${order.channelId}`,
      status: 200,
      ok: true,
      durationMs: 1,
      requestPreview: `orderCode=${order.orderCode} | packageKey=${resolved.packageKey}`,
      responsePreview: JSON.stringify(
        {
          packageKey: resolved.packageKey,
          channelId: order.channelId,
          channelLabel: order.channelLabel,
          rawOrderCode: order.rawOrderCode,
          processStatus: order.processStatus,
          cargo: order.cargo,
          trackingNumber: order.trackingNumber,
          shipmentPackageId: order.shipmentPackageId,
          desi: order.desi,
          isBayi: order.isBayi,
        },
        null,
        2,
      ),
    },
  ];

  if (hasAmbiguousHepsijetRef(order, agg.liveOrders)) {
    return c.json({ ok: false, error: ambiguousHepsijetError }, 409);
  }
  const queryCarrierKey = detectOfficialCarrier(order.cargo);
  if (channel?.provider === "trendyol" && queryCarrierKey !== "dhl") {
    await fetchTrendyolCommonLabel(channel, order.trackingNumber, steps, { readOnly: true });
  } else if (channel?.provider === "hepsiburada" && queryCarrierKey !== "dhl") {
    await fetchHepsiburadaCommonLabel(channel, order.shipmentPackageId, steps);
  } else {
    const carrierKey = queryCarrierKey;
    if (carrierKey === "dhl") {
      const dhlChannel = agg.channels.find((ch) => ch.provider === "dhl_mng" && ch.isEnabled);
      if (dhlChannel) {
        await fetchDhlMngOfficialLabel(dhlChannel, order, steps, { readOnly: true });
      } else {
        steps.push({
          title: "DHL / MNG Kargo API",
          method: "CONFIG",
          url: "channel://dhl_mng",
          status: 404,
          ok: false,
          durationMs: 1,
          requestPreview: `order=${order.orderCode}`,
          responsePreview: "Kanallar ekranında aktif DHL / MNG Kargo bağlantısı tanımlı değil.",
        });
      }
    } else if (carrierKey === "hepsijet") {
      const hjChannel = agg.channels.find((ch) => ch.provider === "hepsijet" && ch.isEnabled);
      if (hjChannel) {
        await fetchHepsijetOfficialLabel(hjChannel, order, steps, { readOnly: true });
      } else {
        steps.push({
          title: "HepsiJet Kargo API",
          method: "CONFIG",
          url: "channel://hepsijet",
          status: 404,
          ok: false,
          durationMs: 1,
          requestPreview: `order=${order.orderCode}`,
          responsePreview: "Kanallar ekranında aktif HepsiJet Kargo bağlantısı tanımlı değil.",
        });
      }
    } else {
      steps.push({
        title: "Kargo Etiket Kaynağı",
        method: "FALLBACK",
        url: `carrier://${order.cargo}`,
        status: 200,
        ok: true,
        durationMs: 1,
        requestPreview: `tracking=${order.trackingNumber}`,
        responsePreview: "Bu taşıyıcı için resmi API tanımlı değil; 100x150mm Code128 referans etiketi üretilir.",
      });
    }
  }

  const trace: CargoQueryTraceResponse = {
    packageKey: resolved.packageKey,
    orderCode: order.orderCode,
    rawOrderCode: order.rawOrderCode,
    channelId: order.channelId,
    channelLabel: order.channelLabel,
    trackingNumber: order.trackingNumber,
    shipmentPackageId: order.shipmentPackageId,
    cargo: order.cargo,
    steps,
  };

  return c.json({ ok: true, data: trace });
});

// ---------- PICKLISTS (NORMAL & BAYI) + RECALC ----------

app.get("/internal/picklist", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const scope = c.req.query("scope") === "bayi" ? "bayi" : "normal";
  const includeAll = c.req.query("all") === "1";
  const cursorRaw = c.req.query("cursor");
  const cursor = typeof cursorRaw === "string" ? cursorRaw.trim() : "";
  if (cursor) {
    if (!cursor.startsWith("v2|")) {
      return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Geçersiz cursor biçimi." } }, 400);
    }
    const cursorCheck = validateTenantPackageKey(cursor, tenantId);
    if (!cursorCheck.ok) {
      return c.json({ ok: false, error: { code: "FORBIDDEN", message: cursorCheck.message } }, 403);
    }
    if (!cursorCheck.parsed) {
      return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Geçersiz cursor biçimi." } }, 400);
    }
  }

  const [agg, packedRows, labelRows, pickRows, cancelRows] = await Promise.all([
    aggregateLiveOrders(db, tenantId, encryptionKey),
    db
      .prepare(`SELECT order_code, package_key, channel_id, shipment_package_id FROM orders_packing WHERE tenant_id = ?`)
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null; channel_id: string | null; shipment_package_id: string | null }>(),
    db
      .prepare(`SELECT order_code, package_key, channel_id, shipment_package_id FROM orders_label_prints WHERE tenant_id = ?`)
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null; channel_id: string | null; shipment_package_id: string | null }>(),
    db
      .prepare(`SELECT order_code, package_key, channel_id, shipment_package_id FROM orders_picklist_prints WHERE tenant_id = ?`)
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null; channel_id: string | null; shipment_package_id: string | null }>(),
    db
      .prepare(`SELECT order_code, package_key FROM orders_cancellations WHERE tenant_id = ? AND deleted_at IS NULL`)
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null }>(),
  ]);

  const cancelledKeySet = new Set<string>();
  for (const cr of cancelRows.results) {
    const pk = (cr.package_key || "").trim();
    if (pk) cancelledKeySet.add(pk);
    const oc = (cr.order_code || "").trim();
    if (oc) cancelledKeySet.add(oc);
  }
  for (const co of agg.liveCancelled) {
    cancelledKeySet.add(orderKeyFor(tenantId, co));
  }

  const packedIndex = buildOrderLookupIndex(packedRows.results);
  const labelIndex = buildOrderLookupIndex(labelRows.results);
  const pickIndex = buildOrderLookupIndex(pickRows.results);
  const freq = buildOrderCodeFrequencyMaps(agg.liveOrders, agg.channels);

  const targetOrders = agg.liveOrders.filter((o) => {
    if (lookupOrderRecord(packedIndex, tenantId, o, freq)) return false;
    const isPickPrinted = Boolean(lookupOrderRecord(pickIndex, tenantId, o, freq));
    const isLabelPrinted = Boolean(lookupOrderRecord(labelIndex, tenantId, o, freq));
    if (scope === "bayi") {
      return o.isBayi && (includeAll || !isPickPrinted);
    }
    return !o.isBayi && (includeAll || (!isPickPrinted && !isLabelPrinted));
  });

  const dedupedScopeTargets = dedupeOrdersByPackageKey(targetOrders, tenantId);
  const dedupedTargets = dedupedScopeTargets.filter((entry) => !cancelledKeySet.has(entry.packageKey));
  const excludedCancelledCount = dedupedScopeTargets.length - dedupedTargets.length;
  dedupedTargets.sort((a, b) => (a.packageKey < b.packageKey ? -1 : a.packageKey > b.packageKey ? 1 : 0));
  const totalCount = dedupedTargets.length;
  const afterCursor = cursor ? dedupedTargets.filter((entry) => entry.packageKey > cursor) : dedupedTargets;
  const batchEntries = afterCursor.slice(0, 250);
  const remainingCount = Math.max(0, afterCursor.length - batchEntries.length);
  const lastBatchEntry = batchEntries[batchEntries.length - 1];
  const nextCursor = remainingCount > 0 && lastBatchEntry ? lastBatchEntry.packageKey : null;

  // Hydrate T-Soft line items for orders that don't have lines yet in controlled batches (up to 250 orders)
  const cappedTargets = batchEntries.map((entry) => entry.order);
  const hydrateTokenCtx = createTsoftRestTokenContext({ db, tenantId, encryptionKey });
  const hydrated: AdapterOrderRecord[] = [];
  const HYDRATE_BATCH = 15;
  for (let i = 0; i < cappedTargets.length; i += HYDRATE_BATCH) {
    const slice = cappedTargets.slice(i, i + HYDRATE_BATCH);
    const batch = await Promise.all(
      slice.map(async (o) => {
        if (o.items.length > 0 || o.channelProvider !== "tsoft_rest") return o;
        const ch = agg.channels.find((x) => x.id === o.channelId);
        if (!ch) return o;
        const lines = await fetchTsoftOrderLines(ch, o.rawOrderCode, hydrateTokenCtx).catch(() => []);
        return { ...o, items: lines };
      }),
    );
    hydrated.push(...batch);
  }

  const enriched = await enrichPicklistOrders(db, tenantId, encryptionKey, agg.channels, hydrated);
  const baseData = scope === "bayi" ? buildBayiPicklist(enriched, tenantId) : buildNormalPicklist(enriched, tenantId);
  const picklistWarnings = excludedCancelledCount > 0
    ? [...agg.warnings, `${excludedCancelledCount} paket iptal edildiği için listeye alınmadı.`]
    : agg.warnings;
  return c.json({
    ok: true,
    data: {
      ...baseData,
      totalCount,
      remainingCount,
      nextCursor,
      warnings: picklistWarnings,
    },
  });
});

app.post("/internal/picklist/mark-printed", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const body = (await c.req.json().catch(() => ({}))) as {
    orderCodes?: string[];
    packageKeys?: string[];
    scope?: "normal" | "bayi";
  };

  const rawPackageKeys = Array.from(
    new Set(
      Array.isArray(body.packageKeys)
        ? body.packageKeys.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
        : [],
    ),
  );
  const rawOrderCodes = Array.from(
    new Set(
      Array.isArray(body.orderCodes)
        ? body.orderCodes.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
        : [],
    ),
  );

  // Server-side tenant & channel isolation verification for packageKeys
  if (rawPackageKeys.length > 0) {
    const channels = await loadTenantOrderChannels(db, tenantId, encryptionKey);
    const allowedChannelIds = new Set(channels.map((ch) => ch.id));
    for (const pk of rawPackageKeys) {
      const check = validateTenantPackageKey(pk, tenantId, allowedChannelIds);
      if (!check.ok) {
        return c.json({ ok: false, error: { code: "FORBIDDEN", message: check.message } }, 403);
      }
    }
  }

  const keysToMark = rawPackageKeys.length > 0 ? rawPackageKeys : rawOrderCodes;
  const scope = body.scope === "bayi" ? "bayi" : "normal";

  const BATCH_SIZE = 50;
  for (let i = 0; i < keysToMark.length; i += BATCH_SIZE) {
    const chunk = keysToMark.slice(i, i + BATCH_SIZE);
    await db.batch(
      chunk.map((code) => {
        const parsed = parseOrderPackageKey(code);
        const pkgCol = code.startsWith("v2|") ? code : "";
        return db
          .prepare(
            `INSERT INTO orders_picklist_prints
               (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id, scope, printed_by, printed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT(tenant_id, order_code) DO UPDATE SET
               package_key = CASE WHEN excluded.package_key != '' THEN excluded.package_key ELSE orders_picklist_prints.package_key END,
               scope = excluded.scope,
               printed_by = excluded.printed_by,
               printed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
          )
          .bind(
            tenantId,
            code,
            pkgCol,
            parsed?.channelId ?? "",
            parsed?.rawOrderCode ?? code,
            parsed?.discriminatorType === "pkg" ? parsed.discriminatorValue : "",
            scope,
            actor,
          );
      }),
    );
  }
  return c.json({ ok: true, data: { markedCount: keysToMark.length } });
});

app.delete("/internal/picklist/mark-printed", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const packageKey = (c.req.query("packageKey") || "").trim();
  const orderCode = (c.req.query("order") || "").trim();
  if (!packageKey && !orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu veya paket kimliği gerekli." } }, 400);
  }
  const check = validateTenantPackageKey(packageKey, tenantId);
  if (!check.ok) {
    return c.json({ ok: false, error: { code: "FORBIDDEN", message: check.message } }, 403);
  }
  if (packageKey) {
    await db
      .prepare(`DELETE FROM orders_picklist_prints WHERE tenant_id = ? AND (package_key = ? OR order_code = ?)`)
      .bind(tenantId, packageKey, packageKey)
      .run();
  } else {
    await db
      .prepare(`DELETE FROM orders_picklist_prints WHERE tenant_id = ? AND order_code = ?`)
      .bind(tenantId, orderCode)
      .run();
  }
  return c.json({ ok: true, data: { orderCode: orderCode || packageKey, packageKey: packageKey || orderCode, printed: false } });
});

app.post("/internal/picklist/recalc", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  // Reset picklist print flags for non-bayi orders/packages that have NOT had their cargo label printed yet
  const res = await db
    .prepare(
      `DELETE FROM orders_picklist_prints
       WHERE tenant_id = ?
         AND scope = 'normal'
         AND order_code NOT IN (SELECT order_code FROM orders_label_prints WHERE tenant_id = ?)
         AND (package_key = '' OR package_key NOT IN (SELECT package_key FROM orders_label_prints WHERE tenant_id = ? AND package_key != ''))`,
    )
    .bind(tenantId, tenantId, tenantId)
    .run();
  return c.json({ ok: true, data: { resetCount: res.meta.changes ?? 0 } });
});

// ---------- CANCELLATIONS ACK & DELETE ----------

app.post("/internal/cancellations/ack", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const body = (await c.req.json().catch(() => ({}))) as { orderCode?: string; packageKey?: string };
  const packageKey = (body.packageKey || "").trim();
  const orderCode = (body.orderCode || "").trim();
  if (!packageKey && !orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu veya paket kimliği gerekli." } }, 400);
  }
  const check = validateTenantPackageKey(packageKey, tenantId);
  if (!check.ok) {
    return c.json({ ok: false, error: { code: "FORBIDDEN", message: check.message } }, 403);
  }
  if (packageKey) {
    await db
      .prepare(
        `UPDATE orders_cancellations
         SET acknowledged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), acknowledged_by = ?
         WHERE tenant_id = ? AND (package_key = ? OR order_code = ?)`,
      )
      .bind(actor, tenantId, packageKey, packageKey)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE orders_cancellations
         SET acknowledged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), acknowledged_by = ?
         WHERE tenant_id = ? AND order_code = ?`,
      )
      .bind(actor, tenantId, orderCode)
      .run();
  }
  return c.json({ ok: true, data: { orderCode: orderCode || packageKey, packageKey: packageKey || orderCode, acknowledged: true, acknowledgedBy: actor } });
});

app.post("/internal/cancellations/delete", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => ({}))) as { orderCode?: string; packageKey?: string; all?: boolean };
  if (body.all) {
    await db
      .prepare(
        `UPDATE orders_cancellations
         SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE tenant_id = ? AND deleted_at IS NULL`,
      )
      .bind(tenantId)
      .run();
    return c.json({ ok: true, data: { deletedAll: true } });
  }
  const packageKey = (body.packageKey || "").trim();
  const orderCode = (body.orderCode || "").trim();
  if (!packageKey && !orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu veya paket kimliği gerekli." } }, 400);
  }
  const check = validateTenantPackageKey(packageKey, tenantId);
  if (!check.ok) {
    return c.json({ ok: false, error: { code: "FORBIDDEN", message: check.message } }, 403);
  }
  if (packageKey) {
    await db
      .prepare(
        `UPDATE orders_cancellations
         SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE tenant_id = ? AND (package_key = ? OR order_code = ?)`,
      )
      .bind(tenantId, packageKey, packageKey)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE orders_cancellations
         SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE tenant_id = ? AND order_code = ?`,
      )
      .bind(tenantId, orderCode)
      .run();
  }
  return c.json({ ok: true, data: { orderCode: orderCode || packageKey, packageKey: packageKey || orderCode, deleted: true } });
});

// ---------- WAREHOUSE READ-ONLY AUTHORITATIVE ENDPOINTS (PHASE 1) ----------

function cleanWarehouseCode(raw: string | null | undefined): string {
  const v = (raw ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (!v || v === "-") return "";
  return v;
}

interface WarehousePackedDbRow {
  readonly order_code: string;
  readonly package_key: string | null;
  readonly channel_id: string | null;
  readonly shipment_package_id: string | null;
  readonly display_order_code: string | null;
  readonly channel_label: string;
  readonly cargo: string;
  readonly tracking_number: string;
  readonly desi: number;
  readonly item_count: number;
  readonly packed_at: string;
  readonly manual_count?: number | null;
  readonly tsoft_sync_status?: string | null;
}

interface WarehouseCancelDbRow {
  readonly order_code: string;
  readonly package_key: string | null;
  readonly channel_id: string | null;
  readonly raw_order_code: string | null;
  readonly shipment_package_id: string | null;
  readonly display_order_code: string | null;
  readonly channel_label: string;
  readonly cancel_stage: string;
  readonly cargo: string | null;
  readonly detected_at: string;
  readonly acknowledged_at: string | null;
}

interface WarehouseLabelCacheDbRow {
  readonly package_key: string;
  readonly source: string;
  readonly format: string;
  readonly payload: string;
  readonly cargo: string;
  readonly tracking_number: string;
  readonly dhl_reference: string;
  readonly dhl_piece_barcode: string;
  readonly created_at: string;
}

interface VerifiedCarrierLabelMeta {
  readonly dhlPieceBarcode: string;
  readonly carrierShipmentId: string;
  readonly dhlReference: string;
}

function extractVerifiedCarrierLabelMeta(
  cached: WarehouseLabelCacheDbRow | undefined,
  liveOrder: AdapterOrderRecord | undefined,
): VerifiedCarrierLabelMeta | null {
  if (!cached) return null;
  if (cached.format === "fallback" || !cached.payload) return null;
  const createdMs = Date.parse(cached.created_at);
  if (!Number.isFinite(createdMs) || Date.now() - createdMs >= 3 * 24 * 3600 * 1000) {
    return null;
  }
  if (liveOrder && cached.cargo && liveOrder.cargo && cached.cargo !== liveOrder.cargo) {
    return null;
  }
  const dhl = liveOrder ? dhlOrderIdentity(liveOrder) : null;
  const isDhlLabel = cached.format === "zpl" && /\b(dhl|mng)\b/i.test(cached.source);
  const storedRef = cleanWarehouseCode(cached.dhl_reference).toUpperCase();
  if (dhl) {
    if (!isDhlLabel) return null;
    if (!storedRef || storedRef !== dhl.reference.toUpperCase()) {
      // Missing, stale, or mismatched DHL reference on cached label
      return null;
    }
  } else if (isDhlLabel) {
    // Without a live DHL order identity to verify against, never trust cached DHL barcodes
    return null;
  }
  let dhlPieceBarcode = "";
  const rawPiece = cleanWarehouseCode(cached.dhl_piece_barcode);
  if (rawPiece && cached.format === "zpl" && zplHasExactBarcodeFieldMatch(cached.payload, rawPiece)) {
    dhlPieceBarcode = rawPiece;
  }
  const cachedTrk = cleanWarehouseCode(cached.tracking_number);
  let carrierShipmentId = "";
  if (cachedTrk && isDhlLabel) {
    const orderRawUpper = liveOrder ? liveOrder.rawOrderCode.trim().toUpperCase() : "";
    const orderDispUpper = liveOrder ? liveOrder.orderCode.trim().toUpperCase() : "";
    const cachedTrkUpper = cachedTrk.toUpperCase();
    if (cachedTrkUpper !== orderRawUpper && cachedTrkUpper !== orderDispUpper) {
      carrierShipmentId = cachedTrk;
    }
  }
  const dhlReference = storedRef;
  if (!dhlPieceBarcode && !carrierShipmentId && !dhlReference) return null;
  return { dhlPieceBarcode, carrierShipmentId, dhlReference };
}

app.get("/internal/warehouse-overview", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const forceRefresh = c.req.query("refresh") === "1";

  const [agg, packedRows, cancelRows, errorCountRow, labelPrintRows, picklistRows] = await Promise.all([
    aggregateLiveOrders(db, tenantId, encryptionKey, { forceRefresh, allowN11AutoApprove: false }),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id
         FROM orders_packing WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null; channel_id: string | null; shipment_package_id: string | null }>(),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id, acknowledged_at
         FROM orders_cancellations WHERE tenant_id = ? AND deleted_at IS NULL`,
      )
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null; channel_id: string | null; shipment_package_id: string | null; acknowledged_at: string | null }>(),
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM orders_scan_errors WHERE tenant_id = ?`)
      .bind(tenantId)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id
         FROM orders_label_prints WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null; channel_id: string | null; shipment_package_id: string | null }>(),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id
         FROM orders_picklist_prints WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null; channel_id: string | null; shipment_package_id: string | null }>(),
  ]);

  const packedIndex = buildOrderLookupIndex(packedRows.results);
  const cancelIndex = buildOrderLookupIndex(cancelRows.results);
  const labelIndex = buildOrderLookupIndex(labelPrintRows.results);
  const picklistIndex = buildOrderLookupIndex(picklistRows.results);
  const allLiveFreq = buildOrderCodeFrequencyMaps([...agg.liveOrders, ...agg.liveCancelled], agg.channels);

  const activePending = agg.liveOrders.filter(
    (o) =>
      !lookupOrderRecord(packedIndex, tenantId, o, allLiveFreq) &&
      !lookupOrderRecord(cancelIndex, tenantId, o, allLiveFreq),
  );

  let unprintedNormal = 0;
  let unprintedBayi = 0;
  for (const o of activePending) {
    const isLabelPrinted = Boolean(lookupOrderRecord(labelIndex, tenantId, o, allLiveFreq));
    const isPickPrinted = Boolean(lookupOrderRecord(picklistIndex, tenantId, o, allLiveFreq));
    if (o.isBayi) {
      if (!isPickPrinted) unprintedBayi += 1;
    } else if (!isPickPrinted && !isLabelPrinted) {
      unprintedNormal += 1;
    }
  }

  const cancelKeys = new Set<string>();
  let unackedCancels = 0;
  for (const r of cancelRows.results) {
    const k = (r.package_key || "").trim() || r.order_code;
    cancelKeys.add(k);
    if (!r.acknowledged_at) unackedCancels += 1;
  }
  for (const co of agg.liveCancelled) {
    const k = orderKeyFor(tenantId, co);
    if (!cancelKeys.has(k)) {
      cancelKeys.add(k);
      unackedCancels += 1;
    }
  }

  const channels = Array.from(new Set(activePending.map((o) => o.channelLabel))).sort((a, b) => a.localeCompare(b, "tr"));
  const carriers = Array.from(new Set(activePending.map((o) => o.cargo).filter((v) => v && v !== "-"))).sort((a, b) =>
    a.localeCompare(b, "tr"),
  );

  return c.json(
    {
      ok: true,
      data: {
        counts: {
          pending: activePending.length,
          done: packedRows.results.length,
          errors: Number(errorCountRow?.cnt ?? 0),
          cancelled: cancelKeys.size,
          unprintedNormal,
          unprintedBayi,
          unackedCancels,
        },
        channels,
        carriers,
        warnings: agg.warnings,
        fetchedAt: new Date().toISOString(),
      },
    },
    200,
    { "Cache-Control": "no-store" },
  );
});

function normalizeTsoftSyncStatus(raw: string | null | undefined): WarehouseTsoftSyncStatus {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "pending" || v === "synced" || v === "failed" || v === "skipped") return v;
  return "none";
}

interface ResolvedWarehouseLookupResult {
  readonly httpStatus: 200 | 400 | 404 | 409 | 503;
  readonly ok: boolean;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly retryable?: boolean | undefined;
  readonly data?: WarehouseLookupResponse | undefined;
  readonly packedRow?: WarehousePackedDbRow | undefined;
  readonly failedChannelIds?: readonly string[] | undefined;
}

async function resolveWarehouseLookup(params: {
  readonly db: D1Database;
  readonly tenantId: string;
  readonly encryptionKey: string;
  readonly code: string;
  readonly channelFilter?: string;
  readonly onlyChannelId?: string;
  readonly forceRefresh?: boolean;
}): Promise<ResolvedWarehouseLookupResult> {
  const { db, tenantId, encryptionKey } = params;
  const code = cleanWarehouseCode(params.code);
  const channelFilter = (params.channelFilter || "").trim();
  const onlyChannelId = (params.onlyChannelId || "").trim();
  const forceRefresh = Boolean(params.forceRefresh);

  if (!code) {
    return {
      httpStatus: 400,
      ok: false,
      errorCode: "BAD_REQUEST",
      errorMessage: "Sorgulanacak barkod veya sipariş kodu boş olamaz.",
      retryable: false,
    };
  }

  if (code.startsWith("v2|")) {
    const parsed = parseOrderPackageKey(code);
    if (!parsed) {
      return {
        httpStatus: 404,
        ok: false,
        errorCode: "PACKAGE_NOT_FOUND",
        errorMessage: "Geçersiz paket kimliği (packageKey) formatı.",
        retryable: false,
      };
    }
    if (parsed.tenantId && parsed.tenantId !== tenantId) {
      return {
        httpStatus: 404,
        ok: false,
        errorCode: "PACKAGE_NOT_FOUND",
        errorMessage: "Belirtilen paket kimliği bu firmaya ait kayıtlar arasında bulunamadı.",
        retryable: false,
      };
    }
  }

  const [agg, packedRows, cancelRows, labelCacheRows, labelPrintRows] = await Promise.all([
    aggregateLiveOrders(db, tenantId, encryptionKey, {
      forceRefresh,
      allowN11AutoApprove: false,
      ...(onlyChannelId ? { onlyChannelId } : {}),
    }),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id, display_order_code,
                channel_label, cargo, tracking_number, desi, item_count, packed_at,
                manual_count, tsoft_sync_status
         FROM orders_packing WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .all<WarehousePackedDbRow>(),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, raw_order_code, shipment_package_id, display_order_code,
                channel_label, cancel_stage, cargo, detected_at, acknowledged_at
         FROM orders_cancellations WHERE tenant_id = ? AND deleted_at IS NULL`,
      )
      .bind(tenantId)
      .all<WarehouseCancelDbRow>(),
    db
      .prepare(
        `SELECT package_key, source, format, payload, cargo, tracking_number, dhl_reference, dhl_piece_barcode, created_at
         FROM orders_label_cache
         WHERE tenant_id = ? AND package_key != '' AND format != 'fallback' AND payload != ''`,
      )
      .bind(tenantId)
      .all<WarehouseLabelCacheDbRow>(),
    db
      .prepare(
        `SELECT order_code, package_key, channel_id, shipment_package_id
         FROM orders_label_prints WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .all<{ order_code: string; package_key: string | null; channel_id: string | null; shipment_package_id: string | null }>(),
  ]);

  const packedIndex = buildOrderLookupIndex(packedRows.results);
  const cancelIndex = buildOrderLookupIndex(cancelRows.results);
  const labelPrintIndex = buildOrderLookupIndex(labelPrintRows.results);
  const allLiveFreq = buildOrderCodeFrequencyMaps([...agg.liveOrders, ...agg.liveCancelled], agg.channels);
  const labelCacheByKey = new Map<string, WarehouseLabelCacheDbRow>();
  for (const lc of labelCacheRows.results) {
    const k = lc.package_key.trim();
    if (!k) continue;
    if (lc.format === "zpl" && cleanWarehouseCode(lc.dhl_piece_barcode)) {
      const decrypted = await unsealLabelPayload(lc.payload, encryptionKey);
      if (decrypted === null) continue;
      labelCacheByKey.set(k, { ...lc, payload: decrypted });
    } else {
      labelCacheByKey.set(k, lc);
    }
  }

  interface UnifiedWarehouseEntry {
    readonly packageKey: string;
    liveOrder?: AdapterOrderRecord;
    liveCancelled?: AdapterOrderRecord;
    packedRow?: WarehousePackedDbRow;
    cancelRow?: WarehouseCancelDbRow;
  }

  const allEntries: UnifiedWarehouseEntry[] = [];
  const entries = new Map<string, UnifiedWarehouseEntry>();
  const getOrCreate = (pkgKey: string): UnifiedWarehouseEntry => {
    let entry = entries.get(pkgKey);
    if (!entry) {
      entry = { packageKey: pkgKey };
      entries.set(pkgKey, entry);
      allEntries.push(entry);
    }
    return entry;
  };

  for (const o of agg.liveOrders) {
    const pkgKey = orderKeyFor(tenantId, o);
    let entry = entries.get(pkgKey);
    if (!entry) {
      entry = { packageKey: pkgKey };
      entries.set(pkgKey, entry);
      allEntries.push(entry);
    } else if (entry.liveOrder) {
      entry = { packageKey: pkgKey };
      allEntries.push(entry);
    }
    entry.liveOrder = o;
    const matchedPacked = lookupOrderRecord(packedIndex, tenantId, o, allLiveFreq);
    if (matchedPacked) entry.packedRow = matchedPacked;
    const matchedCancel = lookupOrderRecord(cancelIndex, tenantId, o, allLiveFreq);
    if (matchedCancel) entry.cancelRow = matchedCancel;
  }

  for (const co of agg.liveCancelled) {
    const pkgKey = orderKeyFor(tenantId, co);
    let entry = entries.get(pkgKey);
    if (!entry) {
      entry = { packageKey: pkgKey };
      entries.set(pkgKey, entry);
      allEntries.push(entry);
    } else if (entry.liveCancelled) {
      entry = { packageKey: pkgKey };
      allEntries.push(entry);
    }
    entry.liveCancelled = co;
    const matchedPacked = lookupOrderRecord(packedIndex, tenantId, co, allLiveFreq);
    if (matchedPacked) entry.packedRow = matchedPacked;
    const matchedCancel = lookupOrderRecord(cancelIndex, tenantId, co, allLiveFreq);
    if (matchedCancel) entry.cancelRow = matchedCancel;
  }

  for (const pr of packedRows.results) {
    const pkgKey = (pr.package_key || "").trim() || pr.order_code;
    const entry = getOrCreate(pkgKey);
    if (!entry.packedRow) entry.packedRow = pr;
  }

  for (const cr of cancelRows.results) {
    const pkgKey = (cr.package_key || "").trim() || cr.order_code;
    const entry = getOrCreate(pkgKey);
    if (!entry.cancelRow) entry.cancelRow = cr;
  }

  const dhlMarketplaceDesi = resolveDhlMarketplaceDesi(agg.channels);
  const normalizedQuery = code.toLowerCase();
  const isPackageKeyQuery = code.startsWith("v2|");

  const matchedEntries: Array<{
    readonly entry: UnifiedWarehouseEntry;
    readonly candidate: WarehousePackageCandidate;
    readonly matchType: WarehouseMatchType;
  }> = [];

  for (const entry of allEntries) {
    const live = entry.liveOrder ?? entry.liveCancelled;
    const parsedKey = parseOrderPackageKey(entry.packageKey);
    const verifiedRawFromKey =
      parsedKey && (!parsedKey.tenantId || parsedKey.tenantId === tenantId) ? parsedKey.rawOrderCode : "";
    const channelId =
      live?.channelId ||
      (entry.packedRow?.channel_id || "").trim() ||
      (entry.cancelRow?.channel_id || "").trim() ||
      (parsedKey?.channelId || "");
    if (channelFilter && channelId !== channelFilter) continue;

    const orderCode =
      live?.orderCode ||
      (entry.packedRow?.display_order_code || "").trim() ||
      (entry.cancelRow?.display_order_code || "").trim() ||
      entry.packedRow?.order_code ||
      entry.cancelRow?.order_code ||
      entry.packageKey;
    const rawOrderCode =
      live?.rawOrderCode ||
      (entry.cancelRow?.raw_order_code || "").trim() ||
      verifiedRawFromKey;
    const shipmentPackageId =
      live?.shipmentPackageId ||
      (entry.packedRow?.shipment_package_id || "").trim() ||
      (entry.cancelRow?.shipment_package_id || "").trim() ||
      (parsedKey?.discriminatorType === "pkg" ? parsedKey.discriminatorValue : "");
    const trackingNumber =
      live?.trackingNumber ||
      cleanWarehouseCode(entry.packedRow?.tracking_number) ||
      (parsedKey?.discriminatorType === "trk" ? parsedKey.discriminatorValue : "");
    const verifiedLabel = extractVerifiedCarrierLabelMeta(labelCacheByKey.get(entry.packageKey), entry.liveOrder);

    let matchType: WarehouseMatchType | null = null;
    if (isPackageKeyQuery) {
      if (entry.packageKey === code) matchType = "package_key";
    } else {
      const pkgIdLower = cleanWarehouseCode(shipmentPackageId).toLowerCase();
      const pieceLower = verifiedLabel?.dhlPieceBarcode.toLowerCase() ?? "";
      const shipIdLower = verifiedLabel?.carrierShipmentId.toLowerCase() ?? "";
      const trkLower = cleanWarehouseCode(trackingNumber).toLowerCase();
      const dhlRefLower = verifiedLabel?.dhlReference.toLowerCase() ?? "";
      const ordLower = cleanWarehouseCode(orderCode).toLowerCase();
      const rawLower = cleanWarehouseCode(rawOrderCode).toLowerCase();

      if (pkgIdLower && pkgIdLower === normalizedQuery) {
        matchType = "shipment_package_id";
      } else if (pieceLower && pieceLower === normalizedQuery) {
        matchType = "carrier_piece_barcode";
      } else if (shipIdLower && shipIdLower === normalizedQuery) {
        matchType = "carrier_shipment_id";
      } else if ((trkLower && trkLower === normalizedQuery) || (dhlRefLower && dhlRefLower === normalizedQuery)) {
        matchType = "tracking_number";
      } else if (ordLower && ordLower === normalizedQuery) {
        matchType = "order_code";
      } else if (rawLower && rawLower === normalizedQuery) {
        matchType = "raw_order_code";
      }
    }
    if (!matchType) continue;

    const hasCancel = Boolean(entry.cancelRow || entry.liveCancelled);
    const hasPacked = Boolean(entry.packedRow);
    const hasLivePending = Boolean(entry.liveOrder);

    let boardTab: OrderBoardTab;
    let verificationState: WarehouseVerificationState;
    let canVerify: boolean;
    let conflictReason: string | null = null;
    let processStatus: string;

    if (hasCancel && (hasLivePending || hasPacked)) {
      boardTab = "cancelled";
      verificationState = "blocked_conflict";
      canVerify = false;
      conflictReason = hasPacked
        ? "Bu paket hem iptal listesinde hem paketlenen kayıtlar arasında görünüyor; çelişki nedeniyle doğrulama durduruldu."
        : "Bu paket için aktif iptal kaydı bulunmasına rağmen bekleyen sipariş listesinde de görünüyor; çelişki nedeniyle doğrulama durduruldu.";
      processStatus = "İptal Çelişkisi";
    } else if (hasCancel) {
      boardTab = "cancelled";
      verificationState = "cancelled_info";
      canVerify = false;
      processStatus = "Müşteri İptal";
    } else if (hasPacked) {
      boardTab = "done";
      verificationState = "already_packed";
      canVerify = false;
      processStatus = "Paketlendi";
    } else {
      boardTab = "pending";
      verificationState = "verified";
      canVerify = true;
      processStatus = live?.processStatus || "Bekliyor";
    }

    const labelPrinted = live
      ? Boolean(lookupOrderRecord(labelPrintIndex, tenantId, live, allLiveFreq))
      : labelPrintIndex.byPackageKey.has(entry.packageKey);

    const channelLabel =
      live?.channelLabel || entry.packedRow?.channel_label || entry.cancelRow?.channel_label || "Kanal";
    const cargo =
      live?.cargo || entry.packedRow?.cargo || entry.cancelRow?.cargo || "-";
    const dateStr =
      live?.dateStr ||
      (entry.packedRow ? formatIstanbulDate(Date.parse(entry.packedRow.packed_at) || 0) : "") ||
      (entry.cancelRow ? formatIstanbulDate(Date.parse(entry.cancelRow.detected_at) || 0, true) : "");
    const desi = live
      ? resolveEffectiveOrderDesi(live, dhlMarketplaceDesi)
      : Number(entry.packedRow?.desi ?? 0);
    const itemCount = live
      ? live.items.reduce((s, it) => s + it.qty, 0)
      : Number(entry.packedRow?.item_count ?? 0);

    const candidate: WarehousePackageCandidate = {
      packageKey: entry.packageKey,
      orderCode,
      rawOrderCode,
      channelId,
      channelLabel,
      channelProvider: live?.channelProvider ?? (channelId.startsWith("sf_") ? "tsoft_rest" : "tsoft_rest"),
      channelColor: live?.channelColor ?? (hasCancel ? "#ef4444" : hasPacked ? "#10b981" : "#4f46e5"),
      shipmentPackageId,
      trackingNumber: verifiedLabel?.carrierShipmentId || trackingNumber,
      cargo,
      processStatus,
      boardTab,
      dateStr,
      desi,
      itemCount,
      labelPrinted,
      packedAt: entry.packedRow?.packed_at ?? null,
      ...(entry.packedRow ? { manualCount: Number(entry.packedRow.manual_count ?? 0) } : {}),
      ...(entry.packedRow ? { tsoftSyncStatus: normalizeTsoftSyncStatus(entry.packedRow.tsoft_sync_status) } : {}),
      isCancelled: hasCancel,
      canVerify,
      verificationState,
      ...(conflictReason ? { conflictReason } : {}),
      matchType,
    };

    matchedEntries.push({ entry, candidate, matchType });
  }

  const fetchedAt = new Date().toISOString();
  const failedChannelIds = agg.failedChannels.map((fc) => fc.id);

  if (matchedEntries.length === 0) {
    // If scoped to a specific channel that failed, surface CHANNEL_UNAVAILABLE (409) instead of silent 404
    const scopedFailed = onlyChannelId ? agg.failedChannels.find((fc) => fc.id === onlyChannelId) : undefined;
    if (scopedFailed) {
      const message = `${scopedFailed.label} bağlantısı kesik olduğu için paket doğrulanamadı.`;
      const data: WarehouseLookupResponse = {
        query: code,
        status: "conflict",
        matchType: null,
        package: null,
        candidates: [],
        message,
        warnings: agg.warnings,
        fetchedAt,
      };
      return {
        httpStatus: 409,
        ok: false,
        errorCode: "CHANNEL_UNAVAILABLE",
        errorMessage: message,
        retryable: true,
        data,
        failedChannelIds,
      };
    }
    const data: WarehouseLookupResponse = {
      query: code,
      status: "not_found",
      matchType: null,
      package: null,
      candidates: [],
      message: `"${code}" barkodu veya kodu ile eşleşen paket bulunamadı.`,
      warnings: agg.warnings,
      fetchedAt,
    };
    return {
      httpStatus: 404,
      ok: false,
      errorCode: "PACKAGE_NOT_FOUND",
      errorMessage: data.message,
      retryable: false,
      data,
      failedChannelIds,
    };
  }

  if (matchedEntries.length > 1) {
    const candidates = matchedEntries.map((m) => m.candidate);
    const message = `"${code}" için ${candidates.length} farklı paket eşleşti. Yanlış paket seçilmesini önlemek için işlem durduruldu; lütfen tam paket barkodu, takip numarası veya kanal seçerek netleştirin.`;
    const data: WarehouseLookupResponse = {
      query: code,
      status: "ambiguous",
      matchType: null,
      package: null,
      candidates,
      message,
      warnings: agg.warnings,
      fetchedAt,
    };
    return {
      httpStatus: 409,
      ok: false,
      errorCode: "AMBIGUOUS_ORDER_PACKAGE",
      errorMessage: message,
      retryable: false,
      data,
      failedChannelIds,
    };
  }

  const single = matchedEntries[0]!;
  const liveOrder = single.entry.liveOrder ?? single.entry.liveCancelled;
  let items: readonly WarehouseOrderLineItem[] = [];
  if (liveOrder) {
    let rawItems = liveOrder.items;
    if (rawItems.length === 0 && liveOrder.channelProvider === "tsoft_rest") {
      const ch = agg.channels.find((x) => x.id === liveOrder.channelId);
      if (ch) {
        try {
          const tokenCtx = createTsoftRestTokenContext({ db, tenantId, encryptionKey });
          rawItems = await fetchTsoftOrderLines(ch, liveOrder.rawOrderCode, tokenCtx);
        } catch {
          return {
            httpStatus: 503,
            ok: false,
            errorCode: "ORDER_ITEMS_UNAVAILABLE",
            errorMessage: "Sipariş ürün kalemleri doğrulanamadı; eksik ürün bilgisiyle paket onayı verilmedi.",
            retryable: true,
            failedChannelIds,
          };
        }
      }
    }
    items = rawItems.map((it) => {
      const verifiedBarcode = (it.verifiedBarcode ?? "").trim();
      return {
        productName: it.productName,
        barcode: verifiedBarcode,
        barcodeVerified: verifiedBarcode.length > 0,
        sku: it.sku,
        variant: it.variant,
        qty: it.qty,
        scannedQty: 0,
        scannedAt: null,
      };
    });
  }

  const makeBlocked = (
    verificationState: WarehouseVerificationState,
    errorCode: string,
    message: string,
    retryable = false,
  ): ResolvedWarehouseLookupResult => {
    const blockedCandidate: WarehousePackageCandidate = {
      ...single.candidate,
      canVerify: false,
      verificationState,
      conflictReason: message,
    };
    const data: WarehouseLookupResponse = {
      query: code,
      status: "conflict",
      matchType: single.matchType,
      package: { ...blockedCandidate, items },
      candidates: [blockedCandidate],
      message,
      warnings: agg.warnings,
      fetchedAt,
    };
    return {
      httpStatus: 409,
      ok: false,
      errorCode,
      errorMessage: message,
      retryable,
      data,
      packedRow: single.entry.packedRow,
      failedChannelIds,
    };
  };

  if (single.candidate.verificationState === "blocked_conflict") {
    return makeBlocked(
      "blocked_conflict",
      "PACKAGE_STATE_CONFLICT",
      single.candidate.conflictReason || "Paket durumunda çelişki tespit edildi; doğrulama durduruldu.",
    );
  }

  if (single.candidate.verificationState === "verified") {
    const failedOwnChannel = agg.failedChannels.find((fc) => fc.id === single.candidate.channelId);
    if (failedOwnChannel) {
      return makeBlocked(
        "blocked_channel_unavailable",
        "CHANNEL_UNAVAILABLE",
        `${failedOwnChannel.label} bağlantısı doğrulanamadığı için paket onayı durduruldu.`,
        true,
      );
    }
    const isOrderCodeMatch = single.matchType === "order_code" || single.matchType === "raw_order_code";
    const isScopedToMatchedChannel = Boolean(channelFilter) && channelFilter === single.candidate.channelId;
    if (isOrderCodeMatch && !isScopedToMatchedChannel && agg.failedChannels.length > 0) {
      const failedLabels = agg.failedChannels.map((fc) => fc.label).join(", ");
      return makeBlocked(
        "blocked_channel_unavailable",
        "CHANNEL_UNAVAILABLE",
        `Diğer mağaza bağlantısı kesik (${failedLabels}); aynı sipariş numarasına sahip başka bir paket olabileceği için otomatik doğrulama durduruldu.`,
        true,
      );
    }
    if (agg.cancellationFailedChannelIds.has(single.candidate.channelId)) {
      return makeBlocked(
        "blocked_conflict",
        "CANCELLATION_CHECK_FAILED",
        `${single.candidate.channelLabel} iptal sorgusu başarısız oldu; iptal durumu doğrulanana kadar paket onayı durduruldu.`,
        true,
      );
    }
    if (!liveOrder || items.length === 0) {
      return makeBlocked(
        "blocked_unverified_items",
        "ORDER_ITEMS_UNVERIFIED",
        "Sipariş ürün listesi boş veya doğrulanamadı; ürün bilgisi doğrulanmadan yeşil onay verilmedi.",
      );
    }
    const missingBarcodeItems = items.filter((it) => !it.barcodeVerified || !it.barcode);
    if (missingBarcodeItems.length > 0) {
      return makeBlocked(
        "blocked_missing_barcode",
        "PRODUCT_BARCODE_MISSING",
        `Bu pakette gerçek ürün barkodu eksik olan ${missingBarcodeItems.length} kalem var (SKU barkod yerine kabul edilmez).`,
      );
    }
  }

  const message =
    single.candidate.verificationState === "already_packed"
      ? "Bu paket daha önce paketlenmiş (bilgi amaçlı görüntüleniyor)."
      : single.candidate.verificationState === "cancelled_info"
        ? "Bu paket iptal edilmiş (bilgi amaçlı görüntüleniyor)."
        : "Paket doğrulandı.";

  let lookupWarnings = agg.warnings;
  if (
    single.candidate.verificationState === "verified" &&
    single.candidate.channelId &&
    single.candidate.rawOrderCode
  ) {
    const targetCh = single.candidate.channelId;
    const targetRaw = single.candidate.rawOrderCode;
    const targetPkg = single.candidate.packageKey;
    const hasSiblingCancelInDb = cancelRows.results.some((cr) => {
      const otherPkg = (cr.package_key || "").trim() || cr.order_code;
      if (!otherPkg || otherPkg === targetPkg) return false;
      const parsed = parseOrderPackageKey(otherPkg);
      const otherCh = (cr.channel_id || "").trim() || parsed?.channelId || "";
      const otherRaw =
        (cr.raw_order_code || "").trim() ||
        (parsed && (!parsed.tenantId || parsed.tenantId === tenantId) ? parsed.rawOrderCode : "");
      return otherCh === targetCh && otherRaw === targetRaw;
    });
    const hasSiblingCancelLive =
      !hasSiblingCancelInDb &&
      agg.liveCancelled.some((co) => {
        if (co.channelId !== targetCh || co.rawOrderCode !== targetRaw) return false;
        return orderKeyFor(tenantId, co) !== targetPkg;
      });
    if (hasSiblingCancelInDb || hasSiblingCancelLive) {
      lookupWarnings = [
        ...agg.warnings,
        "Bu sipariş numarasında iptal kaydı da var; paketteki ürünleri kontrol edin.",
      ];
    }
  }

  const data: WarehouseLookupResponse = {
    query: code,
    status: "matched",
    matchType: single.matchType,
    package: { ...single.candidate, items },
    candidates: [single.candidate],
    message,
    warnings: lookupWarnings,
    fetchedAt,
  };
  return {
    httpStatus: 200,
    ok: true,
    data,
    packedRow: single.entry.packedRow,
    failedChannelIds,
  };
}

app.get("/internal/warehouse-lookup", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const res = await resolveWarehouseLookup({
    db,
    tenantId: c.get("tenantId"),
    encryptionKey,
    code: c.req.query("code") ?? "",
    channelFilter: c.req.query("channelId") ?? "",
    forceRefresh: c.req.query("refresh") === "1",
  });
  if (res.ok && res.data) {
    return c.json({ ok: true, data: res.data }, 200, { "Cache-Control": "no-store" });
  }
  return c.json(
    {
      ok: false,
      error: {
        code: res.errorCode || "PACKAGE_LOOKUP_FAILED",
        message: res.errorMessage || "Paket doğrulanamadı.",
        retryable: Boolean(res.retryable),
      },
      ...(res.data ? { data: res.data } : {}),
    },
    res.httpStatus,
    { "Cache-Control": "no-store" },
  );
});

app.post("/internal/warehouse-pack-complete", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");

  const rawBody = await c.req.json().catch(() => null);
  const parsed = WarehousePackCompleteRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: parsed.error.issues[0]?.message || "Geçersiz paketleme verisi.",
          retryable: false,
        },
      },
      400,
      { "Cache-Control": "no-store" },
    );
  }

  const { packageKey, items: submittedItems } = parsed.data;
  const parsedKey = parseOrderPackageKey(packageKey);
  if (!parsedKey || (parsedKey.tenantId && parsedKey.tenantId !== tenantId)) {
    return c.json(
      {
        ok: false,
        error: {
          code: "PACKAGE_NOT_FOUND",
          message: "Belirtilen paket kimliği bu firmaya ait kayıtlar arasında bulunamadı.",
          retryable: false,
        },
      },
      404,
      { "Cache-Control": "no-store" },
    );
  }

  // Re-verify live package strictly with forceRefresh and scoped to its channel
  const lookup = await resolveWarehouseLookup({
    db,
    tenantId,
    encryptionKey,
    code: packageKey,
    channelFilter: parsedKey.channelId,
    onlyChannelId: parsedKey.channelId,
    forceRefresh: true,
  });

  if (lookup.ok && lookup.data?.package?.verificationState === "already_packed") {
    const pkg = lookup.data.package;
    const data: WarehousePackCompleteResponse = {
      packageKey: pkg.packageKey,
      orderCode: pkg.orderCode,
      alreadyPacked: true,
      packedAt: pkg.packedAt || new Date().toISOString(),
      totalQty: pkg.itemCount,
      manualCount: pkg.manualCount ?? 0,
      tsoftSyncStatus: pkg.tsoftSyncStatus ?? "none",
      message: "Bu paket zaten paketlenmiş.",
    };
    return c.json({ ok: true, data }, 200, { "Cache-Control": "no-store" });
  }

  if (!lookup.ok || !lookup.data?.package || !lookup.data.package.canVerify || lookup.data.package.verificationState !== "verified") {
    const status = lookup.httpStatus === 200 ? 409 : lookup.httpStatus;
    return c.json(
      {
        ok: false,
        error: {
          code: lookup.errorCode || "PACKAGE_NOT_VERIFIABLE",
          message: lookup.errorMessage || lookup.data?.message || "Paket doğrulanamadığı için paketleme kaydı yazılmadı.",
          retryable: Boolean(lookup.retryable),
        },
        ...(lookup.data ? { data: lookup.data } : {}),
      },
      status,
      { "Cache-Control": "no-store" },
    );
  }

  const pkg = lookup.data.package;
  const expectedByBarcode = new Map<string, number>();
  let expectedTotalQty = 0;
  for (const line of pkg.items) {
    const norm = normalizeWarehouseBarcode(line.barcode);
    if (!norm || !line.barcodeVerified) {
      return c.json(
        {
          ok: false,
          error: {
            code: "PRODUCT_BARCODE_MISSING",
            message: "Siparişte gerçek ürün barkodu eksik olduğu için paketleme engellendi.",
            retryable: false,
          },
        },
        409,
        { "Cache-Control": "no-store" },
      );
    }
    expectedByBarcode.set(norm, (expectedByBarcode.get(norm) ?? 0) + line.qty);
    expectedTotalQty += line.qty;
  }

  const submittedByBarcode = new Map<string, number>();
  let submittedTotalQty = 0;
  let manualCount = 0;
  for (const item of submittedItems) {
    const norm = normalizeWarehouseBarcode(item.barcode);
    if (!norm || !expectedByBarcode.has(norm)) {
      return c.json(
        {
          ok: false,
          error: {
            code: "WRONG_PRODUCT",
            message: `Siparişe ait olmayan yabancı ürün barkodu tespit edildi (${item.barcode}); kayıt yazılmadı.`,
            retryable: false,
          },
        },
        409,
        { "Cache-Control": "no-store" },
      );
    }
    submittedByBarcode.set(norm, (submittedByBarcode.get(norm) ?? 0) + item.qty);
    submittedTotalQty += item.qty;
    if (item.source === "manual") {
      manualCount += item.qty;
    }
  }

  for (const [normBarcode, expQty] of expectedByBarcode.entries()) {
    const gotQty = submittedByBarcode.get(normBarcode) ?? 0;
    if (gotQty < expQty) {
      return c.json(
        {
          ok: false,
          error: {
            code: "MISSING_QUANTITY",
            message: "Eksik ürün adedi var; tüm ürünler eksiksiz tamamlanmadan paketleme kaydedilemez.",
            retryable: false,
          },
        },
        409,
        { "Cache-Control": "no-store" },
      );
    }
    if (gotQty > expQty) {
      return c.json(
        {
          ok: false,
          error: {
            code: "EXTRA_QUANTITY",
            message: "Fazla ürün adedi tespit edildi; adetler siparişle birebir eşleşmelidir.",
            retryable: false,
          },
        },
        409,
        { "Cache-Control": "no-store" },
      );
    }
  }

  const isTsoftOrder = pkg.channelProvider === "tsoft_rest" && pkg.channelId.startsWith("sf_");
  const targetTsoftStatusId = isTsoftOrder
    ? await loadTsoftPackedStatusSetting(db, tenantId, pkg.channelId)
    : null;
  const initialTsoftStatus: WarehouseTsoftSyncStatus = targetTsoftStatusId ? "pending" : "none";
  const nowIso = new Date().toISOString();

  // Single atomic INSERT: refuses if an active cancellation exists, and never overwrites an existing pack record
  const insertRes = await db
    .prepare(
      `INSERT INTO orders_packing (
         tenant_id, order_code, package_key, channel_id, shipment_package_id, display_order_code,
         channel_label, customer_name, customer_sub, cargo, tracking_number, desi, actor,
         item_count, packed_at, manual_count, tsoft_sync_status
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM orders_cancellations
         WHERE tenant_id = ?
           AND deleted_at IS NULL
           AND (package_key = ? OR order_code = ? OR order_code = ?)
       )
       ON CONFLICT(tenant_id, order_code) DO NOTHING`,
    )
    .bind(
      tenantId,
      pkg.packageKey,
      pkg.packageKey,
      pkg.channelId,
      pkg.shipmentPackageId,
      pkg.orderCode,
      pkg.channelLabel,
      pkg.cargo,
      pkg.trackingNumber,
      pkg.desi,
      actor,
      submittedTotalQty,
      nowIso,
      manualCount,
      initialTsoftStatus === "none" ? "" : initialTsoftStatus,
      tenantId,
      pkg.packageKey,
      pkg.packageKey,
      pkg.orderCode,
    )
    .run();

  const changes = Number(insertRes.meta?.changes ?? 0);
  if (changes === 0) {
    const existing = await db
      .prepare(
        `SELECT order_code, package_key, display_order_code, item_count, packed_at, manual_count, tsoft_sync_status
         FROM orders_packing
         WHERE tenant_id = ? AND (package_key = ? OR order_code = ?)
         LIMIT 1`,
      )
      .bind(tenantId, pkg.packageKey, pkg.packageKey)
      .first<{
        order_code: string;
        package_key: string | null;
        display_order_code: string | null;
        item_count: number;
        packed_at: string;
        manual_count: number | null;
        tsoft_sync_status: string | null;
      }>();

    if (existing) {
      const data: WarehousePackCompleteResponse = {
        packageKey: pkg.packageKey,
        orderCode: (existing.display_order_code || "").trim() || pkg.orderCode,
        alreadyPacked: true,
        packedAt: existing.packed_at,
        totalQty: Number(existing.item_count ?? expectedTotalQty),
        manualCount: Number(existing.manual_count ?? 0),
        tsoftSyncStatus: normalizeTsoftSyncStatus(existing.tsoft_sync_status),
        message: "Bu paket zaten paketlenmiş.",
      };
      return c.json({ ok: true, data }, 200, { "Cache-Control": "no-store" });
    }

    return c.json(
      {
        ok: false,
        error: {
          code: "PACKAGE_CANCELLED",
          message: "Bu paket için aktif iptal kaydı bulunduğu için paketleme kaydı yazılmadı.",
          retryable: false,
        },
      },
      409,
      { "Cache-Control": "no-store" },
    );
  }

  let finalTsoftStatus: WarehouseTsoftSyncStatus = initialTsoftStatus;
  let tsoftSyncMessage: string | null = null;

  if (targetTsoftStatusId) {
    const syncRes = await syncTsoftOrderStatusOnPack({
      db,
      tenantId,
      encryptionKey,
      channelId: pkg.channelId,
      rawOrderCode: pkg.rawOrderCode,
      targetStatusId: targetTsoftStatusId,
    });
    finalTsoftStatus = syncRes.status;
    tsoftSyncMessage = syncRes.message;
    await db
      .prepare(
        `UPDATE orders_packing
         SET tsoft_sync_status = ?
         WHERE tenant_id = ? AND order_code = ?`,
      )
      .bind(finalTsoftStatus, tenantId, pkg.packageKey)
      .run();
  }

  const data: WarehousePackCompleteResponse = {
    packageKey: pkg.packageKey,
    orderCode: pkg.orderCode,
    alreadyPacked: false,
    packedAt: nowIso,
    totalQty: submittedTotalQty,
    manualCount,
    tsoftSyncStatus: finalTsoftStatus,
    ...(tsoftSyncMessage ? { tsoftSyncMessage } : {}),
    message:
      finalTsoftStatus === "failed"
        ? "Paketleme kaydedildi, ancak T-Soft durum güncellemesi başarısız oldu; tekrar gönderilebilir."
        : "Paketleme tamamlandı.",
  };

  return c.json({ ok: true, data }, 200, { "Cache-Control": "no-store" });
});

app.post("/internal/warehouse-scan-error", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");

  const rawBody = await c.req.json().catch(() => null);
  const parsed = WarehouseScanErrorRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: parsed.error.issues[0]?.message || "Geçersiz hatalı okutma verisi.",
          retryable: false,
        },
      },
      400,
      { "Cache-Control": "no-store" },
    );
  }

  const { packageKey, orderCode, channelLabel, scannedBarcode, reason } = parsed.data;
  const parsedKey = parseOrderPackageKey(packageKey);
  if (!parsedKey || (parsedKey.tenantId && parsedKey.tenantId !== tenantId)) {
    return c.json(
      {
        ok: false,
        error: {
          code: "PACKAGE_NOT_FOUND",
          message: "Belirtilen paket kimliği bu firmaya ait değil.",
          retryable: false,
        },
      },
      404,
      { "Cache-Control": "no-store" },
    );
  }

  const safeBarcode = normalizeWarehouseBarcode(scannedBarcode) || scannedBarcode;
  const errorMessage =
    reason === "wrong_product"
      ? `Yanlış ürün barkodu okutuldu (${safeBarcode})`
      : `Fazla ürün adedi okutuldu (${safeBarcode})`;
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO orders_scan_errors (id, tenant_id, order_code, channel_label, customer_name, actor, error_message, created_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?)`,
    )
    .bind(id, tenantId, orderCode, channelLabel, actor, errorMessage, createdAt)
    .run();

  const data: WarehouseScanErrorResponse = {
    id,
    packageKey,
    orderCode,
    reason,
    errorMessage,
    createdAt,
  };
  return c.json({ ok: true, data }, 200, { "Cache-Control": "no-store" });
});

app.post("/internal/warehouse-tsoft-retry", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");

  const rawBody = await c.req.json().catch(() => null);
  const parsed = WarehouseTsoftRetryRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: parsed.error.issues[0]?.message || "Geçersiz yeniden deneme isteği.",
          retryable: false,
        },
      },
      400,
      { "Cache-Control": "no-store" },
    );
  }

  const { packageKey } = parsed.data;
  const parsedKey = parseOrderPackageKey(packageKey);
  if (!parsedKey || (parsedKey.tenantId && parsedKey.tenantId !== tenantId)) {
    return c.json(
      {
        ok: false,
        error: {
          code: "PACKAGE_NOT_FOUND",
          message: "Belirtilen paket kimliği bu firmaya ait değil.",
          retryable: false,
        },
      },
      404,
      { "Cache-Control": "no-store" },
    );
  }

  const packed = await db
    .prepare(
      `SELECT order_code, package_key, channel_id, display_order_code, tsoft_sync_status
       FROM orders_packing
       WHERE tenant_id = ? AND (package_key = ? OR order_code = ?)
       LIMIT 1`,
    )
    .bind(tenantId, packageKey, packageKey)
    .first<{
      order_code: string;
      package_key: string | null;
      channel_id: string | null;
      display_order_code: string | null;
      tsoft_sync_status: string | null;
    }>();

  if (!packed) {
    return c.json(
      {
        ok: false,
        error: {
          code: "PACKAGE_NOT_PACKED",
          message: "Yalnızca paketlenmiş paketler için T-Soft durumu yeniden gönderilebilir.",
          retryable: false,
        },
      },
      409,
      { "Cache-Control": "no-store" },
    );
  }

  const orderCode = (packed.display_order_code || "").trim() || packed.order_code;
  const channelId = (packed.channel_id || "").trim() || parsedKey.channelId;

  if (!channelId.startsWith("sf_")) {
    return c.json(
      {
        ok: false,
        error: {
          code: "NOT_TSOFT_CHANNEL",
          message: "T-Soft durum güncellemesi yalnızca T-Soft mağaza siparişleri için geçerlidir.",
          retryable: false,
        },
      },
      409,
      { "Cache-Control": "no-store" },
    );
  }

  const currentSyncStatus = normalizeTsoftSyncStatus(packed.tsoft_sync_status);
  if (currentSyncStatus === "synced") {
    const data: WarehouseTsoftRetryResponse = {
      packageKey,
      orderCode,
      tsoftSyncStatus: "synced",
      message: "T-Soft sipariş durumu zaten güncellenmiş.",
    };
    return c.json({ ok: true, data }, 200, { "Cache-Control": "no-store" });
  }
  if (currentSyncStatus === "skipped") {
    const data: WarehouseTsoftRetryResponse = {
      packageKey,
      orderCode,
      tsoftSyncStatus: "skipped",
      message: "Sipariş T-Soft'ta ilerlemiş, durum değiştirilmedi",
    };
    return c.json({ ok: true, data }, 200, { "Cache-Control": "no-store" });
  }

  const targetStatusId = await loadTsoftPackedStatusSetting(db, tenantId, channelId);
  if (!targetStatusId) {
    return c.json(
      {
        ok: false,
        error: {
          code: "TSOFT_STATUS_NOT_CONFIGURED",
          message: "Bu T-Soft mağazası için hedef paketlendi durumu tanımlanmamış.",
          retryable: false,
        },
      },
      409,
      { "Cache-Control": "no-store" },
    );
  }

  const activeCancel = await db
    .prepare(
      `SELECT 1 AS hit FROM orders_cancellations
       WHERE tenant_id = ? AND deleted_at IS NULL AND (package_key = ? OR order_code = ? OR order_code = ?)
       LIMIT 1`,
    )
    .bind(tenantId, packageKey, packageKey, orderCode)
    .first<{ hit: number }>();

  if (activeCancel) {
    await db
      .prepare(`UPDATE orders_packing SET tsoft_sync_status = 'failed' WHERE tenant_id = ? AND order_code = ?`)
      .bind(tenantId, packed.order_code)
      .run();
    return c.json(
      {
        ok: false,
        error: {
          code: "PACKAGE_CANCELLED",
          message: "Bu paket iptal listesinde göründüğü için T-Soft durumu güncellenmedi.",
          retryable: false,
        },
        data: {
          packageKey,
          orderCode,
          tsoftSyncStatus: "failed" as const,
          message: "Bu paket iptal listesinde göründüğü için T-Soft durumu güncellenmedi.",
        },
      },
      409,
      { "Cache-Control": "no-store" },
    );
  }

  const syncRes = await syncTsoftOrderStatusOnPack({
    db,
    tenantId,
    encryptionKey,
    channelId,
    rawOrderCode: parsedKey.rawOrderCode,
    targetStatusId,
    isRetry: true,
  });

  await db
    .prepare(`UPDATE orders_packing SET tsoft_sync_status = ? WHERE tenant_id = ? AND order_code = ?`)
    .bind(syncRes.status, tenantId, packed.order_code)
    .run();

  const data: WarehouseTsoftRetryResponse = {
    packageKey,
    orderCode,
    tsoftSyncStatus: syncRes.status,
    message: syncRes.message,
  };

  if (syncRes.status === "synced" || syncRes.status === "skipped") {
    return c.json({ ok: true, data }, 200, { "Cache-Control": "no-store" });
  }

  return c.json(
    {
      ok: false,
      error: {
        code: "TSOFT_SYNC_FAILED",
        message: syncRes.message,
        retryable: true,
      },
      data,
    },
    502,
    { "Cache-Control": "no-store" },
  );
});

async function runScheduledKvkkCleanup(env: OrdersHubBindings): Promise<void> {
  const db = env.DB;
  if (!db) return;
  await ensureOrdersHubSchema(db);
  const tenantRows = await db
    .prepare(
      `SELECT DISTINCT tenant_id FROM (
         SELECT tenant_id FROM orders_label_cache
         UNION
         SELECT tenant_id FROM orders_dhl_label_state
         UNION
         SELECT tenant_id FROM orders_cancellations
         UNION
         SELECT tenant_id FROM orders_packing
         UNION
         SELECT tenant_id FROM orders_scan_errors
       ) WHERE tenant_id IS NOT NULL AND tenant_id != ''`,
    )
    .all<{ tenant_id: string }>();

  let okCount = 0;
  let failCount = 0;
  let totalLabels = 0;
  let totalNames = 0;
  for (const row of tenantRows.results) {
    const tenantId = (row.tenant_id || "").trim();
    if (!tenantId) continue;
    const res = await runKvkkAutoCleanup(db, tenantId, { skipInterval: true });
    if (res.ok) {
      okCount += 1;
      totalLabels += res.deletedLabels;
      totalNames += res.clearedNames;
    } else {
      failCount += 1;
    }
  }
  const logger = createMaskedLogger("orders-hub", "scheduled-kvkk-cleanup");
  logger.info("kvkk_cleanup_completed", {
    ok: failCount === 0,
    okCount,
    failCount,
    deletedLabels: totalLabels,
    clearedNames: totalNames,
  });
}

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: OrdersHubBindings, _ctx: ExecutionContext): Promise<void> {
    await runScheduledKvkkCleanup(env);
  },
};
