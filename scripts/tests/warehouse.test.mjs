/**
 * Warehouse (Depo) Hub Phase 1 Regression Suite (npm.cmd run test:warehouse)
 *
 * Tests real workers/warehouse-hub Hono routes, real workers/api-gateway RBAC proxy,
 * real workers/orders-hub read-only boundary, full packageKey lookup, ambiguous-match blocking,
 * tenant isolation, and KVKK minimization using 100% synthetic test data.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export { default as gateway } from ${JSON.stringify(path.join(repoRoot, "workers/api-gateway/src/index.ts"))};
export { default as warehouseHubApp } from ${JSON.stringify(path.join(repoRoot, "workers/warehouse-hub/src/index.ts"))};
export { buildWarehousePackagePool, resolveWarehousePackageLookup } from ${JSON.stringify(path.join(repoRoot, "workers/warehouse-hub/src/lookup.ts"))};
export { default as ordersHubApp } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/index.ts"))};
export { ensureOrdersHubSchema } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/schema.ts"))};
export { sealSecret } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/crypto.ts"))};
export { buildOrderPackageKey } from ${JSON.stringify(path.join(repoRoot, "packages/shared-contracts/src/orders.ts"))};
export { normalizeWarehouseBarcode } from ${JSON.stringify(path.join(repoRoot, "packages/shared-contracts/src/warehouse.ts"))};
export { clearTsoftWarehouseTokenCache, syncTsoftOrderStatusOnPack } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/tsoftWarehouseStatus.ts"))};
export { signJwtHs256, sha256Hex } from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export { apiOrdersSetWarehouseTsoftStatus } from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/api.ts"))};
export { classifyWarehouseScan, resolveQueueAfterPackComplete, resolveWarehouseBannerState, shouldApplyPackageMutationResponse, shouldHandleScanInputTab, shouldShowTsoftRetryButton } from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/warehousePackingLogic.ts"))};
`);

const SUITE = createSuite("DEPO (WAREHOUSE HUB) 1. ASAMA REGRESYON TESTLERI");
const ENC_KEY = Buffer.alloc(32, 19).toString("base64url");
const JWT_SECRET = "test-warehouse-jwt-secret-32-chars-min";
const WAREHOUSE_ORIGIN = "https://warehouse-hub.internal";

function makeSyntheticRow(tenantId, overrides) {
  const channelId = overrides.channelId ?? "ch_ty_1";
  const rawOrderCode = overrides.rawOrderCode ?? "TY-1001";
  const orderCode = overrides.orderCode ?? rawOrderCode;
  const shipmentPackageId = overrides.shipmentPackageId ?? "PKG-9000000001";
  const trackingNumber = overrides.trackingNumber ?? "TRK-8000000001";
  const packageKey =
    overrides.packageKey ??
    mod.buildOrderPackageKey({
      tenantId,
      channelId,
      rawOrderCode,
      orderCode,
      shipmentPackageId,
      trackingNumber,
    });

  return {
    packageKey,
    orderCode,
    rawOrderCode,
    channelId,
    channelLabel: overrides.channelLabel ?? "Trendyol Magaza 1",
    channelProvider: overrides.channelProvider ?? "trendyol",
    channelColor: "#f97316",
    dateStr: "30.12.2026 10:00",
    dateMs: Date.parse("2026-12-30T07:00:00.000Z"),
    processStatus: overrides.processStatus ?? "Yeni Sipariş",
    // Synthetic PII that MUST be stripped by warehouse-hub (KVKK Rule 24)
    customerName: "Sentetik Gizli Musteri",
    customerSub: "sentetik@example.invalid",
    desi: overrides.desi ?? 2,
    cargo: overrides.cargo ?? "DHL eCommerce",
    trackingNumber,
    shipmentPackageId,
    isBayi: false,
    isCancelled: Boolean(overrides.isCancelled),
    canPrintLabel: true,
    labelBlockedReason: "",
    labelPrinted: Boolean(overrides.labelPrinted),
    labelPrintedAt: null,
    labelPrintedBy: null,
    labelPrintCount: overrides.labelPrinted ? 1 : 0,
    picklistPrinted: false,
    picklistPrintedAt: null,
    actor: null,
    packedAt: overrides.packedAt ?? null,
    itemCount: overrides.itemCount ?? 2,
    errorMessage: null,
    cancelStage: null,
    cancelAcknowledged: false,
    cancelAcknowledgedBy: null,
    addressSummary: "Gizli Sokak No:99 Istanbul",
  };
}

function createMockOrdersHub({ tenantRowsByTab, detailItemsByPackageKey = {}, callLog = [] }) {
  return {
    async fetch(input, init) {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const method = req.method.toUpperCase();
      callLog.push({
        method,
        path: url.pathname,
        search: url.search,
        gatewayHeader: req.headers.get("x-internal-gateway"),
        tenantId: req.headers.get("x-internal-tenant-id"),
      });

      if (url.pathname === "/internal/health") {
        return Response.json({
          ok: true,
          data: { service: "omni-commerce-orders-hub", environment: "test", hasDb: true, hasEncryptionKey: true },
        });
      }

      if (req.headers.get("x-internal-gateway") !== "omni-warehouse-hub") {
        return Response.json({ ok: false, error: { code: "FORBIDDEN", message: "Yetkisiz" } }, { status: 403 });
      }
      if (method !== "GET" && method !== "HEAD") {
        return Response.json({ ok: false, error: { code: "FORBIDDEN", message: "Salt-okunur" } }, { status: 403 });
      }

      const tenantId = req.headers.get("x-internal-tenant-id") || "";
      const byTab = tenantRowsByTab[tenantId] ?? { pending: [], done: [], cancelled: [], errors: [] };

      if (url.pathname === "/internal/warehouse-overview") {
        return Response.json({
          ok: true,
          data: {
            counts: {
              pending: (byTab.pending ?? []).length,
              done: (byTab.done ?? []).length,
              errors: (byTab.errors ?? []).length,
              cancelled: (byTab.cancelled ?? []).length,
              unprintedNormal: (byTab.pending ?? []).length,
              unprintedBayi: 0,
              unackedCancels: (byTab.cancelled ?? []).length,
            },
            channels: Array.from(new Set((byTab.pending ?? []).map((r) => r.channelLabel))),
            carriers: Array.from(new Set((byTab.pending ?? []).map((r) => r.cargo))),
            warnings: [],
            fetchedAt: "2026-12-30T08:00:00.000Z",
          },
        });
      }

      if (url.pathname === "/internal/warehouse-lookup") {
        const code = url.searchParams.get("code") || "";
        const channelId = url.searchParams.get("channelId") || undefined;
        const pool = mod.buildWarehousePackagePool(tenantId, [
          { boardTab: "pending", rows: byTab.pending ?? [] },
          { boardTab: "done", rows: byTab.done ?? [] },
          { boardTab: "cancelled", rows: byTab.cancelled ?? [] },
        ]);
        const res = mod.resolveWarehousePackageLookup(tenantId, pool, { code, channelId });
        const fetchedAt = "2026-12-30T08:00:00.000Z";
        if (res.status === "ambiguous") {
          return Response.json(
            {
              ok: false,
              error: { code: "AMBIGUOUS_ORDER_PACKAGE", message: res.message, retryable: false },
              data: { query: code, status: "ambiguous", matchType: null, package: null, candidates: res.candidates, message: res.message, warnings: [], fetchedAt },
            },
            { status: 409 },
          );
        }
        if (res.status === "not_found" || !res.matched) {
          return Response.json(
            {
              ok: false,
              error: { code: "PACKAGE_NOT_FOUND", message: res.message, retryable: false },
              data: { query: code, status: "not_found", matchType: null, package: null, candidates: [], message: res.message, warnings: [], fetchedAt },
            },
            { status: 404 },
          );
        }
        const items = detailItemsByPackageKey[res.matched.packageKey] ?? [];
        return Response.json({
          ok: true,
          data: {
            query: code,
            status: res.status,
            matchType: res.matchType,
            package: { ...res.matched, items },
            candidates: res.candidates,
            message: res.message,
            warnings: [],
            fetchedAt,
          },
        });
      }

      return Response.json({ ok: false, error: { code: "FORBIDDEN", message: "Depo erisimi kapali" } }, { status: 403 });
    },
  };
}

async function callWarehouseHub(env, { method = "GET", pathAndQuery, tenantId = "tenant-wh-a", actor = "depo_personel", role = "staff", internalGateway = "omni-api-gateway", body = undefined }) {
  const headers = {
    ...(internalGateway ? { "x-internal-gateway": internalGateway } : {}),
    ...(tenantId ? { "x-internal-tenant-id": tenantId } : {}),
    "x-internal-actor": actor,
    "x-internal-role": role,
    ...(body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
  };
  const init = {
    method,
    headers,
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  };
  const req = new Request(`${WAREHOUSE_ORIGIN}${pathAndQuery}`, init);
  const res = await mod.warehouseHubApp.fetch(req, env);
  const json = await res.json();
  return { status: res.status, json };
}

function seedTenant(sqlite, tenantId, code) {
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO tenants (id, code, display_name, status)
       VALUES (?, ?, ?, 'active')`,
    )
    .run(tenantId, code, `Test Firma ${code}`);
}

// 1. Health check (connected vs unbound ORDERS_HUB)
await SUITE.test("01. Health ucu orders-hub baglantisini ve 2. asama paketleme modunu dogru bildirir", async () => {
  const mockOrders = createMockOrdersHub({ tenantRowsByTab: {} });
  const healthy = await callWarehouseHub(
    { ENVIRONMENT: "test", ORDERS_HUB: mockOrders },
    { pathAndQuery: "/internal/health", internalGateway: "" },
  );
  assert.equal(healthy.status, 200);
  assert.equal(healthy.json.ok, true);
  assert.equal(healthy.json.data.service, "omni-commerce-warehouse-hub");
  assert.equal(healthy.json.data.status, "healthy");
  assert.equal(healthy.json.data.ordersHubConnected, true);
  assert.equal(healthy.json.data.readOnlyMode, false);
  assert.equal(healthy.json.data.phase, "phase_2_packing");

  const degraded = await callWarehouseHub(
    { ENVIRONMENT: "test" },
    { pathAndQuery: "/internal/health", internalGateway: "" },
  );
  assert.equal(degraded.status, 200);
  assert.equal(degraded.json.data.status, "degraded");
  assert.equal(degraded.json.data.ordersHubConnected, false);
  assert.equal(degraded.json.data.ordersHubStatus, "ORDERS_HUB_UNBOUND");
});

// 2. Exact lookup by orderCode, trackingNumber, shipmentPackageId, and canonical packageKey + KVKK strip
await SUITE.test("02. Siparis, takip, paket barkodu ve tam packageKey ile tekil paket bulunur; KVKK geregi musteri PII donmez", async () => {
  const tenantId = "tenant-wh-a";
  const rowA = makeSyntheticRow(tenantId, {
    channelId: "ch_hb_1",
    channelLabel: "Hepsiburada Magaza",
    channelProvider: "hepsiburada",
    orderCode: "HB-55001",
    rawOrderCode: "55001",
    shipmentPackageId: "HBPKG-123456789012",
    trackingNumber: "DHL-9988776655",
    labelPrinted: true,
  });
  const callLog = [];
  const mockOrders = createMockOrdersHub({
    tenantRowsByTab: { [tenantId]: { pending: [rowA], done: [], cancelled: [], errors: [] } },
    detailItemsByPackageKey: {
      [rowA.packageKey]: [
        { productName: "Test Urun A", barcode: "8690000000011", sku: "SKU-A1", variant: "42", qty: 2, scannedQty: 0, scannedAt: null },
      ],
    },
    callLog,
  });

  const env = { ENVIRONMENT: "test", ORDERS_HUB: mockOrders };
  const queries = [
    { code: rowA.packageKey, expectedMatch: "package_key" },
    { code: "HBPKG-123456789012", expectedMatch: "shipment_package_id" },
    { code: "DHL-9988776655", expectedMatch: "tracking_number" },
    { code: "HB-55001", expectedMatch: "order_code" },
    { code: "55001", expectedMatch: "raw_order_code" },
  ];

  for (const q of queries) {
    const res = await callWarehouseHub(env, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent(q.code)}`,
      tenantId,
    });
    assert.equal(res.status, 200, `${q.expectedMatch} eslesmesi 200 donmeli`);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.data.status, "matched");
    assert.equal(res.json.data.matchType, q.expectedMatch);
    assert.equal(res.json.data.package.packageKey, rowA.packageKey);
    assert.equal(res.json.data.package.items.length, 1);
    assert.equal(res.json.data.package.items[0].sku, "SKU-A1");

    // KVKK: Customer PII MUST NEVER appear in warehouse lookup output
    const serialized = JSON.stringify(res.json);
    assert.equal(serialized.includes("Sentetik Gizli Musteri"), false, "Musteri adi KVKK geregi donmemeli");
    assert.equal(serialized.includes("Gizli Sokak"), false, "Adres KVKK geregi donmemeli");
    assert.equal(serialized.includes("sentetik@example.invalid"), false, "E-posta KVKK geregi donmemeli");
  }

  // Every call to orders-hub must be read-only GET on allowlisted warehouse paths with omni-warehouse-hub header
  assert.ok(callLog.length > 0);
  for (const entry of callLog) {
    assert.equal(entry.method, "GET", "warehouse-hub orders-hub'a yalnizca GET atabilir");
    assert.equal(entry.gatewayHeader, "omni-warehouse-hub");
    assert.ok(
      entry.path === "/internal/warehouse-lookup" || entry.path === "/internal/warehouse-overview" || entry.path === "/internal/health",
      `Yalnizca izinli Depo yollari cagrilabilir: ${entry.path}`,
    );
  }
});

// 3. Ambiguous match MUST block with HTTP 409 and NEVER pick the first order
await SUITE.test("03. Belirsiz eslesmede (bolunmus paket veya coklu kanal) ilk siparis secilmez, HTTP 409 ile engellenir", async () => {
  const tenantId = "tenant-wh-a";
  const pkg1 = makeSyntheticRow(tenantId, {
    channelId: "ch_ty_1",
    channelLabel: "Trendyol Magaza 1",
    orderCode: "ORD-777",
    rawOrderCode: "ORD-777",
    shipmentPackageId: "PKG-777-PART-1",
    trackingNumber: "TRK-777-A",
  });
  const pkg2 = makeSyntheticRow(tenantId, {
    channelId: "ch_ty_1",
    channelLabel: "Trendyol Magaza 1",
    orderCode: "ORD-777",
    rawOrderCode: "ORD-777",
    shipmentPackageId: "PKG-777-PART-2",
    trackingNumber: "TRK-777-B",
  });
  const mockOrders = createMockOrdersHub({
    tenantRowsByTab: { [tenantId]: { pending: [pkg1, pkg2], done: [], cancelled: [], errors: [] } },
  });
  const env = { ENVIRONMENT: "test", ORDERS_HUB: mockOrders };

  // Scanning shared orderCode must return 409 AMBIGUOUS_ORDER_PACKAGE with package: null
  const ambig = await callWarehouseHub(env, {
    pathAndQuery: `/internal/lookup?code=${encodeURIComponent("ORD-777")}`,
    tenantId,
  });
  assert.equal(ambig.status, 409, "Belirsiz eslesme 409 donmeli");
  assert.equal(ambig.json.ok, false);
  assert.equal(ambig.json.error.code, "AMBIGUOUS_ORDER_PACKAGE");
  assert.equal(ambig.json.data.status, "ambiguous");
  assert.equal(ambig.json.data.package, null, "Belirsiz eslesmede hicbir paket otomatik secilmemeli");
  assert.equal(ambig.json.data.candidates.length, 2);

  // Narrowing by exact full shipmentPackageId resolves deterministically to pkg2
  const exactPkg2 = await callWarehouseHub(env, {
    pathAndQuery: `/internal/lookup?code=${encodeURIComponent("PKG-777-PART-2")}`,
    tenantId,
  });
  assert.equal(exactPkg2.status, 200);
  assert.equal(exactPkg2.json.data.package.packageKey, pkg2.packageKey);

  // Truncated last-6-digits must NOT match (Rule: full shipmentPackageId only)
  const truncated = await callWarehouseHub(env, {
    pathAndQuery: `/internal/lookup?code=${encodeURIComponent("PART-2")}`,
    tenantId,
  });
  assert.equal(truncated.status, 404, "Kirpilmis paket barkodu eslesmemeli");
});

// 4. Tenant isolation & Phase 1 read-only mutation guard
await SUITE.test("04. Firma izolasyonu korunur ve 1. asama yazma istekleri reddedilir", async () => {
  const rowA = makeSyntheticRow("tenant-wh-a", { orderCode: "A-100", shipmentPackageId: "PKGA-100", trackingNumber: "TRKA-100" });
  const rowB = makeSyntheticRow("tenant-wh-b", { orderCode: "B-200", shipmentPackageId: "PKGB-200", trackingNumber: "TRKB-200" });
  const mockOrders = createMockOrdersHub({
    tenantRowsByTab: {
      "tenant-wh-a": { pending: [rowA], done: [], cancelled: [], errors: [] },
      "tenant-wh-b": { pending: [rowB], done: [], cancelled: [], errors: [] },
    },
  });
  const env = { ENVIRONMENT: "test", ORDERS_HUB: mockOrders };

  // Tenant A cannot resolve Tenant B's packageKey
  const crossTenant = await callWarehouseHub(env, {
    pathAndQuery: `/internal/lookup?code=${encodeURIComponent(rowB.packageKey)}`,
    tenantId: "tenant-wh-a",
  });
  assert.equal(crossTenant.status, 404, "Baska firmanin packageKey'i gorulmemeli");

  // Direct unauthenticated internal call is forbidden
  const noGateway = await callWarehouseHub(env, {
    pathAndQuery: "/internal/overview",
    tenantId: "tenant-wh-a",
    internalGateway: "spoofed-client",
  });
  assert.equal(noGateway.status, 403);

  // Unrecognized mutating method on warehouse-hub is still blocked with 405 METHOD_NOT_ALLOWED
  const mutateAttempt = await callWarehouseHub(env, {
    method: "POST",
    pathAndQuery: "/internal/pack",
    tenantId: "tenant-wh-a",
  });
  assert.equal(mutateAttempt.status, 405);
  assert.equal(mutateAttempt.json.error.code, "METHOD_NOT_ALLOWED");

  // Real orders-hub also rejects mutating requests from omni-warehouse-hub with 403 FORBIDDEN
  const { d1 } = createRealD1();
  const ordersWriteReq = new Request("https://orders-hub.internal/internal/label-printed", {
    method: "POST",
    headers: {
      "x-internal-gateway": "omni-warehouse-hub",
      "x-internal-tenant-id": "tenant-wh-a",
      "content-type": "application/json",
    },
    body: JSON.stringify({ orderCode: "A-100" }),
  });
  const ordersWriteRes = await mod.ordersHubApp.fetch(ordersWriteReq, {
    DB: d1,
    ENCRYPTION_KEY: ENC_KEY,
    ENVIRONMENT: "test",
  });
  assert.equal(ordersWriteRes.status, 403, "orders-hub depo servisinden gelen yazma istegini 403 ile reddetmeli");
});

// 5. Real API Gateway RBAC ('warehouse' department) + WAREHOUSE_HUB Service Binding
await SUITE.test("05. API Gateway 'warehouse' departman yetkisini ve WAREHOUSE_HUB Service Binding'ini zorunlu kilar", async () => {
  const { d1, sqlite } = createRealD1();
  seedTenant(sqlite, "tenant-gw-wh", "firma-wh");

  const row = makeSyntheticRow("tenant-gw-wh", {
    orderCode: "GW-301",
    shipmentPackageId: "PKGGW-301",
    trackingNumber: "TRKGW-301",
  });
  const mockOrders = createMockOrdersHub({
    tenantRowsByTab: { "tenant-gw-wh": { pending: [row], done: [], cancelled: [], errors: [] } },
  });

  const warehouseFetcher = {
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return mod.warehouseHubApp.fetch(req, { ENVIRONMENT: "test", ORDERS_HUB: mockOrders });
    },
  };

  const now = Math.floor(Date.now() / 1000);
  async function makeToken(userId, departments, role = "staff") {
    const token = await mod.signJwtHs256(
      {
        sub: userId,
        tenantId: "tenant-gw-wh",
        tenantCode: "firma-wh",
        tenantName: "Test Firma WH",
        username: userId,
        fullName: "Test Kullanici",
        role,
        departments,
        iat: now,
        exp: now + 3600,
      },
      JWT_SECRET,
    );
    const tokenHash = await mod.sha256Hex(token);
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO users (id, tenant_id, username, full_name, email, password_hash, password_salt, role, is_active)
         VALUES (?, ?, ?, 'Test Kullanici', ?, 'hash', 'salt', ?, 1)`,
      )
      .run(userId, "tenant-gw-wh", userId, `${userId}@test.local`, role);
    sqlite
      .prepare(
        `INSERT OR REPLACE INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(`sess_${userId}`, "tenant-gw-wh", userId, tokenHash, new Date((now + 3600) * 1000).toISOString());
    for (const dept of departments) {
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO user_department_permissions (tenant_id, user_id, department_code)
           VALUES (?, ?, ?)`,
        )
        .run("tenant-gw-wh", userId, dept);
    }
    return token;
  }

  const tokenNoWarehouse = await makeToken("usr_orders_only", ["orders", "hr"]);
  const tokenWithWarehouse = await makeToken("usr_warehouse_staff", ["warehouse"]);

  // Staff WITHOUT 'warehouse' department -> 403 FORBIDDEN
  const forbiddenRes = await mod.gateway.fetch(
    new Request("https://gw.test/api/v1/warehouse/overview", {
      headers: { Authorization: `Bearer ${tokenNoWarehouse}` },
    }),
    { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, WAREHOUSE_HUB: warehouseFetcher },
  );
  assert.equal(forbiddenRes.status, 403, "warehouse yetkisi olmayan personel 403 almali");

  // Staff WITH 'warehouse' department -> 200 OK via WAREHOUSE_HUB -> ORDERS_HUB
  const okOverview = await mod.gateway.fetch(
    new Request("https://gw.test/api/v1/warehouse/overview", {
      headers: { Authorization: `Bearer ${tokenWithWarehouse}` },
    }),
    { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, WAREHOUSE_HUB: warehouseFetcher },
  );
  assert.equal(okOverview.status, 200);
  const ovBody = await okOverview.json();
  assert.equal(ovBody.ok, true);
  assert.equal(ovBody.data.counts.pending, 1);
  assert.equal(ovBody.data.health.ordersHubConnected, true);

  // Lookup through Gateway
  const okLookup = await mod.gateway.fetch(
    new Request("https://gw.test/api/v1/warehouse/lookup?code=TRKGW-301", {
      headers: { Authorization: `Bearer ${tokenWithWarehouse}` },
    }),
    { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, WAREHOUSE_HUB: warehouseFetcher },
  );
  assert.equal(okLookup.status, 200);
  const lkBody = await okLookup.json();
  assert.equal(lkBody.data.package.packageKey, row.packageKey);

  // Missing WAREHOUSE_HUB binding -> 503 WAREHOUSE_HUB_UNBOUND
  const unboundRes = await mod.gateway.fetch(
    new Request("https://gw.test/api/v1/warehouse/health", {
      headers: { Authorization: `Bearer ${tokenWithWarehouse}` },
    }),
    { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1 },
  );
  assert.equal(unboundRes.status, 503);
  const unboundBody = await unboundRes.json();
  assert.equal(unboundBody.error.code, "WAREHOUSE_HUB_UNBOUND");
});

// ---------- REAL TWO-WORKER (warehouse-hub + orders-hub + SQLite) ACCEPTANCE TESTS ----------

async function seedOrderChannel(d1, { id, tenantId, provider, label, codePrefix = "", credentials }) {
  const encrypted = await mod.sealSecret(JSON.stringify(credentials), ENC_KEY);
  await d1
    .prepare(
      `INSERT INTO order_channel_connections
         (id, tenant_id, provider, label, code_prefix, badge_color, encrypted_credentials_json, is_enabled)
       VALUES (?, ?, ?, ?, ?, '#f59e0b', ?, 1)`,
    )
    .bind(id, tenantId, provider, label, codePrefix, encrypted)
    .run();
}

function makeRealOrdersHubFetcher(d1, envOverrides = {}) {
  return {
    fetch(input, init) {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return mod.ordersHubApp.fetch(req, {
        DB: d1,
        ENCRYPTION_KEY: ENC_KEY,
        ENVIRONMENT: "test",
        ...envOverrides,
      });
    },
  };
}

async function withOfflineFetch(handler, fn) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(urlStr, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
  }
}

function makeTrendyolRawPkg({ id, orderNumber, trackingNumber, barcode = "8680000001001", sku = "SKU-TY-1", qty = 1 }) {
  return {
    id,
    orderNumber,
    cargoTrackingNumber: trackingNumber,
    cargoProviderName: "Trendyol Express",
    status: "Created",
    orderDate: Date.now(),
    grossAmount: 499.9,
    shipmentAddress: { fullName: "Sentetik Musteri", city: "Istanbul", district: "Kadikoy", fullAddress: "Gizli Adres 1" },
    lines: [
      {
        productName: "Sentetik Urun",
        barcode,
        merchantSku: sku,
        productSize: "42",
        quantity: qty,
      },
    ],
  };
}

// 06. Bulgu #1: Ortak ham siparis kodu ilk paket paketlenince ikinci paketi acmamali (her iki durumda 409)
await SUITE.test("06. [Bulgu #1] Iki Trendyol paketinden ilki paketlenince ortak siparis kodu 409 doner, tam paket barkodu dogru durumu gosterir", async () => {
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-issue1";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_issue1",
    tenantId,
    provider: "trendyol",
    label: "Trendyol Magaza",
    codePrefix: "TY-",
    credentials: { supplierId: "1001", apiKey: "k", apiSecret: "s" },
  });

  const pkg1 = makeTrendyolRawPkg({ id: "1000123456", orderNumber: "99001122", trackingNumber: "TRK-111" });
  const pkg2 = makeTrendyolRawPkg({ id: "2000123456", orderNumber: "99001122", trackingNumber: "TRK-222" });
  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    if (urlStr.includes("trendyol.com")) {
      if (urlStr.includes("status=Cancelled") || urlStr.includes("status=UnSupplied")) {
        return Response.json({ content: [], totalPages: 1 });
      }
      return Response.json({ content: [pkg1, pkg2], totalPages: 1 });
    }
    return Response.json({}, { status: 404 });
  }, async () => {
    // Both pending -> common rawOrderCode returns 409
    const bothPending = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("99001122")}&refresh=1`,
      tenantId,
    });
    assert.equal(bothPending.status, 409, "Ikisi de beklerken ortak ham kod 409 donmeli");
    assert.equal(bothPending.json.data.candidates.length, 2);

    // Pack ONLY pkg1 in orders_packing (with v2 packageKey)
    const pkg1Key = mod.buildOrderPackageKey({
      tenantId,
      channelId: "ch_ty_issue1",
      rawOrderCode: "99001122",
      orderCode: "TY-99001122",
      shipmentPackageId: "1000123456",
      trackingNumber: "TRK-111",
    });
    sqlite
      .prepare(
        `INSERT INTO orders_packing
           (tenant_id, order_code, package_key, channel_id, shipment_package_id, display_order_code, channel_label, customer_name, cargo, tracking_number, desi, actor, item_count)
         VALUES (?, ?, ?, ?, ?, ?, 'Trendyol Magaza', 'Sentetik Musteri', 'Trendyol Express', 'TRK-111', 2, 'depo1', 1)`,
      )
      .run(tenantId, pkg1Key, pkg1Key, "ch_ty_issue1", "1000123456", "TY-99001122");

    // After pkg1 is packed, common rawOrderCode MUST STILL return 409 (NEVER open pkg2 with 200!)
    const afterPackCommon = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("99001122")}`,
      tenantId,
    });
    assert.equal(afterPackCommon.status, 409, "Ilk paket paketlendikten sonra da ortak ham kod 409 donmeli");
    assert.equal(afterPackCommon.json.data.package, null);
    assert.equal(afterPackCommon.json.data.candidates.length, 2);

    // Exact full package barcode 1000123456 -> returns pkg1 as done (informational, canVerify=false)
    const exactPkg1 = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("1000123456")}`,
      tenantId,
    });
    assert.equal(exactPkg1.status, 200);
    assert.equal(exactPkg1.json.data.package.packageKey, pkg1Key);
    assert.equal(exactPkg1.json.data.package.boardTab, "done");
    assert.equal(exactPkg1.json.data.package.canVerify, false, "Tamamlanmis paket yesil dogrulama almamali");

    // Exact full package barcode 2000123456 -> returns pkg2 as pending (verified, canVerify=true)
    const exactPkg2 = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("2000123456")}`,
      tenantId,
    });
    assert.equal(exactPkg2.status, 200);
    assert.equal(exactPkg2.json.data.package.shipmentPackageId, "2000123456");
    assert.equal(exactPkg2.json.data.package.boardTab, "pending");
    assert.equal(exactPkg2.json.data.package.canVerify, true);
  });
});

// 07. Bulgu #2: Aktif iptal celiskisi bekleyen gibi dogrulanmamali; 300+ paketleme kaydindan sonra eski paket bekleyen gorunmemeli
await SUITE.test("07. [Bulgu #2] Aktif iptal celiskisi durdurulur ve 300+ yeni paketleme kaydina ragmen paketlenen paket bekleyen gorunmez", async () => {
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-issue2";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_issue2",
    tenantId,
    provider: "trendyol",
    label: "Trendyol Magaza",
    codePrefix: "TY-",
    credentials: { supplierId: "1002", apiKey: "k", apiSecret: "s" },
  });

  const pkgCancel = makeTrendyolRawPkg({ id: "3000111222", orderNumber: "77001", trackingNumber: "TRK-C1" });
  const pkgOldPacked = makeTrendyolRawPkg({ id: "3000333444", orderNumber: "77002", trackingNumber: "TRK-P1" });
  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  const cancelKey = mod.buildOrderPackageKey({
    tenantId,
    channelId: "ch_ty_issue2",
    rawOrderCode: "77001",
    orderCode: "TY-77001",
    shipmentPackageId: "3000111222",
    trackingNumber: "TRK-C1",
  });
  const oldPackedKey = mod.buildOrderPackageKey({
    tenantId,
    channelId: "ch_ty_issue2",
    rawOrderCode: "77002",
    orderCode: "TY-77002",
    shipmentPackageId: "3000333444",
    trackingNumber: "TRK-P1",
  });

  // Insert active cancellation for pkgCancel (same packageKey also returned in live pending list!)
  sqlite
    .prepare(
      `INSERT INTO orders_cancellations
         (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id, display_order_code, channel_label, customer_name, cancel_stage, cargo)
       VALUES (?, ?, ?, ?, '77001', '3000111222', 'TY-77001', 'Trendyol Magaza', 'Sentetik Musteri', 'Kargo barkodu basıldı', 'Trendyol Express')`,
    )
    .run(tenantId, cancelKey, cancelKey, "ch_ty_issue2");

  // Insert pkgOldPacked first, then 310 newer packed rows (beyond LIMIT 300)
  sqlite
    .prepare(
      `INSERT INTO orders_packing
         (tenant_id, order_code, package_key, channel_id, shipment_package_id, display_order_code, channel_label, customer_name, cargo, tracking_number, desi, actor, item_count, packed_at)
       VALUES (?, ?, ?, ?, '3000333444', 'TY-77002', 'Trendyol Magaza', 'Sentetik Musteri', 'Trendyol Express', 'TRK-P1', 1, 'depo1', 1, '2026-12-01T08:00:00.000Z')`,
    )
    .run(tenantId, oldPackedKey, oldPackedKey, "ch_ty_issue2");

  const insBulk = sqlite.prepare(
    `INSERT INTO orders_packing
       (tenant_id, order_code, package_key, channel_id, shipment_package_id, display_order_code, channel_label, customer_name, cargo, tracking_number, desi, actor, item_count, packed_at)
     VALUES (?, ?, ?, 'ch_ty_issue2', ?, ?, 'Trendyol Magaza', 'Sentetik', 'Trendyol Express', ?, 1, 'depo1', 1, ?)`,
  );
  for (let i = 1; i <= 310; i++) {
    const k = `v2|${tenantId}|ch_ty_issue2|BULK${i}|pkg:999${String(i).padStart(4, "0")}`;
    insBulk.run(tenantId, k, k, `999${String(i).padStart(4, "0")}`, `TY-BULK${i}`, `TRK-B${i}`, `2026-12-20T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`);
  }

  await withOfflineFetch(async (urlStr) => {
    if (urlStr.includes("trendyol.com")) {
      if (urlStr.includes("status=Cancelled") || urlStr.includes("status=UnSupplied")) {
        return Response.json({ content: [], totalPages: 1 });
      }
      return Response.json({ content: [pkgCancel, pkgOldPacked], totalPages: 1 });
    }
    return Response.json({}, { status: 404 });
  }, async () => {
    // (a) Active cancellation + live pending -> MUST NOT verify as pending; must block conflict & show cancelled
    const cancelRes = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("3000111222")}&refresh=1`,
      tenantId,
    });
    assert.equal(cancelRes.status, 409, "Aktif iptal ile bekleyen celiskisinde dogrulama durdurulmali");
    assert.equal(cancelRes.json.data.package.isCancelled, true);
    assert.equal(cancelRes.json.data.package.boardTab, "cancelled");
    assert.equal(cancelRes.json.data.package.canVerify, false);
    assert.equal(cancelRes.json.data.package.verificationState, "blocked_conflict");

    // (b) Packed order pushed past LIMIT 300 -> MUST still report done/already_packed (NEVER pending!)
    const packedRes = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("3000333444")}`,
      tenantId,
    });
    assert.equal(packedRes.status, 200);
    assert.equal(packedRes.json.data.package.boardTab, "done", "300+ yeni paketlemeye ragmen tamamlanmis paket bekleyen gorunmemeli");
    assert.equal(packedRes.json.data.package.canVerify, false);
    assert.equal(packedRes.json.data.package.verificationState, "already_packed");
  });
});

// 08. Bulgu #3: Resmi DHL etiketi parca barkodu (HBPIECE1111) ve gonderi no (SHP-HB-1111) Depo tarafindan bulunur
await SUITE.test("08. [Bulgu #3] Hepsiburada + DHL resmi etiketinin parca barkodu (HBPIECE1111) ve gonderi no (SHP-HB-1111) dogrulanir; ZPL/PII sizmaz, yeni etiket uretilmez", async () => {
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-issue3";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "hb-dhl-shop",
    tenantId,
    provider: "hepsiburada",
    label: "Hepsiburada DHL",
    codePrefix: "HB-",
    credentials: { merchantId: "m-hb-1", secretKey: "sec-1", userAgent: "test" },
  });
  await seedOrderChannel(d1, {
    id: "dhl-main",
    tenantId,
    provider: "dhl_mng",
    label: "DHL eCommerce",
    credentials: { clientId: "cid", clientSecret: "csec", customerNumber: "0001", password: "pw" },
  });

  const hbPackages = [
    {
      packageNumber: "55660001",
      barcode: "6270000001111",
      cargoCompany: "DHL eCommerce",
      status: "Open",
      orderDate: new Date().toISOString(),
      recipientName: "Sentetik Gizli HB Musteri",
      shippingAddressDetail: "Gizli HB Adres",
      shippingCity: "Istanbul",
      items: [
        {
          orderNumber: "4800000001",
          productName: "Sentetik HB Urun",
          productBarcode: "8690000001111",
          merchantSku: "HB-SKU-1",
          quantity: 1,
          totalPrice: { amount: 250, currency: "TRY" },
        },
      ],
    },
  ];

  const dhlCalls = [];
  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
      if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) {
        return Response.json([]);
      }
      return Response.json(hbPackages);
    }
    if (url.pathname.endsWith("/token")) {
      return Response.json({ jwt: "offline-dhl-jwt" });
    }
    if (url.pathname.includes("/standardqueryapi/getorder/")) {
      dhlCalls.push(`getorder:${url.pathname.split("/").pop()}`);
      return Response.json({ order: { referenceId: "6270000001111", isTransformedToShipment: 0 } });
    }
    if (url.pathname.includes("/barcodecmdapi/createbarcode")) {
      dhlCalls.push("createbarcode");
      return Response.json({
        referenceId: "6270000001111",
        shipmentId: "SHP-HB-1111",
        barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDHBPIECE1111^FS^XZ", barcode: "HBPIECE1111" }],
      });
    }
    return Response.json({}, { status: 404 });
  }, async () => {
    // First generate & cache official DHL label via orders-hub (as in Scenario 30)
    const labelRes = await mod.ordersHubApp.fetch(
      new Request(`https://orders-hub.internal/internal/cargo-label?order=${encodeURIComponent("HB-4800000001")}&channelId=hb-dhl-shop&shipmentPackageId=55660001`, {
        headers: { "x-internal-gateway": "omni-api-gateway", "x-internal-tenant-id": tenantId },
      }),
      { DB: d1, ENCRYPTION_KEY: ENC_KEY, ENVIRONMENT: "test" },
    );
    assert.equal(labelRes.status, 200);
    const labelJson = await labelRes.json();
    assert.equal(labelJson.data.dhlPieceBarcode, "HBPIECE1111");
    assert.equal(labelJson.data.trackingNumber, "SHP-HB-1111");
    const dhlCallCountAfterLabel = dhlCalls.length;

    // Now lookup via warehouse-hub with HBPIECE1111 and SHP-HB-1111
    for (const [code, expectedMatchType] of [
      ["HBPIECE1111", "carrier_piece_barcode"],
      ["SHP-HB-1111", "carrier_shipment_id"],
      ["55660001", "shipment_package_id"],
      ["6270000001111", "tracking_number"],
    ]) {
      const res = await callWarehouseHub(whEnv, {
        pathAndQuery: `/internal/lookup?code=${encodeURIComponent(code)}`,
        tenantId,
      });
      assert.equal(res.status, 200, `${code} Depo sorgusunda 200 donmeli`);
      assert.equal(res.json.data.matchType, expectedMatchType);
      assert.equal(res.json.data.package.packageKey, labelJson.data.packageKey);
      assert.equal(res.json.data.package.canVerify, true);
      const serialized = JSON.stringify(res.json);
      assert.equal(serialized.includes("^XA"), false, "Ham ZPL Depo yanitina tasinmamali");
      assert.equal(serialized.includes("Sentetik Gizli HB Musteri"), false, "Musteri PII Depo yanitina tasinmamali");
    }

    // Zero extra DHL calls and zero print tick records created by warehouse lookup
    assert.equal(dhlCalls.length, dhlCallCountAfterLabel, "Depo sorgusu DHL etiketi uretmemeli");
    const printCount = sqlite.prepare(`SELECT COUNT(*) AS c FROM orders_label_prints WHERE tenant_id = ?`).get(tenantId).c;
    assert.equal(printCount, 0, "Depo sorgusu yesil yazdirma tiki olusturmamali");

    // Expired (>3 days) cached label must NOT be accepted
    sqlite
      .prepare(`UPDATE orders_label_cache SET created_at = '2026-12-01T00:00:00.000Z' WHERE tenant_id = ?`)
      .run(tenantId);
    const expiredRes = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("HBPIECE1111")}`,
      tenantId,
    });
    assert.equal(expiredRes.status, 404, "Suresi dolmus DHL etiketi kabul edilmemeli");
  });
});

// 09. Bulgu #4: Eksik DB/ENCRYPTION_KEY health degraded doner; upstream 503 bos urunle 200 matched donmez; sahte packageKey reddedilir
await SUITE.test("09. [Bulgu #4] Eksik orders-hub yapilandirmasinda health degraded olur; 503 hatasinda 200 matched donmez", async () => {
  const { d1 } = createRealD1();
  // Real orders-hub WITHOUT DB & ENCRYPTION_KEY
  const misconfiguredOrders = makeRealOrdersHubFetcher(undefined, { DB: undefined, ENCRYPTION_KEY: undefined });
  const healthRes = await callWarehouseHub(
    { ENVIRONMENT: "test", ORDERS_HUB: misconfiguredOrders },
    { pathAndQuery: "/internal/health", internalGateway: "" },
  );
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.json.data.status, "degraded", "hasDb/hasEncryptionKey false iken health degraded olmali");
  assert.equal(healthRes.json.data.ordersHubConnected, false);

  // Upstream 503 on warehouse-lookup must propagate 503 (never 200 matched with empty items)
  const failingOrders = {
    async fetch(input) {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === "/internal/health") {
        return Response.json({ ok: true, data: { service: "omni-commerce-orders-hub", hasDb: true, hasEncryptionKey: true } });
      }
      return Response.json({ ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "Gecici kesinti" } }, { status: 503 });
    },
  };
  const lookupFail = await callWarehouseHub(
    { ENVIRONMENT: "test", ORDERS_HUB: failingOrders },
    { pathAndQuery: "/internal/lookup?code=ORD-1", tenantId: "tenant-wh-a" },
  );
  assert.equal(lookupFail.status, 503, "Upstream 503 oldugunda 200 matched donmemeli");
  assert.equal(lookupFail.json.ok, false);

  // Mismatched tenant packageKey returned from upstream must be rejected
  const tamperedOrders = {
    async fetch() {
      return Response.json({
        ok: true,
        data: {
          query: "ORD-1",
          status: "matched",
          matchType: "order_code",
          package: {
            packageKey: "v2|OTHER-TENANT|ch1|ORD-1|pkg:999",
            orderCode: "ORD-1",
            rawOrderCode: "ORD-1",
            channelId: "ch1",
            channelLabel: "Test",
            channelProvider: "trendyol",
            channelColor: "#000",
            shipmentPackageId: "999",
            trackingNumber: "TRK",
            cargo: "DHL",
            processStatus: "Yeni",
            boardTab: "pending",
            dateStr: "",
            desi: 1,
            itemCount: 1,
            labelPrinted: false,
            packedAt: null,
            isCancelled: false,
            matchType: "order_code",
            canVerify: true,
            verificationState: "verified",
            items: [],
          },
          candidates: [],
          message: "ok",
          warnings: [],
          fetchedAt: new Date().toISOString(),
        },
      });
    },
  };
  const tamperedRes = await callWarehouseHub(
    { ENVIRONMENT: "test", ORDERS_HUB: tamperedOrders },
    { pathAndQuery: "/internal/lookup?code=ORD-1", tenantId: "tenant-wh-a" },
  );
  assert.equal(tamperedRes.status, 502, "Baska firmaya ait packageKey donen yanit reddedilmeli");
});

// 10. Bulgu #5: wrangler.toml workers_dev/preview_urls kapali ve orders-hub yalnizca izinli Depo yollarina izin verir
await SUITE.test("10. [Bulgu #5] Ic Worker wrangler.toml dis erisimi kapali ve orders-hub Depo cagrilarini yalnizca izinli salt-okunur yollarla sinirlar", async () => {
  for (const relPath of ["workers/orders-hub/wrangler.toml", "workers/warehouse-hub/wrangler.toml"]) {
    const raw = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
    assert.match(raw, /^workers_dev\s*=\s*false$/m, `${relPath} workers_dev = false icermeli`);
    assert.match(raw, /^preview_urls\s*=\s*false$/m, `${relPath} preview_urls = false icermeli`);
    assert.doesNotMatch(raw, /^\s*\[\[?routes\]?\]/m, `${relPath} harici routes tanimlamamali`);
  }

  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  // Non-allowlisted GET routes (especially side-effectful cargo-label) must be blocked for omni-warehouse-hub
  for (const blockedPath of ["/internal/cargo-label?order=X", "/internal/cargo-query?order=X", "/internal/channels", "/internal/report?tab=pending"]) {
    const res = await mod.ordersHubApp.fetch(
      new Request(`https://orders-hub.internal${blockedPath}`, {
        method: "GET",
        headers: {
          "x-internal-gateway": "omni-warehouse-hub",
          "x-internal-tenant-id": "tenant-wh-a",
        },
      }),
      { DB: d1, ENCRYPTION_KEY: ENC_KEY, ENVIRONMENT: "test" },
    );
    assert.equal(res.status, 403, `orders-hub Depo servisinden gelen ${blockedPath} istegini 403 ile reddetmeli`);
  }
});

// 11. Paket ve takip numarası olmayan aynı siparişe ait farklı kayıtlar birbirini ezmemeli (409 dönmeli)
await SUITE.test("11. Paket ve takip no olmayan ayni siparise ait farkli kayitlar birbirini ezmez, 409 doner", async () => {
  const { d1 } = createRealD1();
  const tenantId = "tenant-wh-issue11";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_no_id",
    tenantId,
    provider: "trendyol",
    label: "Trendyol Magaza",
    codePrefix: "TY-",
    credentials: { supplierId: "1101", apiKey: "k", apiSecret: "s" },
  });

  const rec1 = {
    id: "",
    orderNumber: "555001",
    cargoTrackingNumber: "",
    cargoProviderName: "Trendyol Express",
    status: "Created",
    orderDate: Date.now(),
    grossAmount: 100,
    shipmentAddress: { fullName: "Sentetik A", city: "Istanbul", fullAddress: "Adres A" },
    lines: [{ productName: "Urun A", barcode: "8681110001", merchantSku: "SKU-A", quantity: 1 }],
  };
  const rec2 = {
    id: "",
    orderNumber: "555001",
    cargoTrackingNumber: "",
    cargoProviderName: "Trendyol Express",
    status: "Created",
    orderDate: Date.now() - 1000,
    grossAmount: 200,
    shipmentAddress: { fullName: "Sentetik B", city: "Ankara", fullAddress: "Adres B" },
    lines: [{ productName: "Urun B", barcode: "8681110002", merchantSku: "SKU-B", quantity: 2 }],
  };

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    if (urlStr.includes("trendyol.com")) {
      if (urlStr.includes("status=Cancelled") || urlStr.includes("status=UnSupplied")) {
        return Response.json({ content: [], totalPages: 1 });
      }
      return Response.json({ content: [rec1, rec2], totalPages: 1 });
    }
    return Response.json({}, { status: 404 });
  }, async () => {
    const res = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("555001")}&refresh=1`,
      tenantId,
    });
    assert.equal(res.status, 409, "Paket ve takip no olmayan iki farkli kayit birbirini ezmemeli, 409 donmeli");
    assert.equal(res.json.error.code, "AMBIGUOUS_ORDER_PACKAGE");
    assert.equal(res.json.data.package, null);
    assert.equal(res.json.data.candidates.length, 2, "Iki aday kayit da korunmali");
  });
});

// 12. DHL önbelleğinde referans eksikse eski parça barkodu veya gönderi numarası kabul edilmemeli
await SUITE.test("12. DHL onbelleginde referans (dhl_reference) eksikse eski parca barkodu ve gonderi no kabul edilmez", async () => {
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-issue12";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "hb-dhl-noref",
    tenantId,
    provider: "hepsiburada",
    label: "Hepsiburada Magaza",
    codePrefix: "HB-",
    credentials: { merchantId: "m-hb-nr", secretKey: "sec-nr", userAgent: "test" },
  });

  const pkgKey = mod.buildOrderPackageKey({
    tenantId,
    channelId: "hb-dhl-noref",
    rawOrderCode: "4800009999",
    orderCode: "HB-4800009999",
    shipmentPackageId: "55669999",
    trackingNumber: "6270000009999",
  });

  // Seed fresh DHL label cache with EMPTY dhl_reference
  sqlite
    .prepare(
      `INSERT INTO orders_label_cache
         (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id,
          source, format, payload, cargo, tracking_number, dhl_reference, dhl_piece_barcode, created_at)
       VALUES (?, ?, ?, 'hb-dhl-noref', '4800009999', '55669999',
               'DHL eCommerce Resmi', 'zpl', '^XA^FO30,80^BCN,80^FDOLDPIECE9999^FS^XZ',
               'DHL', 'SHP-OLD-9999', '', 'OLDPIECE9999', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    )
    .run(tenantId, pkgKey, pkgKey);

  const hbPackages = [
    {
      packageNumber: "55669999",
      barcode: "6270000009999",
      cargoCompany: "DHL eCommerce",
      status: "Open",
      orderDate: new Date().toISOString(),
      recipientName: "Sentetik Musteri",
      shippingAddressDetail: "Gizli Adres",
      shippingCity: "Istanbul",
      items: [
        {
          orderNumber: "4800009999",
          productName: "Sentetik Urun",
          productBarcode: "8690009999001",
          merchantSku: "HB-SKU-99",
          quantity: 1,
          totalPrice: { amount: 250, currency: "TRY" },
        },
      ],
    },
  ];

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
      if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) return Response.json([]);
      return Response.json(hbPackages);
    }
    return Response.json({}, { status: 404 });
  }, async () => {
    for (const staleCode of ["OLDPIECE9999", "SHP-OLD-9999"]) {
      const res = await callWarehouseHub(whEnv, {
        pathAndQuery: `/internal/lookup?code=${encodeURIComponent(staleCode)}&refresh=1`,
        tenantId,
      });
      assert.equal(res.status, 404, `Referanssiz DHL onbellegindeki ${staleCode} kabul edilmemeli`);
    }
  });
});

// 13. Trendyol iptal sorgusu başarısız olduğunda iptal edilmemiş varsayılmamalı; paket onayı engellenmeli
await SUITE.test("13. Trendyol iptal sorgusu basarisiz oldugunda paket yesil onay almaz, 409 ile engellenir", async () => {
  const { d1 } = createRealD1();
  const tenantId = "tenant-wh-issue13";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_cancelfail",
    tenantId,
    provider: "trendyol",
    label: "Trendyol Iptal Hatali",
    codePrefix: "TY-",
    credentials: { supplierId: "1301", apiKey: "k", apiSecret: "s" },
  });

  const pkg = makeTrendyolRawPkg({ id: "1300011122", orderNumber: "130001", trackingNumber: "TRK-1301", barcode: "8681300001" });
  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    if (urlStr.includes("trendyol.com")) {
      if (urlStr.includes("status=Cancelled")) {
        return Response.json({ message: "Gateway error" }, { status: 502 });
      }
      return Response.json({ content: [pkg], totalPages: 1 });
    }
    return Response.json({}, { status: 404 });
  }, async () => {
    const res = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("1300011122")}&refresh=1`,
      tenantId,
    });
    assert.equal(res.status, 409, "Iptal sorgusu basarisizken paket onaylanmamali");
    assert.equal(res.json.data.package.canVerify, false);
    assert.notEqual(res.json.data.package.verificationState, "verified");
  });
});

// 14. Ürün listesi boş veya gerçek ürün barkodu eksikse (sadece SKU varsa) yeşil doğrulama verilmemeli
await SUITE.test("14. Urun listesi bos veya gercek kutu barkodu eksik (yalnizca SKU) ise yesil dogrulama verilmez", async () => {
  const { d1 } = createRealD1();
  const tenantId = "tenant-wh-issue14";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "hb-no-barcode",
    tenantId,
    provider: "hepsiburada",
    label: "Hepsiburada Barkodsuz",
    codePrefix: "HB-",
    credentials: { merchantId: "m-hb-nb", secretKey: "sec-nb", userAgent: "test" },
  });

  const hbPackages = [
    {
      packageNumber: "14000001",
      barcode: "6270001400001",
      cargoCompany: "DHL eCommerce",
      status: "Open",
      orderDate: new Date().toISOString(),
      recipientName: "Sentetik Musteri",
      shippingAddressDetail: "Gizli Adres",
      shippingCity: "Istanbul",
      items: [
        {
          orderNumber: "14001",
          productName: "Barkodsuz Sadece SKU Urun",
          merchantSku: "ONLY-SKU-1401",
          quantity: 1,
          totalPrice: { amount: 150, currency: "TRY" },
        },
      ],
    },
    {
      packageNumber: "14000002",
      barcode: "6270001400002",
      cargoCompany: "DHL eCommerce",
      status: "Open",
      orderDate: new Date().toISOString(),
      recipientName: "Sentetik Musteri 2",
      shippingAddressDetail: "Gizli Adres 2",
      shippingCity: "Istanbul",
      items: [],
    },
  ];

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
      if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) return Response.json([]);
      return Response.json(hbPackages);
    }
    return Response.json({}, { status: 404 });
  }, async () => {
    const skuOnlyRes = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("14000001")}&refresh=1`,
      tenantId,
    });
    assert.equal(skuOnlyRes.status, 409, "Gercek kutu barkodu olmadan SKU ile yesil dogrulama verilmemeli");
    assert.equal(skuOnlyRes.json.data.package.canVerify, false);
    assert.equal(skuOnlyRes.json.data.package.items[0].sku, "ONLY-SKU-1401");
    assert.equal(skuOnlyRes.json.data.package.items[0].barcode, "", "SKU barcode alanina karismamali");
    assert.equal(skuOnlyRes.json.data.package.items[0].barcodeVerified, false);

    const emptyItemsRes = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("14000002")}`,
      tenantId,
    });
    assert.equal(emptyItemsRes.status, 409, "Urun listesi bos pakete yesil dogrulama verilmemeli");
    assert.equal(emptyItemsRes.json.data.package.canVerify, false);
  });
});

// 15. Bir mağaza kesildiğinde aynı sipariş numaralı diğer mağaza paketi otomatik doğrulanmamalı; kesin eşleşen engellenmemeli
await SUITE.test("15. Bir magaza baglantisi kesikken ayni siparis no diger magazadan otomatik onaylanmaz; tam packageKey/kanal engellenmez", async () => {
  const { d1 } = createRealD1();
  const tenantId = "tenant-wh-issue15";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_store_down",
    tenantId,
    provider: "trendyol",
    label: "Trendyol Magaza Kapali",
    codePrefix: "TY-",
    credentials: { supplierId: "1501", apiKey: "k1", apiSecret: "s1" },
  });
  await seedOrderChannel(d1, {
    id: "ch_ty_store_up",
    tenantId,
    provider: "trendyol",
    label: "Trendyol Magaza Acik",
    codePrefix: "TY-",
    credentials: { supplierId: "1502", apiKey: "k2", apiSecret: "s2" },
  });

  const pkgUp = makeTrendyolRawPkg({
    id: "1502999888",
    orderNumber: "SAME-1500",
    trackingNumber: "TRK-1502-UP",
    barcode: "86815020001",
  });
  const pkgUpKey = mod.buildOrderPackageKey({
    tenantId,
    channelId: "ch_ty_store_up",
    rawOrderCode: "SAME-1500",
    orderCode: "TY-SAME-1500",
    shipmentPackageId: "1502999888",
    trackingNumber: "TRK-1502-UP",
  });

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    if (urlStr.includes("/sellers/1501/")) {
      return Response.json({ message: "timeout" }, { status: 503 });
    }
    if (urlStr.includes("/sellers/1502/")) {
      if (urlStr.includes("status=Cancelled")) return Response.json({ content: [], totalPages: 1 });
      return Response.json({ content: [pkgUp], totalPages: 1 });
    }
    return Response.json({}, { status: 404 });
  }, async () => {
    // Ambiguous across disconnected store -> MUST block (409)
    const byOrderCode = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("SAME-1500")}&refresh=1`,
      tenantId,
    });
    assert.equal(byOrderCode.status, 409, "Diger magaza kesikken ortak siparis no ile otomatik onay verilmemeli");
    assert.equal(byOrderCode.json.data.package.canVerify, false);

    // Explicitly scoped by full canonical packageKey -> MUST succeed (200)
    const byPkgKey = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent(pkgUpKey)}`,
      tenantId,
    });
    assert.equal(byPkgKey.status, 200, "Kesin dogrulanabilen packageKey gereksiz yere engellenmemeli");
    assert.equal(byPkgKey.json.data.package.canVerify, true);

    // Explicitly scoped by channelId -> MUST succeed (200)
    const byChannel = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent("SAME-1500")}&channelId=ch_ty_store_up`,
      tenantId,
    });
    assert.equal(byChannel.status, 200, "Kanal secilerek yapilan sorgu gereksiz yere engellenmemeli");
    assert.equal(byChannel.json.data.package.canVerify, true);
  });
});

// 16. Yetki kontrolü: Genel /api/v1/orders/* yönlendirmesi üzerinden Depo uçlarına yetkisiz erişim engellenmeli
await SUITE.test("16. [Yetki] /api/v1/orders/* uzerinden warehouse-overview/lookup atlatilamaz; orders yetkisi korunur", async () => {
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-gw-bypass";
  seedTenant(sqlite, tenantId, "firma-bypass");
  await mod.ensureOrdersHubSchema(d1);

  const now = Math.floor(Date.now() / 1000);
  async function makeToken(userId, departments) {
    const token = await mod.signJwtHs256(
      {
        sub: userId,
        tenantId,
        tenantCode: "firma-bypass",
        tenantName: "Test Firma Bypass",
        username: userId,
        fullName: "Test Kullanici",
        role: "staff",
        departments,
        iat: now,
        exp: now + 3600,
      },
      JWT_SECRET,
    );
    const tokenHash = await mod.sha256Hex(token);
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO users (id, tenant_id, username, full_name, email, password_hash, password_salt, role, is_active)
         VALUES (?, ?, ?, 'Test Kullanici', ?, 'hash', 'salt', 'staff', 1)`,
      )
      .run(userId, tenantId, userId, `${userId}@test.local`);
    sqlite
      .prepare(
        `INSERT OR REPLACE INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(`sess_${userId}`, tenantId, userId, tokenHash, new Date((now + 3600) * 1000).toISOString());
    for (const dept of departments) {
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO user_department_permissions (tenant_id, user_id, department_code)
           VALUES (?, ?, ?)`,
        )
        .run(tenantId, userId, dept);
    }
    return token;
  }

  const ordersOnlyToken = await makeToken("usr_orders_no_wh", ["orders"]);
  const ordersFetcher = makeRealOrdersHubFetcher(d1);

  // Staff with ONLY 'orders' (no 'warehouse') trying to bypass via /api/v1/orders/warehouse-* -> MUST get 403
  for (const bypassPath of ["/api/v1/orders/warehouse-overview", "/api/v1/orders/warehouse-lookup?code=X"]) {
    const res = await mod.gateway.fetch(
      new Request(`https://gw.test${bypassPath}`, {
        headers: { Authorization: `Bearer ${ordersOnlyToken}` },
      }),
      { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, ORDERS_HUB: ordersFetcher },
    );
    assert.equal(res.status, 403, `${bypassPath} orders-only kullaniciya 403 donmeli`);
  }

  // Direct internal call with x-internal-gateway: omni-api-gateway to warehouse-lookup/overview -> MUST get 403
  for (const whInternal of ["/internal/warehouse-overview", "/internal/warehouse-lookup?code=X"]) {
    const res = await mod.ordersHubApp.fetch(
      new Request(`https://orders-hub.internal${whInternal}`, {
        headers: {
          "x-internal-gateway": "omni-api-gateway",
          "x-internal-tenant-id": tenantId,
        },
      }),
      { DB: d1, ENCRYPTION_KEY: ENC_KEY, ENVIRONMENT: "test" },
    );
    assert.equal(res.status, 403, `orders-hub ${whInternal} yalnizca omni-warehouse-hub tarafindan cagrilabilmeli`);
  }

  // Existing Orders endpoint (/api/v1/orders/health & /api/v1/orders/report) MUST still work for 'orders' user
  const ordersHealthRes = await mod.gateway.fetch(
    new Request("https://gw.test/api/v1/orders/health", {
      headers: { Authorization: `Bearer ${ordersOnlyToken}` },
    }),
    { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, ORDERS_HUB: ordersFetcher },
  );
  assert.equal(ordersHealthRes.status, 200, "Mevcut Siparisler yetkileri bozulmamali");
});

// Helper: seed a T-Soft storefront_connections row (v3 + REST v1 credentials)
async function seedTsoftStorefront(d1, { id, tenantId, label = "T-Soft Test Magaza", storeDomain = "tsoft-test.example.invalid", apiVersion = "2026-01" }) {
  const enc = await mod.sealSecret(
    JSON.stringify({
      clientId: "v3-client-id",
      clientSecret: "v3-client-secret",
      restV1Username: "rest-user",
      restV1Password: "rest-pass",
    }),
    ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT OR REPLACE INTO storefront_connections
       (id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version, encrypted_credentials_json, is_enabled)
       VALUES (?, ?, 'erp-1', ?, 'tsoft_v3', ?, ?, ?, 1)`,
    )
    .bind(id, tenantId, label, storeDomain, apiVersion, enc)
    .run();
}

// 17. Phase 2: Dogru paketleme, ayni barkodlu iki satir, 12 hane -> 13 hane, manual (barkodsuz gecis), PII bos, already_packed ve overview 503
await SUITE.test("17. [Faz 2] Dogru paketleme, ayni barkodlu iki satir, 12 hane, manual, PII bos, already_packed ve overview 503", async () => {
  assert.equal(mod.normalizeWarehouseBarcode("123456789012"), "0123456789012");
  assert.equal(mod.normalizeWarehouseBarcode("0123456789012"), "0123456789012");
  assert.equal(mod.normalizeWarehouseBarcode("  abc-123 "), "ABC-123");

  // Overview returns clean 503 when orders-hub throws unreachable error
  const failingOrdersHub = {
    fetch: async () => {
      throw new Error("ECONNREFUSED");
    },
  };
  const ov503 = await callWarehouseHub(
    { ENVIRONMENT: "test", ORDERS_HUB: failingOrdersHub },
    { pathAndQuery: "/internal/overview", tenantId: "tenant-wh-p2-a" },
  );
  assert.equal(ov503.status, 503, "orders-hub ulasilamazken overview duzgun 503 donmeli");
  assert.equal(ov503.json.error.code, "ORDERS_HUB_UNREACHABLE");

  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-p2-a";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_p2_17",
    tenantId,
    provider: "trendyol",
    label: "Trendyol P2",
    codePrefix: "TY-",
    credentials: { supplierId: "sup-17", apiKey: "k", apiSecret: "s" },
  });

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if ((url.searchParams.get("status") || "").startsWith("Cancelled")) return Response.json({ content: [] });
    return Response.json({
      content: [
        {
          id: 77001,
          orderNumber: "ORD-17001",
          cargoTrackingNumber: "TRK-17001",
          cargoProviderName: "Yurtiçi Kargo",
          status: "Created",
          orderDate: Date.now(),
          shipmentAddress: { fullName: "Gizli Musteri Adi", fullAddress: "Gizli Adres 123", city: "Istanbul" },
          lines: [
            { productName: "Urun A", barcode: "0123456789012", merchantSku: "SKU-A", quantity: 1 },
            { productName: "Urun A (Ek)", barcode: "0123456789012", merchantSku: "SKU-A", quantity: 2 },
            { productName: "Urun B", barcode: "8690000000099", merchantSku: "SKU-B", quantity: 1 },
          ],
        },
      ],
    });
  }, async () => {
    const lookupRes = await callWarehouseHub(whEnv, {
      pathAndQuery: "/internal/lookup?code=ORD-17001",
      tenantId,
    });
    assert.equal(lookupRes.status, 200);
    const pkgKey = lookupRes.json.data.package.packageKey;

    const packRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      actor: "depo_ali",
      body: {
        packageKey: pkgKey,
        items: [
          { barcode: "123456789012", qty: 3, source: "barcode" },
          { barcode: "8690000000099", qty: 1, source: "manual" },
        ],
      },
    });
    assert.equal(packRes.status, 200, `pack-complete 200 donmeli: ${JSON.stringify(packRes.json)}`);
    assert.equal(packRes.json.ok, true);
    assert.equal(packRes.json.data.alreadyPacked, false);
    assert.equal(packRes.json.data.totalQty, 4);
    assert.equal(packRes.json.data.manualCount, 1);
    assert.equal(packRes.json.data.tsoftSyncStatus, "none");

    const dbRow = sqlite
      .prepare(`SELECT order_code, package_key, display_order_code, customer_name, customer_sub, actor, item_count, manual_count, tsoft_sync_status FROM orders_packing WHERE tenant_id = ?`)
      .get(tenantId);
    assert.ok(dbRow, "orders_packing kaydi olusmali");
    assert.equal(dbRow.order_code, pkgKey);
    assert.equal(dbRow.package_key, pkgKey);
    assert.equal(dbRow.display_order_code, "TY-ORD-17001");
    assert.equal(dbRow.customer_name, "", "KVKK: customer_name bos yazilmali");
    assert.equal(dbRow.customer_sub, "", "KVKK: customer_sub bos yazilmali");
    assert.equal(dbRow.actor, "depo_ali");
    assert.equal(dbRow.item_count, 4);
    assert.equal(dbRow.manual_count, 1);

    const afterLookup = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent(pkgKey)}`,
      tenantId,
    });
    assert.equal(afterLookup.status, 200);
    assert.equal(afterLookup.json.data.package.verificationState, "already_packed");
    assert.equal(afterLookup.json.data.package.canVerify, false);
  });
});

// 18. Phase 2: Eksik, fazla, yabanci urun, scan-error, iptal, kopuk magaza, sistemde eksik barkod -> 409 ve sifir kayit
await SUITE.test("18. [Faz 2] Eksik/fazla/yabanci urun, scan-error, iptal, kopuk magaza ve eksik barkodda 409 doner, kayit yazmaz", async () => {
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-p2-18";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_p2_18",
    tenantId,
    provider: "trendyol",
    label: "Trendyol P2-18",
    codePrefix: "TY-",
    credentials: { supplierId: "sup-18", apiKey: "k", apiSecret: "s" },
  });

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };
  let channelDown = false;
  let cancelOrder = false;

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if (channelDown) return new Response("Service Unavailable", { status: 503 });
    if ((url.searchParams.get("status") || "").startsWith("Cancelled")) {
      return Response.json({
        content: cancelOrder
          ? [{ id: 88001, orderNumber: "ORD-18001", cargoTrackingNumber: "TRK-18001", status: "Cancelled", orderDate: Date.now(), lines: [{ productName: "U1", barcode: "8691111111111", quantity: 2 }] }]
          : [],
      });
    }
    return Response.json({
      content: [
        {
          id: 88001,
          orderNumber: "ORD-18001",
          cargoTrackingNumber: "TRK-18001",
          status: "Created",
          orderDate: Date.now(),
          lines: [{ productName: "U1", barcode: "8691111111111", merchantSku: "SKU-1", quantity: 2 }],
        },
        {
          id: 88002,
          orderNumber: "ORD-18002",
          cargoTrackingNumber: "TRK-18002",
          status: "Created",
          orderDate: Date.now(),
          lines: [{ productName: "Barkodsuz Urun", barcode: "", merchantSku: "SKU-ONLY", quantity: 1 }],
        },
      ],
    });
  }, async () => {
    const pkgKey1 = mod.buildOrderPackageKey({
      tenantId,
      channelId: "ch_ty_p2_18",
      rawOrderCode: "ORD-18001",
      shipmentPackageId: "88001",
      trackingNumber: "TRK-18001",
    });
    const pkgKeyMissingBc = mod.buildOrderPackageKey({
      tenantId,
      channelId: "ch_ty_p2_18",
      rawOrderCode: "ORD-18002",
      shipmentPackageId: "88002",
      trackingNumber: "TRK-18002",
    });

    const missingRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: pkgKey1, items: [{ barcode: "8691111111111", qty: 1, source: "barcode" }] },
    });
    assert.equal(missingRes.status, 409);
    assert.equal(missingRes.json.error.code, "MISSING_QUANTITY");

    const extraRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: pkgKey1, items: [{ barcode: "8691111111111", qty: 3, source: "barcode" }] },
    });
    assert.equal(extraRes.status, 409);
    assert.equal(extraRes.json.error.code, "EXTRA_QUANTITY");

    const wrongRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: pkgKey1, items: [{ barcode: "8699999999999", qty: 2, source: "barcode" }] },
    });
    assert.equal(wrongRes.status, 409);
    assert.equal(wrongRes.json.error.code, "WRONG_PRODUCT");

    const noBcRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: pkgKeyMissingBc, items: [{ barcode: "SKU-ONLY", qty: 1, source: "manual" }] },
    });
    assert.equal(noBcRes.status, 409);

    const errRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/scan-error",
      tenantId,
      actor: "depo_vel",
      body: {
        packageKey: pkgKey1,
        orderCode: "TY-ORD-18001",
        channelLabel: "Trendyol P2-18",
        scannedBarcode: "8699999999999",
        reason: "wrong_product",
      },
    });
    assert.equal(errRes.status, 200);
    const errRow = sqlite.prepare(`SELECT customer_name, actor, error_message FROM orders_scan_errors WHERE tenant_id = ?`).get(tenantId);
    assert.equal(errRow.customer_name, "");
    assert.equal(errRow.actor, "depo_vel");
    assert.match(errRow.error_message, /Yanlış ürün/);

    cancelOrder = true;
    const cancelRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: pkgKey1, items: [{ barcode: "8691111111111", qty: 2, source: "barcode" }] },
    });
    assert.equal(cancelRes.status, 409);
    cancelOrder = false;

    channelDown = true;
    const downRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: pkgKey1, items: [{ barcode: "8691111111111", qty: 2, source: "barcode" }] },
    });
    assert.equal(downRes.status, 409);

    const countRow = sqlite.prepare(`SELECT COUNT(*) AS cnt FROM orders_packing WHERE tenant_id = ?`).get(tenantId);
    assert.equal(countRow.cnt, 0, "Engelli durumlarda orders_packing'e hic kayit yazilmamali");
  });
});

// 19. Phase 2: Ayni anda iki istek (idempotent), baska firma izolasyonu, yetkisiz kullanici ve /api/v1/orders/* atlatma engeli
await SUITE.test("19. [Faz 2] Eszamanli iki pack-complete ilk kaydi ezmez; baska firma, yetkisiz kullanici ve /api/v1/orders/* atlatmasi reddedilir", async () => {
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-p2-19";
  seedTenant(sqlite, tenantId, "firma-19");
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_p2_19",
    tenantId,
    provider: "trendyol",
    label: "Trendyol P2-19",
    codePrefix: "TY-",
    credentials: { supplierId: "sup-19", apiKey: "k", apiSecret: "s" },
  });

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };
  const warehouseFetcher = {
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return mod.warehouseHubApp.fetch(req, whEnv);
    },
  };

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if ((url.searchParams.get("status") || "").startsWith("Cancelled")) return Response.json({ content: [] });
    return Response.json({
      content: [
        {
          id: 99001,
          orderNumber: "ORD-19001",
          cargoTrackingNumber: "TRK-19001",
          status: "Created",
          orderDate: Date.now(),
          lines: [{ productName: "U19", barcode: "8691919191919", quantity: 1 }],
        },
      ],
    });
  }, async () => {
    const pkgKey = mod.buildOrderPackageKey({
      tenantId,
      channelId: "ch_ty_p2_19",
      rawOrderCode: "ORD-19001",
      shipmentPackageId: "99001",
      trackingNumber: "TRK-19001",
    });

    const crossTenant = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId: "tenant-other-999",
      body: { packageKey: pkgKey, items: [{ barcode: "8691919191919", qty: 1, source: "barcode" }] },
    });
    assert.equal(crossTenant.status, 404);

    const [r1, r2] = await Promise.all([
      callWarehouseHub(whEnv, {
        method: "POST",
        pathAndQuery: "/internal/pack-complete",
        tenantId,
        actor: "actor_first",
        body: { packageKey: pkgKey, items: [{ barcode: "8691919191919", qty: 1, source: "barcode" }] },
      }),
      callWarehouseHub(whEnv, {
        method: "POST",
        pathAndQuery: "/internal/pack-complete",
        tenantId,
        actor: "actor_second",
        body: { packageKey: pkgKey, items: [{ barcode: "8691919191919", qty: 1, source: "manual" }] },
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const alreadyCount = [r1.json.data.alreadyPacked, r2.json.data.alreadyPacked].filter(Boolean).length;
    assert.equal(alreadyCount, 1, "Eszamanli iki istekten yalnizca biri yeni kayit, digeri alreadyPacked: true donmeli");

    const rows = sqlite.prepare(`SELECT * FROM orders_packing WHERE tenant_id = ?`).all(tenantId);
    assert.equal(rows.length, 1, "Tek paketleme kaydi olmali");

    const now = Math.floor(Date.now() / 1000);
    const ordersOnlyToken = await mod.signJwtHs256(
      {
        sub: "usr_ord_19",
        tenantId,
        tenantCode: "firma-19",
        tenantName: "Test Firma 19",
        username: "usr_ord_19",
        fullName: "Orders Only",
        role: "staff",
        departments: ["orders"],
        iat: now,
        exp: now + 3600,
      },
      JWT_SECRET,
    );
    const tokenHash = await mod.sha256Hex(ordersOnlyToken);
    sqlite
      .prepare(`INSERT OR IGNORE INTO users (id, tenant_id, username, full_name, email, password_hash, password_salt, role, is_active) VALUES (?, ?, ?, 'Orders Only', 'ord19@test.local', 'h', 's', 'staff', 1)`)
      .run("usr_ord_19", tenantId, "usr_ord_19");
    sqlite
      .prepare(`INSERT OR REPLACE INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)`)
      .run("sess_ord_19", tenantId, "usr_ord_19", tokenHash, new Date((now + 3600) * 1000).toISOString());
    sqlite
      .prepare(`INSERT OR IGNORE INTO user_department_permissions (tenant_id, user_id, department_code) VALUES (?, ?, 'orders')`)
      .run(tenantId, "usr_ord_19");

    const gwEnv = { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, ORDERS_HUB: ordersFetcher, WAREHOUSE_HUB: warehouseFetcher };
    const unauthWh = await mod.gateway.fetch(
      new Request("https://gw.test/api/v1/warehouse/pack-complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${ordersOnlyToken}`, "content-type": "application/json" },
        body: JSON.stringify({ packageKey: pkgKey, items: [{ barcode: "8691919191919", qty: 1, source: "barcode" }] }),
      }),
      gwEnv,
    );
    assert.equal(unauthWh.status, 403);

    for (const bypass of ["/api/v1/orders/warehouse-pack-complete", "/api/v1/orders/warehouse-scan-error", "/api/v1/orders/warehouse-tsoft-retry"]) {
      const bp = await mod.gateway.fetch(
        new Request(`https://gw.test${bypass}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ordersOnlyToken}`, "content-type": "application/json" },
          body: JSON.stringify({ packageKey: pkgKey }),
        }),
        gwEnv,
      );
      assert.equal(bp.status, 403, `${bypass} atlatmasi 403 donmeli`);
    }
  });
});

// 20. Phase 2 T-Soft v3: Ayar bos, basari, zaten hedef durumda, iptal durumu
await SUITE.test("20. [Faz 2 T-Soft] Ayar bosken cagri yok; basari, zaten hedef durumda ve iptal kontrolleri dogru calisir", async () => {
  mod.clearTsoftWarehouseTokenCache();
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-tsoft-20";
  await mod.ensureOrdersHubSchema(d1);
  await seedTsoftStorefront(d1, { id: "store20", tenantId, storeDomain: "shop20.example.invalid" });

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  let tsoftV3Calls = [];
  const v3OrderStatusByCode = {
    "TS2001": { id: "5001", orderNumber: "TS2001", orderStatus: 5, orderStatusName: "Kargo Hazır" },
    "TS2002": { id: "5002", orderNumber: "TS2002", orderStatus: 5, orderStatusName: "Kargo Hazır" },
    "TS2003": { id: "5003", orderNumber: "TS2003", orderStatus: 1227, orderStatusName: "Paketlendi" },
    "TS2004": { id: "5004", orderNumber: "TS2004", orderStatus: 9, orderStatusName: "İptal Edildi" },
  };

  await withOfflineFetch(async (urlStr, init) => {
    const url = new URL(urlStr);
    if (url.pathname.includes("/rest1/auth/login/")) {
      return Response.json({ success: true, data: [{ token: "rest-v1-tok" }] });
    }
    if (url.pathname.endsWith("/rest1/order/get")) {
      return Response.json({
        success: true,
        data: Object.keys(v3OrderStatusByCode).map((code) => ({
          OrderCode: code,
          OrderStatusId: "5",
          OrderStatus: "Kargo Hazır",
          OrderDate: new Date().toISOString(),
          CargoName: "DHL",
          CargoTrackingCode: `TRK-${code}`,
          OrderDetails: [{ ProductName: `Urun ${code}`, Barcode: "8692020202020", ProductCode: "P20", Quantity: 1 }],
        })),
      });
    }
    if (url.pathname.includes("/api/v3/admin/")) {
      const method = (init?.method || "GET").toUpperCase();
      const bodyObj = init?.body ? JSON.parse(String(init.body)) : null;
      tsoftV3Calls.push({ method, path: url.pathname + url.search, body: bodyObj });
      if (url.pathname.endsWith("/auth/client-tokens")) {
        return Response.json({ data: { attributes: { accessToken: "v3-tok-20", expiresIn: 3600 } } });
      }
      if (url.pathname.endsWith("/order/order-statuses")) {
        return Response.json({
          data: [
            { id: "5", type: "order-statuses", attributes: { name: "Kargo Hazır", isActive: true } },
            { id: "9", type: "order-statuses", attributes: { name: "İptal Edildi", isActive: true } },
            { id: "1227", type: "order-statuses", attributes: { name: "Paketlendi", isActive: true } },
          ],
        });
      }
      if (url.pathname.endsWith("/order/orders")) {
        const num = url.searchParams.get("filter[orderNumber]");
        const rec = v3OrderStatusByCode[num];
        if (!rec) return Response.json({ data: [] });
        return Response.json({
          data: [{ id: rec.id, type: "orders", attributes: { orderNumber: rec.orderNumber, orderStatus: rec.orderStatus, orderStatusName: rec.orderStatusName } }],
        });
      }
      if (url.pathname.endsWith("/-actions/status")) {
        return Response.json({ data: { ok: true } });
      }
    }
    return new Response("Not Found", { status: 404 });
  }, async () => {
    const mkKey = (code) =>
      mod.buildOrderPackageKey({
        tenantId,
        channelId: "sf_store20",
        rawOrderCode: code,
        trackingNumber: `TRK-${code}`,
      });

    const resEmpty = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: mkKey("TS2001"), items: [{ barcode: "8692020202020", qty: 1, source: "barcode" }] },
    });
    assert.equal(resEmpty.status, 200);
    assert.equal(resEmpty.json.data.tsoftSyncStatus, "none");
    assert.equal(tsoftV3Calls.length, 0, "Ayar bosken T-Soft v3'e hic istek atilmamali");

    await d1
      .prepare(`INSERT OR REPLACE INTO orders_hub_settings (tenant_id, setting_key, setting_value) VALUES (?, 'warehouse_tsoft_packed_status:sf_store20', '1227')`)
      .bind(tenantId)
      .run();

    tsoftV3Calls = [];
    const resOk = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: mkKey("TS2002"), items: [{ barcode: "8692020202020", qty: 1, source: "barcode" }] },
    });
    assert.equal(resOk.status, 200);
    assert.equal(resOk.json.data.tsoftSyncStatus, "synced");
    const postCall = tsoftV3Calls.find((c) => c.method === "POST" && c.path.includes("/-actions/status"));
    assert.ok(postCall, "POST /order/orders/{id}/-actions/status cagrilmali");
    assert.equal(postCall.path, "/api/v3/admin/2026-01/order/orders/5002/-actions/status");
    assert.deepEqual(postCall.body, { orderStatusId: 1227, currentStatusId: 5, notifyCustomer: false });

    tsoftV3Calls = [];
    const resAlready = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: mkKey("TS2003"), items: [{ barcode: "8692020202020", qty: 1, source: "barcode" }] },
    });
    assert.equal(resAlready.status, 200);
    assert.equal(resAlready.json.data.tsoftSyncStatus, "synced");
    assert.equal(
      tsoftV3Calls.filter((c) => c.path.includes("/-actions/status")).length,
      0,
      "Zaten hedef durumdaki siparise tekrar POST atilmamali",
    );

    tsoftV3Calls = [];
    const resCancel = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: mkKey("TS2004"), items: [{ barcode: "8692020202020", qty: 1, source: "barcode" }] },
    });
    assert.equal(resCancel.status, 200);
    assert.equal(resCancel.json.data.tsoftSyncStatus, "failed");
    assert.equal(tsoftV3Calls.filter((c) => c.path.includes("/-actions/status")).length, 0);
    const savedCancelRow = sqlite
      .prepare(`SELECT tsoft_sync_status FROM orders_packing WHERE tenant_id = ? AND package_key = ?`)
      .get(tenantId, mkKey("TS2004"));
    assert.equal(savedCancelRow.tsoft_sync_status, "failed");
  });
});

// 21. Phase 2 T-Soft v3: 403, 409, zaman asimi -> kayit korunur; tsoft-retry; pazaryerinde T-Soft cagrisi olmaz
await SUITE.test("21. [Faz 2 T-Soft] 403/409/zaman asiminda kayit korunur, tsoft-retry calisir ve pazaryerinde T-Soft cagrisi olmaz", async () => {
  mod.clearTsoftWarehouseTokenCache();
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-tsoft-21";
  await mod.ensureOrdersHubSchema(d1);
  await seedTsoftStorefront(d1, { id: "store21", tenantId, storeDomain: "shop21.example.invalid" });
  await seedOrderChannel(d1, {
    id: "ch_ty_p2_21",
    tenantId,
    provider: "trendyol",
    label: "Trendyol 21",
    codePrefix: "TY-",
    credentials: { supplierId: "sup-21", apiKey: "k", apiSecret: "s" },
  });
  await d1
    .prepare(`INSERT OR REPLACE INTO orders_hub_settings (tenant_id, setting_key, setting_value) VALUES (?, 'warehouse_tsoft_packed_status:sf_store21', '1227')`)
    .bind(tenantId)
    .run();

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  let statusPostMode = "403";
  let v3StatusPosts = 0;

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if (url.pathname.includes("/rest1/auth/login/")) {
      return Response.json({ success: true, data: [{ token: "rest-v1-tok" }] });
    }
    if (url.pathname.endsWith("/rest1/order/get")) {
      return Response.json({
        success: true,
        data: ["TS2101", "TS2102", "TS2103"].map((code) => ({
          OrderCode: code,
          OrderStatusId: "5",
          OrderStatus: "Kargo Hazır",
          OrderDate: new Date().toISOString(),
          CargoName: "DHL",
          CargoTrackingCode: `TRK-${code}`,
          OrderDetails: [{ ProductName: `Urun ${code}`, Barcode: "8692121212121", ProductCode: "P21", Quantity: 1 }],
        })),
      });
    }
    if (url.pathname.includes("/integration/order/sellers/")) {
      if ((url.searchParams.get("status") || "").startsWith("Cancelled")) return Response.json({ content: [] });
      return Response.json({
        content: [
          {
            id: 21999,
            orderNumber: "TY-ORD-21",
            cargoTrackingNumber: "TRK-TY21",
            status: "Created",
            orderDate: Date.now(),
            lines: [{ productName: "TY Urun", barcode: "8692199999999", quantity: 1 }],
          },
        ],
      });
    }
    if (url.pathname.includes("/api/v3/admin/")) {
      if (url.pathname.endsWith("/auth/client-tokens")) {
        return Response.json({ data: { attributes: { accessToken: "v3-tok-21", expiresIn: 3600 } } });
      }
      if (url.pathname.endsWith("/order/order-statuses")) {
        return Response.json({
          data: [
            { id: "5", type: "order-statuses", attributes: { name: "Kargo Hazır", isActive: true } },
            { id: "1227", type: "order-statuses", attributes: { name: "Paketlendi", isActive: true } },
          ],
        });
      }
      if (url.pathname.endsWith("/order/orders")) {
        const num = url.searchParams.get("filter[orderNumber]");
        return Response.json({
          data: [{ id: `id-${num}`, type: "orders", attributes: { orderNumber: num, orderStatus: 5, orderStatusName: "Kargo Hazır" } }],
        });
      }
      if (url.pathname.endsWith("/-actions/status")) {
        v3StatusPosts += 1;
        if (statusPostMode === "403") return new Response("Forbidden", { status: 403 });
        if (statusPostMode === "409") return new Response("Conflict", { status: 409 });
        if (statusPostMode === "timeout") {
          const err = new Error("Aborted");
          err.name = "TimeoutError";
          throw err;
        }
        return Response.json({ data: { ok: true } });
      }
    }
    return new Response("Not Found", { status: 404 });
  }, async () => {
    const mkKey = (code) =>
      mod.buildOrderPackageKey({
        tenantId,
        channelId: "sf_store21",
        rawOrderCode: code,
        trackingNumber: `TRK-${code}`,
      });

    const unpackedRetry = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/tsoft-retry",
      tenantId,
      body: { packageKey: mkKey("TS2101") },
    });
    assert.equal(unpackedRetry.status, 409, "Paketlenmemis pakette tsoft-retry 409 donmeli");

    for (const [code, mode] of [["TS2101", "403"], ["TS2102", "409"], ["TS2103", "timeout"]]) {
      statusPostMode = mode;
      const res = await callWarehouseHub(whEnv, {
        method: "POST",
        pathAndQuery: "/internal/pack-complete",
        tenantId,
        body: { packageKey: mkKey(code), items: [{ barcode: "8692121212121", qty: 1, source: "barcode" }] },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.tsoftSyncStatus, "failed", `${mode} hatasinda tsoftSyncStatus failed olmali`);
      const row = sqlite
        .prepare(`SELECT tsoft_sync_status FROM orders_packing WHERE tenant_id = ? AND package_key = ?`)
        .get(tenantId, mkKey(code));
      assert.equal(row.tsoft_sync_status, "failed", `${mode} hatasinda orders_packing kaydi korunmali`);
    }

    statusPostMode = "ok";
    const postsBeforeRetry = v3StatusPosts;
    const retryOk = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/tsoft-retry",
      tenantId,
      body: { packageKey: mkKey("TS2101") },
    });
    assert.equal(retryOk.status, 200);
    assert.equal(retryOk.json.data.tsoftSyncStatus, "synced");
    assert.equal(v3StatusPosts, postsBeforeRetry + 1);

    const retryAgain = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/tsoft-retry",
      tenantId,
      body: { packageKey: mkKey("TS2101") },
    });
    assert.equal(retryAgain.status, 200);
    assert.equal(retryAgain.json.data.tsoftSyncStatus, "synced");
    assert.equal(v3StatusPosts, postsBeforeRetry + 1, "Synced pakette tekrar retry cift yazma yapmamali");

    const postsBeforeTy = v3StatusPosts;
    const tyKey = mod.buildOrderPackageKey({
      tenantId,
      channelId: "ch_ty_p2_21",
      rawOrderCode: "TY-ORD-21",
      shipmentPackageId: "21999",
      trackingNumber: "TRK-TY21",
    });
    const tyPack = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/pack-complete",
      tenantId,
      body: { packageKey: tyKey, items: [{ barcode: "8692199999999", qty: 1, source: "barcode" }] },
    });
    assert.equal(tyPack.status, 200);
    assert.equal(tyPack.json.data.tsoftSyncStatus, "none");
    assert.equal(v3StatusPosts, postsBeforeTy, "Pazaryeri siparisinde T-Soft cagrisi olmamali");
  });
});

// 22. Phase 2 T-Soft Ayar RBAC: Yalnizca super_admin erisir ve PUT yalnizca aktif T-Soft durumunu kabul eder
await SUITE.test("22. [Faz 2 T-Soft Ayar] warehouse-tsoft-status ayarini yalnizca super_admin degistirebilir ve aktif durum dogrulanir", async () => {
  mod.clearTsoftWarehouseTokenCache();
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-tsoft-22";
  seedTenant(sqlite, tenantId, "firma-22");
  await mod.ensureOrdersHubSchema(d1);
  await seedTsoftStorefront(d1, { id: "store22", tenantId, storeDomain: "shop22.example.invalid" });

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const now = Math.floor(Date.now() / 1000);
  async function mkToken(userId, role, departments) {
    const token = await mod.signJwtHs256(
      {
        sub: userId,
        tenantId,
        tenantCode: "firma-22",
        tenantName: "Test Firma 22",
        username: userId,
        fullName: userId,
        role,
        departments,
        iat: now,
        exp: now + 3600,
      },
      JWT_SECRET,
    );
    const tokenHash = await mod.sha256Hex(token);
    sqlite
      .prepare(`INSERT OR IGNORE INTO users (id, tenant_id, username, full_name, email, password_hash, password_salt, role, is_active) VALUES (?, ?, ?, ?, ?, 'h', 's', ?, 1)`)
      .run(userId, tenantId, userId, userId, `${userId}@test.local`, role);
    sqlite
      .prepare(`INSERT OR REPLACE INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)`)
      .run(`sess_${userId}`, tenantId, userId, tokenHash, new Date((now + 3600) * 1000).toISOString());
    for (const dept of departments) {
      sqlite
        .prepare(`INSERT OR IGNORE INTO user_department_permissions (tenant_id, user_id, department_code) VALUES (?, ?, ?)`)
        .run(tenantId, userId, dept);
    }
    return token;
  }

  const staffToken = await mkToken("usr_staff_22", "staff", ["warehouse", "orders"]);
  const adminToken = await mkToken("usr_admin_22", "super_admin", ["warehouse", "orders"]);
  const gwEnv = { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if (url.pathname.endsWith("/auth/client-tokens")) {
      return Response.json({ data: { attributes: { accessToken: "v3-tok-22", expiresIn: 3600 } } });
    }
    if (url.pathname.endsWith("/order/order-statuses")) {
      return Response.json({
        data: [
          { id: "1227", type: "order-statuses", attributes: { name: "Paketlendi", isActive: true } },
          { id: "9999", type: "order-statuses", attributes: { name: "Pasif Durum", isActive: false } },
        ],
      });
    }
    return new Response("Not Found", { status: 404 });
  }, async () => {
    const staffGet = await mod.gateway.fetch(
      new Request("https://gw.test/api/v1/orders/settings/warehouse-tsoft-status", {
        headers: { Authorization: `Bearer ${staffToken}` },
      }),
      gwEnv,
    );
    assert.equal(staffGet.status, 403, "staff kullanici warehouse-tsoft-status GET icin 403 almali");

    const staffPut = await mod.gateway.fetch(
      new Request("https://gw.test/api/v1/orders/settings/warehouse-tsoft-status", {
        method: "PUT",
        headers: { Authorization: `Bearer ${staffToken}`, "content-type": "application/json" },
        body: JSON.stringify({ channelId: "sf_store22", targetStatusId: "1227" }),
      }),
      gwEnv,
    );
    assert.equal(staffPut.status, 403, "staff kullanici warehouse-tsoft-status PUT icin 403 almali");

    const adminGet = await mod.gateway.fetch(
      new Request("https://gw.test/api/v1/orders/settings/warehouse-tsoft-status", {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      gwEnv,
    );
    assert.equal(adminGet.status, 200);
    const getJson = await adminGet.json();
    assert.equal(getJson.data.stores.length, 1);
    assert.equal(getJson.data.stores[0].channelId, "sf_store22");
    assert.equal(getJson.data.stores[0].statuses.length, 2);

    const putInactive = await mod.gateway.fetch(
      new Request("https://gw.test/api/v1/orders/settings/warehouse-tsoft-status", {
        method: "PUT",
        headers: { Authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ channelId: "sf_store22", targetStatusId: "9999" }),
      }),
      gwEnv,
    );
    assert.equal(putInactive.status, 422, "Pasif T-Soft durumu 422 ile reddedilmeli");

    const putActive = await mod.gateway.fetch(
      new Request("https://gw.test/api/v1/orders/settings/warehouse-tsoft-status", {
        method: "PUT",
        headers: { Authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ channelId: "sf_store22", targetStatusId: "1227" }),
      }),
      gwEnv,
    );
    assert.equal(putActive.status, 200);
    const putJson = await putActive.json();
    assert.equal(putJson.data.selectedStatusId, "1227");
  });
});

// 23. [Hata 1] PUT /settings/warehouse-tsoft-status yanit tipi {channelId, selectedStatusId} ile ekran uyumu
await SUITE.test("23. [Hata 1] PUT warehouse-tsoft-status yaniti api.ts ve SettingsPage ile uyumlu olmali", async () => {
  const settingsSrc = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/components/SettingsPage.tsx"), "utf8");
  const putHandlerStart = settingsSrc.indexOf("async function handleChangeTsoftPackedStatus");
  assert.ok(putHandlerStart >= 0, "handleChangeTsoftPackedStatus SettingsPage.tsx icinde bulunmali");
  const putHandlerSlice = settingsSrc.slice(putHandlerStart, putHandlerStart + 1200);
  assert.ok(
    !putHandlerSlice.includes("res.data.stores"),
    "SettingsPage PUT yanitinda res.data.stores beklememeli; yalnizca ilgili magazanin selectedStatusId alanini guncellemeli",
  );
  assert.ok(
    putHandlerSlice.includes("selectedStatusId"),
    "SettingsPage PUT yanitinda ilgili magazanin selectedStatusId alanini guncellemeli",
  );
  assert.ok(
    settingsSrc.includes("Kayıtlı durum (ID:"),
    "SettingsPage kayitli durum listede yoksa veya liste alinamadiysa 'Kayıtlı durum (ID: ...)' secenegini gostermeli",
  );

  const apiSrc = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/utils/api.ts"), "utf8");
  assert.ok(
    !apiSrc.includes("apiOrdersSetWarehouseTsoftStatus(\n  gatewayUrl: string,\n  token: string,\n  channelId: string,\n  targetStatusId: string | null,\n): Promise<WarehouseTsoftSettingsCallResult>"),
    "apiOrdersSetWarehouseTsoftStatus ayri yanit tipi kullanmali",
  );

  await withOfflineFetch(async (urlStr, init) => {
    const url = new URL(urlStr);
    assert.equal(url.pathname, "/api/v1/orders/settings/warehouse-tsoft-status");
    assert.equal((init?.method || "GET").toUpperCase(), "PUT");
    return Response.json({ ok: true, data: { channelId: "sf_store23", selectedStatusId: "1227" } });
  }, async () => {
    const res = await mod.apiOrdersSetWarehouseTsoftStatus("https://gw.test", "tok-23", "sf_store23", "1227");
    assert.equal(res.ok, true);
    assert.equal(res.data?.channelId, "sf_store23");
    assert.equal(res.data?.selectedStatusId, "1227");
  });
});

// 24. [Hata 2] Durum listesi 500 veya mevcut durum listede yok -> T-Soft'a yazma yok, failed
await SUITE.test("24. [Hata 2] Siparis iptal + durum listesi 500 veya mevcut durum listede yoksa T-Soft'a yazma olmaz", async () => {
  mod.clearTsoftWarehouseTokenCache();
  const { d1 } = createRealD1();
  const tenantId = "tenant-wh-bug2-24";
  await mod.ensureOrdersHubSchema(d1);
  await seedTsoftStorefront(d1, { id: "store24", tenantId, storeDomain: "shop24.example.invalid" });

  let statusListMode = "500";
  let orderStatusValue = 9;
  let statusPostCalls = 0;

  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if (url.pathname.endsWith("/auth/client-tokens")) {
      return Response.json({ data: { attributes: { accessToken: "v3-tok-24", expiresIn: 3600 } } });
    }
    if (url.pathname.endsWith("/order/orders")) {
      return Response.json({
        data: [{ id: "9024", type: "orders", attributes: { orderNumber: "TS2401", orderStatus: orderStatusValue } }],
      });
    }
    if (url.pathname.endsWith("/order/order-statuses")) {
      if (statusListMode === "500") return new Response("Internal Error", { status: 500 });
      return Response.json({
        data: [
          { id: "5", type: "order-statuses", attributes: { name: "Kargo Hazır", isActive: true } },
          { id: "1227", type: "order-statuses", attributes: { name: "Paketlendi", isActive: true } },
        ],
      });
    }
    if (url.pathname.endsWith("/-actions/status")) {
      statusPostCalls += 1;
      return Response.json({ data: { ok: true } });
    }
    return new Response("Not Found", { status: 404 });
  }, async () => {
    // Case A: order is in cancelled status (9) and status list returns 500 -> NO write
    statusListMode = "500";
    orderStatusValue = 9;
    const res500 = await mod.syncTsoftOrderStatusOnPack({
      db: d1,
      tenantId,
      encryptionKey: ENC_KEY,
      channelId: "sf_store24",
      rawOrderCode: "TS2401",
      targetStatusId: "1227",
    });
    assert.equal(res500.status, "failed");
    assert.equal(res500.message, "Sipariş durumu doğrulanamadı, tekrar deneyin");
    assert.equal(statusPostCalls, 0, "Durum listesi 500 iken T-Soft'a yazilmamali");

    // Case B: status list 200 but order's currentStatusId (777) is NOT in list -> NO write
    statusListMode = "200";
    orderStatusValue = 777;
    const resMissing = await mod.syncTsoftOrderStatusOnPack({
      db: d1,
      tenantId,
      encryptionKey: ENC_KEY,
      channelId: "sf_store24",
      rawOrderCode: "TS2401",
      targetStatusId: "1227",
    });
    assert.equal(resMissing.status, "failed");
    assert.equal(resMissing.message, "Sipariş durumu doğrulanamadı, tekrar deneyin");
    assert.equal(statusPostCalls, 0, "Mevcut durum listede yokken T-Soft'a yazilmamali");
  });
});

// 25. [Hata 3] Retry sirasinda siparis ilerlemis (Kargoya Verildi) -> skipped, HTTP 200, yazma yok
await SUITE.test("25. [Hata 3] Retry sirasinda siparis Kargoya Verildi ise skipped doner, yazma olmaz ve DB/lookup tanir", async () => {
  mod.clearTsoftWarehouseTokenCache();
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-bug3-25";
  await mod.ensureOrdersHubSchema(d1);
  await seedTsoftStorefront(d1, { id: "store25", tenantId, storeDomain: "shop25.example.invalid" });
  await d1
    .prepare(`INSERT OR REPLACE INTO orders_hub_settings (tenant_id, setting_key, setting_value) VALUES (?, 'warehouse_tsoft_packed_status:sf_store25', '1227')`)
    .bind(tenantId)
    .run();

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };
  const pkgKey = mod.buildOrderPackageKey({
    tenantId,
    channelId: "sf_store25",
    rawOrderCode: "TS2501",
    trackingNumber: "TRK-TS2501",
  });

  await d1
    .prepare(
      `INSERT INTO orders_packing (tenant_id, order_code, package_key, display_order_code, channel_id, customer_name, customer_sub, actor, packed_at, item_count, manual_count, tsoft_sync_status)
       VALUES (?, ?, ?, 'TS2501', 'sf_store25', '', '', 'depo_u', ?, 1, 0, 'failed')`,
    )
    .bind(tenantId, pkgKey, pkgKey, new Date().toISOString())
    .run();

  let statusPostCalls = 0;
  await withOfflineFetch(async (urlStr) => {
    const url = new URL(urlStr);
    if (url.pathname.includes("/rest1/auth/login/")) {
      return Response.json({ success: true, data: [{ token: "rest-v1-25" }] });
    }
    if (url.pathname.endsWith("/rest1/order/get")) {
      return Response.json({
        success: true,
        data: [
          {
            OrderCode: "TS2501",
            OrderStatusId: "5",
            OrderStatus: "Kargo Hazır",
            OrderDate: new Date().toISOString(),
            CargoName: "DHL",
            CargoTrackingCode: "TRK-TS2501",
            OrderDetails: [{ ProductName: "Urun 25", Barcode: "8692525252525", ProductCode: "P25", Quantity: 1 }],
          },
        ],
      });
    }
    if (url.pathname.endsWith("/auth/client-tokens")) {
      return Response.json({ data: { attributes: { accessToken: "v3-tok-25", expiresIn: 3600 } } });
    }
    if (url.pathname.endsWith("/order/order-statuses")) {
      return Response.json({
        data: [
          { id: "5", type: "order-statuses", attributes: { name: "Kargo Hazır", isActive: true } },
          { id: "6", type: "order-statuses", attributes: { name: "Kargoya Verildi", isActive: true } },
          { id: "1227", type: "order-statuses", attributes: { name: "Paketlendi", isActive: true } },
        ],
      });
    }
    if (url.pathname.endsWith("/order/orders")) {
      return Response.json({
        data: [{ id: "9025", type: "orders", attributes: { orderNumber: "TS2501", orderStatus: 6, orderStatusName: "Kargoya Verildi" } }],
      });
    }
    if (url.pathname.endsWith("/-actions/status")) {
      statusPostCalls += 1;
      return Response.json({ data: { ok: true } });
    }
    return new Response("Not Found", { status: 404 });
  }, async () => {
    const retryRes = await callWarehouseHub(whEnv, {
      method: "POST",
      pathAndQuery: "/internal/tsoft-retry",
      tenantId,
      body: { packageKey: pkgKey },
    });
    assert.equal(retryRes.status, 200, `Ilerlemis sipariste HTTP 200 donmeli: ${JSON.stringify(retryRes.json)}`);
    assert.equal(retryRes.json.ok, true);
    assert.equal(retryRes.json.data.tsoftSyncStatus, "skipped");
    assert.equal(retryRes.json.data.message, "Sipariş T-Soft'ta ilerlemiş, durum değiştirilmedi");
    assert.equal(statusPostCalls, 0, "Ilerlemis sipariste T-Soft'a yazma yapilmamali");

    const row = sqlite
      .prepare(`SELECT tsoft_sync_status FROM orders_packing WHERE tenant_id = ? AND package_key = ?`)
      .get(tenantId, pkgKey);
    assert.equal(row.tsoft_sync_status, "skipped");

    const lookupRes = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent(pkgKey)}&refresh=1`,
      tenantId,
    });
    assert.equal(lookupRes.status, 200);
    assert.equal(lookupRes.json.data.package.tsoftSyncStatus, "skipped", "normalizeTsoftSyncStatus skipped degerini tanimali");
  });
});

// 26. [Hata 4] D1'de eski token: 401 ve 403'te bir kez yenilenir, yeni token da 403 ise en fazla bir yenileme ile failed
await SUITE.test("26. [Hata 4] D1 eski token 401/403'te bir kez yenilenir, ikinci 403'te failed ve storefront_connections degismez", async () => {
  mod.clearTsoftWarehouseTokenCache();
  const { d1, sqlite } = createRealD1();
  const tenantId = "tenant-wh-bug4-26";
  await mod.ensureOrdersHubSchema(d1);
  await seedTsoftStorefront(d1, { id: "store26", tenantId, storeDomain: "shop26.example.invalid" });

  const staleTokenEnc = await mod.sealSecret("stale-d1-token", ENC_KEY);
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  await d1
    .prepare(`UPDATE storefront_connections SET cached_token_encrypted = ?, token_expires_at = ? WHERE tenant_id = ? AND id = 'store26'`)
    .bind(staleTokenEnc, futureIso, tenantId)
    .run();

  let tokenRefreshCalls = 0;
  let staleRejectCode = 401;
  let rejectFreshToken = false;

  await withOfflineFetch(async (urlStr, init) => {
    const url = new URL(urlStr);
    const authHeader = String(init?.headers?.Authorization || init?.headers?.authorization || "");
    if (url.pathname.endsWith("/auth/client-tokens")) {
      tokenRefreshCalls += 1;
      return Response.json({ data: { attributes: { accessToken: `fresh-tok-${tokenRefreshCalls}`, expiresIn: 3600 } } });
    }
    if (authHeader === "Bearer stale-d1-token") {
      return new Response("Unauthorized", { status: staleRejectCode });
    }
    if (rejectFreshToken) {
      return new Response("Forbidden", { status: 403 });
    }
    if (url.pathname.endsWith("/order/order-statuses")) {
      return Response.json({
        data: [
          { id: "5", type: "order-statuses", attributes: { name: "Kargo Hazır", isActive: true } },
          { id: "1227", type: "order-statuses", attributes: { name: "Paketlendi", isActive: true } },
        ],
      });
    }
    if (url.pathname.endsWith("/order/orders")) {
      return Response.json({
        data: [{ id: "9026", type: "orders", attributes: { orderNumber: "TS2601", orderStatus: 5 } }],
      });
    }
    if (url.pathname.endsWith("/-actions/status")) {
      return Response.json({ data: { ok: true } });
    }
    return new Response("Not Found", { status: 404 });
  }, async () => {
    // Case A: 401 on stale D1 token -> refresh once -> synced
    mod.clearTsoftWarehouseTokenCache();
    tokenRefreshCalls = 0;
    staleRejectCode = 401;
    rejectFreshToken = false;
    const res401 = await mod.syncTsoftOrderStatusOnPack({
      db: d1,
      tenantId,
      encryptionKey: ENC_KEY,
      channelId: "sf_store26",
      rawOrderCode: "TS2601",
      targetStatusId: "1227",
    });
    assert.equal(res401.status, "synced", `401 sonrasi yenileme basarili olmali: ${res401.message}`);
    assert.equal(tokenRefreshCalls, 1, "Token tam olarak 1 kez yenilenmeli");

    // Case B: 403 on stale D1 token -> refresh once -> synced
    mod.clearTsoftWarehouseTokenCache();
    tokenRefreshCalls = 0;
    staleRejectCode = 403;
    rejectFreshToken = false;
    const res403 = await mod.syncTsoftOrderStatusOnPack({
      db: d1,
      tenantId,
      encryptionKey: ENC_KEY,
      channelId: "sf_store26",
      rawOrderCode: "TS2601",
      targetStatusId: "1227",
    });
    assert.equal(res403.status, "synced", `403 sonrasi yenileme basarili olmali: ${res403.message}`);
    assert.equal(tokenRefreshCalls, 1, "Token 403'te tam olarak 1 kez yenilenmeli");

    // Case C: Fresh token ALSO returns 403 -> at most 1 refresh, returns exact permission error
    mod.clearTsoftWarehouseTokenCache();
    tokenRefreshCalls = 0;
    staleRejectCode = 403;
    rejectFreshToken = true;
    const resDouble403 = await mod.syncTsoftOrderStatusOnPack({
      db: d1,
      tenantId,
      encryptionKey: ENC_KEY,
      channelId: "sf_store26",
      rawOrderCode: "TS2601",
      targetStatusId: "1227",
    });
    assert.equal(resDouble403.status, "failed");
    assert.equal(
      resDouble403.message,
      "T-Soft API anahtarında read_orders ve write_order_status izinlerini kontrol edin",
    );
    assert.equal(tokenRefreshCalls, 1, "Ikinci 403'te en fazla bir yenileme yapilmali");

    // Verify storefront_connections was NEVER written to
    const sfRow = sqlite
      .prepare(`SELECT cached_token_encrypted FROM storefront_connections WHERE tenant_id = ? AND id = 'store26'`)
      .get(tenantId);
    assert.equal(sfRow.cached_token_encrypted, staleTokenEnc, "storefront_connections tablosuna yazilmamali");
  });
});

// 27. [Hata 5 & 6] Kayit sirasinda okutma kuyrugu, acik paket tekrar okutma, stale yanit korumasi ve pending retry dugmesi
await SUITE.test("27. [Hata 5 & 6] Saf karar fonksiyonlari: completing kuyrugu, acik paket tekrari, stale yanit korumasi ve pending/skipped retry", async () => {
  const openPkg = {
    packageKey: "v2|t1|sf_s1|TS-100|PKG-100|TRK-100",
    shipmentPackageId: "PKG-100",
    trackingNumber: "TRK-100",
    orderCode: "TS-100",
    rawOrderCode: "100",
  };

  // 1) completing=true iken gelen okutma urun sayilmaz, kuyruga eklenir
  const duringComplete = mod.classifyWarehouseScan({
    rawCode: "NEXT-PKG-200",
    lookupLoading: false,
    completing: true,
    isPackable: true,
    activePackage: openPkg,
    productNormalizedBarcodes: ["8690000000001"],
  });
  assert.deepEqual(duringComplete, { action: "queue", code: "NEXT-PKG-200" });

  // 2) Kayit basarili -> ilk kod yeni paket, kalanlar urun kuyrugunda kalir
  const qSuccess = mod.resolveQueueAfterPackComplete(["NEXT-PKG-200", "8691111111111", "8692222222222"], true);
  assert.equal(qSuccess.nextPackageCode, "NEXT-PKG-200");
  assert.deepEqual(qSuccess.remainingQueue, ["8691111111111", "8692222222222"]);
  assert.equal(qSuccess.warningMessage, null);

  // 3) Kayit basarisiz -> kuyruk temizlenir ve uyari doner
  const qFail = mod.resolveQueueAfterPackComplete(["NEXT-PKG-200", "8691111111111"], false);
  assert.equal(qFail.nextPackageCode, null);
  assert.deepEqual(qFail.remainingQueue, []);
  assert.equal(qFail.warningMessage, "Kayıt tamamlanamadı, bekleyen okutmalar silindi");

  // 4) Acik paketin kendi kimlikleri tekrar okutulursa scan-error yok, 'Bu paket zaten açık'
  for (const ownCode of [openPkg.packageKey, openPkg.shipmentPackageId, openPkg.trackingNumber, openPkg.orderCode, openPkg.rawOrderCode]) {
    const res = mod.classifyWarehouseScan({
      rawCode: ownCode,
      lookupLoading: false,
      completing: false,
      isPackable: true,
      activePackage: openPkg,
      productNormalizedBarcodes: ["8690000000001"],
    });
    assert.deepEqual(res, { action: "already_open", message: "Bu paket zaten açık" });
  }

  // 5) Kod ayni zamanda o paketin urun barkoduysa urun sayilir
  const alsoProduct = mod.classifyWarehouseScan({
    rawCode: "TRK-100",
    lookupLoading: false,
    completing: false,
    isPackable: true,
    activePackage: openPkg,
    productNormalizedBarcodes: ["TRK-100"],
  });
  assert.equal(alsoProduct.action, "product_scan");

  // 6) Stale yanit korumasi: packageKey farkliysa ekrana uygulanmaz
  assert.equal(mod.shouldApplyPackageMutationResponse(openPkg.packageKey, "v2|t1|sf_s1|TS-999|PKG-999|TRK-999"), false);
  assert.equal(mod.shouldApplyPackageMutationResponse(openPkg.packageKey, openPkg.packageKey), true);
  assert.equal(mod.shouldApplyPackageMutationResponse(openPkg.packageKey, null), false);

  // 7) Tekrar gonder dugmesi: paketlenmis + failed/pending -> true; synced/skipped/none/unpacked -> false
  assert.equal(mod.shouldShowTsoftRetryButton(true, "failed"), true);
  assert.equal(mod.shouldShowTsoftRetryButton(true, "pending"), true);
  assert.equal(mod.shouldShowTsoftRetryButton(true, "synced"), false);
  assert.equal(mod.shouldShowTsoftRetryButton(true, "skipped"), false);
  assert.equal(mod.shouldShowTsoftRetryButton(true, "none"), false);
  assert.equal(mod.shouldShowTsoftRetryButton(false, "pending"), false);
});

// 28. [Sade Depo Ekrani] Yonlendirme bandi durumlari (2b) ve Tab tusu yardimcisi
await SUITE.test("28. [Sade Depo Ekrani] Yonlendirme bandi tum durumlari ve Tab tusu davranisi", async () => {
  const base = {
    lookupLoading: false,
    completing: false,
    justCompleted: false,
    isPackable: false,
    allItemsMatched: false,
    totalScannedQty: 0,
    totalExpectedQty: 0,
    lookupStatus: null,
    verificationState: null,
    conflictReason: null,
    lookupMessage: null,
    lookupError: null,
    scanAlert: null,
  };

  // Paket yok (mavi)
  const idle = mod.resolveWarehouseBannerState(base);
  assert.equal(idle.tone, "blue");
  assert.equal(idle.title, "Paket barkodunu okutun");

  // Yukleniyor (mavi)
  const loading = mod.resolveWarehouseBannerState({ ...base, lookupLoading: true });
  assert.equal(loading.tone, "blue");
  assert.equal(loading.title, "Paket açılıyor...");

  // Paket acik (mavi)
  const open = mod.resolveWarehouseBannerState({
    ...base,
    isPackable: true,
    totalScannedQty: 1,
    totalExpectedQty: 3,
  });
  assert.equal(open.tone, "blue");
  assert.equal(open.title, "Ürünü okutun");
  assert.equal(open.subtitle, "1 / 3 ürün tamam");

  // Tum urunler tamam (yesil)
  const ready = mod.resolveWarehouseBannerState({
    ...base,
    isPackable: true,
    allItemsMatched: true,
    totalScannedQty: 3,
    totalExpectedQty: 3,
  });
  assert.equal(ready.tone, "green");
  assert.equal(ready.title, "Tamamla düğmesine basın");

  // Kaydediliyor (mavi)
  const saving = mod.resolveWarehouseBannerState({ ...base, isPackable: true, allItemsMatched: true, completing: true });
  assert.equal(saving.tone, "blue");
  assert.equal(saving.title, "Kaydediliyor...");

  // Yanlis urun (kirmizi)
  const wrong = mod.resolveWarehouseBannerState({
    ...base,
    isPackable: true,
    scanAlert: { kind: "wrong_product", detail: "Barkod pakette yok" },
  });
  assert.equal(wrong.tone, "red");
  assert.equal(wrong.title, "Yanlış ürün");
  assert.equal(wrong.subtitle, "Barkod pakette yok");

  // Fazla urun (kirmizi)
  const extra = mod.resolveWarehouseBannerState({
    ...base,
    isPackable: true,
    scanAlert: { kind: "extra_quantity", detail: "Fazla ürünü çıkarın" },
  });
  assert.equal(extra.tone, "red");
  assert.equal(extra.title, "Fazla ürün");
  assert.equal(extra.subtitle, "Fazla ürünü çıkarın");

  // Tamamlandi (yesil)
  const completed = mod.resolveWarehouseBannerState({ ...base, justCompleted: true });
  assert.equal(completed.tone, "green");
  assert.equal(completed.title, "Paket tamam");
  assert.equal(completed.subtitle, "Sıradaki paketin barkodunu okutun");

  // Iptal / cakisma / eksik barkod / kopuk magaza / bulunamadi (kirmizi + sunucu mesaji)
  for (const blockedCase of [
    { verificationState: "cancelled_info", lookupMessage: "Sipariş iptal edilmiş" },
    { verificationState: "blocked_conflict", conflictReason: "Paket kimliği uyuşmuyor" },
    { verificationState: "blocked_missing_barcode", conflictReason: "Ürün barkodu eksik" },
    { verificationState: "blocked_channel_unavailable", conflictReason: "Mağaza bağlantısı yok" },
    { lookupStatus: "not_found", lookupMessage: "Paket bulunamadı" },
  ]) {
    const blocked = mod.resolveWarehouseBannerState({ ...base, ...blockedCase });
    assert.equal(blocked.tone, "red");
    assert.equal(blocked.title, "Bu paketi paketlemeyin");
    assert.equal(
      blocked.subtitle,
      blockedCase.conflictReason ?? blockedCase.lookupMessage,
    );
  }

  // Zaten paketlenmis (sari)
  const packed = mod.resolveWarehouseBannerState({ ...base, verificationState: "already_packed" });
  assert.equal(packed.tone, "yellow");
  assert.equal(packed.title, "Bu paket zaten paketlenmiş");

  // Kayitta ag hatasi: retry_save (sari + mevcut aciklama)
  const retrySaveNotCreated = mod.resolveWarehouseBannerState({
    ...base,
    isPackable: true,
    allItemsMatched: true,
    totalScannedQty: 2,
    totalExpectedQty: 2,
    scanAlert: {
      kind: "retry_save",
      detail: "Kayıt sunucuda oluşmadı. Okutmalar korundu, Tamamla düğmesine tekrar basın.",
    },
  });
  assert.equal(retrySaveNotCreated.tone, "yellow");
  assert.equal(retrySaveNotCreated.title, "Kaydedilemedi, tekrar deneyin");
  assert.equal(
    retrySaveNotCreated.subtitle,
    "Kayıt sunucuda oluşmadı. Okutmalar korundu, Tamamla düğmesine tekrar basın.",
  );

  // Sorguda ag hatasi: lookupIsNetworkError (sari)
  const lookupNetErr = mod.resolveWarehouseBannerState({
    ...base,
    lookupError: "Sunucuya ulaşılamadı.",
    lookupIsNetworkError: true,
  });
  assert.equal(lookupNetErr.tone, "yellow");
  assert.equal(lookupNetErr.title, "Bağlantı yok, paketi tekrar okutun");
  assert.equal(lookupNetErr.subtitle, "Sunucuya ulaşılamadı.");

  // Eksik urun uyarisi (sari)
  const missingItems = mod.resolveWarehouseBannerState({
    ...base,
    isPackable: true,
    scanAlert: {
      kind: "missing_items",
      detail: "Paketlemeyi tamamlamak için tüm ürünleri okutun.",
    },
  });
  assert.equal(missingItems.tone, "yellow");
  assert.equal(missingItems.title, "Eksik ürün var");
  assert.equal(missingItems.subtitle, "Paketlemeyi tamamlamak için tüm ürünleri okutun.");

  // Sunucu reddi: iptal / celiski / uyusmazlik (kirmizi)
  const serverReject = mod.resolveWarehouseBannerState({
    ...base,
    isPackable: true,
    scanAlert: {
      kind: "error",
      detail: "Sipariş iptal edilmiş",
    },
  });
  assert.equal(serverReject.tone, "red");
  assert.equal(serverReject.title, "Bu paketi paketlemeyin");
  assert.equal(serverReject.subtitle, "Sipariş iptal edilmiş");

  // Tab tusu yardimcisi: dolu kutuda gonderir, bos/boslukta normal davranir
  assert.equal(mod.shouldHandleScanInputTab("8690000000001"), true);
  assert.equal(mod.shouldHandleScanInputTab("  PKG-100  "), true);
  assert.equal(mod.shouldHandleScanInputTab(""), false);
  assert.equal(mod.shouldHandleScanInputTab("   \t "), false);
});

// 29. [Iptal b - Depo] T-Soft iptal sorgusu 500 verince depo sorgusu CANCELLATION_CHECK_FAILED ile durur
await SUITE.test("29. [Iptal b - Depo] T-Soft iptal sorgusu 500 verince paketleme CANCELLATION_CHECK_FAILED ile durur", async () => {
  const { d1 } = createRealD1();
  const tenantId = "tenant-wh-cancel-b";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ts_wh_b",
    tenantId,
    provider: "tsoft_rest",
    label: "T-Soft WH B",
    codePrefix: "TS-",
    credentials: { storeDomain: "https://tsoft-wh-b.test", username: "u", password: "p" },
  });
  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr, init) => {
    if (urlStr.includes("/rest1/auth/login/")) {
      return Response.json({ success: true, data: [{ token: "tok-wh-b", expirationTime: "2099-01-01 00:00:00" }] });
    }
    const body = new URLSearchParams(String(init?.body || ""));
    if (body.get("OrderStatusId") === "9") {
      return new Response("Internal Error", { status: 500 });
    }
    return Response.json({
      success: true,
      data: [{
        OrderId: "5001",
        OrderCode: "TSWH5001",
        OrderStatusId: "3",
        OrderStatus: "Hazırlanıyor",
        OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)),
        OrderDetails: [{ ProductName: "Bot", Barcode: "8695001000001", Quantity: "1" }],
      }],
    });
  }, async () => {
    const res = await callWarehouseHub(whEnv, {
      pathAndQuery: "/internal/lookup?code=TSWH5001",
      tenantId,
    });
    assert.equal(res.status, 409, `T-Soft iptal 500de 409 donmeli: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.error?.code, "CANCELLATION_CHECK_FAILED");
  });
});

// 30. [Iptal h - Depo] Ayni siparis numarali iki paketten biri iptalken diger paket verified doner ve uyari verir
await SUITE.test("30. [Iptal h - Depo] Ayni siparis numarali baska paket iptalken diger paket verified olur ve uyari doner", async () => {
  const { d1 } = createRealD1();
  const tenantId = "tenant-wh-cancel-h";
  await mod.ensureOrdersHubSchema(d1);
  await seedOrderChannel(d1, {
    id: "ch_ty_wh_h",
    tenantId,
    provider: "trendyol",
    label: "Trendyol WH H",
    codePrefix: "TY-",
    credentials: { supplierId: "sup-h", apiKey: "k", apiSecret: "s" },
  });
  const pkg1Key = mod.buildOrderPackageKey({
    tenantId,
    channelId: "ch_ty_wh_h",
    rawOrderCode: "ORD-WH-H1",
    shipmentPackageId: "PKG-WH-H1",
    trackingNumber: "TRK-WH-H1",
  });
  const pkg2Key = mod.buildOrderPackageKey({
    tenantId,
    channelId: "ch_ty_wh_h",
    rawOrderCode: "ORD-WH-H1",
    shipmentPackageId: "PKG-WH-H2",
    trackingNumber: "TRK-WH-H2",
  });
  await d1
    .prepare(
      `INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id, display_order_code, channel_label, customer_name, cancel_stage)
       VALUES (?, ?, ?, 'ch_ty_wh_h', 'ORD-WH-H1', 'PKG-WH-H1', 'TY-ORD-WH-H1', 'Trendyol WH H', '', 'İşlem yapılmadı')`,
    )
    .bind(tenantId, pkg1Key, pkg1Key)
    .run();

  const ordersFetcher = makeRealOrdersHubFetcher(d1);
  const whEnv = { ENVIRONMENT: "test", ORDERS_HUB: ordersFetcher };

  await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if ((u.searchParams.get("status") || "").includes("Cancelled")) return Response.json({ content: [], totalPages: 1 });
    return Response.json({
      content: [
        {
          id: "PKG-WH-H1",
          orderNumber: "ORD-WH-H1",
          cargoTrackingNumber: "TRK-WH-H1",
          status: "Created",
          orderDate: Date.now(),
          lines: [{ productName: "U1", barcode: "8690000000011", quantity: 1 }],
        },
        {
          id: "PKG-WH-H2",
          orderNumber: "ORD-WH-H1",
          cargoTrackingNumber: "TRK-WH-H2",
          status: "Created",
          orderDate: Date.now(),
          lines: [{ productName: "U2", barcode: "8690000000022", quantity: 1 }],
        },
      ],
      totalPages: 1,
    });
  }, async () => {
    const res = await callWarehouseHub(whEnv, {
      pathAndQuery: `/internal/lookup?code=${encodeURIComponent(pkg2Key)}`,
      tenantId,
    });
    assert.equal(res.status, 200, `Diger paket durdurulmamali: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.data?.package?.verificationState, "verified");
    assert.ok(
      (res.json?.data?.warnings || []).includes("Bu sipariş numarasında iptal kaydı da var; paketteki ürünleri kontrol edin."),
      `Uyari donmeli: ${JSON.stringify(res.json?.data?.warnings)}`,
    );
  });
});

SUITE.finish();
