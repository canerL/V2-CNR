/**
 * Permanent real-schema SQLite integration & unit test suite for:
 *  - Issue 1: Variant & Parent Discounted Pricing (T-Soft Admin API v3 + REST v1)
 *  - Issue 2: Automatic `showWithDiscount` ("İndirimli Göster") Management
 *
 * Uses 100% synthetic test data, real SQL migrations (0001..0010), real bundled TS modules,
 * and an offline stateful T-Soft mock server (ZERO live API calls).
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cnr-pricing-test-"));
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
  computeModelPriceContext,
  resolveVariantVatExcludedPrices,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/outbox-drainer.ts"))};
export {
  tsoftV3CreateVariants,
  planTsoftV3VariantRepairs,
  tsoftV3ApplyVariantRepairs,
  tsoftBatchUpdateProductPrices,
  tsoftBatchUpdateVariantPrices,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/tsoft-v3.ts"))};
export { tsoftV1CreatePassiveDraftProduct, tsoftV1AddMissingSubProducts } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/tsoft-v1.ts"))};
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
  computeModelPriceContext,
  resolveVariantVatExcludedPrices,
  tsoftV3CreateVariants,
  planTsoftV3VariantRepairs,
  tsoftV3ApplyVariantRepairs,
  tsoftBatchUpdateProductPrices,
  tsoftBatchUpdateVariantPrices,
  tsoftV1CreatePassiveDraftProduct,
  tsoftV1AddMissingSubProducts,
} = mod;

function createRealD1FromMigrations() {
  const sqlite = new DatabaseSync(":memory:");
  const migrationsDir = path.join(repoRoot, "packages/core-db/migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  function makeStatement(sql, bound = []) {
    return {
      bind(...args) {
        return makeStatement(sql, args);
      },
      async first(colName) {
        const row = sqlite.prepare(sql).get(...bound);
        if (!row) return null;
        return colName ? (row[colName] ?? null) : { ...row };
      },
      async all() {
        const rows = sqlite.prepare(sql).all(...bound).map((r) => ({ ...r }));
        return { success: true, results: rows, meta: { changes: 0 } };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...bound);
        return {
          success: true,
          results: [],
          meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) },
        };
      },
    };
  }
  return {
    d1: {
      _sqlite: sqlite,
      prepare: (sql) => makeStatement(sql, []),
      async exec(sql) {
        sqlite.exec(sql);
        return { count: 1, duration: 0 };
      },
      async batch(stmts) {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        return out;
      },
    },
    sqlite,
  };
}

function createMockTsoftWorld() {
  const stores = new Map();
  const recordedRequests = [];

  function ensureStore(host) {
    if (!stores.has(host)) {
      stores.set(host, {
        products: new Map(),
        variants: new Map(),
        nextProductId: 7000,
        nextVariantId: 12000,
        nextOptionId: 600,
        variantGroups: [
          { id: 1, groupName: "Renk" },
          { id: 2, groupName: "Beden" },
        ],
        variantOptions: [
          { id: 101, groupId: 1, name: "KUM NUBUK" },
          { id: 102, groupId: 1, name: "SİYAH" },
          { id: 201, groupId: 2, name: "37" },
          { id: 202, groupId: 2, name: "38" },
          { id: 203, groupId: 2, name: "39" },
        ],
        faults: {
          rejectShowWithDiscount403: false,
          failParentGet503Ids: new Set(),
          failParentPatch503Ids: new Set(),
          batchProductFailIds: new Set(),
          batchVariantFailIds: new Set(),
        },
      });
    }
    return stores.get(host);
  }

  function optionName(store, id) {
    if (!id) return "";
    return store.variantOptions.find((o) => o.id === Number(id))?.name ?? "";
  }

  function serializeProduct(p) {
    return {
      id: String(p.id),
      type: "products",
      attributes: {
        name: p.name,
        productCode: p.productCode,
        catalogCode: p.catalogCode ?? "",
        barcode: p.barcode ?? "",
        slug: p.slug ?? "",
        visibility: p.visibility ? 1 : 0,
        price: p.price,
        discountPrice: p.discountPrice,
        showWithDiscount: Boolean(p.showWithDiscount),
        stock: p.stock,
        categoryId: p.categoryId ?? 10,
      },
    };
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
        isActive: v.isActive ?? true,
      },
    };
  }

  function jsonRes(body, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/vnd.api+json" },
    });
  }

  async function mockFetch(input, init = {}) {
    const urlStr = typeof input === "string" ? input : input.url;
    const url = new URL(urlStr);
    const method = (init.method ?? "GET").toUpperCase();
    const store = ensureStore(url.host);
    const rawBody = typeof init.body === "string" ? init.body : "";
    let parsedBody = null;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }
    recordedRequests.push({ host: url.host, method, path: url.pathname + url.search, body: parsedBody });

    // REST v1 endpoints
    if (url.pathname.startsWith("/rest1/")) {
      const form = new URLSearchParams(rawBody);
      if (url.pathname.endsWith("/auth/login/testuser")) {
        return jsonRes({ success: true, data: [{ token: "v1-test-token" }] });
      }
      if (url.pathname.endsWith("/category/getCategories")) {
        return jsonRes({ success: true, data: [{ CategoryId: "835", CategoryCode: "CAT835" }, { CategoryId: "10", CategoryCode: "CAT10" }] });
      }
      if (url.pathname.endsWith("/product/getProducts")) {
        const wsCode = form.get("ProductCode") ?? "";
        const found = [...store.products.values()].filter((p) => p.productCode === wsCode);
        return jsonRes({
          success: true,
          data: found.map((p) => ({ ProductId: String(p.id), ProductCode: p.productCode })),
        });
      }
      if (url.pathname.endsWith("/product/createProducts")) {
        const arr = JSON.parse(form.get("data") ?? "[]");
        const item = arr[0];
        const id = store.nextProductId++;
        store.products.set(String(id), {
          id: String(id),
          name: item.ProductName,
          productCode: item.ProductCode,
          barcode: item.Barcode ?? "",
          visibility: Number(item.IsActive ?? 0) !== 0,
          price: Number(item.SellingPrice ?? 0),
          discountPrice: Number(item.DiscountedSellingPrice ?? 0),
          showWithDiscount: false,
          stock: Number(item.Stock ?? 0),
          categoryId: 10,
        });
        return jsonRes({ success: true, data: [{ ProductId: String(id), ProductCode: item.ProductCode }] });
      }
      if (url.pathname.endsWith("/subProduct/getPropertyGroups")) {
        return jsonRes({
          success: true,
          data: [
            { GroupId: 1, GroupName: "Renk" },
            { GroupId: 2, GroupName: "Beden" },
          ],
        });
      }
      if (url.pathname.endsWith("/subProduct/addSubProducts")) {
        const rows = JSON.parse(form.get("data") ?? "[]");
        store.v1AddedSubProducts = store.v1AddedSubProducts ?? [];
        store.v1AddedSubProducts.push(...rows);
        return jsonRes({ success: true, data: rows });
      }
      return jsonRes({ success: true, data: [] });
    }

    // Admin API v3 endpoints (/api/v3/admin/{version}/...)
    const apiPath = url.pathname.replace(/^\/api\/v3\/admin\/[^/]+/, "");

    if (apiPath === "/catalog/variant-groups" && method === "GET") {
      return jsonRes({
        data: store.variantGroups.map((g) => ({ id: String(g.id), type: "variant-groups", attributes: { name: g.groupName, groupName: g.groupName } })),
      });
    }
    if ((apiPath === "/catalog/variant-group-options" || apiPath === "/catalog/variant-options") && method === "GET") {
      return jsonRes({
        data: store.variantOptions.map((o) => ({
          id: String(o.id),
          type: "variant-group-options",
          attributes: { variantGroupId: o.groupId, groupId: o.groupId, name: o.name },
        })),
        meta: { page: { lastPage: 1 } },
      });
    }
    if ((apiPath === "/catalog/variant-group-options" || apiPath === "/catalog/variant-options") && method === "POST") {
      const attrs = parsedBody?.data?.attributes ?? {};
      const id = store.nextOptionId++;
      const opt = { id, groupId: Number(attrs.groupId), name: String(attrs.name) };
      store.variantOptions.push(opt);
      return jsonRes({ data: { id: String(id), type: "variant-options", attributes: opt } }, 201);
    }

    // Batch product prices
    if (apiPath === "/catalog/products/-actions/batch-prices" && method === "POST") {
      const items = Array.isArray(parsedBody?.products) ? parsedBody.products : [];
      const results = [];
      let updated = 0;
      let failed = 0;
      items.forEach((it, index) => {
        const idStr = String(it.id);
        const prod = store.products.get(idStr);
        if (!prod || store.faults.batchProductFailIds.has(idStr)) {
          failed += 1;
          results.push({
            index,
            status: "failed",
            id: Number(it.id),
            errors: [{ status: "422", source: { pointer: `/products/${index}` }, detail: "Batch price rejected" }],
          });
          return;
        }
        if (it.price !== undefined) prod.price = Number(it.price);
        if (it.discountPrice !== undefined) prod.discountPrice = Number(it.discountPrice);
        if (it.showWithDiscount !== undefined) prod.showWithDiscount = Boolean(it.showWithDiscount);
        updated += 1;
        results.push({ index, status: "updated", id: Number(it.id) });
      });
      return jsonRes({ meta: { updated, failed, results } }, 200);
    }

    // Batch variant prices
    if (apiPath === "/catalog/variants/-actions/batch-prices" && method === "POST") {
      const items = Array.isArray(parsedBody?.variants) ? parsedBody.variants : [];
      const results = [];
      let updated = 0;
      let failed = 0;
      items.forEach((it, index) => {
        const idStr = String(it.id);
        const v = store.variants.get(idStr);
        if (!v || store.faults.batchVariantFailIds.has(idStr)) {
          failed += 1;
          results.push({
            index,
            status: "failed",
            id: Number(it.id),
            errors: [{ status: "422", source: { pointer: `/variants/${index}` }, detail: "Variant batch price rejected" }],
          });
          return;
        }
        if (it.salePrice !== undefined) v.salePrice = Number(it.salePrice);
        if (it.salePriceDiscount !== undefined) v.salePriceDiscount = Number(it.salePriceDiscount);
        updated += 1;
        results.push({ index, status: "updated", id: Number(it.id) });
      });
      return jsonRes({ meta: { updated, failed, results } }, 200);
    }

    // Products list / filter
    if (apiPath === "/catalog/products" && method === "GET") {
      const codeFilter = url.searchParams.get("filter[productCode]");
      const list = [...store.products.values()].filter((p) => !codeFilter || p.productCode === codeFilter);
      return jsonRes({ data: list.map(serializeProduct), meta: { page: { currentPage: 1, lastPage: 1, total: list.length } } });
    }

    // Single product GET / PATCH
    const prodMatch = apiPath.match(/^\/catalog\/products\/(\d+)$/);
    if (prodMatch) {
      const pid = prodMatch[1];
      const prod = store.products.get(pid);
      if (!prod) return jsonRes({ errors: [{ status: "404", detail: "Not found" }] }, 404);
      if (method === "GET") {
        if (store.faults.failParentGet503Ids.has(pid)) {
          return jsonRes({ errors: [{ status: "503", detail: "Simulated parent GET outage" }] }, 503);
        }
        return jsonRes({ data: serializeProduct(prod) });
      }
      if (method === "PATCH") {
        const attrs = parsedBody?.data?.attributes ?? {};
        if (store.faults.failParentPatch503Ids.has(pid)) {
          return jsonRes({ errors: [{ status: "503", detail: "Simulated parent PATCH outage" }] }, 503);
        }
        if (store.faults.rejectShowWithDiscount403 && attrs.showWithDiscount !== undefined) {
          return jsonRes(
            { errors: [{ status: "403", detail: "Missing required scope: write_products for showWithDiscount" }] },
            403,
          );
        }
        if (attrs.visibility !== undefined) prod.visibility = Number(attrs.visibility) !== 0;
        if (attrs.stock !== undefined) prod.stock = Number(attrs.stock);
        if (attrs.price !== undefined) prod.price = Number(attrs.price);
        if (attrs.discountPrice !== undefined) prod.discountPrice = Number(attrs.discountPrice);
        if (attrs.showWithDiscount !== undefined) prod.showWithDiscount = Boolean(attrs.showWithDiscount);
        return jsonRes({ data: serializeProduct(prod) });
      }
    }

    // Variants GET / POST
    if (apiPath === "/catalog/variants" && method === "GET") {
      const pidFilter = url.searchParams.get("filter[productId]");
      const bcFilter = url.searchParams.get("filter[productBarcode]") ?? url.searchParams.get("filter[exact.productBarcode]");
      const skuFilter = url.searchParams.get("filter[sku]") ?? url.searchParams.get("filter[exact.sku]");
      const vcFilter = url.searchParams.get("filter[variantCode]") ?? url.searchParams.get("filter[exact.variantCode]");
      const list = [...store.variants.values()].filter((v) => {
        if (pidFilter && String(v.productId) !== String(pidFilter)) return false;
        if (bcFilter && v.productBarcode !== bcFilter) return false;
        if (skuFilter && v.sku !== skuFilter) return false;
        if (vcFilter && v.variantCode !== vcFilter) return false;
        return true;
      });
      return jsonRes({
        data: list.map((v) => serializeVariant(store, v)),
        meta: { page: { currentPage: 1, lastPage: 1, total: list.length } },
      });
    }
    if (apiPath === "/catalog/variants" && method === "POST") {
      const attrs = parsedBody?.data?.attributes ?? {};
      if (attrs.showWithDiscount !== undefined) {
        return jsonRes({ errors: [{ status: "422", detail: "Unknown field showWithDiscount on variant" }] }, 422);
      }
      const id = store.nextVariantId++;
      const v = {
        id: String(id),
        productId: String(attrs.productId),
        typeId1: Number(attrs.typeId1 ?? 0),
        typeId2: Number(attrs.typeId2 ?? 0),
        sku: String(attrs.sku ?? ""),
        variantCode: String(attrs.variantCode ?? attrs.sku ?? ""),
        productBarcode: String(attrs.productBarcode ?? ""),
        stock: Number(attrs.stock ?? 0),
        salePrice: attrs.salePrice !== undefined ? Number(attrs.salePrice) : null,
        salePriceDiscount: attrs.salePriceDiscount !== undefined ? Number(attrs.salePriceDiscount) : null,
        isActive: attrs.isActive !== undefined ? Boolean(attrs.isActive) : true,
      };
      store.variants.set(v.id, v);
      return jsonRes({ data: serializeVariant(store, v) }, 201);
    }

    // Single variant GET / PATCH
    const varMatch = apiPath.match(/^\/catalog\/variants\/(\d+)$/);
    if (varMatch && method === "GET") {
      const vid = varMatch[1];
      const v = store.variants.get(vid);
      if (!v) return jsonRes({ errors: [{ status: "404", detail: "Not found" }] }, 404);
      return jsonRes({ data: serializeVariant(store, v) });
    }
    if (varMatch && method === "PATCH") {
      const vid = varMatch[1];
      const v = store.variants.get(vid);
      if (!v) return jsonRes({ errors: [{ status: "404", detail: "Not found" }] }, 404);
      const attrs = parsedBody?.data?.attributes ?? {};
      if (attrs.showWithDiscount !== undefined) {
        return jsonRes({ errors: [{ status: "422", detail: "Unknown field showWithDiscount on variant" }] }, 422);
      }
      if (attrs.stock !== undefined) v.stock = Number(attrs.stock);
      if (attrs.salePrice !== undefined) v.salePrice = Number(attrs.salePrice);
      if (attrs.salePriceDiscount !== undefined) v.salePriceDiscount = Number(attrs.salePriceDiscount);
      if (attrs.typeId1 !== undefined) v.typeId1 = Number(attrs.typeId1);
      if (attrs.typeId2 !== undefined) v.typeId2 = Number(attrs.typeId2);
      if (attrs.sku !== undefined) v.sku = String(attrs.sku);
      if (attrs.variantCode !== undefined) v.variantCode = String(attrs.variantCode);
      return jsonRes({ data: serializeVariant(store, v) });
    }

    return jsonRes({ errors: [{ status: "404", detail: `Unhandled ${method} ${apiPath}` }] }, 404);
  }

  return { ensureStore, recordedRequests, mockFetch };
}

const ENC_KEY = Buffer.alloc(32, 7).toString("base64url");

async function seedBaseDb(d1, { domain = "test-shop.tsoft.local", tenantId = "tenant-1", connId = "conn-1", sfId = "sf-1" } = {}) {
  const now = new Date().toISOString();
  const sealedCreds = JSON.stringify(
    await encryptAesGcm(
      JSON.stringify({
        clientId: "cid",
        clientSecret: "csec",
        restV1Username: "testuser",
        restV1Password: "testpass",
        defaultCategoryId: "10",
      }),
      ENC_KEY,
    ),
  );
  const sealedToken = JSON.stringify(await encryptAesGcm("v3-test-token", ENC_KEY));
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();

  await d1
    .prepare(
      `INSERT OR IGNORE INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES (?, ?, 'Test ERP', 'ACC1', 'korgun_soap', '{}', 'iv', '{}', 1)`,
    )
    .bind(connId, tenantId)
    .run();

  await d1
    .prepare(
      `INSERT OR REPLACE INTO storefront_connections (
         id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version,
         encrypted_credentials_json, cached_token_encrypted, token_expires_at, default_category_id, is_enabled, created_at, updated_at
       ) VALUES (?, ?, ?, 'Test Shop', 'tsoft_v3', ?, '2026-01', ?, ?, ?, '835', 1, ?, ?)`,
    )
    .bind(sfId, tenantId, connId, domain, sealedCreds, sealedToken, expiresAt, now, now)
    .run();

  return { tenantId, connId, sfId, domain };
}

async function seedSku(d1, { tenantId, connId, barcode, productCode, colorCode, colorName, sizeName, sizeCode, stock, listMinor, saleMinor, vatBps = 1000, updatedAt = new Date().toISOString() }) {
  await d1
    .prepare(
      `INSERT INTO erp_sku_state (
         tenant_id, connection_id, barcode, product_code, product_name,
         color_code, color_name, size_code, size_name,
         stock_quantity, site_list_minor, site_sale_minor, vat_rate_bps,
         currency, payload_hash, updated_at
       ) VALUES (?, ?, ?, ?, 'MARINGA Kadın Deri Bot Kum Nubuk', ?, ?, ?, ?, ?, ?, ?, ?, 'TRY', 'hash', ?)`,
    )
    .bind(tenantId, connId, barcode, productCode, colorCode, colorName, sizeCode, sizeName, stock, listMinor, saleMinor, vatBps, updatedAt)
    .run();
}

async function seedModelLink(d1, { tenantId, connId, sfId, groupKey, productCode, colorCode, externalId, externalCode }) {
  const now = new Date().toISOString();
  await d1.exec(
    `CREATE TABLE IF NOT EXISTS storefront_product_links (
       tenant_id TEXT NOT NULL, connection_id TEXT NOT NULL, storefront_id TEXT NOT NULL,
       group_key TEXT NOT NULL, external_product_id TEXT NOT NULL, external_product_code TEXT NOT NULL DEFAULT '',
       updated_at TEXT NOT NULL, PRIMARY KEY (tenant_id, connection_id, storefront_id, group_key)
     );`,
  );
  await d1
    .prepare(
      `INSERT INTO catalog_models (tenant_id, connection_id, group_key, product_code, color_code, is_published, external_product_id, external_product_code, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .bind(tenantId, connId, groupKey, productCode, colorCode, externalId, externalCode, now)
    .run();
  await d1
    .prepare(
      `INSERT INTO storefront_product_links (tenant_id, connection_id, storefront_id, group_key, external_product_id, external_product_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(tenantId, connId, sfId, groupKey, externalId, externalCode, now)
    .run();
}

async function seedOutbox(d1, { tenantId, connId, barcode, stock, listMinor, saleMinor, createdAt = new Date().toISOString() }) {
  const id = `ob-${Math.random().toString(36).slice(2, 10)}`;
  await d1
    .prepare(
      `INSERT INTO erp_sync_outbox (id, tenant_id, connection_id, barcode, change_type, payload_json, status, retry_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'stock_price', ?, 'pending', 0, ?, ?)`,
    )
    .bind(
      id,
      tenantId,
      connId,
      barcode,
      JSON.stringify({ stockQuantity: stock, siteListMinor: listMinor, siteSaleMinor: saleMinor }),
      createdAt,
      createdAt,
    )
    .run();
  return id;
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// P1: MARINGA 10% VAT exact calculation & variant/parent fields + showWithDiscount=true
test("P1: MARINGA 4555/4095 @ %10 KDV -> 4140.9091 / 3722.7273 & showWithDiscount=true", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7001", {
    id: "7001",
    name: "MARINGA Kadın Deri Bot Kum Nubuk",
    productCode: "MRG-KN",
    visibility: true,
    price: 3000,
    discountPrice: 0,
    showWithDiscount: false,
    stock: 2,
  });
  store.variants.set("12001", {
    id: "12001",
    productId: "7001",
    typeId1: 101,
    typeId2: 201,
    sku: "MRG-KN-37",
    variantCode: "MRG-KN-37",
    productBarcode: "8690000000037",
    stock: 2,
    salePrice: 3000,
    salePriceDiscount: 0,
    isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000037", productCode: "MRG", colorCode: "KN", colorName: "KUM NUBUK",
    sizeName: "37", sizeCode: "37", stock: 3, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MRG::KN", productCode: "MRG", colorCode: "KN", externalId: "7001", externalCode: "MRG-KN" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000037", stock: 3, listMinor: 455500, saleMinor: 409500 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    const res = await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(res.failed, 0);
    const v = store.variants.get("12001");
    const p = store.products.get("7001");
    assert.equal(v.salePrice, 4140.9091);
    assert.equal(v.salePriceDiscount, 3722.7273);
    assert.equal(p.price, 4140.9091);
    assert.equal(p.discountPrice, 3722.7273);
    assert.equal(p.showWithDiscount, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P2: Multi-VAT rates (0%, 1%, 10%, 20%)
test("P2: 0%, 1%, 10%, 20% KDV oranlarında tam 4 ondalık KDV hariç hesap", async () => {
  const ctx0 = computeModelPriceContext([{ stock_quantity: 5, site_list_minor: 100000, site_sale_minor: 80000, vat_rate_bps: 0 }]);
  assert.equal(ctx0.modelListTl, 1000);
  assert.equal(ctx0.modelSaleTl, 800);

  const ctx1 = computeModelPriceContext([{ stock_quantity: 5, site_list_minor: 101000, site_sale_minor: 90900, vat_rate_bps: 100 }]);
  assert.equal(ctx1.modelListTl, 1000);
  assert.equal(ctx1.modelSaleTl, 900);

  const ctx20 = computeModelPriceContext([{ stock_quantity: 5, site_list_minor: 120000, site_sale_minor: 96000, vat_rate_bps: 2000 }]);
  assert.equal(ctx20.modelListTl, 1000);
  assert.equal(ctx20.modelSaleTl, 800);
});

// P3: Equal price (not discounted) & Invalid discount (> normal)
test("P3: Eşit fiyat indirimli sayılmaz; normalden büyük indirim reddedilir ve showWithDiscount açılmaz", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7002", {
    id: "7002", name: "TEST EQUAL", productCode: "EQ-1", visibility: true, price: 1000, discountPrice: 0, showWithDiscount: false, stock: 2,
  });
  store.variants.set("12002", {
    id: "12002", productId: "7002", typeId1: 101, typeId2: 201, sku: "EQ-1-37", variantCode: "EQ-1-37",
    productBarcode: "8690000000101", stock: 2, salePrice: 1000, salePriceDiscount: 0, isActive: true,
  });
  store.products.set("7003", {
    id: "7003", name: "TEST INVALID", productCode: "INV-1", visibility: true, price: 1000, discountPrice: 0, showWithDiscount: false, stock: 2,
  });
  store.variants.set("12003", {
    id: "12003", productId: "7003", typeId1: 101, typeId2: 201, sku: "INV-1-37", variantCode: "INV-1-37",
    productBarcode: "8690000000102", stock: 2, salePrice: 1000, salePriceDiscount: 0, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000101", productCode: "EQ", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 3, listMinor: 455500, saleMinor: 455500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "EQ::1", productCode: "EQ", colorCode: "1", externalId: "7002", externalCode: "EQ-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000101", stock: 3, listMinor: 455500, saleMinor: 455500 });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000102", productCode: "INV", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 3, listMinor: 455500, saleMinor: 500000, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "INV::1", productCode: "INV", colorCode: "1", externalId: "7003", externalCode: "INV-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000102", stock: 3, listMinor: 455500, saleMinor: 500000 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.products.get("7002").showWithDiscount, false);
    assert.equal(store.variants.get("12002").salePrice, 4140.9091);
    assert.equal(store.variants.get("12002").salePriceDiscount, 0);

    assert.equal(store.products.get("7003").showWithDiscount, false);
    assert.equal(store.variants.get("12003").salePrice, 4140.9091);
    assert.equal(store.variants.get("12003").salePriceDiscount, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P4: Zero-stock variant preserves its OWN valid ERP price
test("P4: Stok 0 olan varyant kendi geçerli ERP fiyatını korur, başka bedenin fiyatıyla ezilmez", async () => {
  const skus = [
    { stock_quantity: 5, site_list_minor: 455500, site_sale_minor: 409500, vat_rate_bps: 1000 },
    { stock_quantity: 0, site_list_minor: 499900, site_sale_minor: 429900, vat_rate_bps: 1000 },
  ];
  const ctx = computeModelPriceContext(skus);
  const vZero = resolveVariantVatExcludedPrices(skus[1], ctx);
  assert.equal(vZero.listTl, Number((4999 / 1.1).toFixed(4)));
  assert.equal(vZero.saleTl, Number((4299 / 1.1).toFixed(4)));
});

// P5: Missing ERP price protection
test("P5: Eksik/sıfır ERP fiyatı mevcut T-Soft fiyatını ve showWithDiscount durumunu bozmaz", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7005", {
    id: "7005", name: "PROTECT", productCode: "PR-1", visibility: true, price: 4140.9091, discountPrice: 3722.7273, showWithDiscount: true, stock: 5,
  });
  store.variants.set("12005", {
    id: "12005", productId: "7005", typeId1: 101, typeId2: 201, sku: "PR-1-37", variantCode: "PR-1-37",
    productBarcode: "8690000000105", stock: 5, salePrice: 4140.9091, salePriceDiscount: 3722.7273, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000105", productCode: "PR", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 4, listMinor: 0, saleMinor: 0, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "PR::1", productCode: "PR", colorCode: "1", externalId: "7005", externalCode: "PR-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000105", stock: 4, listMinor: 0, saleMinor: 0 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12005").stock, 4);
    assert.equal(store.variants.get("12005").salePrice, 4140.9091);
    assert.equal(store.variants.get("12005").salePriceDiscount, 3722.7273);
    assert.equal(store.products.get("7005").showWithDiscount, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P6: ERP-managed discount removal sets salePriceDiscount=0, discountPrice=0, showWithDiscount=false
test("P6: ERP indirim kaldırıldığında varyant/ana ürün indirimi sıfırlanır ve showWithDiscount=false yapılır", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7006", {
    id: "7006", name: "DISC REMOVE", productCode: "DR-1", visibility: true, price: 4140.9091, discountPrice: 3722.7273, showWithDiscount: true, stock: 5,
  });
  store.variants.set("12006", {
    id: "12006", productId: "7006", typeId1: 101, typeId2: 201, sku: "DR-1-37", variantCode: "DR-1-37",
    productBarcode: "8690000000106", stock: 5, salePrice: 4140.9091, salePriceDiscount: 3722.7273, isActive: true,
  });

  // First sync with discount so system knows discount is ERP-managed
  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000106", productCode: "DR", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 5, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "DR::1", productCode: "DR", colorCode: "1", externalId: "7006", externalCode: "DR-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000106", stock: 5, listMinor: 455500, saleMinor: 409500 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.products.get("7006").showWithDiscount, true);

    // Now ERP removes discount (saleMinor = 0)
    const later = new Date(Date.now() + 5000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0, updated_at = ? WHERE barcode = '8690000000106'`).bind(later).run();
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000000106", stock: 5, listMinor: 455500, saleMinor: 0, createdAt: later });

    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12006").salePrice, 4140.9091);
    assert.equal(store.variants.get("12006").salePriceDiscount, 0);
    assert.equal(store.products.get("7006").discountPrice, 0);
    assert.equal(store.products.get("7006").showWithDiscount, false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P7: Manual T-Soft campaign protection (never overwrite unrelated manual T-Soft discount)
test("P7: ERP indirimi hiç yokken T-Soft üzerindeki manuel kampanya (showWithDiscount=true) ezilmez", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7007", {
    id: "7007", name: "MANUAL CAMP", productCode: "MC-1", visibility: true, price: 4140.9091, discountPrice: 3500, showWithDiscount: true, stock: 5,
  });
  store.variants.set("12007", {
    id: "12007", productId: "7007", typeId1: 101, typeId2: 201, sku: "MC-1-37", variantCode: "MC-1-37",
    productBarcode: "8690000000107", stock: 5, salePrice: 4140.9091, salePriceDiscount: 0, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000107", productCode: "MC", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 4, listMinor: 455500, saleMinor: 0, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MC::1", productCode: "MC", colorCode: "1", externalId: "7007", externalCode: "MC-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000107", stock: 4, listMinor: 455500, saleMinor: 0 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12007").stock, 4);
    assert.equal(store.products.get("7007").discountPrice, 3500);
    assert.equal(store.products.get("7007").showWithDiscount, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P8: Existing product has correct discounted price on T-Soft but showWithDiscount=false -> auto-enables without touching visibility
test("P8: İndirimli fiyatı doğru ama showWithDiscount=false olan mevcut üründe sadece showWithDiscount=true yapılır", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7008", {
    id: "7008", name: "EXISTING FALSE", productCode: "EF-1", visibility: false, price: 4140.9091, discountPrice: 3722.7273, showWithDiscount: false, stock: 3,
  });
  store.variants.set("12008", {
    id: "12008", productId: "7008", typeId1: 101, typeId2: 201, sku: "EF-1-37", variantCode: "EF-1-37",
    productBarcode: "8690000000108", stock: 3, salePrice: 4140.9091, salePriceDiscount: 3722.7273, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000108", productCode: "EF", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 3, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "EF::1", productCode: "EF", colorCode: "1", externalId: "7008", externalCode: "EF-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000108", stock: 3, listMinor: 455500, saleMinor: 409500 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    const p = store.products.get("7008");
    assert.equal(p.showWithDiscount, true);
    assert.equal(p.visibility, false); // passive product MUST stay passive!

    // Second run when already true & unchanged -> no redundant parent PATCH with showWithDiscount
    const beforeCount = world.recordedRequests.filter((r) => r.method === "PATCH" && r.path.endsWith("/catalog/products/7008")).length;
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000000108", stock: 3, listMinor: 455500, saleMinor: 409500 });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    const afterPatches = world.recordedRequests.filter((r) => r.method === "PATCH" && r.path.endsWith("/catalog/products/7008")).slice(beforeCount);
    assert.equal(afterPatches.length, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P9: Stock-only update avoids unnecessary price writes; discount-only update triggers write
test("P9: Sadece stok değişiminde gereksiz fiyat yazılmaz; sadece indirim değişiminde fiyat güncellenir", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7009", {
    id: "7009", name: "STOCK ONLY", productCode: "SO-1", visibility: true, price: 4140.9091, discountPrice: 3722.7273, showWithDiscount: true, stock: 5,
  });
  store.variants.set("12009", {
    id: "12009", productId: "7009", typeId1: 101, typeId2: 201, sku: "SO-1-37", variantCode: "SO-1-37",
    productBarcode: "8690000000109", stock: 5, salePrice: 4140.9091, salePriceDiscount: 3722.7273, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000109", productCode: "SO", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 2, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "SO::1", productCode: "SO", colorCode: "1", externalId: "7009", externalCode: "SO-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000109", stock: 2, listMinor: 455500, saleMinor: 409500 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    const varPatches = world.recordedRequests.filter((r) => r.method === "PATCH" && r.path.endsWith("/catalog/variants/12009"));
    assert.equal(varPatches.length, 1);
    assert.deepEqual(varPatches[0].body.data.attributes, { stock: 2 });

    // Now discount-only change (4095 -> 3895), stock stays 2
    const later = new Date(Date.now() + 5000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 389500, updated_at = ? WHERE barcode = '8690000000109'`).bind(later).run();
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000000109", stock: 2, listMinor: 455500, saleMinor: 389500, createdAt: later });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12009").salePriceDiscount, Number((3895 / 1.1).toFixed(4)));
    assert.equal(store.products.get("7009").discountPrice, Number((3895 / 1.1).toFixed(4)));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P10: Passive draft creation (Eksikleri T-Soft'a Aç - Pasif)
test("P10: Pasif taslak oluşturma normal fiyatı SellingPrice'a yazar, varyant indirimli fiyatını ve showWithDiscount=true'yu pasifliği bozmadan ayarlar", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000237", productCode: "MRG2", colorCode: "KN", colorName: "KUM NUBUK",
    sizeName: "37", sizeCode: "37", stock: 2, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000238", productCode: "MRG2", colorCode: "KN", colorName: "KUM NUBUK",
    sizeName: "38", sizeCode: "38", stock: 0, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    const res = await autoCreateMissingDraftProducts(d1, ENC_KEY, tenantId, connId, 10);
    assert.equal(res.created, 1);
    const createdProd = [...store.products.values()][0];
    assert.ok(createdProd);
    assert.equal(createdProd.visibility, false); // MUST remain passive!
    assert.equal(createdProd.price, 4140.9091);
    assert.equal(createdProd.discountPrice, 3722.7273);
    assert.equal(createdProd.showWithDiscount, true);

    const createdVars = [...store.variants.values()].filter((v) => v.productId === createdProd.id);
    assert.equal(createdVars.length, 2);
    for (const v of createdVars) {
      assert.equal(v.salePrice, 4140.9091);
      assert.equal(v.salePriceDiscount, 3722.7273);
    }
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P11: Stale outbox row cannot revert newer ERP price
test("P11: Eski outbox satırı güncel ERP fiyatını geri alamaz", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7011", {
    id: "7011", name: "STALE GUARD", productCode: "SG-1", visibility: true, price: 4140.9091, discountPrice: 3722.7273, showWithDiscount: true, stock: 5,
  });
  store.variants.set("12011", {
    id: "12011", productId: "7011", typeId1: 101, typeId2: 201, sku: "SG-1-37", variantCode: "SG-1-37",
    productBarcode: "8690000000111", stock: 5, salePrice: 4140.9091, salePriceDiscount: 3722.7273, isActive: true,
  });

  const oldTs = new Date(Date.now() - 60_000).toISOString();
  const newTs = new Date().toISOString();
  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000111", productCode: "SG", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 5, listMinor: 455500, saleMinor: 409500, vatBps: 1000, updatedAt: newTs,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "SG::1", productCode: "SG", colorCode: "1", externalId: "7011", externalCode: "SG-1" });
  // Stale outbox row with older price 3500 / 3000
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000111", stock: 5, listMinor: 350000, saleMinor: 300000, createdAt: oldTs });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12011").salePrice, 4140.9091);
    assert.equal(store.variants.get("12011").salePriceDiscount, 3722.7273);
    assert.equal(store.products.get("7011").price, 4140.9091);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P12: 403 on showWithDiscount saves price & records partial error; batch-prices parses meta.results per row
test("P12: showWithDiscount 403 yetki hatasında fiyat yine de yazılır, kısmi hata kaydedilir; batch-prices meta.results satır bazında doğrulanır", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.faults.rejectShowWithDiscount403 = true;
  store.products.set("7012", {
    id: "7012", name: "SCOPE 403", productCode: "S403-1", visibility: true, price: 3000, discountPrice: 0, showWithDiscount: false, stock: 5,
  });
  store.variants.set("12012", {
    id: "12012", productId: "7012", typeId1: 101, typeId2: 201, sku: "S403-1-37", variantCode: "S403-1-37",
    productBarcode: "8690000000112", stock: 5, salePrice: 3000, salePriceDiscount: 0, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000112", productCode: "S403", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 5, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "S403::1", productCode: "S403", colorCode: "1", externalId: "7012", externalCode: "S403-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000112", stock: 5, listMinor: 455500, saleMinor: 409500 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    const res = await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    // Price & discountPrice MUST still have been saved on T-Soft!
    assert.equal(store.products.get("7012").price, 4140.9091);
    assert.equal(store.products.get("7012").discountPrice, 3722.7273);
    assert.equal(store.products.get("7012").showWithDiscount, false);
    assert.ok(res.failed >= 1);

    // Batch-prices per-row meta.results test
    store.faults.batchProductFailIds.add("9999");
    const batchProd = await tsoftBatchUpdateProductPrices(domain, "v3", "v3-test-token", [
      { id: "7012", price: 4140.9091, discountPrice: 3722.7273 },
      { id: "9999", price: 1000 },
    ]);
    assert.equal(batchProd.updated, 1);
    assert.equal(batchProd.failed, 1);
    assert.equal(batchProd.results.length, 2);
    assert.equal(batchProd.results[1].status, "failed");

    store.faults.batchVariantFailIds.add("99999");
    const batchVar = await tsoftBatchUpdateVariantPrices(domain, "v3", "v3-test-token", [
      { id: "12012", salePrice: 4140.9091, salePriceDiscount: 3722.7273 },
      { id: "99999", salePrice: 1000 },
    ]);
    assert.equal(batchVar.updated, 1);
    assert.equal(batchVar.failed, 1);
    assert.equal(batchVar.results[1].status, "failed");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P13: Variant Repair NEVER touches prices or showWithDiscount
test("P13: Hatalı Varyantları Düzelt (Varyant Onar) fiyat ve showWithDiscount alanlarına dokunmaz", async () => {
  const domain = "repair-price-guard.tsoft.local";
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7013", {
    id: "7013", name: "REPAIR GUARD", productCode: "RG-1", visibility: true, price: 4140.9091, discountPrice: 3722.7273, showWithDiscount: true, stock: 5,
  });
  store.variants.set("12013", {
    id: "12013", productId: "7013", typeId1: 102, typeId2: 201, sku: "WRONG-SKU", variantCode: "WRONG-SKU",
    productBarcode: "8690000000113", stock: 5, salePrice: 4140.9091, salePriceDiscount: 3722.7273, isActive: true,
  });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    const plan = planTsoftV3VariantRepairs({
      groupKey: "RG::1",
      productCode: "RG",
      productName: "REPAIR GUARD",
      externalProductId: "7013",
      mainProductCode: "RG-1",
      erpSkus: [{ barcode: "8690000000113", colorName: "KUM NUBUK", sizeName: "37", sizeCode: "37" }],
      liveVariants: [
        {
          id: "12013",
          productId: "7013",
          code: "8690000000113",
          barcode: "8690000000113",
          sku: "8690000000113",
          variantCode: "8690000000113",
          typeId1: 201,
          typeId2: 0,
          typeName1: "37",
          typeName2: "",
          stock: 5,
          salePrice: 4140.9091,
          salePriceDiscount: 3722.7273,
        },
      ],
    });
    assert.ok(plan.changes.length >= 1);
    const applyRes = await tsoftV3ApplyVariantRepairs({
      storeDomain: domain,
      apiVersion: "2026-01",
      accessToken: "v3-test-token",
      externalProductId: "7013",
      plannedChanges: plan.changes,
    });
    assert.equal(applyRes.repairedCount, 1, `Onarım gerçekleşmedi: ${JSON.stringify(applyRes)}`);
    assert.equal(applyRes.failedCount, 0);
    assert.equal(applyRes.results.length, 1);
    assert.equal(applyRes.results[0].variantId, "12013");
    assert.equal(applyRes.results[0].verified, true);
    const patchReqs = world.recordedRequests.filter((r) => r.method === "PATCH");
    assert.ok(patchReqs.length >= 1, "Varyant onarımı en az bir PATCH isteği göndermelidir");
    assert.ok(
      patchReqs.some((r) => r.path.endsWith("/catalog/variants/12013")),
      "PATCH doğru varyanta (/catalog/variants/12013) gönderilmelidir",
    );
    for (const req of patchReqs) {
      const attrs = req.body?.data?.attributes ?? {};
      assert.equal(attrs.salePrice, undefined);
      assert.equal(attrs.salePriceDiscount, undefined);
      assert.equal(attrs.price, undefined);
      assert.equal(attrs.discountPrice, undefined);
      assert.equal(attrs.showWithDiscount, undefined);
    }
    assert.equal(store.variants.get("12013").salePrice, 4140.9091);
    assert.equal(store.variants.get("12013").salePriceDiscount, 3722.7273);
    assert.equal(store.products.get("7013").price, 4140.9091);
    assert.equal(store.products.get("7013").discountPrice, 3722.7273);
    assert.equal(store.products.get("7013").showWithDiscount, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

function createTestStorefrontApp(d1, tenantId = "tenant-1") {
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
      const res = await app.fetch(req, { DB: d1, ENCRYPTION_KEY: ENC_KEY });
      const json = await res.json();
      return { status: res.status, json };
    },
  };
}

// P14: Issue 1 — Manual T-Soft discounts on BOTH parent AND variant survive 1st & 2nd syncs (auto + manual)
test("P14: T-Soft manuel kampanyaları (ana ürün + varyant) 1. ve 2. eşitlemede (otomatik + manuel) korunur", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7014", {
    id: "7014", name: "MANUAL FULL", productCode: "MF-1", visibility: true, price: 4140.9091, discountPrice: 3500, showWithDiscount: true, stock: 5,
  });
  store.variants.set("12014", {
    id: "12014", productId: "7014", typeId1: 101, typeId2: 201, sku: "MF-1-37", variantCode: "MF-1-37",
    productBarcode: "8690000000114", stock: 5, salePrice: 4140.9091, salePriceDiscount: 3500, isActive: true,
  });

  // ERP has NO discount (site_sale_minor = 0)
  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000114", productCode: "MF", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 4, listMinor: 455500, saleMinor: 0, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MF::1", productCode: "MF", colorCode: "1", externalId: "7014", externalCode: "MF-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000114", stock: 4, listMinor: 455500, saleMinor: 0 });

  const app = createTestStorefrontApp(d1, tenantId);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    // 1st automatic sync
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12014").stock, 4);
    assert.equal(store.variants.get("12014").salePriceDiscount, 3500, "1. eşitlemede varyant manuel indirimi silinmemeli");
    assert.equal(store.products.get("7014").discountPrice, 3500, "1. eşitlemede ana ürün manuel indirimi silinmemeli");
    assert.equal(store.products.get("7014").showWithDiscount, true, "1. eşitlemede ana ürün showWithDiscount kapanmamalı");

    // 2nd automatic sync
    const t2 = new Date(Date.now() + 5000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET stock_quantity = 3, updated_at = ? WHERE barcode = '8690000000114'`).bind(t2).run();
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000000114", stock: 3, listMinor: 455500, saleMinor: 0, createdAt: t2 });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12014").stock, 3);
    assert.equal(store.variants.get("12014").salePriceDiscount, 3500, "2. eşitlemede varyant manuel indirimi silinmemeli");
    assert.equal(store.products.get("7014").discountPrice, 3500, "2. eşitlemede ana ürün manuel indirimi silinmemeli");
    assert.equal(store.products.get("7014").showWithDiscount, true, "2. eşitlemede ana ürün showWithDiscount kapanmamalı");

    // 1st & 2nd manual push-model
    const m1 = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MF::1", flags: { pushStockPrices: true },
    });
    assert.equal(m1.status, 200);
    assert.equal(store.variants.get("12014").salePriceDiscount, 3500, "Manuel 1. gönderimde varyant manuel indirimi korunmalı");
    assert.equal(store.products.get("7014").discountPrice, 3500, "Manuel 1. gönderimde ana ürün manuel indirimi korunmalı");
    assert.equal(store.products.get("7014").showWithDiscount, true);

    const m2 = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MF::1", flags: { pushStockPrices: true },
    });
    assert.equal(m2.status, 200);
    assert.equal(store.variants.get("12014").salePriceDiscount, 3500, "Manuel 2. gönderimde varyant manuel indirimi korunmalı");
    assert.equal(store.products.get("7014").discountPrice, 3500, "Manuel 2. gönderimde ana ürün manuel indirimi korunmalı");
    assert.equal(store.products.get("7014").showWithDiscount, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P15: Issue 2 — Manual push-model clears parent discountPrice & showWithDiscount when ERP discount is removed (unless another valid discount remains)
test("P15: Manuel gönderimde ERP indirimi kaldırıldığında ana ürün indirimi ve showWithDiscount temizlenir; başka geçerli indirim varsa korunur", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7015", {
    id: "7015", name: "MANUAL REMOVE", productCode: "MR-1", visibility: true, price: 4140.9091, discountPrice: 0, showWithDiscount: false, stock: 5,
  });
  store.variants.set("12015", {
    id: "12015", productId: "7015", typeId1: 101, typeId2: 201, sku: "MR-1-37", variantCode: "MR-1-37",
    productBarcode: "8690000000115", stock: 5, salePrice: 4140.9091, salePriceDiscount: 0, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000115", productCode: "MR", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 5, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MR::1", productCode: "MR", colorCode: "1", externalId: "7015", externalCode: "MR-1" });

  const app = createTestStorefrontApp(d1, tenantId);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    // Step 1: Manual push with ERP discount
    const r1 = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MR::1", flags: { pushStockPrices: true },
    });
    assert.equal(r1.status, 200);
    assert.equal(store.variants.get("12015").salePriceDiscount, 3722.7273);
    assert.equal(store.products.get("7015").discountPrice, 3722.7273);
    assert.equal(store.products.get("7015").showWithDiscount, true);

    // Step 2: Remove ERP discount -> manual push MUST clear variant AND parent discount + showWithDiscount
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0 WHERE barcode = '8690000000115'`).run();
    const r2 = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MR::1", flags: { pushStockPrices: true },
    });
    assert.equal(r2.status, 200);
    assert.equal(store.variants.get("12015").salePriceDiscount, 0);
    assert.equal(store.products.get("7015").discountPrice, 0, "Ana ürün discountPrice sıfırlanmalı");
    assert.equal(store.products.get("7015").showWithDiscount, false, "Ana ürün showWithDiscount kapatılmalı");

    // Step 3: Multi-variant — variant A has ERP discount removed while variant B still has a valid manual T-Soft discount -> parent keeps showWithDiscount
    store.products.set("70150", {
      id: "70150", name: "MIXED DISC", productCode: "MD-1", visibility: true, price: 4140.9091, discountPrice: 3500, showWithDiscount: true, stock: 6,
    });
    store.variants.set("120151", {
      id: "120151", productId: "70150", typeId1: 101, typeId2: 201, sku: "MD-1-37", variantCode: "MD-1-37",
      productBarcode: "8690000001151", stock: 3, salePrice: 4140.9091, salePriceDiscount: 3722.7273, isActive: true,
    });
    store.variants.set("120152", {
      id: "120152", productId: "70150", typeId1: 101, typeId2: 202, sku: "MD-1-38", variantCode: "MD-1-38",
      productBarcode: "8690000001152", stock: 3, salePrice: 4140.9091, salePriceDiscount: 3500, isActive: true,
    });
    await seedSku(d1, {
      tenantId, connId, barcode: "8690000001151", productCode: "MD", colorCode: "1", colorName: "SİYAH",
      sizeName: "37", sizeCode: "37", stock: 3, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
    });
    await seedSku(d1, {
      tenantId, connId, barcode: "8690000001152", productCode: "MD", colorCode: "1", colorName: "SİYAH",
      sizeName: "38", sizeCode: "38", stock: 3, listMinor: 455500, saleMinor: 0, vatBps: 1000,
    });
    await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MD::1", productCode: "MD", colorCode: "1", externalId: "70150", externalCode: "MD-1" });

    // First push: 37 has ERP discount, 38 has manual T-Soft discount
    await app.post(`/storefronts/${sfId}/push-model`, { connectionId: connId, groupKey: "MD::1", flags: { pushStockPrices: true } });
    assert.equal(store.variants.get("120152").salePriceDiscount, 3500);

    // Now ERP removes discount from 37; 38 STILL has manual 3500 discount -> 37 cleared, 38 preserved, parent showWithDiscount preserved!
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0 WHERE barcode = '8690000001151'`).run();
    await app.post(`/storefronts/${sfId}/push-model`, { connectionId: connId, groupKey: "MD::1", flags: { pushStockPrices: true } });
    assert.equal(store.variants.get("120151").salePriceDiscount, 0);
    assert.equal(store.variants.get("120152").salePriceDiscount, 3500);
    assert.equal(store.products.get("70150").showWithDiscount, true, "Başka varyantta geçerli indirim varken showWithDiscount kapatılmamalı");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P16: Issue 3 — Draft creation reports partial error when showWithDiscount fails and does NOT re-create product
test("P16: Yeni taslak oluşturmada showWithDiscount hatası kısmi hata olarak bildirilir ve ürün tekrar oluşturulmaz", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.faults.rejectShowWithDiscount403 = true;

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000216", productCode: "DRF16", colorCode: "KN", colorName: "KUM NUBUK",
    sizeName: "37", sizeCode: "37", stock: 2, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    const res1 = await autoCreateMissingDraftProducts(d1, ENC_KEY, tenantId, connId, 10);
    assert.equal(res1.created, 1);
    assert.ok(res1.failed >= 1, `showWithDiscount hatası failed sayacına yansımalı (res1=${JSON.stringify(res1)})`);

    const createdProd = [...store.products.values()][0];
    assert.ok(createdProd);
    assert.equal(createdProd.visibility, false);
    assert.equal(createdProd.price, 4140.9091);
    assert.equal(createdProd.discountPrice, 3722.7273);
    assert.equal(createdProd.showWithDiscount, false);

    const syncLog = await d1
      .prepare(`SELECT status, error_count FROM erp_sync_logs WHERE trigger_source = 'auto_draft_cron' ORDER BY created_at DESC LIMIT 1`)
      .first();
    assert.equal(syncLog?.status, "partial");
    assert.ok(Number(syncLog?.error_count ?? 0) >= 1);

    const errRow = await d1
      .prepare(`SELECT error_code FROM erp_sync_errors WHERE error_code = 'TSOFT_SHOW_WITH_DISCOUNT_ERROR' LIMIT 1`)
      .first();
    assert.equal(errRow?.error_code, "TSOFT_SHOW_WITH_DISCOUNT_ERROR");

    // Second run MUST NOT re-create the product
    const createCallsBefore = world.recordedRequests.filter((r) => r.path.endsWith("/product/createProducts")).length;
    const res2 = await autoCreateMissingDraftProducts(d1, ENC_KEY, tenantId, connId, 10);
    const createCallsAfter = world.recordedRequests.filter((r) => r.path.endsWith("/product/createProducts")).length;
    assert.equal(res2.created, 0);
    assert.equal(createCallsAfter, createCallsBefore, "Taslak ürün ikinci çalışmada tekrar oluşturulmamalı");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P17: Issue 4 — tsoft-v1.ts never copies parent discount onto non-discounted variants
test("P17: tsoft-v1.ts indirimsiz varyanta ana ürünün indirimini kopyalamaz, her beden kendi fiyatını kullanır", async () => {
  const domain = "v1-variant-price.tsoft.local";
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    const tokenCtx = createTsoftRestTokenContext({ db: null, tenantId: "test-tenant", encryptionKey: "" });
    const draftRes = await tsoftV1CreatePassiveDraftProduct({
      tokenCtx,
      storeDomain: domain,
      username: "testuser",
      password: "testpass",
      productCode: "V1TEST",
      colorCode: "SYH",
      colorName: "SİYAH",
      productName: "V1 TEST BOT",
      sellingPrice: 4140.9091,
      discountedPrice: 3722.7273,
      currency: "TRY",
      totalStock: 4,
      vatRate: 10,
      defaultCategoryId: "835",
      strictDefaultCategory: true,
      skipSubProducts: false,
      variants: [
        { barcode: "8690000000337", sizeLabel: "37", sizeCode: "37", stock: 2, listPrice: 4140.9091, salePrice: 3722.7273 },
        { barcode: "8690000000338", sizeLabel: "38", sizeCode: "38", stock: 2, listPrice: 4140.9091, salePrice: 0 },
      ],
    });
    assert.equal(draftRes.ok, true);
    const rows = store.v1AddedSubProducts ?? [];
    const row37 = rows.find((r) => r.Barcode === "8690000000337");
    const row38 = rows.find((r) => r.Barcode === "8690000000338");
    assert.ok(row37 && row38);
    assert.equal(row37.SellingPrice, 4140.9091);
    assert.equal(row37.DiscountedSellingPrice, 3722.7273);
    assert.equal(row38.SellingPrice, 4140.9091);
    assert.equal(row38.DiscountedSellingPrice, undefined, "İndirimsiz 38 bedene ana ürün indirimi kopyalanmamalı");

    // Also verify tsoftV1AddMissingSubProducts
    store.v1AddedSubProducts = [];
    const addRes = await tsoftV1AddMissingSubProducts({
      tokenCtx,
      storeDomain: domain,
      username: "testuser",
      password: "testpass",
      mainProductCode: draftRes.externalProductCode,
      colorName: "SİYAH",
      defaultSalePrice: 3722.7273,
      variants: [
        { barcode: "8690000000339", sizeLabel: "39", sizeCode: "39", stock: 1, listPrice: 4140.9091, salePrice: 3722.7273 },
        { barcode: "8690000000340", sizeLabel: "40", sizeCode: "40", stock: 1, listPrice: 4140.9091, salePrice: 0 },
      ],
    });
    assert.equal(addRes.ok, true);
    const row39 = store.v1AddedSubProducts.find((r) => r.Barcode === "8690000000339");
    const row40 = store.v1AddedSubProducts.find((r) => r.Barcode === "8690000000340");
    assert.ok(row39 && row40);
    assert.equal(row39.SellingPrice, 4140.9091);
    assert.equal(row39.DiscountedSellingPrice, 3722.7273);
    assert.equal(row40.SellingPrice, 4140.9091);
    assert.equal(row40.DiscountedSellingPrice, undefined, "tsoftV1AddMissingSubProducts indirimsiz 40 bedene defaultSalePrice indirimini kopyalamamalı");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P18: Issue 1 — Manually modified T-Soft discount (originally ERP-sent) is NOT deleted when ERP removes discount
test("P18: ERP indirimi sonradan T-Soft panelinden elle değiştirilmişse ERP indirimi kaldırıldığında manuel kampanya korunur", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7018", {
    id: "7018", name: "MANUAL OVERRIDE", productCode: "MO-1", visibility: true, price: 4140.9091, discountPrice: 0, showWithDiscount: false, stock: 5,
  });
  store.variants.set("12018", {
    id: "12018", productId: "7018", typeId1: 101, typeId2: 201, sku: "MO-1-37", variantCode: "MO-1-37",
    productBarcode: "8690000000118", stock: 5, salePrice: 4140.9091, salePriceDiscount: 0, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000118", productCode: "MO", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 5, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MO::1", productCode: "MO", colorCode: "1", externalId: "7018", externalCode: "MO-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000118", stock: 5, listMinor: 455500, saleMinor: 409500 });

  const app = createTestStorefrontApp(d1, tenantId);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    // Step 1: ERP syncs discount 3722.7273
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12018").salePriceDiscount, 3722.7273);
    assert.equal(store.products.get("7018").discountPrice, 3722.7273);
    assert.equal(store.products.get("7018").showWithDiscount, true);

    // Step 2: Store admin manually changes discount in T-Soft panel to 3200
    store.variants.get("12018").salePriceDiscount = 3200;
    store.products.get("7018").discountPrice = 3200;

    // Step 2b: Stock-only change in ERP (5 -> 4, ERP discount unchanged at 409500) via automatic outbox
    const tStockAuto = new Date(Date.now() + 2000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET stock_quantity = 4, updated_at = ? WHERE barcode = '8690000000118'`).bind(tStockAuto).run();
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000000118", stock: 4, listMinor: 455500, saleMinor: 409500, createdAt: tStockAuto });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("12018").stock, 4, "Stok güncellemesi varyanta yansımalı");
    assert.equal(store.products.get("7018").stock, 4, "Stok güncellemesi ana ürüne yansımalı");
    assert.equal(store.variants.get("12018").salePriceDiscount, 3200, "Yalnızca stok değiştiğinde manuel varyant indirimi eski ERP fiyatına dönmemeli");
    assert.equal(store.products.get("7018").discountPrice, 3200, "Yalnızca stok değiştiğinde manuel ana ürün indirimi eski ERP fiyatına dönmemeli");
    assert.equal(store.products.get("7018").showWithDiscount, true);

    // Step 2c: Stock-only change in ERP (4 -> 3, ERP discount unchanged at 409500) via manual push-model
    const tStockMan = new Date(Date.now() + 3000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET stock_quantity = 3, updated_at = ? WHERE barcode = '8690000000118'`).bind(tStockMan).run();
    const mStockRes = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MO::1", flags: { pushStockPrices: true },
    });
    assert.equal(mStockRes.status, 200);
    assert.equal((mStockRes.json.data.errors ?? []).filter((e) => e.startsWith("Varyantlar:")).length, 0);
    assert.equal(store.variants.get("12018").stock, 3);
    assert.equal(store.products.get("7018").stock, 3);
    assert.equal(store.variants.get("12018").salePriceDiscount, 3200, "Manuel aktarımda yalnızca stok değişince varyant manuel kampanyası korunmalı");
    assert.equal(store.products.get("7018").discountPrice, 3200, "Manuel aktarımda yalnızca stok değişince ana ürün manuel kampanyası korunmalı");
    assert.equal(store.products.get("7018").showWithDiscount, true);

    // Step 3: ERP removes discount (saleMinor = 0)
    const t2 = new Date(Date.now() + 5000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0, updated_at = ? WHERE barcode = '8690000000118'`).bind(t2).run();
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000000118", stock: 3, listMinor: 455500, saleMinor: 0, createdAt: t2 });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);

    assert.equal(store.variants.get("12018").salePriceDiscount, 3200, "Panelden elle değiştirilen varyant indirimi silinmemeli");
    assert.equal(store.products.get("7018").discountPrice, 3200, "Panelden elle değiştirilen ana ürün indirimi silinmemeli");
    assert.equal(store.products.get("7018").showWithDiscount, true, "Panelden elle değiştirilen kampanyada showWithDiscount kapanmamalı");

    // Step 4: Manual push-model also preserves it
    const mRes = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MO::1", flags: { pushStockPrices: true },
    });
    assert.equal(mRes.status, 200);
    assert.equal(store.variants.get("12018").salePriceDiscount, 3200);
    assert.equal(store.products.get("7018").discountPrice, 3200);
    assert.equal(store.products.get("7018").showWithDiscount, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P19: Issue 2 — Newly created passive draft records parent & variant ERP discount history so 1st sync removal cleans both
test("P19: Yeni açılan pasif taslak ürünün ERP indirimi ilk eşitlemede kaldırıldığında ana ürün ve varyanttan temizlenir", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000219", productCode: "DRF19", colorCode: "KN", colorName: "KUM NUBUK",
    sizeName: "37", sizeCode: "37", stock: 3, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    const draftRes = await autoCreateMissingDraftProducts(d1, ENC_KEY, tenantId, connId, 10);
    assert.equal(draftRes.created, 1);
    assert.equal(draftRes.failed, 0);
    const createdProd = [...store.products.values()][0];
    const createdVar = [...store.variants.values()].find((v) => v.productId === createdProd.id);
    assert.ok(createdProd && createdVar);
    assert.equal(createdProd.discountPrice, 3722.7273);
    assert.equal(createdProd.showWithDiscount, true);
    assert.equal(createdVar.salePriceDiscount, 3722.7273);

    // Very first sync after draft creation removes ERP discount
    const t2 = new Date(Date.now() + 5000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0, updated_at = ? WHERE barcode = '8690000000219'`).bind(t2).run();
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000000219", stock: 3, listMinor: 455500, saleMinor: 0, createdAt: t2 });
    const syncRes = await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(syncRes.failed, 0);

    assert.equal(createdVar.salePriceDiscount, 0, "Yeni açılan ürünün varyant indirimi ilk eşitlemede sıfırlanmalı");
    assert.equal(createdProd.discountPrice, 0, "Yeni açılan ürünün ana ürün indirimi ilk eşitlemede sıfırlanmalı");
    assert.equal(createdProd.showWithDiscount, false, "Yeni açılan ürünün showWithDiscount bayrağı ilk eşitlemede kapatılmalı");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P20: Issue 3 — Parent PATCH failure after variant update keeps outbox pending & parent state pending; next retry completes cleanup
test("P20: Varyant güncellenip ana ürün PATCH başarısız olursa işlem beklemede kalır, sonraki denemede ana ürün indirimi temizlenir", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);
  store.products.set("7020", {
    id: "7020", name: "RETRY PARENT", productCode: "RP-1", visibility: true, price: 4140.9091, discountPrice: 0, showWithDiscount: false, stock: 5,
  });
  store.variants.set("12020", {
    id: "12020", productId: "7020", typeId1: 101, typeId2: 201, sku: "RP-1-37", variantCode: "RP-1-37",
    productBarcode: "8690000000120", stock: 5, salePrice: 4140.9091, salePriceDiscount: 0, isActive: true,
  });

  await seedSku(d1, {
    tenantId, connId, barcode: "8690000000120", productCode: "RP", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 5, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "RP::1", productCode: "RP", colorCode: "1", externalId: "7020", externalCode: "RP-1" });
  await seedOutbox(d1, { tenantId, connId, barcode: "8690000000120", stock: 5, listMinor: 455500, saleMinor: 409500 });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    // Step 1: Initial ERP discount sync
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.products.get("7020").discountPrice, 3722.7273);
    assert.equal(store.products.get("7020").showWithDiscount, true);

    // Step 2: ERP removes discount, but parent PATCH fails with 503 after variant PATCH succeeds
    const t2 = new Date(Date.now() + 5000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0, updated_at = ? WHERE barcode = '8690000000120'`).bind(t2).run();
    const obId = await seedOutbox(d1, { tenantId, connId, barcode: "8690000000120", stock: 5, listMinor: 455500, saleMinor: 0, createdAt: t2 });
    store.faults.failParentPatch503Ids.add("7020");

    const resFail = await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.ok(resFail.failed >= 1, "Ana ürün hatası failed sayacına yansımalı");
    assert.equal(store.variants.get("12020").salePriceDiscount, 0);
    assert.equal(store.products.get("7020").discountPrice, 3722.7273);
    const obAfterFail = await d1.prepare(`SELECT status, retry_count FROM erp_sync_outbox WHERE id = ?`).bind(obId).first();
    assert.equal(obAfterFail?.status, "pending", "Ana ürün başarısızken outbox satırı 'sent' yapılmamalı, 'pending' kalmalı");
    assert.ok(Number(obAfterFail?.retry_count ?? 0) >= 1);

    // Step 3: Network recovers -> next drain completes parent cleanup & marks outbox sent
    store.faults.failParentPatch503Ids.delete("7020");
    const resRecover = await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(resRecover.failed, 0);
    assert.equal(store.products.get("7020").discountPrice, 0, "Sonraki denemede ana ürün indirimi sıfırlanmalı");
    assert.equal(store.products.get("7020").showWithDiscount, false, "Sonraki denemede showWithDiscount kapatılmalı");
    const obAfterRecover = await d1.prepare(`SELECT status FROM erp_sync_outbox WHERE id = ?`).bind(obId).first();
    assert.equal(obAfterRecover?.status, "sent");

    // Step 4: Automatic outbox — parent GET 503 must NOT succeed or wipe prior discount history
    const t3 = new Date(Date.now() + 10000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 409500, updated_at = ? WHERE barcode = '8690000000120'`).bind(t3).run();
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000000120", stock: 5, listMinor: 455500, saleMinor: 409500, createdAt: t3 });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.products.get("7020").discountPrice, 3722.7273);
    assert.equal(store.products.get("7020").showWithDiscount, true);

    const t4 = new Date(Date.now() + 15000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0, updated_at = ? WHERE barcode = '8690000000120'`).bind(t4).run();
    const obGetFailId = await seedOutbox(d1, { tenantId, connId, barcode: "8690000000120", stock: 5, listMinor: 455500, saleMinor: 0, createdAt: t4 });
    store.faults.failParentGet503Ids.add("7020");

    const resGetFail = await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.ok(resGetFail.failed >= 1, "Ana ürün GET 503 hatası failed sayacına yansımalı");
    const obAfterGetFail = await d1.prepare(`SELECT status FROM erp_sync_outbox WHERE id = ?`).bind(obGetFailId).first();
    assert.equal(obAfterGetFail?.status, "pending", "Ana ürün GET 503 iken outbox satırı 'sent' sayılmamalı");
    const parentStateAfterGetFail = await d1
      .prepare(`SELECT status, confirmed_sale_tl FROM storefront_subproduct_add_state WHERE external_product_id = '7020' AND barcode = '__PARENT__'`)
      .first();
    assert.equal(parentStateAfterGetFail?.status, "pending_verify", "Ana ürün GET 503 sonrası durum pending_verify olmalı");
    assert.equal(parentStateAfterGetFail?.confirmed_sale_tl, 3722.7273, "Önceki doğrulanmış indirim geçmişi korunmalı");

    // Step 5: GET recovers -> next drain cleans parent discount & marks outbox sent
    store.faults.failParentGet503Ids.delete("7020");
    const resGetRecover = await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(resGetRecover.failed, 0);
    assert.equal(store.products.get("7020").discountPrice, 0, "GET düzelince ana ürün indirimi temizlenmeli");
    assert.equal(store.products.get("7020").showWithDiscount, false, "GET düzelince showWithDiscount kapanmalı");
    const obAfterGetRecover = await d1.prepare(`SELECT status FROM erp_sync_outbox WHERE id = ?`).bind(obGetFailId).first();
    assert.equal(obAfterGetRecover?.status, "sent");

    // Step 6: Manual push-model — parent GET 503 must report failure & preserve discount history
    const app = createTestStorefrontApp(d1, tenantId);
    const t5 = new Date(Date.now() + 20000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 409500, updated_at = ? WHERE barcode = '8690000000120'`).bind(t5).run();
    const mApply = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "RP::1", flags: { pushStockPrices: true },
    });
    assert.equal(mApply.status, 200);
    assert.equal((mApply.json.data.errors ?? []).filter((e) => e.startsWith("Varyantlar:")).length, 0);
    assert.equal(store.products.get("7020").discountPrice, 3722.7273);

    const t6 = new Date(Date.now() + 25000).toISOString();
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0, updated_at = ? WHERE barcode = '8690000000120'`).bind(t6).run();
    store.faults.failParentGet503Ids.add("7020");
    const mGetFail = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "RP::1", flags: { pushStockPrices: true },
    });
    assert.equal(mGetFail.json.data.allSucceeded, false, "Manuel aktarımda ana ürün GET 503 iken allSucceeded=true dönmemeli");
    assert.ok(
      (mGetFail.json.data.errors ?? []).some((e) => e.startsWith("Varyantlar:") && (e.includes("503") || e.includes("okunamadı"))),
      `Manuel aktarımda ana ürün GET 503 hatası raporlanmalı, gelen: ${JSON.stringify(mGetFail.json.data.errors)}`,
    );
    const manParentStateAfterFail = await d1
      .prepare(`SELECT status, confirmed_sale_tl FROM storefront_subproduct_add_state WHERE external_product_id = '7020' AND barcode = '__PARENT__'`)
      .first();
    assert.equal(manParentStateAfterFail?.status, "pending_verify");
    assert.equal(manParentStateAfterFail?.confirmed_sale_tl, 3722.7273);

    // Step 7: GET recovers -> manual retry completes cleanup
    store.faults.failParentGet503Ids.delete("7020");
    const mGetRecover = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "RP::1", flags: { pushStockPrices: true },
    });
    assert.equal(mGetRecover.status, 200);
    assert.equal((mGetRecover.json.data.errors ?? []).filter((e) => e.startsWith("Varyantlar:")).length, 0);
    const manParentStateAfterRecover = await d1
      .prepare(`SELECT status, confirmed_sale_tl FROM storefront_subproduct_add_state WHERE external_product_id = '7020' AND barcode = '__PARENT__'`)
      .first();
    assert.equal(manParentStateAfterRecover?.status, "confirmed");
    assert.equal(manParentStateAfterRecover?.confirmed_sale_tl, null);
    assert.equal(store.products.get("7020").discountPrice, 0, "Manuel tekrarda ana ürün indirimi temizlenmeli");
    assert.equal(store.products.get("7020").showWithDiscount, false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P21: Issue 4 — Parent discountPrice recalculates from remaining valid variant campaigns (manual or 0-stock ERP) without keeping stale removed ERP price
test("P21: Bir bedenin indirimi kaldırıldığında ana üründe eski geçersiz fiyat kalmaz, kalan geçerli kampanyaya göre güncellenir", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);

  // Case A: Size 37 has ERP discount (3722.7273), Size 38 has manual T-Soft discount (3500)
  store.products.set("7021", {
    id: "7021", name: "MULTI CAMPAIGN", productCode: "MC21-1", visibility: true, price: 4140.9091, discountPrice: 0, showWithDiscount: false, stock: 6,
  });
  store.variants.set("120211", {
    id: "120211", productId: "7021", typeId1: 101, typeId2: 201, sku: "MC21-1-37", variantCode: "MC21-1-37",
    productBarcode: "8690000002137", stock: 3, salePrice: 4140.9091, salePriceDiscount: 0, isActive: true,
  });
  store.variants.set("120212", {
    id: "120212", productId: "7021", typeId1: 101, typeId2: 202, sku: "MC21-1-38", variantCode: "MC21-1-38",
    productBarcode: "8690000002138", stock: 3, salePrice: 4140.9091, salePriceDiscount: 3500, isActive: true,
  });
  await seedSku(d1, {
    tenantId, connId, barcode: "8690000002137", productCode: "MC21", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 3, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedSku(d1, {
    tenantId, connId, barcode: "8690000002138", productCode: "MC21", colorCode: "1", colorName: "SİYAH",
    sizeName: "38", sizeCode: "38", stock: 3, listMinor: 455500, saleMinor: 0, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MC21::1", productCode: "MC21", colorCode: "1", externalId: "7021", externalCode: "MC21-1" });

  // Case B: Size 37 (stock 5) has ERP discount 3722.7273, Size 38 (stock 0) has ERP discount 3600
  store.products.set("7022", {
    id: "7022", name: "ZERO STOCK CAMP", productCode: "ZC22-1", visibility: true, price: 4140.9091, discountPrice: 0, showWithDiscount: false, stock: 5,
  });
  store.variants.set("120221", {
    id: "120221", productId: "7022", typeId1: 101, typeId2: 201, sku: "ZC22-1-37", variantCode: "ZC22-1-37",
    productBarcode: "8690000002237", stock: 5, salePrice: 4140.9091, salePriceDiscount: 0, isActive: true,
  });
  store.variants.set("120222", {
    id: "120222", productId: "7022", typeId1: 101, typeId2: 202, sku: "ZC22-1-38", variantCode: "ZC22-1-38",
    productBarcode: "8690000002238", stock: 0, salePrice: 4140.9091, salePriceDiscount: 0, isActive: true,
  });
  await seedSku(d1, {
    tenantId, connId, barcode: "8690000002237", productCode: "ZC22", colorCode: "1", colorName: "SİYAH",
    sizeName: "37", sizeCode: "37", stock: 5, listMinor: 455500, saleMinor: 409500, vatBps: 1000,
  });
  await seedSku(d1, {
    tenantId, connId, barcode: "8690000002238", productCode: "ZC22", colorCode: "1", colorName: "SİYAH",
    sizeName: "38", sizeCode: "38", stock: 0, listMinor: 455500, saleMinor: 396000, vatBps: 1000,
  });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "ZC22::1", productCode: "ZC22", colorCode: "1", externalId: "7022", externalCode: "ZC22-1" });

  const app = createTestStorefrontApp(d1, tenantId);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    // Case A step 1: push with 37 ERP discount -> parent gets 3722.7273, 38 keeps manual 3500
    await app.post(`/storefronts/${sfId}/push-model`, { connectionId: connId, groupKey: "MC21::1", flags: { pushStockPrices: true } });
    assert.equal(store.products.get("7021").discountPrice, 3722.7273);
    assert.equal(store.variants.get("120212").salePriceDiscount, 3500);

    // Case A step 2: ERP removes 37's discount -> 37 cleared, 38 keeps manual 3500, parent MUST update from stale 3722.7273 to 3500
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0 WHERE barcode = '8690000002137'`).run();
    await app.post(`/storefronts/${sfId}/push-model`, { connectionId: connId, groupKey: "MC21::1", flags: { pushStockPrices: true } });
    assert.equal(store.variants.get("120211").salePriceDiscount, 0);
    assert.equal(store.variants.get("120212").salePriceDiscount, 3500);
    assert.equal(store.products.get("7021").discountPrice, 3500, "Ana ürün eski 3722.7273 yerine kalan geçerli 3500 kampanyasına güncellenmeli");
    assert.equal(store.products.get("7021").showWithDiscount, true);

    // Case B step 1: push with 37 (stock 5, 3722.7273) & 38 (stock 0, 3600) -> parent gets 3722.7273
    await app.post(`/storefronts/${sfId}/push-model`, { connectionId: connId, groupKey: "ZC22::1", flags: { pushStockPrices: true } });
    assert.equal(store.products.get("7022").discountPrice, 3722.7273);

    // Case B step 2: ERP removes 37's discount while 0-stock 38 still has 3600 -> parent MUST update to 3600
    await d1.prepare(`UPDATE erp_sku_state SET site_sale_minor = 0 WHERE barcode = '8690000002237'`).run();
    await app.post(`/storefronts/${sfId}/push-model`, { connectionId: connId, groupKey: "ZC22::1", flags: { pushStockPrices: true } });
    assert.equal(store.variants.get("120221").salePriceDiscount, 0);
    assert.equal(store.variants.get("120222").salePriceDiscount, 3600);
    assert.equal(store.products.get("7022").discountPrice, 3600, "Stok 0 bedendeki kalan ERP indirimi (3600) ana ürüne yansımalı");
    assert.equal(store.products.get("7022").showWithDiscount, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P22: Invalid higher salePriceDiscount (> salePrice, e.g. ARDOR 6702 41 beden 3145 > 2859.0909) is NOT treated as manual campaign; fixed across bulk preview/apply, auto/manual sync, 0% VAT, real discount, and new draft
test("P22: Normal fiyattan büyük hatalı indirimli fiyat (ARDOR 6702) manuel kampanya sayılmaz; toplu önizleme/onay, otomatik/manuel eşitleme, %0 KDV ve yeni üründe düzeltilir", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);

  store.products.set("6702", {
    id: "6702", name: "ARDOR Erkek Ayakkabı Siyah", productCode: "MFRE01ARDOR0000-81", visibility: true,
    price: 2859.0909, discountPrice: 0, showWithDiscount: false, stock: 10,
  });
  // 40 beden healthy (2859.0909 / 2859.0909)
  store.variants.set("670240", {
    id: "670240", productId: "6702", typeId1: 102, typeId2: 201, sku: "MFRE01ARDOR0000-81-20", variantCode: "MFRE01ARDOR0000-81-20",
    productBarcode: "8690000670240", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2859.0909, isActive: true,
  });
  // 41 beden corrupt (2859.0909 / 3145 — VAT-inclusive leaked)
  store.variants.set("670241", {
    id: "670241", productId: "6702", typeId1: 102, typeId2: 202, sku: "MFRE01ARDOR0000-81-21", variantCode: "MFRE01ARDOR0000-81-21",
    productBarcode: "8690000670241", stock: 2, salePrice: 2859.0909, salePriceDiscount: 3145, isActive: true,
  });
  // 42 beden valid manual campaign (2859.0909 / 2500 — must be preserved!)
  store.variants.set("670242", {
    id: "670242", productId: "6702", typeId1: 102, typeId2: 203, sku: "MFRE01ARDOR0000-81-22", variantCode: "MFRE01ARDOR0000-81-22",
    productBarcode: "8690000670242", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2500, isActive: true,
  });
  // 43 beden 0% VAT corrupt (3145 / 3500 -> must fix to 3145 / 3145 without deducting VAT)
  store.variants.set("670243", {
    id: "670243", productId: "6702", typeId1: 102, typeId2: 201, sku: "MFRE01ARDOR0000-81-23", variantCode: "MFRE01ARDOR0000-81-23",
    productBarcode: "8690000670243", stock: 2, salePrice: 3145, salePriceDiscount: 3500, isActive: true,
  });
  // 44 beden real ERP discount (2859.0909 / 2500) with corrupt higher live value (3145)
  store.variants.set("670244", {
    id: "670244", productId: "6702", typeId1: 102, typeId2: 202, sku: "MFRE01ARDOR0000-81-24", variantCode: "MFRE01ARDOR0000-81-24",
    productBarcode: "8690000670244", stock: 2, salePrice: 2859.0909, salePriceDiscount: 3145, isActive: true,
  });

  await seedSku(d1, { tenantId, connId, barcode: "8690000670240", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "40", sizeCode: "20", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670241", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "41", sizeCode: "21", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670242", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "42", sizeCode: "22", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670243", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "43", sizeCode: "23", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 0 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670244", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "44", sizeCode: "24", stock: 2, listMinor: 314500, saleMinor: 275000, vatBps: 1000 });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MFRE01ARDOR0000::81", productCode: "MFRE01ARDOR0000", colorCode: "81", externalId: "6702", externalCode: "MFRE01ARDOR0000-81" });

  const app = createTestStorefrontApp(d1, tenantId);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    // 1. Bulk preview detects ONLY 41, 43, 44 (never 40 healthy or 42 valid manual campaign)
    const prev = await app.post(`/storefronts/${sfId}/repair-invalid-discounts`, {
      connectionId: connId, mode: "preview",
    });
    assert.equal(prev.status, 200);
    const prevChanges = prev.json.data.changes;
    assert.equal(prevChanges.length, 3);
    const ch41 = prevChanges.find((c) => c.variantId === "670241");
    const ch43 = prevChanges.find((c) => c.variantId === "670243");
    const ch44 = prevChanges.find((c) => c.variantId === "670244");
    assert.ok(ch41 && ch43 && ch44);
    assert.equal(ch41.newSalePrice, 2859.0909);
    assert.equal(ch41.newSalePriceDiscount, 2859.0909);
    assert.equal(ch43.newSalePrice, 3145);
    assert.equal(ch43.newSalePriceDiscount, 3145);
    assert.equal(ch44.newSalePrice, 2859.0909);
    assert.equal(ch44.newSalePriceDiscount, 2500);

    // 2. Empty approval is rejected
    const emptyApply = await app.post(`/storefronts/${sfId}/repair-invalid-discounts`, {
      connectionId: connId, mode: "apply", approvedChanges: [],
    });
    assert.equal(emptyApply.status, 400);

    // 3. Approved apply fixes 41, 43, 44 and NEVER patches 40 or 42
    world.recordedRequests.length = 0;
    const applyRes = await app.post(`/storefronts/${sfId}/repair-invalid-discounts`, {
      connectionId: connId, mode: "apply", approvedChanges: prevChanges,
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.data.repairedCount, 3);
    assert.equal(applyRes.json.data.failedCount, 0);
    assert.equal(store.variants.get("670241").salePrice, 2859.0909);
    assert.equal(store.variants.get("670241").salePriceDiscount, 2859.0909);
    assert.equal(store.variants.get("670243").salePrice, 3145);
    assert.equal(store.variants.get("670243").salePriceDiscount, 3145);
    assert.equal(store.variants.get("670244").salePrice, 2859.0909);
    assert.equal(store.variants.get("670244").salePriceDiscount, 2500);
    assert.equal(store.variants.get("670240").salePriceDiscount, 2859.0909);
    assert.equal(store.variants.get("670242").salePriceDiscount, 2500);
    const patchedPaths = world.recordedRequests.filter((r) => r.method === "PATCH").map((r) => r.path);
    assert.ok(!patchedPaths.some((p) => p.endsWith("/670240")), "Sağlıklı 40 bedene gereksiz PATCH atılmamalı");
    assert.ok(!patchedPaths.some((p) => p.endsWith("/670242")), "Geçerli manuel kampanyalı 42 bedene PATCH atılmamalı");

    // 4. Automatic outbox also repairs corrupt salePriceDiscount > salePrice while preserving manual campaign
    store.variants.get("670241").salePriceDiscount = 3145;
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000670241", stock: 2, listMinor: 314500, saleMinor: 0 });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("670241").salePrice, 2859.0909);
    assert.equal(store.variants.get("670241").salePriceDiscount, 2859.0909, "Otomatik eşitleme hatalı yüksek indirimi 2859.0909 olarak düzeltmeli");
    assert.equal(store.variants.get("670242").salePriceDiscount, 2500, "Geçerli manuel kampanya korunmalı");

    // 5. Manual push-model also repairs corrupt salePriceDiscount > salePrice
    store.variants.get("670241").salePriceDiscount = 3145;
    await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MFRE01ARDOR0000::81", flags: { pushStockPrices: true },
    });
    assert.equal(store.variants.get("670241").salePriceDiscount, 2859.0909, "Manuel aktarım hatalı yüksek indirimi 2859.0909 olarak düzeltmeli");
    assert.equal(store.variants.get("670242").salePriceDiscount, 2500);

    // 6. Newly created non-discounted draft sets both salePrice and salePriceDiscount to 2859.0909
    await seedSku(d1, { tenantId, connId, barcode: "8690000999040", productCode: "ARDNEW", colorCode: "81", colorName: "SİYAH", sizeName: "40", sizeCode: "20", stock: 3, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
    const draftRes = await autoCreateMissingDraftProducts(d1, ENC_KEY, tenantId, connId, 10);
    assert.equal(draftRes.created, 1);
    const newVar = [...store.variants.values()].find((v) => v.productBarcode === "8690000999040");
    assert.ok(newVar);
    assert.equal(newVar.salePrice, 2859.0909);
    assert.equal(newVar.salePriceDiscount, 2859.0909);

    // 7. Price increase on equal non-discounted variant (2859.0909/2859.0909 -> 3000/3000) updates BOTH fields in auto outbox & manual push while preserving valid manual campaign (42)
    await d1.prepare(`UPDATE erp_sku_state SET site_list_minor = 330000, site_sale_minor = 0 WHERE barcode IN ('8690000670241', '8690000670242')`).run();
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000670241", stock: 2, listMinor: 330000, saleMinor: 0 });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("670241").salePrice, 3000, "Fiyat artışında normal satış fiyatı 3000 olmalı");
    assert.equal(store.variants.get("670241").salePriceDiscount, 3000, "Eşit indirimli fiyat eski 2859.0909 olarak kalmamalı, 3000 olmalı");
    assert.equal(store.variants.get("670242").salePrice, 3000);
    assert.equal(store.variants.get("670242").salePriceDiscount, 2500, "Fiyat artışında geçerli manuel kampanya (2500) korunmalı");

    // 8. Price decrease (3000/3000 -> 2500/2500) and 0% VAT price increase (3145/3145 -> 3500/3500) update BOTH fields together in manual push
    await d1.prepare(`UPDATE erp_sku_state SET site_list_minor = 275000, site_sale_minor = 0 WHERE barcode = '8690000670241'`).run();
    await d1.prepare(`UPDATE erp_sku_state SET site_list_minor = 350000, site_sale_minor = 0 WHERE barcode = '8690000670243'`).run();
    await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MFRE01ARDOR0000::81", flags: { pushStockPrices: true },
    });
    assert.equal(store.variants.get("670241").salePrice, 2500);
    assert.equal(store.variants.get("670241").salePriceDiscount, 2500, "Fiyat düşüşünde iki alan birlikte 2500 olmalı");
    assert.equal(store.variants.get("670243").salePrice, 3500, "%0 KDV fiyat artışında KDV düşülmeden 3500 olmalı");
    assert.equal(store.variants.get("670243").salePriceDiscount, 3500, "%0 KDV fiyat artışında indirimli fiyat da 3500 olmalı");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P23: Missing Alt Ürün Kodu (sku) with valid variantCode (ARDOR 41 beden MFRE01ARDOR0000-81-21) is safely backfilled across repair-variants, auto outbox, and manual push; conflicts are blocked & reported
test("P23: Boş Alt Ürün Kodu (sku) doğru Webservis Kodu (variantCode) ile doldurulur; mevcut doğru kodlar korunur, çakışma engellenir", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);

  store.products.set("6702", {
    id: "6702", name: "ARDOR Erkek Ayakkabı Siyah", productCode: "MFRE01ARDOR0000-81", visibility: true,
    price: 2859.0909, discountPrice: 0, showWithDiscount: false, stock: 6,
  });
  // 40 beden healthy sku & variantCode
  store.variants.set("670240", {
    id: "670240", productId: "6702", typeId1: 102, typeId2: 201, sku: "MFRE01ARDOR0000-81-20", variantCode: "MFRE01ARDOR0000-81-20",
    productBarcode: "8690000670240", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2859.0909, isActive: true,
  });
  // 41 beden empty sku, valid variantCode MFRE01ARDOR0000-81-21
  store.variants.set("670241", {
    id: "670241", productId: "6702", typeId1: 102, typeId2: 202, sku: "", variantCode: "MFRE01ARDOR0000-81-21",
    productBarcode: "8690000670241", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2859.0909, isActive: true,
  });
  // 42 beden empty sku, valid ERP variantCode MFRE01ARDOR0000-81-22 that conflicts store-wide with another product (#99999)
  store.variants.set("670242", {
    id: "670242", productId: "6702", typeId1: 102, typeId2: 203, sku: "", variantCode: "MFRE01ARDOR0000-81-22",
    productBarcode: "8690000670242", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2859.0909, isActive: true,
  });
  // 43 beden empty sku, WRONG size suffix in variantCode (expected -23, live has -29)
  store.variants.set("670243", {
    id: "670243", productId: "6702", typeId1: 102, typeId2: 204, sku: "", variantCode: "MFRE01ARDOR0000-81-29",
    productBarcode: "8690000670243", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2859.0909, isActive: true,
  });
  // 44 beden empty sku, WRONG product/color in variantCode (expected MFRE01ARDOR0000-81-24, live has OTHER-99-24)
  store.variants.set("670244", {
    id: "670244", productId: "6702", typeId1: 102, typeId2: 205, sku: "", variantCode: "OTHER-99-24",
    productBarcode: "8690000670244", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2859.0909, isActive: true,
  });
  // 45 beden existing custom sku must NEVER be overwritten
  store.variants.set("670245", {
    id: "670245", productId: "6702", typeId1: 102, typeId2: 206, sku: "OZEL-KOD-45", variantCode: "OZEL-KOD-45",
    productBarcode: "8690000670245", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2859.0909, isActive: true,
  });
  store.products.set("9999", {
    id: "9999", name: "OTHER PROD", productCode: "OTHER", visibility: true, price: 1000, discountPrice: 0, showWithDiscount: false, stock: 1,
  });
  store.variants.set("99999", {
    id: "99999", productId: "9999", typeId1: 102, typeId2: 201, sku: "MFRE01ARDOR0000-81-22", variantCode: "MFRE01ARDOR0000-81-22",
    productBarcode: "8690000999999", stock: 1, salePrice: 1000, salePriceDiscount: 1000, isActive: true,
  });

  await seedSku(d1, { tenantId, connId, barcode: "8690000670240", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "40", sizeCode: "20", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670241", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "41", sizeCode: "21", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670242", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "42", sizeCode: "22", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670243", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "43", sizeCode: "23", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670244", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "44", sizeCode: "24", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670245", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "45", sizeCode: "25", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MFRE01ARDOR0000::81", productCode: "MFRE01ARDOR0000", colorCode: "81", externalId: "6702", externalCode: "MFRE01ARDOR0000-81" });

  const app = createTestStorefrontApp(d1, tenantId);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    // 1. Bulk repair-variants preview detects empty sku on 41 & 42 (valid ERP codes), skips healthy 40, custom 45, and REJECTS mismatched 43/44
    const prev = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId, mode: "preview",
    });
    assert.equal(prev.status, 200);
    const changes = prev.json.data.changes;
    assert.ok(!changes.some((c) => c.variantId === "670240"), "Sağlıklı 40 beden önizlemeye girmemeli");
    assert.ok(!changes.some((c) => c.variantId === "670245"), "Mevcut özel kodlu 45 beden önizlemeye girmemeli");
    assert.ok(!changes.some((c) => c.variantId === "670243"), "Yanlış beden kodlu (-29 != -23) 43 beden önizlemeye girmemeli");
    assert.ok(!changes.some((c) => c.variantId === "670244"), "Yanlış ürün kodlu (OTHER-99-24) 44 beden önizlemeye girmemeli");
    assert.equal(prev.json.data.skippedConflictedVariants, 2, "Uyuşmayan 43 ve 44 beden atlanan çakışma/uyuşmazlık olarak sayılmalı");
    assert.ok(String(prev.json.data.message).includes("MFRE01ARDOR0000-81-29"), "Önizleme mesajı kod uyuşmazlığını raporlamalı");
    const ch41 = changes.find((c) => c.variantId === "670241");
    const ch42 = changes.find((c) => c.variantId === "670242");
    assert.ok(ch41 && ch42);
    assert.equal(ch41.newWsCode, "MFRE01ARDOR0000-81-21");

    // 2. Apply repairs 41 (verified=true, sku-only PATCH) and blocks store-wide conflicting 42
    world.recordedRequests.length = 0;
    const applyRes = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId, mode: "apply", approvedChanges: [ch41, ch42],
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.data.repairedCount, 1);
    assert.equal(applyRes.json.data.failedCount, 1);
    assert.equal(store.variants.get("670241").sku, "MFRE01ARDOR0000-81-21");
    assert.equal(store.variants.get("670241").variantCode, "MFRE01ARDOR0000-81-21");
    assert.equal(store.variants.get("670242").sku, "", "Çakışan kodlu 42 bedene yazılmamalı");
    assert.equal(store.variants.get("670243").sku, "", "Yanlış beden kodlu 43 bedene yazılmamalı");
    assert.equal(store.variants.get("670244").sku, "", "Yanlış ürün kodlu 44 bedene yazılmamalı");
    assert.equal(store.variants.get("670240").sku, "MFRE01ARDOR0000-81-20");
    assert.equal(store.variants.get("670245").sku, "OZEL-KOD-45", "Mevcut özel kod değiştirilmemeli");
    const patch41 = world.recordedRequests.find((r) => r.method === "PATCH" && r.path.endsWith("/670241"));
    assert.ok(patch41);
    assert.deepEqual(patch41.body.data.attributes, { sku: "MFRE01ARDOR0000-81-21" });

    // 3. Automatic outbox also safely backfills valid 41, blocks conflict 42 & mismatches 43/44 and logs TSOFT_VARIANT_SKU_MISMATCH
    store.variants.get("670241").sku = "";
    await seedOutbox(d1, { tenantId, connId, barcode: "8690000670241", stock: 2, listMinor: 314500, saleMinor: 0 });
    await drainOutboxToStorefronts(d1, ENC_KEY, tenantId, connId, 50);
    assert.equal(store.variants.get("670241").sku, "MFRE01ARDOR0000-81-21", "Otomatik eşitleme boş sku alanını doldurmalı");
    assert.equal(store.variants.get("670242").sku, "", "Otomatik eşitleme çakışan sku yazmamalı");
    assert.equal(store.variants.get("670243").sku, "", "Otomatik eşitleme yanlış beden kodunu sku olarak yazmamalı");
    assert.equal(store.variants.get("670244").sku, "", "Otomatik eşitleme yanlış ürün kodunu sku olarak yazmamalı");
    assert.equal(store.variants.get("670245").sku, "OZEL-KOD-45", "Otomatik eşitleme özel kodu değiştirmemeli");
    const mismatchLogs = await d1.prepare(`SELECT barcode, error_code FROM erp_sync_errors WHERE error_code = 'TSOFT_VARIANT_SKU_MISMATCH'`).all();
    assert.ok(mismatchLogs.results.some((r) => r.barcode === "8690000670243"), "Otomatik eşitleme 43 beden kod uyuşmazlığını raporlamalı");
    assert.ok(mismatchLogs.results.some((r) => r.barcode === "8690000670244"), "Otomatik eşitleme 44 beden kod uyuşmazlığını raporlamalı");

    // 4. Manual push-model also safely backfills valid 41, blocks conflict 42 & mismatches 43/44 and reports all in errors
    store.variants.get("670241").sku = "";
    const pushRes = await app.post(`/storefronts/${sfId}/push-model`, {
      connectionId: connId, groupKey: "MFRE01ARDOR0000::81", flags: { pushStockPrices: true },
    });
    assert.equal(pushRes.status, 200);
    assert.equal(store.variants.get("670241").sku, "MFRE01ARDOR0000-81-21", "Manuel aktarım boş sku alanını doldurmalı");
    assert.equal(store.variants.get("670242").sku, "", "Manuel aktarım çakışan sku yazmamalı");
    assert.equal(store.variants.get("670243").sku, "", "Manuel aktarım yanlış beden kodunu sku olarak yazmamalı");
    assert.equal(store.variants.get("670244").sku, "", "Manuel aktarım yanlış ürün kodunu sku olarak yazmamalı");
    assert.equal(store.variants.get("670245").sku, "OZEL-KOD-45", "Manuel aktarım özel kodu değiştirmemeli");
    const pushErrors = pushRes.json.data.errors ?? [];
    assert.ok(pushErrors.some((e) => e.includes("MFRE01ARDOR0000-81-22")), "Manuel aktarım sku çakışmasını raporlamalı");
    assert.ok(pushErrors.some((e) => e.includes("MFRE01ARDOR0000-81-29") && e.includes("MFRE01ARDOR0000-81-23")), "Manuel aktarım yanlış beden kodunu raporlamalı");
    assert.ok(pushErrors.some((e) => e.includes("OTHER-99-24") && e.includes("MFRE01ARDOR0000-81-24")), "Manuel aktarım yanlış ürün kodunu raporlamalı");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P24: Phase 2 — Selectable 5 check types (single & bulk), read-only preview, selective apply, showWithDiscount rules, approval & drift guard
test("P24: Tekil/toplu 5 kontrol türü, salt-okunur tarama, seçici onarım, İndirimli Göster kuralları ve drift koruması", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);

  // Product 1 (6702 ARDOR): 41 beden has BOTH missing_sku AND invalid_discount; parent has showWithDiscount=true despite no real discount (equal prices are NOT real discounts!)
  store.products.set("6702", {
    id: "6702", name: "ARDOR Erkek Ayakkabı Siyah", productCode: "MFRE01ARDOR0000-81", visibility: true,
    price: 2859.0909, discountPrice: 0, showWithDiscount: true, stock: 4,
  });
  store.variants.set("670240", {
    id: "670240", productId: "6702", typeId1: 102, typeId2: 201, sku: "MFRE01ARDOR0000-81-20", variantCode: "MFRE01ARDOR0000-81-20",
    productBarcode: "8690000670240", stock: 2, salePrice: 2859.0909, salePriceDiscount: 2859.0909, isActive: true,
  });
  store.variants.set("670241", {
    id: "670241", productId: "6702", typeId1: 102, typeId2: 202, sku: "", variantCode: "MFRE01ARDOR0000-81-21",
    productBarcode: "8690000670241", stock: 2, salePrice: 2859.0909, salePriceDiscount: 3145, isActive: true,
  });

  // Product 2 (6800): valid manual campaign (2500 < 2859.0909) with showWithDiscount=false -> must flag show_with_discount -> true (preserving manual campaign!)
  store.products.set("6800", {
    id: "6800", name: "MANUEL KAMPANYA AYAKKABI", productCode: "MANKAMP-01", visibility: true,
    price: 2859.0909, discountPrice: 0, showWithDiscount: false, stock: 3,
  });
  store.variants.set("680040", {
    id: "680040", productId: "6800", typeId1: 102, typeId2: 201, sku: "MANKAMP-01-20", variantCode: "MANKAMP-01-20",
    productBarcode: "8690000680040", stock: 3, salePrice: 2859.0909, salePriceDiscount: 2500, isActive: true,
  });

  await seedSku(d1, { tenantId, connId, barcode: "8690000670240", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "40", sizeCode: "20", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670241", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "41", sizeCode: "21", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MFRE01ARDOR0000::81", productCode: "MFRE01ARDOR0000", colorCode: "81", externalId: "6702", externalCode: "MFRE01ARDOR0000-81" });

  await seedSku(d1, { tenantId, connId, barcode: "8690000680040", productCode: "MANKAMP", colorCode: "01", colorName: "SİYAH", sizeName: "40", sizeCode: "20", stock: 3, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MANKAMP::01", productCode: "MANKAMP", colorCode: "01", externalId: "6800", externalCode: "MANKAMP-01" });

  const app = createTestStorefrontApp(d1, tenantId);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    // 1. Bulk read-only scan with all 5 check types: ZERO PATCH/POST calls
    world.recordedRequests.length = 0;
    const bulkPrev = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      mode: "preview",
      checkTypes: ["color_size", "ws_code", "missing_sku", "invalid_discount", "show_with_discount"],
    });
    assert.equal(bulkPrev.status, 200);
    assert.ok(!world.recordedRequests.some((r) => r.method === "PATCH" || r.method === "POST"), "Salt-okunur tarama hiçbir yazma isteği atmamalı");
    assert.equal(bulkPrev.json.data.issueCounts.missing_sku, 1);
    assert.equal(bulkPrev.json.data.issueCounts.invalid_discount, 1);
    assert.equal(bulkPrev.json.data.issueCounts.show_with_discount, 2);
    const swd6702 = bulkPrev.json.data.changes.find((c) => c.externalProductId === "6702" && c.issueType === "show_with_discount");
    const swd6800 = bulkPrev.json.data.changes.find((c) => c.externalProductId === "6800" && c.issueType === "show_with_discount");
    assert.equal(swd6702?.newShowWithDiscount, false, "Eşit fiyat gerçek indirim sayılmamalı -> İndirimli Göster false");
    assert.equal(swd6800?.newShowWithDiscount, true, "Geçerli manuel kampanya (2500 < 2859.0909) -> İndirimli Göster true");

    // 2. Single-product scan (groupKey = 6702) ONLY scans 6702, never 6800
    const singlePrev = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      groupKey: "MFRE01ARDOR0000::81",
      mode: "preview",
      checkTypes: ["missing_sku", "invalid_discount", "show_with_discount"],
    });
    assert.equal(singlePrev.status, 200);
    assert.equal(singlePrev.json.data.scannedProducts, 1);
    assert.ok(singlePrev.json.data.changes.every((c) => c.externalProductId === "6702"));

    // 3. Empty approval is rejected (APPROVAL_REQUIRED)
    const noApproval = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId, mode: "apply", checkTypes: ["invalid_discount"], approvedChanges: [],
    });
    assert.equal(noApproval.status, 400);

    // 4. Selective apply: select ONLY invalid_discount on 670241 -> sku stays empty, showWithDiscount stays true, ONLY salePriceDiscount becomes 2859.0909!
    const discItem = singlePrev.json.data.changes.find((c) => c.variantId === "670241" && c.issueType === "invalid_discount");
    assert.ok(discItem);
    world.recordedRequests.length = 0;
    const selectiveRes = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      groupKey: "MFRE01ARDOR0000::81",
      mode: "apply",
      checkTypes: ["missing_sku", "invalid_discount", "show_with_discount"],
      approvedChanges: [discItem],
    });
    assert.equal(selectiveRes.status, 200);
    assert.equal(selectiveRes.json.data.repairedCount, 1);
    assert.equal(selectiveRes.json.data.failedCount, 0);
    assert.equal(store.variants.get("670241").salePriceDiscount, 2859.0909);
    assert.equal(store.variants.get("670241").sku, "", "Seçilmeyen SKU alanına dokunulmamalı");
    assert.equal(store.products.get("6702").showWithDiscount, true, "Seçilmeyen İndirimli Göster alanına dokunulmamalı");

    // 5. Drift protection on apply: if showWithDiscount changed after preview, apply skips it without overwriting
    store.products.get("6800").showWithDiscount = true;
    const driftRes = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      mode: "apply",
      checkTypes: ["show_with_discount"],
      approvedChanges: [swd6800],
    });
    assert.equal(driftRes.status, 200);
    assert.equal(driftRes.json.data.repairedCount, 0);
    assert.equal(driftRes.json.data.skippedCount, 1);
    assert.equal(driftRes.json.data.results[0].status, "skipped");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// P25: Phase 2 — Snapshot backup, chunked apply with shared batchId + connection drop resume, and drift-protected rollback for all new repair types
test("P25: Yedekleme, küçük gruplu aktarım, bağlantı kesintisi sonrası devam ve tüm türlerde drift korumalı geri alma", async () => {
  const { d1 } = createRealD1FromMigrations();
  const { tenantId, connId, sfId, domain } = await seedBaseDb(d1);
  const world = createMockTsoftWorld();
  const store = world.ensureStore(domain);

  store.products.set("6702", {
    id: "6702", name: "ARDOR Erkek Ayakkabı Siyah", productCode: "MFRE01ARDOR0000-81", visibility: true,
    price: 2859.0909, discountPrice: 0, showWithDiscount: true, stock: 4,
  });
  store.variants.set("670241", {
    id: "670241", productId: "6702", typeId1: 102, typeId2: 202, sku: "", variantCode: "MFRE01ARDOR0000-81-21",
    productBarcode: "8690000670241", stock: 2, salePrice: 2859.0909, salePriceDiscount: 3145, isActive: true,
  });
  await seedSku(d1, { tenantId, connId, barcode: "8690000670241", productCode: "MFRE01ARDOR0000", colorCode: "81", colorName: "SİYAH", sizeName: "41", sizeCode: "21", stock: 2, listMinor: 314500, saleMinor: 0, vatBps: 1000 });
  await seedModelLink(d1, { tenantId, connId, sfId, groupKey: "MFRE01ARDOR0000::81", productCode: "MFRE01ARDOR0000", colorCode: "81", externalId: "6702", externalCode: "MFRE01ARDOR0000-81" });

  const app = createTestStorefrontApp(d1, tenantId);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = world.mockFetch;
  try {
    const prev = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      mode: "preview",
      checkTypes: ["missing_sku", "invalid_discount", "show_with_discount"],
    });
    assert.equal(prev.status, 200);
    const skuItem = prev.json.data.changes.find((c) => c.issueType === "missing_sku");
    const discItem = prev.json.data.changes.find((c) => c.issueType === "invalid_discount");
    const swdItem = prev.json.data.changes.find((c) => c.issueType === "show_with_discount");
    assert.ok(skuItem && discItem && swdItem);

    const sharedBatchId = "batch-phase2-resume-1";

    // Chunk 1 succeeds (missing_sku + invalid_discount)
    const chunk1 = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      mode: "apply",
      batchId: sharedBatchId,
      checkTypes: ["missing_sku", "invalid_discount", "show_with_discount"],
      approvedChanges: [skuItem, discItem],
    });
    assert.equal(chunk1.status, 200);
    assert.equal(chunk1.json.data.repairedCount, 2);
    assert.equal(chunk1.json.data.batchId, sharedBatchId);

    // Simulate temporary 503 disconnect on Chunk 2 (show_with_discount), then safe resume with same batchId
    store.faults.failParentPatch503Ids.add("6702");
    const chunk2Fail = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      mode: "apply",
      batchId: sharedBatchId,
      checkTypes: ["show_with_discount"],
      approvedChanges: [swdItem],
    });
    assert.equal(chunk2Fail.status, 200);
    assert.equal(chunk2Fail.json.data.repairedCount, 0);
    assert.equal(chunk2Fail.json.data.failedCount, 1);
    assert.equal(store.products.get("6702").showWithDiscount, true, "Başarısız PATCH sonrası eski durum korunmalı");

    // Resume Chunk 2 after network recovers
    store.faults.failParentPatch503Ids.delete("6702");
    const chunk2Resume = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      mode: "apply",
      batchId: sharedBatchId,
      checkTypes: ["show_with_discount"],
      approvedChanges: [swdItem],
    });
    assert.equal(chunk2Resume.status, 200);
    assert.equal(chunk2Resume.json.data.repairedCount, 1);
    assert.equal(store.products.get("6702").showWithDiscount, false);

    // Modify salePriceDiscount manually AFTER repair -> rollback MUST NOT overwrite it (drift guard!), while rolling back untouched sku & showWithDiscount
    store.variants.get("670241").salePriceDiscount = 2400;
    const rbRes = await app.post(`/storefronts/${sfId}/repair-variants`, {
      connectionId: connId,
      mode: "rollback",
      batchId: sharedBatchId,
    });
    assert.equal(rbRes.status, 200);
    assert.equal(rbRes.json.data.repairedCount, 2, "Değişmeyen sku ve showWithDiscount geri alınmalı");
    assert.equal(rbRes.json.data.skippedCount, 1, "Sonradan elle değiştirilen fiyat (2400) geri almada ezilmemeli");
    assert.equal(store.variants.get("670241").salePriceDiscount, 2400, "Sonradan değiştirilen 2400 fiyatı korunmalı");
    assert.equal(store.variants.get("670241").sku, "", "SKU eski boş değerine geri alınmalı");
    assert.equal(store.products.get("6702").showWithDiscount, true, "İndirimli Göster eski true değerine geri alınmalı");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`  PASS: ${t.name}`);
    passed += 1;
  } catch (err) {
    console.error(`  FAIL: ${t.name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failed += 1;
  }
}

try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {
  // ignore
}

console.log(`\nT-Soft Pricing & showWithDiscount Tests: ${passed}/${tests.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
