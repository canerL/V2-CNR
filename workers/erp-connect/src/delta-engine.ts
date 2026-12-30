import type { ErpPriceFieldMapping, ErpProviderCode } from "@omni-commerce/shared-contracts";
import { decryptAesGcm, sha256Hex } from "@omni-commerce/core-security";
import {
  fetchKorgunInventory,
  toStrictMinorUnits,
  type KorgunConnectionSecrets,
  type RawErpProductRow,
} from "./adapters/korgun-soap.js";

export interface StoredConnectionConfig {
  readonly soapNamespace: string;
  readonly locations: readonly string[];
  readonly stockOperation: string;
  readonly catalogOperation: string;
  readonly priceFieldMapping: ErpPriceFieldMapping;
  readonly currency: "TRY" | "USD" | "EUR" | "GBP";
  readonly defaultVatRateBps: number;
  readonly zeroStockMinCatalogCount: number;
  readonly protectZeroPrice: boolean;
  readonly syncIntervalMinutes: number;
}

export interface ErpConnectionDbRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly label: string;
  readonly account_code: string | null;
  readonly provider_code: ErpProviderCode;
  readonly encrypted_secrets: string;
  readonly encryption_iv: string;
  readonly config_json: string;
  readonly is_enabled: number;
  readonly auto_sync_enabled: number;
  readonly last_sync_at: string | null;
  readonly last_sync_status: string | null;
  readonly last_sync_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ExistingSkuState {
  readonly barcode: string;
  readonly stock_quantity: number;
  readonly site_list_minor: number;
  readonly site_sale_minor: number;
  readonly marketplace_list_minor: number;
  readonly marketplace_sale_minor: number;
  readonly dealer_minor: number;
  readonly vat_rate_bps: number;
  readonly currency: string;
  readonly payload_hash: string;
  readonly last_movement_at: string | null;
  readonly last_movement_source: string | null;
  readonly sync_version: number;
  readonly updated_at: string;
}

interface ExistingOutboxRow {
  readonly id: string;
  readonly barcode: string;
  readonly change_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ComparableSkuPayload {
  readonly stockQuantity: number;
  readonly siteListMinor: number;
  readonly siteSaleMinor: number;
  readonly marketplaceListMinor: number;
  readonly marketplaceSaleMinor: number;
  readonly dealerMinor: number;
  readonly vatRateBps: number;
  readonly currency: string;
  readonly payloadHash: string;
}

function compareOutboxPayloadToSkuState(
  outbox: ExistingOutboxRow,
  sku: ComparableSkuPayload,
): "match" | "mismatch" | "unknown" {
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(outbox.payload_json);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "unknown";
    parsed = raw as Record<string, unknown>;
  } catch {
    return "unknown";
  }

  if (typeof parsed.payloadHash === "string" && parsed.payloadHash.trim() !== "") {
    return parsed.payloadHash === sku.payloadHash ? "match" : "mismatch";
  }

  if (outbox.change_type === "stock_zeroed") {
    if (typeof parsed.stockQuantity !== "number" || !Number.isFinite(parsed.stockQuantity)) {
      return "unknown";
    }
    return parsed.stockQuantity === 0 && sku.stockQuantity === 0 ? "match" : "mismatch";
  }

  const numericKeys = [
    ["stockQuantity", sku.stockQuantity],
    ["siteListMinor", sku.siteListMinor],
    ["siteSaleMinor", sku.siteSaleMinor],
    ["marketplaceListMinor", sku.marketplaceListMinor],
    ["marketplaceSaleMinor", sku.marketplaceSaleMinor],
    ["dealerMinor", sku.dealerMinor],
    ["vatRateBps", sku.vatRateBps],
  ] as const;

  for (const [key] of numericKeys) {
    const val = parsed[key];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      return "unknown";
    }
  }

  if (parsed.currency !== undefined && typeof parsed.currency !== "string") {
    return "unknown";
  }
  if (typeof parsed.currency === "string" && parsed.currency !== sku.currency) {
    return "mismatch";
  }

  for (const [key, expected] of numericKeys) {
    if (parsed[key] !== expected) {
      return "mismatch";
    }
  }
  return "match";
}

const ensuredSchemaDbs = new WeakSet<D1Database>();
const DEFAULT_SYNC_LEASE_TTL_MS = 5 * 60 * 1000;
const SYNC_LEASE_KV_KEY = "sync_lease";

interface SyncLeaseState {
  readonly ownerId: string;
  readonly version: number;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
}

export interface SyncExecutionOptions {
  readonly leaseTtlMs?: number | undefined;
}

export async function ensureLastMovementColumns(db: D1Database): Promise<void> {
  if (ensuredSchemaDbs.has(db)) return;
  try {
    await db.prepare(`ALTER TABLE erp_sku_state ADD COLUMN last_movement_at TEXT`).run();
  } catch {
    // Column already exists
  }
  try {
    await db.prepare(`ALTER TABLE erp_sku_state ADD COLUMN last_movement_source TEXT`).run();
  } catch {
    // Column already exists
  }
  try {
    await db.prepare(`ALTER TABLE erp_sku_state ADD COLUMN sync_version INTEGER NOT NULL DEFAULT 0`).run();
  } catch {
    // Column already exists
  }
  ensuredSchemaDbs.add(db);
}

function parseLeaseJson(raw: string | null | undefined): SyncLeaseState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SyncLeaseState>;
    if (
      typeof parsed.ownerId === "string" &&
      typeof parsed.version === "number" &&
      Number.isFinite(parsed.version) &&
      typeof parsed.expiresAtMs === "number" &&
      Number.isFinite(parsed.expiresAtMs)
    ) {
      return {
        ownerId: parsed.ownerId,
        version: parsed.version,
        acquiredAtMs: typeof parsed.acquiredAtMs === "number" ? parsed.acquiredAtMs : 0,
        expiresAtMs: parsed.expiresAtMs,
      };
    }
  } catch {
    // Treat malformed lease as expired so it can be recovered
  }
  return null;
}

