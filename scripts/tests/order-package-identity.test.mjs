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
export { fetchOrdersForChannel } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/adapters.ts"))};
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

await SUITE.test("21. HepsiJet: pakete ozel takip yoksa eski etiket dahil engelle, takip varsa siparis koduna donme", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, { id: "n11-test", tenantId: tenant, provider: "n11", label: "Test", credentials: { appKey: "k", appSecret: "s" } });
    await seedChannel(d1, { id: "hj-test", tenantId: tenant, provider: "hepsijet", label: "HJ", credentials: { username: "offline", password: "offline" } });
    const packages = ["", "", "HJ-12345", "HJ-67890", "SAME1234", "SAME1234"].map((cargoSenderNumber, i) => ({
      id: String(8001 + i), orderNumber: "123456789012", shipmentPackageStatus: "Picking",
      cargoProviderName: "HepsiJet", cargoSenderNumber, lastModifiedDate: Date.now(), totalAmount: 10,
      shippingAddress: { fullName: "Test" }, lines: [{ productName: "Test", quantity: 1 }],
    }));
    const calls = [];
    await withOfflineFetch(async input => {
      const url = new URL(input);
      if (url.pathname.includes("/rest/delivery/v1/shipmentPackages")) {
        return Response.json({ content: url.searchParams.get("status") === "Picking" ? packages : [], totalPages: 1 });
      }
      if (url.pathname === "/auth/getToken") return Response.json({ status: "OK", token: "fake" });
      if (url.pathname.includes("/generateZplBarcode/")) {
        const ref = url.pathname.split("/").at(-2);
        calls.push(ref);
        if (ref === "HJ-12345") return Response.json({}, { status: 404 });
        return Response.json({ data: [{ zplBarcode: "^XA^FO30,80^BCN,80^FD" + ref + "^FS^XZ" }] });
      }
      return undefined;
    }, async () => {
      const report = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      const key = id => report.json.data.rows.find(r => r.shipmentPackageId === id).packageKey;
      const get = id => callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(key(id)) });
      sqlite.prepare("INSERT INTO orders_label_cache (tenant_id,order_code,package_key,source,format,payload,cargo,tracking_number) VALUES (?,?,?,?,?,?,?,?)")
        .run(tenant, key("8001"), key("8001"), "HepsiJet Resmi Barkod (ZPL)", "zpl", "^XA^BCN^FD123456789012^FS^XZ", "HepsiJet", "123456789012");
      for (const id of ["8001","8002","8005","8006"]) assert.equal((await get(id)).status, 409, id);
      assert.deepEqual(calls, []);
      const missing = await get("8003");
      assert.notEqual(missing.json.data?.official, true);
      assert.deepEqual(calls, ["HJ-12345"]);
      for (let i = 0; i < 2; i++) {
        const valid = await get("8004");
        assert.equal(valid.json.data.trackingNumber, "HJ-67890");
        assert.equal(valid.json.data.official, true);
      }
      assert.deepEqual(calls, ["HJ-12345", "HJ-67890"]);
    });
  } finally { sqlite.close(); }
});

await SUITE.test("22. DHL paket barkodu ve gonderi numarasi ilk yanitta ve onbellekte korunur", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, { id: "test-dhl", tenantId: tenant, provider: "dhl_mng", label: "DHL",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" } });
    await seedChannel(d1, { id: "test-ty", tenantId: tenant, provider: "trendyol", label: "TY",
      credentials: { supplierId: "9010", apiKey: "test", apiSecret: "test" } });
    const row = pkg(1, { cargoProviderName: "DHL", trackingNumber: "TRK-1001" });
    let requests = 0;
    await withOfflineFetch(async input => {
      const url = new URL(input);
      if (url.pathname.endsWith("/orders")) return Response.json({ content: ["Cancelled","UnSupplied"].includes(url.searchParams.get("status")) ? [] : [row] });
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      if (url.pathname.endsWith("/createOrder")) return Response.json({ message: "already exists" });
      if (url.pathname.endsWith("/createbarcode")) {
        requests++;
        return Response.json({ referenceId: row.cargoTrackingNumber, shipmentId: "888888888888",
          barcodes: [{ barcode: "PIECE-1001", value: "^XA^FO30,80^BCN,80^FDPIECE-1001^FS^XZ" }] });
      }
      return Response.json([]);
    }, async () => {
      const report = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      const key = report.json.data.rows[0].packageKey;
      const get = async () => (await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(key) })).json.data;
      for (let i = 0; i < 2; i++) {
        const label = await get();
        assert.equal(label.trackingNumber, "888888888888");
        assert.equal(label.dhlReference, "TRK-1001");
        assert.equal(label.dhlPieceBarcode, "PIECE-1001");
        assert.equal(label.source.includes("Önbellek"), i === 1);
      }
      assert.equal(requests, 1);
      sqlite.prepare("UPDATE orders_label_cache SET dhl_reference='', dhl_piece_barcode='', payload=? WHERE tenant_id=? AND package_key=?")
        .run("^XA^FO30,80^BCN,80^FDTRK-1001^FS^XZ",tenant,key);
      const legacy = await get();
      assert.equal(legacy.dhlReference, "TRK-1001");
      assert.equal(requests, 1);
      row.cargoTrackingNumber = "TRK-2002";
      await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      assert.equal((await get()).dhlReference, "TRK-2002");
      assert.equal(requests, 2);
    });
  } finally { sqlite.close(); }
});

await SUITE.test("23. N11 DHL: takip no referans degilse paket bazli eski ZPL salt okunur dogrulanir", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, { id: "n11-dhl-shop", tenantId: tenant, provider: "n11", label: "N11", credentials: { appKey: "k", appSecret: "s" } });
    await seedChannel(d1, { id: "n11-dhl-api", tenantId: tenant, provider: "dhl_mng", label: "DHL",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" } });
    const tracking = "104000000001";
    const row = { id: "112000000000001", orderNumber: "283000000001", shipmentPackageStatus: "Shipped",
      cargoProviderName: "DHL", cargoSenderNumber: tracking, lastModifiedDate: Date.now(), totalAmount: 10,
      shippingAddress: { fullName: "Test", city: "Test", address: "Test" }, lines: [{ productName: "Test", quantity: 1 }] };
    let shipment = { shipmentId: tracking, referenceId: "N11REF1234" };
    const calls = [];
    await withOfflineFetch(async input => {
      const url = new URL(input);
      if (url.pathname.endsWith("/shipmentPackages")) return Response.json({ content: url.searchParams.get("status") === "Picking" ? [row] : [], totalPages: 1 });
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      calls.push(url.pathname);
      if (url.pathname.endsWith("/getorder/" + tracking)) return Response.json({}, { status: 404 });
      if (url.pathname.endsWith("/getshipmentByShipmentId/" + tracking)) return Response.json([{ shipment }]);
      return Response.json([]);
    }, async () => {
      const report = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      const key = report.json.data.rows[0].packageKey;
      const get = (route = "cargo-label") => callOrdersHub(d1, { pathAndQuery: "/internal/" + route + "?packageKey=" + encodeURIComponent(key) });
      sqlite.prepare("INSERT INTO orders_label_cache (tenant_id,order_code,package_key,source,format,payload,cargo,tracking_number) VALUES (?,?,?,?,?,?,?,?)")
        .run(tenant,key,key,"DHL eCommerce Resmi Barkod (ZPL)","zpl","^XA^BCN^FDN11REF1234^FS^XZ","DHL",tracking);
      const label = (await get()).json.data;
      assert.equal(label.dhlReference, "N11REF1234");
      assert.equal(label.trackingNumber, tracking);
      assert.equal((await get("cargo-query")).json.data.steps.at(-1).ok,true);
      assert.equal(calls.filter(path => path.includes("/getshipmentByShipmentId/")).length,2);
      shipment = { ...shipment, shipmentId: "104000000002" };
      assert.equal((await get()).status,409);
      shipment = { shipmentId: tracking, referenceId: "N11REF123" };
      assert.equal((await get()).status,409);
      sqlite.prepare("UPDATE orders_label_cache SET dhl_reference=? WHERE package_key=?").run("N11REF1234",key);
      assert.equal((await get()).json.data.dhlReference,"N11REF1234");
      shipment = { shipmentId: tracking, referenceId: "N11REF1234" };
      const refresh = () => callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?refresh=1&packageKey=" + encodeURIComponent(key) });
      assert.equal((await refresh()).json.data.dhlReference,"N11REF1234");
      sqlite.prepare("DELETE FROM orders_label_cache WHERE package_key=?").run(key);
      assert.equal((await refresh()).status,409);
      assert.equal(calls.some(path => /createOrder|createbarcode/i.test(path)),false);
    });
  } finally { sqlite.close(); }
});

