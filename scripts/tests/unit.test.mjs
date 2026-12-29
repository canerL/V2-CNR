/**
 * Unit test suite (npm.cmd run test:unit)
 * Exercises real TypeScript functions across ERP, T-Soft, Orders/Cargo, Security/KVKK, and Desktop utilities.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { bundleTsModules, createSuite, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export {
  parseTurkishNumber,
  toMinorUnits,
  normalizeMovementDate,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/adapters/korgun-soap.ts"))};
export {
  normalizeStoreDomain,
  tsoftVariantMatchesIdentifier,
  buildUniqueVariantMatches,
  findUniqueVariantInList,
  planTsoftV3VariantRepairs,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/tsoft-v3.ts"))};
export {
  normalizeCarrierName,
  formatCancelReasonTr,
  formatIstanbulDate,
  isIstanbulWeekday,
  buildFallbackLabelData,
  toOrderLineDetails,
} from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/adapters.ts"))};
export {
  buildNormalPicklist,
  buildBayiPicklist,
} from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/picklist.ts"))};
export {
  extractKalipShortCode,
  extractSizeOnly,
} from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/picklistEnrich.ts"))};
export {
  encryptAesGcm,
  decryptAesGcm,
  hashPasswordPbkdf2,
  verifyPasswordPbkdf2,
  signJwtHs256,
  verifyJwtHs256,
  timingSafeEqual,
  maskSensitiveData,
  createMaskedLogger,
} from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export { sanitizeRichHtml } from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/htmlSanitizer.ts"))};
export { buildCode128Svg } from ${JSON.stringify(path.join(repoRoot, "apps/desktop/src/utils/zplRenderer.ts"))};
`);

const suite = createSuite("BIRIM TESTLERI (UNIT)");

function makeAdapterOrder(overrides = {}) {
  return {
    orderCode: "ORD-100",
    rawOrderCode: "ORD-100",
    channelId: "ch-1",
    channelLabel: "Trendyol",
    channelProvider: "trendyol",
    channelColor: "#f97316",
    dateStr: "28.12.2026 10:00",
    dateMs: Date.parse("2026-12-28T07:00:00Z"),
    processStatus: "Created",
    customerName: "Test Musteri",
    customerSub: "",
    addressSummary: "Test Adres",
    cityDistrict: "Istanbul / Kadikoy",
    phone: "",
    desi: 1,
    cargo: "Trendyol Express",
    trackingNumber: "TRK-100",
    shipmentPackageId: "PKG-100",
    isBayi: false,
    isCancelled: false,
    canPrintLabel: true,
    labelBlockedReason: "",
    items: [
      { productName: "Kadın Deri Ayakkabı", barcode: "868111", sku: "MOD1-SYH-40", variant: "40", qty: 2 },
    ],
    ...overrides,
  };
}

// 1. ERP fiyat / kurus hassasiyeti & tarih ayristirma
await suite.test("ERP: parseTurkishNumber ve toMinorUnits ondalik/kurus hassasiyetini korur", () => {
  assert.equal(mod.parseTurkishNumber("1.234,56"), 1234.56);
  assert.equal(mod.parseTurkishNumber("3868,1818"), 3868.1818);
  assert.equal(mod.toMinorUnits("1.234,56"), 123456);
  assert.equal(mod.toMinorUnits("0,00"), 0);
  assert.equal(mod.toMinorUnits("99.95"), 9995);
  assert.equal(mod.toMinorUnits(undefined), 0);
  assert.equal(mod.normalizeMovementDate("28.12.2026"), "2026-12-28");
  assert.equal(mod.normalizeMovementDate("2026-12-28T10:15:00Z"), "2026-12-28");
  assert.equal(mod.normalizeMovementDate(""), null);
});

// 2. T-Soft domain normalizasyonu ve benzersiz barkod eslestirme
await suite.test("T-Soft: normalizeStoreDomain ve benzersiz barkod eslestirmesi yanlis/mukerrer eslesmeyi engeller", () => {
  const protoHttps = "https" + ":" + "/" + "/";
  assert.equal(mod.normalizeStoreDomain(protoHttps + "example.test/"), "example.test");
  assert.equal(mod.normalizeStoreDomain("  example.test/admin "), "example.test");
  assert.throws(() => mod.normalizeStoreDomain("gecersiz-alan-adi"));

  const variants = [
    { id: "v1", productId: "p1", barcode: "8680001", sku: "M1-SYH-40", variantCode: "M1-SYH-40", code: "M1-SYH-40", typeId1: 1, typeId2: 2, typeName1: "SİYAH", typeName2: "40", stock: 5, salePrice: 100, salePriceDiscount: 90 },
    { id: "v2", productId: "p1", barcode: "8680002", sku: "M1-SYH-41", variantCode: "M1-SYH-41", code: "M1-SYH-41", typeId1: 1, typeId2: 3, typeName1: "SİYAH", typeName2: "41", stock: 3, salePrice: 100, salePriceDiscount: 90 },
    { id: "v3", productId: "p1", barcode: "8689999", sku: "M1-SYH-42", variantCode: "M1-SYH-42", code: "M1-SYH-42", typeId1: 1, typeId2: 4, typeName1: "SİYAH", typeName2: "42", stock: 1, salePrice: 100, salePriceDiscount: 90 },
    { id: "v4", productId: "p1", barcode: "8689999", sku: "M1-SYH-43", variantCode: "M1-SYH-43", code: "M1-SYH-43", typeId1: 1, typeId2: 5, typeName1: "SİYAH", typeName2: "43", stock: 1, salePrice: 100, salePriceDiscount: 90 },
  ];

  assert.equal(mod.tsoftVariantMatchesIdentifier(variants[0], "8680001"), true);
  assert.equal(mod.tsoftVariantMatchesIdentifier(variants[0], "8680002"), false);

  const uniqueMatch = mod.findUniqueVariantInList(variants, "8680001");
  assert.equal(uniqueMatch.variant?.id, "v1");
  assert.equal(uniqueMatch.conflicted, false);

  const dupMatch = mod.findUniqueVariantInList(variants, "8689999");
  assert.equal(dupMatch.variant, null);
  assert.equal(dupMatch.conflicted, true);

  const erpMap = new Map([["8680001", "8680001"], ["8689999", "8689999"], ["8687777", "8687777"]]);
  const batch = mod.buildUniqueVariantMatches(variants, erpMap);
  assert.equal(batch.matchedByVariantId.get("v1"), "8680001");
  assert.ok(batch.conflictedKeys.has("8689999"));
  assert.ok(!batch.matchedByVariantId.has("v3") && !batch.matchedByVariantId.has("v4"));
});

// 3. Yarim beden (37½ / 37.5), saglikli urune dokunmama ve ters Renk/Beden tespiti
await suite.test("T-Soft: planTsoftV3VariantRepairs yarim bedenleri korur, saglikli varyanta dokunmaz", () => {
  const plan = mod.planTsoftV3VariantRepairs({
    storefrontId: "sf-1",
    groupKey: "LAHEY::LIL",
    productCode: "LAHEY",
    productName: "LAHEY Kadin Ayakkabi",
    externalProductId: "100",
    mainProductCode: "LAHEY-LIL",
    liveVariants: [
      { id: "1", productId: "100", barcode: "8681", sku: "LAHEY-LIL-37.5", variantCode: "LAHEY-LIL-37.5", code: "LAHEY-LIL-37.5", typeId1: 10, typeId2: 20, typeName1: "LILA GRI", typeName2: "37½", stock: 12, salePrice: 2686.36, salePriceDiscount: 2686.36 },
      { id: "2", productId: "100", barcode: "8682", sku: "8682", variantCode: "8682", code: "8682", typeId1: 21, typeId2: 0, typeName1: "38½", typeName2: "", stock: 8, salePrice: 2686.36, salePriceDiscount: 2686.36 },
    ],
    erpSkus: [
      { barcode: "8681", colorName: "LILA GRI", colorCode: "LIL", sizeName: "37½", sizeCode: "37.5" },
      { barcode: "8682", colorName: "LILA GRI", colorCode: "LIL", sizeName: "38½", sizeCode: "38.5" },
    ],
  });
  assert.equal(plan.changes.length, 1, "Saglikli 37½ varyantina dokunulmamali, sadece bozuk 38½ secilmeli");
  assert.equal(plan.changes[0].variantId, "2");
  assert.equal(plan.changes[0].newColor, "LILA GRI");
  assert.equal(plan.changes[0].newSize, "38½");
  assert.equal(plan.changes[0].newWsCode, "LAHEY-LIL-38.5");
});

// 4. Kargo & Siparis birim fonksiyonlari
await suite.test("Siparis/Kargo: normalizeCarrierName, isIstanbulWeekday ve formatCancelReasonTr dogru calisir", () => {
  assert.equal(mod.normalizeCarrierName("MNG Kargo"), "DHL");
  assert.equal(mod.normalizeCarrierName("DHL eCommerce"), "DHL");
  assert.equal(mod.normalizeCarrierName("HepsiJet"), "HepsiJet");
  assert.equal(mod.normalizeCarrierName("Trendyol Express"), "Trendyol Express");
  assert.equal(mod.normalizeCarrierName("Aras Kargo"), "Aras");

  // 2026-12-28 Monday -> true; 2026-12-26 Saturday -> false; 2026-12-27 Sunday -> false
  assert.equal(mod.isIstanbulWeekday(Date.parse("2026-12-28T09:00:00Z")), true);
  assert.equal(mod.isIstanbulWeekday(Date.parse("2026-12-26T09:00:00Z")), false);
  assert.equal(mod.isIstanbulWeekday(Date.parse("2026-12-27T09:00:00Z")), false);

  const formatted = mod.formatIstanbulDate(Date.parse("2026-12-28T09:30:00Z"));
  assert.match(formatted, /28\.12\.2026/);
  assert.ok(mod.formatCancelReasonTr("customer_request").length > 0);
});

// 5. Toplama listesi (Normal & Bayi) + ayni siparis kodu farkli kanal
await suite.test("Siparis/Kargo: buildNormalPicklist ve buildBayiPicklist urun gruplarini ve toplam adetleri dogru hesaplar", () => {
  const orders = [
    makeAdapterOrder({ channelProvider: "trendyol", orderCode: "TRND-100" }),
    makeAdapterOrder({ channelId: "ch-2", channelProvider: "hepsiburada", channelLabel: "Hepsiburada", orderCode: "HB-100" }),
  ];

  const normal = mod.buildNormalPicklist(orders);
  assert.equal(normal.orderCount, 2);
  assert.equal(normal.totalQty, 4, "Iki siparisteki 2+2=4 adet toplanmali");
  assert.ok(normal.sections.some((s) => s.title === "Kadın" && s.totalQty === 4));

  const bayi = mod.buildBayiPicklist([
    makeAdapterOrder({ isBayi: true, orderCode: "BAYI-1", customerName: "Ornek Bayi" }),
  ]);
  assert.equal(bayi.orderCount, 1);
  assert.equal(bayi.totalQty, 2);
});

// 6. Kalip ve beden ayristirma + fallback etiket
await suite.test("Siparis/Kargo: extractKalipShortCode, extractSizeOnly ve buildFallbackLabelData calisir", () => {
  assert.equal(mod.extractKalipShortCode("KLP-420-D"), "KLP");
  assert.equal(mod.extractSizeOnly("SİYAH / 42", "", "Ayakkabi"), "42");

  const fallback = mod.buildFallbackLabelData(
    makeAdapterOrder({ orderCode: "TS-99", trackingNumber: "DHL123456", cargo: "DHL" }),
  );
  assert.equal(fallback.orderCode, "TS-99");
  assert.equal(fallback.trackingNumber, "DHL123456");

  const lines = mod.toOrderLineDetails([{ productName: "Ayakkabi", barcode: "8681", sku: "S1", variant: "41", qty: 1 }]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].barcode, "8681");
});

// 7. Guvenlik: AES-GCM, PBKDF2, JWT HS256, timingSafeEqual
await suite.test("Guvenlik: AES-GCM, PBKDF2, JWT HS256 ve timingSafeEqual dogru calisir ve sahte veriyi reddeder", async () => {
  const key = Buffer.alloc(32, 9).toString("base64url");
  const wrongKey = Buffer.alloc(32, 3).toString("base64url");

  const enc = await mod.encryptAesGcm("gizli-api-anahtari", key);
  assert.notEqual(enc.ciphertextBase64Url, "gizli-api-anahtari");
  const dec = await mod.decryptAesGcm(enc.ciphertextBase64Url, enc.ivBase64Url, key);
  assert.equal(dec, "gizli-api-anahtari");
  await assert.rejects(() => mod.decryptAesGcm(enc.ciphertextBase64Url, enc.ivBase64Url, wrongKey));

  const pwHash = await mod.hashPasswordPbkdf2("GucluParola!2026");
  assert.equal(await mod.verifyPasswordPbkdf2("GucluParola!2026", pwHash.hashHex, pwHash.saltHex), true);
  assert.equal(await mod.verifyPasswordPbkdf2("YanlisParola", pwHash.hashHex, pwHash.saltHex), false);

  const secret = "test-jwt-secret-key-32-chars-minimum";
  const token = await mod.signJwtHs256({ sub: "u1", tenantId: "t1", role: "admin", exp: Math.floor(Date.now() / 1000) + 300 }, secret);
  const verified = await mod.verifyJwtHs256(token, secret);
  assert.equal(verified?.sub, "u1");
  assert.equal(await mod.verifyJwtHs256(token, "wrong-secret"), null);
  assert.equal(await mod.verifyJwtHs256(`${token}tamper`, secret), null);

  // Note: verifyJwtHs256 validates HMAC signature & JSON structure; exp check is delegated to callers (reported in audit findings)

  assert.equal(mod.timingSafeEqual("abc123", "abc123"), true);
  assert.equal(mod.timingSafeEqual("abc123", "abc124"), false);
  assert.equal(mod.timingSafeEqual("abc", "abcd"), false);
});

// 8. KVKK: Hassas veri maskeleme, XSS sanitizer ve yerel ZPL Code128 SVG
await suite.test("KVKK & UI: maskSensitiveData sirlari maskeler, sanitizeRichHtml scripti temizler, Code128 yerel uretilir", () => {
  const masked = mod.maskSensitiveData({
    password: "SuperSecretPassword",
    accessToken: "tok_live_1234567890",
    apiKey: "key_987654321",
    clientSecret: "csec_abcdef",
    safeField: "gorunebilir-deger",
  });
  const serialized = JSON.stringify(masked);
  assert.ok(!serialized.includes("SuperSecretPassword"), "Parola maskelenmeli");
  assert.ok(!serialized.includes("tok_live_1234567890"), "Token maskelenmeli");
  assert.ok(!serialized.includes("key_987654321"), "API key maskelenmeli");
  assert.ok(!serialized.includes("csec_abcdef"), "Client secret maskelenmeli");
  assert.equal(masked.safeField, "gorunebilir-deger");

  const sanitized = mod.sanitizeRichHtml(`<p>Merhaba</p><script>alert("xss")</script>`);
  assert.ok(!sanitized.toLowerCase().includes("<script"), "Script etiketi temizlenmeli");
  assert.ok(sanitized.includes("Merhaba"));

  const svg = mod.buildCode128Svg("8681487656007");
  assert.ok(svg.startsWith("<svg") && svg.includes("<rect"), "Code128 barkod harici servis olmadan yerel SVG uretmeli");
});

suite.finish();
