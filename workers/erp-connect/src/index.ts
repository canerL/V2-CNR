import { Hono, type Context, type Next } from "hono";
import {
  FetchLastMovementsInputSchema,
  SaveCatalogCategoryInputSchema,
  SaveCatalogModelInputSchema,
  SaveErpConnectionInputSchema,
  type CatalogCategoryNode,
  type CatalogFilterItem,
  type CatalogImageItem,
  type CatalogModelOverride,
  type ConnectOverviewStats,
  type ErpConnectionSummary,
  type ErpGroupedModelRow,
  type ErpModelVariantRow,
  type ErpSkuStateRow,
  type ErpSyncErrorRow,
  type ErpSyncLogRow,
  type MarketplaceToggleActiveResponse,
  type VariantLastMovementInfo,
} from "@omni-commerce/shared-contracts";
import { createMaskedLogger, createTsoftRestTokenContext, decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";
import {
  discoverWsdlSchema,
  fetchKorgunLastMovementsByProduct,
  type KorgunConnectionSecrets,
} from "./adapters/korgun-soap.js";
import {
  ensureLastMovementColumns,
  runErpConnectionSync,
  type ErpConnectionDbRow,
  type StoredConnectionConfig,
} from "./delta-engine.js";
import {
  ensureMarketplaceActiveColumn,
  getMarketplaceToggleSetting,
  pushMarketplaceActiveToggle,
  setMarketplaceToggleSetting,
  type MarketplaceSkuInput,
} from "./marketplace-sync.js";
import { autoCreateMissingDraftProducts, clearPendingOutbox, drainOutboxToStorefronts } from "./outbox-drainer.js";
import { storefrontRoutes } from "./storefront-routes.js";
import { tsoftV1FetchSubProductMovements } from "./tsoft-v1.js";

export interface ErpConnectBindings {
  readonly ENVIRONMENT?: string;
  readonly ENCRYPTION_KEY?: string;
  readonly DB?: D1Database;
  readonly AI?: {
    run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
  };
}

interface InternalContextVars {
  tenantId: string;
  actor: string;
  correlationId: string;
}

const app = new Hono<{ Bindings: ErpConnectBindings; Variables: InternalContextVars }>();

/**
 * Strictly internal service guard: rejects direct public internet traffic.
 * Only requests forwarded by api-gateway over Cloudflare Service Binding are accepted.
 */
async function requireInternalGateway(
  c: Context<{ Bindings: ErpConnectBindings; Variables: InternalContextVars }>,
  next: Next,
): Promise<Response | void> {
  const gatewayTag = c.req.header("x-internal-gateway");
  const tenantId = c.req.header("x-internal-tenant-id");
  const actor = c.req.header("x-internal-actor") ?? "system";
  const correlationId = c.req.header("x-correlation-id") ?? crypto.randomUUID();

  if (gatewayTag !== "omni-api-gateway" || !tenantId) {
    return c.json(
      { ok: false, error: { code: "FORBIDDEN", message: "Direct access is disabled.", retryable: false } },
      403,
    );
  }

  c.set("tenantId", tenantId);
  c.set("actor", actor);
  c.set("correlationId", correlationId);
  await next();
}

function maskEndpointUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const pathTail = parsed.pathname.split("/").filter(Boolean).pop() ?? "";
    return `${parsed.protocol}//${parsed.host}/.../${pathTail}`;
  } catch {
    return "Yapılandırılmış SOAP adresi";
  }
}