async function acquireSyncLease(
  db: D1Database,
  tenantId: string,
  connectionId: string,
  ownerId: string,
  nowMs: number,
  leaseTtlMs: number,
): Promise<{ acquired: true; version: number; leaseValueJson: string } | { acquired: false }> {
  const nowIso = new Date(nowMs).toISOString();
  const initialLease: SyncLeaseState = {
    ownerId,
    version: 1,
    acquiredAtMs: nowMs,
    expiresAtMs: nowMs + leaseTtlMs,
  };
  const initialLeaseJson = JSON.stringify(initialLease);

  const insertRes = await db
    .prepare(
      `INSERT OR IGNORE INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(tenantId, connectionId, SYNC_LEASE_KV_KEY, initialLeaseJson, nowIso)
    .run();

  if ((insertRes.meta?.changes ?? 0) === 1) {
    return { acquired: true, version: 1, leaseValueJson: initialLeaseJson };
  }

  const row = await db
    .prepare(
      `SELECT value_json FROM erp_runtime_kv
       WHERE tenant_id = ? AND connection_id = ? AND kv_key = ? LIMIT 1`,
    )
    .bind(tenantId, connectionId, SYNC_LEASE_KV_KEY)
    .first<{ value_json: string }>();

  if (!row) {
    return { acquired: false };
  }

  const existing = parseLeaseJson(row.value_json);
  if (existing && existing.expiresAtMs > nowMs) {
    return { acquired: false };
  }

  const nextVersion = (existing?.version ?? 0) + 1;
  const nextLease: SyncLeaseState = {
    ownerId,
    version: nextVersion,
    acquiredAtMs: nowMs,
    expiresAtMs: nowMs + leaseTtlMs,
  };
  const nextLeaseJson = JSON.stringify(nextLease);

  const updateRes = await db
    .prepare(
      `UPDATE erp_runtime_kv
       SET value_json = ?, updated_at = ?
       WHERE tenant_id = ? AND connection_id = ? AND kv_key = ? AND value_json = ?`,
    )
    .bind(nextLeaseJson, nowIso, tenantId, connectionId, SYNC_LEASE_KV_KEY, row.value_json)
    .run();

  if ((updateRes.meta?.changes ?? 0) === 1) {
    return { acquired: true, version: nextVersion, leaseValueJson: nextLeaseJson };
  }
  return { acquired: false };
}

async function verifySyncLeaseOwnership(
  db: D1Database,
  tenantId: string,
  connectionId: string,
  ownerId: string,
  version: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT value_json FROM erp_runtime_kv
       WHERE tenant_id = ? AND connection_id = ? AND kv_key = ? LIMIT 1`,
    )
    .bind(tenantId, connectionId, SYNC_LEASE_KV_KEY)
    .first<{ value_json: string }>();
  const current = parseLeaseJson(row?.value_json);
  if (!current) return false;
  return current.ownerId === ownerId && current.version === version && current.expiresAtMs > Date.now();
}

async function releaseSyncLease(
  db: D1Database,
  tenantId: string,
  connectionId: string,
  ownerId: string,
  version: number,
): Promise<void> {
  const row = await db
    .prepare(
      `SELECT value_json FROM erp_runtime_kv
       WHERE tenant_id = ? AND connection_id = ? AND kv_key = ? LIMIT 1`,
    )
    .bind(tenantId, connectionId, SYNC_LEASE_KV_KEY)
    .first<{ value_json: string }>();
  const current = parseLeaseJson(row?.value_json);
  if (!row || !current || current.ownerId !== ownerId || current.version !== version) {
    return;
  }
  const released: SyncLeaseState = {
    ownerId,
    version,
    acquiredAtMs: current.acquiredAtMs,
    expiresAtMs: 0,
  };
  await db
    .prepare(
      `UPDATE erp_runtime_kv
       SET value_json = ?, updated_at = ?
       WHERE tenant_id = ? AND connection_id = ? AND kv_key = ? AND value_json = ?`,
    )
    .bind(JSON.stringify(released), new Date().toISOString(), tenantId, connectionId, SYNC_LEASE_KV_KEY, row.value_json)
    .run();
}

export interface SyncExecutionResult {
  readonly status: "success" | "partial" | "skipped" | "error";
  readonly fetchedRows: number;
  readonly changedRows: number;
  readonly zeroedRows: number;
  readonly errorCount: number;
  readonly recoveredOutboxRows?: number;
  readonly unverifiedOutboxRows?: number;
  readonly durationMs: number;
  readonly message: string;
}

type StrictPricePickResult =
  | { readonly ok: true; readonly minor: number }
  | { readonly ok: false; readonly reason: string };

function pickPriceMinorStrict(
  row: RawErpProductRow,
  fieldName: string,
  previousMinor: number,
  protectZeroPrice: boolean,
): StrictPricePickResult {
  const direct = row.fields[fieldName];
  let raw = direct;
  if (raw === undefined) {
    const target = fieldName.toLowerCase();
    for (const [k, v] of Object.entries(row.fields)) {
      if (k.toLowerCase() === target) {
        raw = v;
        break;
      }
    }
  }
  const parsed = toStrictMinorUnits(raw);
  if (parsed.kind === "invalid") {
    return { ok: false, reason: `${fieldName} geçersiz fiyat (${parsed.raw})` };
  }
  const parsedMinor = parsed.kind === "valid" ? parsed.minor : 0;
  if (parsedMinor === 0 && protectZeroPrice && previousMinor > 0) {
    return { ok: true, minor: previousMinor };
  }
  return { ok: true, minor: parsedMinor };
}

