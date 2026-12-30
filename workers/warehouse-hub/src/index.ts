import { Hono, type Context, type Next } from "hono";
import {
  WarehouseLookupQuerySchema,
  WarehousePackCompleteRequestSchema,
  WarehouseScanErrorRequestSchema,
  WarehouseTsoftRetryRequestSchema,
  type OrdersReportCounts,
  type WarehouseHealthResponse,
  type WarehouseLookupResponse,
  type WarehouseOverviewResponse,
  type WarehousePackCompleteResponse,
  type WarehouseScanErrorResponse,
  type WarehouseTsoftRetryResponse,
} from "@omni-commerce/shared-contracts";
import { verifyUpstreamLookupIntegrity } from "./lookup.js";

export interface WarehouseHubBindings {
  readonly ENVIRONMENT?: string;
  readonly ORDERS_HUB?: Fetcher;
}

interface WarehouseHubVariables {
  tenantId: string;
  actor: string;
  role: string;
  correlationId: string;
}

interface OrdersHubApiEnvelope<T> {
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly retryable?: boolean;
  };
}

interface OrdersHubHealthData {
  readonly service?: string;
  readonly environment?: string;
  readonly hasDb?: boolean;
  readonly hasEncryptionKey?: boolean;
}

interface OrdersHubWarehouseOverviewData {
  readonly counts: OrdersReportCounts;
  readonly channels: readonly string[];
  readonly carriers: readonly string[];
  readonly warnings: readonly string[];
  readonly fetchedAt: string;
}

export const app = new Hono<{ Bindings: WarehouseHubBindings; Variables: WarehouseHubVariables }>();

app.use("/internal/*", async (c: Context<{ Bindings: WarehouseHubBindings; Variables: WarehouseHubVariables }>, next: Next) => {
  if (c.req.path === "/internal/health") {
    await next();
    return;
  }
  if (c.req.header("x-internal-gateway") !== "omni-api-gateway") {
    return c.json(
      { ok: false, error: { code: "FORBIDDEN", message: "Yetkisiz dahili erişim.", retryable: false } },
      403,
    );
  }
  const tenantId = c.req.header("x-internal-tenant-id")?.trim();
  if (!tenantId) {
    return c.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "Kiracı bilgisi eksik.", retryable: false } },
      400,
    );
  }
  c.set("tenantId", tenantId);
  c.set("actor", c.req.header("x-internal-actor")?.trim() || "system");
  c.set("role", c.req.header("x-internal-role")?.trim() || "staff");
  c.set("correlationId", c.req.header("x-correlation-id")?.trim() || crypto.randomUUID());
  await next();
  return;
});

function buildOrdersHubHeaders(
  c: Context<{ Bindings: WarehouseHubBindings; Variables: WarehouseHubVariables }>,
  jsonContent = false,
): Headers {
  const headers = new Headers();
  headers.set("x-internal-gateway", "omni-warehouse-hub");
  headers.set("x-internal-tenant-id", c.get("tenantId"));
  headers.set("x-internal-actor", c.get("actor"));
  headers.set("x-internal-role", c.get("role"));
  headers.set("x-correlation-id", c.get("correlationId"));
  if (jsonContent) {
    headers.set("content-type", "application/json; charset=utf-8");
  }
  return headers;
}

async function checkOrdersHubHealth(ordersHub: Fetcher | undefined): Promise<{
  readonly connected: boolean;
  readonly status: string;
}> {
  if (!ordersHub) {
    return { connected: false, status: "ORDERS_HUB_UNBOUND" };
  }
  try {
    const res = await ordersHub.fetch("https://orders-hub.internal/internal/health", { method: "GET" });
    if (!res.ok) {
      return { connected: false, status: `HTTP_${res.status}` };
    }
    const body = (await res.json().catch(() => null)) as OrdersHubApiEnvelope<OrdersHubHealthData> | null;
    if (!body?.ok || !body.data) {
      return { connected: false, status: body?.error?.code || "UNHEALTHY" };
    }
    if (body.data.service !== "omni-commerce-orders-hub") {
      return { connected: false, status: "ORDERS_HUB_INVALID_SERVICE" };
    }
    if (body.data.hasDb !== true) {
      return { connected: false, status: "ORDERS_HUB_MISSING_DB" };
    }
    if (body.data.hasEncryptionKey !== true) {
      return { connected: false, status: "ORDERS_HUB_MISSING_ENCRYPTION_KEY" };
    }
    return { connected: true, status: "connected" };
  } catch {
    return { connected: false, status: "UNREACHABLE" };
  }
}

