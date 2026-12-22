import { Hono, type Context, type Next } from "hono";
import {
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
} from "@omni-commerce/shared-contracts";
import { createMaskedLogger, decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";
import { discoverWsdlSchema, type KorgunConnectionSecrets } from "./adapters/korgun-soap.js";
import {
  runErpConnectionSync,
  type ErpConnectionDbRow,
  type StoredConnectionConfig,
} from "./delta-engine.js";
import { storefrontRoutes } from "./storefront-routes.js";

export interface ErpConnectBindings {
  readonly ENVIRONMENT?: string;
  readonly ENCRYPTION_KEY?: string;
  readonly DB?: D1Database;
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
      trigger_source: "manual" | "cron";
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

  const config: StoredConnectionConfig = {
    soapNamespace: input.soapNamespace.trim(),
    locations: input.locations.map((l) => l.trim()).filter(Boolean),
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
    conditions.push("(barcode LIKE ? OR product_code LIKE ? OR product_name LIKE ? OR color_name LIKE ? OR color_code LIKE ?)");
    const pattern = `%${q}%`;
    binds.push(pattern, pattern, pattern, pattern, pattern);
  }

  const whereClause = conditions.join(" AND ");
  const rows = await c.env.DB.prepare(
    `SELECT connection_id, barcode, product_code, product_name, color_code, color_name,
            size_code, size_name, stock_quantity, site_list_minor, site_sale_minor,
            marketplace_list_minor, marketplace_sale_minor, dealer_minor,
            vat_rate_bps, currency, last_synced_at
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
      images: readonly CatalogImageItem[];
      categoryIds: readonly string[];
      primaryCategoryId: string;
      externalProductId: string;
      externalProductCode: string;
    }
  >();
  const categoryNameMap = new Map<string, string>();

  try {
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
          custom_title: string;
          is_published: number;
          dealer_active: number;
          images_json: string;
          category_ids_json: string;
          primary_category_id: string;
          external_product_id?: string;
          external_product_code?: string;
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
        images,
        categoryIds,
        primaryCategoryId: ov.primary_category_id,
        externalProductId: ov.external_product_id ?? "",
        externalProductCode: ov.external_product_code ?? "",
      });
    }
  } catch {
    // Migration 0005 not yet applied; proceed with ERP-only defaults
  }

  let allModels: ErpGroupedModelRow[] = Array.from(groups.entries()).map(([groupKey, g]) => {
    g.variants.sort(sortSize);
    const legacyKey = `${g.productCode}__${g.colorCode || "STD"}`;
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
      dealerActive: ov ? ov.dealerActive : false,
      ...(primaryCatName ? { primaryCategoryName: primaryCatName } : {}),
      categoryCount: ov?.categoryIds.length ?? 0,
      ...(ov?.externalProductId ? { externalProductId: ov.externalProductId } : {}),
      ...(ov?.externalProductCode ? { externalProductCode: ov.externalProductCode } : {}),
    };
  });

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
      dealerGroupCode: row.dealer_group_code,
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
    return c.json(
      { ok: false, error: { code: "INVALID_CATALOG_INPUT", message: "Geçersiz ürün düzenleme verisi.", retryable: false } },
      422,
    );
  }

  const d = parsed.data;
  const nowIso = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO catalog_models (
       tenant_id, connection_id, group_key, product_code, color_code,
       custom_title, description_html, desi, is_published,
       dealer_active, dealer_group_code, dealer_price_minor,
       images_json, category_ids_json, primary_category_id,
       seo_title, seo_description, seo_slug,
       related_codes_json, filters_json, updated_by, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      d.dealerGroupCode.trim() || "T9",
      d.dealerPriceMinor,
      JSON.stringify(d.images),
      JSON.stringify(d.categoryIds),
      d.primaryCategoryId,
      d.seoTitle.trim(),
      d.seoDescription.trim(),
      d.seoSlug.trim(),
      JSON.stringify(d.relatedCodes),
      JSON.stringify(d.filters),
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

  const haystack = `${body.title} ${body.color ?? ""}`
    .toLocaleLowerCase("tr")
    .replace(/[^a-zçğıöşü0-9\s]/gi, " ");
  const tokens = haystack.split(/\s+/).filter((t) => t.length >= 3);

  const scored = rows.results
    .map((cat) => {
      const target = `${cat.full_path} ${cat.name}`.toLocaleLowerCase("tr");
      let score = 0;
      const matched: string[] = [];
      for (const token of tokens) {
        if (target.includes(token)) {
          score += token.length >= 5 ? 3 : 2;
          matched.push(token);
        }
      }
      return {
        categoryId: cat.category_id,
        name: cat.name,
        fullPath: cat.full_path || cat.name,
        score,
        reason: matched.length > 0 ? `Eşleşen: ${Array.from(new Set(matched)).join(", ")}` : "",
      };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  return c.json({ ok: true, data: { suggestions: scored } });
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
    conditions.push("(barcode LIKE ? OR product_code LIKE ? OR product_name LIKE ? OR color_name LIKE ?)");
    const pattern = `%${q}%`;
    binds.push(pattern, pattern, pattern, pattern);
  }

  const whereClause = conditions.join(" AND ");
  const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM erp_sku_state WHERE ${whereClause}`)
    .bind(...binds)
    .first<{ cnt: number }>();

  const rows = await c.env.DB.prepare(
    `SELECT connection_id, barcode, product_code, product_name, color_code, color_name,
            size_code, size_name, stock_quantity, site_list_minor, site_sale_minor,
            marketplace_list_minor, marketplace_sale_minor, dealer_minor,
            vat_rate_bps, currency, payload_hash, is_active, last_synced_at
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
        `SELECT * FROM erp_sku_state WHERE tenant_id = ? AND connection_id = ? AND (barcode = ? OR product_code = ?) LIMIT 25`,
      ).bind(tenantId, connectionId, code, code)
    : c.env.DB.prepare(
        `SELECT * FROM erp_sku_state WHERE tenant_id = ? AND (barcode = ? OR product_code = ?) LIMIT 25`,
      ).bind(tenantId, code, code);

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
    trigger_source: "manual" | "cron";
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

app.route("/internal/storefronts", storefrontRoutes);

export default {
  fetch: app.fetch,

  async scheduled(_controller: ScheduledController, env: ErpConnectBindings, ctx: ExecutionContext): Promise<void> {
    if (!env.DB || !env.ENCRYPTION_KEY) return;
    const logger = createMaskedLogger("erp-connect-cron", crypto.randomUUID());

    const activeConns = await env.DB.prepare(
      `SELECT id, tenant_id, config_json, last_sync_at
       FROM erp_connections
       WHERE is_enabled = 1 AND auto_sync_enabled = 1`,
    ).all<{ id: string; tenant_id: string; config_json: string; last_sync_at: string | null }>();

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
      if (lastMs > 0 && nowMs - lastMs < intervalMinutes * 60 * 1000 - 15_000) {
        continue;
      }

      tasks.push(
        runErpConnectionSync(env.DB, env.ENCRYPTION_KEY, conn.tenant_id, conn.id, "cron")
          .then((res) => {
            logger.info("Scheduled ERP sync completed", {
              connectionId: conn.id,
              status: res.status,
              fetchedRows: res.fetchedRows,
              changedRows: res.changedRows,
            });
          })
          .catch((err) => {
            logger.error("Scheduled ERP sync failed", {
              connectionId: conn.id,
              error: err instanceof Error ? err.message : "unknown",
            });
          }),
      );
    }

    ctx.waitUntil(Promise.all(tasks));
  },
};