async function toConnectionSummary(
  row: ErpConnectionDbRow,
  encryptionKey: string | undefined,
): Promise<ErpConnectionSummary> {
  const config = JSON.parse(row.config_json) as StoredConnectionConfig;
  let endpointMasked = "Şifreli ERP adresi";
  let hasCfAccessSecret = false;

  if (encryptionKey) {
    try {
      const decrypted = await decryptAesGcm(row.encrypted_secrets, row.encryption_iv, encryptionKey);
      const secrets = JSON.parse(decrypted) as KorgunConnectionSecrets;
      endpointMasked = maskEndpointUrl(secrets.endpointUrl);
      hasCfAccessSecret = Boolean(secrets.cfAccessClientId && secrets.cfAccessClientSecret);
    } catch {
      endpointMasked = "Şifre çözülemedi (ENCRYPTION_KEY kontrol edin)";
    }
  }

  return {
    id: row.id,
    tenantId: row.tenant_id,
    label: row.label,
    ...(row.account_code ? { accountCode: row.account_code } : {}),
    providerCode: row.provider_code,
    endpointMasked,
    soapNamespace: config.soapNamespace,
    hasCfAccessSecret,
    locations: config.locations,
    stockOperation: config.stockOperation,
    catalogOperation: config.catalogOperation,
    priceFieldMapping: config.priceFieldMapping,
    currency: config.currency,
    defaultVatRateBps: config.defaultVatRateBps,
    zeroStockMinCatalogCount: config.zeroStockMinCatalogCount,
    protectZeroPrice: config.protectZeroPrice,
    isEnabled: row.is_enabled === 1,
    autoSyncEnabled: row.auto_sync_enabled === 1,
    syncIntervalMinutes: config.syncIntervalMinutes,
    ...(row.last_sync_at ? { lastSyncAt: row.last_sync_at } : {}),
    ...(row.last_sync_status ? { lastSyncStatus: row.last_sync_status } : {}),
    ...(row.last_sync_message ? { lastSyncMessage: row.last_sync_message } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

app.get("/health", (c) => {
  return c.json({
    ok: true,
    service: "erp-connect",
    timestampIso: new Date().toISOString(),
  });
});

app.use("/internal/*", requireInternalGateway);

/**
 * Overview KPIs for a tenant (optionally filtered to a specific connectionId).
 */
app.get("/internal/overview", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const requestedConnId = c.req.query("connectionId")?.trim() || undefined;

  const connRows = await c.env.DB.prepare(
    `SELECT id FROM erp_connections WHERE tenant_id = ? ORDER BY created_at ASC`,
  )
    .bind(tenantId)
    .all<{ id: string }>();

  const activeConnectionId = requestedConnId ?? connRows.results[0]?.id;

  if (!activeConnectionId) {
    const emptyStats: ConnectOverviewStats = {
      connectionCount: 0,
      totalSkus: 0,
      inStockSkus: 0,
      outOfStockSkus: 0,
      totalStockQuantity: 0,
      pendingOutboxCount: 0,
      recentErrorCount: 0,
    };
    return c.json({ ok: true, data: emptyStats });
  }

  const skuStats = await c.env.DB.prepare(
    `SELECT
       COUNT(*) AS total_skus,
       SUM(CASE WHEN stock_quantity > 0 THEN 1 ELSE 0 END) AS in_stock_skus,
       SUM(CASE WHEN stock_quantity <= 0 THEN 1 ELSE 0 END) AS out_of_stock_skus,
       COALESCE(SUM(stock_quantity), 0) AS total_qty
     FROM erp_sku_state
     WHERE tenant_id = ? AND connection_id = ?`,
  )
    .bind(tenantId, activeConnectionId)
    .first<{
      total_skus: number;
      in_stock_skus: number | null;
      out_of_stock_skus: number | null;
      total_qty: number | null;
    }>();

  const outboxRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM erp_sync_outbox WHERE tenant_id = ? AND connection_id = ? AND status = 'pending'`,
  )
    .bind(tenantId, activeConnectionId)
    .first<{ cnt: number }>();

  const errorRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM erp_sync_errors WHERE tenant_id = ? AND connection_id = ?`,
  )
    .bind(tenantId, activeConnectionId)
    .first<{ cnt: number }>();

  const lastLogRow = await c.env.DB.prepare(
    `SELECT id, connection_id, trigger_source, status, fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
     FROM erp_sync_logs
     WHERE tenant_id = ? AND connection_id = ?
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(tenantId, activeConnectionId)
    .first<{
      id: string;
      connection_id: string;
      trigger_source: ErpSyncLogRow["triggerSource"];
      status: "success" | "partial" | "skipped" | "error";
      fetched_rows: number;
      changed_rows: number;
      zeroed_rows: number;
      error_count: number;
      duration_ms: number;
      message: string;
      created_at: string;
    }>();

  const stats: ConnectOverviewStats = {
    connectionCount: connRows.results.length,
    activeConnectionId,
    totalSkus: skuStats?.total_skus ?? 0,
    inStockSkus: skuStats?.in_stock_skus ?? 0,
    outOfStockSkus: skuStats?.out_of_stock_skus ?? 0,
    totalStockQuantity: skuStats?.total_qty ?? 0,
    pendingOutboxCount: outboxRow?.cnt ?? 0,
    recentErrorCount: errorRow?.cnt ?? 0,
    ...(lastLogRow
      ? {
          lastSync: {
            id: lastLogRow.id,
            connectionId: lastLogRow.connection_id,
            triggerSource: lastLogRow.trigger_source,
            status: lastLogRow.status,
            fetchedRows: lastLogRow.fetched_rows,
            changedRows: lastLogRow.changed_rows,
            zeroedRows: lastLogRow.zeroed_rows,
            errorCount: lastLogRow.error_count,
            durationMs: lastLogRow.duration_ms,
            message: lastLogRow.message,
            createdAt: lastLogRow.created_at,
          },
        }
      : {}),
  };

  return c.json({ ok: true, data: stats });
});

/**
 * List all ERP / account connections for the authenticated tenant.
 */
app.get("/internal/connections", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const rows = await c.env.DB.prepare(
    `SELECT * FROM erp_connections WHERE tenant_id = ? ORDER BY created_at ASC`,
  )
    .bind(tenantId)
    .all<ErpConnectionDbRow>();

  const connections: ErpConnectionSummary[] = [];
  for (const row of rows.results) {
    connections.push(await toConnectionSummary(row, c.env.ENCRYPTION_KEY));
  }

  return c.json({ ok: true, data: { connections } });
});

/**
 * Create or update an ERP / account connection with AES-256-GCM encrypted secrets.
 */
app.post("/internal/connections", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      {
        ok: false,
        error: {
          code: "SERVER_MISCONFIGURED",
          message: "erp-connect worker üzerinde DB veya ENCRYPTION_KEY tanımlı değil.",
          retryable: true,
        },
      },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = SaveErpConnectionInputSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "INVALID_CONNECTION_INPUT",
          message: "ERP bağlantı adı ve geçerli SOAP URL zorunludur.",
          retryable: false,
        },
      },
      422,
    );
  }

  const input = parsed.data;
  const nowIso = new Date().toISOString();
  const connectionId = input.id ?? crypto.randomUUID();

  // If updating and CF Access secret is left empty, preserve previous secret if it exists
  let cfAccessClientId = input.cfAccessClientId?.trim() || undefined;
  let cfAccessClientSecret = input.cfAccessClientSecret?.trim() || undefined;

  if (input.id) {
    const existing = await c.env.DB.prepare(
      `SELECT encrypted_secrets, encryption_iv FROM erp_connections WHERE id = ? AND tenant_id = ? LIMIT 1`,
    )
      .bind(input.id, tenantId)
      .first<{ encrypted_secrets: string; encryption_iv: string }>();

    if (existing && (!cfAccessClientSecret || !cfAccessClientId)) {
      try {
        const prevPlain = await decryptAesGcm(
          existing.encrypted_secrets,
          existing.encryption_iv,
          c.env.ENCRYPTION_KEY,
        );
        const prevSecrets = JSON.parse(prevPlain) as KorgunConnectionSecrets;
        cfAccessClientId = cfAccessClientId ?? prevSecrets.cfAccessClientId;
        cfAccessClientSecret = cfAccessClientSecret ?? prevSecrets.cfAccessClientSecret;
      } catch {
        // Proceed with newly provided values
      }
    }
  }

  const secretsPayload: KorgunConnectionSecrets = {
    endpointUrl: input.endpointUrl.trim(),
    ...(cfAccessClientId ? { cfAccessClientId } : {}),
    ...(cfAccessClientSecret ? { cfAccessClientSecret } : {}),
  };

  const encrypted = await encryptAesGcm(JSON.stringify(secretsPayload), c.env.ENCRYPTION_KEY);

  const seenLocs = new Set<string>();
  const normalizedLocations = input.locations
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false;
      const key = l.toUpperCase();
      if (seenLocs.has(key)) return false;
      seenLocs.add(key);
      return true;
    });

  const config: StoredConnectionConfig = {
    soapNamespace: input.soapNamespace.trim(),
    locations: normalizedLocations,
    stockOperation: input.stockOperation.trim(),
    catalogOperation: input.catalogOperation.trim(),
    priceFieldMapping: input.priceFieldMapping,
    currency: input.currency,
    defaultVatRateBps: input.defaultVatRateBps,
    zeroStockMinCatalogCount: input.zeroStockMinCatalogCount,
    protectZeroPrice: input.protectZeroPrice,
    syncIntervalMinutes: input.syncIntervalMinutes,
  };

  await c.env.DB.prepare(
    `INSERT INTO erp_connections (
       id, tenant_id, label, account_code, provider_code,
       encrypted_secrets, encryption_iv, config_json,
       is_enabled, auto_sync_enabled, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       label = excluded.label,
       account_code = excluded.account_code,
       provider_code = excluded.provider_code,
       encrypted_secrets = excluded.encrypted_secrets,
       encryption_iv = excluded.encryption_iv,
       config_json = excluded.config_json,
       auto_sync_enabled = excluded.auto_sync_enabled,
       updated_at = excluded.updated_at
     WHERE erp_connections.tenant_id = excluded.tenant_id`,
  )
    .bind(
      connectionId,
      tenantId,
      input.label.trim(),
      input.accountCode?.trim() || null,
      input.providerCode,
      encrypted.ciphertextBase64Url,
      encrypted.ivBase64Url,
      JSON.stringify(config),
      input.autoSyncEnabled ? 1 : 0,
      nowIso,
      nowIso,
    )
    .run();

  // Invalidate cached WSDL schema when connection config changes
  await c.env.DB.prepare(
    `DELETE FROM erp_runtime_kv WHERE tenant_id = ? AND connection_id = ? AND kv_key = 'wsdl_param_map'`,
  )
    .bind(tenantId, connectionId)
    .run();

  const saved = await c.env.DB.prepare(
    `SELECT * FROM erp_connections WHERE id = ? AND tenant_id = ? LIMIT 1`,
  )
    .bind(connectionId, tenantId)
    .first<ErpConnectionDbRow>();

  if (!saved) {
    return c.json(
      { ok: false, error: { code: "SAVE_FAILED", message: "ERP bağlantısı kaydedilemedi.", retryable: true } },
      500,
    );
  }

  return c.json({ ok: true, data: { connection: await toConnectionSummary(saved, c.env.ENCRYPTION_KEY) } }, 201);
});

/**
 * Delete an ERP connection and its isolated SKU/log state for the tenant.
 */
app.delete("/internal/connections/:id", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.param("id");

  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM erp_sku_state WHERE tenant_id = ? AND connection_id = ?`).bind(tenantId, connectionId),
    c.env.DB.prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = ? AND connection_id = ?`).bind(tenantId, connectionId),
    c.env.DB.prepare(`DELETE FROM erp_sync_logs WHERE tenant_id = ? AND connection_id = ?`).bind(tenantId, connectionId),
    c.env.DB.prepare(`DELETE FROM erp_sync_errors WHERE tenant_id = ? AND connection_id = ?`).bind(tenantId, connectionId),
    c.env.DB.prepare(`DELETE FROM erp_runtime_kv WHERE tenant_id = ? AND connection_id = ?`).bind(tenantId, connectionId),
    c.env.DB.prepare(`DELETE FROM erp_connections WHERE id = ? AND tenant_id = ?`).bind(connectionId, tenantId),
  ]);

  return c.json({ ok: true, data: { deletedConnectionId: connectionId } });
});

/**
 * Live WSDL connection test for a saved ERP connection.
 */
app.post("/internal/connections/:id/test", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "SERVER_MISCONFIGURED", message: "DB veya ENCRYPTION_KEY eksik.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.param("id");
  const conn = await c.env.DB.prepare(
    `SELECT * FROM erp_connections WHERE id = ? AND tenant_id = ? LIMIT 1`,
  )
    .bind(connectionId, tenantId)
    .first<ErpConnectionDbRow>();

  if (!conn) {
    return c.json(
      { ok: false, error: { code: "NOT_FOUND", message: "ERP bağlantısı bulunamadı.", retryable: false } },
      404,
    );
  }

  try {
    const plain = await decryptAesGcm(conn.encrypted_secrets, conn.encryption_iv, c.env.ENCRYPTION_KEY);
    const secrets = JSON.parse(plain) as KorgunConnectionSecrets;
    const config = JSON.parse(conn.config_json) as StoredConnectionConfig;
    const wsdl = await discoverWsdlSchema(secrets);

    const hasStockOp = wsdl.operations.includes(config.stockOperation);
    return c.json({
      ok: true,
      data: {
        reachable: true,
        operationCount: wsdl.operations.length,
        hasStockOperation: hasStockOp,
        sampleOperations: wsdl.operations.slice(0, 10),
        message: hasStockOp
          ? `Bağlantı başarılı (${wsdl.operations.length} SOAP metodu bulundu, '${config.stockOperation}' doğrulandı).`
          : `WSDL erişildi (${wsdl.operations.length} metot), ancak '${config.stockOperation}' listede görünmüyor.`,
      },
    });
  } catch (err) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ERP_TEST_FAILED",
          message: err instanceof Error ? err.message : "ERP bağlantı testi başarısız.",
          retryable: true,
        },
      },
      502,
    );
  }
});

/**
 * Trigger an immediate manual sync for a saved ERP connection.
 */
app.post("/internal/connections/:id/sync", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "SERVER_MISCONFIGURED", message: "DB veya ENCRYPTION_KEY eksik.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.param("id");

  try {
    const result = await runErpConnectionSync(
      c.env.DB,
      c.env.ENCRYPTION_KEY,
      tenantId,
      connectionId,
      "manual",
    );
    return c.json({ ok: result.status !== "error", data: result, ...(result.status === "error" ? { error: { code: "SYNC_ERROR", message: result.message } } : {}) });
  } catch (err) {
    return c.json(
      {
        ok: false,
        error: {
          code: "SYNC_FAILED",
          message: err instanceof Error ? err.message : "Senkronizasyon başlatılamadı.",
          retryable: true,
        },
      },
      500,
    );
  }
});

app.post("/internal/connections/:id/auto-drafts", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "SERVER_MISCONFIGURED", message: "DB veya ENCRYPTION_KEY eksik.", retryable: true } },
      503,
    );
  }
  const tenantId = c.get("tenantId");
  const connectionId = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { maxModels?: number; searchQuery?: string };
  const maxModels = Math.min(10, Math.max(1, Number(body.maxModels ?? 5) || 5));
  const searchQuery = typeof body.searchQuery === "string" ? body.searchQuery.trim() : "";

  try {
    const result = await autoCreateMissingDraftProducts(
      c.env.DB,
      c.env.ENCRYPTION_KEY,
      tenantId,
      connectionId,
      maxModels,
      searchQuery,
    );
    return c.json({ ok: true, data: result });
  } catch (err) {
    return c.json(
      {
        ok: false,
        error: {
          code: "AUTO_DRAFT_FAILED",
          message: err instanceof Error ? err.message : "Pasif taslak aktarımı başarısız oldu.",
          retryable: true,
        },
      },
      500,
    );
  }
});

/**
 * Toggle automatic 5-min Cron sync without requiring re-entry of encrypted SOAP credentials.
 */
app.post("/internal/connections/:id/auto-sync", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as { enabled?: boolean; intervalMinutes?: number } | null;
  if (!body || typeof body.enabled !== "boolean") {
    return c.json(
      { ok: false, error: { code: "INVALID_INPUT", message: "Geçersiz otomatik senkronizasyon parametresi.", retryable: false } },
      400,
    );
  }

  const conn = await c.env.DB.prepare(
    `SELECT * FROM erp_connections WHERE id = ? AND tenant_id = ? LIMIT 1`,
  )
    .bind(connectionId, tenantId)
    .first<ErpConnectionDbRow>();

  if (!conn) {
    return c.json(
      { ok: false, error: { code: "NOT_FOUND", message: "ERP bağlantısı bulunamadı.", retryable: false } },
      404,
    );
  }

  const config = JSON.parse(conn.config_json) as StoredConnectionConfig;
  const nextInterval = Math.max(5, Math.min(1440, body.intervalMinutes ?? config.syncIntervalMinutes ?? 5));
  const nextConfig: StoredConnectionConfig = { ...config, syncIntervalMinutes: nextInterval };
  const nowIso = new Date().toISOString();

  await c.env.DB.prepare(
    `UPDATE erp_connections SET auto_sync_enabled = ?, config_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(body.enabled ? 1 : 0, JSON.stringify(nextConfig), nowIso, connectionId, tenantId)
    .run();

  const updated = await c.env.DB.prepare(
    `SELECT * FROM erp_connections WHERE id = ? AND tenant_id = ? LIMIT 1`,
  )
    .bind(connectionId, tenantId)
    .first<ErpConnectionDbRow>();

  return c.json({
    ok: true,
    data: {
      connection: updated ? await toConnectionSummary(updated, c.env.ENCRYPTION_KEY) : undefined,
      autoSyncEnabled: body.enabled,
      syncIntervalMinutes: nextInterval,
    },
  });
});

/**
 * List synced products grouped by Product Code + Color (expandable size variants).
 */
app.get("/internal/models", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.query("connectionId")?.trim();
  const q = c.req.query("q")?.trim() ?? "";
  const onlyInStock = c.req.query("onlyInStock") === "1";
  const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "120", 10) || 120, 1), 300);

  if (!connectionId) {
    return c.json({ ok: true, data: { models: [], totalModels: 0, totalSkus: 0 } });
  }

  const conditions: string[] = ["tenant_id = ?", "connection_id = ?"];
  const binds: unknown[] = [tenantId, connectionId];

  if (onlyInStock) {
    conditions.push("stock_quantity > 0");
  }
  if (q) {
    conditions.push(
      "(barcode LIKE ? OR product_code LIKE ? OR (product_code || '-' || color_code) LIKE ? OR product_name LIKE ? OR color_name LIKE ? OR color_code LIKE ?)",
    );
    const pattern = `%${q}%`;
    binds.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  await ensureLastMovementColumns(c.env.DB);

  const whereClause = conditions.join(" AND ");
  const rows = await c.env.DB.prepare(
    `SELECT connection_id, barcode, product_code, product_name, color_code, color_name,
            size_code, size_name, stock_quantity, site_list_minor, site_sale_minor,
            marketplace_list_minor, marketplace_sale_minor, dealer_minor,
            vat_rate_bps, currency, last_synced_at, last_movement_at, last_movement_source
     FROM erp_sku_state
     WHERE ${whereClause}
     ORDER BY product_code ASC, color_code ASC, size_code ASC`,
  )
    .bind(...binds)
    .all<{
      connection_id: string;
      barcode: string;
      product_code: string;
      product_name: string;
      color_code: string;
      color_name: string;
      size_code: string;
      size_name: string;
      stock_quantity: number;
      site_list_minor: number;
      site_sale_minor: number;
      marketplace_list_minor: number;
      marketplace_sale_minor: number;
      dealer_minor: number;
      vat_rate_bps: number;
      currency: "TRY" | "USD" | "EUR" | "GBP";
      last_synced_at: string;
      last_movement_at: string | null;
      last_movement_source: string | null;
    }>();

  const groups = new Map<
    string,
    {
      connectionId: string;
      productCode: string;
      productName: string;
      colorCode: string;
      colorName: string;
      totalStock: number;
      inStockVariantCount: number;
      siteListMinor: number;
      siteSaleMinor: number;
      marketplaceListMinor: number;
      marketplaceSaleMinor: number;
      dealerMinor: number;
      vatRateBps: number;
      currency: "TRY" | "USD" | "EUR" | "GBP";
      lastSyncedAt: string;
      variants: ErpModelVariantRow[];
    }
  >();

  for (const r of rows.results) {
    const key = `${r.product_code || r.barcode}::${r.color_code || r.color_name || "STD"}`;
    const variant: ErpModelVariantRow = {
      barcode: r.barcode,
      sizeCode: r.size_code,
      sizeName: r.size_name,
      stockQuantity: r.stock_quantity,
      siteListMinor: r.site_list_minor,
      siteSaleMinor: r.site_sale_minor,
      marketplaceListMinor: r.marketplace_list_minor,
      marketplaceSaleMinor: r.marketplace_sale_minor,
      dealerMinor: r.dealer_minor,
      lastSyncedAt: r.last_synced_at,
      lastMovementAt: r.last_movement_source === "erp_stock_in_v2" ? (r.last_movement_at ?? null) : null,
      lastMovementSource: r.last_movement_source === "erp_stock_in_v2" ? "erp_stock_in" : null,
    };

    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        connectionId: r.connection_id,
        productCode: r.product_code,
        productName: r.product_name,
        colorCode: r.color_code,
        colorName: r.color_name,
        totalStock: r.stock_quantity,
        inStockVariantCount: r.stock_quantity > 0 ? 1 : 0,
        siteListMinor: r.site_list_minor,
        siteSaleMinor: r.site_sale_minor,
        marketplaceListMinor: r.marketplace_list_minor,
        marketplaceSaleMinor: r.marketplace_sale_minor,
        dealerMinor: r.dealer_minor,
        vatRateBps: r.vat_rate_bps,
        currency: r.currency,
        lastSyncedAt: r.last_synced_at,
        variants: [variant],
      });
    } else {
      existing.totalStock += r.stock_quantity;
      if (r.stock_quantity > 0) existing.inStockVariantCount += 1;
      if (!existing.productName && r.product_name) existing.productName = r.product_name;
      if (!existing.colorName && r.color_name) existing.colorName = r.color_name;
      if (existing.siteSaleMinor === 0 && r.site_sale_minor > 0) existing.siteSaleMinor = r.site_sale_minor;
      if (existing.siteListMinor === 0 && r.site_list_minor > 0) existing.siteListMinor = r.site_list_minor;
      if (existing.marketplaceSaleMinor === 0 && r.marketplace_sale_minor > 0) existing.marketplaceSaleMinor = r.marketplace_sale_minor;
      if (existing.marketplaceListMinor === 0 && r.marketplace_list_minor > 0) existing.marketplaceListMinor = r.marketplace_list_minor;
      if (existing.dealerMinor === 0 && r.dealer_minor > 0) existing.dealerMinor = r.dealer_minor;
      if (r.last_synced_at > existing.lastSyncedAt) existing.lastSyncedAt = r.last_synced_at;
      existing.variants.push(variant);
    }
  }

  const sortSize = (a: ErpModelVariantRow, b: ErpModelVariantRow): number => {
    const aLabel = a.sizeName || a.sizeCode || a.barcode;
    const bLabel = b.sizeName || b.sizeCode || b.barcode;
    const aNum = Number.parseFloat(aLabel);
    const bNum = Number.parseFloat(bLabel);
    if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
      return aNum - bNum;
    }
    return aLabel.localeCompare(bLabel, "tr");
  };

  const statusFilter = c.req.query("status") ?? "all";
  const hasImageFilter = c.req.query("hasImage") ?? "all";
  const dealerFilter = c.req.query("dealer") ?? "all";

  const catalogMap = new Map<
    string,
    {
      customTitle: string;
      isPublished: boolean;
      dealerActive: boolean;
      marketplaceActive: boolean | null;
      images: readonly CatalogImageItem[];
      categoryIds: readonly string[];
      primaryCategoryId: string;
      externalProductId: string;
      externalProductCode: string;
      seoSlug: string;
    }
  >();
  const categoryNameMap = new Map<string, string>();
  let allModels: ErpGroupedModelRow[] = [];

  try {
    await ensureMarketplaceActiveColumn(c.env.DB);
    const [catRows, overrideRows] = await Promise.all([
      c.env.DB.prepare(
        `SELECT category_id, name FROM catalog_categories WHERE tenant_id = ? AND connection_id = ?`,
      )
        .bind(tenantId, connectionId)
        .all<{ category_id: string; name: string }>(),
      c.env.DB.prepare(
        `SELECT * FROM catalog_models WHERE tenant_id = ? AND connection_id = ?`,
      )
        .bind(tenantId, connectionId)
        .all<{
          group_key: string;
          product_code?: string;
          color_code?: string;
          custom_title: string;
          is_published: number;
          dealer_active: number;
          marketplace_active?: number | null;
          dealer_price_minor?: number;
          images_json: string;
          category_ids_json: string;
          primary_category_id: string;
          external_product_id?: string;
          external_product_code?: string;
          seo_slug?: string;
          updated_at?: string;
        }>(),
    ]);

    for (const cat of catRows.results) {
      categoryNameMap.set(cat.category_id, cat.name);
    }
    for (const ov of overrideRows.results) {
      let images: CatalogImageItem[] = [];
      let categoryIds: string[] = [];
      try {
        images = JSON.parse(ov.images_json) as CatalogImageItem[];
      } catch {
        images = [];
      }
      try {
        categoryIds = JSON.parse(ov.category_ids_json) as string[];
      } catch {
        categoryIds = [];
      }
      catalogMap.set(ov.group_key, {
        customTitle: ov.custom_title,
        isPublished: ov.is_published === 1,
        dealerActive: ov.dealer_active === 1,
        marketplaceActive:
          ov.marketplace_active === 1 ? true : ov.marketplace_active === 0 ? false : null,
        images,
        categoryIds,
        primaryCategoryId: ov.primary_category_id,
        externalProductId: ov.external_product_id ?? "",
        externalProductCode: ov.external_product_code ?? "",
        seoSlug: ov.seo_slug ?? "",
      });
    }

    // Keep full catalog_models rows available for 0-stock storefront models when onlyInStock is off
    const matchedCatalogKeys = new Set<string>();
    const erpModels: ErpGroupedModelRow[] = Array.from(groups.entries()).map(([groupKey, g]) => {
      g.variants.sort(sortSize);
      const legacyKey = `${g.productCode}__${g.colorCode || "STD"}`;
      matchedCatalogKeys.add(groupKey);
      matchedCatalogKeys.add(legacyKey);
      const ov = catalogMap.get(groupKey) ?? catalogMap.get(legacyKey);
      const images = ov?.images ?? [];
      const coverImg = images.find((img) => img.isCover) ?? images[0];
      const primaryCatName = ov?.primaryCategoryId ? categoryNameMap.get(ov.primaryCategoryId) : undefined;

      return {
        groupKey,
        connectionId: g.connectionId,
        productCode: g.productCode,
        productName: g.productName,
        colorCode: g.colorCode,
        colorName: g.colorName,
        totalStock: g.totalStock,
        variantCount: g.variants.length,
        inStockVariantCount: g.inStockVariantCount,
        siteListMinor: g.siteListMinor,
        siteSaleMinor: g.siteSaleMinor,
        marketplaceListMinor: g.marketplaceListMinor,
        marketplaceSaleMinor: g.marketplaceSaleMinor,
        dealerMinor: g.dealerMinor,
        vatRateBps: g.vatRateBps,
        currency: g.currency,
        lastSyncedAt: g.lastSyncedAt,
        variants: g.variants,
        ...(ov?.customTitle ? { customTitle: ov.customTitle } : {}),
        hasImages: images.length > 0,
        imageCount: images.length,
        ...(coverImg?.url ? { coverImageUrl: coverImg.url } : {}),
        isPublished: ov ? ov.isPublished : g.totalStock > 0,
        dealerActive: g.dealerMinor > 0 ? (ov ? ov.dealerActive : false) : false,
        marketplaceActive:
          ov && ov.marketplaceActive !== null
            ? ov.marketplaceActive
            : g.totalStock > 0 && g.marketplaceSaleMinor > 0,
        ...(primaryCatName ? { primaryCategoryName: primaryCatName } : {}),
        categoryCount: ov?.categoryIds.length ?? 0,
        ...(ov?.externalProductId ? { externalProductId: ov.externalProductId } : {}),
        ...(ov?.externalProductCode ? { externalProductCode: ov.externalProductCode } : {}),
        ...(ov?.seoSlug ? { seoSlug: ov.seoSlug } : {}),
      };
    });

    allModels = erpModels;
  } catch {
    // Migration 0005 not yet applied; proceed with ERP-only defaults
    allModels = Array.from(groups.entries()).map(([groupKey, g]) => {
      g.variants.sort(sortSize);
      return {
        groupKey,
        connectionId: g.connectionId,
        productCode: g.productCode,
        productName: g.productName,
        colorCode: g.colorCode,
        colorName: g.colorName,
        totalStock: g.totalStock,
        variantCount: g.variants.length,
        inStockVariantCount: g.inStockVariantCount,
        siteListMinor: g.siteListMinor,
        siteSaleMinor: g.siteSaleMinor,
        marketplaceListMinor: g.marketplaceListMinor,
        marketplaceSaleMinor: g.marketplaceSaleMinor,
        dealerMinor: g.dealerMinor,
        vatRateBps: g.vatRateBps,
        currency: g.currency,
        lastSyncedAt: g.lastSyncedAt,
        variants: g.variants,
        hasImages: false,
        imageCount: 0,
        isPublished: g.totalStock > 0,
        dealerActive: false,
        marketplaceActive: g.totalStock > 0 && g.marketplaceSaleMinor > 0,
        categoryCount: 0,
      };
    });
  }

  if (statusFilter === "active") {
    allModels = allModels.filter((m) => m.isPublished);
  } else if (statusFilter === "passive") {
    allModels = allModels.filter((m) => !m.isPublished);
  }
  if (hasImageFilter === "yes") {
    allModels = allModels.filter((m) => m.hasImages);
  } else if (hasImageFilter === "no") {
    allModels = allModels.filter((m) => !m.hasImages);
  }
  if (dealerFilter === "active") {
    allModels = allModels.filter((m) => m.dealerActive);
  } else if (dealerFilter === "passive") {
    allModels = allModels.filter((m) => !m.dealerActive);
  }

  return c.json({
    ok: true,
    data: {
      models: allModels.slice(0, limit),
      totalModels: allModels.length,
      totalSkus: rows.results.length,
    },
  });
});

