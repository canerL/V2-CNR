/**
 * Comprehensive Integration & Fault-Matrix test suite (npm.cmd run test:integration)
 * Runs real ERP delta-engine, T-Soft V3 API clients, and storefront routes against
 * real SQLite migrations (0001..0010) and offline mock HTTP fault injection.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, withOfflineFetch, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export { encryptAesGcm } from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export { runErpConnectionSync } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/delta-engine.ts"))};
export {
  tsoftFetchProductsPage,
  tsoftFetchVariantsByProductId,
  tsoftPatchVariant,
  tsoftV3CreateVariants,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/tsoft-v3.ts"))};
`);

const suite = createSuite("ENTEGRASYON & HATA/KESINTI MATRISI TESTLERI (INTEGRATION)");
const ENC_KEY = Buffer.alloc(32, 11).toString("base64url");

function buildKorgunSoapXml(rows) {
  const itemsXml = rows
    .map(
      (r) => `<Table>
        <Barkod>${r.barcode}</Barkod>
        <StokKodu>${r.productCode}</StokKodu>
        <StokAdi>${r.productName}</StokAdi>
        <RenkKodu>${r.colorCode ?? ""}</RenkKodu>
        <RenkAdi>${r.colorName ?? ""}</RenkAdi>
        <Beden>${r.sizeName ?? ""}</Beden>
        <Miktar>${r.stock}</Miktar>
        <KdvOrani>${r.vat}</KdvOrani>
        <ListeFiyati>${r.listPrice}</ListeFiyati>
        <SatisFiyati>${r.salePrice}</SatisFiyati>
      </Table>`,
    )
    .join("");
  const soapNs = "http" + ":" + "//schemas.xmlsoap.org/soap/envelope/";
  return `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="${soapNs}"><soap:Body><StokListesiResponse><StokListesiResult><NewDataSet>${itemsXml}</NewDataSet></StokListesiResult></StokListesiResponse></soap:Body></soap:Envelope>`;
}

// 1. Real delta-engine: %0 KDV, multi-warehouse merge (empty/zero price never overwrites), name change hash, stock increase clears last_movement_at
await suite.test("ERP Delta Motoru: %0 KDV, coklu depo fiyat korumasi, urun adi degisikligi ve last_movement_at temizleme", async () => {
  const { d1 } = createRealD1();
  const secrets = {
    endpointUrl: "https" + ":" + "//erp.mock.test/service.asmx",
  };
  const enc = await mod.encryptAesGcm(JSON.stringify(secrets), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["DEPO1", "DEPO2"],
    stockOperation: "StokListesi",
    catalogOperation: "StokListesi",
    priceFieldMapping: {
      siteListField: "ListeFiyati",
      siteSaleField: "SatisFiyati",
      marketplaceListField: "ListeFiyati",
      marketplaceSaleField: "SatisFiyati",
      dealerField: "SatisFiyati",
    },
    currency: "TRY",
    defaultVatRateBps: 1000,
    zeroStockMinCatalogCount: 0,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-int-1', 't-int', 'Mock Korgun', 'ACC1', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();

  await d1
    .prepare(
      `INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json)
       VALUES ('t-int', 'erp-int-1', 'wsdl_param_map', ?)`,
    )
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  // First sync: Warehouse 1 has price 1500,00 & 0% KDV; Warehouse 2 has stock 4 & price 0,00 (must NOT overwrite 1500!)
  const run1 = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init.body ?? "");
      if (body.includes("DEPO1")) {
        return new Response(
          buildKorgunSoapXml([
            { barcode: "8687001", productCode: "M700", productName: "Ilk Ad", colorCode: "SYH", colorName: "SİYAH", sizeName: "40", stock: 6, vat: "0", listPrice: "1.500,00", salePrice: "1.250,50" },
          ]),
          { status: 200, headers: { "Content-Type": "text/xml" } },
        );
      }
      return new Response(
        buildKorgunSoapXml([
          { barcode: "8687001", productCode: "M700", productName: "Ilk Ad", colorCode: "SYH", colorName: "SİYAH", sizeName: "40", stock: 4, vat: "0", listPrice: "0", salePrice: "0" },
        ]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      );
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-int", "erp-int-1", "manual"),
  );

  assert.equal(run1.status, "success", `run1 failed: ${run1.message}`);
  const sku1 = await d1
    .prepare(`SELECT stock_quantity, site_list_minor, site_sale_minor, vat_rate_bps, product_name, payload_hash FROM erp_sku_state WHERE barcode = '8687001'`)
    .first();
  assert.equal(sku1.stock_quantity, 10, "Iki depo stoku toplanmali (6+4=10)");
  assert.equal(sku1.site_list_minor, 150000, "2. deponun 0 fiyati 1. deponun 1500 TL fiyatini ezmemeli");
  assert.equal(sku1.site_sale_minor, 125050, "Ondalik hassasiyet 1250,50 -> 125050 kurus korunmali");
  assert.equal(sku1.vat_rate_bps, 0, "%0 KDV varsayilan %10'a dusmemeli");

  // Set last_movement_at manually, then sync with increased stock + changed product name
  await d1
    .prepare(`UPDATE erp_sku_state SET last_movement_at = '2026-01-15' WHERE barcode = '8687001'`)
    .run();

  const run2 = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init.body ?? "");
      if (body.includes("DEPO1")) {
        return new Response(
          buildKorgunSoapXml([
            { barcode: "8687001", productCode: "M700", productName: "Yeni Urun Adi", colorCode: "SYH", colorName: "SİYAH", sizeName: "40", stock: 12, vat: "0", listPrice: "1.500,00", salePrice: "1.250,50" },
          ]),
          { status: 200, headers: { "Content-Type": "text/xml" } },
        );
      }
      return new Response(buildKorgunSoapXml([]), { status: 200, headers: { "Content-Type": "text/xml" } });
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-int", "erp-int-1", "cron"),
  );
  assert.equal(run2.status, "success", `run2 failed: ${run2.message}`);
  const sku2 = await d1
    .prepare(`SELECT stock_quantity, product_name, payload_hash, last_movement_at FROM erp_sku_state WHERE barcode = '8687001'`)
    .first();
  assert.equal(sku2.stock_quantity, 12);
  assert.equal(sku2.product_name, "Yeni Urun Adi");
  assert.notEqual(sku2.payload_hash, sku1.payload_hash, "Urun adi degisikligi payload_hash'i guncellemeli");
  assert.equal(sku2.last_movement_at, null, "Stok artisinda eski last_movement_at temizlenmeli");
});

// 2. HTTP Fault & Outage Matrix (Network drop, AbortError timeout, 400/401/403/404/409/422/429/500/503, invalid JSON)
await suite.test("Hata & Kesinti Matrisi: Ag kopmasi, zaman asimi, HTTP 400..503 ve bozuk JSON asla basarili gosterilmez", async () => {
  const statusCodes = [400, 401, 403, 404, 409, 422, 429, 500, 503];
  for (const code of statusCodes) {
    await assert.rejects(
      () =>
        withOfflineFetch(
          async () => new Response(JSON.stringify({ message: `err-${code}` }), { status: code }),
          () => mod.tsoftFetchProductsPage("fault.test", "2026-01", "tok", 1, 20),
        ),
      `HTTP ${code} hata firlatmali`,
    );
  }

  // Network drop
  await assert.rejects(
    () =>
      withOfflineFetch(
        async () => {
          throw new TypeError("fetch failed");
        },
        () => mod.tsoftFetchProductsPage("fault.test", "2026-01", "tok", 1, 20),
      ),
    "Ag kesintisi hata firlatmali",
  );

  // Timeout (AbortError)
  await assert.rejects(
    () =>
      withOfflineFetch(
        async () => {
          const e = new Error("The operation was aborted");
          e.name = "AbortError";
          throw e;
        },
        () => mod.tsoftFetchVariantsByProductId("fault.test", "2026-01", "tok", "100"),
      ),
    "Zaman asimi (AbortError) hata firlatmali",
  );

  // Invalid / 502 HTML response on PATCH -> MUST reject (never silent success!)
  await assert.rejects(
    () =>
      withOfflineFetch(
        async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
        () => mod.tsoftPatchVariant("fault.test", "2026-01", "tok", "900", { stock: 5 }),
      ),
    "502 HTML yaniti hata firlatmali",
  );
});

// 3. Second-page pagination failure during variant-group-options fetch -> MUST fail honestly
await suite.test("Sayfalama Kesintisi: 2. sayfa 503 verdiginde islem kismi veriyle basarili sayilmaz", async () => {
  let optionPageCalls = 0;
  const res = await withOfflineFetch(
    async (urlStr) => {
      if (urlStr.includes("/catalog/variant-groups")) {
        return new Response(
          JSON.stringify({ data: [{ id: 1, name: "Renk" }, { id: 2, name: "Beden" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (urlStr.includes("/catalog/variant-group-options")) {
        optionPageCalls += 1;
        if (optionPageCalls === 1) {
          const items = Array.from({ length: 100 }, (_, i) => ({
            id: 1000 + i,
            variantGroupId: 1,
            name: `RENK_${i}`,
          }));
          return new Response(JSON.stringify({ data: items }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Service Unavailable", { status: 503 });
      }
      if (urlStr.includes("/catalog/variants")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    },
    () =>
      mod.tsoftV3CreateVariants({
        storeDomain: "pagefail.test",
        apiVersion: "2026-01",
        accessToken: "tok",
        productId: "555",
        mainProductCode: "M555-SYH",
        colorName: "SİYAH",
        defaultSalePrice: 100,
        variants: [{ barcode: "868555", sizeLabel: "40", sizeCode: "40", stock: 3, listPrice: 120, salePrice: 100 }],
      }),
  );
  assert.equal(res.ok, false, "2. sayfa 503 verdiginde varyant ekleme basarili gosterilmemeli");
  assert.equal(res.postAttempted, false, "2. sayfa hatasinda POST denemesi yapilmamali");
});

suite.finish();
