import { Hono, type Context, type Next } from "hono";
import {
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
import { fetchDhlMngOfficialLabel, fetchHepsijetOfficialLabel } from "./carrierLabels.js";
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
      .first<{ setting_value: string }>();
    if (!row) return true;
    return row.setting_value !== "0" && row.setting_value !== "false";
  } catch {
    return true;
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

async function loadUnpackedRecentLabeledCodes(db: D1Database, tenantId: string): Promise<ReadonlySet<string>> {
  const cutoffIso = new Date(Date.now() - 3 * DAY_MS).toISOString();
  try {
    const [printsRes, cacheRes, packedRes] = await Promise.all([
      db
        .prepare(
          `SELECT order_code FROM orders_label_prints
           WHERE tenant_id = ? AND printed_at >= ?`,
        )
        .bind(tenantId, cutoffIso)
        .all<{ order_code: string }>(),
      db
        .prepare(
          `SELECT order_code FROM orders_label_cache
           WHERE tenant_id = ? AND created_at >= ?`,
        )
        .bind(tenantId, cutoffIso)
        .all<{ order_code: string }>(),
      db
        .prepare(`SELECT order_code FROM orders_packing WHERE tenant_id = ?`)
        .bind(tenantId)
        .all<{ order_code: string }>(),
    ]);
    const packedSet = new Set(packedRes.results.map((r) => r.order_code));
    const result = new Set<string>();
    for (const r of printsRes.results) {
      if (!packedSet.has(r.order_code)) result.add(r.order_code);
    }
    for (const r of cacheRes.results) {
      if (!packedSet.has(r.order_code)) result.add(r.order_code);
    }
    return result;
  } catch {
    return new Set<string>();
  }
}

async function aggregateLiveOrders(
  db: D1Database,
  tenantId: string,
  encryptionKey: string,
  opts?: FetchChannelOrdersOptions,
): Promise<{
  channels: ResolvedChannelConfig[];
  liveOrders: AdapterOrderRecord[];
  liveCancelled: AdapterOrderRecord[];
  warnings: string[];
}> {
  const [channels, autoApproveN11Weekdays] = await Promise.all([
    loadTenantOrderChannels(db, tenantId, encryptionKey),
    opts?.includeAllStatuses ? Promise.resolve(false) : loadN11AutoApproveSetting(db, tenantId),
  ]);
  const activeChannels = channels.filter((c) => c.isEnabled);
  const hasEnabledN11 = activeChannels.some((c) => c.provider === "n11");
  const includeShippedOrderCodes =
    !opts?.includeAllStatuses && hasEnabledN11
      ? await loadUnpackedRecentLabeledCodes(db, tenantId)
      : undefined;
  const effectiveOpts: FetchChannelOrdersOptions = {
    ...opts,
    autoApproveN11Weekdays,
    ...(includeShippedOrderCodes && includeShippedOrderCodes.size > 0 ? { includeShippedOrderCodes } : {}),
  };
  const results = await Promise.all(activeChannels.map((ch) => fetchOrdersForChannel(ch, effectiveOpts)));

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

function isEligibleForDhlPreReg(order: AdapterOrderRecord): boolean {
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
    const exp = dhlPreRegCooldown.get(`${tenantId}:${o.orderCode}`) ?? 0;
    return exp <= nowMs;
  });
  if (candidates.length === 0) return;

  const limitedCandidates = candidates.slice(0, 30);
  const placeholders = limitedCandidates.map(() => "?").join(",");
  const codes = limitedCandidates.map((o) => o.orderCode);
  const alreadyKnown = new Set<string>();

  try {
    const [preregRes, cacheRes] = await Promise.all([
      db
        .prepare(
          `SELECT order_code FROM orders_dhl_prereg
           WHERE tenant_id = ? AND order_code IN (${placeholders})`,
        )
        .bind(tenantId, ...codes)
        .all<{ order_code: string }>(),
      db
        .prepare(
          `SELECT order_code FROM orders_label_cache
           WHERE tenant_id = ? AND order_code IN (${placeholders})`,
        )
        .bind(tenantId, ...codes)
        .all<{ order_code: string }>(),
    ]);
    for (const r of preregRes.results) alreadyKnown.add(r.order_code);
    for (const r of cacheRes.results) alreadyKnown.add(r.order_code);
    for (const code of alreadyKnown) {
      dhlPreRegCooldown.set(`${tenantId}:${code}`, nowMs + 6 * 60 * 60 * 1000);
    }
  } catch {
    return;
  }

  const todo = limitedCandidates.filter((o) => !alreadyKnown.has(o.orderCode)).slice(0, 6);
  if (todo.length === 0) return;

  for (const o of todo) {
    dhlPreRegCooldown.set(`${tenantId}:${o.orderCode}`, nowMs + 120 * 1000);
  }

  const okCodes: string[] = [];
  for (let i = 0; i < todo.length; i += 2) {
    const batch = todo.slice(i, i + 2);
    await Promise.all(
      batch.map(async (order) => {
        try {
          const res = await fetchDhlMngOfficialLabel(dhlChannel, order, undefined, { preRegisterOnly: true });
          if (res.ok) {
            okCodes.push(order.orderCode);
            dhlPreRegCooldown.set(`${tenantId}:${order.orderCode}`, Date.now() + 6 * 60 * 60 * 1000);
          }
        } catch {
          // Best-effort background pre-registration
        }
      }),
    );
  }

  if (okCodes.length > 0) {
    const nowIso = new Date().toISOString();
    const cutoffIso = new Date(Date.now() - 14 * DAY_MS).toISOString();
    try {
      await db.batch([
        db
          .prepare(`DELETE FROM orders_dhl_prereg WHERE tenant_id = ? AND registered_at < ?`)
          .bind(tenantId, cutoffIso),
        ...okCodes.map((code) =>
          db
            .prepare(
              `INSERT OR REPLACE INTO orders_dhl_prereg (tenant_id, order_code, registered_at)
               VALUES (?, ?, ?)`,
            )
            .bind(tenantId, code, nowIso),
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
    aggregateLiveOrders(db, tenantId, encryptionKey, { forceRefresh }),
    db
      .prepare(
        `SELECT order_code, channel_label, customer_name, customer_sub, cargo, tracking_number, desi, actor, item_count, packed_at
         FROM orders_packing WHERE tenant_id = ? ORDER BY packed_at DESC LIMIT 300`,
      )
      .bind(tenantId)
      .all<{
        order_code: string;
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
      .prepare(`SELECT order_code, printed_by, printed_at FROM orders_label_prints WHERE tenant_id = ?`)
      .bind(tenantId)
      .all<{ order_code: string; printed_by: string; printed_at: string }>(),
    db
      .prepare(`SELECT order_code, scope, printed_by, printed_at FROM orders_picklist_prints WHERE tenant_id = ?`)
      .bind(tenantId)
      .all<{ order_code: string; scope: string; printed_by: string; printed_at: string }>(),
    db
      .prepare(
        `SELECT order_code, channel_label, customer_name, cancel_stage, cancel_reason, cargo, detected_at, acknowledged_at, acknowledged_by, deleted_at
         FROM orders_cancellations WHERE tenant_id = ? ORDER BY detected_at DESC LIMIT 400`,
      )
      .bind(tenantId)
      .all<{
        order_code: string;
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

  const packedSet = new Set(packedRows.results.map((r) => r.order_code));
  const labelMap = new Map(labelPrintRows.results.map((r) => [r.order_code, r]));
  const picklistMap = new Map(picklistRows.results.map((r) => [r.order_code, r]));
  const allCancelMap = new Map(cancelRows.results.map((r) => [r.order_code, r]));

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

  // Persist newly detected cancellations with stage, reason & cargo (and backfill on existing active rows)
  for (const co of agg.liveCancelled) {
    const existing = allCancelMap.get(co.orderCode);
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
            .bind(nextReason, nextCargo, tenantId, co.orderCode)
            .run()
            .catch(() => null);
        }
      }
      continue;
    }
    const stage = packedSet.has(co.orderCode)
      ? "Paketlendi"
      : labelMap.has(co.orderCode)
        ? "Kargo barkodu basıldı"
        : picklistMap.has(co.orderCode)
          ? "Liste yazdırıldı"
          : "İşlem yapılmadı";
    const insertRes = await db
      .prepare(
        `INSERT OR IGNORE INTO orders_cancellations (tenant_id, order_code, channel_label, customer_name, cancel_stage, cancel_reason, cargo)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(tenantId, co.orderCode, co.channelLabel, co.customerName, stage, liveReason, liveCargo)
      .run()
      .catch(() => null);
    const rowObj = {
      order_code: co.orderCode,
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
    allCancelMap.set(co.orderCode, rowObj);
    if (!insertRes || (insertRes.meta?.changes ?? 0) > 0) {
      activeCancelRows.unshift(rowObj);
    }
  }

  const dhlMarketplaceDesi = resolveDhlMarketplaceDesi(agg.channels);

  // Build pending rows (exclude packed orders)
  const pendingRows: UnifiedOrderRow[] = agg.liveOrders
    .filter((o) => !packedSet.has(o.orderCode))
    .map((o) => {
      const lp = labelMap.get(o.orderCode);
      const pl = picklistMap.get(o.orderCode);
      return {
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
        labelPrintedAt: lp?.printed_at ?? null,
        labelPrintedBy: lp?.printed_by ?? null,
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

  const doneRows: UnifiedOrderRow[] = packedRows.results.map((r) => {
    const lp = labelMap.get(r.order_code);
    const ms = Date.parse(r.packed_at) || 0;
    return {
      orderCode: r.order_code,
      rawOrderCode: r.order_code,
      channelId: "",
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
      trackingNumber: r.tracking_number || r.order_code,
      shipmentPackageId: "",
      isBayi: false,
      isCancelled: false,
      canPrintLabel: true,
      labelBlockedReason: "",
      labelPrinted: Boolean(lp),
      labelPrintedAt: lp?.printed_at ?? null,
      labelPrintedBy: lp?.printed_by ?? null,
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
    return {
      orderCode: r.order_code,
      rawOrderCode: r.order_code,
      channelId: "",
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
      shipmentPackageId: "",
      isBayi: false,
      isCancelled: true,
      canPrintLabel: false,
      labelBlockedReason: "",
      labelPrinted: false,
      labelPrintedAt: null,
      labelPrintedBy: null,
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
    const pendingOrderCodeSet = new Set(pendingRows.map((r) => r.orderCode));
    const pendingAdapterOrders = agg.liveOrders.filter((o) => pendingOrderCodeSet.has(o.orderCode));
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
    const key = `${o.channelId}:${o.orderCode}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const bucket = classifySalesOrderBucket(o.processStatus, o.isCancelled);
    if (bucket === "cancelled") cancelledCount += 1;
    else if (bucket === "shipped") shippedCount += 1;
    else activeCount += 1;

    allRows.push({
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
  const orderCode = (c.req.query("order") || "").trim();
  if (!orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu gerekli." } }, 400);
  }

  const agg = await aggregateLiveOrders(db, tenantId, encryptionKey);
  const order =
    agg.liveOrders.find((o) => o.orderCode === orderCode || o.rawOrderCode === orderCode) ||
    agg.liveCancelled.find((o) => o.orderCode === orderCode || o.rawOrderCode === orderCode);
  if (!order) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Sipariş detayı canlı listede bulunamadı." } }, 404);
  }

  let items = order.items;
  if (items.length === 0 && order.channelProvider === "tsoft_rest") {
    const ch = agg.channels.find((x) => x.id === order.channelId);
    if (ch) {
      items = await fetchTsoftOrderLines(ch, order.rawOrderCode).catch(() => []);
    }
  }

  const detail: OrderDetailResponse = {
    orderCode: order.orderCode,
    channelLabel: order.channelLabel,
    customerName: order.customerName,
    customerSub: order.customerSub,
    cargo: order.cargo,
    trackingNumber: order.trackingNumber,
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

app.get("/internal/cargo-label", async (c) => {
  const { db, encryptionKey } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const orderCode = (c.req.query("order") || "").trim();
  const refresh = c.req.query("refresh") === "1";

  if (!orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu gerekli." } }, 400);
  }

  const agg = await aggregateLiveOrders(db, tenantId, encryptionKey);
  const order = agg.liveOrders.find((o) => o.orderCode === orderCode || o.rawOrderCode === orderCode);
  if (!order) {
    return c.json({ ok: false, error: { code: "NOT_FOUND", message: "Sipariş bulunamadı." } }, 404);
  }

  const printRow = await db
    .prepare(`SELECT printed_by, printed_at FROM orders_label_prints WHERE tenant_id = ? AND order_code = ? LIMIT 1`)
    .bind(tenantId, order.orderCode)
    .first<{ printed_by: string; printed_at: string }>();

  // Check 3-day cache first — only serve official ZPL/PNG labels whose carrier & tracking still match the live order
  if (!refresh) {
    const cached = await db
      .prepare(
        `SELECT source, format, payload, cargo, tracking_number, created_at
         FROM orders_label_cache
         WHERE tenant_id = ? AND order_code = ? LIMIT 1`,
      )
      .bind(tenantId, order.orderCode)
      .first<{
        source: string;
        format: "zpl" | "png" | "fallback";
        payload: string;
        cargo: string;
        tracking_number: string;
        created_at: string;
      }>();

    const carrierMatches = !cached?.cargo || !order.cargo || cached.cargo === order.cargo;
    const hasDistinctLiveTracking =
      Boolean(order.trackingNumber) &&
      order.trackingNumber.toUpperCase() !== order.rawOrderCode.toUpperCase() &&
      order.trackingNumber.toUpperCase() !== order.orderCode.toUpperCase();
    const trackingMatches =
      !hasDistinctLiveTracking ||
      (Boolean(cached?.tracking_number) && cached!.tracking_number.toUpperCase() === order.trackingNumber.toUpperCase()) ||
      (cached?.format === "zpl" && cached.payload.toUpperCase().includes(order.trackingNumber.toUpperCase()));

    if (
      cached &&
      cached.format !== "fallback" &&
      cached.payload &&
      carrierMatches &&
      trackingMatches &&
      Date.now() - Date.parse(cached.created_at) < 3 * 24 * 3600 * 1000
    ) {
      const margin = await getCarrierMargin(db, tenantId, order.cargo || cached.cargo || "default");
      const layout = getCarrierZplLayout(order.cargo || cached.cargo || "", cached.source || "");
      const base: CargoLabelResponse = {
        orderCode: order.orderCode,
        source: `${cached.source} (Önbellek)`,
        format: cached.format,
        ...(cached.format === "zpl" ? { zpl: cached.payload, zplSize: layout.zplSize, zplRotation: layout.zplRotation } : {}),
        ...(cached.format === "png" ? { imageDataUrl: cached.payload } : {}),
        official: true,
        cargo: order.cargo || cached.cargo,
        trackingNumber: cached.tracking_number || order.trackingNumber,
        customerName: order.customerName,
        desi: order.desi,
        margin,
        printedAt: printRow?.printed_at ?? null,
        printedBy: printRow?.printed_by ?? null,
      };
      return c.json({ ok: true, data: base });
    }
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

  // Only cache official ZPL / PNG labels (avoid caching transient fallbacks or pending-branch errors)
  if (official && (zpl || imageDataUrl)) {
    const cachePayload = format === "zpl" ? zpl || "" : imageDataUrl || "";
    await db
      .prepare(
        `INSERT INTO orders_label_cache (tenant_id, order_code, source, format, payload, cargo, tracking_number, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(tenant_id, order_code) DO UPDATE SET
           source = excluded.source,
           format = excluded.format,
           payload = excluded.payload,
           cargo = excluded.cargo,
           tracking_number = excluded.tracking_number,
           created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .bind(tenantId, order.orderCode, source, format, cachePayload, order.cargo, resolvedTracking)
      .run()
      .catch(() => null);
  }

  const response: CargoLabelResponse = {
    orderCode: order.orderCode,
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
    customerName: order.customerName,
    desi: order.desi,
    margin,
    printedAt: printRow?.printed_at ?? null,
    printedBy: printRow?.printed_by ?? null,
  };

  return c.json({ ok: true, data: response });
});

app.post("/internal/cargo-label/mark-printed", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const body = (await c.req.json().catch(() => ({}))) as { orderCode?: string };
  const orderCode = (body.orderCode || "").trim();
  if (!orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu gerekli." } }, 400);
  }
  await db
    .prepare(
      `INSERT INTO orders_label_prints (tenant_id, order_code, printed_by, printed_at)
       VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(tenant_id, order_code) DO UPDATE SET
         printed_by = excluded.printed_by,
         printed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    )
    .bind(tenantId, orderCode, actor)
    .run();
  return c.json({ ok: true, data: { orderCode, printed: true } });
});

app.delete("/internal/cargo-label/mark-printed", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const orderCode = (c.req.query("order") || "").trim();
  if (!orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu gerekli." } }, 400);
  }
  await db
    .prepare(`DELETE FROM orders_label_prints WHERE tenant_id = ? AND order_code = ?`)
    .bind(tenantId, orderCode)
    .run();
  return c.json({ ok: true, data: { orderCode, printed: false } });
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
  const orderCode = (c.req.query("order") || "").trim();
  if (!orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sorgulanacak sipariş kodu gerekli." } }, 400);
  }

  const agg = await aggregateLiveOrders(db, tenantId, encryptionKey);
  const order = agg.liveOrders.find(
    (o) =>
      o.orderCode.toLowerCase() === orderCode.toLowerCase() ||
      o.rawOrderCode.toLowerCase() === orderCode.toLowerCase(),
  );

  if (!order) {
    return c.json(
      { ok: false, error: { code: "NOT_FOUND", message: `"${orderCode}" aktif bekleyen siparişlerde bulunamadı.` } },
      404,
    );
  }

  const channel = agg.channels.find((ch) => ch.id === order.channelId);
  const steps: CargoQueryStep[] = [
    {
      title: "Sipariş Kanal Eşleşmesi",
      method: "INTERNAL",
      url: `channel://${order.channelProvider}/${order.channelId}`,
      status: 200,
      ok: true,
      durationMs: 1,
      requestPreview: `orderCode=${order.orderCode}`,
      responsePreview: JSON.stringify(
        {
          channelLabel: order.channelLabel,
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
    orderCode: order.orderCode,
    channelLabel: order.channelLabel,
    trackingNumber: order.trackingNumber,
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
    db.prepare(`SELECT order_code FROM orders_packing WHERE tenant_id = ?`).bind(tenantId).all<{ order_code: string }>(),
    db.prepare(`SELECT order_code FROM orders_label_prints WHERE tenant_id = ?`).bind(tenantId).all<{ order_code: string }>(),
    db.prepare(`SELECT order_code FROM orders_picklist_prints WHERE tenant_id = ?`).bind(tenantId).all<{ order_code: string }>(),
  ]);

  const packedSet = new Set(packedRows.results.map((r) => r.order_code));
  const labelSet = new Set(labelRows.results.map((r) => r.order_code));
  const pickSet = new Set(pickRows.results.map((r) => r.order_code));

  const targetOrders = agg.liveOrders.filter((o) => {
    if (packedSet.has(o.orderCode)) return false;
    if (scope === "bayi") {
      return o.isBayi && (includeAll || !pickSet.has(o.orderCode));
    }
    return !o.isBayi && (includeAll || (!pickSet.has(o.orderCode) && !labelSet.has(o.orderCode)));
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
  const data = scope === "bayi" ? buildBayiPicklist(enriched) : buildNormalPicklist(enriched);
  return c.json({ ok: true, data });
});

app.post("/internal/picklist/mark-printed", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const body = (await c.req.json().catch(() => ({}))) as { orderCodes?: string[]; scope?: "normal" | "bayi" };
  const codes = Array.isArray(body.orderCodes) ? body.orderCodes.filter((x) => typeof x === "string" && x.trim()) : [];
  const scope = body.scope === "bayi" ? "bayi" : "normal";

  if (codes.length > 0) {
    await db.batch(
      codes.map((code) =>
        db
          .prepare(
            `INSERT INTO orders_picklist_prints (tenant_id, order_code, scope, printed_by, printed_at)
             VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT(tenant_id, order_code) DO UPDATE SET
               scope = excluded.scope,
               printed_by = excluded.printed_by,
               printed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
          )
          .bind(tenantId, code.trim(), scope, actor),
      ),
    );
  }
  return c.json({ ok: true, data: { markedCount: codes.length } });
});

app.delete("/internal/picklist/mark-printed", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const orderCode = (c.req.query("order") || "").trim();
  if (!orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu gerekli." } }, 400);
  }
  await db
    .prepare(`DELETE FROM orders_picklist_prints WHERE tenant_id = ? AND order_code = ?`)
    .bind(tenantId, orderCode)
    .run();
  return c.json({ ok: true, data: { orderCode, printed: false } });
});

app.post("/internal/picklist/recalc", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  // Reset picklist print flags for non-bayi orders that have NOT had their cargo label printed yet
  const res = await db
    .prepare(
      `DELETE FROM orders_picklist_prints
       WHERE tenant_id = ?
         AND scope = 'normal'
         AND order_code NOT IN (SELECT order_code FROM orders_label_prints WHERE tenant_id = ?)`,
    )
    .bind(tenantId, tenantId)
    .run();
  return c.json({ ok: true, data: { resetCount: res.meta.changes ?? 0 } });
});

// ---------- CANCELLATIONS ACK & DELETE ----------

app.post("/internal/cancellations/ack", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const body = (await c.req.json().catch(() => ({}))) as { orderCode?: string };
  const orderCode = (body.orderCode || "").trim();
  if (!orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu gerekli." } }, 400);
  }
  await db
    .prepare(
      `UPDATE orders_cancellations
       SET acknowledged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), acknowledged_by = ?
       WHERE tenant_id = ? AND order_code = ?`,
    )
    .bind(actor, tenantId, orderCode)
    .run();
  return c.json({ ok: true, data: { orderCode, acknowledged: true, acknowledgedBy: actor } });
});

app.post("/internal/cancellations/delete", async (c) => {
  const { db } = requireEnv(c);
  await ensureOrdersHubSchema(db);
  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => ({}))) as { orderCode?: string; all?: boolean };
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
  const orderCode = (body.orderCode || "").trim();
  if (!orderCode) {
    return c.json({ ok: false, error: { code: "BAD_REQUEST", message: "Sipariş kodu gerekli." } }, 400);
  }
  await db
    .prepare(
      `UPDATE orders_cancellations
       SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tenant_id = ? AND order_code = ?`,
    )
    .bind(tenantId, orderCode)
    .run();
  return c.json({ ok: true, data: { orderCode, deleted: true } });
});

export default app;