/**
 * Resolve last movement dates for a model's variant barcodes:
 * 1) Cached erp_sku_state.last_movement_at
 * 2) ERP SOAP movement operation (auto-discovered from WSDL)
 * 3) Storefront REST v1 sub-product StockUpdateDate fallback
 */
app.post("/internal/models/last-movements", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "SERVER_MISCONFIGURED", message: "DB veya ENCRYPTION_KEY eksik.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const rawBody = await c.req.json().catch(() => null);
  const parsed = FetchLastMovementsInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "INVALID_INPUT", message: "Geçersiz barkod hareket sorgusu.", retryable: false } },
      400,
    );
  }

  const { connectionId, storefrontConnectionId } = parsed.data;
  const uniqueBarcodes = Array.from(new Set(parsed.data.barcodes.map((b) => b.trim()).filter(Boolean)));
  if (uniqueBarcodes.length === 0) {
    return c.json({ ok: true, data: { movements: [] } });
  }

  await ensureLastMovementColumns(c.env.DB);

  const placeholders = uniqueBarcodes.map(() => "?").join(", ");
  const cachedRes = await c.env.DB.prepare(
    `SELECT barcode, product_code, color_code, size_code, size_name, last_movement_at, last_movement_source
     FROM erp_sku_state
     WHERE tenant_id = ? AND connection_id = ? AND barcode IN (${placeholders})`,
  )
    .bind(tenantId, connectionId, ...uniqueBarcodes)
    .all<{
      barcode: string;
      product_code: string | null;
      color_code: string | null;
      size_code: string | null;
      size_name: string | null;
      last_movement_at: string | null;
      last_movement_source: string | null;
    }>();

  const skuRowByBarcode = new Map<
    string,
    {
      productCode: string;
      colorCode: string;
      sizeCode: string;
      sizeName: string;
    }
  >();
  const cachedStorefrontFallback = new Map<string, string>();
  const resolvedMap = new Map<
    string,
    { lastMovementAt: string | null; source: "erp_stock_in" | "erp" | "storefront" | "none"; debug?: string | undefined }
  >();

  for (const row of cachedRes.results) {
    skuRowByBarcode.set(row.barcode, {
      productCode: (row.product_code ?? "").trim(),
      colorCode: (row.color_code ?? "").trim(),
      sizeCode: (row.size_code ?? "").trim(),
      sizeName: (row.size_name ?? "").trim(),
    });
    if (row.last_movement_at) {
      if (row.last_movement_source === "erp_stock_in_v2") {
        resolvedMap.set(row.barcode, { lastMovementAt: row.last_movement_at, source: "erp_stock_in" });
      } else if (row.last_movement_source === "storefront") {
        cachedStorefrontFallback.set(row.barcode, row.last_movement_at);
      }
    }
  }

  let missing = uniqueBarcodes.filter((b) => !resolvedMap.has(b));
  const newlyDiscovered: Array<{ barcode: string; date: string | null; source: "erp_stock_in" | "storefront" | "none" }> = [];
  let erpStockInChecked = false;

  // Step 2: Query ERP SOAP inbound transfer operation (GetDahili LocationTo -> Alış İrsaliye Dahili) per (productCode, colorCode)
  if (missing.length > 0) {
    try {
      const conn = await c.env.DB.prepare(
        `SELECT * FROM erp_connections WHERE id = ? AND tenant_id = ? LIMIT 1`,
      )
        .bind(connectionId, tenantId)
        .first<ErpConnectionDbRow>();

      if (conn && conn.provider_code === "korgun_soap") {
        const decryptedJson = await decryptAesGcm(conn.encrypted_secrets, conn.encryption_iv, c.env.ENCRYPTION_KEY);
        const secrets = JSON.parse(decryptedJson) as KorgunConnectionSecrets;
        const config = JSON.parse(conn.config_json) as StoredConnectionConfig;

        const groups = new Map<
          string,
          {
            productCode: string;
            colorCode: string;
            variants: Array<{ barcode: string; sizeCode: string; sizeName: string }>;
          }
        >();

        for (const bc of missing) {
          const meta = skuRowByBarcode.get(bc);
          if (!meta || !meta.productCode) continue;
          const groupKey = `${meta.productCode}::${meta.colorCode}`;
          let grp = groups.get(groupKey);
          if (!grp) {
            grp = { productCode: meta.productCode, colorCode: meta.colorCode, variants: [] };
            groups.set(groupKey, grp);
          }
          grp.variants.push({ barcode: bc, sizeCode: meta.sizeCode, sizeName: meta.sizeName });
        }

        const adapterCfg = {
          soapNamespace: config.soapNamespace,
          locations: config.locations,
          stockOperation: config.stockOperation,
          catalogOperation: config.catalogOperation,
        };

        for (const grp of Array.from(groups.values()).slice(0, 6)) {
          const erpRes = await fetchKorgunLastMovementsByProduct(secrets, adapterCfg, {
            productCode: grp.productCode,
            colorCode: grp.colorCode,
            variants: grp.variants,
            scanYears: 2,
          });
          const erpMoves = erpRes.movements;
          erpStockInChecked = true;
          for (const [barcode, date] of erpMoves.entries()) {
            resolvedMap.set(barcode, { lastMovementAt: date, source: "erp_stock_in" });
            newlyDiscovered.push({ barcode, date, source: "erp_stock_in" });
          }
          // Mark variants without an inbound Alış İrsaliye Dahili in the last 2 years as cleared (no stale sale date)
          for (const v of grp.variants) {
            if (!erpMoves.has(v.barcode)) {
              resolvedMap.set(v.barcode, { lastMovementAt: null, source: "none", debug: erpRes.debug });
              newlyDiscovered.push({ barcode: v.barcode, date: null, source: "none" });
            }
          }
        }
      }
    } catch {
      // Best-effort ERP movement probe
    }
    if (!erpStockInChecked) {
      for (const [bc, sfDate] of cachedStorefrontFallback.entries()) {
        if (!resolvedMap.has(bc)) {
          resolvedMap.set(bc, { lastMovementAt: sfDate, source: "storefront" });
        }
      }
    }
    missing = uniqueBarcodes.filter((b) => !resolvedMap.has(b));
  }

  // Step 3: Fallback to Storefront REST v1 sub-product StockUpdateDate only when ERP stock-in was not available
  if (missing.length > 0 && !erpStockInChecked) {
    try {
      const sfRow = storefrontConnectionId
        ? await c.env.DB.prepare(
            `SELECT store_domain, encrypted_credentials_json FROM storefront_connections WHERE id = ? AND tenant_id = ? LIMIT 1`,
          )
            .bind(storefrontConnectionId, tenantId)
            .first<{ store_domain: string; encrypted_credentials_json: string }>()
        : await c.env.DB.prepare(
            `SELECT store_domain, encrypted_credentials_json FROM storefront_connections WHERE tenant_id = ? AND erp_connection_id = ? AND is_enabled = 1 LIMIT 1`,
          )
            .bind(tenantId, connectionId)
            .first<{ store_domain: string; encrypted_credentials_json: string }>();

      if (sfRow?.encrypted_credentials_json) {
        const parsedBlob = JSON.parse(sfRow.encrypted_credentials_json) as {
          ciphertextBase64Url?: string;
          ivBase64Url?: string;
          ciphertext?: string;
          iv?: string;
        };
        const plainCreds = await decryptAesGcm(
          parsedBlob.ciphertextBase64Url ?? parsedBlob.ciphertext ?? "",
          parsedBlob.ivBase64Url ?? parsedBlob.iv ?? "",
          c.env.ENCRYPTION_KEY,
        );
        const creds = JSON.parse(plainCreds) as {
          restV1Username?: string;
          restV1Password?: string;
        };
        if (creds.restV1Username && creds.restV1Password) {
          const v1TokenCtx = createTsoftRestTokenContext({
            db: c.env.DB,
            tenantId,
            encryptionKey: c.env.ENCRYPTION_KEY,
          });
          const sfMoves = await tsoftV1FetchSubProductMovements(
            v1TokenCtx,
            sfRow.store_domain,
            creds.restV1Username,
            creds.restV1Password,
            missing,
          );
          for (const [barcode, date] of sfMoves.entries()) {
            resolvedMap.set(barcode, { lastMovementAt: date, source: "storefront" });
            newlyDiscovered.push({ barcode, date, source: "storefront" });
          }
        }
      }
    } catch {
      // Best-effort storefront movement fallback
    }
  }

  // Persist newly discovered stock-entry dates to D1 cache (v2 invalidates earlier stale delta dates)
  if (newlyDiscovered.length > 0) {
    const nowIso = new Date().toISOString();
    const stmts = newlyDiscovered.map((item) =>
      c.env.DB!.prepare(
        `UPDATE erp_sku_state
         SET last_movement_at = ?, last_movement_source = ?, updated_at = ?
         WHERE tenant_id = ? AND connection_id = ? AND barcode = ?`,
      ).bind(
        item.date,
        item.source === "erp_stock_in" ? "erp_stock_in_v2" : item.source === "none" ? null : item.source,
        nowIso,
        tenantId,
        connectionId,
        item.barcode,
      ),
    );
    try {
      await c.env.DB.batch(stmts);
    } catch {
      // Non-fatal cache write
    }
  }

  const movements: VariantLastMovementInfo[] = uniqueBarcodes.map((barcode) => {
    const found = resolvedMap.get(barcode);
    return {
      barcode,
      lastMovementAt: found?.lastMovementAt ?? null,
      source: found?.source ?? "none",
      ...(found?.debug ? { debug: found.debug } : {}),
    };
  });

  return c.json({ ok: true, data: { movements } });
});

