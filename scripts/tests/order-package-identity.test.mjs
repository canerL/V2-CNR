/**
 * Order & Package Unique Identity Regression Suite
 *
 * Tests real workers/orders-hub Hono routes, real adapters, real picklist builder,
 * real SQLite D1 schema/migrations, and real API Gateway tenant isolation.
 *
 * Covers all 17 mandatory scenarios for preventing wrong cargo barcode selection,
 * cross-package collisions (same last 6 digits), cross-channel/cross-store/cross-tenant
 * collisions, ambiguous orders, print counters, cache refreshes, legacy records, and picklists.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, withOfflineFetch, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export { default as gateway } from ${JSON.stringify(path.join(repoRoot, "workers/api-gateway/src/index.ts"))};
export { signJwtHs256 } from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export { default as ordersHubApp } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/index.ts"))};
export { ensureOrdersHubSchema } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/schema.ts"))};
export { sealSecret } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/crypto.ts"))};
export { buildNormalPicklist, buildBayiPicklist } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/picklist.ts"))};
export * as ordersCache from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/ordersCache.ts"))};
`);

const SUITE = createSuite("SIPARIS & PAKET BENZERSIZ KIMLIK REGRESYON TESTLERI");
const ENC_KEY = Buffer.alloc(32, 7).toString("base64url");
const INTERNAL_ORIGIN = "https" + ":" + "//orders-hub.internal";

async function seedChannel(d1, { id, tenantId, provider, label, codePrefix = "", credentials }) {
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

async function callOrdersHub(d1, { method = "GET", pathAndQuery, tenantId = "tenant-a", actor = "operator1", role = "operator", body }) {
  const headers = {
    "x-internal-gateway": "omni-api-gateway",
    "x-internal-tenant-id": tenantId,
    "x-internal-actor": actor,
    "x-internal-role": role,
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const req = new Request(`${INTERNAL_ORIGIN}${pathAndQuery}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await mod.ordersHubApp.fetch(req, {
    DB: d1,
    ENCRYPTION_KEY: ENC_KEY,
    ENVIRONMENT: "test",
  });
  const json = await res.json();
  return { status: res.status, json };
}

function makeTrendyolRawPackage({
  id,
  orderNumber,
  trackingNumber,
  customerName = "Ahmet Yilmaz",
  productName = "Erkek Deri Ayakkabi",
  barcode = "8680001112223",
  size = "42",
  qty = 1,
  cargoProviderName = "Trendyol Express",
  status = "Created",
}) {
  return {
    id,
    orderNumber,
    orderDate: Date.now(),
    status,
    cargoProviderName,
    cargoTrackingNumber: trackingNumber,
    shipmentAddress: {
      fullName: customerName,
      city: "Istanbul",
      district: "Kadikoy",
      fullAddress: "Test Sokak No 1",
    },
    invoiceAddress: { fullName: customerName },
    lines: [
      {
        productName,
        barcode,
        merchantSku: `SKU-${barcode}`,
        productColor: "Siyah",
        productSize: size,
        quantity: qty,
        price: 1200,
      },
    ],
    totalPrice: 1200 * qty,
    currencyCode: "TRY",
  };
}

function makeHepsiburadaRawPackage({
  packageNumber,
  orderNumber,
  barcode,
  customerName = "Mehmet Kaya",
  productName = "Kadin Bot",
  sku = "HB-SKU-1",
  qty = 1,
}) {
  return {
    id: packageNumber,
    packageNumber,
    orderNumber,
    orderDate: new Date().toISOString(),
    status: "Open",
    cargoCompany: "HepsiJet",
    barcode,
    recipientName: customerName,
    shippingAddress: {
      city: "Ankara",
      district: "Cankaya",
      address: "Test Cad No 2",
    },
    items: [
      {
        orderNumber,
        name: productName,
        merchantSku: sku,
        sku,
        quantity: qty,
        price: { amount: 950, currency: "TRY" },
      },
    ],
  };
}

// =========================================================================
// TEST 1 & 8 & 9 & 10: Same order, 2 packages with IDENTICAL last 6 digits
// (1000123456 vs 2000123456) -> detail, barcode, single print isolation
// =========================================================================
await SUITE.test(
  "01. Son 6 hanesi ayni iki paket (1000123456 vs 2000123456): 2. paket secildiginde yalnizca 2. paketin detayi ve barkodu gelir, yazdirma 1. paketi etkilemez",
  async () => {
    const { d1, sqlite } = createRealD1();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "ch-ty-main",
      tenantId: "tenant-a",
      provider: "trendyol",
      label: "Trendyol Ana",
      codePrefix: "TY-",
      credentials: { supplierId: "9001", apiKey: "k", apiSecret: "s" },
    });

    const pkg1 = makeTrendyolRawPackage({
      id: "1000123456",
      orderNumber: "9900112233",
      trackingNumber: "TRK-PKG-111111",
      customerName: "Ali Birinci",
      productName: "Erkek Klasik Ayakkabi",
      barcode: "8681111111111",
      size: "41",
      qty: 1,
    });
    const pkg2 = makeTrendyolRawPackage({
      id: "2000123456",
      orderNumber: "9900112233",
      trackingNumber: "TRK-PKG-222222",
      customerName: "Ali Birinci",
      productName: "Erkek Spor Ayakkabi",
      barcode: "8682222222222",
      size: "42",
      qty: 2,
    });

    await withOfflineFetch(
      async (urlStr) => {
        if (urlStr.includes("/common-label/")) {
          if (urlStr.includes("TRK-PKG-111111")) {
            return new Response(
              JSON.stringify({ data: [{ label: "^XA^FO10,10^FDLABEL-PKG-1000123456^FS^XZ", format: "ZPL" }] }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (urlStr.includes("TRK-PKG-222222")) {
            return new Response(
              JSON.stringify({ data: [{ label: "^XA^FO10,10^FDLABEL-PKG-2000123456^FS^XZ", format: "ZPL" }] }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("{}", { status: 404 });
        }
        if (urlStr.includes("/orders")) {
          if (urlStr.includes("status=Cancelled") || urlStr.includes("status=UnSupplied")) {
            return new Response(JSON.stringify({ content: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ content: [pkg1, pkg2] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
      async () => {
        const rep = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending" });
        assert.equal(rep.status, 200);
        const rows = rep.json.data.rows;
        assert.equal(rows.length, 2, "Iki paket ayri satir olarak donmeli");

        const row1 = rows.find((r) => r.shipmentPackageId === "1000123456");
        const row2 = rows.find((r) => r.shipmentPackageId === "2000123456");
        assert.ok(row1 && row2, "Her iki paket satiri bulunmali");
        assert.notEqual(row1.orderCode, row2.orderCode, "Son 6 hane ayni olsa da orderCode cakismamali");
        assert.ok(row1.packageKey && row2.packageKey, "Her satirda benzersiz packageKey olmali");
        assert.notEqual(row1.packageKey, row2.packageKey, "Iki paketin packageKey degeri farkli olmali");
        assert.equal(row1.rawOrderCode, "9900112233", "Orijinal siparis kodu korunmali");
        assert.equal(row2.rawOrderCode, "9900112233", "Orijinal siparis kodu korunmali");

        // Detail for Package 2 must return ONLY Package 2 items & tracking
        const det2 = await callOrdersHub(d1, {
          pathAndQuery: `/internal/detail?order=${encodeURIComponent(row2.orderCode)}&packageKey=${encodeURIComponent(row2.packageKey)}`,
        });
        assert.equal(det2.status, 200);
        assert.equal(det2.json.data.trackingNumber, "TRK-PKG-222222", "2. paketin detayinda 2. paketin takip no gelmeli");
        assert.equal(det2.json.data.items[0].barcode, "8682222222222", "2. paketin urun barkodu gelmeli");

        // Cargo label for Package 2 must return ONLY Package 2 barcode
        const lbl2 = await callOrdersHub(d1, {
          pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent(row2.orderCode)}&packageKey=${encodeURIComponent(row2.packageKey)}`,
        });
        assert.equal(lbl2.status, 200);
        assert.equal(lbl2.json.data.trackingNumber, "TRK-PKG-222222");
        assert.ok(
          lbl2.json.data.zpl?.includes("LABEL-PKG-2000123456"),
          `2. paket icin 2. paketin barkodu donmeli, gelen: ${lbl2.json.data.zpl}`,
        );

        // Cargo label for Package 1 must return ONLY Package 1 barcode
        const lbl1 = await callOrdersHub(d1, {
          pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent(row1.orderCode)}&packageKey=${encodeURIComponent(row1.packageKey)}`,
        });
        assert.equal(lbl1.status, 200);
        assert.ok(lbl1.json.data.zpl?.includes("LABEL-PKG-1000123456"));

        // Mark ONLY Package 2 printed -> Package 1 MUST remain unprinted!
        const markRes = await callOrdersHub(d1, {
          method: "POST",
          pathAndQuery: "/internal/cargo-label/mark-printed",
          body: {
            orderCode: row2.orderCode,
            packageKey: row2.packageKey,
            channelId: row2.channelId,
            rawOrderCode: row2.rawOrderCode,
            shipmentPackageId: row2.shipmentPackageId,
            trackingNumber: row2.trackingNumber,
          },
        });
        assert.equal(markRes.status, 200);

        const repAfter = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
        const after1 = repAfter.json.data.rows.find((r) => r.shipmentPackageId === "1000123456");
        const after2 = repAfter.json.data.rows.find((r) => r.shipmentPackageId === "2000123456");
        assert.equal(after2.labelPrinted, true, "2. paket yazdirildi olarak isaretlenmeli");
        assert.equal(after1.labelPrinted, false, "1. paket yazdirildi olarak ISARETLENMEMELI");
        assert.equal(repAfter.json.data.counts.unprintedNormal, 1, "Yazdirilmamis sayaci 1 olmali");
        const status = (tenantId = "tenant-a") => callOrdersHub(d1, {
          method: "POST", actor: "operator2", tenantId,
          pathAndQuery: "/internal/cargo-label/print-status",
          body: { packageKeys: [row1.packageKey, row2.packageKey] },
        });
        const other = await status();
        assert.equal(other.status, 200);
        assert.deepEqual(other.json.data.map(r => r.packageKey), [row2.packageKey]);
        assert.equal(other.json.data[0].printedBy, "operator1");
        assert.equal((await status("tenant-b")).status, 403);
        const reset = await callOrdersHub(d1, { method: "DELETE",
          pathAndQuery: "/internal/cargo-label/mark-printed?packageKey=" + encodeURIComponent(row2.packageKey) });
        assert.equal(reset.status, 200);
        assert.deepEqual((await status()).json.data, []);
      },
    );
    sqlite.close();
  },
);

// Each case has its own migrated database. All provider calls stay in memory.
const tenant = "tenant-a";
const order = "9900112233";
const pkg = (n, overrides = {}) => makeTrendyolRawPackage({
  id: n + "000123456", orderNumber: order, trackingNumber: "TRACK-" + n,
  barcode: "868000000000" + n, qty: n, ...overrides,
});
const shop = (id, packages, options = {}) => ({
  id, packages, tenantId: tenant, label: "Shop " + id, provider: "trendyol", ...options,
});
const three = () => [shop("101", [pkg(1), pkg(2), pkg(3)])];
const stores = () => [shop("101", [pkg(1)]), shop("102", [pkg(1, { trackingNumber: "OTHER" })])];

async function scenario(name, shops, check) {
  await SUITE.test(name, async () => {
    const { d1, sqlite } = createRealD1();
    try {
      await mod.ensureOrdersHubSchema(d1);
      for (const s of shops) {
        await seedChannel(d1, {
          ...s,
          credentials: s.provider === "trendyol"
            ? { supplierId: s.id, apiKey: "test", apiSecret: "test" }
            : { merchantId: s.id, password: "test" },
        });
      }
      const labels = [];
      const call = (path, body, tenantId = tenant) => callOrdersHub(d1, {
        method: body ? "POST" : "GET", pathAndQuery: "/internal/" + path, tenantId, body,
      });
      const ok = async (...args) => {
        const res = await call(...args);
        assert.equal(res.status, 200, JSON.stringify(res.json.error));
        return res.json.data;
      };
      const report = (id = tenant) => ok("report?tab=pending&refresh=1", undefined, id);
      const mark = (r) => ok("cargo-label/mark-printed", {
        packageKey: r.packageKey, orderCode: r.orderCode, channelId: r.channelId,
        rawOrderCode: r.rawOrderCode, shipmentPackageId: r.shipmentPackageId, trackingNumber: r.trackingNumber,
      });
      await withOfflineFetch(async (input) => {
        const url = new URL(input);
        const path = url.pathname;
        if (path.includes("/common-label/")) {
          const tracking = decodeURIComponent(path.split("/common-label/")[1].split("/")[0]);
          labels.push(tracking);
          return Response.json({ data: [{ label: "^XA^FO10,10^FD" + tracking + "^FS^XZ", format: "ZPL" }] });
        }
        const s = shops.find((v) => path.includes("/sellers/" + v.id + "/") || path.endsWith("/merchantid/" + v.id));
        if (path.endsWith("/cancelled")) return Response.json([]);
        if (s && path.endsWith("/orders")) {
          return Response.json({ content: url.searchParams.get("status") === "Cancelled" ? [] : s.packages });
        }
        if (s && path.includes("/packages/merchantid/")) return Response.json(s.packages);
        return undefined;
      }, async () => {
        // The adapter caches by channel across requests, even across in-memory databases.
        for (const id of new Set(shops.map(s => s.tenantId))) await report(id);
        await check({ d1, sqlite, call, ok, mark, report, shops, labels });
      });
    } finally {
      mod.ordersCache.invalidateOrdersCaches();
      sqlite.close();
    }
  });
}

function selected(rows, id) {
  const row = rows.find((r) => r.shipmentPackageId === pkg(id).id);
  assert.ok(row?.packageKey, "Missing package " + id);
  return row;
}
const keyQuery = (r) => "?packageKey=" + encodeURIComponent(r.packageKey);

await scenario("02. Uc paket ayni sipariste ayri kalir", three(), async ({ report, ok }) => {
  const { rows } = await report();
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(r => r.packageKey)).size, 3);
  for (const n of [1, 2, 3]) {
    assert.equal((await ok("detail" + keyQuery(selected(rows, n)))).trackingNumber, "TRACK-" + n);
  }
});

await scenario("03. Trendyol ve Hepsiburada ayni siparis numarasi", [
  shop("101", [pkg(1)]),
  shop("102", [makeHepsiburadaRawPackage({ packageNumber: pkg(1).id, orderNumber: order, barcode: "HB-100" })],
    { provider: "hepsiburada" }),
], async ({ report, mark }) => {
  const { rows } = await report();
  assert.deepEqual(rows.map(r => r.rawOrderCode), [order, order]);
  assert.equal(new Set(rows.map(r => r.packageKey)).size, 2);
  await mark(rows.find(r => r.channelId === "102"));
  assert.deepEqual((await report()).rows.filter(r => r.labelPrinted).map(r => r.channelId), ["102"]);
});

await scenario("04. Ayni pazaryerinde iki magaza", stores(), async ({ report, ok, call }) => {
  const { rows } = await report();
  assert.equal(rows.length, 2);
  assert.equal((await call("detail?order=" + order)).status, 409);
  const second = rows.find(r => r.channelId === "102");
  assert.equal((await ok("detail" + keyQuery(second))).trackingNumber, "OTHER");
});

const tenants = () => [shop("101", [pkg(1)]), shop("103", [pkg(1)], { tenantId: "tenant-b" })];
await scenario("05. Ayni paket ve siparis iki firmada", tenants(), async ({ report, mark }) => {
  const [a] = (await report()).rows;
  const [b] = (await report("tenant-b")).rows;
  assert.notEqual(a.packageKey, b.packageKey);
  await mark(a);
  assert.equal((await report()).rows[0].labelPrinted, true);
  assert.equal((await report("tenant-b")).rows[0].labelPrinted, false);
});

await scenario("06. Paket numarasi yoksa takip numarasi", [
  shop("101", [pkg(1, { id: "" }), pkg(2, { id: "" })]),
], async ({ report, ok }) => {
  const { rows } = await report();
  assert.equal(new Set(rows.map(r => r.packageKey)).size, 2);
  const second = rows.find(r => r.trackingNumber === "TRACK-2");
  assert.equal(second.shipmentPackageId, "");
  assert.equal((await ok("detail" + keyQuery(second))).items[0].barcode, pkg(2).lines[0].barcode);
});

await scenario("07. Paket ve takip yoksa belirsiz eslesmeyi engelle", [
  shop("101", [1, 2].map(n => pkg(n, { id: "", trackingNumber: "" }))),
], async ({ call, labels }) => {
  for (const path of ["detail", "cargo-label"]) {
    const res = await call(path + "?order=" + order);
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, "AMBIGUOUS_ORDER_PACKAGE");
  }
  assert.deepEqual(labels, []);
});

await scenario("08. Ikinci paketin detayi", three(), async ({ report, ok }) => {
  const second = selected((await report()).rows, 2);
  const data = await ok("detail" + keyQuery(second));
  assert.equal(data.trackingNumber, "TRACK-2");
  assert.deepEqual(data.items.map(i => i.barcode), [pkg(2).lines[0].barcode]);
});

await scenario("09. Ikinci paketin etiketi", three(), async ({ report, ok, labels }) => {
  const second = selected((await report()).rows, 2);
  const data = await ok("cargo-label" + keyQuery(second));
  assert.match(data.zpl, /\^FDTRACK-2\^FS/);
  assert.deepEqual(labels, ["TRACK-2"]);
});

await scenario("10. Tekli etiket baskisi diger paketleri etkilemez", three(), async ({ report, mark, sqlite }) => {
  const second = selected((await report()).rows, 2);
  await mark(second);
  assert.deepEqual(sqlite.prepare("SELECT package_key FROM orders_label_prints").all().map(r => r.package_key), [second.packageKey]);
  assert.deepEqual((await report()).rows.filter(r => r.labelPrinted).map(r => r.packageKey), [second.packageKey]);
});

await scenario("11. Toplu baskida sadece secili paketler", three(), async ({ report, ok, sqlite, mark }) => {
  const { rows } = await report();
  const chosen = [selected(rows, 1), selected(rows, 3)];
  const keys = chosen.map(r => r.packageKey).sort();
  await ok("picklist/mark-printed", { packageKeys: [...keys, keys[0]], scope: "normal" });
  assert.deepEqual(sqlite.prepare("SELECT package_key FROM orders_picklist_prints").all().map(r => r.package_key).sort(), keys);
  assert.deepEqual((await report()).rows.filter(r => r.picklistPrinted).map(r => r.packageKey).sort(), keys);
  for (const row of chosen) await mark(row);
  assert.deepEqual((await report()).rows.filter(r => r.labelPrinted).map(r => r.packageKey).sort(), keys);
});

await scenario("12. Tekrar baski sayaci iki kez azaltmaz", three(), async ({ report, mark }) => {
  const before = await report();
  assert.equal(before.counts.unprintedNormal, 3);
  const row = selected(before.rows, 2);
  await mark(row);
  await mark(row);
  assert.equal((await report()).counts.unprintedNormal, 2);
  await mark(selected(before.rows, 1));
  assert.equal((await report()).counts.unprintedNormal, 1);
});

await scenario("13. Ayni adli kanallarin filtresi", stores().map(s => ({ ...s, label: "Shop" })), async ({ report }) => {
  const { rows } = await report();
  assert.equal(rows.length, 2);
  const choices = mod.ordersCache.getOrderChannelOptions(rows);
  assert.equal(new Set(choices.map(c => c.label)).size, 2);
  const visible = mod.ordersCache.filterOrderChannel(rows, "102");
  assert.deepEqual(visible.map(r => r.trackingNumber), ["OTHER"]);
  assert.equal(mod.ordersCache.filterOrderChannel(rows, "all").length, 2);
});

await scenario("14. Onbellek yenileme sonrasi dogru paket", three(), async ({ report, mark, shops }) => {
  const cache = mod.ordersCache;
  const before = await report();
  cache.setCachedWarehouseReport("pending", "", before);
  const row = selected(cache.getCachedWarehouseReport("pending", "").data.rows, 2);
  await mark(row);
  shops[0].packages.reverse();
  cache.invalidateOrdersCaches();
  assert.equal(cache.getCachedWarehouseReport("pending", ""), null);
  cache.setCachedWarehouseReport("pending", "", await report());
  const after = cache.getCachedWarehouseReport("pending", "").data;
  assert.deepEqual(after.rows.filter(r => r.labelPrinted).map(r => r.packageKey), [row.packageKey]);
});

await scenario("15. Eski baski kaydi korunur, belirsizse uygulanmaz", [shop("101", [pkg(1)])], async ({ report, sqlite, shops }) => {
  sqlite.prepare("INSERT INTO orders_label_prints (tenant_id,order_code,printed_by) VALUES (?,?,?)").run(tenant, order, "legacy");
  assert.equal((await report()).rows[0].labelPrinted, true);
  shops[0].packages.push(pkg(2));
  const after = await report();
  assert.equal(after.rows.length, 2);
  assert.equal(after.rows.some(r => r.labelPrinted), false);
  assert.equal(sqlite.prepare("SELECT printed_by FROM orders_label_prints WHERE order_code=?").get(order).printed_by, "legacy");
});

await scenario("16. A5 listesinde miktar ve paket sayisi", three(), async ({ ok, report }) => {
  const list = await ok("picklist?scope=normal");
  assert.equal(list.orderCount, 3);
  assert.equal(list.totalQty, 6);
  assert.deepEqual(list.packageKeys.sort(), (await report()).rows.map(r => r.packageKey).sort());
  assert.deepEqual(list.sections.flatMap(s => s.items.map(i => i.qty)).sort(), [1, 2, 3]);
  await ok("picklist/mark-printed", { packageKeys: [selected((await report()).rows, 2).packageKey] });
  assert.equal((await ok("picklist?scope=normal")).totalQty, 4);
});

await scenario("17. Gateway ve Worker yetkisiz etiket erisimini engeller", tenants(), async ({ report, d1, labels, call }) => {
  const [own] = (await report()).rows;
  const [other] = (await report("tenant-b")).rows;
  const secret = "offline-test-only".repeat(3);
  const iat = Math.floor(Date.now() / 1000);
  const token = await mod.signJwtHs256({
    sub: "test", tenantId: tenant, username: "tester", fullName: "Test Operator",
    departments: ["warehouse"], role: "staff", iat, exp: iat + 300,
  }, secret);
  const gateway = (query) => mod.gateway.fetch(new Request("https://gateway.invalid/api/v1/orders/cargo-label" + query,
    { headers: { authorization: "Bearer " + token } }), {
    JWT_SECRET: secret,
    ORDERS_HUB: { fetch: (url, init) => mod.ordersHubApp.fetch(new Request(url, init), {
      DB: d1, ENCRYPTION_KEY: ENC_KEY, ENVIRONMENT: "test",
    }) },
  });
  assert.equal((await gateway(keyQuery(other))).status, 403);
  assert.equal((await gateway("?order=" + order + "&channelId=103")).status, 403);
  assert.equal((await call("cargo-label" + keyQuery(other))).status, 403);
  assert.deepEqual(labels, []);
  assert.equal((await gateway(keyQuery(own))).status, 200);
  assert.deepEqual(labels, ["TRACK-1"]);
});

// =========================================================================
// TEST 18 (Bug 2): N11 shipped orders with printed barcode & not packed
// =========================================================================
await SUITE.test(
  "18. N11 kargoya verilen ancak paketlenmemis (packageKey & legacy) siparisler listeden kaybolmaz, paketlenenler dusmez",
  async () => {
    const { d1, sqlite } = createRealD1();
    try {
      await mod.ensureOrdersHubSchema(d1);
      await seedChannel(d1, {
        id: "ch-n11-1",
        tenantId: "tenant-a",
        provider: "n11",
        label: "N11 Magaza",
        codePrefix: "N11-",
        credentials: { appKey: "k", appSecret: "s" },
      });

      const makeN11Pkg = (id, orderNumber, status = "Picking") => ({
        id,
        orderNumber,
        shipmentPackageStatus: status,
        cargoProviderName: "DHL",
        cargoSenderNumber: `N11TRK-${id}`,
        lastModifiedDate: Date.now(),
        totalAmount: 500,
        shippingAddress: { fullName: "Test Alici", city: "Istanbul", district: "Sisli", address: "Test Adres" },
        lines: [{ productName: "Test Ayakkabi", barcode: `8689900${id}`, stockCode: `SKU-${id}`, quantity: 1 }],
      });

      let n11Picking = [
        makeN11Pkg("9001", "205100001", "Picking"),
        makeN11Pkg("9002", "205100002", "Picking"),
      ];
      let n11Shipped = [];

      await withOfflineFetch(
        async (urlStr) => {
          const u = new URL(urlStr);
          if (u.pathname.includes("/rest/delivery/v1/shipmentPackages")) {
            const st = u.searchParams.get("status");
            if (st === "Picking") return Response.json({ content: n11Picking, totalPages: 1 });
            if (st === "Shipped") return Response.json({ content: n11Shipped, totalPages: 1 });
            return Response.json({ content: [], totalPages: 1 });
          }
          return undefined;
        },
        async () => {
          // Initial fetch while 9001 and 9002 are in Picking
          const rep1 = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
          assert.equal(rep1.status, 200);
          const rowA = rep1.json.data.rows.find((r) => r.rawOrderCode === "205100001");
          const rowB = rep1.json.data.rows.find((r) => r.rawOrderCode === "205100002");
          assert.ok(rowA && rowB, "Ilk cekimde 2 N11 siparisi gorunmeli");

          // Mark both A and B as barcode printed (stores v2|... packageKey!)
          for (const row of [rowA, rowB]) {
            const mk = await callOrdersHub(d1, {
              method: "POST",
              pathAndQuery: "/internal/cargo-label/mark-printed",
              body: {
                packageKey: row.packageKey,
                orderCode: row.orderCode,
                channelId: row.channelId,
                rawOrderCode: row.rawOrderCode,
                shipmentPackageId: row.shipmentPackageId,
                trackingNumber: row.trackingNumber,
              },
            });
            assert.equal(mk.status, 200);
          }

          // Mark ONLY B as packed in orders_packing (with v2 packageKey)
          sqlite
            .prepare(
              `INSERT INTO orders_packing
                 (tenant_id, order_code, package_key, channel_id, shipment_package_id, display_order_code, channel_label, customer_name, actor, item_count)
               VALUES (?, ?, ?, ?, ?, ?, 'N11 Magaza', 'Test Alici', 'op1', 1)`,
            )
            .run("tenant-a", rowB.packageKey, rowB.packageKey, rowB.channelId, rowB.shipmentPackageId, rowB.orderCode);

          // Add legacy print record for C (unpacked)
          sqlite
            .prepare(`INSERT INTO orders_label_prints (tenant_id, order_code, printed_by) VALUES (?, ?, ?)`)
            .run("tenant-a", "N11-205100003", "legacy-op");

          // Now N11 moves A, B, C, and D (unprinted) to Shipped!
          n11Picking = [];
          n11Shipped = [
            makeN11Pkg("9001", "205100001", "Shipped"), // printed (v2), unpacked -> MUST STAY
            makeN11Pkg("9002", "205100002", "Shipped"), // printed (v2), PACKED   -> MUST NOT APPEAR
            makeN11Pkg("9003", "205100003", "Shipped"), // printed (legacy), unpacked -> MUST STAY
            makeN11Pkg("9004", "205100004", "Shipped"), // never printed -> MUST NOT APPEAR
          ];

          const rep2 = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
          assert.equal(rep2.status, 200);
          const visibleRawCodes = rep2.json.data.rows.map((r) => r.rawOrderCode).sort();
          assert.deepEqual(
            visibleRawCodes,
            ["205100001", "205100003"],
            `Yalnizca paketlenmemis barkodlu N11 siparisleri gorunmeli, gelen: ${JSON.stringify(visibleRawCodes)}`,
          );
        },
      );
    } finally {
      mod.ordersCache.invalidateOrdersCaches();
      sqlite.close();
    }
  },
);

// =========================================================================
// TEST 19 (Bug 3): Legacy print record with 2 stores having same orderCode
// =========================================================================
await scenario(
  "19. Eski baski kaydi iki farkli magazada ayni siparis numarasinda yanlis siparisi yazdirilmis gostermemeli",
  [
    shop("101", [pkg(1, { trackingNumber: "TRK-S1" })], { codePrefix: "TY-", label: "Magaza 1" }),
    shop("102", [pkg(1, { trackingNumber: "TRK-S2" })], { codePrefix: "TY-", label: "Magaza 2" }),
  ],
  async ({ report, sqlite, shops, mark, ok }) => {
    // Legacy print record (pre-v2, empty package_key & empty channel_id)
    sqlite
      .prepare(`INSERT INTO orders_label_prints (tenant_id, order_code, printed_by, print_count) VALUES (?, ?, ?, ?)`)
      .run(tenant, "TY-" + order, "legacy-user", 2);

    // Case A: Both stores have order 9900112233 in pending -> NEITHER may appear printed
    const repBoth = await report();
    assert.equal(repBoth.rows.length, 2);
    assert.equal(repBoth.rows.some((r) => r.labelPrinted), false, "Iki magazada da ayni siparis varken eski kayit ikisini de yazdirilmis yapmamali");
    assert.equal(repBoth.counts.unprintedNormal, 2);

    // Case B: Store 1 order leaves pending (shipped); ONLY Store 2 remains in pending.
    // Because both stores share prefix TY- and legacy row has no channel_id/package_key, Store 2 MUST NOT appear printed!
    const store2Row = repBoth.rows.find((r) => r.channelId === "102");
    shops[0].packages = [];
    const repOnlyStore2 = await report();
    assert.equal(repOnlyStore2.rows.length, 1);
    assert.equal(
      repOnlyStore2.rows[0].labelPrinted,
      false,
      "1. magaza siparisi listeden cikinca belirsiz eski baski kaydi 2. magazayi yazdirilmis gostermemeli",
    );
    assert.equal(repOnlyStore2.counts.unprintedNormal, 1);

    // cargo-label endpoint must also NOT attribute the ambiguous legacy print to Store 2
    const lblStore2 = await ok("cargo-label" + keyQuery(store2Row));
    assert.equal(lblStore2.printCount, 0, "cargo-label belirsiz eski kaydi 2. magazaya atamamali");
    assert.equal(lblStore2.printedBy, null, "cargo-label belirsiz eski kaydin yazdiranini 2. magazaya atamamali");

    // Case C: If Store 2 order is packed (done tab), doneRows must also NOT attribute the ambiguous legacy print to Store 2!
    sqlite
      .prepare(
        `INSERT INTO orders_packing
           (tenant_id, order_code, package_key, channel_id, shipment_package_id, display_order_code, channel_label, customer_name, actor, item_count)
         VALUES (?, ?, ?, ?, ?, ?, 'Magaza 2', 'Ali', 'op1', 1)`,
      )
      .run(tenant, store2Row.packageKey, store2Row.packageKey, store2Row.channelId, store2Row.shipmentPackageId, store2Row.orderCode);
    const doneRep = await ok("report?tab=done&refresh=1");
    assert.equal(doneRep.rows.length, 1);
    assert.equal(doneRep.rows[0].labelPrinted, false, "Tamamlananlar sekmesinde belirsiz eski kayit yanlis magazayi yazdirilmis gostermemeli");

    // Remove packing row and verify unique packageKey print works strictly for Store 2 while preserving legacy row
    sqlite.prepare(`DELETE FROM orders_packing WHERE tenant_id = ?`).run(tenant);
    shops[0].packages = [pkg(1, { trackingNumber: "TRK-S1" })];
    await mark(store2Row);
    const repAfterUnique = await report();
    const s1After = repAfterUnique.rows.find((r) => r.channelId === "101");
    const s2After = repAfterUnique.rows.find((r) => r.channelId === "102");
    assert.equal(s2After.labelPrinted, true, "Benzersiz packageKey ile yazdirilan 2. magaza yazdirilmis olmali");
    assert.equal(s1After.labelPrinted, false, "1. magaza yazdirilmamis kalmali");
    assert.equal(repAfterUnique.counts.unprintedNormal, 1);
    const legacyStillThere = sqlite
      .prepare(`SELECT printed_by, print_count FROM orders_label_prints WHERE tenant_id = ? AND order_code = ?`)
      .get(tenant, "TY-" + order);
    assert.equal(legacyStillThere?.printed_by, "legacy-user", "Eski yazdirma gecmisi korunmali");
    assert.equal(legacyStillThere?.print_count, 2, "Eski yazdirma sayaci korunmali");
  },
);

// =========================================================================
// TEST 20 (Bug 2 follow-up): N11 Shipped unpacked order with ONLY packageKey
// (ZERO legacy order_code records in DB) -> must still fetch Shipped & stay visible
// =========================================================================
await SUITE.test(
  "20. N11 eski kayit olmadan yalnizca yeni packageKey ile barkodlanip kargoya verilen paketlenmemis siparis listede kalir",
  async () => {
    const { d1, sqlite } = createRealD1();
    try {
      await mod.ensureOrdersHubSchema(d1);
      await seedChannel(d1, {
        id: "ch-n11-only-v2",
        tenantId: "tenant-a",
        provider: "n11",
        label: "N11 V2 Magaza",
        codePrefix: "N11-",
        credentials: { appKey: "k", appSecret: "s" },
      });

      const makeN11Pkg = (id, orderNumber, status = "Picking") => ({
        id,
        orderNumber,
        shipmentPackageStatus: status,
        cargoProviderName: "DHL",
        cargoSenderNumber: `N11V2TRK-${id}`,
        lastModifiedDate: Date.now(),
        totalAmount: 650,
        shippingAddress: { fullName: "Test Alici", city: "Istanbul", district: "Besiktas", address: "Test Adres" },
        lines: [{ productName: "Test Bot", barcode: `8689910${id}`, stockCode: `SKU-V2-${id}`, quantity: 1 }],
      });

      let n11Picking = [
        makeN11Pkg("9101", "205200001", "Picking"),
        makeN11Pkg("9102", "205200002", "Picking"),
      ];
      let n11Shipped = [];
      let shippedFetchCount = 0;

      await withOfflineFetch(
        async (urlStr) => {
          const u = new URL(urlStr);
          if (u.pathname.includes("/rest/delivery/v1/shipmentPackages")) {
            const st = u.searchParams.get("status");
            if (st === "Picking") return Response.json({ content: n11Picking, totalPages: 1 });
            if (st === "Shipped") {
              shippedFetchCount += 1;
              return Response.json({ content: n11Shipped, totalPages: 1 });
            }
            return Response.json({ content: [], totalPages: 1 });
          }
          return undefined;
        },
        async () => {
          const rep1 = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
          assert.equal(rep1.status, 200);
          const rowA = rep1.json.data.rows.find((r) => r.rawOrderCode === "205200001");
          const rowB = rep1.json.data.rows.find((r) => r.rawOrderCode === "205200002");
          assert.ok(rowA && rowB, "Ilk cekimde 2 N11 siparisi gorunmeli");

          // Print ONLY via v2 packageKey (ZERO legacy records anywhere in DB!)
          for (const row of [rowA, rowB]) {
            const mk = await callOrdersHub(d1, {
              method: "POST",
              pathAndQuery: "/internal/cargo-label/mark-printed",
              body: {
                packageKey: row.packageKey,
                orderCode: row.orderCode,
                channelId: row.channelId,
                rawOrderCode: row.rawOrderCode,
                shipmentPackageId: row.shipmentPackageId,
                trackingNumber: row.trackingNumber,
              },
            });
            assert.equal(mk.status, 200);
          }

          // Mark ONLY B as packed with v2 packageKey
          sqlite
            .prepare(
              `INSERT INTO orders_packing
                 (tenant_id, order_code, package_key, channel_id, shipment_package_id, display_order_code, channel_label, customer_name, actor, item_count)
               VALUES (?, ?, ?, ?, ?, ?, 'N11 V2 Magaza', 'Test Alici', 'op1', 1)`,
            )
            .run("tenant-a", rowB.packageKey, rowB.packageKey, rowB.channelId, rowB.shipmentPackageId, rowB.orderCode);

          // Confirm ZERO legacy records exist in orders_label_prints
          const legacyCount = sqlite
            .prepare(`SELECT COUNT(*) AS cnt FROM orders_label_prints WHERE package_key = ''`)
            .get().cnt;
          assert.equal(legacyCount, 0, "Test ortaminda hic eski (legacy) kayit bulunmamali");

          // Move A (unpacked), B (packed), and C (unprinted) to Shipped
          n11Picking = [];
          n11Shipped = [
            makeN11Pkg("9101", "205200001", "Shipped"),
            makeN11Pkg("9102", "205200002", "Shipped"),
            makeN11Pkg("9103", "205200003", "Shipped"),
          ];
          shippedFetchCount = 0;

          const rep2 = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
          assert.equal(rep2.status, 200);
          assert.ok(shippedFetchCount > 0, "Yalnizca packageKey varken de N11 Shipped sorgusu atilmali");
          const visibleRawCodes = rep2.json.data.rows.map((r) => r.rawOrderCode);
          assert.deepEqual(
            visibleRawCodes,
            ["205200001"],
            `Eski kayit olmadan yalnizca paketlenmemis v2 N11 siparisi gorunmeli, gelen: ${JSON.stringify(visibleRawCodes)}`,
          );
        },
      );
    } finally {
      mod.ordersCache.invalidateOrdersCaches();
      sqlite.close();
    }
  },
);

SUITE.finish();
