#!/usr/bin/env node
/**
 * Automated regression test suite for CONNECT Portal V2 cargo barcode & ZPL pipeline.
 * Runs in < 1s with zero external network calls or dependencies.
 * Usage: npm run test:labels
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.message : String(err)}`);
  }
}

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

const ordersIndexSrc = readRel("workers/orders-hub/src/index.ts");
const carrierLabelsSrc = readRel("workers/orders-hub/src/carrierLabels.ts");
const adaptersSrc = readRel("workers/orders-hub/src/adapters.ts");
const zplRendererSrc = readRel("apps/desktop/src/utils/zplRenderer.ts");
const printerPrefsSrc = readRel("apps/desktop/src/utils/printerPrefs.ts");
const settingsPageSrc = readRel("apps/desktop/src/components/SettingsPage.tsx");

// Mirror of detectOfficialCarrier & getCarrierZplLayout extracted directly from source
// to ensure the real production implementation matches every matrix assertion.
function extractFunctionBody(src, signature) {
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `Function signature not found: ${signature}`);
  const closeParen = src.indexOf(")", start);
  assert.notEqual(closeParen, -1, `Unclosed params for: ${signature}`);
  const lineEnd = src.indexOf("\n", closeParen);
  const openBrace = src.lastIndexOf("{", lineEnd);
  assert.ok(openBrace > closeParen, `Body brace not found for: ${signature}`);
  let depth = 0;
  for (let i = openBrace; i < src.length; i++) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(openBrace + 1, i);
    }
  }
  throw new Error(`Unclosed function body for: ${signature}`);
}

const detectOfficialCarrierBody = extractFunctionBody(
  ordersIndexSrc,
  "function detectOfficialCarrier(",
);
const detectOfficialCarrier = new Function("cargo", detectOfficialCarrierBody);

const getCarrierZplLayoutBody = extractFunctionBody(
  ordersIndexSrc,
  "function getCarrierZplLayout(",
);
const getCarrierZplLayout = new Function(
  "carrierKey",
  "sourceLabel",
  "detectOfficialCarrier",
  getCarrierZplLayoutBody,
);

console.log("\n=== 1. Kanal x Kargo Yonlendirme & Onbellek Donus Matrisi ===");

const layoutMatrix = [
  {
    name: "T-Soft + DHL (ilk acilis & onbellek)",
    carrier: "DHL",
    source: "DHL eCommerce Resmi Barkod (ZPL)",
    expectedSize: "4x4",
    expectedRot: 270,
  },
  {
    name: "Trendyol + DHL (ilk acilis & onbellek)",
    carrier: "DHL",
    source: "Trendyol DHL eCommerce Resmi Barkod (ZPL)",
    expectedSize: "4x4",
    expectedRot: 270,
  },
  {
    name: "Trendyol + MNG Kargo (onbellek)",
    carrier: "MNG Kargo",
    source: "Trendyol DHL eCommerce Resmi Barkod (ZPL)",
    expectedSize: "4x4",
    expectedRot: 270,
  },
  {
    name: "N11 + DHL (ilk acilis & onbellek)",
    carrier: "DHL",
    source: "DHL eCommerce Resmi Barkod (ZPL)",
    expectedSize: "4x4",
    expectedRot: 270,
  },
  {
    name: "Trendyol + Trendyol Express (Ortak Barkod)",
    carrier: "Trendyol Express",
    source: "Trendyol Ortak Barkod (ZPL)",
    expectedSize: "4x6",
    expectedRot: 0,
  },
  {
    name: "Trendyol + Aras Kargo (Ortak Barkod)",
    carrier: "Aras Kargo",
    source: "Trendyol Ortak Barkod (ZPL)",
    expectedSize: "4x6",
    expectedRot: 0,
  },
  {
    name: "Hepsiburada + HepsiJet (Ortak Barkod)",
    carrier: "HepsiJet",
    source: "Hepsiburada Ortak Barkod (ZPL)",
    expectedSize: "4x6",
    expectedRot: 0,
  },
  {
    name: "T-Soft + HepsiJet (Resmi Barkod)",
    carrier: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    expectedSize: "4x3.1",
    expectedRot: 270,
  },
];

for (const row of layoutMatrix) {
  test(`${row.name} -> ${row.expectedSize} @ ${row.expectedRot}deg`, () => {
    const out = getCarrierZplLayout(row.carrier, row.source, detectOfficialCarrier);
    assert.equal(out.zplSize, row.expectedSize);
    assert.equal(out.zplRotation, row.expectedRot);
  });
}

console.log("\n=== 2. Pazaryeri DHL / Ortak Barkod Guvenlik Kontrolleri ===");

test("Trendyol + DHL siparisi TRND pazaryeri kodu ile acilir", () => {
  assert.match(
    carrierLabelsSrc,
    /channelProvider\s*===\s*["']trendyol["']\s*\?\s*["']TRND["']/,
    "Trendyol icin marketPlaceShortCode = TRND bulunamadi",
  );
  assert.match(
    ordersIndexSrc,
    /isTrendyolDhl\s*=\s*channel\?\.provider\s*===\s*["']trendyol["']\s*&&\s*carrierKey\s*===\s*["']dhl["']/,
    "cargo-label icinde isTrendyolDhl yonlendirmesi eksik",
  );
  assert.match(
    ordersIndexSrc,
    /queryCarrierKey\s*!==\s*["']dhl["']/,
    "cargo-query icinde Trendyol DHL yonlendirmesi eksik",
  );
});

test("Trendyol/N11 takip kodu yoksa sirket hesabindan hatali gonderi acilmaz", () => {
  assert.doesNotMatch(
    adaptersSrc,
    /cargoTrackingNumber[\s\S]{0,60}\|\|\s*orderNumber/,
    "Trendyol/N11 trackingNumber fallback olarak orderNumber kullanmamali",
  );
  assert.match(
    carrierLabelsSrc,
    /if\s*\(\s*mpShort\s*&&\s*!mpSale\s*\)/,
    "Pazaryeri takip kodu eksikken DHL createOrder engellenmeli",
  );
  assert.match(
    adaptersSrc,
    /str\(raw\.cargoSenderNumber\)\s*\|\|\s*str\(raw\.cargoTrackingNumber\)/,
    "N11 icin cargoSenderNumber (kampanya kodu) cargoTrackingNumber'dan once gelmeli",
  );
});

test("Coklu paketli Trendyol/Hepsiburada siparisleri ayristirilir", () => {
  assert.match(
    adaptersSrc,
    /function disambiguateMultiPackageOrderCodes/,
    "Coklu paket ayristirma fonksiyonu eksik",
  );
});

console.log("\n=== 3. Yerel ZPL Motoru & KVKK Kontrolleri ===");

test("KVKK: api.labelary.com projede sifir iz", () => {
  const checkFiles = [
    "apps/desktop/src/utils/zplRenderer.ts",
    "apps/desktop/src/utils/ordersPrint.ts",
    "apps/desktop/src/App.tsx",
    "apps/desktop/electron/main.ts",
    "apps/desktop/electron/preload.ts",
    "workers/orders-hub/src/index.ts",
  ];
  for (const rel of checkFiles) {
    const content = readRel(rel);
    assert.doesNotMatch(content, /labelary/i, `KVKK ihlali: ${rel} icinde labelary bulundu`);
  }
});

test("ZPL ^FT + ^BCR barkod hizalamasi (curX + barcodeH) korunuyor", () => {
  assert.match(
    zplRendererSrc,
    /if\s*\(\s*barcodeOrient\s*===\s*["']R["']\s*\)\s*\{[\s\S]{0,160}ctx\.translate\(\s*curX\s*\+\s*barcodeH\s*,\s*curY\s*\)/,
    "^BCR barkodunda curX + barcodeH hizalamasi bozulmus",
  );
});

test("ZPL ^PW/^LL degerleri kucuk sizeStr yerine dikkate aliniyor", () => {
  assert.match(
    zplRendererSrc,
    /zplW\s*>\s*parsedSize\.widthDots\s*\?\s*zplW\s*:\s*parsedSize\.widthDots/,
    "^PW831^LL0959 boyut genisletmesi eksik",
  );
});

test("ZPL 2D barkod (^BQ/^BX/^B7/^BD) yerel olarak cizilir ve ham verisi metin olarak basilmaz", () => {
  assert.doesNotMatch(
    zplRendererSrc,
    /barcodeType\s*=\s*["']skip2d["']/,
    "2D barkodlar (skip2d ile) sessizce atlanmamali",
  );
  assert.match(zplRendererSrc, /cmd\s*===\s*["']\^BX["']/, "^BX Data Matrix destegi eksik");
  assert.match(zplRendererSrc, /cmd\s*===\s*["']\^BQ["']/, "^BQ QR Code destegi eksik");
  assert.match(zplRendererSrc, /cmd\s*===\s*["']\^B7["']/, "^B7 PDF417 destegi eksik");
  assert.match(zplRendererSrc, /cmd\s*===\s*["']\^BD["']/, "^BD MaxiCode destegi eksik");
  assert.match(zplRendererSrc, /barcodeType\s*===\s*["']datamatrix["']/, "Data Matrix cizim dali eksik");
  assert.match(zplRendererSrc, /barcodeType\s*===\s*["']qrcode["']/, "QR Code cizim dali eksik");
  assert.match(zplRendererSrc, /barcodeType\s*===\s*["']unsupported2d["']/, "Desteklenmeyen 2D komut hata dali eksik");
});

test("ZPL alan sifirlamasi ^FO/^FT yerine ^FS sinirinda yapiliyor", () => {
  const foBlockStart = zplRendererSrc.indexOf('cmd === "^FO" || cmd === "^FT"');
  const fsBlockStart = zplRendererSrc.indexOf('cmd === "^FS"', foBlockStart);
  assert.ok(foBlockStart !== -1 && fsBlockStart > foBlockStart);
  const foBlock = zplRendererSrc.slice(foBlockStart, fsBlockStart);
  assert.doesNotMatch(foBlock, /fontOrient\s*=\s*defaultOrient/, "^FO/^FT icinde fontOrient sifirlanmamali");
  assert.doesNotMatch(foBlock, /flushPending2dIfMissing\s*\(/, "^FO/^FT icinde bekleyen barkod erken hataya dusurulmemeli");
  assert.doesNotMatch(foBlock, /flushPendingBarcodeIfMissing\s*\(/, "^FO/^FT icinde bekleyen barkod erken hataya dusurulmemeli");
  assert.doesNotMatch(foBlock, /^\s*barcodeType\s*=\s*["']none["']/m, "^FO/^FT icinde barcodeType kosulsuz sifirlanmamali");
  assert.doesNotMatch(foBlock, /^\s*barcode2dParams\s*=\s*null/m, "^FO/^FT icinde barcode2dParams kosulsuz sifirlanmamali");
});

test("Ayarlar -> ZPL kalite kontrolleri ve onbellek temizleme bagli", () => {
  assert.match(printerPrefsSrc, /DEFAULT_ZPL_QUALITY/, "printerPrefs.ts icinde DEFAULT_ZPL_QUALITY eksik");
  assert.match(zplRendererSrc, /export function clearZplRenderCache/, "clearZplRenderCache export edilmemis");
  assert.match(settingsPageSrc, /clearZplRenderCache\(\)/, "SettingsPage degisiklikte ZPL onbellegini temizlemeli");
});

console.log("\n=== 4. Guvenlik, ERP & Kuyruk Duzeltmeleri Regresyon Kontrolleri ===");

const fleetSrc = readRel("scripts/cloudflare-fleet.mjs");
const deltaEngineSrc = readRel("workers/erp-connect/src/delta-engine.ts");
const korgunSoapSrc = readRel("workers/erp-connect/src/adapters/korgun-soap.ts");
const outboxDrainerSrc = readRel("workers/erp-connect/src/outbox-drainer.ts");
const storefrontRoutesSrc = readRel("workers/erp-connect/src/storefront-routes.ts");

test("Kargo sorgulama (/internal/cargo-query) salt-okunur (readOnly: true) calisir", () => {
  assert.match(
    ordersIndexSrc,
    /fetchDhlMngOfficialLabel\([\s\S]{0,200}\{\s*readOnly:\s*true\s*\}/,
    "DHL kargo-query readOnly: true gecmiyor",
  );
  assert.match(
    ordersIndexSrc,
    /fetchHepsijetOfficialLabel\([\s\S]{0,200}\{\s*readOnly:\s*true\s*\}/,
    "HepsiJet kargo-query readOnly: true gecmiyor",
  );
  assert.match(
    carrierLabelsSrc,
    /options\?:\s*\{\s*readonly\s+readOnly\?:\s*boolean/,
    "carrierLabels readOnly opsiyonu eksik",
  );
});

test("DHL JWT onbellegi, zaman asimi yeniden denemesi ve arka plan on-kayit aktif", () => {
  assert.match(
    carrierLabelsSrc,
    /const dhlJwtCache = new Map/,
    "carrierLabels.ts icinde dhlJwtCache eksik",
  );
  assert.match(
    carrierLabelsSrc,
    /if\s*\(\s*options\?\.preRegisterOnly\s*\)/,
    "carrierLabels.ts icinde preRegisterOnly erken donusu eksik",
  );
  assert.match(
    ordersIndexSrc,
    /async function scheduleDhlPreRegister/,
    "orders-hub/src/index.ts icinde scheduleDhlPreRegister eksik",
  );
  assert.match(
    ordersIndexSrc,
    /c\.executionCtx\.waitUntil\(scheduleDhlPreRegister/,
    "orders-hub/src/index.ts /internal/report waitUntil on-kayit cagrisi eksik",
  );
});

test("N11 hafta ici otomatik onaylama (Cumartesi/Pazar haric) ve Ayarlar baglantisi aktif", () => {
  assert.match(
    adaptersSrc,
    /export function isIstanbulWeekday/,
    "adapters.ts isIstanbulWeekday fonksiyonu eksik",
  );
  assert.match(
    adaptersSrc,
    /\/rest\/order\/v1\/update/,
    "adapters.ts N11 PUT /rest/order/v1/update cagrisi eksik",
  );
  assert.match(
    ordersIndexSrc,
    /\/internal\/settings\/n11-auto-approve/,
    "orders-hub N11 otomatik onaylama ayar endpointi eksik",
  );
  assert.match(
    adaptersSrc,
    /shipmentPackages\?status=Picking&orderByDirection=DESC&size=100/,
    "adapters.ts N11 Picking sorgusunda orderByDirection=DESC eksik",
  );
  assert.match(
    ordersIndexSrc,
    /async function loadUnpackedRecentLabeledCodes/,
    "orders-hub barkodu basilmis paketlenmemis N11 Shipped takibi eksik",
  );
  assert.match(
    settingsPageSrc,
    /apiOrdersSetN11AutoApprove/,
    "SettingsPage N11 otomatik onaylama ayari bagli degil",
  );
});

test("HepsiJet API adresi yalnizca HTTPS hepsijet.com alan adina izin verir", () => {
  assert.match(
    carrierLabelsSrc,
    /function resolveSafeHepsijetBaseUrl/,
    "resolveSafeHepsijetBaseUrl fonksiyonu eksik",
  );
  assert.match(
    carrierLabelsSrc,
    /hepsijet\.com/,
    "HepsiJet domain beyaz listesi eksik",
  );
});

test("Yeniden kurulumda mevcut D1 varsa ENCRYPTION_KEY / JWT_SECRET korunur", () => {
  assert.match(
    fleetSrc,
    /const encryptionKey = existedBefore \? "" :/,
    "cloudflare-fleet.mjs mevcut D1 icin encryptionKey korumasi eksik",
  );
  assert.match(
    fleetSrc,
    /preserveEnvironment:\s*existedBefore/,
    "cloudflare-fleet.mjs mevcut D1 icin preserveEnvironment korumasi eksik",
  );
});

test("%0 KDV urunlerde varsayilan %10'a dusmez (>= 0 kontrolu)", () => {
  assert.doesNotMatch(
    outboxDrainerSrc,
    /vat_rate_bps\s*>\s*0\s*\?\s*.*:\s*1000/,
    "outbox-drainer.ts icinde vat_rate_bps > 0 hatasi kalmis",
  );
  assert.doesNotMatch(
    outboxDrainerSrc,
    /agg\.vat_bps\s*>\s*0\s*\?\s*agg\.vat_bps\s*:\s*1000/,
    "outbox-drainer.ts parent KDV hesabinda > 0 hatasi kalmis",
  );
  assert.doesNotMatch(
    storefrontRoutesSrc,
    /sku\.vat_rate_bps\s*>\s*0\s*\?\s*sku\.vat_rate_bps\s*:\s*1000/,
    "storefront-routes.ts icinde vat_rate_bps > 0 hatasi kalmis",
  );
});

test("Sifir stok koruma esigi 0 girilse bile en az 1 urun sartini korur", () => {
  assert.match(
    deltaEngineSrc,
    /effectiveMinCatalog\s*=\s*Math\.max\(\s*1\s*,\s*config\.zeroStockMinCatalogCount\s*\)/,
    "delta-engine.ts Math.max(1, config.zeroStockMinCatalogCount) korumasi eksik",
  );
});

test("Urun adi degisikligi hash'e dahil ve stok artisinda last_movement_at temizlenir", () => {
  assert.match(
    deltaEngineSrc,
    /const hashInput\s*=\s*\[\s*row\.productName,/,
    "hashInput icinde row.productName eksik",
  );
  assert.doesNotMatch(
    deltaEngineSrc,
    /last_movement_at\s*=\s*COALESCE\(excluded\.last_movement_at/,
    "ON CONFLICT icinde COALESCE eski last_movement_at degerini silmeyi engelliyor",
  );
});

test("Coklu depo birlestirmede bos/sifir fiyat onceki deponun fiyatini ezmez", () => {
  assert.match(
    korgunSoapSrc,
    /function mergeNonEmptyFields/,
    "korgun-soap.ts mergeNonEmptyFields fonksiyonu eksik",
  );
  assert.match(
    korgunSoapSrc,
    /fields:\s*mergeNonEmptyFields\(existing\.fields,\s*row\.fields\)/,
    "korgun-soap.ts mergeNonEmptyFields cagrisi eksik",
  );
});

test("Outbox eszamanli kilit (processing) ve magaza bazli sayac izolasyonu aktif", () => {
  assert.match(
    outboxDrainerSrc,
    /SET status = 'processing'[\s\S]{0,120}AND status = 'pending'/,
    "outbox-drainer.ts atomik processing kilidi eksik",
  );
  assert.match(
    outboxDrainerSrc,
    /let sfSent = 0;\s*let sfSkipped = 0;\s*let sfFailed = 0;/,
    "outbox-drainer.ts magaza bazli sayaclar eksik",
  );
});

test("Yerinde varyant onarimi silmeden yalnizca typeId1/typeId2/sku/variantCode gunceller, onay ve geri okuma zorunludur", () => {
  const tsoftV3Src = readRel("workers/erp-connect/src/tsoft-v3.ts");
  const sfRoutesSrc = readRel("workers/erp-connect/src/storefront-routes.ts");
  const repairFnStart = tsoftV3Src.indexOf("export async function tsoftV3ApplyVariantRepairs");
  assert.ok(repairFnStart > 0, "tsoftV3ApplyVariantRepairs bulunamadi");
  const repairFnBody = tsoftV3Src.slice(repairFnStart);

  // Never delete products or variants
  assert.doesNotMatch(repairFnBody, /method:\s*["']DELETE["']|tsoftDelete/i, "Varyant onariminda silme cagrisi yasak");
  // Never touch stock, price, category, or images
  assert.doesNotMatch(
    repairFnBody,
    /patchAttrs\.(?:stock|salePrice|salePriceDiscount|isActive|productBarcode)/,
    "Varyant onarimi stok/fiyat/aktiflik/barkod degistirmemeli",
  );
  // Store-wide code uniqueness check before PATCH
  assert.match(repairFnBody, /tsoftFindVariantByCode/, "Magaza geneli Webservis Kodu benzersizlik kontrolu eksik");
  // Post-PATCH T-Soft read-back verification
  assert.match(repairFnBody, /tsoftFetchVariantsByProductId/, "Guncelleme sonrasi T-Soft geri okuma dogrulamasi eksik");
  // Explicit user approval snapshot required in apply mode
  assert.match(sfRoutesSrc, /APPROVAL_REQUIRED/, "Toplu/tekil onarimda kullanici onayi zorunlulugu eksik");
  assert.match(sfRoutesSrc, /approvedByKey\.size === 0/, "approvedChanges bosken apply engellenmeli");
  assert.match(sfRoutesSrc, /variant_repair_snapshots/, "Geri alma snapshot kaydi eksik");
});

test("orders-hub onbellek takip no dogrulamasi kismi includes kullanmaz ve tam barkod alani eslesmesi ister", () => {
  assert.doesNotMatch(
    ordersIndexSrc,
    /cached\.payload\.toUpperCase\(\)\.includes\(order\.trackingNumber\.toUpperCase\(\)\)/,
    "orders-hub onbellek kontrolunde kismi includes() kalmamali",
  );
  const fnBody = extractFunctionBody(ordersIndexSrc, "function zplHasExactBarcodeFieldMatch(");
  const strippedBody = fnBody
    .replace(/:\s*"linear"\s*\|\s*"2d"\s*\|\s*null/g, "")
    .replace(/:\s*RegExpExecArray\s*\|\s*null/g, "");
  const zplHasExactBarcodeFieldMatch = new Function("zpl", "targetId", strippedBody);

  // Partial prefix must NOT match
  assert.equal(
    zplHasExactBarcodeFieldMatch("^XA^FO50,50^BCN,80,N,N,N^FD123456789012^FS^XZ", "1234567890"),
    false,
    "1234567890 kismi oneki 123456789012 barkoduyla eslesmemeli",
  );
  // Plain text ^FD must NOT match
  assert.equal(
    zplHasExactBarcodeFieldMatch("^XA^FO50,50^A0N,30,30^FD1234567890^FS^FO50,100^BCN,80,N,N,N^FD9999999999^FS^XZ", "1234567890"),
    false,
    "Duz metin ^FD alani barkod kimligi sayilmamali",
  );
  // Exact linear barcode (and Code128 subset prefix + mid-string mode switch for odd-length numeric codes) MUST match
  assert.equal(
    zplHasExactBarcodeFieldMatch("^XA^FO50,100^BCN,80,N,N,N^FD>:1234567890^FS^XZ", "1234567890"),
    true,
    "Tam cizgili barkod eslesmesi kabul edilmeli",
  );
  assert.equal(
    zplHasExactBarcodeFieldMatch("^XA^FO50,100^BCN,80,N,N,N^FD>;11300000000004>64^FS^XZ", "113000000000044"),
    true,
    "Tek haneli Code128 Subset C->B (>6) gecisli tam barkod eslesmesi kabul edilmeli",
  );
  assert.equal(
    zplHasExactBarcodeFieldMatch("^XA^FO50,100^BCN,80,N,N,N^FD>;11300000000004>64^FS^XZ", "11300000000004"),
    false,
    "Code128 >6 temizlendikten sonra kismi eslesme yine reddedilmeli",
  );
  // Exact 2D token MUST match
  assert.equal(
    zplHasExactBarcodeFieldMatch("^XA^FO50,100^BQN,2,4^FDQA,1234567890^FS^XZ", "1234567890"),
    true,
    "Tam 2D barkod token eslesmesi kabul edilmeli",
  );
});

console.log("\n=== 5. Strict TypeScript (sifir any) Kontrolu ===");

test("Barkod/ZPL ve ERP dosyalarinda any kullanimi yok", () => {
  const files = [
    "workers/orders-hub/src/index.ts",
    "workers/orders-hub/src/carrierLabels.ts",
    "workers/orders-hub/src/adapters.ts",
    "workers/erp-connect/src/delta-engine.ts",
    "workers/erp-connect/src/outbox-drainer.ts",
    "workers/erp-connect/src/tsoft-v3.ts",
    "workers/erp-connect/src/storefront-routes.ts",
    "workers/erp-connect/src/adapters/korgun-soap.ts",
    "apps/desktop/src/utils/zplRenderer.ts",
    "apps/desktop/src/utils/printerPrefs.ts",
    "apps/desktop/src/components/SettingsPage.tsx",
    "apps/desktop/src/components/ConnectPage.tsx",
  ];
  for (const rel of files) {
    const content = readRel(rel);
    assert.doesNotMatch(content, /:\s*any\b|\bas\s+any\b/, `${rel} icinde 'any' bulundu`);
  }
});

console.log(`\nSonuc: ${passed} basarili, ${failed} basarisiz.\n`);
if (failed > 0) {
  process.exit(1);
}