app.get("/internal/catalog/model", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.query("connectionId")?.trim();
  const groupKey = c.req.query("groupKey")?.trim();
  if (!connectionId || !groupKey) {
    return c.json(
      { ok: false, error: { code: "INVALID_QUERY", message: "connectionId ve groupKey zorunludur.", retryable: false } },
      400,
    );
  }

  try {
    const legacyKey = groupKey.replace("::", "__");
    const productPrefix = groupKey.split("::")[0] ?? "";
    const stdLegacyKey = productPrefix ? `${productPrefix}__STD` : legacyKey;
    const row = await c.env.DB.prepare(
      `SELECT * FROM catalog_models
       WHERE tenant_id = ? AND connection_id = ? AND group_key IN (?, ?, ?)
       ORDER BY CASE WHEN group_key = ? THEN 0 WHEN group_key = ? THEN 1 ELSE 2 END
       LIMIT 1`,
    )
      .bind(tenantId, connectionId, groupKey, legacyKey, stdLegacyKey, groupKey, legacyKey)
      .first<{
        group_key: string;
        connection_id: string;
        product_code: string;
        color_code: string;
        custom_title: string;
        description_html: string;
        desi: number;
        is_published: number;
        dealer_active: number;
        dealer_group_code: string;
        dealer_price_minor: number;
        images_json: string;
        category_ids_json: string;
        primary_category_id: string;
        seo_title: string;
        seo_description: string;
        seo_slug: string;
        related_codes_json: string;
        filters_json: string;
        external_product_id?: string;
        external_product_code?: string;
        external_synced_at?: string | null;
        updated_at: string;
      }>();

    if (!row) {
      return c.json({ ok: true, data: { model: null } });
    }

    const model: CatalogModelOverride = {
      groupKey: row.group_key,
      connectionId: row.connection_id,
      productCode: row.product_code,
      colorCode: row.color_code,
      customTitle: row.custom_title,
      descriptionHtml: row.description_html,
      desi: row.desi,
      isPublished: row.is_published === 1,
      dealerActive: row.dealer_active === 1,
      dealerGroupCode: /^\d+$/.test((row.dealer_group_code ?? "").trim()) ? row.dealer_group_code.trim() : "",
      dealerPriceMinor: row.dealer_price_minor,
      images: JSON.parse(row.images_json || "[]") as CatalogImageItem[],
      categoryIds: JSON.parse(row.category_ids_json || "[]") as string[],
      primaryCategoryId: row.primary_category_id,
      seoTitle: row.seo_title,
      seoDescription: row.seo_description,
      seoSlug: row.seo_slug,
      relatedCodes: JSON.parse(row.related_codes_json || "[]") as string[],
      filters: JSON.parse(row.filters_json || "[]") as CatalogFilterItem[],
      ...(row.external_product_id ? { externalProductId: row.external_product_id } : {}),
      ...(row.external_product_code ? { externalProductCode: row.external_product_code } : {}),
      ...(row.external_synced_at ? { externalSyncedAt: row.external_synced_at } : {}),
      updatedAt: row.updated_at,
    };

    return c.json({ ok: true, data: { model } });
  } catch (err) {
    return c.json(
      {
        ok: false,
        error: {
          code: "CATALOG_READ_FAILED",
          message: err instanceof Error ? err.message : "Katalog tablosu okunamadı (0005 migration gerekli).",
          retryable: true,
        },
      },
      500,
    );
  }
});

