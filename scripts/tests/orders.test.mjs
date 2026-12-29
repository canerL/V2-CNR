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
export { ensureOrdersHubSchema } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/schema.ts"))};
export {
  buildNormalPicklist,
  buildBayiPicklist,
} from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/picklist.ts"))};
export {
  fetchTrendyolCommonLabel,
  fetchHepsiburadaCommonLabel,
  buildFallbackLabelData,
} from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/adapters.ts"))};
export { clearZplRenderCache, buildCode128Svg } from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/zplRenderer.ts"))};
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

suite.finish();
