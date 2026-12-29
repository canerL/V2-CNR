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

SUITE.finish();