async function buildHealthPayload(env: WarehouseHubBindings): Promise<WarehouseHealthResponse> {
  const ordersHealth = await checkOrdersHubHealth(env.ORDERS_HUB);
  return {
    service: "omni-commerce-warehouse-hub",
    status: ordersHealth.connected ? "healthy" : "degraded",
    environment: env.ENVIRONMENT || "development",
    phase: "phase_2_packing",
    ordersHubConnected: ordersHealth.connected,
    ordersHubStatus: ordersHealth.status,
    readOnlyMode: false,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Health check for warehouse-hub and its Service Binding to orders-hub.
 */
app.get("/internal/health", async (c) => {
  const payload = await buildHealthPayload(c.env);
  return c.json({ ok: true, data: payload }, 200, { "Cache-Control": "no-store" });
});

/**
 * Warehouse Overview:
 * Aggregates connection health + authoritative counters via orders-hub /internal/warehouse-overview.
 * Returns clean 503 if orders-hub is unbound or unreachable.
 */
app.get("/internal/overview", async (c) => {
  const ordersHub = c.env.ORDERS_HUB;
  if (!ordersHub) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ORDERS_HUB_UNBOUND",
          message: "Sipariş servisi (orders-hub) bağlantısı yapılandırılmamış.",
          retryable: true,
        },
      },
      503,
      { "Cache-Control": "no-store" },
    );
  }

  const forceRefresh = c.req.query("refresh") === "1";
  const params = new URLSearchParams();
  if (forceRefresh) params.set("refresh", "1");
  const targetUrl = `https://orders-hub.internal/internal/warehouse-overview${params.toString() ? `?${params.toString()}` : ""}`;

  let health: WarehouseHealthResponse;
  let upstream: Response;
  try {
    [health, upstream] = await Promise.all([
      buildHealthPayload(c.env),
      ordersHub.fetch(targetUrl, {
        method: "GET",
        headers: buildOrdersHubHeaders(c),
      }),
    ]);
  } catch {
    return c.json(
      {
        ok: false,
        error: {
          code: "ORDERS_HUB_UNREACHABLE",
          message: "Sipariş servisine (orders-hub) ulaşılamadığı için depo özeti alınamadı.",
          retryable: true,
        },
      },
      503,
      { "Cache-Control": "no-store" },
    );
  }

  const body = (await upstream.json().catch(() => null)) as OrdersHubApiEnvelope<OrdersHubWarehouseOverviewData> | null;
  if (!upstream.ok || !body?.ok || !body.data) {
    const status = (upstream.status >= 400 ? upstream.status : 502) as 400 | 403 | 404 | 409 | 502 | 503;
    return c.json(
      {
        ok: false,
        error: {
          code: body?.error?.code || "ORDERS_HUB_ERROR",
          message: body?.error?.message || "Depo özeti alınamadı.",
          retryable: status >= 500,
        },
      },
      status,
      { "Cache-Control": "no-store" },
    );
  }

  const payload: WarehouseOverviewResponse = {
    health,
    counts: body.data.counts,
    channels: body.data.channels,
    carriers: body.data.carriers,
    warnings: body.data.warnings,
    fetchedAt: body.data.fetchedAt,
  };
  return c.json({ ok: true, data: payload }, 200, { "Cache-Control": "no-store" });
});

/**
 * Barcode / Package Lookup:
 * Delegates to authoritative orders-hub /internal/warehouse-lookup endpoint and verifies tenant integrity.
 */