async function runBatchedStatementsGuarded(
  db: D1Database,
  statementGroups: ReadonlyArray<readonly D1PreparedStatement[]>,
  verifyOwnership: () => Promise<boolean>,
  maxBatchSize = 50,
): Promise<boolean> {
  let batchIndex = 0;
  let currentBatch: D1PreparedStatement[] = [];

  const flushBatch = async (): Promise<boolean> => {
    if (currentBatch.length === 0) return true;
    if (batchIndex > 0 && !(await verifyOwnership())) {
      return false;
    }
    await db.batch(currentBatch);
    batchIndex += 1;
    currentBatch = [];
    return true;
  };

  for (const group of statementGroups) {
    if (group.length === 0) continue;
    if (currentBatch.length > 0 && currentBatch.length + group.length > maxBatchSize) {
      if (!(await flushBatch())) {
        return false;
      }
    }
    currentBatch.push(...group);
  }

  return flushBatch();
}

const LEASE_OWNER_VERSION_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM erp_runtime_kv
  WHERE tenant_id = ? AND connection_id = ? AND kv_key = ? AND value_json = ?
)`;

const LEASE_OWNERSHIP_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM erp_runtime_kv
  WHERE tenant_id = ? AND connection_id = ? AND kv_key = ? AND value_json = ?
    AND CAST(json_extract(value_json, '$.expiresAtMs') AS INTEGER) > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
)`;

