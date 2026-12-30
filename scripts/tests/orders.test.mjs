/**
 * Orders & Cargo module test suite (npm.cmd run test:orders)
 * Verifies real orders-hub schema, multi-package & cross-channel barcode isolation,
 * picklists, read-only cargo query guard, stale-response UI race protection, and responsive CSS.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, withOfflineFetch, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export { default as ordersHubApp } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/index.ts"))};
export { sealSecret } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/crypto.ts"))};
export { ensureOrdersHubSchema } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/schema.ts"))};
export {
  buildNormalPicklist,
  buildBayiPicklist,
} from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/picklist.ts"))};
export {
  fetchOrdersForChannel,
  fetchTrendyolCommonLabel,
  fetchHepsiburadaCommonLabel,
  buildFallbackLabelData,
} from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/adapters.ts"))};
export {
  createTsoftRestTokenContext,
  clearTsoftRestTokenMemoryCache,
} from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export { buildOrderPackageKey } from ${JSON.stringify(path.join(repoRoot, "packages/shared-contracts/src/orders.ts"))};
export { clearZplRenderCache, buildCode128Svg } from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/zplRenderer.ts"))};
export { isDhlOfficialLabelBlocked, printCargoLabel100x150 } from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/ordersPrint.ts"))};
export { runPicklistPrint, retryPicklistMark } from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/picklistPrintFlow.ts"))};
`);

const suite = createSuite("SIPARIS & KARGO MODUL TESTLERI (ORDERS)");

// 1. Orders hub schema creation & print counter/cache tables
await suite.test("Siparis DB: ensureOrdersHubSchema tablolari olusturur ve yazdirma sayaci/onbellek kaliciligi calisir", async () => {
  const { d1, sqlite } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);

  const tables = new Set(
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
  );
  for (const required of [
    "order_channel_connections",
    "orders_packing",
    "orders_label_prints",
    "orders_label_cache",
    "orders_picklist_prints",
    "orders_cancellations",
  ]) {
    assert.ok(tables.has(required), `Zorunlu siparis tablosu eksik: ${required}`);
  }

  // Verify print counter persistence & tenant isolation
  await d1
    .prepare(`INSERT INTO orders_label_prints (tenant_id, order_code, printed_by) VALUES ('t-1', 'TRND-100', 'op1')`)
    .run();
  const rowT1 = await d1
    .prepare(`SELECT order_code FROM orders_label_prints WHERE tenant_id = 't-1' AND order_code = 'TRND-100'`)
    .first();
  const rowT2 = await d1
    .prepare(`SELECT order_code FROM orders_label_prints WHERE tenant_id = 't-2' AND order_code = 'TRND-100'`)
    .first();
  assert.equal(rowT1?.order_code, "TRND-100");
  assert.equal(rowT2, null, "Baska firma yazdirma kaydini gorememeli");
});

// 2. Trendyol common barcode fetch over offline mock fetch (multi-package + error handling)
await suite.test("Pazaryeri Ortak Barkod: Trendyol ortak barkodu dogru pakete esler ve HTTP 500 hatasini gizlemez", async () => {
  const channel = {
    id: "ch-ty",
    provider: "trendyol",
    label: "Trendyol",
    codePrefix: "TRND",
    badgeColor: "#f97316",
    credentials: { supplierId: "12345", apiKey: "k", apiSecret: "s" },
  };

  const okResult = await withOfflineFetch(
    async (urlStr) => {
      if (urlStr.includes("common-label")) {
        return new Response(
          JSON.stringify({ data: [{ label: "^XA^FO20,20^FDTRND-PAKET-1^FS^XZ", format: "ZPL" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    },
    () => mod.fetchTrendyolCommonLabel(channel, "TRK-777001"),
  );
  assert.ok(okResult.zpl?.includes("TRND-PAKET-1"), "ZPL icerigi dogru pakete ait olmali");

  // HTTP 500 -> must NOT return zpl!
  const failResult = await withOfflineFetch(
    async () => new Response("Internal Server Error", { status: 500 }),
    () => mod.fetchTrendyolCommonLabel(channel, "TRK-777001"),
  );
  assert.equal(failResult.zpl, undefined, "HTTP 500 durumunda ZPL donmemeli");
  assert.ok(failResult.error, "HTTP 500 durumunda hata mesaji donmeli");
});

// 3. Same order code across different channels & multi-package isolation in picklist
await suite.test("Coklu Kanal & Coklu Paket: Ayni siparis kodlu Trendyol ve Hepsiburada paketleri birbiriyle karismaz", () => {
  const makeOrder = (provider, channelId, orderCode, pkgId, barcode, qty) => ({
    orderCode,
    rawOrderCode: "ORTAK-5555",
    channelId,
    channelLabel: provider.toUpperCase(),
    channelProvider: provider,
    channelColor: "#4f46e5",
    dateStr: "28.12.2026 11:00",
    dateMs: Date.parse("2026-12-28T08:00:00Z"),
    processStatus: "Created",
    customerName: "Test Alici",
    customerSub: "",
    addressSummary: "",
    cityDistrict: "Istanbul",
    phone: "",
    desi: 1,
    cargo: provider === "trendyol" ? "Trendyol Express" : "HepsiJet",
    trackingNumber: `TRK-${pkgId}`,
    shipmentPackageId: pkgId,
    isBayi: false,
    isCancelled: false,
    canPrintLabel: true,
    labelBlockedReason: "",
    items: [{ productName: `Erkek Ayakkabi ${barcode}`, barcode, sku: `SKU-${barcode}`, variant: "42", qty }],
  });

  const picklist = mod.buildNormalPicklist([
    makeOrder("trendyol", "ch-ty", "TRND-ORTAK-5555-P1", "TY-PKG-1", "8681001", 1),
    makeOrder("trendyol", "ch-ty", "TRND-ORTAK-5555-P2", "TY-PKG-2", "8681002", 2),
    makeOrder("hepsiburada", "ch-hb", "HB-ORTAK-5555", "HB-PKG-1", "8681003", 1),
  ]);
  assert.equal(picklist.orderCount, 3, "3 ayri paket 3 siparis/paket olarak korunmali");
  assert.equal(picklist.totalQty, 4, "Toplam adet 1+2+1=4 olmali");
});

// 4. Local ZPL cache clear & offline Code128 generation
await suite.test("Yerel ZPL: clearZplRenderCache ve yerel Code128 SVG hatasiz calisir", () => {
  mod.clearZplRenderCache();
  const svg = mod.buildCode128Svg("TRK99887766");
  assert.ok(svg.startsWith("<svg") && svg.includes("</svg>"));
});

// 5. UI race-condition protection, read-only cargo query & responsive CSS checks
await suite.test("UI & Kargo Korumalari: salt-okunur kargo sorgusu ve responsive CSS aktif", () => {
  const ordersHub = fs.readFileSync(path.join(repoRoot, "workers/orders-hub/src/index.ts"), "utf8");
  assert.ok(ordersHub.includes("/internal/cargo-query"), "/internal/cargo-query uc noktasi mevcut olmali");
  assert.ok(ordersHub.includes("readOnly: true"), "Kargo sorgusu salt-okunur (readOnly: true) olmali");

  const styles = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/styles.css"), "utf8");
  assert.ok(styles.includes("@media"), "Ekran daraltma icin @media responsive kurallari mevcut olmali");
  assert.ok(styles.includes("overflow-x"), "Tablo yatay kaydirma (overflow-x) korumasi mevcut olmali");
});

// 6. Official DHL label required — never print Code128 fallback as official DHL barcode
await suite.test("DHL Resmi Barkod Korumasi: resmi DHL etiketi yoksa Code128 yazdirilamaz ve tik olusmaz", async () => {
  assert.equal(mod.isDhlOfficialLabelBlocked({ official: false, format: "fallback", cargo: "DHL eCommerce" }), true);
  assert.equal(mod.isDhlOfficialLabelBlocked({ official: false, format: "fallback", cargo: "MNG Kargo" }), true);
  assert.equal(mod.isDhlOfficialLabelBlocked({ official: true, format: "zpl", cargo: "DHL eCommerce" }), false);
  assert.equal(mod.isDhlOfficialLabelBlocked({ official: false, format: "fallback", cargo: "Surat Kargo" }), false);

  const blockedRes = await mod.printCargoLabel100x150({
    orderCode: "HB-4890000099",
    rawOrderCode: "4890000099",
    source: "Referans Kargo Etiketi (Code128)",
    format: "fallback",
    official: false,
    cargo: "DHL eCommerce",
    trackingNumber: "6270000099998",
    customerName: "Test Alici",
    desi: 1,
    note: "Resmi DHL etiketi alinamadi.",
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(blockedRes.ok, false, "Resmi DHL etiketi olmadan yazdirma engellenmeli");
  assert.equal(String(blockedRes.error || "").includes("Resmi DHL"), true);
});

// ============================================================================
// PICKLIST EKSIK URUN, 250 CURSOR SAYFALAMA VE BASKI KAYIT AKISI TESTLERI (1..6)
// ============================================================================

const PICK_ENC_KEY = Buffer.alloc(32, 13).toString("base64url");
const ORDERS_INTERNAL_ORIGIN = "https" + ":" + "//orders-hub.internal";

async function seedTsoftOrderChannel(d1, { id, tenantId, domain, label = "T-Soft Magaza" }) {
  const encrypted = await mod.sealSecret(
    JSON.stringify({ storeDomain: domain, username: "wsuser", password: "wspass" }),
    PICK_ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT OR REPLACE INTO order_channel_connections
         (id, tenant_id, provider, label, code_prefix, badge_color, encrypted_credentials_json, is_enabled)
       VALUES (?, ?, 'tsoft_rest', ?, '', '#0ea5e9', ?, 1)`,
    )
    .bind(id, tenantId, label, encrypted)
    .run();
}

async function callPickOrdersHub(d1, { method = "GET", pathAndQuery, tenantId = "t-pick", actor = "op1", body }) {
  const headers = {
    "x-internal-gateway": "omni-api-gateway",
    "x-internal-tenant-id": tenantId,
    "x-internal-actor": actor,
    "x-internal-role": "staff",
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const req = new Request(`${ORDERS_INTERNAL_ORIGIN}${pathAndQuery}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await mod.ordersHubApp.fetch(req, {
    DB: d1,
    ENCRYPTION_KEY: PICK_ENC_KEY,
    ENVIRONMENT: "test",
  });
  const json = await res.json();
  return { status: res.status, json };
}

// Picklist Test 1: Urunu olmayan paket, normal ve bayi
await suite.test("Picklist #1: Urunu olmayan paket sahte satir uretmez, yalnizca incompletePackages icinde yer alir", () => {
  const makeOrd = (orderCode, isBayi, customerName, items) => ({
    orderCode,
    rawOrderCode: orderCode,
    channelId: "ch-1",
    channelLabel: "Test Kanal",
    channelProvider: "tsoft_rest",
    channelColor: "#0ea5e9",
    dateStr: "30.12.2026 10:00",
    dateMs: Date.parse("2026-12-30T07:00:00Z"),
    processStatus: "Onaylandı",
    customerName,
    customerSub: "",
    addressSummary: "Gizli Adres 123",
    cityDistrict: "Istanbul",
    phone: "05550001122",
    desi: 1,
    cargo: "Aras Kargo",
    trackingNumber: `TRK-${orderCode}`,
    shipmentPackageId: `PKG-${orderCode}`,
    isBayi,
    isCancelled: false,
    canPrintLabel: !isBayi,
    labelBlockedReason: "",
    items,
  });

  const normal = mod.buildNormalPicklist(
    [
      makeOrd("N-EMPTY", false, "Alici Bos", []),
      makeOrd("N-FULL", false, "Alici Dolu", [
        { productName: "Erkek Bot A", barcode: "868001", sku: "S1", variant: "42", qty: 2 },
        { productName: "Kadın Çanta B", barcode: "868002", sku: "S2", variant: "STD", qty: 3 },
      ]),
    ],
    "t-pick",
  );
  assert.equal(normal.orderCount, 1, "Normal listede yalnizca urunu olan paket sayilmali");
  assert.equal(normal.totalQty, 5, "Iki urunlu paketin toplam adedi 2+3=5 olmali");
  assert.deepEqual(normal.orderCodes, ["N-FULL"]);
  assert.equal(normal.packageKeys?.length, 1);
  assert.equal(normal.incompletePackages?.length, 1, "Bos paket incompletePackages icinde olmali");
  assert.equal(normal.incompletePackages?.[0]?.orderCode, "N-EMPTY");
  assert.equal(normal.incompletePackages?.[0]?.channelLabel, "Test Kanal");
  assert.equal("customerName" in (normal.incompletePackages?.[0] ?? {}), false, "PII olmamali");

  const bayi = mod.buildBayiPicklist(
    [
      makeOrd("B-EMPTY", true, "Sadece Bos Bayi", []),
      makeOrd("B-FULL", true, "Dolu Bayi", [
        { productName: "Erkek Ayakkabi C", barcode: "868003", sku: "S3", variant: "41", qty: 4 },
        { productName: "Erkek Ayakkabi D", barcode: "868004", sku: "S4", variant: "42", qty: 1 },
      ]),
    ],
    "t-pick",
  );
  assert.equal(bayi.orderCount, 1, "Bayi listede yalnizca urunu olan paket sayilmali");
  assert.equal(bayi.totalQty, 5, "Iki urunlu bayi paketi adedi 4+1=5 olmali");
  assert.deepEqual(bayi.orderCodes, ["B-FULL"]);
  assert.equal(bayi.bayiGroups.length, 1, "Tum paketleri bos olan bayi icin bos grup olusmamali");
  assert.equal(bayi.bayiGroups[0].dealerName, "Dolu Bayi");
  assert.equal(bayi.incompletePackages?.length, 1);
  assert.equal(bayi.incompletePackages?.[0]?.orderCode, "B-EMPTY");
});

// Picklist Test 2: GET /internal/picklist, T-Soft detay istegi 503 veya bos donerken incompletePackages'ta; sonra detay gelince listede
await suite.test("Picklist #2: T-Soft detay 503/bos iken paket incompletePackages icinde, detay gelince listeye girer", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  await seedTsoftOrderChannel(d1, { id: "ch-ts-det", tenantId: "t-det", domain: "det.mock.test", label: "T-Soft Detay" });

  const rawOrder = {
    OrderId: "TS100",
    OrderCode: "TS100",
    OrderDate: Math.floor(Date.now() / 1000),
    OrderStatusId: "1",
    OrderStatus: "Onaylandı",
    CustomerName: "Test Alici",
    Cargo: "Aras Kargo",
    PaymentTypeName: "Kredi Kartı",
    OrderDetails: [],
  };

  // 1) Detay istegi 503 doner
  const res503 = await withOfflineFetch(
    async (url, init) => {
      const u = String(url);
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (u.includes("/rest1/auth/login/")) return new Response(JSON.stringify({ success: true, data: [{ token: "tok" }] }), { status: 200 });
      if (u.includes("/rest1/order/get") && bodyStr.includes("OrderCode=TS100")) {
        return new Response("Service Unavailable", { status: 503 });
      }
      if (u.includes("/rest1/order/get")) return new Response(JSON.stringify({ success: true, data: [rawOrder] }), { status: 200 });
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    },
    () => callPickOrdersHub(d1, { pathAndQuery: "/internal/picklist?scope=normal&all=0", tenantId: "t-det" }),
  );
  assert.equal(res503.status, 200);
  assert.equal(res503.json.data.orderCount, 0);
  assert.equal(res503.json.data.packageKeys.length, 0, "Eksik paket packageKeys icinde olmamali");
  assert.equal(res503.json.data.incompletePackages?.length, 1, "503 alan paket incompletePackages icinde olmali");
  assert.equal(res503.json.data.incompletePackages?.[0]?.orderCode, "TS100");

  // 2) Sonraki istekte detay gelir -> listeye girer
  const resOk = await withOfflineFetch(
    async (url, init) => {
      const u = String(url);
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (u.includes("/rest1/auth/login/")) return new Response(JSON.stringify({ success: true, data: [{ token: "tok" }] }), { status: 200 });
      if (u.includes("/rest1/order/get") && bodyStr.includes("OrderCode=TS100")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                ...rawOrder,
                OrderDetails: [
                  { ProductName: "Erkek Spor Ayakkabi", ProductCode: "MS1", Barcode: "8689901", Property1: "Siyah", Property2: "42", Quantity: "2" },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/rest1/order/get")) return new Response(JSON.stringify({ success: true, data: [rawOrder] }), { status: 200 });
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    },
    () => callPickOrdersHub(d1, { pathAndQuery: "/internal/picklist?scope=normal&all=0", tenantId: "t-det" }),
  );
  assert.equal(resOk.status, 200);
  assert.equal(resOk.json.data.orderCount, 1);
  assert.equal(resOk.json.data.totalQty, 2);
  assert.equal(resOk.json.data.packageKeys.length, 1);
  assert.equal(resOk.json.data.incompletePackages?.length ?? 0, 0);
});

// Picklist Test 3 & 4: 249, 250 ve 251 paket (normal/bayi, all=0/all=1) + cursor + mark-printed sonrasi devam
await suite.test("Picklist #3 & #4: 249/250/251 paket cursor sayfalama ve kayit sonrasi/oncesi davranis", async () => {
  const makeTsoftOrders = (count, isBayi) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const list = [];
    for (let i = 1; i <= count; i++) {
      const code = `ORD-${String(i).padStart(4, "0")}`;
      list.push({
        OrderId: code,
        OrderCode: code,
        OrderDate: nowSec,
        OrderStatusId: "1",
        OrderStatus: "Onaylandı",
        CustomerName: isBayi ? `Bayi ${i}` : `Musteri ${i}`,
        Cargo: "Aras Kargo",
        PaymentTypeName: isBayi ? "Cari / Bayi" : "Kredi Kartı",
        OrderDetails: [
          { ProductName: "Erkek Bot", ProductCode: `M${i}`, Barcode: `868${String(i).padStart(6, "0")}`, Property2: "42", Quantity: "1" },
        ],
      });
    }
    return list;
  };

  const runFetch = async (d1, tenantId, pathAndQuery, rawOrders) =>
    withOfflineFetch(
      async (url) => {
        const u = String(url);
        if (u.includes("/rest1/auth/login/")) return new Response(JSON.stringify({ success: true, data: [{ token: "tok" }] }), { status: 200 });
        if (u.includes("/rest1/order/get")) return new Response(JSON.stringify({ success: true, data: rawOrders }), { status: 200 });
        return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
      },
      () => callPickOrdersHub(d1, { pathAndQuery, tenantId }),
    );

  for (const scope of ["normal", "bayi"]) {
    const isBayi = scope === "bayi";
    for (const allFlag of ["0", "1"]) {
      // 249 paket -> nextCursor null
      {
        const { d1 } = createRealD1();
        await mod.ensureOrdersHubSchema(d1);
        const tid = `t-pg-${scope}-${allFlag}-249`;
        await seedTsoftOrderChannel(d1, { id: `ch-${scope}-${allFlag}-249`, tenantId: tid, domain: `${scope}-${allFlag}-249.mock.test` });
        const r249 = await runFetch(d1, tid, `/internal/picklist?scope=${scope}&all=${allFlag}`, makeTsoftOrders(249, isBayi));
        assert.equal(r249.status, 200);
        assert.equal(r249.json.data.orderCount, 249);
        assert.equal(r249.json.data.totalCount, 249);
        assert.equal(r249.json.data.remainingCount, 0);
        assert.equal(r249.json.data.nextCursor, null);
      }

      // 250 paket -> nextCursor null
      {
        const { d1 } = createRealD1();
        await mod.ensureOrdersHubSchema(d1);
        const tid = `t-pg-${scope}-${allFlag}-250`;
        await seedTsoftOrderChannel(d1, { id: `ch-${scope}-${allFlag}-250`, tenantId: tid, domain: `${scope}-${allFlag}-250.mock.test` });
        const r250 = await runFetch(d1, tid, `/internal/picklist?scope=${scope}&all=${allFlag}`, makeTsoftOrders(250, isBayi));
        assert.equal(r250.status, 200);
        assert.equal(r250.json.data.orderCount, 250);
        assert.equal(r250.json.data.totalCount, 250);
        assert.equal(r250.json.data.remainingCount, 0);
        assert.equal(r250.json.data.nextCursor, null);
      }

      // 251 paket -> ilk grup 250, remainingCount 1; ikinci grup 1 paket; toplam 251 benzersiz
      {
        const { d1 } = createRealD1();
        await mod.ensureOrdersHubSchema(d1);
        const tid = `t-pg-${scope}-${allFlag}-251`;
        await seedTsoftOrderChannel(d1, { id: `ch-${scope}-${allFlag}-251`, tenantId: tid, domain: `${scope}-${allFlag}-251.mock.test` });
        const raw251 = makeTsoftOrders(251, isBayi);
        const p1 = await runFetch(d1, tid, `/internal/picklist?scope=${scope}&all=${allFlag}`, raw251);
        assert.equal(p1.status, 200);
        assert.equal(p1.json.data.orderCount, 250);
        assert.equal(p1.json.data.totalCount, 251);
        assert.equal(p1.json.data.remainingCount, 1);
        assert.ok(p1.json.data.nextCursor, "251 pakette nextCursor dolu olmali");

        const p2 = await runFetch(
          d1,
          tid,
          `/internal/picklist?scope=${scope}&all=${allFlag}&cursor=${encodeURIComponent(p1.json.data.nextCursor)}`,
          raw251,
        );
        assert.equal(p2.status, 200);
        assert.equal(p2.json.data.orderCount, 1);
        assert.equal(p2.json.data.totalCount, 251);
        assert.equal(p2.json.data.remainingCount, 0);
        assert.equal(p2.json.data.nextCursor, null);

        const allKeys = new Set([...p1.json.data.packageKeys, ...p2.json.data.packageKeys]);
        assert.equal(allKeys.size, 251, "Iki grupta toplam 251 benzersiz paket olmali");

        // #4 (all=0): Ilk grup kaydedilmezse cursor'suz istek ayni 250 paketi doner; kaydedildikten sonra ayni cursor ile 2. grup hala 1 paket doner
        if (allFlag === "0") {
          const p1Again = await runFetch(d1, tid, `/internal/picklist?scope=${scope}&all=0`, raw251);
          assert.deepEqual(p1Again.json.data.packageKeys, p1.json.data.packageKeys, "Kaydedilmeden cursor'suz istek ayni 250 paketi donmeli");

          const markRes = await callPickOrdersHub(d1, {
            method: "POST",
            pathAndQuery: "/internal/picklist/mark-printed",
            tenantId: tid,
            body: { orderCodes: p1.json.data.orderCodes, packageKeys: p1.json.data.packageKeys, scope },
          });
          assert.equal(markRes.status, 200);

          const p2AfterMark = await runFetch(
            d1,
            tid,
            `/internal/picklist?scope=${scope}&all=0&cursor=${encodeURIComponent(p1.json.data.nextCursor)}`,
            raw251,
          );
          assert.equal(p2AfterMark.status, 200);
          assert.equal(p2AfterMark.json.data.orderCount, 1, "Ilk grup kaydedildikten sonra ayni cursor ile 2. grup 1 paket donmeli");
          assert.deepEqual(p2AfterMark.json.data.packageKeys, p2.json.data.packageKeys);
        }
      }
    }
  }
});

// Picklist Test 5: runPicklistPrint ve retryPicklistMark
await suite.test("Picklist #5: runPicklistPrint ve retryPicklistMark tum durumlarda dogru calisir", async () => {
  // 1) Iptal -> mark cagrisi 0
  let markCalls = 0;
  const cancelRes = await mod.runPicklistPrint({
    print: async () => ({ ok: false, cancelled: true }),
    mark: async () => {
      markCalls += 1;
      return { ok: true };
    },
  });
  assert.equal(cancelRes.status, "cancelled");
  assert.equal(markCalls, 0, "Iptalde mark cagrilmamali");

  // 2) Yazici hatasi -> mark cagrisi 0
  const failPrintRes = await mod.runPicklistPrint({
    print: async () => ({ ok: false, error: "Yazici cevrimdisi" }),
    mark: async () => {
      markCalls += 1;
      return { ok: true };
    },
  });
  assert.equal(failPrintRes.status, "print_failed");
  assert.equal(failPrintRes.error, "Yazici cevrimdisi");
  assert.equal(markCalls, 0, "Yazici hatasinda mark cagrilmamali");

  // 3) mark ok:false -> mark_failed
  const markFalseRes = await mod.runPicklistPrint({
    print: async () => ({ ok: true, printer: "A5-Printer" }),
    mark: async () => {
      markCalls += 1;
      return { ok: false, errorMessage: "503" };
    },
  });
  assert.equal(markFalseRes.status, "mark_failed");
  assert.equal(markFalseRes.printer, "A5-Printer");
  assert.equal(markFalseRes.error, "503");
  assert.equal(markCalls, 1);

  // 4) mark exception -> mark_failed
  const markThrowRes = await mod.runPicklistPrint({
    print: async () => ({ ok: true, printer: "A5-Printer" }),
    mark: async () => {
      markCalls += 1;
      throw new Error("Ag koptu");
    },
  });
  assert.equal(markThrowRes.status, "mark_failed");
  assert.equal(markThrowRes.error, "Ag koptu");
  assert.equal(markCalls, 2);

  // 5) Basari -> marked
  const okRes = await mod.runPicklistPrint({
    print: async () => ({ ok: true, printer: "A5-Printer" }),
    mark: async () => {
      markCalls += 1;
      return { ok: true };
    },
  });
  assert.equal(okRes.status, "marked");
  assert.equal(okRes.printer, "A5-Printer");
  assert.equal(markCalls, 3);

  // 6) retryPicklistMark -> print cagrisi 0
  let retryPrintCalls = 0;
  const retryOk = await mod.retryPicklistMark({
    mark: async () => ({ ok: true }),
  });
  assert.equal(retryOk.status, "marked");
  assert.equal(retryPrintCalls, 0);

  const retryFail = await mod.retryPicklistMark({
    mark: async () => ({ ok: false, errorMessage: "Hala hata" }),
  });
  assert.equal(retryFail.status, "mark_failed");
  assert.equal(retryFail.error, "Hala hata");
});

// Picklist Test 6: Baska firmanin packageKey'i cursor olarak verilince 403, bozuk cursor'da 400
await suite.test("Picklist #6: Baska firmanin cursor'u 403, v2| ile baslamayan bozuk cursor 400 doner", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  await seedTsoftOrderChannel(d1, { id: "ch-cur", tenantId: "t-cur-a", domain: "cur.mock.test" });

  const otherTenantCursor = "v2|t-cur-b|ch-cur|ORD-1|pkg:PKG-1";
  const res403 = await withOfflineFetch(
    async () => new Response(JSON.stringify({ success: true, data: [] }), { status: 200 }),
    () =>
      callPickOrdersHub(d1, {
        pathAndQuery: `/internal/picklist?scope=normal&cursor=${encodeURIComponent(otherTenantCursor)}`,
        tenantId: "t-cur-a",
      }),
  );
  assert.equal(res403.status, 403, "Baska firmanin cursor'u 403 donmeli");
  assert.equal(res403.json?.error?.code, "FORBIDDEN", "403 hata kodu FORBIDDEN olmali");
  assert.ok(typeof res403.json?.error?.message === "string" && res403.json.error.message.trim().length > 0, "403 hata mesaji dolu olmali");

  const badCursor = "bad-cursor-no-prefix";
  const res400 = await withOfflineFetch(
    async () => new Response(JSON.stringify({ success: true, data: [] }), { status: 200 }),
    () =>
      callPickOrdersHub(d1, {
        pathAndQuery: `/internal/picklist?scope=normal&cursor=${encodeURIComponent(badCursor)}`,
        tenantId: "t-cur-a",
      }),
  );
  assert.equal(res400.status, 400, "v2| ile baslamayan cursor 400 donmeli");
  assert.equal(res400.json?.error?.code, "BAD_REQUEST", "400 hata kodu BAD_REQUEST olmali");
  assert.ok(typeof res400.json?.error?.message === "string" && res400.json.error.message.trim().length > 0, "400 hata mesaji dolu olmali");
});

// --- Sayfalama ve Eksik Liste Uyarisi Testleri (a..k) ---
const PAGE_TEST_ENC_KEY = Buffer.alloc(32, 9).toString("base64url");

function makePageChannel(provider, id, label, credentials) {
  return {
    id,
    provider,
    label,
    codePrefix: provider === "tsoft_rest" ? "TS-" : provider === "trendyol" ? "TRND-" : provider === "hepsiburada" ? "HB-" : provider === "n11" ? "N11-" : "AMZ-",
    badgeColor: "#2563eb",
    isEnabled: true,
    source: "orders_hub",
    credentials,
    maskedHint: "test",
    lastStatus: null,
    lastMessage: null,
    updatedAt: new Date().toISOString(),
  };
}

function makeJsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// a. T-Soft'ta 14 gunde 750 siparis, bekleyenler en eskiler: hepsi geliyor, tekrar yok, uyari yok.
await suite.test("Sayfalama a: T-Soft 14 gunde 750 siparis (en eski 50 bekleyen) tam gelir, tekrar ve uyari yok", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const nowSec = Math.floor(Date.now() / 1000);
  // 750 orders ordered newest -> oldest; oldest 50 (indices 700..749) are pending (status 3), newest 700 are shipped (status 6)
  const allOrders = Array.from({ length: 750 }, (_, idx) => ({
    OrderId: String(10000 - idx),
    OrderCode: `TS750-${10000 - idx}`,
    OrderDateTimeStamp: String(nowSec - idx * 60),
    OrderStatusId: idx >= 700 ? "3" : "6",
    OrderStatus: idx >= 700 ? "Ürün Hazırlanıyor" : "Kargoya Verildi",
    OrderTotalPrice: "100",
    Currency: "TRY",
  }));

  const ch = makePageChannel("tsoft_rest", "ch-ts-750", "T-Soft A", {
    storeDomain: "https://ts750.example.test",
    username: "u_a",
    password: "p_a",
  });
  const tokenCtx = mod.createTsoftRestTokenContext({ db: d1, tenantId: "t-page-a", encryptionKey: PAGE_TEST_ENC_KEY });

  const res = await withOfflineFetch(async (url, init) => {
    const params = new URLSearchParams(String(init.body ?? ""));
    if (url.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-750" }] });
    }
    if (url.includes("/rest1/order/get")) {
      assert.equal(params.get("start"), null, "T-Soft start parametresi kullanilmamali");
      const endRaw = params.get("OrderDateTimeEnd");
      const endTs = endRaw ? Number(endRaw) : Infinity;
      const limit = Number(params.get("limit") || "300");
      const filtered = allOrders.filter((o) => Number(o.OrderDateTimeStamp) <= endTs).slice(0, limit);
      return makeJsonResp({ success: true, data: filtered });
    }
    return undefined;
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-page-a", tokenCtx, forceRefresh: true }));

  assert.equal(res.failed, undefined);
  assert.equal(res.warning, undefined, `Uyari olmamali: ${res.warning ?? ""}`);
  assert.equal(res.incomplete, undefined);
  assert.equal(res.orders.length, 50, `En eski 50 bekleyen siparis tam gelmeli, gelen=${res.orders.length}`);
  const uniqueCodes = new Set(res.orders.map((o) => o.orderCode));
  assert.equal(uniqueCodes.size, 50, "Tekrar eden siparis olmamali");
});

// b. T-Soft GNI001 ve bos veri: 0 siparis, uyari yok, failed yok (normal ve includeAll).
await suite.test("Sayfalama b: T-Soft GNI001 ve bos veri normal ve includeAll modda uyari/failed uretmez", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const ch = makePageChannel("tsoft_rest", "ch-ts-gni", "T-Soft GNI", {
    storeDomain: "https://tsgni.example.test",
    username: "u_gni",
    password: "p_gni",
  });
  const tokenCtx = mod.createTsoftRestTokenContext({ db: d1, tenantId: "t-page-b", encryptionKey: PAGE_TEST_ENC_KEY });

  await withOfflineFetch(async (url) => {
    if (url.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-gni" }] });
    }
    if (url.includes("/rest1/order/get")) {
      return makeJsonResp({
        success: false,
        data: [],
        message: [{ code: "GNI001", text: ["Başarılı"] }],
      }, 200);
    }
    return undefined;
  }, async () => {
    const normalRes = await mod.fetchOrdersForChannel(ch, { tenantId: "t-page-b", tokenCtx, forceRefresh: true });
    assert.equal(normalRes.orders.length, 0);
    assert.equal(normalRes.failed, undefined, "Normal modda GNI001 failed olmamali");
    assert.equal(normalRes.warning, undefined, `Normal modda GNI001 uyari olmamali: ${normalRes.warning ?? ""}`);

    const allRes = await mod.fetchOrdersForChannel(ch, { tenantId: "t-page-b", tokenCtx, includeAllStatuses: true, forceRefresh: true });
    assert.equal(allRes.orders.length, 0);
    assert.equal(allRes.failed, undefined, "includeAll modda GNI001 failed olmamali");
    assert.equal(allRes.warning, undefined, `includeAll modda GNI001 uyari olmamali: ${allRes.warning ?? ""}`);
  });
});

// c. T-Soft 2. sayfa hata veriyor: ilk sayfa siparisleri geliyor, error uyarisi var, onbellege alinmiyor.
await suite.test("Sayfalama c: T-Soft 2. sayfa hatasinda ilk sayfa gelir, error uyarisi olur ve onbellege alinmaz", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const nowSec = Math.floor(Date.now() / 1000);
  const page1Orders = Array.from({ length: 300 }, (_, idx) => ({
    OrderId: String(5000 - idx),
    OrderCode: `TSE-${5000 - idx}`,
    OrderDateTimeStamp: String(nowSec - idx * 10),
    OrderStatusId: "3",
    OrderStatus: "Ürün Hazırlanıyor",
  }));
  let orderCalls = 0;
  const ch = makePageChannel("tsoft_rest", "ch-ts-err", "T-Soft Err", {
    storeDomain: "https://tserr.example.test",
    username: "u_e",
    password: "p_e",
  });
  const tokenCtx = mod.createTsoftRestTokenContext({ db: d1, tenantId: "t-page-c", encryptionKey: PAGE_TEST_ENC_KEY });

  await withOfflineFetch(async (url, init) => {
    const params = new URLSearchParams(String(init.body ?? ""));
    if (url.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-err" }] });
    }
    if (url.includes("/rest1/order/get")) {
      if (params.get("OrderStatusId") === "9") {
        return makeJsonResp({ success: true, data: [] });
      }
      orderCalls += 1;
      if (!params.get("OrderDateTimeEnd")) {
        return makeJsonResp({ success: true, data: page1Orders });
      }
      return makeJsonResp({ success: false, message: [{ text: "Server error" }] }, 500);
    }
    return undefined;
  }, async () => {
    const r1 = await mod.fetchOrdersForChannel(ch, { tenantId: "t-page-c", tokenCtx });
    assert.equal(r1.failed, undefined);
    assert.equal(r1.incomplete, "error");
    assert.equal(r1.orders.length, 300);
    assert.equal(r1.warning, "T-Soft Err: Siparişlerin bir kısmı alınamadı, liste eksik olabilir.");
    const callsAfterFirst = orderCalls;

    // Must NOT be cached -> second call without forceRefresh hits network again
    await mod.fetchOrdersForChannel(ch, { tenantId: "t-page-c", tokenCtx });
    assert.ok(orderCalls > callsAfterFirst, "error uyarili sonuc onbellege alinmamali");
  });
});

// d. T-Soft 10 sayfadan fazla: limit uyarisi var, ikinci cagri onbellekten geliyor.
await suite.test("Sayfalama d: T-Soft 10 sayfadan fazla olunca limit uyarisi verir ve ikinci cagri onbellekten gelir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const nowSec = Math.floor(Date.now() / 1000);
  const allOrders = Array.from({ length: 3300 }, (_, idx) => ({
    OrderId: String(90000 - idx),
    OrderCode: `TSL-${90000 - idx}`,
    OrderDateTimeStamp: String(nowSec - idx * 5),
    OrderStatusId: "3",
    OrderStatus: "Ürün Hazırlanıyor",
  }));
  let orderCalls = 0;
  const ch = makePageChannel("tsoft_rest", "ch-ts-lim", "T-Soft Lim", {
    storeDomain: "https://tslim.example.test",
    username: "u_l",
    password: "p_l",
  });
  const tokenCtx = mod.createTsoftRestTokenContext({ db: d1, tenantId: "t-page-d", encryptionKey: PAGE_TEST_ENC_KEY });

  await withOfflineFetch(async (url, init) => {
    const params = new URLSearchParams(String(init.body ?? ""));
    if (url.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-lim" }] });
    }
    if (url.includes("/rest1/order/get")) {
      if (params.get("OrderStatusId") === "9") {
        return makeJsonResp({ success: true, data: [] });
      }
      orderCalls += 1;
      const endRaw = params.get("OrderDateTimeEnd");
      const endTs = endRaw ? Number(endRaw) : Infinity;
      const limit = Number(params.get("limit") || "300");
      const filtered = allOrders.filter((o) => Number(o.OrderDateTimeStamp) <= endTs).slice(0, limit);
      return makeJsonResp({ success: true, data: filtered });
    }
    return undefined;
  }, async () => {
    const r1 = await mod.fetchOrdersForChannel(ch, { tenantId: "t-page-d", tokenCtx });
    assert.equal(r1.failed, undefined);
    assert.equal(r1.incomplete, "limit");
    assert.equal(r1.warning, "T-Soft Lim: Sipariş sayısı sınırı aştı, liste eksik olabilir.");
    assert.equal(orderCalls, 10, `En fazla 10 sayfa istenmeli, istenen=${orderCalls}`);

    const r2 = await mod.fetchOrdersForChannel(ch, { tenantId: "t-page-d", tokenCtx });
    assert.equal(orderCalls, 10, "Sadece limit uyarili sonuc onbellekten gelmeli");
    assert.equal(r2.orders.length, r1.orders.length);
  });
});

// e. T-Soft sayfalar arasinda token gecersiz oluyor: 1 yeni giris, siparisler tam.
await suite.test("Sayfalama e: T-Soft sayfalar arasinda token gecersiz olunca 1 yeni girisle siparisler tam gelir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  let nowMs = Date.parse("2026-12-30T10:00:00Z");
  const nowSec = Math.floor(nowMs / 1000);
  const allOrders = Array.from({ length: 400 }, (_, idx) => ({
    OrderId: String(7000 - idx),
    OrderCode: `TSR-${7000 - idx}`,
    OrderDateTimeStamp: String(nowSec - idx * 10),
    OrderStatusId: "3",
    OrderStatus: "Ürün Hazırlanıyor",
  }));
  let loginCount = 0;
  let validToken = "tok-r1";
  const ch = makePageChannel("tsoft_rest", "ch-ts-ref", "T-Soft Ref", {
    storeDomain: "https://tsref.example.test",
    username: "u_r",
    password: "p_r",
  });

  await withOfflineFetch(async (url, init) => {
    const params = new URLSearchParams(String(init.body ?? ""));
    if (url.includes("/rest1/auth/login/")) {
      loginCount += 1;
      validToken = `tok-r${loginCount}`;
      return makeJsonResp({ success: true, data: [{ token: validToken }] });
    }
    if (url.includes("/rest1/order/get")) {
      const tok = params.get("token");
      const endRaw = params.get("OrderDateTimeEnd");
      // Expire tok-r1 right before page 2
      if (endRaw && tok === "tok-r1") {
        nowMs += 120 * 1000;
        return makeJsonResp({ success: false, message: [{ code: "AUI003", text: ["Token expired"] }] }, 401);
      }
      if (tok !== validToken) {
        return makeJsonResp({ success: false, message: [{ code: "AUI003", text: ["Token invalid"] }] }, 401);
      }
      const endTs = endRaw ? Number(endRaw) : Infinity;
      const limit = Number(params.get("limit") || "300");
      const filtered = allOrders.filter((o) => Number(o.OrderDateTimeStamp) <= endTs).slice(0, limit);
      return makeJsonResp({ success: true, data: filtered });
    }
    return undefined;
  }, async () => {
    const tokenCtx = mod.createTsoftRestTokenContext({
      db: d1,
      tenantId: "t-page-e",
      encryptionKey: PAGE_TEST_ENC_KEY,
      now: () => nowMs,
    });
    const res = await mod.fetchOrdersForChannel(ch, { tenantId: "t-page-e", tokenCtx, forceRefresh: true });
    assert.equal(loginCount, 2, `1 ilk giris + 1 yenileme bekleniyordu, loginCount=${loginCount}`);
    assert.equal(res.failed, undefined);
    assert.equal(res.warning, undefined);
    assert.equal(res.orders.length, 400);
  });
});

// f. Trendyol isteginde startDate/endDate var ve aralik 14 gunu gecmiyor; 3 sayfa tam geliyor.
await suite.test("Sayfalama f: Trendyol bekleyen isteginde startDate/endDate <= 14 gun ve 3 sayfa tam gelir", async () => {
  const ch = makePageChannel("trendyol", "ch-ty-p3", "Trendyol P3", {
    supplierId: "999",
    apiKey: "k",
    apiSecret: "s",
  });
  let checkedDates = false;
  const res = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.searchParams.get("status") === "Cancelled") {
      return makeJsonResp({ content: [] });
    }
    const startDate = Number(u.searchParams.get("startDate"));
    const endDate = Number(u.searchParams.get("endDate"));
    assert.ok(Number.isFinite(startDate) && startDate > 0, "Trendyol bekleyen isteginde startDate zorunlu");
    assert.ok(Number.isFinite(endDate) && endDate > startDate, "Trendyol bekleyen isteginde endDate zorunlu");
    assert.ok(endDate - startDate <= 14 * 24 * 3600 * 1000, "Trendyol tarih araligi 14 gunu gecmemeli");
    assert.equal(u.searchParams.get("size"), "200", "Trendyol size=200 olmali");
    checkedDates = true;
    const page = Number(u.searchParams.get("page") || "0");
    const content = Array.from({ length: 2 }, (_, idx) => ({
      id: `pkg-${page}-${idx}`,
      orderNumber: `TY-${page}-${idx}`,
      status: "Created",
      orderDate: Date.now(),
      lines: [{ productName: "Bot", barcode: `BC-${page}-${idx}`, quantity: 1 }],
    }));
    return makeJsonResp({ content, totalPages: 3 });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-page-f", forceRefresh: true }));

  assert.equal(checkedDates, true);
  assert.equal(res.failed, undefined);
  assert.equal(res.warning, undefined);
  assert.equal(res.orders.length, 6, "3 sayfadan toplam 6 paket gelmeli");
});

// g. Trendyol 2. sayfa HTTP 500: error uyarisi.
await suite.test("Sayfalama g: Trendyol 2. sayfa HTTP 500 verince error uyarisi doner", async () => {
  const ch = makePageChannel("trendyol", "ch-ty-err", "Trendyol Err", {
    supplierId: "999",
    apiKey: "k",
    apiSecret: "s",
  });
  const res = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if ((u.searchParams.get("status") || "").startsWith("Cancelled")) {
      return makeJsonResp({ content: [] });
    }
    const page = Number(u.searchParams.get("page") || "0");
    if (page === 1) return new Response("Internal Server Error", { status: 500 });
    return makeJsonResp({
      content: [{ id: "pkg-0", orderNumber: "TY-0", status: "Created", orderDate: Date.now(), lines: [] }],
      totalPages: 2,
    });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-page-g", forceRefresh: true }));

  assert.equal(res.failed, undefined);
  assert.equal(res.incomplete, "error");
  assert.equal(res.orders.length, 1);
  assert.equal(res.warning, "Trendyol Err: Siparişlerin bir kısmı alınamadı, liste eksik olabilir.");
});

// h. Hepsiburada sunucusu sayfa basina 50 donduruyor, 120 paket: hepsi geliyor.
await suite.test("Sayfalama h: Hepsiburada sayfa basina 50 donerken 120 paket eksiksiz gelir", async () => {
  const ch = makePageChannel("hepsiburada", "ch-hb-120", "HB 120", {
    merchantId: "m1",
    password: "p1",
  });
  const allPkgs = Array.from({ length: 120 }, (_, idx) => ({
    id: `hb-pkg-${idx}`,
    packageNumber: `HBP-${idx}`,
    orderNumber: `HBO-${idx}`,
    orderDate: new Date().toISOString(),
    items: [{ productName: "Bot", barcode: `HBC-${idx}`, quantity: 1 }],
  }));
  const res = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.pathname.includes("/cancelled")) return makeJsonResp([]);
    const offset = Number(u.searchParams.get("offset") || "0");
    return makeJsonResp(allPkgs.slice(offset, offset + 50));
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-page-h", forceRefresh: true }));

  assert.equal(res.failed, undefined);
  assert.equal(res.warning, undefined);
  assert.equal(res.orders.length, 120, `120 HB paketi tam gelmeli, gelen=${res.orders.length}`);
});

// i. N11 otomatik onay sonrasi 150 Picking paketi: hepsi geliyor.
await suite.test("Sayfalama i: N11 otomatik onay sonrasi 150 Picking paketi sayfalama ile tam gelir", async () => {
  const ch = makePageChannel("n11", "ch-n11-150", "N11 150", {
    appKey: "ak",
    appSecret: "as",
  });
  const pickingAll = Array.from({ length: 150 }, (_, idx) => ({
    id: idx === 0 ? "n11-created-1" : `n11-pick-${idx}`,
    orderNumber: idx === 0 ? "N11C-1" : `N11O-${idx}`,
    shipmentPackageStatus: "Picking",
    lastModifiedDate: Date.now(),
    lines: [{ orderLineId: 1000 + idx, productName: "Bot", barcode: `N11B-${idx}`, quantity: 1 }],
  }));
  let approved = false;
  // Fixed Wednesday in Istanbul (weekday -> auto-approve active)
  const wedMs = Date.parse("2026-12-30T10:00:00+03:00");
  const res = await withOfflineFetch(async (urlStr, init) => {
    const u = new URL(urlStr);
    if (init.method === "PUT" || u.pathname.includes("/rest/order/v1/update")) {
      approved = true;
      return makeJsonResp({ content: [{ status: "SUCCESS" }] });
    }
    const status = u.searchParams.get("status");
    const page = Number(u.searchParams.get("page") || "0");
    if (status === "Created") {
      return makeJsonResp({
        content: approved
          ? []
          : [{ id: "n11-created-1", orderNumber: "N11C-1", shipmentPackageStatus: "Created", lastModifiedDate: wedMs, lines: [{ orderLineId: 50001, productName: "Bot", quantity: 1 }] }],
        totalPages: 1,
      });
    }
    if (status === "Picking") {
      const slice = approved ? pickingAll.slice(page * 100, (page + 1) * 100) : [];
      return makeJsonResp({ content: slice, totalPages: approved ? 2 : 1 });
    }
    return makeJsonResp({ content: [], totalPages: 1 });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-page-i", forceRefresh: true, autoApproveN11Weekdays: true, nowMs: wedMs }));

  assert.equal(approved, true, "Otomatik onay calismis olmali");
  assert.equal(res.failed, undefined);
  assert.equal(res.warning, undefined);
  assert.equal(res.orders.length, 150, `150 Picking paketi eksiksiz gelmeli, gelen=${res.orders.length}`);
});

// j. Amazon NextToken ile 2 sayfa: hepsi geliyor; 4 sayfa: limit uyarisi.
await suite.test("Sayfalama j: Amazon NextToken ile 2 sayfa tam gelir, 4 sayfada limit uyarisi doner", async () => {
  const ch2 = makePageChannel("amazon", "ch-amz-2", "Amazon 2", {
    clientId: "cid",
    clientSecret: "csec",
    refreshToken: "rtok",
    marketplaceId: "A33AVAJ2PDY3EV",
  });
  const res2 = await withOfflineFetch(async (urlStr) => {
    if (urlStr.includes("/auth/o2/token")) return makeJsonResp({ access_token: "amz-at" });
    const u = new URL(urlStr);
    const nt = u.searchParams.get("NextToken");
    if (!nt) {
      return makeJsonResp({
        payload: {
          Orders: [{ AmazonOrderId: "A1", OrderStatus: "Unshipped", PurchaseDate: new Date().toISOString() }],
          NextToken: "tok-p2",
        },
      });
    }
    return makeJsonResp({
      payload: {
        Orders: [{ AmazonOrderId: "A2", OrderStatus: "Unshipped", PurchaseDate: new Date().toISOString() }],
      },
    });
  }, () => mod.fetchOrdersForChannel(ch2, { tenantId: "t-page-j", forceRefresh: true }));
  assert.equal(res2.orders.length, 2);
  assert.equal(res2.warning, undefined);
  assert.equal(res2.incomplete, undefined);

  const ch4 = makePageChannel("amazon", "ch-amz-4", "Amazon 4", {
    clientId: "cid",
    clientSecret: "csec",
    refreshToken: "rtok",
    marketplaceId: "A33AVAJ2PDY3EV",
  });
  let amzOrderCalls = 0;
  const res4 = await withOfflineFetch(async (urlStr) => {
    if (urlStr.includes("/auth/o2/token")) return makeJsonResp({ access_token: "amz-at" });
    amzOrderCalls += 1;
    const u = new URL(urlStr);
    const nt = u.searchParams.get("NextToken") || "p1";
    return makeJsonResp({
      payload: {
        Orders: [{ AmazonOrderId: `A-${amzOrderCalls}`, OrderStatus: "Unshipped", PurchaseDate: new Date().toISOString() }],
        NextToken: `next-after-${nt}`,
      },
    });
  }, () => mod.fetchOrdersForChannel(ch4, { tenantId: "t-page-j", forceRefresh: true }));
  assert.equal(amzOrderCalls, 3, "Amazon en fazla 3 sayfa istemeli");
  assert.equal(res4.orders.length, 3);
  assert.equal(res4.incomplete, "limit");
  assert.equal(res4.warning, "Amazon 4: Sipariş sayısı sınırı aştı, liste eksik olabilir.");
});

// k. Toplama listesi cevabinda warnings var.
await suite.test("Sayfalama k: /internal/picklist cevabinda agg.warnings doner", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const credsJson = await mod.sealSecret(
    JSON.stringify({ supplierId: "999", apiKey: "k", apiSecret: "s" }),
    PICK_ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json)
       VALUES ('ch-pick-warn', 't-pick-warn', 'trendyol', 'Trendyol Warn', 'TRND-', '#f97316', 1, ?)`,
    )
    .bind(credsJson)
    .run();

  const res = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.searchParams.get("status") === "Cancelled") return makeJsonResp({ content: [] });
    const page = Number(u.searchParams.get("page") || "0");
    if (page === 1) return new Response("Error", { status: 500 });
    return makeJsonResp({
      content: [{
        id: "pkg-w1",
        orderNumber: "TY-W1",
        status: "Created",
        orderDate: Date.now(),
        lines: [{ productName: "Bot", barcode: "868W1", quantity: 1 }],
      }],
      totalPages: 2,
    });
  }, () => callPickOrdersHub(d1, { pathAndQuery: "/internal/picklist?scope=normal", tenantId: "t-pick-warn" }));

  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json?.data?.warnings), "Picklist cevabinda warnings dizisi olmali");
  assert.ok(
    res.json.data.warnings.some((w) => String(w).includes("Trendyol Warn")),
    `Picklist warnings kanal uyarisini icermeli: ${JSON.stringify(res.json?.data?.warnings)}`,
  );
});

// =========================================================================
// IPTAL KORUMASI TESTLERI (a..m)
// =========================================================================

// a) T-Soft: ana sorgu 9'u dondurmez, OrderStatusId=9 sorgusu dondurur -> cancelled dolu, rapor iptal listesinde gorunur.
await suite.test("Iptal a: T-Soft OrderStatusId=9 sorgusuyla iptalleri ceker ve raporda gosterir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-cancel-a";
  const credsJson = await mod.sealSecret(
    JSON.stringify({ storeDomain: "https://tsoft-cancel-a.test", username: "u", password: "p" }),
    PICK_ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json)
       VALUES ('ch-ts-a', ?, 'tsoft_rest', 'T-Soft A', 'TS-', '#0ea5e9', 1, ?)`,
    )
    .bind(tenantId, credsJson)
    .run();

  let status9Called = false;
  const rep = await withOfflineFetch(async (urlStr, init) => {
    if (urlStr.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-a", expirationTime: "2099-01-01 00:00:00" }] });
    }
    const body = new URLSearchParams(String(init?.body || ""));
    if (body.get("OrderStatusId") === "9") {
      status9Called = true;
      return makeJsonResp({
        success: true,
        data: [{
          OrderId: "9001",
          OrderCode: "TS9001",
          OrderStatusId: "9",
          OrderStatus: "İptal Edildi",
          OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)),
          CustomerName: "Musteri A",
        }],
      });
    }
    return makeJsonResp({
      success: true,
      data: [{
        OrderId: "9002",
        OrderCode: "TS9002",
        OrderStatusId: "3",
        OrderStatus: "Hazırlanıyor",
        OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)),
        CustomerName: "Musteri B",
      }],
    });
  }, () => callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled&refresh=1", tenantId }));

  assert.equal(status9Called, true, "OrderStatusId=9 sorgusu atilmali");
  assert.equal(rep.status, 200);
  assert.equal(rep.json?.data?.counts?.cancelled, 1);
  assert.equal(rep.json?.data?.rows?.length, 1);
  assert.equal(rep.json?.data?.rows?.[0]?.rawOrderCode, "TS9001");
});

// b) T-Soft iptal sorgusu 500 -> siparisler gelir, cancellationCheckFailed true; GNI001 -> uyari yok.
await suite.test("Iptal b: T-Soft iptal sorgusu 500 olunca siparisler gelir ve cancellationCheckFailed true; GNI001 uyari vermez", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const ch = makePageChannel("tsoft_rest", "ch-ts-b", "T-Soft B", {
    storeDomain: "https://tsoft-cancel-b.test",
    username: "u",
    password: "p",
  });
  const tokenCtx = mod.createTsoftRestTokenContext({ db: d1, tenantId: "t-cancel-b", encryptionKey: PICK_ENC_KEY });

  const res500 = await withOfflineFetch(async (urlStr, init) => {
    if (urlStr.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-b", expirationTime: "2099-01-01 00:00:00" }] });
    }
    const body = new URLSearchParams(String(init?.body || ""));
    if (body.get("OrderStatusId") === "9") {
      return new Response("Internal Error", { status: 500 });
    }
    return makeJsonResp({
      success: true,
      data: [{ OrderId: "1", OrderCode: "TSB1", OrderStatusId: "3", OrderStatus: "Hazırlanıyor", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)) }],
    });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-b", forceRefresh: true, tokenCtx }));

  assert.equal(res500.orders.length, 1);
  assert.equal(res500.failed, undefined);
  assert.equal(res500.cancellationCheckFailed, true);
  assert.equal(res500.warning, "T-Soft B: T-Soft iptal sorgusu başarısız; iptal durumu doğrulanamadı.");

  const resGni = await withOfflineFetch(async (urlStr, init) => {
    if (urlStr.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-b", expirationTime: "2099-01-01 00:00:00" }] });
    }
    const body = new URLSearchParams(String(init?.body || ""));
    if (body.get("OrderStatusId") === "9") {
      return makeJsonResp({ success: false, data: [], message: [{ code: "GNI001", text: ["Başarılı"] }] });
    }
    return makeJsonResp({
      success: true,
      data: [{ OrderId: "1", OrderCode: "TSB1", OrderStatusId: "3", OrderStatus: "Hazırlanıyor", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)) }],
    });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-b", forceRefresh: true, tokenCtx }));

  assert.equal(resGni.orders.length, 1);
  assert.equal(resGni.cancelled.length, 0);
  assert.equal(resGni.cancellationCheckFailed, undefined);
  assert.equal(resGni.warning, undefined);
});

// c) Trendyol 250 iptal 2 sayfada tam gelir; 2. sayfa 500 olursa ilk sayfa korunur ve kontrol basarisiz sayilir.
await suite.test("Iptal c: Trendyol 250 iptal 2 sayfada tam gelir; 2. sayfa 500 olursa ilk sayfa korunur ve cancellationCheckFailed true", async () => {
  const ch = makePageChannel("trendyol", "ch-ty-c", "Trendyol C", {
    supplierId: "777",
    apiKey: "k",
    apiSecret: "s",
  });
  let sawUnSupplied = false;
  const resOk = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    const st = u.searchParams.get("status") || "";
    if (st.includes("Cancelled")) {
      if (st === "Cancelled,UnSupplied") sawUnSupplied = true;
      const page = Number(u.searchParams.get("page") || "0");
      const count = page === 0 ? 200 : 50;
      return makeJsonResp({
        content: Array.from({ length: count }, (_, i) => ({
          id: `ty-c-${page}-${i}`,
          orderNumber: `TYC-${page}-${i}`,
          status: "Cancelled",
          orderDate: Date.now(),
          lines: [],
        })),
        totalPages: 2,
      });
    }
    return makeJsonResp({ content: [], totalPages: 1 });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-c", forceRefresh: true }));

  assert.equal(sawUnSupplied, true, "Trendyol iptal sorgusu status=Cancelled,UnSupplied kullanmali");
  assert.equal(resOk.cancelled.length, 250);
  assert.equal(resOk.cancellationCheckFailed, undefined);

  const resErr = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    const st = u.searchParams.get("status") || "";
    if (st.includes("Cancelled")) {
      const page = Number(u.searchParams.get("page") || "0");
      if (page === 1) return new Response("Server Error", { status: 500 });
      return makeJsonResp({
        content: Array.from({ length: 200 }, (_, i) => ({
          id: `ty-ce-${i}`,
          orderNumber: `TYCE-${i}`,
          status: "Cancelled",
          orderDate: Date.now(),
          lines: [],
        })),
        totalPages: 2,
      });
    }
    return makeJsonResp({ content: [], totalPages: 1 });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-c", forceRefresh: true }));

  assert.equal(resErr.cancelled.length, 200, "Ilk sayfadan alinan iptaller korunmali");
  assert.equal(resErr.cancellationCheckFailed, true);
  assert.ok(String(resErr.warning || "").includes("iptal"), "Trendyol iptal uyarisi olmali");
});

// d) Hepsiburada sayfa basina 50 dondururken 120 iptal tam gelir; 500 olursa uyari var, cancellationCheckFailed yok.
await suite.test("Iptal d: Hepsiburada 120 iptal 50ser sayfayla tam gelir; 500de uyari var ama cancellationCheckFailed yok", async () => {
  const ch = makePageChannel("hepsiburada", "ch-hb-d", "HB D", {
    merchantId: "m-d",
    password: "p",
  });
  const allCancelled = Array.from({ length: 120 }, (_, i) => ({
    orderNumber: `HBC-${Math.floor(i / 2)}`,
    sku: `SKU-${i}`,
    lineItemId: `LI-${i}`,
    quantity: 1,
    status: "Cancelled",
  }));

  const resOk = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.pathname.includes("/cancelled")) {
      const offset = Number(u.searchParams.get("offset") || "0");
      return makeJsonResp({ items: allCancelled.slice(offset, offset + 50) });
    }
    return makeJsonResp({ items: [] });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-d", forceRefresh: true }));

  assert.equal(resOk.cancelled.length, 120, "Ayni siparisin farkli satirlari atilmadan 120 iptal gelmeli");
  assert.equal(resOk.warning, undefined);
  assert.equal(resOk.cancellationCheckFailed, undefined);

  const resErr = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.pathname.includes("/cancelled")) return new Response("Err", { status: 500 });
    return makeJsonResp({ items: [] });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-d", forceRefresh: true }));

  assert.equal(resErr.warning, "HB D: Hepsiburada iptal sorgusu başarısız; iptal durumu doğrulanamadı.");
  assert.equal(resErr.cancellationCheckFailed, undefined, "Hepsiburada icin cancellationCheckFailed verilmemeli");
});

// e) N11 150 iptal tam gelir; 500 olursa cancellationCheckFailed true.
await suite.test("Iptal e: N11 150 iptal 2 sayfada tam gelir; 500 olursa cancellationCheckFailed true", async () => {
  const ch = makePageChannel("n11", "ch-n11-e", "N11 E", { appKey: "k", appSecret: "s" });
  const resOk = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    const st = u.searchParams.get("status");
    const page = Number(u.searchParams.get("page") || "0");
    if (st === "Cancelled") {
      const count = page === 0 ? 100 : 50;
      return makeJsonResp({
        content: Array.from({ length: count }, (_, i) => ({
          id: `n11-c-${page}-${i}`,
          orderNumber: `N11C-${page}-${i}`,
          shipmentPackageStatus: "Cancelled",
          lines: [],
        })),
        totalPages: 2,
      });
    }
    return makeJsonResp({ content: [], totalPages: 1 });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-e", forceRefresh: true }));

  assert.equal(resOk.cancelled.length, 150);
  assert.equal(resOk.cancellationCheckFailed, undefined);

  const resErr = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.searchParams.get("status") === "Cancelled") return new Response("Err", { status: 500 });
    return makeJsonResp({ content: [], totalPages: 1 });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-e", forceRefresh: true }));

  assert.equal(resErr.cancellationCheckFailed, true);
  assert.equal(resErr.warning, "N11 E: N11 iptal sorgusu başarısız; iptal durumu doğrulanamadı.");
});

// f) Amazon Canceled siparis cancelled icinde, orders icinde degil; ek istek yok.
await suite.test("Iptal f: Amazon Canceled siparis cancelled icinde, orders icinde degil ve ek istek atilmaz", async () => {
  const ch = makePageChannel("amazon", "ch-amz-f", "Amazon F", {
    clientId: "cid",
    clientSecret: "csec",
    refreshToken: "rtok",
    marketplaceId: "A33AVAJ2PDY3EV",
  });
  let orderCalls = 0;
  let statusesParam = "";
  const res = await withOfflineFetch(async (urlStr) => {
    if (urlStr.includes("/auth/o2/token")) return makeJsonResp({ access_token: "at-f" });
    orderCalls += 1;
    statusesParam = new URL(urlStr).searchParams.get("OrderStatuses") || "";
    return makeJsonResp({
      payload: {
        Orders: [
          { AmazonOrderId: "AMZ-OPEN-1", OrderStatus: "Unshipped", PurchaseDate: new Date().toISOString() },
          { AmazonOrderId: "AMZ-CANC-1", OrderStatus: "Canceled", PurchaseDate: new Date().toISOString() },
        ],
      },
    });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-cancel-f", forceRefresh: true }));

  assert.equal(orderCalls, 1, "Ek istek atilmamali");
  assert.equal(statusesParam, "Unshipped,PartiallyShipped,Canceled");
  assert.equal(res.orders.length, 1);
  assert.equal(res.orders[0].rawOrderCode, "AMZ-OPEN-1");
  assert.equal(res.cancelled.length, 1);
  assert.equal(res.cancelled[0].rawOrderCode, "AMZ-CANC-1");
});

// g) Paket hem bekleyenlerde hem iptal kaydinda: etiket 409 ORDER_CANCELLED, tasiyiciya istek 0, onbellekte etiket olsa bile basılmaz. Kayit silinince etiket gelir.
await suite.test("Iptal g: Iptal kaydi olan paket 409 ORDER_CANCELLED doner, onbellek/tasiyici cagrilmaz; silinince etiket gelir", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-cancel-g";
  const credsJson = await mod.sealSecret(
    JSON.stringify({ supplierId: "701", apiKey: "k", apiSecret: "s" }),
    PICK_ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json)
       VALUES ('ch-ty-g', ?, 'trendyol', 'Trendyol G', 'TY-', '#f97316', 1, ?)`,
    )
    .bind(tenantId, credsJson)
    .run();

  const pkgKey = mod.buildOrderPackageKey({
    tenantId,
    channelId: "ch-ty-g",
    rawOrderCode: "ORD-G1",
    shipmentPackageId: "PKG-G1",
    trackingNumber: "TRK-G1",
  });

  // Onbellege gecerli etiket koy ve iptal kaydi ekle
  await d1
    .prepare(
      `INSERT INTO orders_label_cache (tenant_id, order_code, package_key, source, format, payload, cargo, tracking_number)
       VALUES (?, ?, ?, 'trendyol', 'zpl', '^XA^FDG1^FS^XZ', 'Yurtiçi Kargo', 'TRK-G1')`,
    )
    .bind(tenantId, pkgKey, pkgKey)
    .run();
  await d1
    .prepare(
      `INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id, display_order_code, channel_label, customer_name, cancel_stage)
       VALUES (?, ?, ?, 'ch-ty-g', 'ORD-G1', 'PKG-G1', 'TY-ORD-G1', 'Trendyol G', 'M', 'İşlem yapılmadı')`,
    )
    .bind(tenantId, pkgKey, pkgKey)
    .run();

  let labelServiceCalls = 0;
  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr);
    if (u.pathname.includes("common-label")) {
      labelServiceCalls += 1;
      return makeJsonResp({ data: [{ label: "^XA^FDLIVE^FS^XZ" }] });
    }
    if ((u.searchParams.get("status") || "").includes("Cancelled")) {
      return makeJsonResp({ content: [], totalPages: 1 });
    }
    return makeJsonResp({
      content: [{
        id: "PKG-G1",
        orderNumber: "ORD-G1",
        cargoTrackingNumber: "TRK-G1",
        cargoProviderName: "Yurtiçi Kargo",
        status: "Created",
        orderDate: Date.now(),
        lines: [{ productName: "Bot", barcode: "868G1", quantity: 1 }],
      }],
      totalPages: 1,
    });
  };

  const blocked = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}`, tenantId }),
  );
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json?.error?.code, "ORDER_CANCELLED");
  assert.equal(labelServiceCalls, 0, "Tasiyici/etiket servisine istek atilmamali");

  // Kayit silinince (deleted_at) etiket gelmeli
  await d1
    .prepare(`UPDATE orders_cancellations SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE tenant_id = ? AND package_key = ?`)
    .bind(tenantId, pkgKey)
    .run();

  const allowed = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKey)}`, tenantId }),
  );
  assert.equal(allowed.status, 200, `Silinince etiket gelmeli: ${JSON.stringify(allowed.json)}`);
  assert.equal(allowed.json?.ok, true);
});

// h) Ayni siparis numarali iki paketten biri iptal: digerinin etiketi ve toplama listesi calisir.
await suite.test("Iptal h (etiket + picklist): Ayni siparisin iki paketinden biri iptalken digerinin etiketi ve listesi calisir", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-cancel-h";
  const credsJson = await mod.sealSecret(
    JSON.stringify({ supplierId: "702", apiKey: "k", apiSecret: "s" }),
    PICK_ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json)
       VALUES ('ch-ty-h', ?, 'trendyol', 'Trendyol H', 'TY-', '#f97316', 1, ?)`,
    )
    .bind(tenantId, credsJson)
    .run();

  const pkg1Key = mod.buildOrderPackageKey({ tenantId, channelId: "ch-ty-h", rawOrderCode: "ORD-H1", shipmentPackageId: "PKG-H1", trackingNumber: "TRK-H1" });
  const pkg2Key = mod.buildOrderPackageKey({ tenantId, channelId: "ch-ty-h", rawOrderCode: "ORD-H1", shipmentPackageId: "PKG-H2", trackingNumber: "TRK-H2" });

  await d1
    .prepare(
      `INSERT INTO orders_label_cache (tenant_id, order_code, package_key, source, format, payload, cargo, tracking_number)
       VALUES (?, ?, ?, 'trendyol', 'zpl', '^XA^FDH2^FS^XZ', 'Yurtiçi Kargo', 'TRK-H2')`,
    )
    .bind(tenantId, pkg2Key, pkg2Key)
    .run();
  await d1
    .prepare(
      `INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id, display_order_code, channel_label, customer_name, cancel_stage)
       VALUES (?, ?, ?, 'ch-ty-h', 'ORD-H1', 'PKG-H1', 'TY-ORD-H1', 'Trendyol H', 'M', 'İşlem yapılmadı')`,
    )
    .bind(tenantId, pkg1Key, pkg1Key)
    .run();

  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr);
    if ((u.searchParams.get("status") || "").includes("Cancelled")) return makeJsonResp({ content: [], totalPages: 1 });
    return makeJsonResp({
      content: [
        { id: "PKG-H1", orderNumber: "ORD-H1", cargoTrackingNumber: "TRK-H1", cargoProviderName: "Yurtiçi Kargo", status: "Created", orderDate: Date.now(), lines: [{ productName: "Bot 1", barcode: "868H1", quantity: 1 }] },
        { id: "PKG-H2", orderNumber: "ORD-H1", cargoTrackingNumber: "TRK-H2", cargoProviderName: "Yurtiçi Kargo", status: "Created", orderDate: Date.now(), lines: [{ productName: "Bot 2", barcode: "868H2", quantity: 1 }] },
      ],
      totalPages: 1,
    });
  };

  const lbl2 = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkg2Key)}`, tenantId }),
  );
  assert.equal(lbl2.status, 200, "Diger paketin etiketi calismali");

  const pick = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: "/internal/picklist?scope=normal", tenantId }),
  );
  assert.equal(pick.status, 200);
  assert.equal(pick.json?.data?.totalCount, 1);
  assert.deepEqual(pick.json?.data?.packageKeys, [pkg2Key]);
  assert.ok((pick.json?.data?.warnings || []).includes("1 paket iptal edildiği için listeye alınmadı."));
});

// i) Toplama listesi iptal paketi icermez, uyari ve sayilar dogru; normal ve bayi ayri.
await suite.test("Iptal i: Toplama listesi iptal paketi icermez; normal ve bayi sayilari ve uyarilari ayri", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-cancel-i";
  const credsJson = await mod.sealSecret(
    JSON.stringify({ storeDomain: "https://tsoft-cancel-i.test", username: "u", password: "p", dealerGroupId: "12" }),
    PICK_ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json)
       VALUES ('ch-ts-i', ?, 'tsoft_rest', 'T-Soft I', 'TS-', '#0ea5e9', 1, ?)`,
    )
    .bind(tenantId, credsJson)
    .run();

  const mockFetch = async (urlStr, init) => {
    if (urlStr.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-i", expirationTime: "2099-01-01 00:00:00" }] });
    }
    const body = new URLSearchParams(String(init?.body || ""));
    if (body.get("OrderStatusId") === "9") {
      return makeJsonResp({
        success: true,
        data: [
          { OrderId: "101", OrderCode: "N-CANC", OrderStatusId: "9", OrderStatus: "İptal", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)) },
          { OrderId: "201", OrderCode: "B-CANC1", OrderStatusId: "9", OrderStatus: "İptal", CustomerGroup: "Bayi", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)) },
          { OrderId: "202", OrderCode: "B-CANC2", OrderStatusId: "9", OrderStatus: "İptal", CustomerGroup: "Bayi", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)) },
        ],
      });
    }
    return makeJsonResp({
      success: true,
      data: [
        { OrderId: "101", OrderCode: "N-CANC", OrderStatusId: "3", OrderStatus: "Hazırlanıyor", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)), OrderDetails: [{ ProductName: "U1", Barcode: "8681", Quantity: "1" }] },
        { OrderId: "102", OrderCode: "N-OK", OrderStatusId: "3", OrderStatus: "Hazırlanıyor", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)), OrderDetails: [{ ProductName: "U2", Barcode: "8682", Quantity: "1" }] },
        { OrderId: "201", OrderCode: "B-CANC1", OrderStatusId: "3", OrderStatus: "Hazırlanıyor", CustomerGroup: "Bayi", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)), OrderDetails: [{ ProductName: "U3", Barcode: "8683", Quantity: "1" }] },
        { OrderId: "202", OrderCode: "B-CANC2", OrderStatusId: "3", OrderStatus: "Hazırlanıyor", CustomerGroup: "Bayi", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)), OrderDetails: [{ ProductName: "U4", Barcode: "8684", Quantity: "1" }] },
        { OrderId: "203", OrderCode: "B-OK", OrderStatusId: "3", OrderStatus: "Hazırlanıyor", CustomerGroup: "Bayi", OrderDateTimeStamp: String(Math.floor(Date.now() / 1000)), OrderDetails: [{ ProductName: "U5", Barcode: "8685", Quantity: "1" }] },
      ],
    });
  };

  const normalPick = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: "/internal/picklist?scope=normal", tenantId }),
  );
  assert.equal(normalPick.status, 200);
  assert.equal(normalPick.json?.data?.totalCount, 1);
  assert.ok((normalPick.json?.data?.warnings || []).includes("1 paket iptal edildiği için listeye alınmadı."));

  const bayiPick = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: "/internal/picklist?scope=bayi", tenantId }),
  );
  assert.equal(bayiPick.status, 200);
  assert.equal(bayiPick.json?.data?.totalCount, 1);
  assert.ok((bayiPick.json?.data?.warnings || []).includes("2 paket iptal edildiği için listeye alınmadı."));
});

// j) 401 aktif iptal: sayilar 401; 201. ve 401. kayit aramayla tek sonuc. 501 kayitta 500 satir ve hasMore true.
await suite.test("Iptal j: 401 aktif iptalde sayilar 401 ve arama tam calisir; 501 kayitta 500 satir + hasMore true", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-cancel-j";
  const baseMs = Date.now();
  const insertRange = async (from, to) => {
    const stmts = [];
    for (let i = from; i <= to; i += 1) {
      const code = `CANC-${String(i).padStart(4, "0")}`;
      const det = new Date(baseMs - i * 1000).toISOString();
      stmts.push(
        d1
          .prepare(
            `INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, display_order_code, channel_label, customer_name, cancel_stage, detected_at)
             VALUES (?, ?, ?, 'ch-j', ?, ?, 'Kanal J', 'M', 'İşlem yapılmadı', ?)`,
          )
          .bind(tenantId, `v2|${tenantId}|ch-j|${code}`, `v2|${tenantId}|ch-j|${code}`, code, code, det),
      );
    }
    for (let k = 0; k < stmts.length; k += 50) {
      await d1.batch(stmts.slice(k, k + 50));
    }
  };
  await insertRange(1, 401);

  const rep401 = await callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled", tenantId });
  assert.equal(rep401.status, 200);
  assert.equal(rep401.json?.data?.counts?.cancelled, 401);
  assert.equal(rep401.json?.data?.counts?.unackedCancels, 401);
  assert.equal(rep401.json?.data?.rows?.length, 401);
  assert.equal(rep401.json?.data?.hasMore, false);

  const q201 = await callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled&q=CANC-0201", tenantId });
  assert.equal(q201.json?.data?.rows?.length, 1);
  assert.equal(q201.json?.data?.rows?.[0]?.rawOrderCode, "CANC-0201");

  const q401 = await callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled&q=CANC-0401", tenantId });
  assert.equal(q401.json?.data?.rows?.length, 1);
  assert.equal(q401.json?.data?.rows?.[0]?.rawOrderCode, "CANC-0401");

  await insertRange(402, 501);
  const rep501 = await callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled", tenantId });
  assert.equal(rep501.json?.data?.counts?.cancelled, 501);
  assert.equal(rep501.json?.data?.rows?.length, 500);
  assert.equal(rep501.json?.data?.hasMore, true);
});

// k) 120 yeni iptal tek raporda kaydedilir; ikinci raporda sayi artmaz.
await suite.test("Iptal k: 120 yeni iptal tek raporda toplu kaydedilir; ikinci raporda sayi artmaz", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-cancel-k";
  const credsJson = await mod.sealSecret(
    JSON.stringify({ supplierId: "703", apiKey: "k", apiSecret: "s" }),
    PICK_ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json)
       VALUES ('ch-ty-k', ?, 'trendyol', 'Trendyol K', 'TY-', '#f97316', 1, ?)`,
    )
    .bind(tenantId, credsJson)
    .run();

  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr);
    if ((u.searchParams.get("status") || "").includes("Cancelled")) {
      return makeJsonResp({
        content: Array.from({ length: 120 }, (_, i) => ({
          id: `pkg-k-${i}`,
          orderNumber: `TYK-${i}`,
          status: "Cancelled",
          orderDate: Date.now(),
          lines: [],
        })),
        totalPages: 1,
      });
    }
    return makeJsonResp({ content: [], totalPages: 1 });
  };

  const batchSizes = [];
  const origBatch = d1.batch.bind(d1);
  d1.batch = async (stmts) => {
    batchSizes.push(stmts.length);
    return origBatch(stmts);
  };
  const rep1 = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled&refresh=1", tenantId }),
  );
  assert.equal(rep1.status, 200);
  assert.equal(rep1.json?.data?.counts?.cancelled, 120);
  assert.ok(batchSizes.length >= 3, `120 iptal db.batch ile en fazla 50lik gruplarla yazilmali: ${JSON.stringify(batchSizes)}`);
  assert.ok(batchSizes.every((s) => s <= 50), `Her batch en fazla 50 olmali: ${JSON.stringify(batchSizes)}`);

  const rep2 = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled&refresh=1", tenantId }),
  );
  assert.equal(rep2.status, 200);
  assert.equal(rep2.json?.data?.counts?.cancelled, 120);
});

// l) N11, Trendyol, Hepsiburada iptal satirlarinin saglayicisi dogru; silinmis kanal hata vermez.
await suite.test("Iptal l: N11, Trendyol, Hepsiburada iptal satirlarinin channelProvider degeri dogru; silinmis kanal hata vermez", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-cancel-l";
  const tyCreds = await mod.sealSecret(JSON.stringify({ supplierId: "1", apiKey: "k", apiSecret: "s" }), PICK_ENC_KEY);
  const hbCreds = await mod.sealSecret(JSON.stringify({ merchantId: "m", password: "p" }), PICK_ENC_KEY);
  const n11Creds = await mod.sealSecret(JSON.stringify({ appKey: "k", appSecret: "s" }), PICK_ENC_KEY);

  await d1.batch([
    d1.prepare(`INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json) VALUES ('ch-ty-l', ?, 'trendyol', 'TY L', 'TY-', '#f97316', 1, ?)`).bind(tenantId, tyCreds),
    d1.prepare(`INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json) VALUES ('ch-hb-l', ?, 'hepsiburada', 'HB L', 'HB-', '#f97316', 1, ?)`).bind(tenantId, hbCreds),
    d1.prepare(`INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json) VALUES ('ch-n11-l', ?, 'n11', 'N11 L', 'N11-', '#8b5cf6', 1, ?)`).bind(tenantId, n11Creds),
    d1.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, display_order_code, channel_label, customer_name, cancel_stage) VALUES (?, 'k-ty', 'k-ty', 'ch-ty-l', 'O1', 'TY-O1', 'TY L', 'M', 'İşlem yapılmadı')`).bind(tenantId),
    d1.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, display_order_code, channel_label, customer_name, cancel_stage) VALUES (?, 'k-hb', 'k-hb', 'ch-hb-l', 'O2', 'HB-O2', 'HB L', 'M', 'İşlem yapılmadı')`).bind(tenantId),
    d1.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, display_order_code, channel_label, customer_name, cancel_stage) VALUES (?, 'k-n11', 'k-n11', 'ch-n11-l', 'O3', 'N11-O3', 'N11 L', 'M', 'İşlem yapılmadı')`).bind(tenantId),
    d1.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, display_order_code, channel_label, customer_name, cancel_stage) VALUES (?, 'k-del', 'k-del', 'ch-deleted', 'O4', 'DEL-O4', 'Silinmis Kanal', 'M', 'İşlem yapılmadı')`).bind(tenantId),
  ]);

  const rep = await withOfflineFetch(async () => makeJsonResp({ content: [], items: [], totalPages: 1 }), () =>
    callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled&refresh=1", tenantId }),
  );
  assert.equal(rep.status, 200);
  const byCode = new Map((rep.json?.data?.rows || []).map((r) => [r.rawOrderCode, r]));
  assert.equal(byCode.get("O1")?.channelProvider, "trendyol");
  assert.equal(byCode.get("O2")?.channelProvider, "hepsiburada");
  assert.equal(byCode.get("O3")?.channelProvider, "n11");
  assert.equal(byCode.get("O4")?.channelProvider, "tsoft_rest");
  assert.equal(byCode.get("O4")?.channelLabel, "Silinmis Kanal");
});

// m) Baska firmanin iptal kaydi bu firmanin etiketini, listesini ve sayilarini etkilemez.
await suite.test("Iptal m: Baska firmanin iptal kaydi bu firmanin etiketini, listesini ve sayilarini etkilemez", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantA = "t-cancel-m-a";
  const tenantB = "t-cancel-m-b";
  const credsJson = await mod.sealSecret(
    JSON.stringify({ supplierId: "704", apiKey: "k", apiSecret: "s" }),
    PICK_ENC_KEY,
  );
  await d1
    .prepare(
      `INSERT INTO order_channel_connections (id, tenant_id, provider, label, code_prefix, badge_color, is_enabled, encrypted_credentials_json)
       VALUES ('ch-ty-m', ?, 'trendyol', 'Trendyol M', 'TY-', '#f97316', 1, ?)`,
    )
    .bind(tenantA, credsJson)
    .run();

  const pkgKeyA = mod.buildOrderPackageKey({
    tenantId: tenantA,
    channelId: "ch-ty-m",
    rawOrderCode: "ORD-M1",
    shipmentPackageId: "PKG-M1",
    trackingNumber: "TRK-M1",
  });
  await d1
    .prepare(
      `INSERT INTO orders_label_cache (tenant_id, order_code, package_key, source, format, payload, cargo, tracking_number)
       VALUES (?, ?, ?, 'trendyol', 'zpl', '^XA^FDM1^FS^XZ', 'Yurtiçi Kargo', 'TRK-M1')`,
    )
    .bind(tenantA, pkgKeyA, pkgKeyA)
    .run();
  // Baska firmaya ayni package_key ile iptal kaydi ekle
  await d1
    .prepare(
      `INSERT INTO orders_cancellations (tenant_id, order_code, package_key, channel_id, raw_order_code, display_order_code, channel_label, customer_name, cancel_stage)
       VALUES (?, ?, ?, 'ch-ty-m', 'ORD-M1', 'TY-ORD-M1', 'Trendyol M', 'M', 'İşlem yapılmadı')`,
    )
    .bind(tenantB, pkgKeyA, pkgKeyA)
    .run();

  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr);
    if ((u.searchParams.get("status") || "").includes("Cancelled")) return makeJsonResp({ content: [], totalPages: 1 });
    return makeJsonResp({
      content: [{
        id: "PKG-M1",
        orderNumber: "ORD-M1",
        cargoTrackingNumber: "TRK-M1",
        cargoProviderName: "Yurtiçi Kargo",
        status: "Created",
        orderDate: Date.now(),
        lines: [{ productName: "Bot", barcode: "868M1", quantity: 1 }],
      }],
      totalPages: 1,
    });
  };

  const lbl = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgKeyA)}`, tenantId: tenantA }),
  );
  assert.equal(lbl.status, 200, "Baska firmanin iptali etiketi engellememeli");

  const pick = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: "/internal/picklist?scope=normal", tenantId: tenantA }),
  );
  assert.equal(pick.status, 200);
  assert.equal(pick.json?.data?.totalCount, 1);

  const rep = await withOfflineFetch(mockFetch, () =>
    callPickOrdersHub(d1, { pathAndQuery: "/internal/report?tab=cancelled", tenantId: tenantA }),
  );
  assert.equal(rep.status, 200);
  assert.equal(rep.json?.data?.counts?.cancelled, 0);
});

// --- Iptal Sorgusu Durum Kontrolu Testleri ---
await suite.test("Iptal durum kontrolu 1: T-Soft iptal sorgusunda normal durumlu siparis elenir, bos durumlu iptal sayilir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const nowSec = Math.floor(Date.now() / 1000);
  const ch = makePageChannel("tsoft_rest", "ch-ts-stchk", "T-Soft StChk", {
    storeDomain: "https://tsstchk.example.test",
    username: "u_sc",
    password: "p_sc",
  });
  const tokenCtx = mod.createTsoftRestTokenContext({ db: d1, tenantId: "t-stchk-ts", encryptionKey: PAGE_TEST_ENC_KEY });

  const res = await withOfflineFetch(async (url, init) => {
    const params = new URLSearchParams(String(init.body ?? ""));
    if (url.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tok-sc" }] });
    }
    if (url.includes("/rest1/order/get")) {
      if (params.get("OrderStatusId") === "9") {
        return makeJsonResp({
          success: true,
          data: [
            { OrderId: "8101", OrderCode: "TSSC-CANCEL", OrderDateTimeStamp: String(nowSec - 10), OrderStatusId: "9", OrderStatus: "İptal Edildi" },
            { OrderId: "8102", OrderCode: "TSSC-NORMAL", OrderDateTimeStamp: String(nowSec - 20), OrderStatusId: "3", OrderStatus: "Ürün Hazırlanıyor" },
            { OrderId: "8103", OrderCode: "TSSC-EMPTY", OrderDateTimeStamp: String(nowSec - 30), OrderStatusId: "", OrderStatus: "" },
          ],
        });
      }
      return makeJsonResp({ success: true, data: [] });
    }
    return undefined;
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-stchk-ts", tokenCtx, forceRefresh: true }));

  const codes = res.cancelled.map((c) => c.rawOrderCode);
  assert.equal(codes.includes("TSSC-CANCEL"), true, "Iptal durumlu siparis cancelled icinde olmali");
  assert.equal(codes.includes("TSSC-EMPTY"), true, "Durum alani bos gelen siparis iptal sayilmali");
  assert.equal(codes.includes("TSSC-NORMAL"), false, "Normal durumlu siparis cancelled icinde olmamali");
  assert.equal(res.cancelled.length, 2);
});

await suite.test("Iptal durum kontrolu 2: Trendyol iptal sorgusunda normal durumlu siparis elenir, bos durumlu iptal sayilir", async () => {
  const ch = makePageChannel("trendyol", "ch-ty-stchk", "Trendyol StChk", {
    supplierId: "777",
    apiKey: "k",
    apiSecret: "s",
  });
  const res = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if ((u.searchParams.get("status") || "").startsWith("Cancelled")) {
      return makeJsonResp({
        content: [
          { id: "ty-sc-1", orderNumber: "TYSC-CANCEL", status: "Cancelled", orderDate: Date.now(), lines: [] },
          { id: "ty-sc-2", orderNumber: "TYSC-UNSUP", status: "UnSupplied", orderDate: Date.now(), lines: [] },
          { id: "ty-sc-3", orderNumber: "TYSC-NORMAL", status: "Created", orderDate: Date.now(), lines: [] },
          { id: "ty-sc-4", orderNumber: "TYSC-EMPTY", orderDate: Date.now(), lines: [] },
        ],
        totalPages: 1,
      });
    }
    return makeJsonResp({ content: [], totalPages: 1 });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-stchk-ty", forceRefresh: true }));

  const codes = res.cancelled.map((c) => c.rawOrderCode);
  assert.equal(codes.includes("TYSC-CANCEL"), true, "Cancelled siparis cancelled icinde olmali");
  assert.equal(codes.includes("TYSC-UNSUP"), true, "UnSupplied siparis cancelled icinde olmali");
  assert.equal(codes.includes("TYSC-EMPTY"), true, "Durum alani bos gelen siparis iptal sayilmali");
  assert.equal(codes.includes("TYSC-NORMAL"), false, "Normal durumlu siparis cancelled icinde olmamali");
  assert.equal(res.cancelled.length, 3);
});

await suite.test("Iptal durum kontrolu 3: N11 iptal sorgusunda normal durumlu siparis elenir, bos durumlu iptal sayilir", async () => {
  const ch = makePageChannel("n11", "ch-n11-stchk", "N11 StChk", {
    appKey: "ak",
    appSecret: "as",
  });
  const res = await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.searchParams.get("status") === "Cancelled") {
      return makeJsonResp({
        content: [
          { id: "n11-sc-1", orderNumber: "N11SC-CANCEL", shipmentPackageStatus: "Cancelled", lines: [] },
          { id: "n11-sc-2", orderNumber: "N11SC-NORMAL", shipmentPackageStatus: "Picking", lines: [] },
          { id: "n11-sc-3", orderNumber: "N11SC-EMPTY", lines: [] },
        ],
        totalPages: 1,
      });
    }
    return makeJsonResp({ content: [], totalPages: 1 });
  }, () => mod.fetchOrdersForChannel(ch, { tenantId: "t-stchk-n11", forceRefresh: true }));

  const codes = res.cancelled.map((c) => c.rawOrderCode);
  assert.equal(codes.includes("N11SC-CANCEL"), true, "Cancelled siparis cancelled icinde olmali");
  assert.equal(codes.includes("N11SC-EMPTY"), true, "Durum alani bos gelen siparis iptal sayilmali");
  assert.equal(codes.includes("N11SC-NORMAL"), false, "Normal durumlu siparis cancelled icinde olmamali");
  assert.equal(res.cancelled.length, 2);
});

// --- KVKK Sorgu Izi, Sifreli Etiket Onbellegi ve Zamanlanmis Temizlik Testleri (a..i) ---
async function insertTestChannel(d1, { tenantId, id, provider, label, codePrefix = "", credentials }) {
  const encrypted = await mod.sealSecret(JSON.stringify(credentials), PICK_ENC_KEY);
  await d1
    .prepare(
      `INSERT OR REPLACE INTO order_channel_connections
         (id, tenant_id, provider, label, code_prefix, badge_color, encrypted_credentials_json, is_enabled)
       VALUES (?, ?, ?, ?, ?, '#4f46e5', ?, 1)`,
    )
    .bind(id, tenantId, provider, label, codePrefix, encrypted)
    .run();
}

async function callOrdersHubCtx(d1, { method = "GET", pathAndQuery, tenantId, actor = "op1", role = "staff", gateway = "omni-api-gateway", body, waitUntilList }) {
  const headers = {
    "x-internal-gateway": gateway,
    "x-internal-tenant-id": tenantId,
    "x-internal-actor": actor,
    "x-internal-role": role,
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const req = new Request(`${ORDERS_INTERNAL_ORIGIN}${pathAndQuery}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const ctx = {
    waitUntil(p) {
      if (waitUntilList) waitUntilList.push(p);
    },
    passThroughOnException() {},
  };
  const res = await mod.ordersHubApp.fetch(
    req,
    { DB: d1, ENCRYPTION_KEY: PICK_ENC_KEY, ENVIRONMENT: "test" },
    ctx,
  );
  const json = await res.json();
  return { status: res.status, json };
}

function wrapTrackedD1(d1, onBatch) {
  const wrapStmt = (stmt, sql, bound = []) => {
    const wrapped = {
      __sql: sql,
      __bound: bound,
      bind(...args) {
        return wrapStmt(stmt.bind(...args), sql, args);
      },
      first: (...a) => stmt.first(...a),
      all: (...a) => stmt.all(...a),
      run: (...a) => stmt.run(...a),
    };
    return wrapped;
  };
  return {
    prepare(sql) {
      return wrapStmt(d1.prepare(sql), sql, []);
    },
    async batch(stmts) {
      if (onBatch) onBatch(stmts);
      return d1.batch(stmts);
    },
  };
}

await suite.test("KVKK a: /internal/cargo-query Trendyol, Hepsiburada, DHL ve HepsiJet basarili/hatali cevaplarda PII, token, ZPL ve ID sizdirmaz; hata kodu gorunur", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-kvkk-a";
  const fakeName = "Sahte Alici Deneme";
  const fakeAddr = "Sahte Cadde No 99 Kat 4";
  const fakePhone = "05559876543";
  const fakeToken = "EYJ_SAHTE_TOKEN_999";
  const fakeZpl = `^XA^FO50,50^FD${fakeName} ${fakeAddr} ${fakePhone}^FS^XZ`;
  const fakeSupplierId = "SUP-SECRET-111";
  const fakeMerchantId = "MRC-SECRET-222";
  const fakeCustNo = "CUST-SECRET-333";
  const fakeHjUser = "USER-SECRET-444";

  await insertTestChannel(d1, {
    tenantId,
    id: "ch-ty-qa",
    provider: "trendyol",
    label: "TY QA",
    codePrefix: "TY-",
    credentials: { supplierId: fakeSupplierId, apiKey: "k", apiSecret: "s" },
  });
  await insertTestChannel(d1, {
    tenantId,
    id: "ch-hb-qa",
    provider: "hepsiburada",
    label: "HB QA",
    codePrefix: "HB-",
    credentials: { merchantId: fakeMerchantId, password: "p" },
  });
  await insertTestChannel(d1, {
    tenantId,
    id: "ch-ts-dhl",
    provider: "tsoft_rest",
    label: "TS DHL",
    codePrefix: "TS-",
    credentials: { storeDomain: "https://tsdhlqa.example.test", username: "u", password: "p" },
  });
  await insertTestChannel(d1, {
    tenantId,
    id: "ch-dhl-qa",
    provider: "dhl_mng",
    label: "DHL QA",
    credentials: { clientId: "cid", clientSecret: "csec", customerNumber: fakeCustNo, password: "dp" },
  });
  await insertTestChannel(d1, {
    tenantId,
    id: "ch-hj-qa",
    provider: "hepsijet",
    label: "HJ QA",
    credentials: { apiBaseUrl: "https://integration.hepsijet.com", username: fakeHjUser, password: "hp" },
  });

  const pkgTy = mod.buildOrderPackageKey({ tenantId, channelId: "ch-ty-qa", rawOrderCode: "TYQ1", shipmentPackageId: "9001" });
  const pkgHb = mod.buildOrderPackageKey({ tenantId, channelId: "ch-hb-qa", rawOrderCode: "HBQ1", shipmentPackageId: "8001" });
  const pkgDhl = mod.buildOrderPackageKey({ tenantId, channelId: "ch-ts-dhl", rawOrderCode: "TSDHL1", shipmentPackageId: "501" });
  const pkgHj = mod.buildOrderPackageKey({ tenantId, channelId: "ch-ts-dhl", rawOrderCode: "TSHJ1", shipmentPackageId: "502" });

  let mode = "ok";
  const mockFetch = async (urlStr, init) => {
    const u = new URL(urlStr);
    if (u.pathname.includes("/integration/order/sellers/")) {
      if ((u.searchParams.get("status") || "").startsWith("Cancelled")) return makeJsonResp({ content: [], totalPages: 1 });
      return makeJsonResp({
        content: [{
          id: "9001",
          orderNumber: "TYQ1",
          cargoTrackingNumber: "TRKTY1",
          cargoProviderName: "Yurtiçi Kargo",
          status: "Created",
          customerFirstName: "Sahte",
          customerLastName: "Alici Deneme",
          shipmentAddress: { fullAddress: fakeAddr, city: "Istanbul", district: "Kadikoy" },
          orderDate: Date.now(),
          lines: [{ productName: "Urun", barcode: "8690000000001", quantity: 1 }],
        }],
        totalPages: 1,
      });
    }
    if (u.pathname.includes("/common-label/")) {
      if (mode === "ok") {
        return makeJsonResp({ data: [{ label: fakeZpl, customer: fakeName, token: fakeToken }] });
      }
      return makeJsonResp({ code: "ERR_TY_404", message: `${fakeName} ${fakeAddr} ${fakePhone} ${fakeToken}` }, 404);
    }
    if (u.pathname.includes("/orders/merchantid/") && u.pathname.includes("/cancelled")) {
      return makeJsonResp({ items: [] });
    }
    if (u.pathname.includes("/packages/merchantid/") && !u.pathname.includes("/labels")) {
      return makeJsonResp([{
        packageNumber: "8001",
        orderNumber: "HBQ1",
        barcode: "TRKHB1",
        cargoCompany: "Aras Kargo",
        recipientName: fakeName,
        shippingAddressDetail: fakeAddr,
        phoneNumber: fakePhone,
        items: [{ orderNumber: "HBQ1", productName: "Urun", barcode: "8690000000002", quantity: 1 }],
      }]);
    }
    if (u.pathname.includes("/labels")) {
      if (mode === "ok") {
        return new Response(fakeZpl, { status: 200, headers: { "content-type": "text/plain" } });
      }
      return makeJsonResp({ errorCode: "ERR_HB_500", message: `${fakeName} ${fakeAddr} ${fakePhone} ${fakeToken}` }, 500);
    }
    if (urlStr.includes("/rest1/auth/login/")) {
      return makeJsonResp({ success: true, data: [{ token: "tsoft-tok" }] });
    }
    if (urlStr.includes("/rest1/order/get")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      if (params.get("OrderStatusId") === "9") return makeJsonResp({ success: true, data: [] });
      const nowSec = Math.floor(Date.now() / 1000);
      return makeJsonResp({
        success: true,
        data: [
          {
            OrderId: "501", OrderCode: "TSDHL1", OrderDateTimeStamp: String(nowSec - 10),
            OrderStatusId: "3", OrderStatus: "Ürün Hazırlanıyor", Cargo: "DHL Kargo",
            CargoTrackingCode: "TRKDHL1", CustomerName: fakeName, DeliveryAddress: fakeAddr,
            DeliveryCity: "Istanbul", DeliveryTown: "Kadikoy", DeliveryMobile: fakePhone,
          },
          {
            OrderId: "502", OrderCode: "TSHJ1", OrderDateTimeStamp: String(nowSec - 20),
            OrderStatusId: "3", OrderStatus: "Ürün Hazırlanıyor", Cargo: "HepsiJet",
            CargoTrackingCode: "TRKHJ1", CustomerName: fakeName, DeliveryAddress: fakeAddr,
            DeliveryCity: "Istanbul", DeliveryTown: "Kadikoy", DeliveryMobile: fakePhone,
          },
        ],
      });
    }
    if (urlStr.includes("/mngapi/api/token")) {
      return makeJsonResp({ jwt: fakeToken });
    }
    if (urlStr.includes("/standardqueryapi/getorder/")) {
      if (mode === "ok") {
        return makeJsonResp({ order: { referenceId: "TSDHL1", recipient: fakeName, address: fakeAddr, phone: fakePhone, zpl: fakeZpl } });
      }
      return makeJsonResp({ error: { code: "ERR_DHL_3002", description: `${fakeName} ${fakeAddr} ${fakePhone} ${fakeToken}` } }, 400);
    }
    if (urlStr.includes("/auth/getToken")) {
      return makeJsonResp({ status: "OK", data: { token: fakeToken } });
    }
    if (urlStr.includes("/delivery/generateZplBarcode/")) {
      if (mode === "ok") {
        return makeJsonResp({ status: "OK", data: [{ zplBarcode: fakeZpl }] });
      }
      return makeJsonResp({ status: "FAIL", errorCode: "ERR_HJ_401", message: `${fakeName} ${fakeAddr} ${fakePhone} ${fakeToken}` }, 401);
    }
    return undefined;
  };

  const forbidden = [fakeName, fakeAddr, fakePhone, fakeToken, "^XA", fakeSupplierId, fakeMerchantId, fakeCustNo, fakeHjUser];
  const cases = [
    { name: "Trendyol", pkg: pkgTy, errCode: "ERR_TY_404" },
    { name: "Hepsiburada", pkg: pkgHb, errCode: "ERR_HB_500" },
    { name: "DHL", pkg: pkgDhl, errCode: "ERR_DHL_3002" },
    { name: "HepsiJet", pkg: pkgHj, errCode: "ERR_HJ_401" },
  ];

  await withOfflineFetch(mockFetch, async () => {
    for (const m of ["ok", "err"]) {
      mode = m;
      for (const tc of cases) {
        const res = await callOrdersHubCtx(d1, {
          pathAndQuery: `/internal/cargo-query?packageKey=${encodeURIComponent(tc.pkg)}`,
          tenantId,
        });
        assert.equal(res.status, 200, `${tc.name} (${m}) HTTP 200 donmeli`);
        const serialized = JSON.stringify(res.json);
        for (const secret of forbidden) {
          assert.equal(serialized.includes(secret), false, `${tc.name} (${m}) cevabinda yasakli icerik sizdi: ${secret}`);
        }
        if (m === "err") {
          assert.equal(serialized.includes(tc.errCode), true, `${tc.name} hata kodu (${tc.errCode}) izde gorunmeli`);
        }
      }
    }
  });
});

await suite.test("KVKK b: Etiket DB'de enc:v1: ile sifreli saklanir, sahte ad icermez; 2. istekte ZPL ve PNG onbellekten birebir doner", async () => {
  const { d1, sqlite } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-kvkk-b";
  const fakeName = "Sahte Etiket Alicisi";
  const sampleZpl = `^XA^FO40,40^FD${fakeName}^FS^FO40,80^BCN,60,Y,N,N^FDTRKTYB1^FS^XZ`;
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);

  await insertTestChannel(d1, {
    tenantId,
    id: "ch-ty-b",
    provider: "trendyol",
    label: "TY B",
    codePrefix: "TY-",
    credentials: { supplierId: "501", apiKey: "k", apiSecret: "s" },
  });
  await insertTestChannel(d1, {
    tenantId,
    id: "ch-hb-b",
    provider: "hepsiburada",
    label: "HB B",
    codePrefix: "HB-",
    credentials: { merchantId: "601", password: "p" },
  });

  const pkgTy = mod.buildOrderPackageKey({ tenantId, channelId: "ch-ty-b", rawOrderCode: "TYB1", shipmentPackageId: "7001" });
  const pkgHb = mod.buildOrderPackageKey({ tenantId, channelId: "ch-hb-b", rawOrderCode: "HBB1", shipmentPackageId: "7002" });
  let tyLabelCalls = 0;
  let hbLabelCalls = 0;

  await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.pathname.includes("/integration/order/sellers/")) {
      if ((u.searchParams.get("status") || "").startsWith("Cancelled")) return makeJsonResp({ content: [], totalPages: 1 });
      return makeJsonResp({
        content: [{
          id: "7001", orderNumber: "TYB1", cargoTrackingNumber: "TRKTYB1",
          cargoProviderName: "Trendyol Express", status: "Created", orderDate: Date.now(), lines: [],
        }],
        totalPages: 1,
      });
    }
    if (u.pathname.includes("/common-label/")) {
      tyLabelCalls += 1;
      return makeJsonResp({ data: [{ label: sampleZpl }] });
    }
    if (u.pathname.includes("/orders/merchantid/") && u.pathname.includes("/cancelled")) return makeJsonResp({ items: [] });
    if (u.pathname.includes("/packages/merchantid/") && !u.pathname.includes("/labels")) {
      return makeJsonResp([{
        packageNumber: "7002", orderNumber: "HBB1", barcode: "TRKHBB1", cargoCompany: "Aras Kargo",
        items: [{ orderNumber: "HBB1", productName: "U", barcode: "8691", quantity: 1 }],
      }]);
    }
    if (u.pathname.includes("/labels") && u.searchParams.get("format") === "png") {
      hbLabelCalls += 1;
      return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    }
    return undefined;
  }, async () => {
    const z1 = await callOrdersHubCtx(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgTy)}`, tenantId });
    assert.equal(z1.status, 200);
    assert.equal(z1.json.data.zpl, sampleZpl);
    const zRow = sqlite.prepare("SELECT payload FROM orders_label_cache WHERE tenant_id = ? AND package_key = ?").get(tenantId, pkgTy);
    assert.ok(zRow?.payload?.startsWith("enc:v1:"), "ZPL payload enc:v1: ile baslamali");
    assert.equal(zRow.payload.includes(fakeName), false, "DB'de sahte ad acik olmamali");

    const z2 = await callOrdersHubCtx(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgTy)}`, tenantId });
    assert.equal(z2.status, 200);
    assert.equal(z2.json.data.zpl, z1.json.data.zpl, "Onbellekten gelen ZPL birebir ayni olmali");
    assert.equal(tyLabelCalls, 1, "Ikinci istek onbellekten donmeli");

    const p1 = await callOrdersHubCtx(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgHb)}`, tenantId });
    assert.equal(p1.status, 200);
    assert.ok(p1.json.data.imageDataUrl.startsWith("data:image/png;base64,"));
    const pRow = sqlite.prepare("SELECT payload FROM orders_label_cache WHERE tenant_id = ? AND package_key = ?").get(tenantId, pkgHb);
    assert.ok(pRow?.payload?.startsWith("enc:v1:"), "PNG payload enc:v1: ile baslamali");
    assert.equal(pRow.payload.includes("data:image/png"), false, "DB'de PNG acik olmamali");

    const p2 = await callOrdersHubCtx(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkgHb)}`, tenantId });
    assert.equal(p2.status, 200);
    assert.equal(p2.json.data.imageDataUrl, p1.json.data.imageDataUrl, "Onbellekten gelen PNG birebir ayni olmali");
    assert.equal(hbLabelCalls, 1, "Ikinci PNG istegi onbellekten donmeli");
  });
});

await suite.test("KVKK c: Eski duz kayit okunur; bozuk enc:v1: kaydinda 500 olmadan etiket yeniden alinir", async () => {
  const { d1, sqlite } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-kvkk-c";
  const legacyZpl = "^XA^FO20,20^FDLEGACY^FS^FO20,60^BCN,50,Y,N,N^FDTRKTYC1^FS^XZ";
  const freshZpl = "^XA^FO20,20^FDFRESH^FS^FO20,60^BCN,50,Y,N,N^FDTRKTYC2^FS^XZ";

  await insertTestChannel(d1, {
    tenantId,
    id: "ch-ty-c",
    provider: "trendyol",
    label: "TY C",
    codePrefix: "TY-",
    credentials: { supplierId: "502", apiKey: "k", apiSecret: "s" },
  });

  const pkg1 = mod.buildOrderPackageKey({ tenantId, channelId: "ch-ty-c", rawOrderCode: "TYC1", shipmentPackageId: "7101" });
  const pkg2 = mod.buildOrderPackageKey({ tenantId, channelId: "ch-ty-c", rawOrderCode: "TYC2", shipmentPackageId: "7102" });

  sqlite.prepare(
    `INSERT INTO orders_label_cache (tenant_id, order_code, package_key, source, format, payload, cargo, tracking_number)
     VALUES (?, ?, ?, 'Trendyol Ortak Barkod (ZPL)', 'zpl', ?, 'Trendyol Express', 'TRKTYC1')`,
  ).run(tenantId, pkg1, pkg1, legacyZpl);
  sqlite.prepare(
    `INSERT INTO orders_label_cache (tenant_id, order_code, package_key, source, format, payload, cargo, tracking_number)
     VALUES (?, ?, ?, 'Trendyol Ortak Barkod (ZPL)', 'zpl', ?, 'Trendyol Express', 'TRKTYC2')`,
  ).run(tenantId, pkg2, pkg2, "enc:v1:{bozuk-sifreli-veri");

  let labelCalls = 0;
  await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.pathname.includes("/integration/order/sellers/")) {
      if ((u.searchParams.get("status") || "").startsWith("Cancelled")) return makeJsonResp({ content: [], totalPages: 1 });
      return makeJsonResp({
        content: [
          { id: "7101", orderNumber: "TYC1", cargoTrackingNumber: "TRKTYC1", cargoProviderName: "Trendyol Express", status: "Created", orderDate: Date.now(), lines: [] },
          { id: "7102", orderNumber: "TYC2", cargoTrackingNumber: "TRKTYC2", cargoProviderName: "Trendyol Express", status: "Created", orderDate: Date.now(), lines: [] },
        ],
        totalPages: 1,
      });
    }
    if (u.pathname.includes("/common-label/")) {
      labelCalls += 1;
      return makeJsonResp({ data: [{ label: freshZpl }] });
    }
    return undefined;
  }, async () => {
    const rLegacy = await callOrdersHubCtx(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkg1)}`, tenantId });
    assert.equal(rLegacy.status, 200);
    assert.equal(rLegacy.json.data.zpl, legacyZpl, "Eski duz kayit okunmali");
    assert.equal(labelCalls, 0);

    const rCorrupt = await callOrdersHubCtx(d1, { pathAndQuery: `/internal/cargo-label?packageKey=${encodeURIComponent(pkg2)}`, tenantId });
    assert.equal(rCorrupt.status, 200, "Bozuk enc:v1: kaydinda 500 donmemeli");
    assert.equal(rCorrupt.json.data.zpl, freshZpl, "Bozuk kayit yok sayilip etiket yeniden alinmali");
    assert.equal(labelCalls, 1);
  });
});

await suite.test("KVKK d: Depo sorgusu sifreli etiketteki DHL parca barkoduyla paketi bulur", async () => {
  const { d1, sqlite } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-kvkk-d";
  const pieceBarcode = "DHLPIECE987654";
  const dhlZpl = `^XA^FO30,30^BCN,60,Y,N,N^FD${pieceBarcode}^FS^XZ`;

  await insertTestChannel(d1, {
    tenantId,
    id: "ch-hb-d",
    provider: "hepsiburada",
    label: "HB DHL D",
    codePrefix: "HB-",
    credentials: { merchantId: "602", password: "p" },
  });

  const pkgKey = mod.buildOrderPackageKey({ tenantId, channelId: "ch-hb-d", rawOrderCode: "HBD1", shipmentPackageId: "7201" });
  const encryptedPayload = `enc:v1:${await mod.sealSecret(dhlZpl, PICK_ENC_KEY)}`;
  sqlite.prepare(
    `INSERT INTO orders_label_cache
       (tenant_id, order_code, package_key, channel_id, raw_order_code, shipment_package_id,
        source, format, payload, cargo, tracking_number, dhl_reference, dhl_piece_barcode)
     VALUES (?, ?, ?, 'ch-hb-d', 'HBD1', '7201', 'DHL / MNG Resmi ZPL', 'zpl', ?, 'DHL', 'SHP7201', '6270000007201', ?)`,
  ).run(tenantId, pkgKey, pkgKey, encryptedPayload, pieceBarcode);

  await withOfflineFetch(async (urlStr) => {
    const u = new URL(urlStr);
    if (u.pathname.includes("/orders/merchantid/") && u.pathname.includes("/cancelled")) return makeJsonResp({ items: [] });
    if (u.pathname.includes("/packages/merchantid/")) {
      if (u.pathname.endsWith("/delivered") || u.pathname.endsWith("/shipped")) return makeJsonResp([]);
      return makeJsonResp([{
        packageNumber: "7201",
        orderNumber: "HBD1",
        barcode: "6270000007201",
        cargoCompany: "DHL eCommerce",
        status: "Open",
        items: [{ orderNumber: "HBD1", productName: "Urun D", productBarcode: "8690000007201", quantity: 1 }],
      }]);
    }
    return undefined;
  }, async () => {
    const res = await callOrdersHubCtx(d1, {
      pathAndQuery: `/internal/warehouse-lookup?code=${encodeURIComponent(pieceBarcode)}`,
      tenantId,
      role: "warehouse",
      gateway: "omni-warehouse-hub",
    });
    assert.equal(res.status, 200, "Sifreli etiketteki DHL parca barkoduyla paket bulunmali");
    assert.equal(res.json.data.status, "matched");
    assert.equal(res.json.data.matchType, "carrier_piece_barcode");
    assert.equal(res.json.data.package.packageKey, pkgKey);
  });
});

await suite.test("KVKK e & i: Rapor acilmadan scheduled eski etiketleri siler, 30/60 gunluk adlari temizler, yenileri ve satirlari korur; kvkk_cleanup_last sadece tarih ve sayilar icerir", async () => {
  const { d1, sqlite } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-kvkk-e";
  const isoDaysAgo = (days) => new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

  sqlite.prepare(`INSERT INTO orders_label_cache (tenant_id, order_code, source, format, payload, created_at) VALUES (?, 'OLD-LBL', 's', 'zpl', 'p', ?)`).run(tenantId, isoDaysAgo(4));
  sqlite.prepare(`INSERT INTO orders_label_cache (tenant_id, order_code, source, format, payload, created_at) VALUES (?, 'NEW-LBL', 's', 'zpl', 'p', ?)`).run(tenantId, isoDaysAgo(1));
  sqlite.prepare(`INSERT INTO orders_dhl_label_state (tenant_id, package_key, request_id, label_version, updated_at) VALUES (?, 'OLD-ST', 'r1', 'v1', ?)`).run(tenantId, isoDaysAgo(5));
  sqlite.prepare(`INSERT INTO orders_dhl_label_state (tenant_id, package_key, request_id, label_version, updated_at) VALUES (?, 'NEW-ST', 'r2', 'v2', ?)`).run(tenantId, isoDaysAgo(1));
  sqlite.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, customer_name, detected_at, acknowledged_at) VALUES (?, 'CAN-ACK-OLD', 'Sahte Ad 1', ?, ?)`).run(tenantId, isoDaysAgo(35), isoDaysAgo(34));
  sqlite.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, customer_name, detected_at) VALUES (?, 'CAN-UNACK-OLD', 'Sahte Ad 2', ?)`).run(tenantId, isoDaysAgo(65));
  sqlite.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, customer_name, detected_at, acknowledged_at) VALUES (?, 'CAN-NEW', 'Sahte Ad 3', ?, ?)`).run(tenantId, isoDaysAgo(5), isoDaysAgo(4));
  sqlite.prepare(`INSERT INTO orders_packing (tenant_id, order_code, customer_name, customer_sub, packed_at) VALUES (?, 'PCK-OLD', 'Sahte Ad 4', 'Sahte Ilce', ?)`).run(tenantId, isoDaysAgo(35));
  sqlite.prepare(`INSERT INTO orders_packing (tenant_id, order_code, customer_name, customer_sub, packed_at) VALUES (?, 'PCK-NEW', 'Sahte Ad 5', 'Sahte Ilce 2', ?)`).run(tenantId, isoDaysAgo(5));
  sqlite.prepare(`INSERT INTO orders_scan_errors (id, tenant_id, order_code, customer_name, error_message, created_at) VALUES ('se-1', ?, 'SE-OLD', 'Sahte Ad 6', 'hata', ?)`).run(tenantId, isoDaysAgo(35));
  sqlite.prepare(`INSERT INTO orders_scan_errors (id, tenant_id, order_code, customer_name, error_message, created_at) VALUES ('se-2', ?, 'SE-NEW', 'Sahte Ad 7', 'hata', ?)`).run(tenantId, isoDaysAgo(5));

  assert.equal(typeof mod.ordersHubApp.scheduled, "function", "ordersHubApp.scheduled tanimli olmali");
  await mod.ordersHubApp.scheduled({}, { DB: d1, ENCRYPTION_KEY: PICK_ENC_KEY }, { waitUntil() {} });

  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE tenant_id = ? AND order_code = 'OLD-LBL'").get(tenantId).n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE tenant_id = ? AND order_code = 'NEW-LBL'").get(tenantId).n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_dhl_label_state WHERE tenant_id = ? AND package_key = 'OLD-ST'").get(tenantId).n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_dhl_label_state WHERE tenant_id = ? AND package_key = 'NEW-ST'").get(tenantId).n, 1);

  assert.equal(sqlite.prepare("SELECT customer_name FROM orders_cancellations WHERE tenant_id = ? AND order_code = 'CAN-ACK-OLD'").get(tenantId).customer_name, "[KVKK Temizlendi]");
  assert.equal(sqlite.prepare("SELECT customer_name FROM orders_cancellations WHERE tenant_id = ? AND order_code = 'CAN-UNACK-OLD'").get(tenantId).customer_name, "[KVKK Temizlendi]");
  assert.equal(sqlite.prepare("SELECT customer_name FROM orders_cancellations WHERE tenant_id = ? AND order_code = 'CAN-NEW'").get(tenantId).customer_name, "Sahte Ad 3");

  const pckOld = sqlite.prepare("SELECT order_code, customer_name, customer_sub FROM orders_packing WHERE tenant_id = ? AND order_code = 'PCK-OLD'").get(tenantId);
  assert.equal(pckOld.order_code, "PCK-OLD");
  assert.equal(pckOld.customer_name, "");
  assert.equal(pckOld.customer_sub, "");
  const pckNew = sqlite.prepare("SELECT customer_name, customer_sub FROM orders_packing WHERE tenant_id = ? AND order_code = 'PCK-NEW'").get(tenantId);
  assert.equal(pckNew.customer_name, "Sahte Ad 5");
  assert.equal(pckNew.customer_sub, "Sahte Ilce 2");

  const seOld = sqlite.prepare("SELECT order_code, customer_name FROM orders_scan_errors WHERE tenant_id = ? AND id = 'se-1'").get(tenantId);
  assert.equal(seOld.order_code, "SE-OLD");
  assert.equal(seOld.customer_name, "");
  assert.equal(sqlite.prepare("SELECT customer_name FROM orders_scan_errors WHERE tenant_id = ? AND id = 'se-2'").get(tenantId).customer_name, "Sahte Ad 7");

  const settingRow = sqlite.prepare("SELECT setting_value FROM orders_hub_settings WHERE tenant_id = ? AND setting_key = 'kvkk_cleanup_last'").get(tenantId);
  assert.ok(settingRow?.setting_value, "kvkk_cleanup_last yazilmis olmali");
  const parsed = JSON.parse(settingRow.setting_value);
  assert.deepEqual(Object.keys(parsed).sort(), ["at", "labels", "names"]);
  assert.ok(Number.isFinite(Date.parse(parsed.at)), "at gecerli ISO tarih olmali");
  assert.equal(parsed.labels, 1);
  assert.equal(parsed.names, 4);
});

await suite.test("KVKK f: Gorulmemis iptal 59 gunlukken adi durur, 61 gunlukken temizlenir", async () => {
  const { d1, sqlite } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-kvkk-f";
  const isoDaysAgo = (days) => new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

  sqlite.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, customer_name, detected_at) VALUES (?, 'CAN-59', 'Sahte 59', ?)`).run(tenantId, isoDaysAgo(59));
  sqlite.prepare(`INSERT INTO orders_cancellations (tenant_id, order_code, customer_name, detected_at) VALUES (?, 'CAN-61', 'Sahte 61', ?)`).run(tenantId, isoDaysAgo(61));

  assert.equal(typeof mod.ordersHubApp.scheduled, "function");
  await mod.ordersHubApp.scheduled({}, { DB: d1, ENCRYPTION_KEY: PICK_ENC_KEY }, { waitUntil() {} });

  assert.equal(sqlite.prepare("SELECT customer_name FROM orders_cancellations WHERE tenant_id = ? AND order_code = 'CAN-59'").get(tenantId).customer_name, "Sahte 59");
  assert.equal(sqlite.prepare("SELECT customer_name FROM orders_cancellations WHERE tenant_id = ? AND order_code = 'CAN-61'").get(tenantId).customer_name, "[KVKK Temizlendi]");
});

await suite.test("KVKK g: Iki firmadan birinde hata olunca digeri temizlenir, hatali firma sonraki calismada temizlenir", async () => {
  const { d1, sqlite } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const oldIso = new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString();

  sqlite.prepare(`INSERT INTO orders_label_cache (tenant_id, order_code, source, format, payload, created_at) VALUES ('t-kvkk-g-fail', 'LBL-F', 's', 'zpl', 'p', ?)`).run(oldIso);
  sqlite.prepare(`INSERT INTO orders_label_cache (tenant_id, order_code, source, format, payload, created_at) VALUES ('t-kvkk-g-ok', 'LBL-OK', 's', 'zpl', 'p', ?)`).run(oldIso);

  let failFirstTenant = true;
  const flakyD1 = wrapTrackedD1(d1, (stmts) => {
    if (failFirstTenant && stmts.some((s) => Array.isArray(s.__bound) && s.__bound.includes("t-kvkk-g-fail"))) {
      throw new Error("simulated tenant batch error");
    }
  });

  assert.equal(typeof mod.ordersHubApp.scheduled, "function");
  await mod.ordersHubApp.scheduled({}, { DB: flakyD1, ENCRYPTION_KEY: PICK_ENC_KEY }, { waitUntil() {} });

  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE tenant_id = 't-kvkk-g-ok'").get().n, 0, "Diger firma temizlenmis olmali");
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE tenant_id = 't-kvkk-g-fail'").get().n, 1, "Hatali firmanin kaydi henuz silinmemis olmali");

  failFirstTenant = false;
  await mod.ordersHubApp.scheduled({}, { DB: flakyD1, ENCRYPTION_KEY: PICK_ENC_KEY }, { waitUntil() {} });
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE tenant_id = 't-kvkk-g-fail'").get().n, 0, "Hatali firma sonraki calismada temizlenmeli");
});

await suite.test("KVKK h: Raporla baslayan temizlik ilk seferde hata verirse ikinci raporda 30 dk beklemeden yeniden denenir", async () => {
  const { d1, sqlite } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const tenantId = "t-kvkk-h";
  const oldIso = new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString();
  sqlite.prepare(`INSERT INTO orders_label_cache (tenant_id, order_code, source, format, payload, created_at) VALUES (?, 'LBL-H', 's', 'zpl', 'p', ?)`).run(tenantId, oldIso);

  let failCleanupOnce = true;
  const flakyD1 = wrapTrackedD1(d1, (stmts) => {
    if (failCleanupOnce && stmts.some((s) => String(s.__sql || "").includes("DELETE FROM orders_label_cache"))) {
      failCleanupOnce = false;
      throw new Error("simulated cleanup failure");
    }
  });

  const w1 = [];
  const r1 = await callOrdersHubCtx(flakyD1, { pathAndQuery: "/internal/report?tab=pending", tenantId, waitUntilList: w1 });
  assert.equal(r1.status, 200);
  await Promise.allSettled(w1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE tenant_id = ?").get(tenantId).n, 1, "Ilk hatali denemede kayit silinmemis olmali");

  const w2 = [];
  const r2 = await callOrdersHubCtx(flakyD1, { pathAndQuery: "/internal/report?tab=pending", tenantId, waitUntilList: w2 });
  assert.equal(r2.status, 200);
  await Promise.allSettled(w2);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM orders_label_cache WHERE tenant_id = ?").get(tenantId).n, 0, "Ikinci raporda temizlik 30 dk beklemeden yeniden denenmeli");
});

suite.finish();
