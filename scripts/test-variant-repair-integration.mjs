/**
 * Real-schema SQLite integration test suite for Variant Repair (A1..A5) & Previous 7 Fixes (B1..B7).
 * - Loads ALL real SQL migrations from packages/core-db/migrations/0001..0010 into Node's real SQLite engine.
 * - Executes the REAL TypeScript modules (storefront-routes.ts, outbox-drainer.ts, tsoft-v3.ts, tsoft-v1.ts).
 * - Uses a 100% offline mocked fetch (ZERO live T-Soft API calls).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const repoRoot = process.cwd();
const require = createRequire(import.meta.url);
const esbuild = require(path.join(repoRoot, "workers/erp-connect/node_modules/esbuild"));

// 1. Bundle real TypeScript modules into a temporary ESM bundle
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cnr-repair-test-"));
const entryFile = path.join(tmpDir, "entry.ts");
const outFile = path.join(tmpDir, "bundle.mjs");

fs.writeFileSync(
  entryFile,
  `
export { Hono } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/node_modules/hono/dist/index.js"))};
export { encryptAesGcm, createTsoftRestTokenContext } from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export { storefrontRoutes } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/storefront-routes.ts"))};
export {
  drainOutboxToStorefronts,
  autoCreateMissingDraftProducts,
  acquireVariantAddLock,
  releaseVariantAddLock,
  queryModelErpSkus,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/outbox-drainer.ts"))};
export {
  planTsoftV3VariantRepairs,
  tsoftV3CreateVariants,
  tsoftV3ApplyVariantRepairs,
  tsoftV3RollbackVariantRepairs,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/tsoft-v3.ts"))};
export { tsoftV1CreatePassiveDraftProduct } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/tsoft-v1.ts"))};
`,
  "utf8",
);

await esbuild.build({
  entryPoints: [entryFile],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: outFile,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(outFile).href);
const {
  Hono,
  encryptAesGcm,
  createTsoftRestTokenContext,
  storefrontRoutes,
  drainOutboxToStorefronts,
  autoCreateMissingDraftProducts,
  acquireVariantAddLock,
  releaseVariantAddLock,
  queryModelErpSkus,
  planTsoftV3VariantRepairs,
  tsoftV3CreateVariants,
  tsoftV3ApplyVariantRepairs,
  tsoftV1CreatePassiveDraftProduct,
} = mod;

// 2. D1-compatible adapter over real node:sqlite DatabaseSync
function createRealD1FromMigrations(options = {}) {
  const { excludeFiles = [], extraMigrations = [] } = options;
  const excludeSet = new Set(excludeFiles);
  const sqlite = new DatabaseSync(":memory:");
  const migrationsDir = path.join(repoRoot, "packages/core-db/migrations");
  const diskEntries = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql") && !excludeSet.has(f))
    .sort()
    .map((name) => ({ name, sql: fs.readFileSync(path.join(migrationsDir, name), "utf8") }));
  const allEntries = [...diskEntries, ...extraMigrations].sort((a, b) => a.name.localeCompare(b.name));
  const appliedFiles = [];
  for (const entry of allEntries) {
    sqlite.exec(entry.sql);
    appliedFiles.push(entry.name);
  }

  function makeStatement(sql, bound = []) {
    return {
      bind(...args) {
        return makeStatement(sql, args);
      },
      async first(colName) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...bound);
        if (!row) return null;
        if (colName) return row[colName] ?? null;
        return { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...bound).map((r) => ({ ...r }));
        return { success: true, results: rows, meta: { changes: 0 } };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...bound);
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  const d1 = {
    _sqlite: sqlite,
    prepare(sql) {
      return makeStatement(sql, []);
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) {
        out.push(await s.run());
      }
      return out;
    },
  };
  return { d1, sqlite, migrationCount: appliedFiles.length, appliedFiles };
}

function assertRequiredVariantRepairSchema(sqlite, appliedFiles) {
  const requiredMigrations = [
    "0001_initial_schema.sql",
    "0004_erp_connect.sql",
    "0006_storefront_tsoft.sql",
    "0010_variant_repair_and_locks.sql",
  ];
  for (const req of requiredMigrations) {
    assert.ok(appliedFiles.includes(req), `Zorunlu migration eksik: ${req}`);
  }
  for (let i = 1; i < appliedFiles.length; i++) {
    assert.ok(
      appliedFiles[i - 1].localeCompare(appliedFiles[i]) < 0,
      `Migration sirasi bozuk: ${appliedFiles[i - 1]} -> ${appliedFiles[i]}`,
    );
  }
  const tables = new Set(
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
  );
  for (const tbl of ["erp_connections", "erp_sku_state", "storefront_connections", "tsoft_variant_add_locks", "variant_repair_snapshots"]) {
    assert.ok(tables.has(tbl), `Zorunlu tablo eksik: ${tbl}`);
  }
  const erpCols = new Set(sqlite.prepare("PRAGMA table_info(erp_sku_state)").all().map((c) => c.name));
  for (const col of ["barcode", "product_code", "color_code", "size_code", "stock_quantity", "site_sale_minor", "vat_rate_bps", "currency"]) {
    assert.ok(erpCols.has(col), `erp_sku_state zorunlu kolonu eksik: ${col}`);
  }
  assert.ok(!erpCols.has("group_key"), "erp_sku_state tablosunda group_key kolonu olmamali");
}

// 3. Stateful offline T-Soft mock server (ZERO live network calls)
function createMockTsoftWorld() {
  const stores = new Map();
  const recordedRequests = [];

  function ensureStore(host) {
    if (!stores.has(host)) {
      stores.set(host, {
        products: new Map(),
        variants: new Map(),
        nextProductId: 5000,
        nextVariantId: 9000,
        nextOptionId: 500,
        variantGroups: [
          { id: 1, groupName: "Renk" },
          { id: 2, groupName: "Beden" },
        ],
        variantOptions: [
          { id: 101, groupId: 1, name: "SİYAH" },
          { id: 102, groupId: 1, name: "MAVİ" },
          { id: 103, groupId: 1, name: "LİLA GRİ" },
          { id: 201, groupId: 2, name: "40" },
          { id: 202, groupId: 2, name: "41" },
          { id: 203, groupId: 2, name: "42" },
          { id: 204, groupId: 2, name: "43" },
        ],
        faults: {
          failVariantsReadForProductIds: new Set(),
          failFindByCode: false,
          failVariantGroups503: false,
          partialUpdateLeaveSkuOldForVariantIds: new Set(),
          rejectVariantCode422Mode: null, // "good" | "bad_barcode" | null
          failV3CreateForProductIds: new Set(),
          hideBarcodesInList: new Set(),
          ambiguous502AfterPostForBarcodes: new Set(),
          networkDropAfterPostForBarcodes: new Set(),
        },
      });
    }
    return stores.get(host);
  }

  function optionName(store, id) {
    if (!id) return "";
    return store.variantOptions.find((o) => o.id === Number(id))?.name ?? "";
  }

  function serializeVariant(store, v) {
    return {
      id: String(v.id),
      type: "variants",
      attributes: {
        productId: Number(v.productId),
        typeId1: v.typeId1 ?? 0,
        typeId2: v.typeId2 ?? 0,
        typeName1: v.typeId1 ? optionName(store, v.typeId1) : "",
        typeName2: v.typeId2 ? optionName(store, v.typeId2) : "",
        sku: v.sku,
        variantCode: v.variantCode,
        productBarcode: v.productBarcode,
        stock: v.stock,
        salePrice: v.salePrice,
        salePriceDiscount: v.salePriceDiscount,
        isActive: v.isActive,
      },
    };
  }

  function jsonResp(status, data) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/vnd.api+json" },
    });
  }

  const mockFetch = async (input, init = {}) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init.method || "GET").toUpperCase();
    const rawBody = typeof init.body === "string" ? init.body : "";
    recordedRequests.push({ method, url: urlStr, host: url.host, pathname: url.pathname, search: url.search, body: rawBody });

    if (!url.host.endsWith(".test")) {
      throw new Error(`FATAL: Live network call blocked in test! Tried to reach ${urlStr}`);
    }
    if (method === "DELETE") {
      throw new Error(`FATAL: DELETE call is forbidden! ${urlStr}`);
    }

    const store = ensureStore(url.host);

    // REST v1 endpoints
    if (url.pathname.startsWith("/rest1/auth/login")) {
      return jsonResp(200, { success: true, data: [{ token: "v1-mock-token" }] });
    }
    if (url.pathname === "/rest1/category/getCategories") {
      return jsonResp(200, {
        success: true,
        data: [{ CategoryId: "835", CategoryCode: "835", CategoryName: "Mağaza Ürünler" }],
      });
    }
    if (url.pathname === "/rest1/product/getProducts") {
      const params = new URLSearchParams(rawBody);
      const filterCode = params.get("ProductCode") || "";
      const list = Array.from(store.products.values())
        .filter((p) => !filterCode || p.productCode.toUpperCase() === filterCode.toUpperCase())
        .map((p) => ({
          ProductId: p.id,
          ProductCode: p.productCode,
          ProductName: p.name,
          DefaultCategoryCode: p.categoryId,
          IsActive: p.visibility ? "1" : "0",
        }));
      return jsonResp(200, { success: true, data: list });
    }
    if (url.pathname === "/rest1/product/createProducts") {
      const params = new URLSearchParams(rawBody);
      const dataArr = JSON.parse(params.get("data") || "[]");
      const first = dataArr[0] || {};
      const pid = String(store.nextProductId++);
      const wsCode = String(first.ProductCode || `DRAFT-${pid}`);
      store.products.set(pid, {
        id: pid,
        productCode: wsCode,
        name: String(first.ProductName || wsCode),
        categoryId: String(first.DefaultCategoryCode || ""),
        stock: Number(first.Stock || 0),
        price: Number(first.SellingPrice || 0),
        discountPrice: Number(first.DiscountedSellingPrice || 0),
        images: [],
        visibility: false,
      });
      return jsonResp(200, {
        success: true,
        data: [{ id: pid, ProductCode: wsCode }],
        message: [{ text: [{ id: pid }] }],
      });
    }

    // Admin API v3 OAuth token
    if (url.pathname.includes("/auth/token") || url.pathname.includes("/oauth/token")) {
      return jsonResp(200, { access_token: "v3-mock-token", expires_in: 3600 });
    }

    // Variant groups
    if (url.pathname.endsWith("/catalog/variant-groups") && method === "GET") {
      if (store.faults.failVariantGroups503) {
        return jsonResp(503, { errors: [{ detail: "Service Unavailable" }] });
      }
      return jsonResp(200, {
        data: store.variantGroups.map((g) => ({ id: String(g.id), attributes: { groupName: g.groupName } })),
        meta: { page: { lastPage: 1 } },
      });
    }

    // Variant group options
    if (url.pathname.endsWith("/catalog/variant-group-options") && method === "GET") {
      if (store.faults.failVariantGroups503) {
        return jsonResp(503, { errors: [{ detail: "Service Unavailable" }] });
      }
      return jsonResp(200, {
        data: store.variantOptions.map((o) => ({
          id: String(o.id),
          attributes: { groupId: o.groupId, name: o.name },
        })),
        meta: { page: { lastPage: 1 } },
      });
    }
    if (url.pathname.endsWith("/catalog/variant-group-options") && method === "POST") {
      const payload = JSON.parse(rawBody || "{}");
      const attrs = payload.data?.attributes || {};
      const newOpt = {
        id: store.nextOptionId++,
        groupId: Number(attrs.groupId || attrs.variantGroupId || 1),
        name: String(attrs.name || ""),
      };
      store.variantOptions.push(newOpt);
      return jsonResp(201, { data: { id: String(newOpt.id), attributes: newOpt } });
    }

    // Products GET
    if (url.pathname.match(/\/catalog\/products\/(\d+)$/) && method === "GET") {
      const pid = url.pathname.match(/\/catalog\/products\/(\d+)$/)[1];
      const p = store.products.get(pid);
      if (!p) return jsonResp(404, { errors: [{ detail: "Not found" }] });
      return jsonResp(200, {
        data: {
          id: p.id,
          attributes: {
            productCode: p.productCode,
            name: p.name,
            stock: p.stock,
            price: p.price,
            discountPrice: p.discountPrice,
            isActive: p.visibility,
          },
        },
      });
    }
    if (url.pathname.endsWith("/catalog/products") && method === "GET") {
      const codeFilter = url.searchParams.get("filter[exact.productCode]") || url.searchParams.get("filter[productCode]") || "";
      const list = Array.from(store.products.values()).filter((p) => !codeFilter || p.productCode.toUpperCase() === codeFilter.toUpperCase());
      return jsonResp(200, {
        data: list.map((p) => ({
          id: p.id,
          attributes: { productCode: p.productCode, name: p.name, stock: p.stock, isActive: p.visibility },
        })),
        meta: { page: { lastPage: 1 } },
      });
    }
    if (url.pathname.match(/\/catalog\/products\/(\d+)$/) && method === "PATCH") {
      const pid = url.pathname.match(/\/catalog\/products\/(\d+)$/)[1];
      const p = store.products.get(pid);
      if (p) {
        const attrs = JSON.parse(rawBody || "{}").data?.attributes || {};
        if (attrs.stock !== undefined) p.stock = Number(attrs.stock);
        if (attrs.price !== undefined) p.price = Number(attrs.price);
        if (attrs.discountPrice !== undefined) p.discountPrice = Number(attrs.discountPrice);
      }
      return jsonResp(200, { data: { id: pid } });
    }

    // Variants GET
    if (url.pathname.endsWith("/catalog/variants") && method === "GET") {
      const pidFilter = url.searchParams.get("filter[productId]") || url.searchParams.get("filter[exact.productId]");
      const wsFilter = url.searchParams.get("filter[exact.variantCode]");
      const skuFilter = url.searchParams.get("filter[exact.sku]");
      const bcFilter =
        url.searchParams.get("filter[exact.productBarcode]") ||
        url.searchParams.get("filter[productBarcode]") ||
        url.searchParams.get("filter[barcode]");

      if (pidFilter && store.faults.failVariantsReadForProductIds.has(String(pidFilter))) {
        return jsonResp(503, { errors: [{ detail: "T-Soft upstream 503" }] });
      }
      if ((wsFilter || skuFilter) && store.faults.failFindByCode) {
        return jsonResp(503, { errors: [{ detail: "Code lookup 503" }] });
      }

      let list = Array.from(store.variants.values()).filter(
        (v) => !store.faults.hideBarcodesInList.has(v.productBarcode.toUpperCase()),
      );
      if (pidFilter) list = list.filter((v) => String(v.productId) === String(pidFilter));
      if (wsFilter) list = list.filter((v) => v.variantCode.toUpperCase() === wsFilter.toUpperCase());
      if (skuFilter) list = list.filter((v) => v.sku.toUpperCase() === skuFilter.toUpperCase());
      if (bcFilter) list = list.filter((v) => v.productBarcode.toUpperCase() === bcFilter.toUpperCase());

      return jsonResp(200, {
        data: list.map((v) => serializeVariant(store, v)),
        meta: { page: { lastPage: 1 } },
      });
    }

    // Variants POST
    if (url.pathname.endsWith("/catalog/variants") && method === "POST") {
      const attrs = JSON.parse(rawBody || "{}").data?.attributes || {};
      const pid = String(attrs.productId || "");
      if (store.faults.failV3CreateForProductIds.has(pid)) {
        return jsonResp(500, { errors: [{ detail: "Simulated variant create failure" }] });
      }
      const postBc = String(attrs.productBarcode || "").toUpperCase();
      if (postBc && store.faults.ambiguous502AfterPostForBarcodes.has(postBc)) {
        return jsonResp(502, { errors: [{ detail: "Gateway timeout after POST accepted" }] });
      }
      if (postBc && store.faults.networkDropAfterPostForBarcodes.has(postBc)) {
        const dropVid = String(store.nextVariantId++);
        store.variants.set(dropVid, {
          id: dropVid,
          productId: pid,
          typeId1: Number(attrs.typeId1 || 0),
          typeId2: Number(attrs.typeId2 || 0),
          sku: String(attrs.sku || ""),
          variantCode: String(attrs.variantCode || attrs.sku || ""),
          productBarcode: String(attrs.productBarcode || ""),
          stock: Number(attrs.stock ?? 0),
          salePrice: Number(attrs.salePrice ?? 0),
          salePriceDiscount: Number(attrs.salePriceDiscount ?? 0),
          isActive: Boolean(attrs.isActive),
        });
        throw Object.assign(new Error("Simulated network drop after T-Soft saved variant"), { name: "AbortError" });
      }
      if (store.faults.rejectVariantCode422Mode && attrs.variantCode !== undefined) {
        return jsonResp(422, { errors: [{ detail: "variantCode cannot be set directly" }] });
      }
      const vid = String(store.nextVariantId++);
      const assignedVariantCode =
        attrs.variantCode !== undefined
          ? String(attrs.variantCode)
          : store.faults.rejectVariantCode422Mode === "bad_barcode"
            ? String(attrs.productBarcode || "")
            : `AUTO-${vid}`;
      const newVar = {
        id: vid,
        productId: pid,
        typeId1: Number(attrs.typeId1 || 0),
        typeId2: Number(attrs.typeId2 || 0),
        sku: String(attrs.sku || ""),
        variantCode: assignedVariantCode,
        productBarcode: String(attrs.productBarcode || ""),
        stock: Number(attrs.stock ?? 0),
        salePrice: Number(attrs.salePrice ?? 0),
        salePriceDiscount: Number(attrs.salePriceDiscount ?? 0),
        isActive: Boolean(attrs.isActive),
      };
      store.variants.set(vid, newVar);
      return jsonResp(201, { data: serializeVariant(store, newVar) });
    }

    // Variants PATCH
    if (url.pathname.match(/\/catalog\/variants\/(\d+)$/) && method === "PATCH") {
      const vid = url.pathname.match(/\/catalog\/variants\/(\d+)$/)[1];
      const v = store.variants.get(vid);
      if (!v) return jsonResp(404, { errors: [{ detail: "Variant not found" }] });
      const attrs = JSON.parse(rawBody || "{}").data?.attributes || {};
      if (attrs.typeId1 !== undefined) v.typeId1 = Number(attrs.typeId1);
      if (attrs.typeId2 !== undefined) v.typeId2 = Number(attrs.typeId2);
      if (attrs.variantCode !== undefined) v.variantCode = String(attrs.variantCode);
      if (attrs.sku !== undefined && !store.faults.partialUpdateLeaveSkuOldForVariantIds.has(vid)) {
        v.sku = String(attrs.sku);
      }
      if (attrs.stock !== undefined) v.stock = Number(attrs.stock);
      if (attrs.salePrice !== undefined) v.salePrice = Number(attrs.salePrice);
      if (attrs.salePriceDiscount !== undefined) v.salePriceDiscount = Number(attrs.salePriceDiscount);
      return jsonResp(200, { data: serializeVariant(store, v) });
    }

    return jsonResp(404, { errors: [{ detail: `Unhandled mock route: ${method} ${urlStr}` }] });
  };

  return { ensureStore, recordedRequests, mockFetch };
}

// Helper to invoke storefrontRoutes via real Hono
function createTestApp(d1, encryptionKey, tenantId = "tenant-1") {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tenantId", tenantId);
    await next();
  });
  app.route("/storefronts", storefrontRoutes);
  return {
    async post(pathStr, body) {
      const req = new Request(`http://localhost${pathStr}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const res = await app.fetch(req, { DB: d1, ENCRYPTION_KEY: encryptionKey });
      const json = await res.json();
      return { status: res.status, json };
    },
  };
}

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.message : String(err)}`);
  }
}

const ENC_KEY = Buffer.alloc(32, 7).toString("base64url");
const world = createMockTsoftWorld();
globalThis.fetch = world.mockFetch;

async function seedBase(d1, storeDomain, sfId, erpConnId, includeV1 = true) {
  const now = new Date().toISOString();
  await d1
    .prepare(
      `INSERT OR IGNORE INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES (?, 'tenant-1', 'Test ERP', 'ACC1', 'korgun_soap', '{}', 'iv', '{}', 1)`,
    )
    .bind(erpConnId)
    .run();
  const creds = includeV1
    ? { clientId: "cid", clientSecret: "csec", restV1Username: "u1", restV1Password: "p1" }
    : { clientId: "cid", clientSecret: "csec" };
  const encCreds = JSON.stringify(await encryptAesGcm(JSON.stringify(creds), ENC_KEY));
  const encToken = JSON.stringify(await encryptAesGcm("v3-mock-token", ENC_KEY));
  const futureExp = new Date(Date.now() + 3600_000).toISOString();
  await d1
    .prepare(
      `INSERT OR REPLACE INTO storefront_connections (
         id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version,
         encrypted_credentials_json, cached_token_encrypted, token_expires_at, default_category_id, is_enabled, created_at, updated_at
       ) VALUES (?, 'tenant-1', ?, ?, 'tsoft_v3', ?, '2026-01', ?, ?, ?, '835', 1, ?, ?)`,
    )
    .bind(sfId, erpConnId, `Mock ${sfId}`, storeDomain, encCreds, encToken, futureExp, now, now)
    .run();
}

console.log("\n=== GERCEK SQLITE MIGRATION + MOCK T-SOFT ENTEGRASYON TESTLERI ===");

// TEST 1: A1 — Real schema has NO erp_sku_state.group_key; migration schema check tolerates extra harmless migrations and fails on missing required migration
await runTest("A1: Gercek migration semasi, ekstra zararsiz migration toleransi, eksik zorunlu migration reddi ve ::/__/bos color_code", async () => {
  const { d1, sqlite, migrationCount, appliedFiles } = createRealD1FromMigrations();
  assert.ok(migrationCount >= 12, `En az 12 migration bekleniyordu, ${migrationCount} yuklendi`);
  assertRequiredVariantRepairSchema(sqlite, appliedFiles);

  // Extra harmless migration MUST pass
  const extra = createRealD1FromMigrations({
    extraMigrations: [{ name: "9999_noop_test.sql", sql: "CREATE TABLE IF NOT EXISTS _test_noop_mig (id TEXT PRIMARY KEY);" }],
  });
  try {
    assertRequiredVariantRepairSchema(extra.sqlite, extra.appliedFiles);
  } finally {
    extra.sqlite.close();
  }

  // Missing required migration MUST fail
  const missing = createRealD1FromMigrations({ excludeFiles: ["0010_variant_repair_and_locks.sql"] });
  try {
    assert.throws(
      () => assertRequiredVariantRepairSchema(missing.sqlite, missing.appliedFiles),
      /Zorunlu migration eksik|Zorunlu tablo eksik/,
      "Eksik zorunlu migration hata vermeli",
    );
  } finally {
    missing.sqlite.close();
  }

  await seedBase(d1, "mock-a1.test", "sf-a1", "erp-a1");
  const store = world.ensureStore("mock-a1.test");
  store.products.set("1001", {
    id: "1001",
    productCode: "FLAMINI-SYH",
    name: "FLAMINI Ayakkabi",
    categoryId: "835",
    stock: 20,
    price: 3868.18,
    discountPrice: 3868.18,
    images: ["https://cdn.test/img1.jpg"],
    visibility: true,
  });
  // Broken variant like user's screenshot: Renk=40 (typeId1=201), Beden=empty (typeId2=0), wsCode=barcode
  store.variants.set("9001", {
    id: "9001",
    productId: "1001",
    typeId1: 201,
    typeId2: 0,
    sku: "8681487656007",
    variantCode: "8681487656007",
    productBarcode: "8681487656007",
    stock: 20,
    salePrice: 3868.18,
    salePriceDiscount: 3868.18,
    isActive: true,
  });
  // Healthy variant: MUST NOT be touched
  store.variants.set("9002", {
    id: "9002",
    productId: "1001",
    typeId1: 101,
    typeId2: 202,
    sku: "FLAMINI-SYH-41",
    variantCode: "FLAMINI-SYH-41",
    productBarcode: "8681487656014",
    stock: 39,
    salePrice: 3868.18,
    salePriceDiscount: 3868.18,
    isActive: true,
  });

  // Insert ERP SKUs with empty color_code (using color_name) AND legacy __ group_key in catalog_models
  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES
         ('tenant-1', 'erp-a1', '8681487656007', 'FLAMINI', 'FLAMINI Ayakkabi', '', 'SİYAH', '40', '40', 20, 386818, 386818, 'h1'),
         ('tenant-1', 'erp-a1', '8681487656014', 'FLAMINI', 'FLAMINI Ayakkabi', '', 'SİYAH', '41', '41', 39, 386818, 386818, 'h2')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO catalog_models (tenant_id, connection_id, group_key, product_code, color_code, custom_title, external_product_id, external_product_code)
       VALUES ('tenant-1', 'erp-a1', 'FLAMINI__SİYAH', 'FLAMINI', '', 'FLAMINI Ayakkabi', '1001', 'FLAMINI-SYH')`,
    )
    .run();

  // Verify shared queryModelErpSkus works for legacy __ key
  const loaded = await queryModelErpSkus(d1, "tenant-1", "erp-a1", "FLAMINI__SİYAH");
  assert.equal(loaded.length, 2, "Legacy __ group_key ile 2 ERP SKU donmeli");

  const app = createTestApp(d1, ENC_KEY);
  const prev = await app.post("/storefronts/sf-a1/repair-variants", {
    connectionId: "erp-a1",
    groupKey: "FLAMINI__SİYAH",
    mode: "preview",
  });
  assert.equal(prev.status, 200);
  assert.equal(prev.json.ok, true);
  assert.equal(prev.json.data.changes.length, 1, "Yalnizca bozuk 9001 varyanti planlanmali, saglikli 9002'ye dokunulmamali");
  assert.equal(prev.json.data.changes[0].variantId, "9001");
  assert.equal(prev.json.data.changes[0].newColor, "SİYAH");
  assert.equal(prev.json.data.changes[0].newSize, "40");
  assert.equal(prev.json.data.changes[0].newWsCode, "FLAMINI-SYH-40");
});

// TEST 2: A2 — 503 unreadable & unmatched NOT counted as healthy; fail-closed uniqueness check
await runTest("A2: 503 okuma hatasi ve eslesmeyen urun saglikli sayilmaz; kod kontrolu fail-closed calisir", async () => {
  const { d1 } = createRealD1FromMigrations();
  await seedBase(d1, "mock-a2.test", "sf-a2", "erp-a2");
  const store = world.ensureStore("mock-a2.test");

  // Product 2001: 503 error on variant read
  store.faults.failVariantsReadForProductIds.add("2001");
  // Product 2002: exists on T-Soft but zero barcode overlap with ERP (unmatched)
  store.variants.set("9202", {
    id: "9202",
    productId: "2002",
    typeId1: 101,
    typeId2: 201,
    sku: "OTHER-40",
    variantCode: "OTHER-40",
    productBarcode: "9999999999999",
    stock: 5,
    salePrice: 100,
    salePriceDiscount: 100,
    isActive: true,
  });
  // Product 2003: broken variant for fail-closed code check test
  store.variants.set("9203", {
    id: "9203",
    productId: "2003",
    typeId1: 201,
    typeId2: 0,
    sku: "8680000002003",
    variantCode: "8680000002003",
    productBarcode: "8680000002003",
    stock: 10,
    salePrice: 200,
    salePriceDiscount: 200,
    isActive: true,
  });

  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES
         ('tenant-1', 'erp-a2', '8680000002001', 'P2001', 'Urun 2001', 'SYH', 'SİYAH', '40', '40', 5, 10000, 10000, 'h1'),
         ('tenant-1', 'erp-a2', '8680000002002', 'P2002', 'Urun 2002', 'SYH', 'SİYAH', '40', '40', 5, 10000, 10000, 'h2'),
         ('tenant-1', 'erp-a2', '8680000002003', 'P2003', 'Urun 2003', 'SYH', 'SİYAH', '40', '40', 10, 20000, 20000, 'h3')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO catalog_models (tenant_id, connection_id, group_key, product_code, color_code, external_product_id, external_product_code)
       VALUES
         ('tenant-1', 'erp-a2', 'P2001::SYH', 'P2001', 'SYH', '2001', 'P2001-SYH'),
         ('tenant-1', 'erp-a2', 'P2002::SYH', 'P2002', 'SYH', '2002', 'P2002-SYH'),
         ('tenant-1', 'erp-a2', 'P2003::SYH', 'P2003', 'SYH', '2003', 'P2003-SYH')`,
    )
    .run();

  const app = createTestApp(d1, ENC_KEY);
  const prev = await app.post("/storefronts/sf-a2/repair-variants", {
    connectionId: "erp-a2",
    mode: "preview",
  });
  assert.equal(prev.status, 200);
  assert.equal(prev.json.data.unreadableProducts, 1, "503 alan urun unreadableProducts=1 olmali");
  assert.equal(prev.json.data.unmatchedProducts, 1, "Barkodu eslesmeyen urun unmatchedProducts=1 olmali");
  assert.equal(prev.json.data.untouchedHealthyProducts, 0, "Hatali/eslesmeyen urunler saglikli sayilmamali");
  assert.equal(prev.json.data.changes.length, 1);

  // Now enable 503 on code uniqueness check -> apply MUST fail-closed and NOT PATCH 9203!
  store.faults.failFindByCode = true;
  const ch = prev.json.data.changes[0];
  const applyRes = await app.post("/storefronts/sf-a2/repair-variants", {
    connectionId: "erp-a2",
    mode: "apply",
    approvedChanges: [ch],
  });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.json.data.repairedCount, 0);
  assert.equal(applyRes.json.data.failedCount, 1);
  assert.match(applyRes.json.data.results[0].error, /benzersizlik kontrolü doğrulanamadı/i);
  assert.equal(store.variants.get("9203").variantCode, "8680000002003", "Fail-closed durumunda variantCode degismemeli");
  store.faults.failFindByCode = false;
});

// TEST 3: A3 — Connection mismatch, empty approval, drift detection, multi-storefront isolation, & field preservation
await runTest("A3: Baglanti uyumu, bos onay engeli, drift reddi, coklu magaza izolasyonu ve stok/fiyat/kategori/gorsel korumasi", async () => {
  const { d1 } = createRealD1FromMigrations();
  await seedBase(d1, "mock-a3-1.test", "sf-a3-1", "erp-a3");
  await seedBase(d1, "mock-a3-2.test", "sf-a3-2", "erp-a3");
  const store1 = world.ensureStore("mock-a3-1.test");
  const store2 = world.ensureStore("mock-a3-2.test");

  // Store 1 has product 3001; Store 2 has product 3002 (different IDs!)
  store1.products.set("3001", {
    id: "3001",
    productCode: "M300-SYH",
    name: "M300",
    categoryId: "835",
    stock: 15,
    price: 999.5,
    discountPrice: 899.5,
    images: ["https://cdn.test/m300.jpg"],
    visibility: true,
  });
  store1.variants.set("9301", {
    id: "9301",
    productId: "3001",
    typeId1: 201,
    typeId2: 0,
    sku: "8680000003001",
    variantCode: "8680000003001",
    productBarcode: "8680000003001",
    stock: 15,
    salePrice: 999.5,
    salePriceDiscount: 899.5,
    isActive: true,
  });
  store2.variants.set("9302", {
    id: "9302",
    productId: "3002",
    typeId1: 201,
    typeId2: 0,
    sku: "8680000003001",
    variantCode: "8680000003001",
    productBarcode: "8680000003001",
    stock: 7,
    salePrice: 777,
    salePriceDiscount: 777,
    isActive: true,
  });

  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES ('tenant-1', 'erp-a3', '8680000003001', 'M300', 'M300 Ayakkabi', 'SYH', 'SİYAH', '40', '40', 15, 99950, 89950, 'h1')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO catalog_models (tenant_id, connection_id, group_key, product_code, color_code, external_product_id, external_product_code)
       VALUES ('tenant-1', 'erp-a3', 'M300::SYH', 'M300', 'SYH', '3001', 'M300-SYH')`,
    )
    .run();
  await d1
    .prepare(
      `CREATE TABLE IF NOT EXISTS storefront_product_links (
         tenant_id TEXT NOT NULL, connection_id TEXT NOT NULL, storefront_id TEXT NOT NULL,
         group_key TEXT NOT NULL, external_product_id TEXT NOT NULL, external_product_code TEXT NOT NULL DEFAULT '',
         updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         PRIMARY KEY (tenant_id, connection_id, storefront_id, group_key)
       )`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO storefront_product_links (tenant_id, connection_id, storefront_id, group_key, external_product_id, external_product_code)
       VALUES
         ('tenant-1', 'erp-a3', 'sf-a3-1', 'M300::SYH', '3001', 'M300-SYH'),
         ('tenant-1', 'erp-a3', 'sf-a3-2', 'M300::SYH', '3002', 'M300-SYH')`,
    )
    .run();

  const app = createTestApp(d1, ENC_KEY);

  // 1) Wrong ERP connection -> 400
  const wrongConn = await app.post("/storefronts/sf-a3-1/repair-variants", {
    connectionId: "other-erp",
    mode: "preview",
  });
  assert.equal(wrongConn.status, 400);
  assert.equal(wrongConn.json.error.code, "STOREFRONT_CONNECTION_MISMATCH");

  // 2) Empty approval -> 400
  const emptyApply = await app.post("/storefronts/sf-a3-1/repair-variants", {
    connectionId: "erp-a3",
    mode: "apply",
    approvedChanges: [],
  });
  assert.equal(emptyApply.status, 400);
  assert.equal(emptyApply.json.error.code, "APPROVAL_REQUIRED");

  // 3) Store 2 preview sees ONLY product 3002 (NOT Store 1's 3001!)
  const prev2 = await app.post("/storefronts/sf-a3-2/repair-variants", {
    connectionId: "erp-a3",
    mode: "preview",
  });
  assert.equal(prev2.status, 200);
  assert.equal(prev2.json.data.changes.length, 1);
  assert.equal(prev2.json.data.changes[0].externalProductId, "3002");
  assert.equal(prev2.json.data.changes[0].storefrontId, "sf-a3-2");

  // 4) Drift detection: preview Store 1, then mutate ERP color to MAVİ before apply -> MUST BE REJECTED!
  const prev1 = await app.post("/storefronts/sf-a3-1/repair-variants", {
    connectionId: "erp-a3",
    mode: "preview",
  });
  const snap1 = prev1.json.data.changes[0];
  await d1
    .prepare(`UPDATE erp_sku_state SET color_name = 'MAVİ' WHERE barcode = '8680000003001' AND connection_id = 'erp-a3'`)
    .run();
  const patchCountBeforeDrift = world.recordedRequests.filter((r) => r.method === "PATCH").length;
  const driftedApply = await app.post("/storefronts/sf-a3-1/repair-variants", {
    connectionId: "erp-a3",
    mode: "apply",
    approvedChanges: [snap1],
  });
  assert.equal(driftedApply.status, 200, `driftedApply unexpected status: ${JSON.stringify(driftedApply.json)}`);
  assert.equal(driftedApply.json.data.repairedCount, 0);
  assert.equal(driftedApply.json.data.failedCount, 1);
  assert.match(driftedApply.json.data.results[0].error, /değiştiği için güncelleme engellendi/i);
  assert.equal(world.recordedRequests.filter((r) => r.method === "PATCH").length, patchCountBeforeDrift, "Drift aninda sifir PATCH atilmali");

  // 5) Restore ERP color & run clean apply -> verify stock/price/category/images/barcode untouched!
  await d1
    .prepare(`UPDATE erp_sku_state SET color_name = 'SİYAH' WHERE barcode = '8680000003001' AND connection_id = 'erp-a3'`)
    .run();
  const cleanApply = await app.post("/storefronts/sf-a3-1/repair-variants", {
    connectionId: "erp-a3",
    mode: "apply",
    approvedChanges: [snap1],
  });
  assert.equal(cleanApply.status, 200, `cleanApply unexpected status: ${JSON.stringify(cleanApply.json)}`);
  assert.equal(cleanApply.json.data.repairedCount, 1);
  assert.equal(cleanApply.json.data.failedCount, 0);
  const vAfter = store1.variants.get("9301");
  const pAfter = store1.products.get("3001");
  assert.equal(vAfter.id, "9301", "Varyant ID korunmali");
  assert.equal(vAfter.typeId1, 101);
  assert.equal(vAfter.typeId2, 201);
  assert.equal(vAfter.sku, "M300-SYH-40");
  assert.equal(vAfter.variantCode, "M300-SYH-40");
  assert.equal(vAfter.stock, 15, "Stok degismemeli");
  assert.equal(vAfter.salePrice, 999.5, "Liste fiyati degismemeli");
  assert.equal(vAfter.salePriceDiscount, 899.5, "Satis fiyati degismemeli");
  assert.equal(vAfter.productBarcode, "8680000003001", "Barkod degismemeli");
  assert.equal(pAfter.categoryId, "835", "Kategori 835 korunmali");
  assert.deepEqual(pAfter.images, ["https://cdn.test/m300.jpg"], "Gorseller korunmali");
  assert.equal(store2.variants.get("9302").variantCode, "8680000003001", "Diger magazanin varyantina dokunulmamali");
});

// TEST 4: A4 — Selective bulk apply, pagination beyond 60 products, persistent rollback + drift-blocked rollback
await runTest("A4: Secici toplu uygulama, 60+ kayitta sayfalama, kalici geri alma (rollback) ve drift korumali rollback", async () => {
  const { d1 } = createRealD1FromMigrations();
  await seedBase(d1, "mock-a4.test", "sf-a4", "erp-a4");
  const store = world.ensureStore("mock-a4.test");

  // Seed 65 linked products for pagination test (first 2 broken, rest healthy)
  for (let i = 1; i <= 65; i++) {
    const pid = String(4000 + i);
    const vid = String(9400 + i);
    const bc = `868000004${String(i).padStart(4, "0")}`;
    const pcode = `P${String(i).padStart(3, "0")}`;
    const isBroken = i <= 2;
    store.variants.set(vid, {
      id: vid,
      productId: pid,
      typeId1: isBroken ? 201 : 101,
      typeId2: isBroken ? 0 : 201,
      sku: isBroken ? bc : `${pcode}-SYH-40`,
      variantCode: isBroken ? bc : `${pcode}-SYH-40`,
      productBarcode: bc,
      stock: 10,
      salePrice: 500,
      salePriceDiscount: 450,
      isActive: true,
    });
    await d1
      .prepare(
        `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
         VALUES ('tenant-1', 'erp-a4', ?, ?, ?, 'SYH', 'SİYAH', '40', '40', 10, 50000, 45000, 'h')`,
      )
      .bind(bc, pcode, `Urun ${i}`)
      .run();
    const ts = new Date(Date.now() - i * 1000).toISOString();
    await d1
      .prepare(
        `INSERT INTO catalog_models (tenant_id, connection_id, group_key, product_code, color_code, external_product_id, external_product_code, updated_at)
         VALUES ('tenant-1', 'erp-a4', ?, ?, 'SYH', ?, ?, ?)`,
      )
      .bind(`${pcode}::SYH`, pcode, pid, `${pcode}-SYH`, ts)
      .run();
  }

  const app = createTestApp(d1, ENC_KEY);

  // Page 1 (limit 60, offset 0)
  const page1 = await app.post("/storefronts/sf-a4/repair-variants", {
    connectionId: "erp-a4",
    mode: "preview",
    offset: 0,
    limit: 60,
  });
  assert.equal(page1.json.data.totalLinkedProducts, 65);
  assert.equal(page1.json.data.scannedProducts, 60);
  assert.equal(page1.json.data.hasMore, true);
  assert.equal(page1.json.data.changes.length, 2);

  // Page 2 (limit 60, offset 60)
  const page2 = await app.post("/storefronts/sf-a4/repair-variants", {
    connectionId: "erp-a4",
    mode: "preview",
    offset: 60,
    limit: 60,
  });
  assert.equal(page2.json.data.scannedProducts, 5);
  assert.equal(page2.json.data.hasMore, false);

  // Selective apply: approve ONLY the 1st of the 2 broken variants
  const onlyFirst = page1.json.data.changes[0];
  const secondUnchecked = page1.json.data.changes[1];
  const applySel = await app.post("/storefronts/sf-a4/repair-variants", {
    connectionId: "erp-a4",
    mode: "apply",
    approvedChanges: [onlyFirst],
  });
  assert.equal(applySel.status, 200, `applySel unexpected status: ${JSON.stringify(applySel.json)}`);
  assert.equal(applySel.json.data.repairedCount, 1);
  assert.ok(applySel.json.data.batchId, "batchId donmeli");
  assert.equal(store.variants.get(onlyFirst.variantId).variantCode, onlyFirst.newWsCode);
  assert.equal(store.variants.get(secondUnchecked.variantId).variantCode, secondUnchecked.oldWsCode, "Secilmeyen varyanta dokunulmamali");

  // Verify snapshot stored in variant_repair_snapshots
  const snapRow = await d1
    .prepare(`SELECT * FROM variant_repair_snapshots WHERE batch_id = ?`)
    .bind(applySel.json.data.batchId)
    .first();
  assert.ok(snapRow, "Snapshot DB'ye kaydedilmeli");
  assert.equal(snapRow.old_type_id1, 201);
  assert.equal(snapRow.old_type_id2, null);
  assert.equal(snapRow.new_type_id1, 101);
  assert.equal(snapRow.new_type_id2, 201);

  // Rollback batch -> restores exact old values!
  const rbOk = await app.post("/storefronts/sf-a4/repair-variants", {
    connectionId: "erp-a4",
    mode: "rollback",
    batchId: applySel.json.data.batchId,
  });
  assert.equal(rbOk.json.data.repairedCount, 1);
  assert.equal(rbOk.json.data.failedCount, 0);
  assert.equal(store.variants.get(onlyFirst.variantId).typeId1, 201);
  assert.equal(store.variants.get(onlyFirst.variantId).variantCode, onlyFirst.oldWsCode);

  // Apply again, then manually drift the live variant, then try rollback -> MUST BE BLOCKED!
  const apply2 = await app.post("/storefronts/sf-a4/repair-variants", {
    connectionId: "erp-a4",
    mode: "apply",
    approvedChanges: [onlyFirst],
  });
  store.variants.get(onlyFirst.variantId).variantCode = "MANUAL-EDIT-99";
  const rbDrifted = await app.post("/storefronts/sf-a4/repair-variants", {
    connectionId: "erp-a4",
    mode: "rollback",
    batchId: apply2.json.data.batchId,
  });
  assert.equal(rbDrifted.json.data.repairedCount, 0);
  assert.equal(rbDrifted.json.data.failedCount, 1);
  assert.match(rbDrifted.json.data.results[0].error, /canlı veri değişmiş/i);
  assert.equal(store.variants.get(onlyFirst.variantId).variantCode, "MANUAL-EDIT-99", "Driftli varyant ezilmemeli");
});

// TEST 5: A5 — Swapped Renk/Beden, no blind empty-Beden flagging, partial sku/variantCode fail, code collision
await runTest("A5: Ters Renk/Beden tespiti, korlemesine bos beden isaretlememe, kismi sku/variantCode hatasi ve kod cakismasi", async () => {
  const store = world.ensureStore("mock-a5.test");
  // v1: Swapped Renk=42 (203), Beden=SİYAH (101)
  // v2: Already matching Renk=SİYAH (101), Beden=empty (0) -> must NOT be blindly flagged!
  // v3: Broken wsCode for partial update test (variantCode updates, sku stays old -> MUST FAIL!)
  // v4: Broken wsCode whose target collides with existing store variant v99 -> MUST BLOCK!
  store.variants.set("9501", { id: "9501", productId: "5001", typeId1: 203, typeId2: 101, sku: "P500-SYH-42", variantCode: "P500-SYH-42", productBarcode: "8685001", stock: 5, salePrice: 100, salePriceDiscount: 100, isActive: true });
  store.variants.set("9502", { id: "9502", productId: "5001", typeId1: 101, typeId2: 0, sku: "P500-SYH-41", variantCode: "P500-SYH-41", productBarcode: "8685002", stock: 5, salePrice: 100, salePriceDiscount: 100, isActive: true });
  store.variants.set("9503", { id: "9503", productId: "5001", typeId1: 101, typeId2: 201, sku: "8685003", variantCode: "8685003", productBarcode: "8685003", stock: 5, salePrice: 100, salePriceDiscount: 100, isActive: true });
  store.variants.set("9599", { id: "9599", productId: "5099", typeId1: 101, typeId2: 202, sku: "P500-SYH-40", variantCode: "P500-SYH-40", productBarcode: "8685099", stock: 1, salePrice: 100, salePriceDiscount: 100, isActive: true });

  const plan = planTsoftV3VariantRepairs({
    storefrontId: "sf-a5",
    groupKey: "P500::SYH",
    productCode: "P500",
    productName: "P500",
    externalProductId: "5001",
    mainProductCode: "P500-SYH",
    liveVariants: [
      { id: "9501", productId: "5001", barcode: "8685001", sku: "P500-SYH-42", variantCode: "P500-SYH-42", code: "P500-SYH-42", typeId1: 203, typeId2: 101, typeName1: "42", typeName2: "SİYAH", stock: 5, salePrice: 100, salePriceDiscount: 100 },
      { id: "9502", productId: "5001", barcode: "8685002", sku: "P500-SYH-41", variantCode: "P500-SYH-41", code: "P500-SYH-41", typeId1: 101, typeId2: 0, typeName1: "SİYAH", typeName2: "", stock: 5, salePrice: 100, salePriceDiscount: 100 },
      { id: "9503", productId: "5001", barcode: "8685003", sku: "8685003", variantCode: "8685003", code: "8685003", typeId1: 101, typeId2: 201, typeName1: "SİYAH", typeName2: "40", stock: 5, salePrice: 100, salePriceDiscount: 100 },
    ],
    erpSkus: [
      { barcode: "8685001", colorName: "SİYAH", colorCode: "SYH", sizeName: "42", sizeCode: "42" },
      { barcode: "8685002", colorName: "SİYAH", colorCode: "SYH", sizeName: "41", sizeCode: "41" },
      { barcode: "8685003", colorName: "SİYAH", colorCode: "SYH", sizeName: "40", sizeCode: "40" },
    ],
  });

  const plannedIds = plan.changes.map((c) => c.variantId);
  assert.ok(plannedIds.includes("9501"), "Ters Renk/Beden (9501) tespit edilmeli");
  assert.ok(!plannedIds.includes("9502"), "Renk zaten ERP ile eslesen 9502 korlemesine bozuk sayilmamali");
  assert.ok(plannedIds.includes("9503"), "Barkodla ayni wsCode (9503) tespit edilmeli");

  // 1) Code collision test on 9503 (P500-SYH-40 is already owned by 9599!)
  const collisionRes = await tsoftV3ApplyVariantRepairs({
    storeDomain: "mock-a5.test",
    apiVersion: "2026-01",
    accessToken: "v3-mock-token",
    externalProductId: "5001",
    plannedChanges: [plan.changes.find((c) => c.variantId === "9503")],
  });
  assert.equal(collisionRes.repairedCount, 0);
  assert.equal(collisionRes.failedCount, 1);
  assert.match(collisionRes.results[0].error, /çakışması/i);

  // 2) Remove colliding 9599, enable partial-update fault (variantCode updates, sku stays old) -> MUST FAIL!
  store.variants.delete("9599");
  store.faults.partialUpdateLeaveSkuOldForVariantIds.add("9503");
  const partialRes = await tsoftV3ApplyVariantRepairs({
    storeDomain: "mock-a5.test",
    apiVersion: "2026-01",
    accessToken: "v3-mock-token",
    externalProductId: "5001",
    plannedChanges: [plan.changes.find((c) => c.variantId === "9503")],
  });
  assert.equal(partialRes.repairedCount, 0, "sku guncellenmediginde basarili sayilmamali");
  assert.equal(partialRes.failedCount, 1);
  assert.match(partialRes.results[0].error, /sku doğrulanamadı/i);
  store.faults.partialUpdateLeaveSkuOldForVariantIds.delete("9503");
});

// TEST 6: B1 — Never blindly reuse sibling typeId1 if it's a Beden ID or wrong color
await runTest("B1: tsoftV3CreateVariants bozuk kardes typeId1 (Beden ID) degerini korlemesine kopyalamaz", async () => {
  const store = world.ensureStore("mock-b1.test");
  const res = await tsoftV3CreateVariants({
    storeDomain: "mock-b1.test",
    apiVersion: "2026-01",
    accessToken: "v3-mock-token",
    productId: "6001",
    mainProductCode: "B1MOD-SYH",
    colorName: "SİYAH",
    defaultSalePrice: 500,
    existingVariants: [
      // Broken sibling whose typeId1 is 201 (Beden '40'!)
      { id: "9601", productId: "6001", barcode: "8686001", sku: "8686001", variantCode: "8686001", code: "8686001", typeId1: 201, typeId2: 0, typeName1: "40", typeName2: "", stock: 5, salePrice: 500, salePriceDiscount: 500 },
    ],
    variants: [{ barcode: "8686002", sizeLabel: "41", sizeCode: "41", stock: 8, listPrice: 500, salePrice: 500 }],
  });
  assert.equal(res.ok, true);
  const createdVar = Array.from(store.variants.values()).find((v) => v.productBarcode === "8686002");
  assert.ok(createdVar);
  assert.equal(createdVar.typeId1, 101, "Kardesin bozuk 201 (Beden) ID'si yerine gercek Renk ID 101 kullanilmali");
  assert.equal(createdVar.typeId2, 202, "Beden 41 (202) olmali");
});

// TEST 7: B2 & B6 — Empty color_code splits by color_name (Mavi vs Siyah), category 835 preserved, partial variant draft reported as partial
await runTest("B2 & B6: Bos color_code color_name ile ayrilir, kategori 835 korunur, varyant hatasi partial raporlanir", async () => {
  const { d1 } = createRealD1FromMigrations();
  await seedBase(d1, "mock-b2.test", "sf-b2", "erp-b2");
  const store = world.ensureStore("mock-b2.test");

  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES
         ('tenant-1', 'erp-b2', '8687001', 'SAMEP', 'Ayni Kod', '', 'MAVİ', '41', '41', 10, 50000, 45000, 'h1'),
         ('tenant-1', 'erp-b2', '8687002', 'SAMEP', 'Ayni Kod', '', 'SİYAH', '42', '42', 12, 50000, 45000, 'h2')`,
    )
    .run();

  // Fail V3 variant create for the 2nd created draft product (ID 5001) to verify B6!
  store.faults.failV3CreateForProductIds.add("5001");

  const draftRes = await autoCreateMissingDraftProducts(d1, ENC_KEY, "tenant-1", "erp-b2", 10);
  assert.equal(draftRes.created, 2, "Mavi ve Siyah 2 ayri taslak urun olarak acilmali (birlesmemeli)");
  assert.equal(draftRes.failed, 1, "Varyant olusturma hatasi failed=1 olarak raporlanmali (B6)");

  // Both created products must have category 835
  const createdProds = Array.from(store.products.values());
  assert.equal(createdProds.length, 2);
  for (const p of createdProds) {
    assert.equal(p.categoryId, "835", "Yeni taslak urunler kategori 835'e eklenmeli");
  }

  // Verify erp_sync_logs recorded status='partial' (NOT 'success')
  const logRow = await d1
    .prepare(`SELECT status, error_count FROM erp_sync_logs WHERE connection_id = 'erp-b2' ORDER BY created_at DESC LIMIT 1`)
    .first();
  assert.equal(logRow.status, "partial", "Eksik varyantli taslak aktarimi partial olarak loglanmali");
  store.faults.failV3CreateForProductIds.clear();
});

// TEST 8: B3 — 30-char wsCode preserves color, subCode preserves color+size, 422 fallback verifies stored code
await runTest("B3: 30 karakterde renk+beden soneki korunur ve 422 fallback sonrasi yazilan kod dogrulanir", async () => {
  const store = world.ensureStore("mock-b3.test");
  // 1) tsoftV1CreatePassiveDraftProduct 30-char wsCode preserves -SIYAH
  const v1Res = await tsoftV1CreatePassiveDraftProduct({
    tokenCtx: createTsoftRestTokenContext({ db: null, tenantId: "test-tenant", encryptionKey: "" }),
    storeDomain: "mock-b3.test",
    username: "u1",
    password: "p1",
    productCode: "VERYLONGPRODUCTCODE123456789",
    colorCode: "SIYAH",
    productName: "Uzun Kodlu Urun",
    sellingPrice: 100,
    discountedPrice: 90,
    vatPercent: 10,
    currency: "TRY",
    totalStock: 10,
    defaultCategoryId: "835",
    strictDefaultCategory: true,
    skipSubProducts: true,
    variants: [],
  });
  assert.equal(v1Res.ok, true);
  assert.ok(v1Res.externalProductCode.length <= 30);
  assert.ok(v1Res.externalProductCode.endsWith("-SIYAH"), `Renk soneki korunmali: ${v1Res.externalProductCode}`);

  // 2) buildUniqueVariantSubCode preserves BOTH -SIYAH and -42 within 30 chars
  const v3Ok = await tsoftV3CreateVariants({
    storeDomain: "mock-b3.test",
    apiVersion: "2026-01",
    accessToken: "v3-mock-token",
    productId: v1Res.externalProductId,
    mainProductCode: v1Res.externalProductCode,
    colorName: "SİYAH",
    defaultSalePrice: 90,
    variants: [{ barcode: "8688001", sizeLabel: "42", sizeCode: "42", stock: 5, listPrice: 100, salePrice: 90 }],
  });
  assert.equal(v3Ok.ok, true);
  const created = Array.from(store.variants.values()).find((v) => v.productBarcode === "8688001");
  assert.ok(created.variantCode.length <= 30);
  assert.ok(created.variantCode.endsWith("-SIYAH-42"), `Hem renk hem beden soneki korunmali: ${created.variantCode}`);

  // 3) 422 fallback when T-Soft writes barcode into variantCode -> MUST FAIL verification!
  store.faults.rejectVariantCode422Mode = "bad_barcode";
  const v3BadFallback = await tsoftV3CreateVariants({
    storeDomain: "mock-b3.test",
    apiVersion: "2026-01",
    accessToken: "v3-mock-token",
    productId: v1Res.externalProductId,
    mainProductCode: v1Res.externalProductCode,
    colorName: "SİYAH",
    defaultSalePrice: 90,
    variants: [{ barcode: "8688002", sizeLabel: "41", sizeCode: "41", stock: 5, listPrice: 100, salePrice: 90 }],
  });
  assert.equal(v3BadFallback.ok, false, "422 fallback barkodu variantCode olarak yazarsa basarili sayilmamali");
  assert.match(v3BadFallback.errorMsg || "", /422 fallback sonrası kod doğrulanamadı/i);
  store.faults.rejectVariantCode422Mode = null;
});

// TEST 9: B4 — Concurrent manual push-model + automatic outbox drain + delayed visibility + uncertain POST outcome -> SINGLE POST!
await runTest("B4: Manuel gonderim + otomatik kuyruk eszamanli ekleme, gec gorunurluk ve belirsiz POST sonucunda TEK POST atar", async () => {
  const { d1 } = createRealD1FromMigrations();
  await seedBase(d1, "mock-b4.test", "sf-b4", "erp-b4", false);
  const store = world.ensureStore("mock-b4.test");

  // Product 201 exists with size 41 (8689201); size 42 (8689202) is missing
  store.products.set("201", {
    id: "201",
    productCode: "M201-SYH",
    name: "Model 201 Siyah",
    categoryId: "835",
    stock: 10,
    price: 500,
    discountPrice: 450,
    images: [],
    visibility: true,
  });
  store.variants.set("92010", {
    id: "92010",
    productId: "201",
    typeId1: 101,
    typeId2: 202,
    sku: "M201-SYH-41",
    variantCode: "M201-SYH-41",
    productBarcode: "8689201",
    stock: 10,
    salePrice: 500,
    salePriceDiscount: 450,
    isActive: true,
  });

  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES
         ('tenant-1', 'erp-b4', '8689201', 'M201', 'Model 201', 'SYH', 'SİYAH', '41', '41', 10, 55000, 49500, 'h1'),
         ('tenant-1', 'erp-b4', '8689202', 'M201', 'Model 201', 'SYH', 'SİYAH', '42', '42', 7, 55000, 49500, 'h2')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO catalog_models (tenant_id, connection_id, group_key, product_code, color_code, external_product_id, external_product_code)
       VALUES ('tenant-1', 'erp-b4', 'M201::SYH', 'M201', 'SYH', '201', 'M201-SYH')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO erp_sync_outbox (id, tenant_id, connection_id, barcode, change_type, payload_json, status, retry_count)
       VALUES ('ob-b4-42', 'tenant-1', 'erp-b4', '8689202', 'stock_price', ?, 'pending', 0)`,
    )
    .bind(JSON.stringify({ barcode: "8689202", stockQuantity: 7, siteListMinor: 55000, siteSaleMinor: 49500 }))
    .run();

  const app = createTestApp(d1, ENC_KEY);
  const countPostsForBarcode = (bc) =>
    world.recordedRequests.filter(
      (r) => r.host === "mock-b4.test" && r.method === "POST" && r.pathname.endsWith("/catalog/variants") && r.body.includes(bc),
    ).length;

  // 1) Concurrent manual push-model + automatic outbox drain (immediate visibility)
  await Promise.all([
    app.post("/storefronts/sf-b4/push-model", {
      connectionId: "erp-b4",
      groupKey: "M201::SYH",
      flags: { pushStockPrices: true },
    }),
    drainOutboxToStorefronts(d1, ENC_KEY, "tenant-1", "erp-b4", "outbox_manual", 10),
  ]);

  assert.equal(
    countPostsForBarcode("8689202"),
    1,
    `Eszamanli manuel + otomatik eklemede 42 bedeni icin YALNIZCA 1 POST atilmali (gerceklesen: ${countPostsForBarcode("8689202")})`,
  );

  // 2) Delayed visibility: hide newly created 42 from GET /catalog/variants and re-run BOTH manual & auto -> still ONLY 1 POST!
  store.faults.hideBarcodesInList.add("8689202");
  await d1
    .prepare(
      `INSERT OR REPLACE INTO erp_sync_outbox (id, tenant_id, connection_id, barcode, change_type, payload_json, status, retry_count)
       VALUES ('ob-b4-42-lag', 'tenant-1', 'erp-b4', '8689202', 'stock_price', ?, 'pending', 0)`,
    )
    .bind(JSON.stringify({ barcode: "8689202", stockQuantity: 7, siteListMinor: 55000, siteSaleMinor: 49500 }))
    .run();

  await app.post("/storefronts/sf-b4/push-model", {
    connectionId: "erp-b4",
    groupKey: "M201::SYH",
    flags: { pushStockPrices: true },
  });
  await drainOutboxToStorefronts(d1, ENC_KEY, "tenant-1", "erp-b4", "outbox_manual", 10);

  assert.equal(
    countPostsForBarcode("8689202"),
    1,
    `Gec gorunurluk (lag) durumunda manuel ve otomatik tekrar calissa bile 42 bedeni icin 2. POST atilmamali (gerceklesen: ${countPostsForBarcode("8689202")})`,
  );
  store.faults.hideBarcodesInList.delete("8689202");

  // 3) Uncertain POST outcome (502 after POST sent for size 43 -> pending_verify stays active; neither auto nor manual sends a 2nd POST!)
  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES ('tenant-1', 'erp-b4', '8689203', 'M201', 'Model 201', 'SYH', 'SİYAH', '43', '43', 5, 55000, 49500, 'h3')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO erp_sync_outbox (id, tenant_id, connection_id, barcode, change_type, payload_json, status, retry_count)
       VALUES ('ob-b4-43', 'tenant-1', 'erp-b4', '8689203', 'stock_price', ?, 'pending', 0)`,
    )
    .bind(JSON.stringify({ barcode: "8689203", stockQuantity: 5, siteListMinor: 55000, siteSaleMinor: 49500 }))
    .run();
  store.faults.ambiguous502AfterPostForBarcodes.add("8689203");

  // First attempt sends 1 POST and gets 502 (ambiguous outcome)
  await drainOutboxToStorefronts(d1, ENC_KEY, "tenant-1", "erp-b4", "outbox_manual", 10);
  assert.equal(countPostsForBarcode("8689203"), 1, "Ilk denemede 1 POST atilmali");

  // Re-run manual push-model + outbox drain while 43 is still not visible -> MUST NOT send 2nd POST!
  await app.post("/storefronts/sf-b4/push-model", {
    connectionId: "erp-b4",
    groupKey: "M201::SYH",
    flags: { pushStockPrices: true },
  });
  await drainOutboxToStorefronts(d1, ENC_KEY, "tenant-1", "erp-b4", "outbox_manual", 10);
  assert.equal(
    countPostsForBarcode("8689203"),
    1,
    `Sonucu belirsiz (pending_verify) 43 bedeni icin 2. POST atilmamali (gerceklesen: ${countPostsForBarcode("8689203")})`,
  );
  store.faults.ambiguous502AfterPostForBarcodes.delete("8689203");
});

// TEST 10: B5 — Single-size V3 add works WITHOUT REST v1 credentials AND clears pending_verify on pre-POST 503
await runTest("B5: Tekil V3 beden ekleme REST v1 olmadan calisir ve POST oncesi 503 hatasinda pending_verify temizlenir", async () => {
  const { d1 } = createRealD1FromMigrations();
  // Storefront WITHOUT restV1Username/restV1Password!
  await seedBase(d1, "mock-b5.test", "sf-b5", "erp-b5", false);
  const store = world.ensureStore("mock-b5.test");

  store.products.set("8001", {
    id: "8001",
    productCode: "B5MOD-SYH",
    name: "B5 Model",
    categoryId: "835",
    stock: 10,
    price: 300,
    discountPrice: 250,
    images: [],
    visibility: true,
  });
  // Existing sibling size 40
  store.variants.set("9801", {
    id: "9801",
    productId: "8001",
    typeId1: 101,
    typeId2: 201,
    sku: "B5MOD-SYH-40",
    variantCode: "B5MOD-SYH-40",
    productBarcode: "8689501",
    stock: 10,
    salePrice: 300,
    salePriceDiscount: 250,
    isActive: true,
  });

  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES
         ('tenant-1', 'erp-b5', '8689501', 'B5MOD', 'B5 Model', 'SYH', 'SİYAH', '40', '40', 10, 33000, 27500, 'h1'),
         ('tenant-1', 'erp-b5', '8689502', 'B5MOD', 'B5 Model', 'SYH', 'SİYAH', '41', '41', 6, 33000, 27500, 'h2')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO catalog_models (tenant_id, connection_id, group_key, product_code, color_code, external_product_id, external_product_code)
       VALUES ('tenant-1', 'erp-b5', 'B5MOD::SYH', 'B5MOD', 'SYH', '8001', 'B5MOD-SYH')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO erp_sync_outbox (id, tenant_id, connection_id, barcode, change_type, payload_json, status, retry_count)
       VALUES ('ob-b5-1', 'tenant-1', 'erp-b5', '8689502', 'stock_price', ?, 'pending', 0)`,
    )
    .bind(JSON.stringify({ barcode: "8689502", stockQuantity: 6, siteListMinor: 33000, siteSaleMinor: 27500 }))
    .run();

  // 1) Simulate 503 on /catalog/variant-groups BEFORE POST -> pending_verify MUST be cleared!
  store.faults.failVariantGroups503 = true;
  const run1 = await drainOutboxToStorefronts(d1, ENC_KEY, "tenant-1", "erp-b5", "outbox_manual", 10);
  assert.equal(run1.failed, 1);
  const stuckRow = await d1
    .prepare(`SELECT status FROM storefront_subproduct_add_state WHERE barcode = '8689502'`)
    .first();
  assert.equal(stuckRow, null, "POST oncesi 503 hatasinda pending_verify kaydi silinmeli (takili kalmamali)");

  // 2) Clear 503 fault and retry -> succeeds via V3 WITHOUT REST v1 credentials!
  store.faults.failVariantGroups503 = false;
  const run2 = await drainOutboxToStorefronts(d1, ENC_KEY, "tenant-1", "erp-b5", "outbox_manual", 10);
  assert.equal(run2.sent, 1, "REST v1 bilgisi olmadan V3 tekil beden ekleme basarili olmali");
  assert.equal(run2.failed, 0);
  const added = Array.from(store.variants.values()).find((v) => v.productBarcode === "8689502");
  assert.ok(added, "Yeni beden 41 T-Soft'a eklenmis olmali");
  assert.equal(added.typeId1, 101);
  assert.equal(added.typeId2, 202);
});

// TEST 11: B7 — Verify page[size]=100 (NEVER 200) on /catalog/variant-group-options
await runTest("B7: /catalog/variant-group-options sorgulari page[size]=100 ile atilir (200 sifir kez)", async () => {
  const optReqs = world.recordedRequests.filter((r) => r.pathname.includes("/catalog/variant-group-options") && r.method === "GET");
  assert.ok(optReqs.length > 0, "En az 1 variant-group-options istegi atilmis olmali");
  for (const r of optReqs) {
    assert.ok(!r.search.includes("page[size]=200") && !r.search.includes("page%5Bsize%5D=200"), `page[size]=200 yasak: ${r.url}`);
    assert.ok(r.search.includes("page[size]=100") || r.search.includes("page%5Bsize%5D=100"), `page[size]=100 bekleniyor: ${r.url}`);
  }
});

// TEST 12: Network drop / AbortError during POST /catalog/variants MUST keep pending_verify (both auto & manual)
await runTest("POST sirasinda baglanti koptugunda pending_verify korunur, T-Soft dogrulanmadan ikinci ekleme atilmaz (oto + manuel)", async () => {
  const { d1 } = createRealD1FromMigrations();
  await seedBase(d1, "mock-netdrop.test", "sf-netdrop", "erp-netdrop", false);
  const store = world.ensureStore("mock-netdrop.test");

  store.products.set("8101", {
    id: "8101",
    productCode: "NDMOD-SYH",
    name: "NetDrop Model",
    categoryId: "835",
    stock: 5,
    price: 400,
    discountPrice: 350,
    images: [],
    visibility: true,
  });
  store.variants.set("9851", {
    id: "9851",
    productId: "8101",
    typeId1: 101,
    typeId2: 201,
    sku: "NDMOD-SYH-40",
    variantCode: "NDMOD-SYH-40",
    productBarcode: "8689601",
    stock: 5,
    salePrice: 400,
    salePriceDiscount: 350,
    isActive: true,
  });

  await d1
    .prepare(
      `INSERT INTO erp_sku_state (tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name, stock_quantity, site_list_minor, site_sale_minor, payload_hash)
       VALUES
         ('tenant-1', 'erp-netdrop', '8689601', 'NDMOD', 'NetDrop Model', 'SYH', 'SİYAH', '40', '40', 5, 44000, 38500, 'h1'),
         ('tenant-1', 'erp-netdrop', '8689602', 'NDMOD', 'NetDrop Model', 'SYH', 'SİYAH', '42', '42', 7, 44000, 38500, 'h2'),
         ('tenant-1', 'erp-netdrop', '8689603', 'NDMOD', 'NetDrop Model', 'SYH', 'SİYAH', '43', '43', 4, 44000, 38500, 'h3')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO catalog_models (tenant_id, connection_id, group_key, product_code, color_code, external_product_id, external_product_code)
       VALUES ('tenant-1', 'erp-netdrop', 'NDMOD::SYH', 'NDMOD', 'SYH', '8101', 'NDMOD-SYH')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO erp_sync_outbox (id, tenant_id, connection_id, barcode, change_type, payload_json, status, retry_count)
       VALUES ('ob-nd-1', 'tenant-1', 'erp-netdrop', '8689602', 'stock_price', ?, 'pending', 0)`,
    )
    .bind(JSON.stringify({ barcode: "8689602", stockQuantity: 7, siteListMinor: 44000, siteSaleMinor: 38500 }))
    .run();

  const countPostsFor = (bc) =>
    world.recordedRequests.filter(
      (r) =>
        r.host === "mock-netdrop.test" &&
        r.method === "POST" &&
        r.pathname.endsWith("/catalog/variants") &&
        typeof r.body === "string" &&
        r.body.includes(bc),
    ).length;

  // 1) Auto outbox drain: POST for size 42 (8689602) succeeds on T-Soft but network drops before response!
  store.faults.networkDropAfterPostForBarcodes.add("8689602");
  store.faults.hideBarcodesInList.add("8689602");
  await drainOutboxToStorefronts(d1, ENC_KEY, "tenant-1", "erp-netdrop", "outbox_manual", 10);

  const stateAfterDrop = await d1
    .prepare(`SELECT status FROM storefront_subproduct_add_state WHERE storefront_id = 'sf-netdrop' AND barcode = '8689602'`)
    .first();
  assert.equal(
    stateAfterDrop?.status,
    "pending_verify",
    "POST sirasinda baglanti koptugunda pending_verify kaydi silinmemeli, korunmali",
  );
  assert.equal(countPostsFor("8689602"), 1, "Ilk POST 1 kez atilmis olmali");

  // 2) While T-Soft GET still hasn't indexed size 42, neither auto nor manual may send a 2nd POST!
  store.faults.networkDropAfterPostForBarcodes.delete("8689602");
  await drainOutboxToStorefronts(d1, ENC_KEY, "tenant-1", "erp-netdrop", "outbox_manual", 10);
  assert.equal(countPostsFor("8689602"), 1, "Oto tekrar denemede T-Soft dogrulanmadan 2. POST atilmamali");

  const app = createTestApp(d1, ENC_KEY);
  // Also test manual push-model when size 43 (8689603) hits network drop during POST!
  store.faults.networkDropAfterPostForBarcodes.add("8689603");
  store.faults.hideBarcodesInList.add("8689603");
  await app.post("/storefronts/sf-netdrop/push-model", {
    connectionId: "erp-netdrop",
    groupKey: "NDMOD::SYH",
    flags: { pushStockPrices: true },
  });
  assert.equal(countPostsFor("8689602"), 1, "Manuel push-model pending_verify 42 bedeni icin 2. POST atmamali");
  assert.equal(countPostsFor("8689603"), 1, "Manuel push-model 43 bedeni icin 1 kez POST atmis olmali");
  const manualDropState = await d1
    .prepare(`SELECT status FROM storefront_subproduct_add_state WHERE storefront_id = 'sf-netdrop' AND barcode = '8689603'`)
    .first();
  assert.equal(
    manualDropState?.status,
    "pending_verify",
    "Manuel POST sirasinda baglanti koptugunda pending_verify korunmali",
  );

  // Retry manual push while 8689603 still lagging -> still NO 2nd POST!
  store.faults.networkDropAfterPostForBarcodes.delete("8689603");
  await app.post("/storefronts/sf-netdrop/push-model", {
    connectionId: "erp-netdrop",
    groupKey: "NDMOD::SYH",
    flags: { pushStockPrices: true },
  });
  assert.equal(countPostsFor("8689603"), 1, "Manuel tekrar denemede pending_verify 43 bedeni icin 2. POST atilmamali");

  // 3) Once T-Soft V3 GET exposes the saved variants, live verification confirms & PATCHes without duplicate POST!
  store.faults.hideBarcodesInList.delete("8689602");
  store.faults.hideBarcodesInList.delete("8689603");
  const pushFinal = await app.post("/storefronts/sf-netdrop/push-model", {
    connectionId: "erp-netdrop",
    groupKey: "NDMOD::SYH",
    flags: { pushStockPrices: true },
  });
  assert.equal(pushFinal.status, 200);
  assert.equal(countPostsFor("8689602"), 1, "Dogrulama sonrasi 42 bedeni icin hala tek POST olmali");
  assert.equal(countPostsFor("8689603"), 1, "Dogrulama sonrasi 43 bedeni icin hala tek POST olmali");
  const confirmed42 = await d1
    .prepare(`SELECT status FROM storefront_subproduct_add_state WHERE storefront_id = 'sf-netdrop' AND barcode = '8689602'`)
    .first();
  const confirmed43 = await d1
    .prepare(`SELECT status FROM storefront_subproduct_add_state WHERE storefront_id = 'sf-netdrop' AND barcode = '8689603'`)
    .first();
  assert.equal(confirmed42?.status, "confirmed", "42 bedeni canli T-Soft dogrulamasi sonrasi confirmed olmali");
  assert.equal(confirmed43?.status, "confirmed", "43 bedeni canli T-Soft dogrulamasi sonrasi confirmed olmali");
});

// Cleanup temp dir
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\nEntegrasyon Test Sonucu: ${passed} basarili, ${failed} basarisiz.\n`);
if (failed > 0) {
  process.exit(1);
}
