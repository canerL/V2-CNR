import { Hono, type Context, type Next } from "hono";
import {
  buildOrderPackageKey,
  parseOrderPackageKey,
  SaveOrderChannelConnectionInputSchema,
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
} from "@omni-commerce/shared-contracts";
import { ensureOrdersHubSchema } from "./schema.js";
import { sealSecret } from "./crypto.js";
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
import { buildBayiPicklist, buildNormalPicklist } from "./picklist.js";
import { enrichPicklistOrders, enrichTsoftOrdersDesi } from "./picklistEnrich.js";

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

app.use("/internal/*", async (c: Context<{ Bindings: OrdersHubBindings; Variables: OrdersHubVars }>, next: Next) => {
  if (c.req.path === "/internal/health") {
    await next();
    return;
  }
  if (c.req.header("x-internal-gateway") !== "omni-api-gateway") {
    return c.json({ ok: false, error: { code: "FORBIDDEN", message: "Yetkisiz dahili erişim." } }, 403);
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
  const result = await testOrderChannelConnection(target);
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
  const effectiveOpts: FetchChannelOrdersOptions = {
    ...opts,
    tenantId,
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

  for (const r of results) {
    liveOrders.push(...r.orders);
    liveCancelled.push(...r.cancelled);
    if (r.warning) warnings.push(r.warning);
  }

  const enrichedOrders = await enrichTsoftOrdersDesi(db, tenantId, channels, liveOrders);
  enrichedOrders.sort((a, b) => b.dateMs - a.dateMs);
  return { channels, liveOrders: enrichedOrders, liveCancelled, warnings };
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

  const [agg, packedRows, errorRows, labelPrintRows, picklistRows, cancelRows] = await Promise.all([
    aggregateLiveOrders(db, tenantId, encryptionKey, { forceRefresh, allowN11AutoApprove: tab === "pending" }),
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
         FROM orders_cancellations WHERE tenant_id = ? ORDER BY detected_at DESC LIMIT 400`,
      )
      .bind(tenantId)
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
  if (expiredAckCodes.length > 0) {
    await db
      .batch(
        expiredAckCodes.map((code) =>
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

  // Persist newly detected cancellations with stage, reason & cargo (keyed by unique packageKey)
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
          await db
            .prepare(
              `UPDATE orders_cancellations SET cancel_reason = ?, cargo = ? WHERE tenant_id = ? AND order_code = ?`,
            )
            .bind(nextReason, nextCargo, tenantId, existing.order_code)
            .run()
            .catch(() => null);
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
    const insertRes = await db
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
      )
      .run()
      .catch(() => null);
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
      detected_at: new Date().toISOString(),
      acknowledged_at: null,
      acknowledged_by: null,
      deleted_at: null,
    };
    cancelIndex.byPackageKey.set(pkgKey, rowObj);
    if (!insertRes || (insertRes.meta?.changes ?? 0) > 0) {
      activeCancelRows.unshift(rowObj);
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
    const ms = Date.parse(r.packed_at) || 0;
    return {
      packageKey: pkgKey,
      orderCode: displayCode,
      rawOrderCode: displayCode,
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

  const cancelledListRows: UnifiedOrderRow[] = activeCancelRows.slice(0, 200).map((r) => {
    const ms = Date.parse(r.detected_at) || 0;
    const pkgKey = (r.package_key || "").trim() || r.order_code;
    const displayCode = (r.display_order_code || "").trim() || r.order_code;
    return {
      packageKey: pkgKey,
      orderCode: displayCode,
      rawOrderCode: (r.raw_order_code || "").trim() || displayCode,
      channelId: r.channel_id || "",
      channelLabel: r.channel_label || "Kanal",
      channelProvider: "tsoft_rest",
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
      cancelled: cancelledListRows.length,
      unprintedNormal,
      unprintedBayi,
      unackedCancels,
    },
    channels: channelNames,
    carriers: carrierNames,
    warnings: agg.warnings,
    fetchedAt: new Date().toISOString(),
    hasMore: false,
  };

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

  return c.json({ ok: true, data: response });
});

const kvkkCleanupLastRun = new Map<string, number>();
const KVKK_CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

async function runKvkkAutoCleanup(db: D1Database, tenantId: string): Promise<void> {
  const now = Date.now();
  const lastRun = kvkkCleanupLastRun.get(tenantId) ?? 0;
  if (now - lastRun < KVKK_CLEANUP_INTERVAL_MS) return;
  kvkkCleanupLastRun.set(tenantId, now);
  try {
    await db.batch([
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
    ]);
  } catch {
    // Best-effort KVKK cleanup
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
      items = await fetchTsoftOrderLines(ch, order.rawOrderCode).catch(() => []);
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
  const resolvedPkgKey = resolved.packageKey;
  // Reject ambiguous packages before cache lookup, label creation or fallback printing.
  if (hasAmbiguousHepsijetRef(order, agg.liveOrders)) {
    return c.json({ ok: false, error: ambiguousHepsijetError }, 409);
  }
  const hjRef = isDirectHepsijet(order) ? hepsijetDeliveryRef(order) : "";
  const isDirectDhl = (row: AdapterOrderRecord) =>
    row.channelProvider !== "hepsiburada" && detectOfficialCarrier(row.cargo) === "dhl";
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
  const shippedN11Dhl = isShippedN11Dhl(order);
  if (!refresh || shippedN11Dhl) {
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
    if (!cached && isUnambiguousSingleOrder) {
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
        cached = legacyCached;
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
    const dhlMatches = dhl?.reference && cached?.format === "zpl" &&
      /\b(dhl|mng)\b/i.test(cached.source) && (n11Shipment || !storedRef || storedRef === dhl.reference) &&
      (dhl.mpShort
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
      const margin = await getCarrierMargin(db, tenantId, order.cargo || cached.cargo || "default");
      const layout = getCarrierZplLayout(order.cargo || cached.cargo || "", cached.source || "");
      const base: CargoLabelResponse = {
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
      return c.json({ ok: true, data: base });
    }
  }

  // A shipped package cannot be recreated using its new tracking number as a sale code.
  if (shippedN11Dhl) {
    return c.json({ ok: false, error: { code: "N11_DHL_ALREADY_SHIPPED",
      message: "Kargoya verilmiş N11 paketinin geçerli etiketi bulunamadı. DHL Online Şube üzerinden kontrol edin." } }, 409);
  }

  const channel = agg.channels.find((ch) => ch.id === order.channelId);
  const margin = await getCarrierMargin(db, tenantId, order.cargo || "default");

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
  const isMarketplaceCommonLabel =
    (channel?.provider === "trendyol" && !isTrendyolDhl) ||
    channel?.provider === "hepsiburada";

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
  } else if (channel?.provider === "hepsiburada") {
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

  // Direct carrier API (DHL eCommerce / MNG or HepsiJet) for non-common-label channels
  // and Trendyol + DHL eCommerce (which links to Trendyol via TRND + marketPlaceSaleCode)
  if (format === "fallback" && !isMarketplaceCommonLabel) {
    if (carrierKey === "dhl") {
      const dhlChannel = agg.channels.find((ch) => ch.provider === "dhl_mng" && ch.isEnabled);
      if (dhlChannel) {
        const res = await fetchDhlMngOfficialLabel(dhlChannel, order);
        if (res.ok && res.zpl) {
          format = "zpl";
          source = isTrendyolDhl
            ? "Trendyol DHL eCommerce Resmi Barkod (ZPL)"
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

  let orderWithItems = order;
  if (format === "fallback" && order.items.length === 0 && channel?.provider === "tsoft_rest") {
    const lines = await fetchTsoftOrderLines(channel, order.rawOrderCode).catch(() => []);
    orderWithItems = { ...order, items: lines };
  }

  const fallbackData = format === "fallback" ? buildFallbackLabelData(orderWithItems) : undefined;

  // Only cache official ZPL / PNG labels, keyed strictly by unique packageKey
  if (official && (zpl || imageDataUrl)) {
    const cachePayload = format === "zpl" ? zpl || "" : imageDataUrl || "";
    await db
      .prepare(
        `INSERT INTO orders_label_cache
           (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id,
            source, format, payload, cargo, tracking_number, dhl_reference, dhl_piece_barcode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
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
        cachePayload,
        order.cargo,
        resolvedTracking,
        dhlReference,
        dhlPieceBarcode,
      )
      .run()
      .catch(() => null);
  }

  const response: CargoLabelResponse = {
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
  } else if (channel?.provider === "hepsiburada") {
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

  const [agg, packedRows, labelRows, pickRows] = await Promise.all([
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
  ]);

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

  // Hydrate T-Soft line items for orders that don't have lines yet in controlled batches (up to 250 orders)
  const cappedTargets = targetOrders.slice(0, 250);
  const hydrated: AdapterOrderRecord[] = [];
  const HYDRATE_BATCH = 15;
  for (let i = 0; i < cappedTargets.length; i += HYDRATE_BATCH) {
    const slice = cappedTargets.slice(i, i + HYDRATE_BATCH);
    const batch = await Promise.all(
      slice.map(async (o) => {
        if (o.items.length > 0 || o.channelProvider !== "tsoft_rest") return o;
        const ch = agg.channels.find((x) => x.id === o.channelId);
        if (!ch) return o;
        const lines = await fetchTsoftOrderLines(ch, o.rawOrderCode).catch(() => []);
        return { ...o, items: lines };
      }),
    );
    hydrated.push(...batch);
  }

  const enriched = await enrichPicklistOrders(db, tenantId, encryptionKey, agg.channels, hydrated);
  const data = scope === "bayi" ? buildBayiPicklist(enriched, tenantId) : buildNormalPicklist(enriched, tenantId);
  return c.json({ ok: true, data });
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

export default app;