app.get("/internal/lookup", async (c) => {
  const parsed = WarehouseLookupQuerySchema.safeParse({
    code: c.req.query("code") ?? "",
    channelId: c.req.query("channelId") ?? undefined,
    forceRefresh: c.req.query("refresh") === "1",
  });

  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: parsed.error.issues[0]?.message || "Geçersiz barkod veya sorgu parametresi.",
          retryable: false,
        },
      },
      400,
      { "Cache-Control": "no-store" },
    );
  }

  const ordersHub = c.env.ORDERS_HUB;
  if (!ordersHub) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ORDERS_HUB_UNBOUND",
          message: "Sipariş servisi (orders-hub) bağlantısı yapılandırılmamış.",
          retryable: true,
        },
      },
      503,
      { "Cache-Control": "no-store" },
    );
  }

  const { code, channelId, forceRefresh } = parsed.data;
  const tenantId = c.get("tenantId");
  const params = new URLSearchParams({ code });
  if (channelId) params.set("channelId", channelId);
  if (forceRefresh) params.set("refresh", "1");

  let upstream: Response;
  try {
    upstream = await ordersHub.fetch(`https://orders-hub.internal/internal/warehouse-lookup?${params.toString()}`, {
      method: "GET",
      headers: buildOrdersHubHeaders(c),
    });
  } catch {
    return c.json(
      {
        ok: false,
        error: {
          code: "ORDERS_HUB_UNREACHABLE",
          message: "Sipariş servisine ulaşılamadığı için paket doğrulanamadı.",
          retryable: true,
        },
      },
      503,
      { "Cache-Control": "no-store" },
    );
  }

  const body = (await upstream.json().catch(() => null)) as OrdersHubApiEnvelope<WarehouseLookupResponse> | null;
  if (!body) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ORDERS_HUB_INVALID_RESPONSE",
          message: "Sipariş servisinden geçersiz yanıt alındı.",
          retryable: true,
        },
      },
      502,
      { "Cache-Control": "no-store" },
    );
  }

  if (body.data) {
    const integrity = verifyUpstreamLookupIntegrity(tenantId, code, body.data);
    if (!integrity.ok) {
      return c.json(
        {
          ok: false,
          error: {
            code: "UPSTREAM_INTEGRITY_ERROR",
            message: integrity.message,
            retryable: false,
          },
        },
        502,
        { "Cache-Control": "no-store" },
      );
    }
  }

  if (upstream.status === 200 && body.ok && body.data) {
    return c.json({ ok: true, data: body.data }, 200, { "Cache-Control": "no-store" });
  }

  if ((upstream.status === 404 || upstream.status === 409) && body.error) {
    return c.json(
      {
        ok: false,
        error: {
          code: body.error.code || (upstream.status === 409 ? "AMBIGUOUS_ORDER_PACKAGE" : "PACKAGE_NOT_FOUND"),
          message: body.error.message || "Paket doğrulanamadı.",
          retryable: false,
        },
        ...(body.data ? { data: body.data } : {}),
      },
      upstream.status,
      { "Cache-Control": "no-store" },
    );
  }

  const errStatus = (upstream.status >= 400 ? upstream.status : 502) as 400 | 403 | 404 | 409 | 500 | 502 | 503;
  return c.json(
    {
      ok: false,
      error: {
        code: body.error?.code || "ORDERS_HUB_ERROR",
        message: body.error?.message || "Paket durumu veya ürün içeriği doğrulanamadı.",
        retryable: errStatus >= 500,
      },
    },
    errStatus,
    { "Cache-Control": "no-store" },
  );
});