app.put("/internal/catalog/model", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = SaveCatalogModelInputSchema.safeParse(body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const detail = firstIssue
      ? ` (${firstIssue.path.join(".") || "alan"}: ${firstIssue.message})`
      : "";
    return c.json(
      {
        ok: false,
        error: {
          code: "INVALID_CATALOG_INPUT",
          message: `Geçersiz ürün düzenleme verisi.${detail}`,
          retryable: false,
        },
      },
      422,
    );
  }

  const d = parsed.data;
  const nowIso = new Date().toISOString();
  const legacyKey = d.groupKey.includes("::")
    ? d.groupKey.replace("::", "__")
    : d.groupKey.replace("__", "::");
  const stdLegacyKey = d.productCode ? `${d.productCode}__STD` : legacyKey;

  const existingLink = await c.env.DB.prepare(
    `SELECT external_product_id, external_product_code, external_synced_at
     FROM catalog_models
     WHERE tenant_id = ? AND connection_id = ?
       AND (group_key IN (?, ?, ?) OR (product_code = ? AND color_code = ?))
       AND external_product_id IS NOT NULL AND external_product_id != ''
     ORDER BY CASE WHEN group_key = ? THEN 0 WHEN group_key = ? THEN 1 ELSE 2 END
     LIMIT 1`,
  )
    .bind(
      tenantId,
      d.connectionId,
      d.groupKey,
      legacyKey,
      stdLegacyKey,
      d.productCode,
      d.colorCode,
      d.groupKey,
      legacyKey,
    )
    .first<{
      external_product_id: string | null;
      external_product_code: string | null;
      external_synced_at: string | null;
    }>()
    .catch(() => null);

  await c.env.DB.prepare(
    `INSERT INTO catalog_models (
       tenant_id, connection_id, group_key, product_code, color_code,
       custom_title, description_html, desi, is_published,
       dealer_active, dealer_group_code, dealer_price_minor,
       images_json, category_ids_json, primary_category_id,
       seo_title, seo_description, seo_slug,
       related_codes_json, filters_json,
       external_product_id, external_product_code, external_synced_at,
       updated_by, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, connection_id, group_key) DO UPDATE SET
       product_code = excluded.product_code,
       color_code = excluded.color_code,
       custom_title = excluded.custom_title,
       description_html = excluded.description_html,
       desi = excluded.desi,
       is_published = excluded.is_published,
       dealer_active = excluded.dealer_active,
       dealer_group_code = excluded.dealer_group_code,
       dealer_price_minor = excluded.dealer_price_minor,
       images_json = excluded.images_json,
       category_ids_json = excluded.category_ids_json,
       primary_category_id = excluded.primary_category_id,
       seo_title = excluded.seo_title,
       seo_description = excluded.seo_description,
       seo_slug = excluded.seo_slug,
       related_codes_json = excluded.related_codes_json,
       filters_json = excluded.filters_json,
       external_product_id = CASE
         WHEN catalog_models.external_product_id IS NOT NULL AND catalog_models.external_product_id != ''
           THEN catalog_models.external_product_id
         ELSE excluded.external_product_id
       END,
       external_product_code = CASE
         WHEN catalog_models.external_product_code IS NOT NULL AND catalog_models.external_product_code != ''
           THEN catalog_models.external_product_code
         ELSE excluded.external_product_code
       END,
       external_synced_at = COALESCE(catalog_models.external_synced_at, excluded.external_synced_at),
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  )
    .bind(
      tenantId,
      d.connectionId,
      d.groupKey,
      d.productCode,
      d.colorCode,
      d.customTitle.trim(),
      d.descriptionHtml,
      d.desi,
      d.isPublished ? 1 : 0,
      d.dealerActive ? 1 : 0,
      d.dealerGroupCode.trim(),
      d.dealerPriceMinor,
      JSON.stringify(d.images),
      JSON.stringify(d.categoryIds),
      d.primaryCategoryId,
      d.seoTitle.trim(),
      d.seoDescription.trim(),
      d.seoSlug.trim(),
      JSON.stringify(d.relatedCodes),
      JSON.stringify(d.filters),
      existingLink?.external_product_id ?? "",
      existingLink?.external_product_code ?? "",
      existingLink?.external_synced_at ?? null,
      actor,
      nowIso,
    )
    .run();

  let queuedOutbox = false;
  if (
    d.queueOutboxFlags &&
    (d.queueOutboxFlags.pushActive ||
      d.queueOutboxFlags.pushImages ||
      d.queueOutboxFlags.pushCategories ||
      d.queueOutboxFlags.pushStockPrices ||
      d.queueOutboxFlags.pushDealerPrice)
  ) {
    queuedOutbox = true;
    await c.env.DB.prepare(
      `INSERT INTO erp_sync_outbox (
         id, tenant_id, connection_id, target_channel, barcode, change_type, payload_json, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'storefront', ?, 'catalog_model_updated', ?, 'pending', ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        tenantId,
        d.connectionId,
        d.groupKey,
        JSON.stringify({
          groupKey: d.groupKey,
          productCode: d.productCode,
          flags: d.queueOutboxFlags,
        }),
        nowIso,
        nowIso,
      )
      .run();
  }

  return c.json({ ok: true, data: { saved: true, queuedOutbox, updatedAt: nowIso } });
});

app.delete("/internal/models", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => ({}))) as {
    connectionId?: unknown;
    groupKey?: unknown;
    productCode?: unknown;
    colorCode?: unknown;
    barcodes?: unknown;
  };
  const connectionId = typeof body.connectionId === "string" ? body.connectionId.trim() : "";
  const groupKey = typeof body.groupKey === "string" ? body.groupKey.trim() : "";
  const productCode = typeof body.productCode === "string" ? body.productCode.trim() : "";
  const colorCode = typeof body.colorCode === "string" ? body.colorCode.trim() : "";
  const barcodes = Array.isArray(body.barcodes)
    ? Array.from(
        new Set(
          body.barcodes
            .filter((b): b is string => typeof b === "string" && b.trim().length > 0)
            .map((b) => b.trim()),
        ),
      )
    : [];

  if (!connectionId || !groupKey) {
    return c.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "connectionId ve groupKey zorunludur.", retryable: false } },
      400,
    );
  }

  try {
    const legacyKey = groupKey.replace("::", "__");
    const hasSpecificColor = Boolean(colorCode && colorCode.toUpperCase() !== "STD");
    const catRes = await c.env.DB.prepare(
      `DELETE FROM catalog_models
       WHERE tenant_id = ? AND connection_id = ?
         AND (
           group_key IN (?, ?)
           OR (
             ? != '' AND product_code = ?
             AND (
               (? = 1 AND UPPER(color_code) = UPPER(?))
               OR (? = 0 AND (color_code = '' OR UPPER(color_code) = 'STD'))
             )
           )
         )`,
    )
      .bind(
        tenantId,
        connectionId,
        groupKey,
        legacyKey,
        productCode,
        productCode,
        hasSpecificColor ? 1 : 0,
        colorCode,
        hasSpecificColor ? 1 : 0,
      )
      .run();

    let deletedSkuCount = 0;
    const chunkSize = 40;
    for (let i = 0; i < barcodes.length; i += chunkSize) {
      const slice = barcodes.slice(i, i + chunkSize);
      const placeholders = slice.map(() => "?").join(", ");
      const skuRes = await c.env.DB.prepare(
        `DELETE FROM erp_sku_state
         WHERE tenant_id = ? AND connection_id = ? AND barcode IN (${placeholders})`,
      )
        .bind(tenantId, connectionId, ...slice)
        .run();
      deletedSkuCount += Number(skuRes.meta?.changes ?? 0);
    }

    if (productCode) {
      const normalizedColor = colorCode || "STD";
      const byCodeRes = await c.env.DB.prepare(
        `DELETE FROM erp_sku_state
         WHERE tenant_id = ? AND connection_id = ? AND product_code = ?
           AND (color_code = ? OR (? = 'STD' AND (color_code IS NULL OR color_code = '')))`,
      )
        .bind(tenantId, connectionId, productCode, normalizedColor, normalizedColor)
        .run();
      deletedSkuCount += Number(byCodeRes.meta?.changes ?? 0);
    }

    await c.env.DB.prepare(
      `DELETE FROM erp_sync_outbox
       WHERE tenant_id = ? AND connection_id = ? AND barcode IN (?, ?) AND status = 'pending'`,
    )
      .bind(tenantId, connectionId, groupKey, legacyKey)
      .run()
      .catch(() => null);

    return c.json({
      ok: true,
      data: {
        deleted: true,
        groupKey,
        deletedCatalogCount: Number(catRes.meta?.changes ?? 0),
        deletedSkuCount,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Ürün silinemedi.";
    return c.json({ ok: false, error: { code: "DELETE_MODEL_FAILED", message: msg, retryable: true } }, 500);
  }
});

app.get("/internal/catalog/categories", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.query("connectionId")?.trim();
  if (!connectionId) {
    return c.json({ ok: true, data: { categories: [] } });
  }

  try {
    const rows = await c.env.DB.prepare(
      `SELECT category_id, parent_id, name, full_path, sort_order, is_active
       FROM catalog_categories
       WHERE tenant_id = ? AND connection_id = ?
       ORDER BY sort_order ASC, name ASC`,
    )
      .bind(tenantId, connectionId)
      .all<{
        category_id: string;
        parent_id: string;
        name: string;
        full_path: string;
        sort_order: number;
        is_active: number;
      }>();

    const categories: CatalogCategoryNode[] = rows.results.map((r) => ({
      categoryId: r.category_id,
      parentId: r.parent_id,
      name: r.name,
      fullPath: r.full_path || r.name,
      sortOrder: r.sort_order,
      isActive: r.is_active === 1,
    }));

    return c.json({ ok: true, data: { categories } });
  } catch {
    return c.json({ ok: true, data: { categories: [] } });
  }
});