await SUITE.test("24. N11 DHL: getshipment/{referenceId} ve secondaryTrackingNumber ile salt-okunur dogrulama", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, { id: "n11-ref-shop", tenantId: tenant, provider: "n11", label: "N11 Ref", credentials: { appKey: "k", appSecret: "s" } });
    await seedChannel(d1, { id: "n11-ref-dhl", tenantId: tenant, provider: "dhl_mng", label: "DHL",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" } });

    const senderCodeA = "105000000011";
    const senderCodeB = "105000000022";
    const secondaryShipB = "905000000022";
    const senderCodeC = "105000000033";

    const rows = [
      {
        id: "113000000000011",
        orderNumber: "284000000011",
        shipmentPackageStatus: "Shipped",
        cargoProviderName: "DHL",
        cargoSenderNumber: senderCodeA,
        lastModifiedDate: Date.now(),
        totalAmount: 10,
        shippingAddress: { fullName: "Test A", city: "Istanbul", address: "Test Adres A" },
        lines: [{ productName: "Test A", quantity: 1 }],
      },
      {
        id: "113000000000022",
        orderNumber: "284000000022",
        shipmentPackageStatus: "Shipped",
        cargoProviderName: "DHL",
        cargoSenderNumber: senderCodeB,
        cargoTrackingNumber: secondaryShipB,
        lastModifiedDate: Date.now(),
        totalAmount: 10,
        shippingAddress: { fullName: "Test B", city: "Istanbul", address: "Test Adres B" },
        lines: [{ productName: "Test B", quantity: 1 }],
      },
      {
        id: "113000000000033",
        orderNumber: "284000000033",
        shipmentPackageStatus: "Shipped",
        cargoProviderName: "DHL",
        cargoSenderNumber: senderCodeC,
        lastModifiedDate: Date.now(),
        totalAmount: 10,
        shippingAddress: { fullName: "Test C", city: "Istanbul", address: "Test Adres C" },
        lines: [{ productName: "Test C", quantity: 1 }],
      },
    ];

    const calls = [];
    await withOfflineFetch(async (input) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/shipmentPackages")) {
        return Response.json({ content: url.searchParams.get("status") === "Picking" ? rows : [], totalPages: 1 });
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      calls.push(url.pathname);

      // Case A: getorder & getshipmentByShipmentId return 404, getshipment/{referenceId} succeeds
      if (url.pathname.endsWith("/getshipment/" + senderCodeA)) {
        return Response.json([{
          shipment: { shipmentId: "905000000011", referenceId: senderCodeA },
          shipmentPieceList: [{ barcode: "SYNPIECE24011" }],
        }]);
      }

      // Case B: getshipmentByShipmentId/{senderCodeB} & getshipment/{senderCodeB} return 404,
      //         getshipmentByShipmentId/{secondaryShipB} succeeds
      if (url.pathname.endsWith("/getshipmentByShipmentId/" + secondaryShipB)) {
        return Response.json([{
          shipment: { shipmentId: secondaryShipB, referenceId: senderCodeB },
          shipmentPieceList: [{ barcode: "SYNPIECE24022" }],
        }]);
      }

      // Case C & all other queries return 404
      return Response.json({}, { status: 404 });
    }, async () => {
      const report = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      assert.equal(report.status, 200);
      const keyOf = (pkgId) => report.json.data.rows.find((r) => r.shipmentPackageId === pkgId).packageKey;
      const keyA = keyOf("113000000000011");
      const keyB = keyOf("113000000000022");
      const keyC = keyOf("113000000000033");

      // Seed cached legacy ZPLs (empty dhl_reference / dhl_piece_barcode) carrying piece barcodes
      const ins = sqlite.prepare(
        "INSERT INTO orders_label_cache (tenant_id,order_code,package_key,source,format,payload,cargo,tracking_number) VALUES (?,?,?,?,?,?,?,?)",
      );
      ins.run(tenant, keyA, keyA, "DHL eCommerce Resmi Barkod (ZPL)", "zpl", "^XA^FO30,80^BCN,80^FDSYNPIECE24011^FS^XZ", "DHL", senderCodeA);
      ins.run(tenant, keyB, keyB, "DHL eCommerce Resmi Barkod (ZPL)", "zpl", "^XA^FO30,80^BCN,80^FDSYNPIECE24022^FS^XZ", "DHL", senderCodeB);
      ins.run(tenant, keyC, keyC, "DHL eCommerce Resmi Barkod (ZPL)", "zpl", "^XA^FO30,80^BCN,80^FDWRONGPIECE999^FS^XZ", "DHL", senderCodeC);

      // (a) Case A: verified via GET /standardqueryapi/getshipment/{referenceId}
      const resA = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(keyA) });
      assert.equal(resA.status, 200, `Case A 200 donmeli, gelen: ${resA.status} ${JSON.stringify(resA.json)}`);
      assert.equal(resA.json.data.dhlReference, senderCodeA);
      assert.equal(resA.json.data.dhlPieceBarcode, "SYNPIECE24011");

      // (b) Case B: verified via secondaryTrackingNumber (cargoTrackingNumber)
      const resB = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(keyB) });
      assert.equal(resB.status, 200, `Case B 200 donmeli, gelen: ${resB.status} ${JSON.stringify(resB.json)}`);
      assert.equal(resB.json.data.dhlReference, senderCodeB);
      assert.equal(resB.json.data.dhlPieceBarcode, "SYNPIECE24022");

      // (c) Case C: unverified shipment MUST stay blocked with 409
      const resC = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(keyC) });
      assert.equal(resC.status, 409);
      assert.equal(resC.json.error.code, "UNVERIFIED_N11_DHL_LABEL");

      // Read-only guarantee: never calls createOrder / createbarcode
      assert.equal(calls.some((p) => /createOrder|createbarcode/i.test(p)), false);
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("25. N11 Shipped DHL: cargoTrackingNumber (kampanya kodu) uzerinden getshipment/getorder ile dogrulama", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, { id: "n11-camp-shop", tenantId: tenant, provider: "n11", label: "N11 Camp", credentials: { appKey: "k", appSecret: "s" } });
    await seedChannel(d1, { id: "n11-camp-dhl", tenantId: tenant, provider: "dhl_mng", label: "DHL",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" } });

    const senderA = "105000000044";
    const campA = "113000000000044";
    const senderB = "105000000055";
    const campB = "113000000000055";
    const dhlShipB = "905000000055";

    const rows = [
      {
        id: campA,
        orderNumber: "284000000044",
        shipmentPackageStatus: "Shipped",
        cargoProviderName: "DHL",
        cargoSenderNumber: senderA,
        cargoTrackingNumber: campA,
        lastModifiedDate: Date.now(),
        totalAmount: 10,
        shippingAddress: { fullName: "Test Camp A", city: "Istanbul", address: "Test Adres A" },
        lines: [{ productName: "Test A", quantity: 1 }],
      },
      {
        id: campB,
        orderNumber: "284000000055",
        shipmentPackageStatus: "Shipped",
        cargoProviderName: "DHL",
        cargoSenderNumber: senderB,
        cargoTrackingNumber: campB,
        lastModifiedDate: Date.now(),
        totalAmount: 10,
        shippingAddress: { fullName: "Test Camp B", city: "Istanbul", address: "Test Adres B" },
        lines: [{ productName: "Test B", quantity: 1 }],
      },
    ];

    const calls = [];
    await withOfflineFetch(async (input) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/shipmentPackages")) {
        return Response.json({ content: url.searchParams.get("status") === "Picking" ? rows : [], totalPages: 1 });
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      calls.push(url.pathname);

      // Case A: only GET /standardqueryapi/getshipment/{cargoTrackingNumber} returns 200
      if (url.pathname.endsWith("/getshipment/" + campA)) {
        return Response.json([{
          shipment: { shipmentId: "905000000044", referenceId: campA },
          shipmentPieceList: [{ barcode: "SYNPIECE25044" }],
        }]);
      }

      // Case B: only GET /standardqueryapi/getorder/{cargoTrackingNumber} returns 200
      if (url.pathname.endsWith("/getorder/" + campB)) {
        return Response.json([{
          order: { referenceId: campB, shipmentId: dhlShipB },
          orderPieceList: [{ barcode: campB }],
        }]);
      }

      return Response.json({}, { status: 404 });
    }, async () => {
      const report = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      assert.equal(report.status, 200);
      const keyOf = (pkgId) => report.json.data.rows.find((r) => r.shipmentPackageId === pkgId).packageKey;
      const keyA = keyOf(campA);
      const keyB = keyOf(campB);

      const ins = sqlite.prepare(
        "INSERT INTO orders_label_cache (tenant_id,order_code,package_key,source,format,payload,cargo,tracking_number,dhl_reference) VALUES (?,?,?,?,?,?,?,?,?)",
      );
      ins.run(tenant, keyA, keyA, "DHL eCommerce Resmi Barkod (ZPL)", "zpl", "^XA^FO30,80^BCN,80^FDSYNPIECE25044^FS^XZ", "DHL", senderA, "");
      ins.run(tenant, keyB, keyB, "DHL eCommerce Resmi Barkod (ZPL)", "zpl", `^XA^FO30,80^BCN,80^FD${campB}^FS^XZ`, "DHL", dhlShipB, campB);

      // Case A: cargo-label and cargo-query succeed via getshipment/{cargoTrackingNumber}
      const resA = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(keyA) });
      assert.equal(resA.status, 200, `Case A 200 donmeli, gelen: ${resA.status} ${JSON.stringify(resA.json)}`);
      assert.equal(resA.json.data.dhlReference, campA);
      assert.equal(resA.json.data.dhlPieceBarcode, "SYNPIECE25044");

      const qA = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-query?packageKey=" + encodeURIComponent(keyA) });
      assert.equal(qA.status, 200);
      assert.equal(qA.json.data.steps.some((s) => s.url.endsWith("/getshipment/" + campA) && s.ok), true);

      // Case B: cached label with DHL shipmentId + storedRef===campB succeeds on both normal and refresh=1 via getorder/{campB}
      const resB = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(keyB) });
      assert.equal(resB.status, 200, `Case B 200 donmeli, gelen: ${resB.status} ${JSON.stringify(resB.json)}`);
      assert.equal(resB.json.data.dhlReference, campB);

      const resBRefresh = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?refresh=1&packageKey=" + encodeURIComponent(keyB) });
      assert.equal(resBRefresh.status, 200, `Case B refresh 200 donmeli, gelen: ${resBRefresh.status} ${JSON.stringify(resBRefresh.json)}`);
      assert.equal(resBRefresh.json.data.dhlReference, campB);

      // Wrong ZPL barcode on Case A must still block with 409
      sqlite.prepare("UPDATE orders_label_cache SET payload=? WHERE package_key=?")
        .run("^XA^FO30,80^BCN,80^FDWRONGZPL999^FS^XZ", keyA);
      const resAWrong = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(keyA) });
      assert.equal(resAWrong.status, 409);
      assert.equal(resAWrong.json.error.code, "UNVERIFIED_N11_DHL_LABEL");

      // Never calls createOrder / createbarcode
      assert.equal(calls.some((p) => /createOrder|createbarcode/i.test(p)), false);
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("26. N11 Shipped DHL: 15 haneli Code128 (>6) ZPL ve getorder->shipmentId parca barkodu dogrulamasi", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, { id: "n11-c128-shop", tenantId: tenant, provider: "n11", label: "N11 C128", credentials: { appKey: "k", appSecret: "s" } });
    await seedChannel(d1, { id: "n11-c128-dhl", tenantId: tenant, provider: "dhl_mng", label: "DHL",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" } });

    const senderA = "105000000066";
    const campA = "113000000000066"; // 15-digit odd-length N11 campaign code
    const senderB = "105000000077";
    const campB = "113000000000077";
    const realShipB = "905000000077";

    const rows = [
      {
        id: campA,
        orderNumber: "284000000066",
        shipmentPackageStatus: "Shipped",
        cargoProviderName: "DHL",
        cargoSenderNumber: senderA,
        cargoTrackingNumber: campA,
        lastModifiedDate: Date.now(),
        totalAmount: 10,
        shippingAddress: { fullName: "Test C128 A", city: "Istanbul", address: "Test Adres A" },
        lines: [{ productName: "Test A", quantity: 1 }],
      },
      {
        id: campB,
        orderNumber: "284000000077",
        shipmentPackageStatus: "Shipped",
        cargoProviderName: "DHL",
        cargoSenderNumber: senderB,
        cargoTrackingNumber: campB,
        lastModifiedDate: Date.now(),
        totalAmount: 10,
        shippingAddress: { fullName: "Test C128 B", city: "Istanbul", address: "Test Adres B" },
        lines: [{ productName: "Test B", quantity: 1 }],
      },
    ];

    const calls = [];
    await withOfflineFetch(async (input) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/shipmentPackages")) {
        return Response.json({ content: url.searchParams.get("status") === "Picking" ? rows : [], totalPages: 1 });
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      calls.push(url.pathname);

      if (url.pathname.endsWith("/getorder/" + campA)) {
        return Response.json([{
          order: { referenceId: campA },
          orderPieceList: [{ barcode: campA }],
        }]);
      }
      if (url.pathname.endsWith("/getorder/" + campB)) {
        return Response.json([{
          order: { referenceId: campB, shipmentId: realShipB },
          orderPieceList: [{ barcode: campB }],
        }]);
      }
      if (url.pathname.endsWith("/getshipmentByShipmentId/" + realShipB)) {
        return Response.json([{
          shipment: { shipmentId: realShipB, referenceId: campB },
          shipmentPieceList: [{ barcode: "SYNPIECE26077" }],
        }]);
      }
      return Response.json({}, { status: 404 });
    }, async () => {
      const report = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      assert.equal(report.status, 200);
      const keyOf = (pkgId) => report.json.data.rows.find((r) => r.shipmentPackageId === pkgId).packageKey;
      const keyA = keyOf(campA);
      const keyB = keyOf(campB);

      const ins = sqlite.prepare(
        "INSERT INTO orders_label_cache (tenant_id,order_code,package_key,source,format,payload,cargo,tracking_number,dhl_reference) VALUES (?,?,?,?,?,?,?,?,?)",
      );
      // Case A: ZPL encodes 15-digit campA using Zebra Code128 Subset C -> Subset B (>6) switch
      ins.run(tenant, keyA, keyA, "DHL eCommerce Resmi Barkod (ZPL)", "zpl", "^XA^FO30,80^BCN,80,N,N,N^FD>;11300000000006>66^FS^XZ", "DHL", senderA, "");
      // Case B: ZPL encodes DHL piece barcode resolved via getorder -> shipmentId -> getshipmentByShipmentId
      ins.run(tenant, keyB, keyB, "DHL eCommerce Resmi Barkod (ZPL)", "zpl", "^XA^FO30,80^BCN,80,N,N,N^FDSYNPIECE26077^FS^XZ", "DHL", senderB, "");

      const resA = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(keyA) });
      assert.equal(resA.status, 200, `Case A (Code128 >6) 200 donmeli, gelen: ${resA.status} ${JSON.stringify(resA.json)}`);
      assert.equal(resA.json.data.dhlReference, campA);

      const resB = await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-label?packageKey=" + encodeURIComponent(keyB) });
      assert.equal(resB.status, 200, `Case B (getorder->shipmentId piece) 200 donmeli, gelen: ${resB.status} ${JSON.stringify(resB.json)}`);
      assert.equal(resB.json.data.dhlReference, campB);
      assert.equal(resB.json.data.dhlPieceBarcode, "SYNPIECE26077");

      assert.equal(calls.some((p) => /createOrder|createbarcode/i.test(p)), false);
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("27. [Bulgu #4] Salt-okunur kargo sorgusu ve DB/kapali ayar durumlarinda N11 siparisi asla onaylanmaz; yetkili onay hafta ici calisir, hafta sonu calismaz", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, { id: "n11-ro-shop", tenantId: tenant, provider: "n11", label: "N11 RO", credentials: { appKey: "k", appSecret: "s" } });
    await seedChannel(d1, { id: "ty-ro-shop", tenantId: tenant, provider: "trendyol", label: "TY RO", credentials: { supplierId: "9001", apiKey: "k", apiSecret: "s" } });

    const createdN11Pkg = {
      id: "114000000000001",
      orderNumber: "285000000001",
      shipmentPackageStatus: "Created",
      cargoProviderName: "DHL",
      cargoTrackingNumber: "114000000000001",
      lastModifiedDate: Date.now(),
      totalAmount: 100,
      shippingAddress: { fullName: "Test RO", city: "Istanbul", address: "Test" },
      lines: [{ orderLineId: 990001, productName: "Test Urun", quantity: 1 }],
    };

    const tyPkg = pkg(1, { cargoProviderName: "Trendyol Express", trackingNumber: "TRK-TY-RO-1" });

    let n11UpdatePutCalls = 0;
    let n11ListCalls = 0;

    await withOfflineFetch(async (input, init) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/rest/order/v1/update") && (init?.method || "GET").toUpperCase() === "PUT") {
        n11UpdatePutCalls += 1;
        return Response.json({ content: [{ lineId: 990001, status: "SUCCESS" }] });
      }
      if (url.pathname.includes("/rest/delivery/v1/shipmentPackages")) {
        n11ListCalls += 1;
        const st = url.searchParams.get("status");
        return Response.json({ content: st === "Created" ? [createdN11Pkg] : [], totalPages: 1 });
      }
      if (url.pathname.endsWith("/orders")) {
        const st = url.searchParams.get("status");
        return Response.json({ content: st && st.includes("Created") ? [tyPkg] : [] });
      }
      return Response.json({});
    }, async () => {
      // (1) Cold cache + NO setting row + GET /internal/cargo-query on N11 package -> ZERO PUT calls!
      n11UpdatePutCalls = 0;
      const qN11 = await callOrdersHub(d1, {
        pathAndQuery: "/internal/cargo-query?order=N11-285000000001&channelId=n11-ro-shop",
      });
      assert.equal(qN11.status, 200);
      assert.equal(n11UpdatePutCalls, 0, "Salt-okunur /internal/cargo-query N11 siparisini asla onaylamamali (PUT=0)");

      // (2) GET /internal/cargo-query for ANOTHER channel (Trendyol) -> ZERO N11 PUT calls and must NOT even scan N11!
      n11UpdatePutCalls = 0;
      n11ListCalls = 0;
      const qTy = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-query?order=TY-${order}&channelId=ty-ro-shop`,
      });
      assert.equal(qTy.status, 200);
      assert.equal(n11UpdatePutCalls, 0, "Baska kanal kargo sorgusu N11 siparisini onaylamamali");
      assert.equal(n11ListCalls, 0, "Kanal kimligi belli kargo sorgusu ilgisiz N11 kanalini taramamali");

      // (3) Missing package on /internal/cargo-query -> 404 and ZERO PUT calls
      n11UpdatePutCalls = 0;
      const qMissing = await callOrdersHub(d1, {
        pathAndQuery: "/internal/cargo-query?order=N11-999999999999",
      });
      assert.equal(qMissing.status, 404);
      assert.equal(n11UpdatePutCalls, 0, "Eksik paket sorgusu N11 siparisini onaylamamali");

      // (4) Setting explicitly disabled -> operational /internal/report?tab=pending MUST NOT PUT
      await d1
        .prepare(`INSERT OR REPLACE INTO orders_hub_settings (tenant_id, setting_key, setting_value) VALUES (?, 'n11_auto_approve_weekdays', '0')`)
        .bind(tenant)
        .run();
      n11UpdatePutCalls = 0;
      await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      assert.equal(n11UpdatePutCalls, 0, "Otomatik onay kapaliyken PUT atilmamali");

      // (5) DB error while reading orders_hub_settings -> FAIL-CLOSED (ZERO PUT calls!)
      await d1.prepare(`DELETE FROM orders_hub_settings WHERE tenant_id = ?`).bind(tenant).run();
      n11UpdatePutCalls = 0;
      const failingDb = {
        ...d1,
        prepare(sql) {
          if (String(sql).includes("orders_hub_settings") && String(sql).trim().toUpperCase().startsWith("SELECT")) {
            return {
              bind() {
                return {
                  async first() { throw new Error("Simulated D1 read failure"); },
                  async all() { throw new Error("Simulated D1 read failure"); },
                };
              },
            };
          }
          return d1.prepare(sql);
        },
      };
      await callOrdersHub(failingDb, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      assert.equal(n11UpdatePutCalls, 0, "Ayar okuma DB hatasinda fail-closed olmali ve PUT atilmamali");

      // (6) Authorized normal approval on weekday (even right after read-only cargo-query cached the channel!) -> approves on weekday, skips on weekend
      await d1
        .prepare(`INSERT OR REPLACE INTO orders_hub_settings (tenant_id, setting_key, setting_value) VALUES (?, 'n11_auto_approve_weekdays', '1')`)
        .bind(tenant)
        .run();
      n11UpdatePutCalls = 0;
      await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-query?order=N11-285000000001&channelId=n11-ro-shop" });
      assert.equal(n11UpdatePutCalls, 0, "Read-only sorgu PUT atmamali");

      const weekdayMs = Date.parse("2026-12-29T10:00:00+03:00"); // Tuesday
      const weekendMs = Date.parse("2026-12-27T10:00:00+03:00"); // Sunday
      const chCfg = {
        id: "n11-ro-shop",
        tenantId: tenant,
        provider: "n11",
        label: "N11 RO",
        codePrefix: "N11-",
        badgeColor: "#7c3aed",
        isEnabled: true,
        credentials: { appKey: "k", appSecret: "s" },
      };

      n11UpdatePutCalls = 0;
      await mod.fetchOrdersForChannel(chCfg, {
        tenantId: tenant,
        autoApproveN11Weekdays: true,
        nowMs: weekendMs,
        forceRefresh: true,
      });
      assert.equal(n11UpdatePutCalls, 0, "Hafta sonu otomatik onay calismamali");

      n11UpdatePutCalls = 0;
      await mod.fetchOrdersForChannel(chCfg, {
        tenantId: tenant,
        autoApproveN11Weekdays: true,
        nowMs: weekdayMs,
        forceRefresh: false,
      });
      assert.equal(n11UpdatePutCalls, 1, "Yetkili hafta ici onay read-only onbellekle cakismadan calismali");
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("28. DHL barkod penceresinde API'den Yenile (refresh=1) siparis listesi yenilenmeden guncel takip no ve barkodu alir", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    mod.ordersCache.invalidateOrdersCaches();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "ty-dhl-refresh",
      tenantId: tenant,
      provider: "trendyol",
      label: "TY DHL Refresh",
      credentials: { supplierId: "778899", apiKey: "k", apiSecret: "s" },
    });
    await seedChannel(d1, {
      id: "dhl-refresh-carrier",
      tenantId: tenant,
      provider: "dhl_mng",
      label: "DHL",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" },
    });

    const pkgId = "777001122";
    const orderNo = "9988776655";
    let currentTracking = "TRK-OLD-111";
    let channelFetchCalls = 0;

    await withOfflineFetch(async (input) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/orders")) {
        const st = url.searchParams.get("status");
        if (st && st.includes("Created")) {
          channelFetchCalls += 1;
          return Response.json({
            content: [
              {
                id: pkgId,
                shipmentPackageId: pkgId,
                orderNumber: orderNo,
                status: "Created",
                orderDate: Date.now(),
                totalPrice: 120,
                cargoProviderName: "DHL eCommerce",
                cargoTrackingNumber: currentTracking,
                customerFirstName: "Test",
                customerLastName: "Alici",
                shipmentAddress: { fullName: "Test Alici", city: "Istanbul", fullAddress: "Test Adres" },
                lines: [{ productName: "Test Urun", quantity: 1 }],
              },
            ],
          });
        }
        return Response.json({ content: [] });
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      if (url.pathname.includes("/createOrder")) return Response.json({});
      if (url.pathname.includes("/createbarcode")) {
        const piece = currentTracking === "TRK-NEW-222" ? "PIECE-NEW-222" : "PIECE-OLD-111";
        return Response.json({
          referenceId: currentTracking,
          shipmentId: currentTracking === "TRK-NEW-222" ? "SHP-NEW-222" : "SHP-OLD-111",
          barcodes: [{ pieceNumber: 1, value: `^XA^FO30,80^BCN,80^FD${piece}^FS^XZ`, barcode: piece }],
        });
      }
      if (url.pathname.includes("/getshipment")) return Response.json([], { status: 404 });
      return Response.json({}, { status: 404 });
    }, async () => {
      // 1) Initial cargo-label warms both channel cache and label cache with TRK-OLD-111
      const r1 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent(`TY-${orderNo}`)}&channelId=ty-dhl-refresh&shipmentPackageId=${encodeURIComponent(pkgId)}`,
      });
      assert.equal(r1.status, 200);
      const pkgKey = r1.json.data.packageKey;
      assert.ok(pkgKey, "packageKey donmeli");
      assert.equal(r1.json.data.trackingNumber, "SHP-OLD-111");
      assert.equal(r1.json.data.dhlReference, "TRK-OLD-111");
      assert.equal(r1.json.data.dhlPieceBarcode, "PIECE-OLD-111");
      assert.equal(channelFetchCalls, 1);

      // 2) Upstream tracking number changes WITHOUT refreshing /internal/report
      currentTracking = "TRK-NEW-222";

      // 3) Clicking "API'den Yenile" (/internal/cargo-label?refresh=1) must forceRefresh the order channel and fetch new barcode
      const r2 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}&refresh=1`,
      });
      assert.equal(r2.status, 200);
      assert.equal(channelFetchCalls, 2, "refresh=1 ilgili siparis kanalini forceRefresh ile yenilemeli");
      assert.equal(r2.json.data.trackingNumber, "SHP-NEW-222", "Guncel DHL gonderi numarasi donmeli");
      assert.equal(r2.json.data.dhlReference, "TRK-NEW-222", "Guncel DHL referans/takip numarasi donmeli");
      assert.equal(r2.json.data.dhlPieceBarcode, "PIECE-NEW-222", "Yeni parca barkodu donmeli");
      assert.equal(String(r2.json.data.zpl || "").includes("PIECE-NEW-222"), true, "Yeni ZPL barkodu donmeli");
      assert.equal(String(r2.json.data.zpl || "").includes("PIECE-OLD-111"), false, "Eski ZPL barkodu donmemeli");

      // 4) Subsequent normal read uses updated cache consistently
      const r3 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}`,
      });
      assert.equal(r3.status, 200);
      assert.equal(r3.json.data.trackingNumber, "SHP-NEW-222");
      assert.equal(r3.json.data.dhlReference, "TRK-NEW-222");
      assert.equal(r3.json.data.dhlPieceBarcode, "PIECE-NEW-222");
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("29. N11 otomatik onay ayari yoksa veya gecersizse varsayilan kapali kalir, salt-okunur sorgular asla onaylamaz", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    mod.ordersCache.invalidateOrdersCaches();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "n11-default-off",
      tenantId: tenant,
      provider: "n11",
      label: "N11 Default Off",
      credentials: { appKey: "k", appSecret: "s" },
    });

    const createdN11Pkg = {
      id: "990011223344",
      orderNumber: "286000000001",
      shipmentPackageStatus: "Created",
      cargoProviderName: "DHL",
      cargoSenderNumber: "106000000001",
      lastModifiedDate: Date.now(),
      totalAmount: 95,
      shippingAddress: { fullName: "Test Alici", city: "Istanbul", address: "Test Adres" },
      lines: [{ orderLineId: 770001, productName: "Test Urun", quantity: 1 }],
    };

    let n11PutCalls = 0;

    await withOfflineFetch(async (input, init) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/rest/order/v1/update") && (init?.method || "GET").toUpperCase() === "PUT") {
        n11PutCalls += 1;
        return Response.json({ content: [{ lineId: 770001, status: "SUCCESS" }] });
      }
      if (url.pathname.includes("/rest/delivery/v1/shipmentPackages")) {
        const st = url.searchParams.get("status");
        return Response.json({ content: st === "Created" ? [createdN11Pkg] : [], totalPages: 1 });
      }
      return Response.json({});
    }, async () => {
      // (1) Missing setting row -> default OFF
      await d1.prepare(`DELETE FROM orders_hub_settings WHERE tenant_id = ?`).bind(tenant).run();
      const sMissing = await callOrdersHub(d1, { pathAndQuery: "/internal/settings/n11-auto-approve" });
      assert.equal(sMissing.status, 200);
      assert.equal(sMissing.json.data.enabled, false, "Ayar satiri yokken varsayilan kapali (false) olmali");

      n11PutCalls = 0;
      await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      assert.equal(n11PutCalls, 0, "Ayar satiri yokken /internal/report?tab=pending N11 siparisini onaylamamali");

      // (2) Invalid setting values -> default OFF
      for (const badVal of ["", "yes", "invalid", "2", "on"]) {
        await d1
          .prepare(`INSERT OR REPLACE INTO orders_hub_settings (tenant_id, setting_key, setting_value) VALUES (?, 'n11_auto_approve_weekdays', ?)`)
          .bind(tenant, badVal)
          .run();
        const sBad = await callOrdersHub(d1, { pathAndQuery: "/internal/settings/n11-auto-approve" });
        assert.equal(sBad.json.data.enabled, false, `Gecersiz ayar degeri ('${badVal}') kapali (false) sayilmali`);
        n11PutCalls = 0;
        await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
        assert.equal(n11PutCalls, 0, `Gecersiz ayar degeri ('${badVal}') ile PUT atilmamali`);
      }

      // (3) Explicitly enabled ('1') -> read-only endpoints still NEVER approve, weekday authorized flow approves
      await d1
        .prepare(`INSERT OR REPLACE INTO orders_hub_settings (tenant_id, setting_key, setting_value) VALUES (?, 'n11_auto_approve_weekdays', '1')`)
        .bind(tenant)
        .run();
      const sEnabled = await callOrdersHub(d1, { pathAndQuery: "/internal/settings/n11-auto-approve" });
      assert.equal(sEnabled.json.data.enabled, true, "Acikca '1' ayarlandiginda enabled=true olmali");

      n11PutCalls = 0;
      await callOrdersHub(d1, { pathAndQuery: "/internal/cargo-query?order=N11-286000000001&channelId=n11-default-off" });
      assert.equal(n11PutCalls, 0, "Ayar acikken bile salt-okunur /internal/cargo-query PUT atmamali");
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("30. Hepsiburada + DHL eCommerce resmi ZPL etiketi, salt-okunur kontrol, onbellek/tik ve HepsiJet korunumu", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    mod.ordersCache.invalidateOrdersCaches();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "hb-dhl-shop",
      tenantId: tenant,
      provider: "hepsiburada",
      label: "HB DHL Shop",
      credentials: { merchantId: "hb-merch-1", username: "u", password: "p", userAgent: "test-agent" },
    });
    await seedChannel(d1, {
      id: "dhl-carrier-hb",
      tenantId: tenant,
      provider: "dhl_mng",
      label: "DHL eCommerce",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" },
    });

    const hbPackages = [
      {
        ...makeHepsiburadaRawPackage({
          packageNumber: "55660001",
          orderNumber: "4800000001",
          barcode: "6270000001111",
        }),
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({
          packageNumber: "55660002",
          orderNumber: "4800000002",
          barcode: "6270000002222",
        }),
        cargoCompany: "MNG Kargo",
      },
      {
        ...makeHepsiburadaRawPackage({
          packageNumber: "",
          orderNumber: "4800000003",
          barcode: "",
        }),
        id: "4800000003",
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({
          packageNumber: "55660004",
          orderNumber: "4800000004",
          barcode: "HJ4800000004",
        }),
        cargoCompany: "HepsiJet",
      },
    ];

    const dhlCalls = [];
    const createOrderBodies = [];
    let hbMutualLabelCalls = [];

    const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    await withOfflineFetch(async (input, init) => {
      const url = new URL(input);
      if (url.pathname.includes("/packages/merchantid/") && url.pathname.endsWith("/labels")) {
        hbMutualLabelCalls.push(`${url.pathname}${url.search}`);
        if (url.pathname.includes("/packagenumber/55660004/")) {
          return new Response(Buffer.from(tinyPngB64, "base64"), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return Response.json({ message: "Cargo company does not provide mutual barcodes." }, { status: 400 });
      }
      if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
        if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) {
          return Response.json([]);
        }
        return Response.json(hbPackages);
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      if (url.pathname.includes("/standardqueryapi/getorder/")) {
        const ref = url.pathname.split("/").pop();
        dhlCalls.push(`getorder:${ref}`);
        if (ref === "6270000001111") {
          return Response.json({
            order: {
              referenceId: "6270000001111",
              isTransformedToShipment: 0,
            },
          });
        }
        if (ref === "6270000002222") {
          return Response.json({
            order: {
              referenceId: "6270000002222",
              isTransformedToShipment: 1,
              shipmentId: "99002222",
            },
          });
        }
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardqueryapi/getshipment/")) {
        const ref = url.pathname.split("/").pop();
        dhlCalls.push(`getshipment:${ref}`);
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardcmdapi/createOrder")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        dhlCalls.push(`createOrder:${body?.order?.referenceId || ""}`);
        createOrderBodies.push(body);
        return Response.json({});
      }
      if (url.pathname.includes("/barcodecmdapi/createbarcode")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        dhlCalls.push(`createbarcode:${body?.referenceId || ""}`);
        return Response.json({
          referenceId: body?.referenceId || "6270000001111",
          shipmentId: "SHP-HB-1111",
          barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDHBPIECE1111^FS^XZ", barcode: "HBPIECE1111" }],
        });
      }
      return Response.json({}, { status: 404 });
    }, async () => {
      // (1) Hepsiburada + DHL eCommerce -> skips HB mutual API, checks read-only first, fetches official DHL ZPL
      const r1 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4800000001")}&channelId=hb-dhl-shop&shipmentPackageId=55660001`,
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.data.official, true, "HB+DHL resmi ZPL donmeli");
      assert.equal(r1.json.data.format, "zpl");
      assert.equal(r1.json.data.dhlReference, "6270000001111");
      assert.equal(r1.json.data.dhlPieceBarcode, "HBPIECE1111");
      assert.equal(r1.json.data.trackingNumber, "SHP-HB-1111");
      assert.equal(String(r1.json.data.zpl || "").includes("HBPIECE1111"), true);
      assert.equal(hbMutualLabelCalls.length, 0, "HB+DHL icin Hepsiburada ortak barkod API'si cagrilmamali");
      assert.deepEqual(
        dhlCalls,
        [
          "getorder:6270000001111",
          "createbarcode:6270000001111",
        ],
        "Dogrulanmis mevcut DHL siparisinde mukerrer createOrder cagrilmadan createbarcode calismali"
      );
      assert.equal(createOrderBodies.length, 0, "Dogrulanmamis pazaryeri koduyla yeni createOrder acilmamali");

      // (1b) Cache hit on 2nd request (0 extra DHL calls) + green print tick preserved
      const callCountAfterFirst = dhlCalls.length;
      const r1Cached = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(r1.json.data.packageKey)}`,
      });
      assert.equal(r1Cached.status, 200);
      assert.equal(r1Cached.json.data.official, true);
      assert.equal(r1Cached.json.data.dhlPieceBarcode, "HBPIECE1111");
      assert.equal(dhlCalls.length, callCountAfterFirst, "Ikinci istekte onbellekten donmeli, ek DHL cagrisi olmamali");

      const markPrinted = await callOrdersHub(d1, {
        method: "POST",
        pathAndQuery: "/internal/cargo-label/mark-printed",
        body: {
          orderCode: "HB-4800000001",
          packageKey: r1.json.data.packageKey,
          channelId: "hb-dhl-shop",
          rawOrderCode: "4800000001",
          shipmentPackageId: "55660001",
          trackingNumber: r1.json.data.trackingNumber,
        },
      });
      assert.equal(markPrinted.status, 200);
      const reportAfterPrint = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending" });
      const printedRow = (reportAfterPrint.json?.data?.rows || []).find(
        (o) => o.packageKey === r1.json.data.packageKey
      );
      assert.ok(printedRow, "Yazdirilan HB+DHL paketi raporda bulunmali");
      assert.equal(printedRow.labelPrinted, true, "Yesil yazdirma tiki (labelPrinted) korunmali");

      // (2) Hepsiburada + MNG already transformed to shipment -> NO duplicate createOrder/createbarcode, clear note
      const callsBeforeExisting = dhlCalls.length;
      const r2 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4800000002")}&channelId=hb-dhl-shop&shipmentPackageId=55660002`,
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.json.data.official, false, "Mevcut gonderi varken mukerrer etiket olusturulmamali");
      assert.equal(String(r2.json.data.note || "").includes("99002222"), true, "Aciklayici not mevcut gonderi numarasini icermeli");
      assert.deepEqual(
        dhlCalls.slice(callsBeforeExisting),
        ["getorder:6270000002222"],
        "Mevcut gonderi bulundugunda createOrder/createbarcode cagrilmamali"
      );

      // (3) Hepsiburada + DHL without verified package barcode/packageNumber -> NO createOrder, clear note
      const callsBeforeMissingRef = dhlCalls.length;
      const r3 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4800000003")}&channelId=hb-dhl-shop&shipmentPackageId=4800000003`,
      });
      assert.equal(r3.status, 200);
      assert.equal(r3.json.data.official, false, "Dogrulanmis paket referansi yoksa DHL gonderisi olusturulmamali");
      assert.equal(dhlCalls.length, callsBeforeMissingRef, "Referans yokken hicbir DHL cagrisi yapilmamali");
      assert.equal(String(r3.json.data.note || "").toLowerCase().includes("referans"), true, "Eksik referans nedeni acikca gosterilmeli");

      // (4) Hepsiburada + HepsiJet -> still uses Hepsiburada mutual barcode API (PNG)
      const r4 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4800000004")}&channelId=hb-dhl-shop&shipmentPackageId=55660004`,
      });
      assert.equal(r4.status, 200);
      assert.equal(r4.json.data.official, true, "Hepsiburada HepsiJet resmi ortak barkod bozulmamali");
      assert.equal(r4.json.data.format, "png");
      assert.equal(hbMutualLabelCalls.some((p) => p.includes("/packagenumber/55660004/labels")), true);
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("31. Hepsiburada + DHL getorder/getshipment referans uyusmazligi veya dogrulanamayan yanitta createOrder/createbarcode cagrilmaz", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    mod.ordersCache.invalidateOrdersCaches();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "hb-dhl-mismatch-shop",
      tenantId: tenant,
      provider: "hepsiburada",
      label: "HB DHL Mismatch",
      credentials: { merchantId: "hb-merch-m", username: "u", password: "p", userAgent: "test-agent" },
    });
    await seedChannel(d1, {
      id: "dhl-carrier-mismatch",
      tenantId: tenant,
      provider: "dhl_mng",
      label: "DHL eCommerce",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" },
    });

    const hbPackages = [
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55770001", orderNumber: "4870000001", barcode: "6270000070001" }),
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55770002", orderNumber: "4870000002", barcode: "6270000070002" }),
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55770003", orderNumber: "4870000003", barcode: "6270000070003" }),
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55770004", orderNumber: "4870000004", barcode: "6270000070004" }),
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55770005", orderNumber: "4870000005", barcode: "6270000070005" }),
        cargoCompany: "DHL eCommerce",
      },
    ];

    const dhlCalls = [];

    await withOfflineFetch(async (input, init) => {
      const url = new URL(input);
      if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
        if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) return Response.json([]);
        return Response.json(hbPackages);
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      if (url.pathname.includes("/standardqueryapi/getorder/")) {
        const ref = url.pathname.split("/").pop();
        dhlCalls.push(`getorder:${ref}`);
        if (ref === "6270000070001") {
          return Response.json({ order: { referenceId: "WRONG_REF_999", isTransformedToShipment: 0 } });
        }
        if (ref === "6270000070002") {
          return Response.json({ order: { isTransformedToShipment: 0 } });
        }
        if (ref === "6270000070005") {
          return Response.json({ order: { referenceId: "6270000070005", isTransformedToShipment: 0 } });
        }
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardqueryapi/getshipment/")) {
        const ref = url.pathname.split("/").pop();
        dhlCalls.push(`getshipment:${ref}`);
        if (ref === "6270000070003") {
          return Response.json([{ shipment: { referenceId: "OTHER_SHIP_888", shipmentId: "SHP888" } }]);
        }
        if (ref === "6270000070004") {
          return Response.json([{ shipment: { shipmentId: "SHP777" } }]);
        }
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardcmdapi/createOrder")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        dhlCalls.push(`createOrder:${body?.order?.referenceId || ""}`);
        return Response.json({});
      }
      if (url.pathname.includes("/barcodecmdapi/createbarcode")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        dhlCalls.push(`createbarcode:${body?.referenceId || ""}`);
        return Response.json({
          referenceId: body?.referenceId || "",
          shipmentId: "SHP-OK-70005",
          barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDHBPIECE70005^FS^XZ", barcode: "HBPIECE70005" }],
        });
      }
      return Response.json({}, { status: 404 });
    }, async () => {
      // (1) getorder returns different referenceId -> stop, 0 createOrder/createbarcode
      let start = dhlCalls.length;
      const r1 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4870000001")}&channelId=hb-dhl-mismatch-shop&shipmentPackageId=55770001`,
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.data.official, false, "Farkli referenceId donen getorder islem durdurmali");
      assert.equal(String(r1.json.data.note || "").includes("WRONG_REF_999"), true, "Hata mesaji donen yanlis referansi gostermeli");
      assert.deepEqual(dhlCalls.slice(start), ["getorder:6270000070001"], "createOrder/createbarcode cagrilmamali");

      // (2) getorder returns 200 with missing referenceId -> stop, 0 createOrder/createbarcode
      start = dhlCalls.length;
      const r2 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4870000002")}&channelId=hb-dhl-mismatch-shop&shipmentPackageId=55770002`,
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.json.data.official, false, "referenceId olmayan getorder yanitinda islem durdurulmali");
      assert.equal(String(r2.json.data.note || "").includes("6270000070002"), true, "Aciklayici hata mesaji bekleneni gostermeli");
      assert.deepEqual(dhlCalls.slice(start), ["getorder:6270000070002"], "createOrder/createbarcode cagrilmamali");

      // (3) getshipment returns 200 with different referenceId -> stop, 0 createOrder/createbarcode
      start = dhlCalls.length;
      const r3 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4870000003")}&channelId=hb-dhl-mismatch-shop&shipmentPackageId=55770003`,
      });
      assert.equal(r3.status, 200);
      assert.equal(r3.json.data.official, false, "Farkli referenceId donen getshipment islem durdurmali");
      assert.equal(String(r3.json.data.note || "").includes("OTHER_SHIP_888"), true, "Hata mesaji donen yanlis referansi gostermeli");
      assert.deepEqual(
        dhlCalls.slice(start),
        ["getorder:6270000070003", "getshipment:6270000070003"],
        "getshipment referans uyusmazliginda createOrder/createbarcode cagrilmamali"
      );

      // (4) getshipment returns 200 with missing referenceId -> stop, 0 createOrder/createbarcode
      start = dhlCalls.length;
      const r4 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4870000004")}&channelId=hb-dhl-mismatch-shop&shipmentPackageId=55770004`,
      });
      assert.equal(r4.status, 200);
      assert.equal(r4.json.data.official, false, "referenceId olmayan getshipment yanitinda islem durdurulmali");
      assert.equal(String(r4.json.data.note || "").includes("6270000070004"), true);
      assert.deepEqual(
        dhlCalls.slice(start),
        ["getorder:6270000070004", "getshipment:6270000070004"],
        "getshipment dogrulanamadiginda createOrder/createbarcode cagrilmamali"
      );

      // (5) getorder returns 200 with exact matching referenceId & isTransformedToShipment=0 -> skips createOrder, calls createbarcode
      start = dhlCalls.length;
      const r5 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4870000005")}&channelId=hb-dhl-mismatch-shop&shipmentPackageId=55770005`,
      });
      assert.equal(r5.status, 200);
      assert.equal(r5.json.data.official, true, "Eslesen ve donusmemis getorder yanitinda yalnizca createbarcode calismali");
      assert.equal(r5.json.data.dhlPieceBarcode, "HBPIECE70005");
      assert.deepEqual(
        dhlCalls.slice(start),
        ["getorder:6270000070005", "createbarcode:6270000070005"],
        "Mevcut sipariste mukerrer createOrder cagrilmadan createbarcode calismali"
      );
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("32. Hepsiburada + DHL eksik kargo barkodunda paket veya siparis no kullanilmaz, gecerli barkodda resmi ZPL alinir", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    mod.ordersCache.invalidateOrdersCaches();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "hb-dhl-ref-shop",
      tenantId: tenant,
      provider: "hepsiburada",
      label: "HB DHL Ref Guard",
      credentials: { merchantId: "hb-merch-r", username: "u", password: "p", userAgent: "test-agent" },
    });
    await seedChannel(d1, {
      id: "dhl-carrier-ref",
      tenantId: tenant,
      provider: "dhl_mng",
      label: "DHL eCommerce",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" },
    });

    const hbPackages = [
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55880001", orderNumber: "4880000001", barcode: "" }),
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55880002", orderNumber: "4880000002", barcode: "55880002" }),
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55880003", orderNumber: "4880000003", barcode: "6270000099998" }),
        cargoCompany: "DHL eCommerce",
      },
      {
        ...makeHepsiburadaRawPackage({ packageNumber: "55880004", orderNumber: "4880000004", barcode: "6270000099999" }),
        cargoCompany: "DHL eCommerce",
      },
    ];

    const dhlCalls = [];

    await withOfflineFetch(async (input, init) => {
      const url = new URL(input);
      if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
        if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) return Response.json([]);
        return Response.json(hbPackages);
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      if (url.pathname.includes("/standardqueryapi/getorder/")) {
        const ref = url.pathname.split("/").pop();
        dhlCalls.push(`getorder:${ref}`);
        if (ref === "6270000099999") {
          return Response.json({ order: { referenceId: "6270000099999", isTransformedToShipment: 0 } });
        }
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardqueryapi/getshipment/")) {
        dhlCalls.push(`getshipment:${url.pathname.split("/").pop()}`);
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardcmdapi/createOrder")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        dhlCalls.push(`createOrder:${body?.order?.referenceId || ""}`);
        return Response.json({});
      }
      if (url.pathname.includes("/barcodecmdapi/createbarcode")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        dhlCalls.push(`createbarcode:${body?.referenceId || ""}`);
        return Response.json({
          referenceId: body?.referenceId || "",
          shipmentId: "SHP-HB-99999",
          barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDHBPIECE99999^FS^XZ", barcode: "HBPIECE99999" }],
        });
      }
      return Response.json({}, { status: 404 });
    }, async () => {
      // (1) Missing barcode with present packageNumber -> 0 DHL calls, must NOT fall back to packageNumber or orderNumber
      const rMissing = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4880000001")}&channelId=hb-dhl-ref-shop&shipmentPackageId=55880001`,
      });
      assert.equal(rMissing.status, 200);
      assert.equal(rMissing.json.data.official, false, "Kargo barkodu eksik pakette DHL gonderisi olusturulmamali");
      assert.equal(dhlCalls.length, 0, "Eksik kargo barkodunda hicbir DHL API cagrisi yapilmamali");
      assert.equal(String(rMissing.json.data.note || "").toLowerCase().includes("referans"), true, "Eksik barkod/referans nedeni acikca gosterilmeli");

      // (2) Barcode identical to packageNumber -> rejected, 0 DHL calls
      const rSameAsPkg = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4880000002")}&channelId=hb-dhl-ref-shop&shipmentPackageId=55880002`,
      });
      assert.equal(rSameAsPkg.status, 200);
      assert.equal(rSameAsPkg.json.data.official, false, "Paket numarasiyla ayni deger dogrulanmis kargo barkodu sayilmamali");
      assert.equal(dhlCalls.length, 0, "Paket numarasi barkod olarak kullanilip DHL cagrisi yapilmamali");

      // (3) Valid barcode but BOTH getorder=404 and getshipment=404 -> MUST NOT call createOrder/createbarcode without verified marketplace agreement
      let start = dhlCalls.length;
      const rDouble404 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4880000003")}&channelId=hb-dhl-ref-shop&shipmentPackageId=55880003`,
      });
      assert.equal(rDouble404.status, 200);
      assert.equal(rDouble404.json.data.official, false, "Iki 404 yanitinda dogrulanmis pazaryeri kodu olmadan yeni gonderi acilmamali");
      assert.equal(String(rDouble404.json.data.note || "").includes("marketPlaceShortCode"), true, "Neden acikca gosterilmeli");
      assert.deepEqual(dhlCalls.slice(start), ["getorder:6270000099998", "getshipment:6270000099998"], "createOrder ve createbarcode cagrilmamali");

      // (4) Valid real cargo barcode with verified existing DHL order -> getorder + createbarcode (0 createOrder) -> official ZPL
      start = dhlCalls.length;
      const rValid = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4880000004")}&channelId=hb-dhl-ref-shop&shipmentPackageId=55880004`,
      });
      assert.equal(rValid.status, 200);
      assert.equal(rValid.json.data.official, true, "Gecerli kargo barkodu ve dogrulanmis DHL kaydiyla resmi ZPL alinmali");
      assert.equal(rValid.json.data.dhlReference, "6270000099999");
      assert.equal(rValid.json.data.dhlPieceBarcode, "HBPIECE99999");
      assert.deepEqual(dhlCalls.slice(start), [
        "getorder:6270000099999",
        "createbarcode:6270000099999",
      ]);
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("33. Hepsiburada + DHL yenileme koruma, takip degisimi, coklu paket, kullanicilar arasi tik ve salt-okunur sorgu", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    mod.ordersCache.invalidateOrdersCaches();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "hb-dhl-lifecycle-shop",
      tenantId: tenant,
      provider: "hepsiburada",
      label: "HB DHL Lifecycle",
      credentials: { merchantId: "hb-merch-l", username: "u", password: "p", userAgent: "test-agent" },
    });
    await seedChannel(d1, {
      id: "dhl-carrier-lifecycle",
      tenantId: tenant,
      provider: "dhl_mng",
      label: "DHL eCommerce",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" },
    });

    let pkg1Barcode = "6270000011111";
    let pkg1Transformed = 0;
    const dhlCalls = [];

    await withOfflineFetch(async (input, init) => {
      const url = new URL(input);
      if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
        if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) return Response.json([]);
        return Response.json([
          {
            ...makeHepsiburadaRawPackage({ packageNumber: "55990001", orderNumber: "4890000001", barcode: pkg1Barcode }),
            cargoCompany: "DHL eCommerce",
          },
          {
            ...makeHepsiburadaRawPackage({ packageNumber: "55990002", orderNumber: "4890000001", barcode: "6270000011112" }),
            cargoCompany: "DHL eCommerce",
          },
        ]);
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      if (url.pathname.includes("/standardqueryapi/getorder/")) {
        const ref = url.pathname.split("/").pop();
        dhlCalls.push(`getorder:${ref}`);
        if (ref === "6270000011111") {
          return Response.json({
            order: {
              referenceId: "6270000011111",
              isTransformedToShipment: pkg1Transformed,
              ...(pkg1Transformed ? { shipmentId: "SHP-LC-11111" } : {}),
            },
          });
        }
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardqueryapi/getshipment/")) {
        dhlCalls.push(`getshipment:${url.pathname.split("/").pop()}`);
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardcmdapi/createOrder")) {
        dhlCalls.push("createOrder");
        return Response.json({});
      }
      if (url.pathname.includes("/barcodecmdapi/createbarcode")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        dhlCalls.push(`createbarcode:${body?.referenceId || ""}`);
        return Response.json({
          referenceId: body?.referenceId || "",
          shipmentId: "SHP-LC-11111",
          barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDHBLCPIECE1^FS^XZ", barcode: "HBLCPIECE1" }],
        });
      }
      return Response.json({}, { status: 404 });
    }, async () => {
      // (1) Initial official ZPL fetch & cache for package 1 (multi-package order under same orderNumber)
      const initialRep = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending&refresh=1" });
      const initRow1 = (initialRep.json?.data?.rows || []).find((r) => r.shipmentPackageId === "55990001");
      assert.ok(initRow1?.packageKey, "Paket 1 raporda bulunmali");
      const r1 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(initRow1.packageKey)}`,
      });
      assert.equal(r1.status, 200, "Paket 1 cargo-label 200 donmeli");
      assert.equal(r1.json.data.official, true);
      assert.equal(r1.json.data.dhlPieceBarcode, "HBLCPIECE1");
      const pkg1Key = r1.json.data.packageKey;

      // (2) Mark printed by user-1, reprint, verify package 2 remains unprinted & user-2 sees shared status
      await callOrdersHub(d1, {
        method: "POST",
        pathAndQuery: "/internal/cargo-label/mark-printed",
        body: {
          orderCode: initRow1.orderCode,
          packageKey: pkg1Key,
          channelId: "hb-dhl-lifecycle-shop",
          rawOrderCode: "4890000001",
          shipmentPackageId: "55990001",
          trackingNumber: r1.json.data.trackingNumber,
        },
      });
      await callOrdersHub(d1, {
        method: "POST",
        pathAndQuery: "/internal/cargo-label/mark-printed",
        body: {
          orderCode: initRow1.orderCode,
          packageKey: pkg1Key,
          channelId: "hb-dhl-lifecycle-shop",
          rawOrderCode: "4890000001",
          shipmentPackageId: "55990001",
          trackingNumber: r1.json.data.trackingNumber,
        },
      });
      const rep = await callOrdersHub(d1, { pathAndQuery: "/internal/report?tab=pending" });
      const row1 = (rep.json?.data?.rows || []).find((r) => r.shipmentPackageId === "55990001");
      const row2 = (rep.json?.data?.rows || []).find((r) => r.shipmentPackageId === "55990002");
      assert.equal(row1?.labelPrinted, true, "Paket 1 yazdirildi olmali");
      assert.equal(row1?.labelPrintCount, 2, "Tekrar yazdirmada sayac artmali");
      assert.equal(row2?.labelPrinted, false, "Ayni siparisteki 2. paket etkilenmemeli");

      const statusByOtherUser = await callOrdersHub(d1, {
        method: "POST",
        pathAndQuery: "/internal/cargo-label/print-status",
        actor: "operator2",
        body: { packageKeys: [pkg1Key, row2.packageKey] },
      });
      assert.equal(statusByOtherUser.status, 200, "print-status 200 donmeli");
      const statusRows = statusByOtherUser.json.data || [];
      const st1 = statusRows.find((s) => s.packageKey === pkg1Key);
      const st2 = statusRows.find((s) => s.packageKey === row2.packageKey);
      assert.equal(Boolean(st1?.printedAt), true, "Farkli kullanici ortak baski durumunu gormeli");
      assert.equal(st1?.printCount, 2);
      assert.equal(st2, undefined, "2. paket yazdirilmadigi icin print-status icinde olmamali");

      // (3) Refresh=1 fails (DHL now reports isTransformedToShipment=1) while tracking unchanged -> verified cached ZPL MUST be preserved
      pkg1Transformed = 1;
      const rRefreshPreserved = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkg1Key)}&refresh=1`,
      });
      assert.equal(rRefreshPreserved.status, 200, "refresh preserved 200 donmeli");
      assert.equal(rRefreshPreserved.json.data.official, true, "Ayni pakette refresh basarisiz olunca dogrulanmis resmi barkod korunmali");
      assert.equal(rRefreshPreserved.json.data.format, "zpl");
      assert.equal(rRefreshPreserved.json.data.dhlPieceBarcode, "HBLCPIECE1");
      assert.equal(String(rRefreshPreserved.json.data.zpl || "").includes("HBLCPIECE1"), true);

      // (4) Tracking number changes upstream & refresh=1 fails (404/404) -> old cached ZPL MUST NOT be reused
      pkg1Barcode = "6270000022222";
      const rRefreshChanged = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkg1Key)}&refresh=1`,
      });
      assert.equal(rRefreshChanged.status, 200, "refresh changed 200 donmeli");
      assert.equal(rRefreshChanged.json.data.official, false, "Takip no degistiginde eski onbellek etiketi kullanilmamali");
      assert.equal(String(rRefreshChanged.json.data.zpl || "").includes("HBLCPIECE1"), false);

      // (5) Read-only /internal/cargo-query NEVER calls createOrder or createbarcode
      const callsBeforeReadOnly = dhlCalls.length;
      await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-query?packageKey=${encodeURIComponent(row2.packageKey)}`,
      });
      const readOnlyCalls = dhlCalls.slice(callsBeforeReadOnly);
      assert.equal(readOnlyCalls.some((c) => c.startsWith("createOrder") || c.startsWith("createbarcode")), false, "Salt-okunur sorgu gonderi olusturmamali");
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("34. API yenilemede gecici hata mevcut resmi barkodu korur, farkli shipmentId veya referenceId eski barkodu engeller", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    mod.ordersCache.invalidateOrdersCaches();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "hb-dhl-refresh-guard",
      tenantId: tenant,
      provider: "hepsiburada",
      label: "HB DHL Refresh Guard",
      credentials: { merchantId: "hb-merch-rg", username: "u", password: "p", userAgent: "test-agent" },
    });
    await seedChannel(d1, {
      id: "dhl-carrier-rg",
      tenantId: tenant,
      provider: "dhl_mng",
      label: "DHL eCommerce",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" },
    });

    let mode = "open";
    let signalStarted, releaseSlow;
    const started = new Promise(resolve => { signalStarted = resolve; });
    const slow = new Promise(resolve => { releaseSlow = resolve; });

    await withOfflineFetch(async (input) => {
      const url = new URL(input);
      if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
        if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) return Response.json([]);
        return Response.json([
          {
            ...makeHepsiburadaRawPackage({ packageNumber: "55340001", orderNumber: "4834000001", barcode: "6270000034001" }),
            cargoCompany: "DHL eCommerce",
          },
        ]);
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      if (url.pathname.includes("/standardqueryapi/getorder/")) {
        if (mode === "open" || mode === "slow" || mode === "recovered") {
          return Response.json({ order: { referenceId: "6270000034001", isTransformedToShipment: 0 } });
        }
        if (mode === "transient_503") {
          return Response.json({ message: "Service Unavailable" }, { status: 503 });
        }
        if (mode === "same_shipment") {
          return Response.json({ order: { referenceId: "6270000034001", isTransformedToShipment: 1, shipmentId: "SHP-OLD-34001" } });
        }
        if (mode === "diff_shipment") {
          return Response.json({ order: { referenceId: "6270000034001", isTransformedToShipment: 1, shipmentId: "SHP-NEW-99999" } });
        }
        if (mode === "diff_ref") {
          return Response.json({ order: { referenceId: "WRONG-REF-34", isTransformedToShipment: 0 } });
        }
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardqueryapi/getshipment/")) {
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/barcodecmdapi/createbarcode")) {
        if (mode === "slow") { signalStarted(); await slow; }
        return Response.json({
          referenceId: "6270000034001",
          shipmentId: mode === "recovered" ? "SHP-NEW-99999" : "SHP-OLD-34001",
          barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDHBPIECE34001^FS^XZ", barcode: "HBPIECE34001" }],
        });
      }
      return Response.json({}, { status: 404 });
    }, async () => {
      // (1) Initial verified official ZPL cached
      const rInit = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4834000001")}&channelId=hb-dhl-refresh-guard&shipmentPackageId=55340001`,
      });
      assert.equal(rInit.status, 200);
      assert.equal(rInit.json.data.official, true);
      assert.equal(rInit.json.data.trackingNumber, "SHP-OLD-34001");
      const pkgKey = rInit.json.data.packageKey;

      // (2) Transient 503 on refresh=1 -> preserves verified cached official ZPL
      mode = "transient_503";
      const r503 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}&refresh=1`,
      });
      assert.equal(r503.status, 200);
      assert.equal(r503.json.data.official, true, "Gecici 503 hatasinda dogrulanmis resmi barkod korunmali");
      assert.equal(r503.json.data.dhlPieceBarcode, "HBPIECE34001");

      // (3) Same shipmentId already barcoded on refresh=1 -> preserves verified cached official ZPL
      mode = "same_shipment";
      const rSame = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}&refresh=1`,
      });
      assert.equal(rSame.status, 200);
      assert.equal(rSame.json.data.official, true, "Ayni shipmentId teyit edildiginde resmi barkod korunmali");
      assert.equal(rSame.json.data.trackingNumber, "SHP-OLD-34001");

      // (4) DIFFERENT shipmentId returned on refresh=1 -> MUST NOT reuse old cached ZPL
      mode = "diff_shipment";
      const rDiffShip = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}&refresh=1`,
      });
      assert.equal(rDiffShip.status, 200);
      assert.equal(rDiffShip.json.data.official, false, "Farkli shipmentId dondugunde eski onbellek etiketi kullanilmamali");
      assert.equal(rDiffShip.json.data.format, "fallback");
      assert.equal(String(rDiffShip.json.data.zpl || "").includes("HBPIECE34001"), false);
      assert.equal(String(rDiffShip.json.data.note || "").includes("SHP-NEW-99999"), true);

      // Revocation must survive a close/reopen, a second operator, and transient errors.
      const reopen = async (refresh = false) => callOrdersHub(d1, {
        actor: "operator2",
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}&refresh=${refresh ? 1 : 0}`,
      });
      const verifyPreview = async version => callOrdersHub(d1, {
        method: "POST", pathAndQuery: "/internal/cargo-label/check-version",
        actor: "operator2", body: { packageKey: pkgKey, version },
      });
      mode = "transient_503";
      assert.equal((await reopen()).json.data?.official, false, "Eski etiket yeniden acilinca gelmemeli");
      assert.equal((await reopen(true)).json.data?.official, false, "503 eski etiketi geri getirmemeli");
      assert.equal((await verifyPreview(rInit.json.data.labelVersion)).json.data.valid, false);

      mode = "recovered";
      const recovered = (await reopen(true)).json.data;
      assert.equal(recovered.official, true);
      assert.equal(recovered.trackingNumber, "SHP-NEW-99999");
      assert.equal((await reopen()).json.data.trackingNumber, "SHP-NEW-99999");
      assert.equal((await callOrdersHub(d1, {
        method: "POST", pathAndQuery: "/internal/cargo-label/check-version", tenantId: "tenant-b",
        body: { packageKey: pkgKey, version: recovered.labelVersion },
      })).status, 400);
      assert.equal((await verifyPreview(recovered.labelVersion)).json.data.valid, true);
      assert.equal((await verifyPreview(rInit.json.data.labelVersion)).json.data.valid, false);
      const mark = await callOrdersHub(d1, {
        method: "POST", pathAndQuery: "/internal/cargo-label/mark-printed",
        body: { packageKey: pkgKey, orderCode: recovered.orderCode, channelId: recovered.channelId,
          shipmentPackageId: recovered.shipmentPackageId, trackingNumber: recovered.trackingNumber },
      });
      assert.equal(mark.status, 200);
      const seedOther = sqlite.prepare(`INSERT INTO orders_label_cache
        (tenant_id, order_code, package_key, source, format, payload)
        VALUES (?, ?, ?, 'other-test', 'zpl', 'OTHER')`);
      seedOther.run("tenant-b", pkgKey, pkgKey);
      seedOther.run(tenant, pkgKey + "2", pkgKey + "2");

      // Delay an older, otherwise valid createbarcode response across a revocation.
      mode = "slow";
      const late = reopen(true);
      await started;
      mode = "diff_ref";
      const mismatch = await reopen(true);
      releaseSlow();
      const delayed = await late;
      assert.equal(mismatch.json.data.official, false);
      assert.equal(delayed.status, 409, "Gec gelen eski yanit etiketi canlandirmamali");
      assert.equal(delayed.json.error.code, "STALE_CARGO_LABEL");
      assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE source='other-test'").get().n, 2);
      assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE tenant_id=? AND package_key=?").get(tenant, pkgKey).n, 0);
      mode = "transient_503";
      const after = (await reopen()).json.data;
      assert.equal(after.official, false);
      assert.ok(after.printedAt, "Gecmis baski kaydi korunmali");
      assert.equal((await verifyPreview(recovered.labelVersion)).json.data.valid, false);
      mode = "open";
      assert.equal((await reopen(true)).json.data.official, true);

      // (5) DIFFERENT referenceId returned on refresh=1 -> MUST NOT reuse old cached ZPL
      mode = "diff_ref";
      const rDiffRef = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}&refresh=1`,
      });
      assert.equal(rDiffRef.status, 200);
      assert.equal(rDiffRef.json.data.official, false, "Farkli referenceId dondugunde eski onbellek etiketi kullanilmamali");
      assert.equal(rDiffRef.json.data.format, "fallback");
      assert.equal(String(rDiffRef.json.data.zpl || "").includes("HBPIECE34001"), false);
      assert.equal(String(rDiffRef.json.data.note || "").includes("WRONG-REF-34"), true);
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

await SUITE.test("35. Celiskili veya eksik getorder/getshipment/createbarcode yanitlari reddedilir, gecerli farkli formatlar kabul edilir", async () => {
  const { d1, sqlite } = createRealD1();
  try {
    mod.ordersCache.invalidateOrdersCaches();
    await mod.ensureOrdersHubSchema(d1);
    await seedChannel(d1, {
      id: "hb-dhl-strict-val",
      tenantId: tenant,
      provider: "hepsiburada",
      label: "HB DHL Strict Validation",
      credentials: { merchantId: "hb-merch-sv", username: "u", password: "p", userAgent: "test-agent" },
    });
    await seedChannel(d1, {
      id: "dhl-carrier-sv",
      tenantId: tenant,
      provider: "dhl_mng",
      label: "DHL eCommerce",
      credentials: { clientId: "test", clientSecret: "test", customerNumber: "0001", password: "test" },
    });

    const hbPackages = [
      { ...makeHepsiburadaRawPackage({ packageNumber: "55350001", orderNumber: "4835000001", barcode: "6270000035001" }), cargoCompany: "DHL eCommerce" },
      { ...makeHepsiburadaRawPackage({ packageNumber: "55350002", orderNumber: "4835000002", barcode: "6270000035002" }), cargoCompany: "DHL eCommerce" },
      { ...makeHepsiburadaRawPackage({ packageNumber: "55350003", orderNumber: "4835000003", barcode: "6270000035003" }), cargoCompany: "DHL eCommerce" },
      { ...makeHepsiburadaRawPackage({ packageNumber: "55350004", orderNumber: "4835000004", barcode: "6270000035004" }), cargoCompany: "DHL eCommerce" },
      { ...makeHepsiburadaRawPackage({ packageNumber: "55350005", orderNumber: "4835000005", barcode: "6270000035005" }), cargoCompany: "DHL eCommerce" },
      { ...makeHepsiburadaRawPackage({ packageNumber: "55350006", orderNumber: "4835000006", barcode: "6270000035006" }), cargoCompany: "DHL eCommerce" },
      { ...makeHepsiburadaRawPackage({ packageNumber: "55350007", orderNumber: "4835000007", barcode: "6270000035007" }), cargoCompany: "DHL eCommerce" },
    ];

    const dhlCalls = [];

    await withOfflineFetch(async (input, init) => {
      const url = new URL(input);
      if (url.pathname.includes("/packages/merchantid/") && !url.pathname.endsWith("/labels")) {
        if (url.pathname.endsWith("/delivered") || url.pathname.endsWith("/shipped")) return Response.json([]);
        return Response.json(hbPackages);
      }
      if (url.pathname.endsWith("/token")) return Response.json({ jwt: "offline" });
      if (url.pathname.includes("/standardqueryapi/getorder/")) {
        const ref = url.pathname.split("/").pop();
        dhlCalls.push(`getorder:${ref}`);
        if (ref === "6270000035001") {
          // Conflicting rows in getorder -> must NOT pick first matching row
          return Response.json([
            { order: { referenceId: "6270000035001", isTransformedToShipment: 0 } },
            { order: { referenceId: "OTHER-REF-35", isTransformedToShipment: 0 } },
          ]);
        }
        if (ref === "6270000035002") {
          // Missing isTransformedToShipment -> ambiguous status -> must NOT call createbarcode
          return Response.json({ order: { referenceId: "6270000035002" } });
        }
        if (ref === "6270000035003") {
          return Response.json({}, { status: 404 });
        }
        return Response.json({ order: { referenceId: ref, isTransformedToShipment: 0 } });
      }
      if (url.pathname.includes("/standardqueryapi/getshipment/")) {
        const ref = url.pathname.split("/").pop();
        dhlCalls.push(`getshipment:${ref}`);
        if (ref === "6270000035003") {
          // Multiple conflicting shipmentIds -> must reject
          return Response.json([
            { shipment: { referenceId: "6270000035003", shipmentId: "SHP-A-35" } },
            { shipment: { referenceId: "6270000035003", shipmentId: "SHP-B-35" } },
          ]);
        }
        return Response.json({}, { status: 404 });
      }
      if (url.pathname.includes("/standardcmdapi/createOrder")) {
        dhlCalls.push("createOrder");
        return Response.json({});
      }
      if (url.pathname.includes("/barcodecmdapi/createbarcode")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const ref = body?.referenceId || "";
        dhlCalls.push(`createbarcode:${ref}`);
        if (ref === "6270000035004") {
          // Missing referenceId in createbarcode response -> must reject
          return Response.json({
            shipmentId: "SHP-35004",
            barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDSHP-35004^FS^XZ", barcode: "P35004" }],
          });
        }
        if (ref === "6270000035005") {
          // Multiple conflicting entries in createbarcode -> must reject
          return Response.json([
            { referenceId: "6270000035005", shipmentId: "SHP-35005", barcodes: [{ value: "^XA^FD6270000035005^XZ", barcode: "P35005" }] },
            { referenceId: "OTHER-35005", shipmentId: "SHP-OTHER", barcodes: [{ value: "^XA^FDOTHER-35005^XZ", barcode: "POTHER" }] },
          ]);
        }
        if (ref === "6270000035006") {
          // Unrelated ZPL content that does not match referenceId/shipmentId/piece -> must reject
          return Response.json({
            referenceId: "6270000035006",
            shipmentId: "SHP-35006",
            barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDCOMPLETELY-UNRELATED-999^FS^XZ", barcode: "P35006" }],
          });
        }
        if (ref === "6270000035007") {
          // Valid response with distinct referenceId, shipmentId, and piece barcode formats -> must accept
          return Response.json({
            referenceId: "6270000035007",
            shipmentId: "88990035007",
            barcodes: [{ pieceNumber: 1, value: "^XA^FO30,80^BCN,80^FDDHL-PC-35007^FS^XZ", barcode: "DHL-PC-35007" }],
          });
        }
        return Response.json({}, { status: 404 });
      }
      return Response.json({}, { status: 404 });
    }, async () => {
      // (1) Conflicting getorder rows -> 0 createOrder/createbarcode, official=false
      let start = dhlCalls.length;
      const r1 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4835000001")}&channelId=hb-dhl-strict-val&shipmentPackageId=55350001`,
      });
      assert.equal(r1.json.data.official, false, "Celiskili getorder kayitlarinda ilk kayit secilmemeli");
      assert.deepEqual(dhlCalls.slice(start), ["getorder:6270000035001"]);

      // (2) Missing isTransformedToShipment -> 0 createOrder/createbarcode, official=false
      start = dhlCalls.length;
      const r2 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4835000002")}&channelId=hb-dhl-strict-val&shipmentPackageId=55350002`,
      });
      assert.equal(r2.json.data.official, false, "isTransformedToShipment eksikse barkod olusturulmamali");
      assert.equal(String(r2.json.data.note || "").includes("isTransformedToShipment"), true);
      assert.deepEqual(dhlCalls.slice(start), ["getorder:6270000035002"]);

      // (3) Conflicting getshipment shipmentIds -> 0 createOrder/createbarcode, official=false
      start = dhlCalls.length;
      const r3 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4835000003")}&channelId=hb-dhl-strict-val&shipmentPackageId=55350003`,
      });
      assert.equal(r3.json.data.official, false, "Celiskili getshipment kayitlari reddedilmeli");
      assert.deepEqual(dhlCalls.slice(start), ["getorder:6270000035003", "getshipment:6270000035003"]);

      // (4) createbarcode missing referenceId -> rejected, NOT cached
      const r4 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4835000004")}&channelId=hb-dhl-strict-val&shipmentPackageId=55350004`,
      });
      assert.equal(r4.json.data.official, false, "referenceId olmayan createbarcode yaniti reddedilmali");

      // (5) createbarcode multiple conflicting entries -> rejected, NOT cached
      const r5 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4835000005")}&channelId=hb-dhl-strict-val&shipmentPackageId=55350005`,
      });
      assert.equal(r5.json.data.official, false, "Birden fazla celiskili createbarcode kaydi reddedilmeli");

      // (6) createbarcode unrelated ZPL -> rejected, NOT cached
      const r6 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4835000006")}&channelId=hb-dhl-strict-val&shipmentPackageId=55350006`,
      });
      assert.equal(r6.json.data.official, false, "Paket/gonderi kimligiyle eslesmeyen ZPL reddedilmeli");

      // Verify none of the rejected labels (1..6) were written to orders_label_cache
      const cachedCount = sqlite.prepare("SELECT COUNT(*) AS cnt FROM orders_label_cache").get().cnt;
      assert.equal(cachedCount, 0, "Reddedilen veya belirsiz barkodlar onbellege kaydedilmemeli");

      // (7) Valid createbarcode with distinct referenceId, shipmentId & piece barcode -> accepted & cached
      const r7 = await callOrdersHub(d1, {
        pathAndQuery: `/internal/cargo-label?order=${encodeURIComponent("HB-4835000007")}&channelId=hb-dhl-strict-val&shipmentPackageId=55350007`,
      });
      assert.equal(r7.status, 200);
      assert.equal(r7.json.data.official, true, "Gecerli farkli formatli referans/gonderi/parca barkodu kabul edilmeli");
      assert.equal(r7.json.data.dhlReference, "6270000035007");
      assert.equal(r7.json.data.trackingNumber, "88990035007");
      assert.equal(r7.json.data.dhlPieceBarcode, "DHL-PC-35007");
      const cachedAfterValid = sqlite.prepare("SELECT COUNT(*) AS cnt FROM orders_label_cache").get().cnt;
      assert.equal(cachedAfterValid, 1, "Yalnizca dogrulanmis resmi barkod onbellege kaydedilmeli");
    });
  } finally {
    mod.ordersCache.invalidateOrdersCaches();
    sqlite.close();
  }
});

SUITE.finish();