export async function runErpConnectionSync(
  db: D1Database,
  encryptionKey: string,
  tenantId: string,
  connectionId: string,
  triggerSource: "manual" | "cron",
  options?: SyncExecutionOptions,
): Promise<SyncExecutionResult> {
  const startedAt = Date.now();
  const nowIso = new Date(startedAt).toISOString();
  const leaseTtlMs = Math.max(10, options?.leaseTtlMs ?? DEFAULT_SYNC_LEASE_TTL_MS);
  const leaseOwnerId = crypto.randomUUID();

  await ensureLastMovementColumns(db);

  const conn = await db
    .prepare(`SELECT * FROM erp_connections WHERE id = ? AND tenant_id = ? LIMIT 1`)
    .bind(connectionId, tenantId)
    .first<ErpConnectionDbRow>();

  if (!conn) {
    throw new Error("ERP bağlantısı bulunamadı.");
  }

  const lease = await acquireSyncLease(db, tenantId, connectionId, leaseOwnerId, startedAt, leaseTtlMs);
  if (!lease.acquired) {
    return {
      status: "skipped",
      fetchedRows: 0,
      changedRows: 0,
      zeroedRows: 0,
      errorCount: 0,
      durationMs: Date.now() - startedAt,
      message: "Bu ERP bağlantısı için aktif bir senkronizasyon zaten çalışıyor; mükerrer çekim atlandı.",
    };
  }
  const syncVersion = lease.version;
  const leaseValueJson = lease.leaseValueJson;
  const leaseGuardBinds = [tenantId, connectionId, SYNC_LEASE_KV_KEY, leaseValueJson] as const;

  const config = JSON.parse(conn.config_json) as StoredConnectionConfig;

  try {
    const decryptedJson = await decryptAesGcm(conn.encrypted_secrets, conn.encryption_iv, encryptionKey);
    const secrets = JSON.parse(decryptedJson) as KorgunConnectionSecrets;

    if (conn.provider_code !== "korgun_soap") {
      throw new Error(`Bu ERP adaptörü henüz aktif değil: ${conn.provider_code}`);
    }

    // Load cached WSDL parameter map if available
    const kvRow = await db
      .prepare(
        `SELECT value_json FROM erp_runtime_kv WHERE tenant_id = ? AND connection_id = ? AND kv_key = 'wsdl_param_map' LIMIT 1`,
      )
      .bind(tenantId, connectionId)
      .first<{ value_json: string }>();

    const cachedParamMap = kvRow
      ? (JSON.parse(kvRow.value_json) as Record<string, readonly string[]>)
      : undefined;

    const fetched = await fetchKorgunInventory(
      secrets,
      {
        soapNamespace: config.soapNamespace,
        locations: config.locations,
        stockOperation: config.stockOperation,
        catalogOperation: config.catalogOperation,
      },
      cachedParamMap,
    );

    // Verify lease ownership after potentially slow SOAP fetch so a stale run never overwrites newer state
    if (!(await verifySyncLeaseOwnership(db, tenantId, connectionId, leaseOwnerId, syncVersion))) {
      return {
        status: "skipped",
        fetchedRows: fetched.rows.length,
        changedRows: 0,
        zeroedRows: 0,
        errorCount: 0,
        durationMs: Date.now() - startedAt,
        message: "Senkronizasyon kilidi süresi doldu veya daha yeni bir çekim devraldı; bayat veri yazılmadı.",
      };
    }

    const locationRowCountEntries = Object.entries(fetched.locationRowCounts);
    if (locationRowCountEntries.length > 1) {
      const prevLocCountsRow = await db
        .prepare(
          `SELECT value_json FROM erp_runtime_kv WHERE tenant_id = ? AND connection_id = ? AND kv_key = ? LIMIT 1`,
        )
        .bind(tenantId, connectionId, "location_row_counts")
        .first<{ value_json: string }>();

      let prevLocCounts: Record<string, unknown> = {};
      if (prevLocCountsRow?.value_json) {
        try {
          const parsedPrev: unknown = JSON.parse(prevLocCountsRow.value_json);
          if (parsedPrev && typeof parsedPrev === "object" && !Array.isArray(parsedPrev)) {
            prevLocCounts = parsedPrev as Record<string, unknown>;
          }
        } catch {
          prevLocCounts = {};
        }
      }

      for (const [locCode, currentCount] of locationRowCountEntries) {
        const prevVal = prevLocCounts[locCode];
        const prevCount = typeof prevVal === "number" && Number.isFinite(prevVal) ? prevVal : 0;
        if (prevCount > 0 && currentCount === 0) {
          throw new Error(
            `'${locCode}' deposundan ürün gelmedi; stoklar değiştirilmedi. Bu depo artık kullanılmıyorsa ERP bağlantı ayarından çıkarın.`,
          );
        }
      }
    }

    if (fetched.discoveredParamMap) {
      const wsdlRes = await db
        .prepare(
          `INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json, updated_at)
           SELECT ?, ?, 'wsdl_param_map', ?, ?
           WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}
           ON CONFLICT(tenant_id, connection_id, kv_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at
           WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}`,
        )
        .bind(
          tenantId,
          connectionId,
          JSON.stringify(fetched.discoveredParamMap),
          nowIso,
          ...leaseGuardBinds,
          ...leaseGuardBinds,
        )
        .run();
      if ((wsdlRes.meta?.changes ?? 0) === 0) {
        return {
          status: "skipped",
          fetchedRows: fetched.rows.length,
          changedRows: 0,
          zeroedRows: 0,
          errorCount: 0,
          durationMs: Date.now() - startedAt,
          message: "Senkronizasyon kilidi yazma aşamasında kaybedildi; bayat veri yazılmadı.",
        };
      }
    }

    // Load current SKU state and outbox history for this tenant + connection
    const [existingRes, outboxRes] = await Promise.all([
      db
        .prepare(
          `SELECT barcode, stock_quantity, site_list_minor, site_sale_minor,
                  marketplace_list_minor, marketplace_sale_minor, dealer_minor,
                  vat_rate_bps, currency, payload_hash, last_movement_at, last_movement_source,
                  sync_version, updated_at
           FROM erp_sku_state
           WHERE tenant_id = ? AND connection_id = ?`,
        )
        .bind(tenantId, connectionId)
        .all<ExistingSkuState>(),
      db
        .prepare(
          `SELECT id, barcode, change_type, payload_json, status, created_at, updated_at
           FROM erp_sync_outbox
           WHERE tenant_id = ? AND connection_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .bind(tenantId, connectionId)
        .all<ExistingOutboxRow>(),
    ]);

    const existingMap = new Map<string, ExistingSkuState>();
    for (const row of existingRes.results) {
      existingMap.set(row.barcode, row);
    }

    const outboxByBarcode = new Map<string, ExistingOutboxRow[]>();
    for (const ob of outboxRes.results) {
      const list = outboxByBarcode.get(ob.barcode);
      if (list) list.push(ob);
      else outboxByBarcode.set(ob.barcode, [ob]);
    }

    const seenBarcodes = new Set<string>();
    const writeStatementGroups: Array<readonly D1PreparedStatement[]> = [];
    let changedRows = 0;
    let quarantinedRows = 0;
    let recoveredOutboxRows = 0;
    let unverifiedOutboxRows = 0;

    for (const row of fetched.rows) {
      seenBarcodes.add(row.barcode);
      const prev = existingMap.get(row.barcode);

      const rowErrors: string[] = [...(row.validationErrors ?? [])];

      const siteListRes = pickPriceMinorStrict(
        row,
        config.priceFieldMapping.siteListField,
        prev?.site_list_minor ?? 0,
        config.protectZeroPrice,
      );
      if (!siteListRes.ok) rowErrors.push(siteListRes.reason);

      const siteSaleRes = pickPriceMinorStrict(
        row,
        config.priceFieldMapping.siteSaleField,
        prev?.site_sale_minor ?? 0,
        config.protectZeroPrice,
      );
      if (!siteSaleRes.ok) rowErrors.push(siteSaleRes.reason);

      const marketplaceListRes = pickPriceMinorStrict(
        row,
        config.priceFieldMapping.marketplaceListField,
        prev?.marketplace_list_minor ?? 0,
        config.protectZeroPrice,
      );
      if (!marketplaceListRes.ok) rowErrors.push(marketplaceListRes.reason);

      const marketplaceSaleRes = pickPriceMinorStrict(
        row,
        config.priceFieldMapping.marketplaceSaleField,
        prev?.marketplace_sale_minor ?? 0,
        config.protectZeroPrice,
      );
      if (!marketplaceSaleRes.ok) rowErrors.push(marketplaceSaleRes.reason);

      const dealerRes = pickPriceMinorStrict(
        row,
        config.priceFieldMapping.dealerField,
        prev?.dealer_minor ?? 0,
        config.protectZeroPrice,
      );
      if (!dealerRes.ok) rowErrors.push(dealerRes.reason);

      if (rowErrors.length > 0 || !siteListRes.ok || !siteSaleRes.ok || !marketplaceListRes.ok || !marketplaceSaleRes.ok || !dealerRes.ok) {
        quarantinedRows += 1;
        writeStatementGroups.push([
          db
            .prepare(
              `INSERT INTO erp_sync_errors (
                 id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at
               )
               SELECT ?, ?, ?, ?, 'row_validation', 'ERP_INVALID_NUMERIC_FIELD', ?, ?
               WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}`,
            )
            .bind(
              crypto.randomUUID(),
              tenantId,
              connectionId,
              row.barcode,
              rowErrors.join("; ").slice(0, 500),
              nowIso,
              ...leaseGuardBinds,
            ),
        ]);
        continue;
      }

      const siteListMinor = siteListRes.minor;
      const siteSaleMinor = siteSaleRes.minor;
      const marketplaceListMinor = marketplaceListRes.minor;
      const marketplaceSaleMinor = marketplaceSaleRes.minor;
      const dealerMinor = dealerRes.minor;

      const vatRateBps =
        row.vatRatePercent !== null && row.vatRatePercent >= 0
          ? Math.round(row.vatRatePercent * 100)
          : (prev?.vat_rate_bps ?? config.defaultVatRateBps);

      const effectiveStockQuantity = row.hasStockField ? row.stockQuantity : (prev?.stock_quantity ?? 0);

      const hashInput = [
        row.productName,
        effectiveStockQuantity,
        siteListMinor,
        siteSaleMinor,
        marketplaceListMinor,
        marketplaceSaleMinor,
        dealerMinor,
        vatRateBps,
      ].join("|");
      const payloadHash = await sha256Hex(hashInput);
      // When stock increases, clear cached stock-in date so the next open fetches the exact Alış İrsaliye Dahili date from ERP
      const stockIncreased = prev !== undefined && effectiveStockQuantity > prev.stock_quantity;
      const effectiveLastMovementAt = stockIncreased ? null : (prev?.last_movement_at ?? null);
      const effectiveLastMovementSource = stockIncreased ? null : (prev?.last_movement_source ?? null);

      if (!prev || prev.payload_hash !== payloadHash) {
        changedRows += 1;
        writeStatementGroups.push([
          db
            .prepare(
              `INSERT INTO erp_sku_state (
                 tenant_id, connection_id, barcode, product_code, product_name,
                 color_code, color_name, size_code, size_name,
                 stock_quantity, site_list_minor, site_sale_minor,
                 marketplace_list_minor, marketplace_sale_minor, dealer_minor,
                 vat_rate_bps, currency, payload_hash, is_active, last_synced_at,
                 last_movement_at, last_movement_source, sync_version, updated_at
               )
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?
               WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}
               ON CONFLICT(tenant_id, connection_id, barcode) DO UPDATE SET
                 product_code = excluded.product_code,
                 product_name = excluded.product_name,
                 color_code = excluded.color_code,
                 color_name = excluded.color_name,
                 size_code = excluded.size_code,
                 size_name = excluded.size_name,
                 stock_quantity = excluded.stock_quantity,
                 site_list_minor = excluded.site_list_minor,
                 site_sale_minor = excluded.site_sale_minor,
                 marketplace_list_minor = excluded.marketplace_list_minor,
                 marketplace_sale_minor = excluded.marketplace_sale_minor,
                 dealer_minor = excluded.dealer_minor,
                 vat_rate_bps = excluded.vat_rate_bps,
                 currency = excluded.currency,
                 payload_hash = excluded.payload_hash,
                 is_active = 1,
                 last_synced_at = excluded.last_synced_at,
                 last_movement_at = excluded.last_movement_at,
                 last_movement_source = excluded.last_movement_source,
                 sync_version = excluded.sync_version,
                 updated_at = excluded.updated_at
               WHERE excluded.sync_version >= erp_sku_state.sync_version
                 AND ${LEASE_OWNERSHIP_EXISTS_SQL}`,
            )
            .bind(
              tenantId,
              connectionId,
              row.barcode,
              row.productCode,
              row.productName,
              row.colorCode,
              row.colorName,
              row.sizeCode,
              row.sizeName,
              effectiveStockQuantity,
              siteListMinor,
              siteSaleMinor,
              marketplaceListMinor,
              marketplaceSaleMinor,
              dealerMinor,
              vatRateBps,
              config.currency,
              payloadHash,
              nowIso,
              effectiveLastMovementAt,
              effectiveLastMovementSource,
              syncVersion,
              nowIso,
              ...leaseGuardBinds,
              ...leaseGuardBinds,
            ),
          db
            .prepare(
              `INSERT INTO erp_sync_outbox (
                 id, tenant_id, connection_id, target_channel, barcode, change_type, payload_json, status, created_at, updated_at
               )
               SELECT ?, ?, ?, 'all', ?, ?, ?, 'pending', ?, ?
               WHERE ${LEASE_OWNER_VERSION_EXISTS_SQL}
                 AND EXISTS (
                   SELECT 1 FROM erp_sku_state
                   WHERE tenant_id = ? AND connection_id = ? AND barcode = ? AND sync_version = ? AND payload_hash = ?
                 )`,
            )
            .bind(
              crypto.randomUUID(),
              tenantId,
              connectionId,
              row.barcode,
              prev ? "sku_updated" : "sku_created",
              JSON.stringify({
                barcode: row.barcode,
                stockQuantity: effectiveStockQuantity,
                siteListMinor,
                siteSaleMinor,
                marketplaceListMinor,
                marketplaceSaleMinor,
                dealerMinor,
                vatRateBps,
                currency: config.currency,
                payloadHash,
              }),
              nowIso,
              nowIso,
              ...leaseGuardBinds,
              tenantId,
              connectionId,
              row.barcode,
              syncVersion,
              payloadHash,
            ),
        ]);
      } else {
        const skuPayload: ComparableSkuPayload = {
          stockQuantity: effectiveStockQuantity,
          siteListMinor,
          siteSaleMinor,
          marketplaceListMinor,
          marketplaceSaleMinor,
          dealerMinor,
          vatRateBps,
          currency: config.currency,
          payloadHash,
        };
        const barcodeOutbox = outboxByBarcode.get(row.barcode);
        const latestOutbox = barcodeOutbox && barcodeOutbox.length > 0 ? barcodeOutbox[barcodeOutbox.length - 1] : undefined;

        const hasMatchingActiveOutbox =
          barcodeOutbox?.some(
            (ob) =>
              (ob.status === "pending" || ob.status === "processing") &&
              compareOutboxPayloadToSkuState(ob, skuPayload) === "match",
          ) ?? false;

        if (hasMatchingActiveOutbox) {
          continue;
        }

        if (latestOutbox) {
          const cmp = compareOutboxPayloadToSkuState(latestOutbox, skuPayload);
          if (cmp === "match") {
            // Already queued, sent, cleared, or handled for this exact stock/price state
            continue;
          }

          const prevUpdatedMs = Date.parse(prev.updated_at);
          const latestOutboxCreatedMs = Date.parse(latestOutbox.created_at);
          if (cmp === "mismatch" && Number.isFinite(prevUpdatedMs) && Number.isFinite(latestOutboxCreatedMs) && prevUpdatedMs > latestOutboxCreatedMs) {
            // Definitively proven: outbox history exists for an older state and erp_sku_state was updated later without an outbox entry
            recoveredOutboxRows += 1;
            writeStatementGroups.push([
              db
                .prepare(
                  `INSERT INTO erp_sync_outbox (
                     id, tenant_id, connection_id, target_channel, barcode, change_type, payload_json, status, created_at, updated_at
                   )
                   SELECT ?, ?, ?, 'all', ?, 'sku_updated', ?, 'pending', ?, ?
                   WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}
                     AND EXISTS (
                       SELECT 1 FROM erp_sku_state
                       WHERE tenant_id = ? AND connection_id = ? AND barcode = ? AND sync_version = ? AND payload_hash = ?
                     )
                     AND NOT EXISTS (
                       SELECT 1 FROM erp_sync_outbox
                       WHERE tenant_id = ? AND connection_id = ? AND barcode = ? AND created_at > ?
                     )`,
                )
                .bind(
                  crypto.randomUUID(),
                  tenantId,
                  connectionId,
                  row.barcode,
                  JSON.stringify({
                    barcode: row.barcode,
                    stockQuantity: effectiveStockQuantity,
                    siteListMinor,
                    siteSaleMinor,
                    marketplaceListMinor,
                    marketplaceSaleMinor,
                    dealerMinor,
                    vatRateBps,
                    currency: config.currency,
                    payloadHash,
                    recoveredMissingOutbox: true,
                  }),
                  nowIso,
                  nowIso,
                  ...leaseGuardBinds,
                  tenantId,
                  connectionId,
                  row.barcode,
                  prev.sync_version,
                  payloadHash,
                  tenantId,
                  connectionId,
                  row.barcode,
                  latestOutbox.created_at,
                ),
            ]);
            continue;
          }
        }

        // Cannot definitively verify send status (no outbox history, unparseable payload, or ambiguous timestamp): do NOT auto-resend; report instead.
        unverifiedOutboxRows += 1;
        const hashTag = payloadHash.slice(0, 12);
        const reportReason = !latestOutbox
          ? `Kuyruk kaydı bulunamadı (hash:${hashTag}); gönderim durumu kesin doğrulanamadığı için otomatik yeniden gönderim yapılmadı.`
          : `Kuyruk gönderim durumu kesin doğrulanamadı (hash:${hashTag}); otomatik yeniden gönderim yapılmadı.`;
        writeStatementGroups.push([
          db
            .prepare(
              `INSERT INTO erp_sync_errors (
                 id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at
               )
               SELECT ?, ?, ?, ?, 'outbox_recovery', 'ERP_OUTBOX_STATUS_UNVERIFIED', ?, ?
               WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}
                 AND NOT EXISTS (
                   SELECT 1 FROM erp_sync_errors
                   WHERE tenant_id = ? AND connection_id = ? AND barcode = ?
                     AND stage = 'outbox_recovery' AND error_code = 'ERP_OUTBOX_STATUS_UNVERIFIED'
                     AND error_message LIKE ?
                 )`,
            )
            .bind(
              crypto.randomUUID(),
              tenantId,
              connectionId,
              row.barcode,
              reportReason,
              nowIso,
              ...leaseGuardBinds,
              tenantId,
              connectionId,
              row.barcode,
              `%hash:${hashTag}%`,
            ),
        ]);
      }
    }

    // Zero-stock protection guard: only zero out missing SKUs when catalog count meets minimum threshold (at least 1)
    let zeroedRows = 0;
    let guardNote = "";
    const effectiveMinCatalog = Math.max(1, config.zeroStockMinCatalogCount);

    if (fetched.rows.length >= effectiveMinCatalog) {
      for (const [barcode, prev] of existingMap.entries()) {
        if (!seenBarcodes.has(barcode) && prev.stock_quantity > 0) {
          zeroedRows += 1;
          const zeroHash = await sha256Hex(
            [
              0,
              prev.site_list_minor,
              prev.site_sale_minor,
              prev.marketplace_list_minor,
              prev.marketplace_sale_minor,
              prev.dealer_minor,
              prev.vat_rate_bps,
            ].join("|"),
          );

          writeStatementGroups.push([
            db
              .prepare(
                `UPDATE erp_sku_state
                 SET stock_quantity = 0, payload_hash = ?, sync_version = ?, last_synced_at = ?, updated_at = ?
                 WHERE tenant_id = ? AND connection_id = ? AND barcode = ? AND sync_version <= ?
                   AND ${LEASE_OWNERSHIP_EXISTS_SQL}`,
              )
              .bind(
                zeroHash,
                syncVersion,
                nowIso,
                nowIso,
                tenantId,
                connectionId,
                barcode,
                syncVersion,
                ...leaseGuardBinds,
              ),
            db
              .prepare(
                `INSERT INTO erp_sync_outbox (
                   id, tenant_id, connection_id, target_channel, barcode, change_type, payload_json, status, created_at, updated_at
                 )
                 SELECT ?, ?, ?, 'all', ?, 'stock_zeroed', ?, 'pending', ?, ?
                 WHERE ${LEASE_OWNER_VERSION_EXISTS_SQL}
                   AND EXISTS (
                     SELECT 1 FROM erp_sku_state
                     WHERE tenant_id = ? AND connection_id = ? AND barcode = ? AND sync_version = ? AND stock_quantity = 0 AND payload_hash = ?
                   )`,
              )
              .bind(
                crypto.randomUUID(),
                tenantId,
                connectionId,
                barcode,
                JSON.stringify({ barcode, stockQuantity: 0, payloadHash: zeroHash }),
                nowIso,
                nowIso,
                ...leaseGuardBinds,
                tenantId,
                connectionId,
                barcode,
                syncVersion,
                zeroHash,
              ),
          ]);
        } else if (!seenBarcodes.has(barcode) && prev.stock_quantity === 0) {
          const zeroSkuPayload: ComparableSkuPayload = {
            stockQuantity: 0,
            siteListMinor: prev.site_list_minor,
            siteSaleMinor: prev.site_sale_minor,
            marketplaceListMinor: prev.marketplace_list_minor,
            marketplaceSaleMinor: prev.marketplace_sale_minor,
            dealerMinor: prev.dealer_minor,
            vatRateBps: prev.vat_rate_bps,
            currency: prev.currency || config.currency,
            payloadHash: prev.payload_hash,
          };
          const barcodeOutbox = outboxByBarcode.get(barcode);
          const latestOutbox =
            barcodeOutbox && barcodeOutbox.length > 0 ? barcodeOutbox[barcodeOutbox.length - 1] : undefined;

          const hasMatchingActiveOutbox =
            barcodeOutbox?.some(
              (ob) =>
                (ob.status === "pending" || ob.status === "processing") &&
                compareOutboxPayloadToSkuState(ob, zeroSkuPayload) === "match",
            ) ?? false;

          if (hasMatchingActiveOutbox) {
            continue;
          }

          if (latestOutbox) {
            const cmp = compareOutboxPayloadToSkuState(latestOutbox, zeroSkuPayload);
            if (cmp === "match") {
              // Already queued, sent, cleared, or handled for stock_quantity = 0
              continue;
            }

            const prevUpdatedMs = Date.parse(prev.updated_at);
            const latestOutboxCreatedMs = Date.parse(latestOutbox.created_at);
            if (
              cmp === "mismatch" &&
              Number.isFinite(prevUpdatedMs) &&
              Number.isFinite(latestOutboxCreatedMs) &&
              prevUpdatedMs > latestOutboxCreatedMs
            ) {
              // Definitively proven: outbox history exists for a non-zero state and erp_sku_state was zeroed later without a stock_zeroed outbox entry
              recoveredOutboxRows += 1;
              writeStatementGroups.push([
                db
                  .prepare(
                    `INSERT INTO erp_sync_outbox (
                       id, tenant_id, connection_id, target_channel, barcode, change_type, payload_json, status, created_at, updated_at
                     )
                     SELECT ?, ?, ?, 'all', ?, 'stock_zeroed', ?, 'pending', ?, ?
                     WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}
                       AND EXISTS (
                         SELECT 1 FROM erp_sku_state
                         WHERE tenant_id = ? AND connection_id = ? AND barcode = ? AND sync_version = ? AND stock_quantity = 0 AND payload_hash = ?
                       )
                       AND NOT EXISTS (
                         SELECT 1 FROM erp_sync_outbox
                         WHERE tenant_id = ? AND connection_id = ? AND barcode = ? AND created_at > ?
                       )`,
                  )
                  .bind(
                    crypto.randomUUID(),
                    tenantId,
                    connectionId,
                    barcode,
                    JSON.stringify({
                      barcode,
                      stockQuantity: 0,
                      payloadHash: prev.payload_hash,
                      recoveredMissingOutbox: true,
                    }),
                    nowIso,
                    nowIso,
                    ...leaseGuardBinds,
                    tenantId,
                    connectionId,
                    barcode,
                    prev.sync_version,
                    prev.payload_hash,
                    tenantId,
                    connectionId,
                    barcode,
                    latestOutbox.created_at,
                  ),
              ]);
              continue;
            }
          }

          // Cannot definitively verify zero-stock send status: do NOT auto-resend; report instead.
          unverifiedOutboxRows += 1;
          const hashTag = prev.payload_hash.slice(0, 12);
          const reportReason = !latestOutbox
            ? `Sıfır stok kuyruk kaydı bulunamadı (hash:${hashTag}); gönderim durumu kesin doğrulanamadığı için otomatik yeniden gönderim yapılmadı.`
            : `Sıfır stok kuyruk gönderim durumu kesin doğrulanamadı (hash:${hashTag}); otomatik yeniden gönderim yapılmadı.`;
          writeStatementGroups.push([
            db
              .prepare(
                `INSERT INTO erp_sync_errors (
                   id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at
                 )
                 SELECT ?, ?, ?, ?, 'outbox_recovery', 'ERP_OUTBOX_STATUS_UNVERIFIED', ?, ?
                 WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}
                   AND NOT EXISTS (
                     SELECT 1 FROM erp_sync_errors
                     WHERE tenant_id = ? AND connection_id = ? AND barcode = ?
                       AND stage = 'outbox_recovery' AND error_code = 'ERP_OUTBOX_STATUS_UNVERIFIED'
                       AND error_message LIKE ?
                   )`,
              )
              .bind(
                crypto.randomUUID(),
                tenantId,
                connectionId,
                barcode,
                reportReason,
                nowIso,
                ...leaseGuardBinds,
                tenantId,
                connectionId,
                barcode,
                `%hash:${hashTag}%`,
              ),
          ]);
        }
      }
    } else if (existingMap.size > 0 && effectiveMinCatalog > 0) {
      guardNote = ` (Sıfır stok koruması devrede: gelen ${fetched.rows.length} satır < eşik ${effectiveMinCatalog})`;
    }

    // Final ownership check immediately before committing writes
    if (!(await verifySyncLeaseOwnership(db, tenantId, connectionId, leaseOwnerId, syncVersion))) {
      return {
        status: "skipped",
        fetchedRows: fetched.rows.length,
        changedRows: 0,
        zeroedRows: 0,
        errorCount: 0,
        durationMs: Date.now() - startedAt,
        message: "Senkronizasyon kilidi yazma aşamasında kaybedildi; bayat veri yazılmadı.",
      };
    }

    const writesCommitted = await runBatchedStatementsGuarded(
      db,
      writeStatementGroups,
      () => verifySyncLeaseOwnership(db, tenantId, connectionId, leaseOwnerId, syncVersion),
      50,
    );

    if (!writesCommitted || !(await verifySyncLeaseOwnership(db, tenantId, connectionId, leaseOwnerId, syncVersion))) {
      return {
        status: "skipped",
        fetchedRows: fetched.rows.length,
        changedRows: 0,
        zeroedRows: 0,
        errorCount: 0,
        durationMs: Date.now() - startedAt,
        message: "Senkronizasyon kilidi yazma aşamasında kaybedildi; bayat veri yazılmadı.",
      };
    }

    const durationMs = Date.now() - startedAt;
    const finalStatus: "success" | "partial" = quarantinedRows > 0 ? "partial" : "success";
    const quarantineNote = quarantinedRows > 0 ? `, ${quarantinedRows} hatalı satır karantinada` : "";
    const recoveredNote = recoveredOutboxRows > 0 ? `, ${recoveredOutboxRows} eksik kuyruk kaydı kurtarıldı` : "";
    const unverifiedNote =
      unverifiedOutboxRows > 0 ? `, ${unverifiedOutboxRows} kaydın gönderim durumu doğrulanamadı (raporlandı)` : "";
    const message =
      `Çekim tamamlandı: ${fetched.rows.length} satır okundu, ${changedRows} değişim, ${zeroedRows} stok sıfırlama${quarantineNote}${recoveredNote}${unverifiedNote}.${guardNote}`;

    const finalBatchStatements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO erp_sync_logs (
             id, tenant_id, connection_id, trigger_source, status,
             fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}`,
        )
        .bind(
          crypto.randomUUID(),
          tenantId,
          connectionId,
          triggerSource,
          finalStatus,
          fetched.rows.length,
          changedRows,
          zeroedRows,
          quarantinedRows,
          durationMs,
          message,
          nowIso,
          ...leaseGuardBinds,
        ),
      db
        .prepare(
          `UPDATE erp_connections
           SET last_sync_at = ?, last_sync_status = ?, last_sync_message = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ?
             AND ${LEASE_OWNERSHIP_EXISTS_SQL}`,
        )
        .bind(nowIso, finalStatus, message, nowIso, connectionId, tenantId, ...leaseGuardBinds),
    ];

    if (fetched.rows.length > 0 && locationRowCountEntries.length > 0) {
      finalBatchStatements.push(
        db
          .prepare(
            `INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json, updated_at)
             SELECT ?, ?, 'location_row_counts', ?, ?
             WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}
             ON CONFLICT(tenant_id, connection_id, kv_key) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at = excluded.updated_at
             WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}`,
          )
          .bind(
            tenantId,
            connectionId,
            JSON.stringify(fetched.locationRowCounts),
            nowIso,
            ...leaseGuardBinds,
            ...leaseGuardBinds,
          ),
      );
    }

    const finalResults = await db.batch(finalBatchStatements);

    if ((finalResults[1]?.meta?.changes ?? 0) === 0) {
      return {
        status: "skipped",
        fetchedRows: fetched.rows.length,
        changedRows: 0,
        zeroedRows: 0,
        errorCount: 0,
        durationMs: Date.now() - startedAt,
        message: "Senkronizasyon kilidi durum yazma aşamasında kaybedildi; bayat durum yazılmadı.",
      };
    }

    await releaseSyncLease(db, tenantId, connectionId, leaseOwnerId, syncVersion);

    return {
      status: finalStatus,
      fetchedRows: fetched.rows.length,
      changedRows,
      zeroedRows,
      errorCount: quarantinedRows,
      recoveredOutboxRows,
      unverifiedOutboxRows,
      durationMs,
      message,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const errorMessage = err instanceof Error ? err.message : "Bilinmeyen ERP senkronizasyon hatası.";

    const stillOwner = await verifySyncLeaseOwnership(db, tenantId, connectionId, leaseOwnerId, syncVersion);
    if (!stillOwner) {
      return {
        status: "skipped",
        fetchedRows: 0,
        changedRows: 0,
        zeroedRows: 0,
        errorCount: 0,
        durationMs,
        message: "Senkronizasyon kilidi kaybedildiği için hata kaydı atlandı.",
      };
    }

    const errResults = await db.batch([
      db
        .prepare(
          `INSERT INTO erp_sync_errors (
             id, tenant_id, connection_id, barcode, stage, error_code, error_message, created_at
           )
           SELECT ?, ?, ?, NULL, 'fetch_and_delta', 'ERP_SYNC_FAILED', ?, ?
           WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}`,
        )
        .bind(crypto.randomUUID(), tenantId, connectionId, errorMessage.slice(0, 500), nowIso, ...leaseGuardBinds),
      db
        .prepare(
          `INSERT INTO erp_sync_logs (
             id, tenant_id, connection_id, trigger_source, status,
             fetched_rows, changed_rows, zeroed_rows, error_count, duration_ms, message, created_at
           )
           SELECT ?, ?, ?, ?, 'error', 0, 0, 0, 1, ?, ?, ?
           WHERE ${LEASE_OWNERSHIP_EXISTS_SQL}`,
        )
        .bind(
          crypto.randomUUID(),
          tenantId,
          connectionId,
          triggerSource,
          durationMs,
          errorMessage.slice(0, 500),
          nowIso,
          ...leaseGuardBinds,
        ),
      db
        .prepare(
          `UPDATE erp_connections
           SET last_sync_at = ?, last_sync_status = 'error', last_sync_message = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ?
             AND ${LEASE_OWNERSHIP_EXISTS_SQL}`,
        )
        .bind(nowIso, errorMessage.slice(0, 500), nowIso, connectionId, tenantId, ...leaseGuardBinds),
    ]);

    if ((errResults[2]?.meta?.changes ?? 0) === 0) {
      return {
        status: "skipped",
        fetchedRows: 0,
        changedRows: 0,
        zeroedRows: 0,
        errorCount: 0,
        durationMs,
        message: "Senkronizasyon kilidi kaybedildiği için hata kaydı atlandı.",
      };
    }

    await releaseSyncLease(db, tenantId, connectionId, leaseOwnerId, syncVersion);

    return {
      status: "error",
      fetchedRows: 0,
      changedRows: 0,
      zeroedRows: 0,
      errorCount: 1,
      durationMs,
      message: errorMessage,
    };
  }
}