app.post("/internal/catalog/categories", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = SaveCatalogCategoryInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "INVALID_CATEGORY", message: "Kategori adı zorunludur.", retryable: false } },
      422,
    );
  }

  const d = parsed.data;
  const categoryId = d.categoryId ?? `cat_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();

  let fullPath = d.name.trim();
  if (d.parentId) {
    const parentRow = await c.env.DB.prepare(
      `SELECT full_path, name FROM catalog_categories WHERE tenant_id = ? AND connection_id = ? AND category_id = ? LIMIT 1`,
    )
      .bind(tenantId, d.connectionId, d.parentId)
      .first<{ full_path: string; name: string }>();
    if (parentRow) {
      fullPath = `${parentRow.full_path || parentRow.name} > ${d.name.trim()}`;
    }
  }

  await c.env.DB.prepare(
    `INSERT INTO catalog_categories (tenant_id, connection_id, category_id, parent_id, name, full_path, sort_order, is_active, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(tenant_id, connection_id, category_id) DO UPDATE SET
       parent_id = excluded.parent_id,
       name = excluded.name,
       full_path = excluded.full_path,
       sort_order = excluded.sort_order,
       updated_at = excluded.updated_at`,
  )
    .bind(tenantId, d.connectionId, categoryId, d.parentId, d.name.trim(), fullPath, d.sortOrder, nowIso)
    .run();

  return c.json(
    {
      ok: true,
      data: {
        category: {
          categoryId,
          parentId: d.parentId,
          name: d.name.trim(),
          fullPath,
          sortOrder: d.sortOrder,
          isActive: true,
        },
      },
    },
    201,
  );
});

app.post("/internal/catalog/suggest-categories", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => null)) as {
    connectionId?: string;
    title?: string;
    color?: string;
    description?: string;
    filterValues?: readonly string[];
  } | null;

  if (!body?.connectionId || !body.title) {
    return c.json({ ok: true, data: { suggestions: [] } });
  }

  const rows = await c.env.DB.prepare(
    `SELECT category_id, parent_id, name, full_path, sort_order, is_active
     FROM catalog_categories WHERE tenant_id = ? AND connection_id = ? AND is_active = 1`,
  )
    .bind(tenantId, body.connectionId)
    .all<{
      category_id: string;
      parent_id: string;
      name: string;
      full_path: string;
      sort_order: number;
      is_active: number;
    }>();

  const normalizeTr = (raw: string): string =>
    raw
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .toLocaleLowerCase("tr")
      .replace(/[^a-zçğıöşü0-9\s]/gi, " ")
      .replace(/\s+/g, " ")
      .trim();

  const tokenizeTr = (raw: string): string[] =>
    normalizeTr(raw)
      .split(" ")
      .filter((t) => t.length >= 2);

  const titleNorm = normalizeTr(`${body.title} ${body.color ?? ""}`);
  const descNorm = normalizeTr(body.description ?? "");
  const filterNorm = normalizeTr((body.filterValues ?? []).join(" "));
  const allNorm = `${titleNorm} ${filterNorm} ${descNorm}`.trim();

  const titleTokens = new Set(tokenizeTr(titleNorm));
  const filterTokens = new Set(tokenizeTr(filterNorm));
  const descTokens = new Set(tokenizeTr(descNorm));
  const allTokens = new Set([...titleTokens, ...filterTokens, ...descTokens]);

  const hasWordOrPhrase = (text: string, tokenSet: Set<string>, term: string): boolean => {
    const t = normalizeTr(term);
    if (!t) return false;
    if (t.includes(" ")) return text.includes(t);
    return tokenSet.has(t);
  };

  // Detect explicit product attributes for contradiction guards
  const prodIsErkek = hasWordOrPhrase(allNorm, allTokens, "erkek");
  const prodIsKadin = hasWordOrPhrase(allNorm, allTokens, "kadın");
  const prodIsCocuk = hasWordOrPhrase(allNorm, allTokens, "çocuk") || hasWordOrPhrase(allNorm, allTokens, "bebek");
  const prodIsUnisex = hasWordOrPhrase(allNorm, allTokens, "unisex");
  const prodIsBagciksiz =
    hasWordOrPhrase(allNorm, allTokens, "bağcıksız") ||
    hasWordOrPhrase(allNorm, allTokens, "slip on") ||
    hasWordOrPhrase(allNorm, allTokens, "slipon");
  const prodIsBagcikli = hasWordOrPhrase(allNorm, allTokens, "bağcıklı") && !prodIsBagciksiz;
  const prodIsYazlik = hasWordOrPhrase(allNorm, allTokens, "yazlık") && !hasWordOrPhrase(allNorm, allTokens, "kışlık");
  const prodIsKislik = hasWordOrPhrase(allNorm, allTokens, "kışlık") && !hasWordOrPhrase(allNorm, allTokens, "yazlık");

  // Promotional / campaign categories should not be auto-suggested unless explicitly in title/filters
  const PROMO_CATEGORY_TERMS = [
    "kampanya",
    "kampanyası",
    "kampanyalar",
    "tek fiyat",
    "fırsat",
    "fırsatlar",
    "indirim",
    "indirimli",
    "outlet",
    "seri sonu",
    "stok eritme",
    "özel fiyat",
    "flash",
    "sepette",
    "hediye",
    "hediyelik",
    "hediye çeki",
  ];

  // Mutually exclusive product-type families (prevents "Deri" shoe matching Bot / Terlik / Sandalet / Cüzdan / Giyim)
  const PRODUCT_TYPE_GROUPS: ReadonlyArray<{
    readonly key: string;
    readonly terms: readonly string[];
  }> = [
    { key: "giyim", terms: ["giyim", "mont", "ceket", "tişört", "pantolon", "gömlek", "kazak", "sweatshirt", "eşofman"] },
    { key: "terlik", terms: ["terlik", "terlikler", "ev terliği", "plaj terliği"] },
    { key: "sandalet", terms: ["sandalet", "sandaletler"] },
    { key: "bot", terms: ["bot", "botlar", "kar botu", "outdoor bot"] },
    { key: "cizme", terms: ["çizme", "çizmeler"] },
    { key: "canta", terms: ["çanta", "çantalar", "sırt çantası", "el çantası", "omuz çantası", "bel çantası", "evrak çantası"] },
    { key: "cuzdan", terms: ["cüzdan", "cüzdanlar", "kartlık"] },
    { key: "kemer", terms: ["kemer", "kemerler"] },
    { key: "bakim", terms: ["bakım", "boya", "fırça", "sprey", "cila", "çorap", "tabanlık", "bağcık"] },
    {
      key: "ayakkabi",
      terms: [
        "ayakkabı",
        "ayakkabılar",
        "ayakkbi",
        "sneaker",
        "loafer",
        "makosen",
        "mokasen",
        "babet",
        "stiletto",
        "topuklu",
        "espadril",
        "oxford",
      ],
    },
  ];

  const detectProductTypes = (text: string, tokenSet: Set<string>): Set<string> => {
    const found = new Set<string>();
    for (const grp of PRODUCT_TYPE_GROUPS) {
      if (grp.terms.some((term) => hasWordOrPhrase(text, tokenSet, term))) {
        found.add(grp.key);
      }
    }
    return found;
  };

  // Detect product type primarily from title + filters (so incidental words in description don't pollute type)
  const titleFilterNorm = `${titleNorm} ${filterNorm}`.trim();
  const titleFilterTokens = new Set([...titleTokens, ...filterTokens]);
  let prodTypes = detectProductTypes(titleFilterNorm, titleFilterTokens);
  if (prodTypes.size === 0) {
    prodTypes = detectProductTypes(descNorm, descTokens);
  }

  const SYNONYM_RULES: ReadonlyArray<{
    readonly catTriggers: readonly string[];
    readonly prodTriggers: readonly string[];
    readonly label: string;
    readonly titleOrFilterOnly?: boolean;
  }> = [
    {
      catTriggers: ["kemik çıkıntısı", "kemik çıkıntısına", "hallux", "halluks"],
      prodTriggers: ["hallux", "halluks", "kemik çıkıntısı", "kemik çıkıntı", "bunyon"],
      label: "hallux / kemik çıkıntısı",
    },
    {
      catTriggers: ["bağcıksız"],
      prodTriggers: ["bağcıksız", "slip on", "slipon", "lastikli"],
      label: "bağcıksız",
    },
    {
      catTriggers: ["bağcıklı"],
      prodTriggers: ["bağcıklı"],
      label: "bağcıklı",
    },
    {
      catTriggers: ["comfort", "konfor"],
      prodTriggers: ["comfort", "konfor", "konforlu", "rahat", "memory", "anatomik", "ortopedik"],
      label: "konfor / comfort",
    },
    {
      catTriggers: ["diyabet", "medikal"],
      prodTriggers: ["diyabet", "diyabetik", "medikal", "ortopedik"],
      label: "diyabet / medikal",
    },
    {
      catTriggers: ["deri"],
      prodTriggers: ["deri", "hakiki deri", "doğal deri", "süet", "nubuk"],
      label: "deri",
    },
    {
      catTriggers: ["günlük"],
      prodTriggers: ["günlük", "gün boyu"],
      label: "günlük",
    },
    {
      catTriggers: ["mevsimlik"],
      prodTriggers: ["mevsimlik", "dört mevsim", "4 mevsim"],
      label: "mevsimlik",
    },
    {
      catTriggers: ["su geçirmez", "waterproof"],
      prodTriggers: ["su geçirmez", "waterproof", "gore tex", "goretex"],
      label: "su geçirmez",
    },
    {
      catTriggers: ["büyük numara", "büyük numaralar"],
      prodTriggers: ["büyük numara", "46", "47", "48"],
      label: "büyük numara",
    },
    {
      catTriggers: ["sneaker", "spor"],
      prodTriggers: ["sneaker", "spor", "koşu", "running", "training", "sportif"],
      label: "spor / sneaker",
    },
    {
      catTriggers: ["yürüyüş"],
      prodTriggers: ["yürüyüş", "yürüyüşe", "yürüyüşte", "yürüyüşler", "yürüyüşlerde", "yürüyüşlerinizde", "walking"],
      label: "yürüyüş",
    },
    {
      catTriggers: ["bez", "keten", "tekstil"],
      prodTriggers: ["bez", "keten", "tekstil", "kanvas", "canvas", "triko", "file"],
      label: "bez / keten / tekstil",
    },
    {
      catTriggers: ["loafer", "makosen"],
      prodTriggers: ["loafer", "makosen", "mokasen"],
      label: "loafer",
    },
    {
      catTriggers: ["klasik"],
      prodTriggers: ["klasik"],
      label: "klasik",
    },
    {
      catTriggers: ["casual"],
      prodTriggers: ["casual"],
      label: "casual",
    },
  ];

  // If title/filters explicitly state "deri" (without tekstil/keten/bez), ignore lining-level tekstil mentions in description
  const titleIsExplicitLeather =
    titleFilterTokens.has("deri") &&
    !titleFilterTokens.has("tekstil") &&
    !titleFilterTokens.has("bez") &&
    !titleFilterTokens.has("keten") &&
    !titleFilterTokens.has("file");
  const LEATHER_CONFLICT_TOKENS = new Set(["tekstil", "bez", "keten"]);

  const parentIdSet = new Set<string>();
  for (const r of rows.results) {
    if (r.parent_id) parentIdSet.add(r.parent_id);
  }

  const STOP_WORDS = new Set(["ve", "ile", "için", "özel", "ürün", "ürünler", "model", "modeller", "yeni", "tüm"]);

  const scored = rows.results
    .map((cat) => {
      const leafNorm = normalizeTr(cat.name);
      const pathNorm = normalizeTr(cat.full_path || cat.name);
      const leafTokens = tokenizeTr(leafNorm).filter((t) => !STOP_WORDS.has(t));
      const pathTokens = new Set(tokenizeTr(pathNorm));
      const isParentFolder = parentIdSet.has(cat.category_id);
      if (isParentFolder) return null;

      // 0. Exclude promotional/campaign categories unless explicitly present in product title/filters
      const isPromoCat = PROMO_CATEGORY_TERMS.some((term) => hasWordOrPhrase(pathNorm, pathTokens, term));
      if (isPromoCat && !PROMO_CATEGORY_TERMS.some((term) => hasWordOrPhrase(titleFilterNorm, titleFilterTokens, term))) {
        return null;
      }

      // 0b. Product-type family guard: if category path belongs to specific product type(s)
      // (e.g. Bot, Terlik, Sandalet, Çanta, Cüzdan), the product must match at least one of them.
      if (prodTypes.size > 0) {
        const catTypes = detectProductTypes(pathNorm, pathTokens);
        if (catTypes.size > 0) {
          let sharesType = false;
          for (const ct of catTypes) {
            if (prodTypes.has(ct)) {
              sharesType = true;
              break;
            }
          }
          if (!sharesType) return null;
        }
      }

      // Contradiction guards
      if (!prodIsUnisex) {
        if (prodIsErkek && !prodIsKadin && pathTokens.has("kadın")) return null;
        if (prodIsKadin && !prodIsErkek && pathTokens.has("erkek")) return null;
        if ((prodIsErkek || prodIsKadin) && !prodIsCocuk && (pathTokens.has("çocuk") || pathTokens.has("bebek"))) {
          return null;
        }
        if (prodIsCocuk && !prodIsErkek && pathTokens.has("erkek")) return null;
        if (prodIsCocuk && !prodIsKadin && pathTokens.has("kadın")) return null;
      }
      if (prodIsBagciksiz && (leafTokens.includes("bağcıklı") || pathTokens.has("bağcıklı"))) return null;
      if (prodIsBagcikli && (leafTokens.includes("bağcıksız") || pathTokens.has("bağcıksız"))) return null;
      if (prodIsYazlik && pathTokens.has("kışlık")) return null;
      if (prodIsKislik && pathTokens.has("yazlık")) return null;
      if (titleIsExplicitLeather && leafTokens.some((lt) => LEATHER_CONFLICT_TOKENS.has(lt))) return null;

      let leafScore = 0;
      const matchedReasons: string[] = [];

      // 0c. Always include matching gender's Comfort category for footwear products
      if (prodTypes.has("ayakkabi") && (leafTokens.includes("comfort") || leafTokens.includes("konfor"))) {
        leafScore += 10;
        matchedReasons.push("comfort (sabit)");
      }

      // 1. Direct exact word matches on the category's OWN name
      for (const lt of leafTokens) {
        if (lt.length < 3) continue;
        if (titleTokens.has(lt)) {
          leafScore += 10;
          matchedReasons.push(lt);
        } else if (filterTokens.has(lt)) {
          leafScore += 9;
          matchedReasons.push(lt);
        } else if (descTokens.has(lt)) {
          leafScore += 6;
          matchedReasons.push(lt);
        }
      }

      // 2. Synonym / domain phrase matches on the category's OWN name
      for (const rule of SYNONYM_RULES) {
        const catMatches = rule.catTriggers.some((ct) => hasWordOrPhrase(leafNorm, new Set(leafTokens), ct));
        if (!catMatches) continue;
        const prodMatchesTitle = rule.prodTriggers.some((pt) => hasWordOrPhrase(titleNorm, titleTokens, pt));
        const prodMatchesFilter = rule.prodTriggers.some((pt) => hasWordOrPhrase(filterNorm, filterTokens, pt));
        const prodMatchesDesc =
          !rule.titleOrFilterOnly && rule.prodTriggers.some((pt) => hasWordOrPhrase(descNorm, descTokens, pt));
        if (prodMatchesTitle) {
          leafScore += 10;
          matchedReasons.push(rule.label);
        } else if (prodMatchesFilter) {
          leafScore += 9;
          matchedReasons.push(rule.label);
        } else if (prodMatchesDesc) {
          leafScore += 7;
          matchedReasons.push(rule.label);
        }
      }

      // Crucial: never suggest a child/leaf category solely because its parent folder matched!
      if (leafScore === 0) return null;

      // 3. Parent path alignment bonus (rewards ERKEK > Ayakkabı > Deri over standalone Deri)
      let pathBonus = 0;
      const parentPart = pathNorm.slice(0, Math.max(0, pathNorm.length - leafNorm.length)).trim();
      for (const pt of tokenizeTr(parentPart)) {
        if (pt.length < 3 || STOP_WORDS.has(pt)) continue;
        if (allTokens.has(pt)) {
          pathBonus += 3;
        }
      }

      // Slightly prefer concrete leaf categories over broad parent folders
      const totalScore = leafScore + pathBonus + (isParentFolder ? -2 : 2);
      if (totalScore <= 0) return null;

      return {
        categoryId: cat.category_id,
        name: cat.name,
        fullPath: cat.full_path || cat.name,
        score: totalScore,
        reason: `Eşleşen: ${Array.from(new Set(matchedReasons)).join(", ")}`,
      };
    })
    .filter((s): s is NonNullable<typeof s> => s !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);

  return c.json({ ok: true, data: { suggestions: scored } });
});

/**
 * AI-assisted Turkish e-commerce product description generator.
 * Uses Cloudflare Workers AI binding with clean HTML formatting and deterministic fallback.
 */
app.post("/internal/catalog/suggest-description", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    title?: string;
    modelCode?: string;
    color?: string;
    desi?: number;
    categories?: readonly string[];
    filters?: ReadonlyArray<{ groupName?: string; value?: string }>;
    existingDescription?: string;
  } | null;

  const title = (body?.title ?? "").trim();
  if (!title) {
    return c.json(
      { ok: false, error: { code: "TITLE_REQUIRED", message: "Açıklama önerisi için ürün adı gerekli.", retryable: false } },
      400,
    );
  }

  const color = (body?.color ?? "").trim();
  const categories = (body?.categories ?? []).map((x) => x.trim()).filter(Boolean).slice(0, 12);
  const filters = (body?.filters ?? [])
    .map((f) => ({ groupName: (f.groupName ?? "").trim(), value: (f.value ?? "").trim() }))
    .filter((f) => f.groupName && f.value)
    .slice(0, 20);
  const existingPlain = (body?.existingDescription ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 800);

  const sanitizeGeneratedHtml = (raw: string): string => {
    let html = raw
      .replace(/^```(?:html)?\s*/i, "")
      .replace(/```\s*$/i, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<\/?(?:html|head|body|meta|title)[^>]*>/gi, "")
      .trim();
    if (!html) return "";
    if (!/<(?:p|h3|ul|li)\b/i.test(html)) {
      const paragraphs = html
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => `<p>${p.replace(/\n/g, " ")}</p>`);
      html = paragraphs.join("\n");
    }
    return html;
  };

  const buildFallbackHtml = (): string => {
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const bullets: string[] = [];
    for (const f of filters.slice(0, 5)) {
      bullets.push(`<li><strong>${esc(f.groupName)}:</strong> ${esc(f.value)} özelliği ile gün boyu rahat kullanım sunar.</li>`);
    }
    if (bullets.length === 0) {
      if (color) {
        bullets.push(`<li><strong>Renk &amp; Tasarım:</strong> ${esc(color)} tonuyla farklı kombinlere kolayca uyum sağlar.</li>`);
      }
      bullets.push("<li><strong>Günlük Konfor:</strong> Ergonomik yapısı sayesinde uzun süreli kullanımlarda ayağınızı destekler.</li>");
      bullets.push("<li><strong>Dayanıklı Yapı:</strong> Özenle seçilmiş malzemeleriyle uzun ömürlü kullanım hedefler.</li>");
    }
    return [
      `<p>${esc(title)}, gün boyu konfor ve şıklığı bir arada sunmak üzere tasarlanmıştır. Ergonomik yapısı sayesinde günlük kullanımınızda rahatlıkla tercih edebilirsiniz.</p>`,
      "<h3>Öne Çıkan Özellikler</h3>",
      `<ul>\n${bullets.join("\n")}\n</ul>`,
      "<p>Hafif ve dengeli yapısıyla günün her anında konforlu bir deneyim sunar.</p>",
    ].join("\n");
  };

  const factsLines: string[] = [`Ürün Adı: ${title}`];
  if (color) factsLines.push(`Renk: ${color}`);
  if (categories.length > 0) factsLines.push(`Kategoriler: ${categories.join(", ")}`);
  if (filters.length > 0) {
    factsLines.push(
      `Ürün Özellikleri / Filtreler:\n${filters.map((f) => `- ${f.groupName}: ${f.value}`).join("\n")}`,
    );
  }
  if (existingPlain) {
    factsLines.push(`Mevcut Açıklama Referansı: ${existingPlain}`);
  }

  const systemPrompt = [
    "Sen deneyimli bir Türkçe e-ticaret ürün metni yazarısın.",
    "Verilen ürün bilgilerini kullanarak akıcı, güven veren, satış odaklı ve sade bir HTML ürün açıklaması yaz.",
    "Kurallar:",
    "1. Yalnızca temiz HTML döndür; markdown kod bloğu (```), <html> veya <body> etiketi kullanma.",
    "2. Yapı tam olarak şöyle olsun:",
    "   - 1 giriş paragrafı (<p>...</p>, 2-3 cümle)",
    "   - <h3>Öne Çıkan Özellikler</h3>",
    "   - <ul> içinde 4-5 madde (<li><strong>Başlık:</strong> Kısa açıklama</li>)",
    "   - 1 kısa kapanış paragrafı (<p>...</p>, 1 cümle)",
    "3. Verilmeyen teknik ölçüleri, malzeme yüzdelerini veya marka adlarını uydurma; sadece verilen bilgilerden yola çık.",
    "4. Doğal, profesyonel Türkçe kullan; abartılı pazarlama klişelerinden kaçın.",
  ].join("\n");

  const userPrompt = `Aşağıdaki ürün için Türkçe e-ticaret ürün açıklaması oluştur:\n\n${factsLines.join("\n")}`;

  if (c.env.AI) {
    const modelsToTry = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-3.1-8b-instruct"];
    for (const modelName of modelsToTry) {
      try {
        const aiRes = (await c.env.AI.run(modelName, {
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          max_tokens: 750,
          temperature: 0.45,
        })) as { response?: string; choices?: Array<{ message?: { content?: string } }> } | null;

        const rawText =
          typeof aiRes?.response === "string"
            ? aiRes.response
            : aiRes?.choices?.[0]?.message?.content ?? "";
        const cleanHtml = sanitizeGeneratedHtml(rawText);
        if (cleanHtml.length >= 60) {
          return c.json({ ok: true, data: { descriptionHtml: cleanHtml, provider: "workers-ai" } });
        }
      } catch {
        // Try next model or fallback
      }
    }
  }

  return c.json({ ok: true, data: { descriptionHtml: buildFallbackHtml(), provider: "template" } });
});