async function forwardWarehousePost<TRes>(
  c: Context<{ Bindings: WarehouseHubBindings; Variables: WarehouseHubVariables }>,
  ordersHubPath: string,
  payload: unknown,
): Promise<Response> {
  const ordersHub = c.env.ORDERS_HUB;
  if (!ordersHub) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ORDERS_HUB_UNBOUND",
          message: "Sipariş servisi (orders-hub) bağlantısı yapılandırılmamış.",
          retryable: true,
        },
      },
      503,
      { "Cache-Control": "no-store" },
    );
  }

  let upstream: Response;
  try {
    upstream = await ordersHub.fetch(`https://orders-hub.internal${ordersHubPath}`, {
      method: "POST",
      headers: buildOrdersHubHeaders(c, true),
      body: JSON.stringify(payload),
    });
  } catch {
    return c.json(
      {
        ok: false,
        error: {
          code: "ORDERS_HUB_UNREACHABLE",
          message: "Sipariş servisine (orders-hub) ulaşılamadı.",
          retryable: true,
        },
      },
      503,
      { "Cache-Control": "no-store" },
    );
  }

  const body = (await upstream.json().catch(() => null)) as OrdersHubApiEnvelope<TRes> | null;
  if (!body) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ORDERS_HUB_INVALID_RESPONSE",
          message: "Sipariş servisinden geçersiz yanıt alındı.",
          retryable: true,
        },
      },
      502,
      { "Cache-Control": "no-store" },
    );
  }

  const status = (upstream.status >= 200 && upstream.status < 600 ? upstream.status : 502) as
    | 200
    | 400
    | 403
    | 404
    | 409
    | 422
    | 500
    | 502
    | 503;
  return c.json(body, status, { "Cache-Control": "no-store" });
}

/**
 * Phase 2 Packing Completion:
 * Validates payload with Zod and forwards to orders-hub /internal/warehouse-pack-complete.
 * Tenant and actor always come from verified gateway headers (never body).
 */
app.post("/internal/pack-complete", async (c) => {
  const raw = await c.req.json().catch(() => null);
  const parsed = WarehousePackCompleteRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: parsed.error.issues[0]?.message || "Geçersiz paketleme tamamlama isteği.",
          retryable: false,
        },
      },
      400,
      { "Cache-Control": "no-store" },
    );
  }
  return forwardWarehousePost<WarehousePackCompleteResponse>(c, "/internal/warehouse-pack-complete", parsed.data);
});

/**
 * Phase 2 Scan Error Logging:
 * Records wrong_product or extra_quantity scan errors in orders_scan_errors (KVKK-safe, no PII).
 */
app.post("/internal/scan-error", async (c) => {
  const raw = await c.req.json().catch(() => null);
  const parsed = WarehouseScanErrorRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: parsed.error.issues[0]?.message || "Geçersiz hatalı okutma kaydı isteği.",
          retryable: false,
        },
      },
      400,
      { "Cache-Control": "no-store" },
    );
  }
  return forwardWarehousePost<WarehouseScanErrorResponse>(c, "/internal/warehouse-scan-error", parsed.data);
});

/**
 * Phase 2 T-Soft Status Retry:
 * Retries T-Soft v3 status update ONLY for an already-packed package.
 */
app.post("/internal/tsoft-retry", async (c) => {
  const raw = await c.req.json().catch(() => null);
  const parsed = WarehouseTsoftRetryRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: parsed.error.issues[0]?.message || "Geçersiz T-Soft yeniden deneme isteği.",
          retryable: false,
        },
      },
      400,
      { "Cache-Control": "no-store" },
    );
  }
  return forwardWarehousePost<WarehouseTsoftRetryResponse>(c, "/internal/warehouse-tsoft-retry", parsed.data);
});

/**
 * Block any other mutating or unknown routes on warehouse-hub.
 */
app.all("/internal/*", (c) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    return c.json(
      {
        ok: false,
        error: {
          code: "METHOD_NOT_ALLOWED",
          message: "Bu depo uç noktası için yazma işlemi desteklenmiyor.",
          retryable: false,
        },
      },
      405,
      { "Cache-Control": "no-store" },
    );
  }
  return c.json(
    {
      ok: false,
      error: { code: "NOT_FOUND", message: "Depo uç noktası bulunamadı.", retryable: false },
    },
    404,
    { "Cache-Control": "no-store" },
  );
});

export default app;