/**
 * List synced products/SKUs with search and stock filtering.
 */
app.get("/internal/products", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.query("connectionId")?.trim();
  const q = c.req.query("q")?.trim() ?? "";
  const onlyInStock = c.req.query("onlyInStock") === "1";
  const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "100", 10) || 100, 1), 250);
  const offset = Math.max(Number.parseInt(c.req.query("offset") ?? "0", 10) || 0, 0);

  if (!connectionId) {
    return c.json({ ok: true, data: { items: [], total: 0 } });
  }

  const conditions: string[] = ["tenant_id = ?", "connection_id = ?"];
  const binds: unknown[] = [tenantId, connectionId];

  if (onlyInStock) {
    conditions.push("stock_quantity > 0");
  }
  if (q) {
    conditions.push(
      "(barcode LIKE ? OR product_code LIKE ? OR (product_code || '-' || color_code) LIKE ? OR product_name LIKE ? OR color_name LIKE ? OR color_code LIKE ?)",
    );
    const pattern = `%${q}%`;
    binds.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  await ensureLastMovementColumns(c.env.DB);

  const whereClause = conditions.join(" AND ");
  const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM erp_sku_state WHERE ${whereClause}`)
    .bind(...binds)
    .first<{ cnt: number }>();

  const rows = await c.env.DB.prepare(
    `SELECT connection_id, barcode, product_code, product_name, color_code, color_name,
            size_code, size_name, stock_quantity, site_list_minor, site_sale_minor,
            marketplace_list_minor, marketplace_sale_minor, dealer_minor,
            vat_rate_bps, currency, payload_hash, is_active, last_synced_at,
            last_movement_at, last_movement_source
     FROM erp_sku_state
     WHERE ${whereClause}
     ORDER BY product_code ASC, color_code ASC, size_code ASC
     LIMIT ? OFFSET ?`,
  )
    .bind(...binds, limit, offset)
    .all<{
      connection_id: string;
      barcode: string;
      product_code: string;
      product_name: string;
      color_code: string;
      color_name: string;
      size_code: string;
      size_name: string;
      stock_quantity: number;
      site_list_minor: number;
      site_sale_minor: number;
      marketplace_list_minor: number;
      marketplace_sale_minor: number;
      dealer_minor: number;
      vat_rate_bps: number;
      currency: "TRY" | "USD" | "EUR" | "GBP";
      payload_hash: string;
      is_active: number;
      last_synced_at: string;
      last_movement_at: string | null;
      last_movement_source: string | null;
    }>();

  const items: ErpSkuStateRow[] = rows.results.map((r) => ({
    connectionId: r.connection_id,
    barcode: r.barcode,
    productCode: r.product_code,
    productName: r.product_name,
    colorCode: r.color_code,
    colorName: r.color_name,
    sizeCode: r.size_code,
    sizeName: r.size_name,
    stockQuantity: r.stock_quantity,
    siteListMinor: r.site_list_minor,
    siteSaleMinor: r.site_sale_minor,
    marketplaceListMinor: r.marketplace_list_minor,
    marketplaceSaleMinor: r.marketplace_sale_minor,
    dealerMinor: r.dealer_minor,
    vatRateBps: r.vat_rate_bps,
    currency: r.currency,
    payloadHash: r.payload_hash,
    isActive: r.is_active === 1,
    lastSyncedAt: r.last_synced_at,
    lastMovementAt: r.last_movement_source === "erp_stock_in_v2" ? (r.last_movement_at ?? null) : null,
    lastMovementSource: r.last_movement_source === "erp_stock_in_v2" ? "erp_stock_in" : null,
  }));

  return c.json({ ok: true, data: { items, total: countRow?.cnt ?? items.length } });
});

/**
 * Fast barcode lookup across a connection (or all tenant connections).
 */
app.get("/internal/barcode/:code", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const code = c.req.param("code").trim();
  const connectionId = c.req.query("connectionId")?.trim();

  const query = connectionId
    ? c.env.DB.prepare(
        `SELECT * FROM erp_sku_state WHERE tenant_id = ? AND connection_id = ? AND (barcode = ? OR product_code = ? OR (product_code || '-' || color_code) = ?) LIMIT 25`,
      ).bind(tenantId, connectionId, code, code, code)
    : c.env.DB.prepare(
        `SELECT * FROM erp_sku_state WHERE tenant_id = ? AND (barcode = ? OR product_code = ? OR (product_code || '-' || color_code) = ?) LIMIT 25`,
      ).bind(tenantId, code, code, code);

  const rows = await query.all<{
    connection_id: string;
    barcode: string;
    product_code: string;
    product_name: string;
    color_code: string;
    color_name: string;
    size_code: string;
    size_name: string;
    stock_quantity: number;
    site_list_minor: number;
    site_sale_minor: number;
    marketplace_list_minor: number;
    marketplace_sale_minor: number;
    dealer_minor: number;
    vat_rate_bps: number;
    currency: "TRY" | "USD" | "EUR" | "GBP";
    payload_hash: string;
    is_active: number;
    last_synced_at: string;
  }>();

  const matches: ErpSkuStateRow[] = rows.results.map((r) => ({
    connectionId: r.connection_id,
    barcode: r.barcode,
    productCode: r.product_code,
    productName: r.product_name,
    colorCode: r.color_code,
    colorName: r.color_name,
    sizeCode: r.size_code,
    sizeName: r.size_name,
    stockQuantity: r.stock_quantity,
    siteListMinor: r.site_list_minor,
    siteSaleMinor: r.site_sale_minor,
    marketplaceListMinor: r.marketplace_list_minor,
    marketplaceSaleMinor: r.marketplace_sale_minor,
    dealerMinor: r.dealer_minor,
    vatRateBps: r.vat_rate_bps,
    currency: r.currency,
    payloadHash: r.payload_hash,
    isActive: r.is_active === 1,
    lastSyncedAt: r.last_synced_at,
  }));

  return c.json({ ok: true, data: { matches } });
});

/**
 * Toggle active/passive status for a model+color group directly across connected marketplaces
 * (Trendyol, Hepsiburada, N11) and persist the state in catalog_models.
 */
app.get("/internal/settings/marketplace-toggle", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }
  const tenantId = c.get("tenantId");
  const enabled = await getMarketplaceToggleSetting(c.env.DB, tenantId);
  return c.json({ ok: true, data: { enabled } });
});

app.put("/internal/settings/marketplace-toggle", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }
  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
  if (!body || typeof body.enabled !== "boolean") {
    return c.json(
      { ok: false, error: { code: "INVALID_PAYLOAD", message: "enabled (boolean) alanı gereklidir.", retryable: false } },
      400,
    );
  }
  const enabled = await setMarketplaceToggleSetting(c.env.DB, tenantId, body.enabled);
  return c.json({ ok: true, data: { enabled } });
});

app.post("/internal/marketplace/toggle-active", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "CONFIG_ERROR", message: "DB veya şifreleme anahtarı eksik.", retryable: false } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const settingEnabled = await getMarketplaceToggleSetting(c.env.DB, tenantId);
  if (!settingEnabled) {
    return c.json(
      {
        ok: false,
        error: {
          code: "MARKETPLACE_TOGGLE_DISABLED",
          message: "Pazaryeri aktif/pasif kontrolü Ayarlar ekranından kapatılmış. İşlem yapmak için önce Ayarlar'dan açın.",
          retryable: false,
        },
      },
      403,
    );
  }
  const body = (await c.req.json().catch(() => null)) as {
    connectionId?: string;
    groupKey?: string;
    marketplaceActive?: boolean;
  } | null;

  if (!body?.connectionId || !body.groupKey || typeof body.marketplaceActive !== "boolean") {
    return c.json(
      {
        ok: false,
        error: {
          code: "INVALID_PAYLOAD",
          message: "connectionId, groupKey ve marketplaceActive alanları gereklidir.",
          retryable: false,
        },
      },
      400,
    );
  }

  await ensureMarketplaceActiveColumn(c.env.DB);

  const skuRows = await c.env.DB.prepare(
    `SELECT barcode, product_code, color_code, stock_quantity, marketplace_list_minor, marketplace_sale_minor
     FROM erp_sku_state
     WHERE tenant_id = ? AND connection_id = ?
       AND (product_code || '::' || COALESCE(NULLIF(color_code, ''), NULLIF(color_name, ''), 'STD')) = ?`,
  )
    .bind(tenantId, body.connectionId, body.groupKey)
    .all<{
      barcode: string;
      product_code: string;
      color_code: string;
      stock_quantity: number;
      marketplace_list_minor: number;
      marketplace_sale_minor: number;
    }>();

  if (skuRows.results.length === 0) {
    return c.json(
      { ok: false, error: { code: "NOT_FOUND", message: "Bu model + renk için ERP varyantı bulunamadı.", retryable: false } },
      404,
    );
  }

  const skus: MarketplaceSkuInput[] = skuRows.results.map((r) => ({
    barcode: r.barcode,
    productCode: r.product_code,
    colorCode: r.color_code,
    stockQuantity: r.stock_quantity,
    marketplaceListMinor: r.marketplace_list_minor,
    marketplaceSaleMinor: r.marketplace_sale_minor,
  }));

  if (body.marketplaceActive && !skus.some((s) => s.marketplaceSaleMinor > 0)) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ZERO_MARKETPLACE_PRICE",
          message: "Pazaryeri satış fiyatı 0 TL olan ürün pazaryerlerinde aktif edilemez.",
          retryable: false,
        },
      },
      400,
    );
  }

  const pushOutcome = await pushMarketplaceActiveToggle(
    c.env.DB,
    c.env.ENCRYPTION_KEY,
    tenantId,
    skus,
    body.marketplaceActive,
  );

  if (pushOutcome.channelCount === 0) {
    return c.json(
      {
        ok: false,
        error: {
          code: "NO_MARKETPLACE_CHANNELS",
          message: "Bağlı aktif pazaryeri kanalı (Trendyol, Hepsiburada, N11) bulunamadı. Önce Kanallar & Entegrasyonlar ekranından ekleyin.",
          retryable: false,
        },
      },
      400,
    );
  }

  const succeeded = pushOutcome.results.filter((r) => r.ok);
  const failed = pushOutcome.results.filter((r) => !r.ok);

  if (succeeded.length === 0) {
    const detail = failed.map((f) => `${f.label}: ${f.message}`).join(" | ");
    return c.json(
      {
        ok: false,
        error: {
          code: "MARKETPLACE_TOGGLE_FAILED",
          message: `Pazaryeri güncellemesi başarısız oldu — ${detail}`,
          retryable: true,
        },
      },
      502,
    );
  }

  const firstSku = skuRows.results[0];
  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO catalog_models (
       tenant_id, connection_id, group_key, product_code, color_code, marketplace_active, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, connection_id, group_key) DO UPDATE SET
       marketplace_active = excluded.marketplace_active,
       updated_at = excluded.updated_at`,
  )
    .bind(
      tenantId,
      body.connectionId,
      body.groupKey,
      firstSku?.product_code ?? "",
      firstSku?.color_code ?? "",
      body.marketplaceActive ? 1 : 0,
      nowIso,
    )
    .run()
    .catch(() => null);

  const okSummary = succeeded.map((s) => `${s.label} (${s.message})`).join(", ");
  const failSummary = failed.length > 0 ? ` · Hata: ${failed.map((f) => `${f.label}: ${f.message}`).join(", ")}` : "";
  const data: MarketplaceToggleActiveResponse = {
    groupKey: body.groupKey,
    marketplaceActive: body.marketplaceActive,
    variantCount: skus.length,
    results: pushOutcome.results,
    message: `${body.marketplaceActive ? "Pazaryeri Aktif" : "Pazaryeri Pasif"}: ${okSummary}${failSummary}`,
  };

  return c.json({ ok: true, data });
});

/**
 * Recent sync logs.
 */
app.get("/internal/logs", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.query("connectionId")?.trim();
  const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "40", 10) || 40, 1), 100);

  const stmt = connectionId
    ? c.env.DB.prepare(
        `SELECT id, connection_id, trigger_source, status, fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
         FROM erp_sync_logs WHERE tenant_id = ? AND connection_id = ? ORDER BY created_at DESC LIMIT ?`,
      ).bind(tenantId, connectionId, limit)
    : c.env.DB.prepare(
        `SELECT id, connection_id, trigger_source, status, fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
         FROM erp_sync_logs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`,
      ).bind(tenantId, limit);

  const rows = await stmt.all<{
    id: string;
    connection_id: string;
    trigger_source: ErpSyncLogRow["triggerSource"];
    status: "success" | "partial" | "skipped" | "error";
    fetched_rows: number;
    changed_rows: number;
    zeroed_rows: number;
    error_count: number;
    duration_ms: number;
    message: string;
    created_at: string;
  }>();

  const logs: ErpSyncLogRow[] = rows.results.map((r) => ({
    id: r.id,
    connectionId: r.connection_id,
    triggerSource: r.trigger_source,
    status: r.status,
    fetchedRows: r.fetched_rows,
    changedRows: r.changed_rows,
    zeroedRows: r.zeroed_rows,
    errorCount: r.error_count,
    durationMs: r.duration_ms,
    message: r.message,
    createdAt: r.created_at,
  }));

  return c.json({ ok: true, data: { logs } });
});

/**
 * Recent sync errors.
 */
app.get("/internal/errors", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }

  const tenantId = c.get("tenantId");
  const connectionId = c.req.query("connectionId")?.trim();
  const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "40", 10) || 40, 1), 100);

  const stmt = connectionId
    ? c.env.DB.prepare(
        `SELECT id, connection_id, barcode, stage, error_code, error_message, created_at
         FROM erp_sync_errors WHERE tenant_id = ? AND connection_id = ? ORDER BY created_at DESC LIMIT ?`,
      ).bind(tenantId, connectionId, limit)
    : c.env.DB.prepare(
        `SELECT id, connection_id, barcode, stage, error_code, error_message, created_at
         FROM erp_sync_errors WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`,
      ).bind(tenantId, limit);

  const rows = await stmt.all<{
    id: string;
    connection_id: string;
    barcode: string | null;
    stage: string;
    error_code: string;
    error_message: string;
    created_at: string;
  }>();

  const errors: ErpSyncErrorRow[] = rows.results.map((r) => ({
    id: r.id,
    connectionId: r.connection_id,
    ...(r.barcode ? { barcode: r.barcode } : {}),
    stage: r.stage,
    errorCode: r.error_code,
    errorMessage: r.error_message,
    createdAt: r.created_at,
  }));

  return c.json({ ok: true, data: { errors } });
});

/**
 * Manually drain pending outbox rows to connected T-Soft storefront(s).
 */
app.post("/internal/outbox/drain", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "CONFIG_ERROR", message: "DB veya ENCRYPTION_KEY eksik.", retryable: false } },
      503,
    );
  }
  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => ({}))) as {
    connectionId?: string;
    maxBarcodes?: number;
  };
  const connectionId = body.connectionId?.trim();
  if (!connectionId) {
    return c.json(
      { ok: false, error: { code: "VALIDATION_ERROR", message: "connectionId zorunludur.", retryable: false } },
      400,
    );
  }
  const maxBarcodes = Math.min(Math.max(Number(body.maxBarcodes ?? 20) || 20, 1), 40);
  const result = await drainOutboxToStorefronts(
    c.env.DB,
    c.env.ENCRYPTION_KEY,
    tenantId,
    connectionId,
    "outbox_manual",
    maxBarcodes,
  );
  return c.json({ ok: true, data: result });
});

/**
 * Clear all pending outbox rows for an ERP connection.
 */
app.post("/internal/outbox/clear", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "D1 veritabanı bağlı değil.", retryable: true } },
      503,
    );
  }
  const tenantId = c.get("tenantId");
  const body = (await c.req.json().catch(() => ({}))) as { connectionId?: string };
  const connectionId = body.connectionId?.trim();
  if (!connectionId) {
    return c.json(
      { ok: false, error: { code: "VALIDATION_ERROR", message: "connectionId zorunludur.", retryable: false } },
      400,
    );
  }
  const result = await clearPendingOutbox(c.env.DB, tenantId, connectionId);
  return c.json({ ok: true, data: result });
});

app.route("/internal/storefronts", storefrontRoutes);

export default {
  fetch: app.fetch,

  async scheduled(_controller: ScheduledController, env: ErpConnectBindings, ctx: ExecutionContext): Promise<void> {
    if (!env.DB || !env.ENCRYPTION_KEY) return;
    const logger = createMaskedLogger("erp-connect-cron", crypto.randomUUID());
    const db = env.DB;
    const encryptionKey = env.ENCRYPTION_KEY;

    const activeConns = await db
      .prepare(
        `SELECT id, tenant_id, config_json, last_sync_at
         FROM erp_connections
         WHERE is_enabled = 1 AND auto_sync_enabled = 1`,
      )
      .all<{ id: string; tenant_id: string; config_json: string; last_sync_at: string | null }>();

    const nowMs = Date.now();
    const tasks: Promise<void>[] = [];

    for (const conn of activeConns.results) {
      let intervalMinutes = 5;
      try {
        const cfg = JSON.parse(conn.config_json) as StoredConnectionConfig;
        intervalMinutes = Math.max(5, cfg.syncIntervalMinutes || 5);
      } catch {
        intervalMinutes = 5;
      }

      const lastMs = conn.last_sync_at ? new Date(conn.last_sync_at).getTime() : 0;
      const shouldRunErp = !(lastMs > 0 && nowMs - lastMs < intervalMinutes * 60 * 1000 - 15_000);

      tasks.push(
        (async () => {
          if (shouldRunErp) {
            try {
              const res = await runErpConnectionSync(db, encryptionKey, conn.tenant_id, conn.id, "cron");
              logger.info("Scheduled ERP sync completed", {
                connectionId: conn.id,
                status: res.status,
                fetchedRows: res.fetchedRows,
                changedRows: res.changedRows,
              });
            } catch (err) {
              logger.error("Scheduled ERP sync failed", {
                connectionId: conn.id,
                error: err instanceof Error ? err.message : "unknown",
              });
            }
          }

          try {
            const drainRes = await drainOutboxToStorefronts(
              db,
              encryptionKey,
              conn.tenant_id,
              conn.id,
              "outbox_cron",
              15,
            );
            if (drainRes.processed > 0 || drainRes.superseded > 0) {
              logger.info("Scheduled Outbox push completed", {
                connectionId: conn.id,
                sent: drainRes.sent,
                skipped: drainRes.skipped,
                failed: drainRes.failed,
                remainingPending: drainRes.remainingPending,
              });
            }
          } catch (err) {
            logger.error("Scheduled Outbox push failed", {
              connectionId: conn.id,
              error: err instanceof Error ? err.message : "unknown",
            });
          }

          try {
            const draftRes = await autoCreateMissingDraftProducts(db, encryptionKey, conn.tenant_id, conn.id, 3);
            if (draftRes.created > 0 || draftRes.linked > 0 || draftRes.failed > 0) {
              logger.info("Scheduled auto passive draft sync completed", {
                connectionId: conn.id,
                created: draftRes.created,
                linked: draftRes.linked,
                failed: draftRes.failed,
              });
            }
          } catch (err) {
            logger.error("Scheduled auto passive draft sync failed", {
              connectionId: conn.id,
              error: err instanceof Error ? err.message : "unknown",
            });
          }
        })(),
      );
    }

    ctx.waitUntil(Promise.all(tasks));
  },
};
