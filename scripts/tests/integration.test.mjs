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

// 4. [Bulgu #1] Stale ERP sync must NEVER overwrite newer stock/price; expired lease recovers; other tenants/connections are not blocked
await suite.test("Bulgu #1: Eski ERP cekimi yeni stok ve fiyati ezemez, suresi biten kilit kurtarilir, baska magaza engellenmez", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-race.mock.test/service.asmx" }), ENC_KEY);
  const baseConfig = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  for (const [id, tid] of [["erp-race-1", "t-race"], ["erp-race-2", "t-other"]]) {
    await d1
      .prepare(
        `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
         VALUES (?, ?, 'Race ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
      )
      .bind(id, tid, enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(baseConfig))
      .run();
    await d1
      .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES (?, ?, 'wsdl_param_map', ?)`)
      .bind(tid, id, JSON.stringify({ StokListesi: ["depo"] }))
      .run();
  }

  // Case 1A: Reverse-order completion (run1 hangs with stock=2 & price=20 while its short lease expires; run2 finishes with stock=9 & price=90; then run1 finishes late)
  let releaseFirst;
  let firstReachedFetch;
  const firstFetchReady = new Promise((r) => { firstReachedFetch = r; });
  const firstGate = new Promise((r) => { releaseFirst = r; });
  let callNum = 0;

  await withOfflineFetch(
    async () => {
      callNum += 1;
      if (callNum === 1) {
        firstReachedFetch();
        await firstGate;
        return new Response(
          buildKorgunSoapXml([
            { barcode: "868RACE1", productCode: "MR1", productName: "Race Urun", stock: 2, vat: "10", listPrice: "25,00", salePrice: "20,00" },
          ]),
          { status: 200, headers: { "Content-Type": "text/xml" } },
        );
      }
      return new Response(
        buildKorgunSoapXml([
          { barcode: "868RACE1", productCode: "MR1", productName: "Race Urun", stock: 9, vat: "10", listPrice: "95,00", salePrice: "90,00" },
        ]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      );
    },
    async () => {
      // Start run1 with a tiny 20ms lease so it will expire while blocked on SOAP
      const p1 = mod.runErpConnectionSync(d1, ENC_KEY, "t-race", "erp-race-1", "manual", { leaseTtlMs: 20 });
      await firstFetchReady;
      // Different tenant/connection MUST NOT be blocked while t-race is running
      const otherRes = await mod.runErpConnectionSync(d1, ENC_KEY, "t-other", "erp-race-2", "cron");
      assert.equal(otherRes.status, "success", "Farkli firma/magaza baska firmanin kilidinden etkilenmemeli");

      // Wait for run1's 20ms lease to expire -> run2 must recover expired lease and succeed with stock=9, price=90
      await new Promise((r) => setTimeout(r, 40));
      const res2 = await mod.runErpConnectionSync(d1, ENC_KEY, "t-race", "erp-race-1", "cron");
      assert.equal(res2.status, "success", `Suresi biten kilit kurtarilmali: ${res2.message}`);

      // Now release stale run1 (stock=2, price=20)
      releaseFirst();
      const res1 = await p1;
      assert.equal(res1.status, "skipped", `Eski cekim atlanmali (skipped), gelen: ${res1.status} (${res1.message})`);
    },
  );

  const finalSku = await d1
    .prepare(`SELECT stock_quantity, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-race' AND barcode = '868RACE1'`)
    .first();
  assert.equal(finalSku?.stock_quantity, 9, "En yeni cekimin stoku (9) korunmali, eski cekim (2) ezmemeli");
  assert.equal(finalSku?.site_sale_minor, 9000, "En yeni cekimin fiyati (90 TL) korunmali, eski cekim (20 TL) ezmemeli");

  const outboxRows = await d1
    .prepare(`SELECT payload_json FROM erp_sync_outbox WHERE tenant_id = 't-race' AND barcode = '868RACE1'`)
    .all();
  assert.equal(outboxRows.results.length, 1, "Eski cekimden kuyruga ikinci/bayat olay yazilmamali");
  assert.equal(JSON.parse(outboxRows.results[0].payload_json).stockQuantity, 9);
});

// 5. [Bulgu #2] Invalid stock/VAT/price ("ERR2", "N/A", "1x") must be quarantined, preserve prior values, never enter outbox, never trigger zero-stock; valid 0% VAT / 0 stock / 1.250,50 / 1250.50 work
await suite.test("Bulgu #2: Gecersiz miktar, KDV ve fiyat karantinaya alinir; onceki degerler korunur, gecerli 0 ve ondaliklar calisir", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-num.mock.test/service.asmx" }), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };
  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-num-1', 't-num', 'Num ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-num', 'erp-num-1', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  // Seed valid initial state: 4 SKUs all stock=6, vat=10%, salePrice=40 TL
  const seedRows = ["868BADSTOCK", "868BADVAT", "868BADPRICE", "868BADALL"].map((barcode) => ({
    barcode,
    productCode: "MNUM",
    productName: "Gecerli Urun",
    stock: 6,
    vat: "10",
    listPrice: "50,00",
    salePrice: "40,00",
  }));
  const initRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(seedRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-num", "erp-num-1", "manual"),
  );
  assert.equal(initRes.status, "success");

  // Clear outbox so we can verify ZERO outbox events are emitted for quarantined rows
  await d1.prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = 't-num'`).run();

  // Now send: 3 individual invalid fields, 1 all-invalid row, plus 2 valid edge-case rows (0% VAT + 0 stock + 1.250,50 and 1250.50)
  const mixedRes = await withOfflineFetch(
    async () =>
      new Response(
        buildKorgunSoapXml([
          { barcode: "868BADSTOCK", productCode: "MNUM", productName: "Gecerli Urun", stock: "ERR2", vat: "10", listPrice: "50,00", salePrice: "40,00" },
          { barcode: "868BADVAT", productCode: "MNUM", productName: "Gecerli Urun", stock: 6, vat: "N/A", listPrice: "50,00", salePrice: "40,00" },
          { barcode: "868BADPRICE", productCode: "MNUM", productName: "Gecerli Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "1x" },
          { barcode: "868BADALL", productCode: "MNUM", productName: "Gecerli Urun", stock: "ERR2", vat: "N/A", listPrice: "50,00", salePrice: "1x" },
          { barcode: "868VALIDTR", productCode: "MV1", productName: "Gecerli TR", stock: "0", vat: "0", listPrice: "1.250,50", salePrice: "1.250,50" },
          { barcode: "868VALIDUS", productCode: "MV2", productName: "Gecerli US", stock: "3", vat: "0", listPrice: "1250.50", salePrice: "1250.50" },
        ]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      ),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-num", "erp-num-1", "manual"),
  );

  assert.equal(mixedRes.status, "partial", `Bozuk satirlar kismi hata (partial) bildirmeli, gelen: ${mixedRes.status}`);
  assert.equal(mixedRes.errorCount, 4, "4 bozuk satir karantinaya alinmali");
  assert.equal(mixedRes.zeroedRows, 0, "Karantinadaki satirlar eksik urun sifirlamasina girmemeli");

  // All 4 invalid SKUs MUST keep exact prior values (stock=6, vat=1000 bps, salePrice=4000 minor)
  for (const bc of ["868BADSTOCK", "868BADVAT", "868BADPRICE", "868BADALL"]) {
    const row = await d1
      .prepare(`SELECT stock_quantity, vat_rate_bps, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-num' AND barcode = ?`)
      .bind(bc)
      .first();
    assert.equal(row?.stock_quantity, 6, `${bc} onceki stoku (6) korumali`);
    assert.equal(row?.vat_rate_bps, 1000, `${bc} onceki KDV'yi (%10) korumali`);
    assert.equal(row?.site_sale_minor, 4000, `${bc} onceki fiyati (40 TL) korumali`);
  }

  // Valid edge-case rows MUST be written accurately
  const vTr = await d1.prepare(`SELECT stock_quantity, vat_rate_bps, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-num' AND barcode = '868VALIDTR'`).first();
  assert.equal(vTr?.stock_quantity, 0);
  assert.equal(vTr?.vat_rate_bps, 0);
  assert.equal(vTr?.site_sale_minor, 125050);

  const vUs = await d1.prepare(`SELECT stock_quantity, vat_rate_bps, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-num' AND barcode = '868VALIDUS'`).first();
  assert.equal(vUs?.stock_quantity, 3);
  assert.equal(vUs?.vat_rate_bps, 0);
  assert.equal(vUs?.site_sale_minor, 125050);

  // Outbox MUST contain ONLY the 2 valid rows (ZERO quarantined rows!)
  const ob = await d1.prepare(`SELECT barcode FROM erp_sync_outbox WHERE tenant_id = 't-num' ORDER BY barcode`).all();
  assert.deepEqual(
    ob.results.map((r) => r.barcode),
    ["868VALIDTR", "868VALIDUS"],
    "Hatali kayitlar kuyruga (outbox) asla gitmemeli",
  );
});

// 6. [Bulgu #3] Duplicate locations ("01", "01") must deduplicate (single SOAP call, stock=6), preserve leading zeros, sum distinct ("01","02" -> 10), and halt when SOAP has no location param
await suite.test("Bulgu #3: Ayni depo iki kez toplanmaz (01,01 -> 6), bastaki sifir korunur, taninmayan depo parametresinde aktarim durur", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-loc.mock.test/service.asmx" }), ENC_KEY);
  const makeCfg = (locations) => ({
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations,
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  });

  // Case A: Legacy saved config with duplicate [" 01 ", "01"] -> MUST make only 1 call with "01" (leading zero preserved) and stock=6
  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-loc-dup', 't-loc', 'Dup Loc', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(makeCfg([" 01 ", "01"])))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-loc', 'erp-loc-dup', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  const dupBodies = [];
  const dupRes = await withOfflineFetch(
    async (_url, init) => {
      dupBodies.push(String(init.body ?? ""));
      return new Response(
        buildKorgunSoapXml([{ barcode: "868LOC1", productCode: "ML1", productName: "Loc Urun", stock: 6, vat: "10", listPrice: "100,00", salePrice: "90,00" }]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      );
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-loc", "erp-loc-dup", "manual"),
  );
  assert.equal(dupRes.status, "success");
  assert.equal(dupBodies.length, 1, "Tekrarli 01, 01 lokasyonu icin yalnizca 1 SOAP cagrisi yapilmali");
  assert.ok(dupBodies[0].includes("<depo>01</depo>"), "Bastaki sifir ('01') korunmali");
  const dupSku = await d1.prepare(`SELECT stock_quantity FROM erp_sku_state WHERE connection_id = 'erp-loc-dup' AND barcode = '868LOC1'`).first();
  assert.equal(dupSku?.stock_quantity, 6, "01, 01 stoku 12 degil 6 olmali");

  // Case B: Distinct ["01", "02"] -> 6 + 4 = 10
  await d1
    .prepare(`UPDATE erp_connections SET config_json = ? WHERE id = 'erp-loc-dup'`)
    .bind(JSON.stringify(makeCfg(["01", "02"])))
    .run();
  const multiRes = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init.body ?? "");
      const qty = body.includes("<depo>02</depo>") ? 4 : 6;
      return new Response(
        buildKorgunSoapXml([{ barcode: "868LOC1", productCode: "ML1", productName: "Loc Urun", stock: qty, vat: "10", listPrice: "100,00", salePrice: "90,00" }]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      );
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-loc", "erp-loc-dup", "manual"),
  );
  assert.equal(multiRes.status, "success");
  const multiSku = await d1.prepare(`SELECT stock_quantity FROM erp_sku_state WHERE connection_id = 'erp-loc-dup' AND barcode = '868LOC1'`).first();
  assert.equal(multiSku?.stock_quantity, 10, "01 ve 02 stoku 6+4=10 olmali");

  // Case C: Multi-location ["01", "02"] with unrecognized SOAP parameter (not bound to location) -> MUST halt (status='error') and preserve prior stock (10)
  await d1
    .prepare(`UPDATE erp_runtime_kv SET value_json = ? WHERE tenant_id = 't-loc' AND connection_id = 'erp-loc-dup' AND kv_key = 'wsdl_param_map'`)
    .bind(JSON.stringify({ StokListesi: ["kullaniciAdi"] }))
    .run();
  const badParamRes = await withOfflineFetch(
    async () =>
      new Response(
        buildKorgunSoapXml([{ barcode: "868LOC1", productCode: "ML1", productName: "Loc Urun", stock: 6, vat: "10", listPrice: "100,00", salePrice: "90,00" }]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      ),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-loc", "erp-loc-dup", "cron"),
  );
  assert.equal(badParamRes.status, "error", "Taninmayan depo parametresinde coklu depo aktarimi durdurulmali");
  const afterBadSku = await d1.prepare(`SELECT stock_quantity FROM erp_sku_state WHERE connection_id = 'erp-loc-dup' AND barcode = '868LOC1'`).first();
  assert.equal(afterBadSku?.stock_quantity, 10, "Durdurulan aktarim mevcut stoku bozmamali");
});

// 7. [Regresyon #1] Lock handover during SQL write stage: stale sync must NOT overwrite stock, price, zero-stock, outbox, or sync status even when newer sync has unchanged values
await suite.test("Regresyon #1: Kilit SQL yazma asamasinda devredildiginde eski cekim stok, fiyat, sifirlama, outbox ve sync durumunu degistiremez", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-sql-race.mock.test/service.asmx" }), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-sql-race-1', 't-sql-race', 'SQL Race ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-sql-race', 'erp-sql-race-1', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  const currentRows = [
    { barcode: "868WR1", productCode: "MWR1", productName: "Aktif Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868WRZERO", productCode: "MWR2", productName: "Korunan Urun", stock: 5, vat: "10", listPrice: "60,00", salePrice: "50,00" },
  ];

  // Seed initial valid state (stock=6, salePrice=40 TL and stock=5, salePrice=50 TL)
  const seedRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(currentRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-sql-race", "erp-sql-race-1", "manual"),
  );
  assert.equal(seedRes.status, "success");
  await d1.prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = 't-sql-race'`).run();

  // Intercept run1 RIGHT at the SQL write stage (d1.batch), AFTER pre-write lease verification has already passed.
  // While run1 is paused at d1.batch, its 20ms lease expires and run2 takes over with UNCHANGED values (stock=6, price=40).
  let handoverTriggered = false;
  let run2Res = null;
  let connAfterRun2 = null;
  let logsAfterRun2 = 0;

  let fetchCall = 0;
  await withOfflineFetch(
    async () => {
      fetchCall += 1;
      if (fetchCall === 1) {
        // Stale run1 returns old stock=2, price=20 and omits 868WRZERO (attempting zero-stock)
        return new Response(
          buildKorgunSoapXml([
            { barcode: "868WR1", productCode: "MWR1", productName: "Aktif Urun", stock: 2, vat: "10", listPrice: "25,00", salePrice: "20,00" },
          ]),
          { status: 200, headers: { "Content-Type": "text/xml" } },
        );
      }
      // Newer run2 returns unchanged current values (stock=6, price=40; 868WRZERO stock=5)
      return new Response(buildKorgunSoapXml(currentRows), { status: 200, headers: { "Content-Type": "text/xml" } });
    },
    async () => {
      const interceptedD1 = {
        prepare: (sql) => d1.prepare(sql),
        exec: (sql) => d1.exec(sql),
        async batch(statements) {
          if (!handoverTriggered) {
            handoverTriggered = true;
            await new Promise((r) => setTimeout(r, 40));
            run2Res = await mod.runErpConnectionSync(d1, ENC_KEY, "t-sql-race", "erp-sql-race-1", "cron");
            connAfterRun2 = await d1
              .prepare(`SELECT last_sync_at, last_sync_status, last_sync_message FROM erp_connections WHERE id = 'erp-sql-race-1' AND tenant_id = 't-sql-race'`)
              .first();
            const logCountRow = await d1
              .prepare(`SELECT COUNT(*) AS cnt FROM erp_sync_logs WHERE tenant_id = 't-sql-race' AND connection_id = 'erp-sql-race-1'`)
              .first();
            logsAfterRun2 = Number(logCountRow?.cnt ?? 0);
          }
          return d1.batch(statements);
        },
      };

      const run1Res = await mod.runErpConnectionSync(
        interceptedD1,
        ENC_KEY,
        "t-sql-race",
        "erp-sql-race-1",
        "manual",
        { leaseTtlMs: 20 },
      );

      assert.equal(handoverTriggered, true, "SQL yazma asamasinda kilit devri senaryosu tetiklenmeli");
      assert.equal(run2Res?.status, "success", `Yeni cekim (run2) basarili olmali: ${run2Res?.message}`);
      assert.equal(run1Res.status, "skipped", `Kilit SQL yazma asamasinda devredildiginde eski cekim skipped donmeli, gelen: ${run1Res.status}`);
    },
  );

  const sku1 = await d1
    .prepare(`SELECT stock_quantity, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-sql-race' AND barcode = '868WR1'`)
    .first();
  assert.equal(sku1?.stock_quantity, 6, "Stok 6'dan 2'ye geri donmemeli");
  assert.equal(sku1?.site_sale_minor, 4000, "Satis fiyati 40 TL'den 20 TL'ye geri donmemeli");

  const skuZero = await d1
    .prepare(`SELECT stock_quantity FROM erp_sku_state WHERE tenant_id = 't-sql-race' AND barcode = '868WRZERO'`)
    .first();
  assert.equal(skuZero?.stock_quantity, 5, "Eski cekim mevcut urunu sifirlamamali");

  const outboxRows = await d1
    .prepare(`SELECT barcode, change_type, payload_json FROM erp_sync_outbox WHERE tenant_id = 't-sql-race'`)
    .all();
  assert.equal(outboxRows.results.length, 0, "Eski cekimden outbox kuyruguna hic kayit eklenmemeli");

  const connFinal = await d1
    .prepare(`SELECT last_sync_at, last_sync_status, last_sync_message FROM erp_connections WHERE id = 'erp-sql-race-1' AND tenant_id = 't-sql-race'`)
    .first();
  assert.deepEqual(connFinal, connAfterRun2, "Eski cekim erp_connections senkronizasyon durumunu ezmemeli");

  const logCountFinal = await d1
    .prepare(`SELECT COUNT(*) AS cnt FROM erp_sync_logs WHERE tenant_id = 't-sql-race' AND connection_id = 'erp-sql-race-1'`)
    .first();
  assert.equal(Number(logCountFinal?.cnt ?? 0), logsAfterRun2, "Eski cekim erp_sync_logs tablosuna yeni kayit eklememeli");
});

// 8. [Regresyon #2] Numbers containing internal whitespace ("1 2", "4 0 0", "1 0") must be rejected & quarantined while valid 0, 0%, 1.250,50, 1250.50 work
await suite.test("Regresyon #2: Bosluk iceren gecersiz stok, fiyat ve KDV reddedilip karantinaya alinir; mevcut degerler korunur", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-space.mock.test/service.asmx" }), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-space-1', 't-space', 'Space Num ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-space', 'erp-space-1', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  const seedRows = ["868SPACESTOCK", "868SPACEPRICE", "868SPACEVAT"].map((barcode) => ({
    barcode,
    productCode: "MSP",
    productName: "Bosluk Test Urun",
    stock: 6,
    vat: "10",
    listPrice: "50,00",
    salePrice: "40,00",
  }));
  const initRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(seedRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-space", "erp-space-1", "manual"),
  );
  assert.equal(initRes.status, "success");
  await d1.prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = 't-space'`).run();

  const spaceRes = await withOfflineFetch(
    async () =>
      new Response(
        buildKorgunSoapXml([
          { barcode: "868SPACESTOCK", productCode: "MSP", productName: "Bosluk Test Urun", stock: "1 2", vat: "10", listPrice: "50,00", salePrice: "40,00" },
          { barcode: "868SPACEPRICE", productCode: "MSP", productName: "Bosluk Test Urun", stock: "6", vat: "10", listPrice: "50,00", salePrice: "4 0 0" },
          { barcode: "868SPACEVAT", productCode: "MSP", productName: "Bosluk Test Urun", stock: "6", vat: "1 0", listPrice: "50,00", salePrice: "40,00" },
          { barcode: "868SPACEOKTR", productCode: "MSP1", productName: "Gecerli TR", stock: "0", vat: "0", listPrice: "1.250,50", salePrice: "1.250,50" },
          { barcode: "868SPACEOKUS", productCode: "MSP2", productName: "Gecerli US", stock: " 3 ", vat: " 0 ", listPrice: "1250.50", salePrice: "1250.50" },
        ]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      ),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-space", "erp-space-1", "manual"),
  );

  assert.equal(spaceRes.status, "partial", `Bosluklu gecersiz sayilar partial donmeli, gelen: ${spaceRes.status}`);
  assert.equal(spaceRes.errorCount, 3, "3 bosluklu hatali satir karantinaya alinmali");
  assert.equal(spaceRes.zeroedRows, 0, "Karantinadaki satirlar sifirlanmamali");

  for (const bc of ["868SPACESTOCK", "868SPACEPRICE", "868SPACEVAT"]) {
    const row = await d1
      .prepare(`SELECT stock_quantity, vat_rate_bps, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-space' AND barcode = ?`)
      .bind(bc)
      .first();
    assert.equal(row?.stock_quantity, 6, `${bc} mevcut stoku (6) korumali`);
    assert.equal(row?.vat_rate_bps, 1000, `${bc} mevcut KDV'yi (%10) korumali`);
    assert.equal(row?.site_sale_minor, 4000, `${bc} mevcut fiyati (40 TL) korumali`);
  }

  const errRows = await d1
    .prepare(`SELECT barcode FROM erp_sync_errors WHERE tenant_id = 't-space' AND stage = 'row_validation' ORDER BY barcode`)
    .all();
  assert.deepEqual(
    errRows.results.map((r) => r.barcode),
    ["868SPACEPRICE", "868SPACESTOCK", "868SPACEVAT"],
    "3 bosluklu hatali satir erp_sync_errors karantinasina yazilmali",
  );

  const okTr = await d1
    .prepare(`SELECT stock_quantity, vat_rate_bps, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-space' AND barcode = '868SPACEOKTR'`)
    .first();
  assert.equal(okTr?.stock_quantity, 0);
  assert.equal(okTr?.vat_rate_bps, 0);
  assert.equal(okTr?.site_sale_minor, 125050);

  const okUs = await d1
    .prepare(`SELECT stock_quantity, vat_rate_bps, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-space' AND barcode = '868SPACEOKUS'`)
    .first();
  assert.equal(okUs?.stock_quantity, 3);
  assert.equal(okUs?.vat_rate_bps, 0);
  assert.equal(okUs?.site_sale_minor, 125050);

  const ob = await d1
    .prepare(`SELECT barcode FROM erp_sync_outbox WHERE tenant_id = 't-space' ORDER BY barcode`)
    .all();
  assert.deepEqual(
    ob.results.map((r) => r.barcode),
    ["868SPACEOKTR", "868SPACEOKUS"],
    "Bosluk iceren hatali veriler outbox kuyruguna eklenmemeli",
  );
});

// 9. [Regresyon #3] Expired lease with NO new run started: DB-level expiry guard must block stale stock, price, outbox, and sync status writes
await suite.test("Regresyon #3: Yeni islem baslamamis olsa bile kilit suresi doldugunda eski cekim stok, fiyat, outbox ve sync durumunu degistiremez", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-exp.mock.test/service.asmx" }), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-exp-1', 't-exp', 'Expiry ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-exp', 'erp-exp-1', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  const seedRes = await withOfflineFetch(
    async () =>
      new Response(
        buildKorgunSoapXml([
          { barcode: "868EXP1", productCode: "MEXP1", productName: "Aktif Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
        ]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      ),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-exp", "erp-exp-1", "manual"),
  );
  assert.equal(seedRes.status, "success");
  await d1.prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = 't-exp'`).run();

  const connBefore = await d1
    .prepare(`SELECT last_sync_at, last_sync_status, last_sync_message FROM erp_connections WHERE id = 'erp-exp-1' AND tenant_id = 't-exp'`)
    .first();
  const logCountBefore = Number(
    (await d1.prepare(`SELECT COUNT(*) AS cnt FROM erp_sync_logs WHERE tenant_id = 't-exp' AND connection_id = 'erp-exp-1'`).first())?.cnt ?? 0,
  );

  // Pause right inside d1.batch() so the 20ms lease expires with NO second sync taking over
  let expiredPaused = false;
  const run1Res = await withOfflineFetch(
    async () =>
      new Response(
        buildKorgunSoapXml([
          { barcode: "868EXP1", productCode: "MEXP1", productName: "Aktif Urun", stock: 2, vat: "10", listPrice: "25,00", salePrice: "20,00" },
        ]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      ),
    () => {
      const interceptedD1 = {
        prepare: (sql) => d1.prepare(sql),
        exec: (sql) => d1.exec(sql),
        async batch(statements) {
          if (!expiredPaused) {
            expiredPaused = true;
            await new Promise((r) => setTimeout(r, 45));
          }
          return d1.batch(statements);
        },
      };
      return mod.runErpConnectionSync(interceptedD1, ENC_KEY, "t-exp", "erp-exp-1", "manual", { leaseTtlMs: 20 });
    },
  );

  assert.equal(expiredPaused, true, "SQL yazma asamasinda kilit suresi dolumu tetiklenmeli");
  assert.equal(run1Res.status, "skipped", `Kilit suresi doldugunda islem skipped donmeli, gelen: ${run1Res.status}`);

  const skuAfter = await d1
    .prepare(`SELECT stock_quantity, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-exp' AND barcode = '868EXP1'`)
    .first();
  assert.equal(skuAfter?.stock_quantity, 6, "Suresi dolmus islem stoku 6'dan 2'ye dusurememeli");
  assert.equal(skuAfter?.site_sale_minor, 4000, "Suresi dolmus islem fiyati 40 TL'den 20 TL'ye dusurememeli");

  const outboxAfter = await d1.prepare(`SELECT id FROM erp_sync_outbox WHERE tenant_id = 't-exp'`).all();
  assert.equal(outboxAfter.results.length, 0, "Suresi dolmus islem outbox kaydi yazamamali");

  const connAfter = await d1
    .prepare(`SELECT last_sync_at, last_sync_status, last_sync_message FROM erp_connections WHERE id = 'erp-exp-1' AND tenant_id = 't-exp'`)
    .first();
  assert.deepEqual(connAfter, connBefore, "Suresi dolmus islem erp_connections durumunu degistirememeli");

  const logCountAfter = Number(
    (await d1.prepare(`SELECT COUNT(*) AS cnt FROM erp_sync_logs WHERE tenant_id = 't-exp' AND connection_id = 'erp-exp-1'`).first())?.cnt ?? 0,
  );
  assert.equal(logCountAfter, logCountBefore, "Suresi dolmus islem erp_sync_logs kaydi ekleyememeli");
});

// 10. [Regresyon #4] Interruption during 2nd batch must never split a SKU's state and outbox; retry recovers all missing updates with zero duplicates
await suite.test("Regresyon #4: Ikinci batch sirasinda kesinti yasandiginda urun state ve outbox ayrilmaz, tekrarda kayipsiz ve mukerrersiz kurtarilir", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-batch.mock.test/service.asmx" }), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-batch-1', 't-batch', 'Batch ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-batch', 'erp-batch-1', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  // 1 quarantined row (1 statement) + 26 valid SKUs (2 statements each = 52 statements) -> total 53 statements.
  // Flat 50-statement slicing splits SKU #25 between batch 1 (sku_state) and batch 2 (outbox).
  const validBarcodes = Array.from({ length: 26 }, (_, i) => `868BATCH${String(i + 1).padStart(2, "0")}`);
  const erpRows = [
    { barcode: "868BATCHBAD", productCode: "MBAD", productName: "Bozuk Satir", stock: "1 2", vat: "10", listPrice: "50,00", salePrice: "40,00" },
    ...validBarcodes.map((barcode, idx) => ({
      barcode,
      productCode: `MB${idx + 1}`,
      productName: `Batch Urun ${idx + 1}`,
      stock: idx + 1,
      vat: "10",
      listPrice: `${100 + idx},00`,
      salePrice: `${80 + idx},00`,
    })),
  ];

  // First sync: fail on the 2nd write batch (simulating mid-sync D1/worker interruption)
  let batchCalls = 0;
  const failRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(erpRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => {
      const failingD1 = {
        prepare: (sql) => d1.prepare(sql),
        exec: (sql) => d1.exec(sql),
        async batch(statements) {
          batchCalls += 1;
          if (batchCalls === 2) {
            throw new Error("SIMULATED_D1_BATCH_INTERRUPTION");
          }
          return d1.batch(statements);
        },
      };
      return mod.runErpConnectionSync(failingD1, ENC_KEY, "t-batch", "erp-batch-1", "manual");
    },
  );
  assert.equal(failRes.status, "error", "Ikinci batch kesintisi error olarak raporlanmali");

  // Immediately after interruption, every SKU written to erp_sku_state MUST also have its outbox record (no orphan state!)
  const midSkuCount = Number(
    (await d1.prepare(`SELECT COUNT(*) AS cnt FROM erp_sku_state WHERE tenant_id = 't-batch'`).first())?.cnt ?? 0,
  );
  const midOutboxCount = Number(
    (await d1.prepare(`SELECT COUNT(*) AS cnt FROM erp_sync_outbox WHERE tenant_id = 't-batch'`).first())?.cnt ?? 0,
  );
  assert.equal(midSkuCount, midOutboxCount, `Kesinti aninda erp_sku_state (${midSkuCount}) ve outbox (${midOutboxCount}) sayilari esit olmali`);

  // Retry sync without interruption -> MUST recover all remaining SKUs with ZERO duplicates
  const retryRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(erpRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-batch", "erp-batch-1", "manual"),
  );
  assert.equal(retryRes.status, "partial", `Tekrar calistirmada 1 karantina satiri nedeniyle partial donmeli, gelen: ${retryRes.status}`);

  const finalSkus = await d1
    .prepare(`SELECT barcode, stock_quantity, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-batch' ORDER BY barcode`)
    .all();
  assert.deepEqual(
    finalSkus.results.map((r) => r.barcode),
    validBarcodes,
    "Tum 26 gecerli urun erp_sku_state tablosunda olmali",
  );

  const finalOutbox = await d1
    .prepare(`SELECT barcode FROM erp_sync_outbox WHERE tenant_id = 't-batch' ORDER BY barcode`)
    .all();
  assert.deepEqual(
    finalOutbox.results.map((r) => r.barcode),
    validBarcodes,
    "Tum 26 urun outbox kuyrugunda eksiksiz ve mukerrersiz (her biri tam 1 kez) olmali",
  );
});

// 11. [Regresyon #5] Lease expires BETWEEN sku_state write and outbox write: both must succeed together or neither; retry recovers remaining SKUs without duplicates
await suite.test("Regresyon #5: Urun kaydi ile outbox kaydi arasinda kilit suresi dolarsa iki kayit ayrilmaz; tekrarda eksik gonderimler mukerrersiz kurtarilir", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-mid-exp.mock.test/service.asmx" }), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-mid-exp-1', 't-mid-exp', 'Mid Expiry ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-mid-exp', 'erp-mid-exp-1', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  const erpRows = [
    { barcode: "868MIDEXP1", productCode: "MME1", productName: "Mid Expiry Urun 1", stock: 7, vat: "10", listPrice: "120,00", salePrice: "95,00" },
    { barcode: "868MIDEXP2", productCode: "MME2", productName: "Mid Expiry Urun 2", stock: 4, vat: "10", listPrice: "150,00", salePrice: "110,00" },
  ];

  // Execute statement 0 (SKU 1 erp_sku_state upsert) while 30ms lease is active,
  // then wait 55ms so lease expires right BEFORE statement 1 (SKU 1 erp_sync_outbox insert) and SKU 2!
  let pausedBetweenSkuAndOutbox = false;
  const run1Res = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(erpRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => {
      const interceptedD1 = {
        prepare: (sql) => d1.prepare(sql),
        exec: (sql) => d1.exec(sql),
        async batch(statements) {
          const out = [];
          for (let i = 0; i < statements.length; i += 1) {
            out.push(await statements[i].run());
            if (!pausedBetweenSkuAndOutbox && i === 0) {
              pausedBetweenSkuAndOutbox = true;
              await new Promise((r) => setTimeout(r, 55));
            }
          }
          return out;
        },
      };
      return mod.runErpConnectionSync(interceptedD1, ENC_KEY, "t-mid-exp", "erp-mid-exp-1", "manual", { leaseTtlMs: 30 });
    },
  );

  assert.equal(pausedBetweenSkuAndOutbox, true, "SKU kaydi ile outbox kaydi arasinda kilit suresi dolumu tetiklenmeli");
  assert.equal(run1Res.status, "skipped", `Kilit suresi doldugu icin ilk islem skipped donmeli, gelen: ${run1Res.status}`);

  // Invariant: immediately after mid-batch lease expiry, erp_sku_state and erp_sync_outbox MUST have the exact same barcodes (never orphan state!)
  const midSkus = (await d1.prepare(`SELECT barcode FROM erp_sku_state WHERE tenant_id = 't-mid-exp' ORDER BY barcode`).all()).results.map((r) => r.barcode);
  const midOutbox = (await d1.prepare(`SELECT barcode FROM erp_sync_outbox WHERE tenant_id = 't-mid-exp' ORDER BY barcode`).all()).results.map((r) => r.barcode);
  assert.deepEqual(midSkus, midOutbox, `Kilit suresi ortada dolunca sku_state (${JSON.stringify(midSkus)}) ve outbox (${JSON.stringify(midOutbox)}) ayrilmamali`);

  // Retry sync -> recovers any remaining SKUs with ZERO lost updates and ZERO duplicate outbox rows
  const run2Res = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(erpRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-mid-exp", "erp-mid-exp-1", "manual"),
  );
  assert.equal(run2Res.status, "success", `Tekrar senkronizasyon basarili olmali: ${run2Res.message}`);

  const finalSkus = (await d1.prepare(`SELECT barcode, stock_quantity, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-mid-exp' ORDER BY barcode`).all()).results;
  assert.deepEqual(finalSkus.map((r) => r.barcode), ["868MIDEXP1", "868MIDEXP2"]);
  assert.equal(finalSkus[0].stock_quantity, 7);
  assert.equal(finalSkus[0].site_sale_minor, 9500);
  assert.equal(finalSkus[1].stock_quantity, 4);
  assert.equal(finalSkus[1].site_sale_minor, 11000);

  const finalOutbox = (await d1.prepare(`SELECT barcode FROM erp_sync_outbox WHERE tenant_id = 't-mid-exp' ORDER BY barcode`).all()).results.map((r) => r.barcode);
  assert.deepEqual(finalOutbox, ["868MIDEXP1", "868MIDEXP2"], "Tekrar senkronizasyonda tum urunler outbox'ta tam 1 kez (kayipsiz ve mukerrersiz) olmali");
});

// 12. [Regresyon #6] Safe historical missed-outbox recovery: recover proven missed state, never resend sent/cleared, report unverified without auto-acting
await suite.test("Regresyon #6: Gecmis eksik outbox guvenle kurtarilir; sent/cleared tekrar gonderilmez, dogrulanamayan otomatik gonderilmeden raporlanir", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-recover.mock.test/service.asmx" }), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-rec-1', 't-rec', 'Recovery ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-rec', 'erp-rec-1', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  const initialRows = [
    { barcode: "868RECOVER", productCode: "MRC1", productName: "Kurtarilacak Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868SENTOK", productCode: "MRC2", productName: "Gonderilmis Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868CLEAREDOK", productCode: "MRC3", productName: "Temizlenmis Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868NOOUTBOX", productCode: "MRC4", productName: "Kuyruksuz Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
  ];

  // Step 1: Initial healthy sync seeds both erp_sku_state and erp_sync_outbox
  const initRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(initialRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-rec", "erp-rec-1", "manual"),
  );
  assert.equal(initRes.status, "success");

  // Mark 868SENTOK & 868RECOVER initial outbox as 'sent', 868CLEAREDOK as 'cleared', and delete 868NOOUTBOX outbox completely
  await d1
    .prepare(`UPDATE erp_sync_outbox SET status = 'sent', created_at = '2026-12-01T10:00:00.000Z', updated_at = '2026-12-01T10:00:00.000Z' WHERE tenant_id = 't-rec' AND barcode IN ('868SENTOK', '868RECOVER')`)
    .run();
  await d1
    .prepare(`UPDATE erp_sync_outbox SET status = 'cleared', created_at = '2026-12-01T10:00:00.000Z', updated_at = '2026-12-01T10:00:00.000Z' WHERE tenant_id = 't-rec' AND barcode = '868CLEAREDOK'`)
    .run();
  await d1
    .prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = 't-rec' AND barcode = '868NOOUTBOX'`)
    .run();

  // Step 2: Simulate a historical bug where 868RECOVER changed to stock=9, salePrice=90 TL and was saved to erp_sku_state,
  // but its outbox row was never written (so only the older 'sent' outbox row with stock=6, salePrice=40 TL exists)
  const updatedRows = [
    { barcode: "868RECOVER", productCode: "MRC1", productName: "Kurtarilacak Urun", stock: 9, vat: "10", listPrice: "100,00", salePrice: "90,00" },
    { barcode: "868SENTOK", productCode: "MRC2", productName: "Gonderilmis Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868CLEAREDOK", productCode: "MRC3", productName: "Temizlenmis Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868NOOUTBOX", productCode: "MRC4", productName: "Kuyruksuz Urun", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
  ];
  // Run a sync once to get the exact payload_hash for 868RECOVER's new state, then delete ONLY the new outbox row to reproduce the historical split
  const splitSeed = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(updatedRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-rec", "erp-rec-1", "manual"),
  );
  assert.equal(splitSeed.status, "success");
  await d1
    .prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = 't-rec' AND barcode = '868RECOVER' AND status = 'pending'`)
    .run();
  await d1
    .prepare(`DELETE FROM erp_sync_errors WHERE tenant_id = 't-rec'`)
    .run();
  await d1
    .prepare(`UPDATE erp_sku_state SET updated_at = '2026-12-02T10:00:00.000Z' WHERE tenant_id = 't-rec' AND barcode = '868RECOVER'`)
    .run();

  // Step 3: Now run sync with unchanged ERP rows (prev.payload_hash === payloadHash for all 4 SKUs)
  const recRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(updatedRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-rec", "erp-rec-1", "cron"),
  );
  assert.equal(recRes.status, "success", `Kurtarma senkronizasyonu basarili olmali: ${recRes.message}`);
  assert.equal(recRes.recoveredOutboxRows, 1, "Yalnizca 868RECOVER kurtarilmali");
  assert.equal(recRes.unverifiedOutboxRows, 1, "Yalnizca 868NOOUTBOX dogrulanamayan olarak raporlanmali");

  // 868RECOVER must have 1 new pending outbox row with stock=9, salePrice=9000
  const recPending = (
    await d1
      .prepare(`SELECT status, payload_json FROM erp_sync_outbox WHERE tenant_id = 't-rec' AND barcode = '868RECOVER' AND status = 'pending'`)
      .all()
  ).results;
  assert.equal(recPending.length, 1, "868RECOVER icin tam 1 kurtarilmis pending outbox kaydi olusturulmali");
  const recPayload = JSON.parse(recPending[0].payload_json);
  assert.equal(recPayload.stockQuantity, 9);
  assert.equal(recPayload.siteSaleMinor, 9000);

  // 868SENTOK and 868CLEAREDOK must NOT be resent
  const sentRows = (await d1.prepare(`SELECT status FROM erp_sync_outbox WHERE tenant_id = 't-rec' AND barcode = '868SENTOK'`).all()).results;
  assert.deepEqual(sentRows.map((r) => r.status), ["sent"], "Basariyla gonderilmis kayit tekrar kuyruga alinmamali");

  const clearedRows = (await d1.prepare(`SELECT status FROM erp_sync_outbox WHERE tenant_id = 't-rec' AND barcode = '868CLEAREDOK'`).all()).results;
  assert.deepEqual(clearedRows.map((r) => r.status), ["cleared"], "Temizlenmis kayit tekrar kuyruga alinmamali");

  // 868NOOUTBOX must NOT be auto-enqueued, and MUST be reported in erp_sync_errors
  const noObRows = (await d1.prepare(`SELECT id FROM erp_sync_outbox WHERE tenant_id = 't-rec' AND barcode = '868NOOUTBOX'`).all()).results;
  assert.equal(noObRows.length, 0, "Kuyruk kaydi hic olmayan urun tek basina yeniden gonderilmemeli");

  const auditErrors = (
    await d1
      .prepare(`SELECT barcode, stage, error_code FROM erp_sync_errors WHERE tenant_id = 't-rec' AND stage = 'outbox_recovery'`)
      .all()
  ).results;
  assert.equal(auditErrors.length, 1, "Dogrulanamayan 868NOOUTBOX kaydi erp_sync_errors tablosuna raporlanmali");
  assert.equal(auditErrors[0].barcode, "868NOOUTBOX");
  assert.equal(auditErrors[0].error_code, "ERP_OUTBOX_STATUS_UNVERIFIED");

  // Step 4: Re-running sync again must NOT create duplicate outbox rows or duplicate audit reports
  const recRes2 = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(updatedRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-rec", "erp-rec-1", "cron"),
  );
  assert.equal(recRes2.status, "success");
  assert.equal(recRes2.recoveredOutboxRows, 0, "Ikinci calistirmada mukerrer kurtarma yapilmamali");

  const recPendingAfter = (
    await d1
      .prepare(`SELECT id FROM erp_sync_outbox WHERE tenant_id = 't-rec' AND barcode = '868RECOVER' AND status = 'pending'`)
      .all()
  ).results;
  assert.equal(recPendingAfter.length, 1, "868RECOVER icin mukerrer outbox kaydi olusmamali");

  const auditErrorsAfter = (
    await d1
      .prepare(`SELECT id FROM erp_sync_errors WHERE tenant_id = 't-rec' AND stage = 'outbox_recovery' AND barcode = '868NOOUTBOX'`)
      .all()
  ).results;
  assert.equal(auditErrorsAfter.length, 1, "Ayni dogrulanamayan durum icin mukerrer rapor kaydi olusmamali");
});

// 13. [Regresyon #7] Missing stock_zeroed outbox recovery for unseen local-zero SKUs
await suite.test("Regresyon #7: ERP'den gelmeyen sifir stoklu urunun kayip stock_zeroed kaydi guvenle kurtarilir; sent/cleared tekrar gonderilmez, belirsiz olan raporlanir", async () => {
  const { d1 } = createRealD1();
  const enc = await mod.encryptAesGcm(JSON.stringify({ endpointUrl: "https" + ":" + "//erp-zero-rec.mock.test/service.asmx" }), ENC_KEY);
  const config = {
    soapNamespace: "http" + ":" + "//tempuri.org/",
    locations: ["01"],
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
    zeroStockMinCatalogCount: 1,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-zrec-1', 't-zrec', 'Zero Recovery ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(`INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-zrec', 'erp-zrec-1', 'wsdl_param_map', ?)`)
    .bind(JSON.stringify({ StokListesi: ["depo"] }))
    .run();

  const activeRow = { barcode: "868ZACTIVE", productCode: "MZA", productName: "Aktif Urun", stock: 8, vat: "10", listPrice: "60,00", salePrice: "50,00" };
  const initialRows = [
    activeRow,
    { barcode: "868ZEROREC", productCode: "MZR1", productName: "Sifirlanip Kaybolan", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868ZEROSENT", productCode: "MZR2", productName: "Sifir Gonderilmis", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868ZEROCLEARED", productCode: "MZR3", productName: "Sifir Temizlenmis", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
    { barcode: "868ZERONOOB", productCode: "MZR4", productName: "Sifir Kuyruksuz", stock: 6, vat: "10", listPrice: "50,00", salePrice: "40,00" },
  ];

  // Step 1: Seed all 5 SKUs with stock=6 (active=8) and mark initial outbox rows as 'sent' at T1
  const seedRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml(initialRows), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-zrec", "erp-zrec-1", "manual"),
  );
  assert.equal(seedRes.status, "success");
  await d1
    .prepare(`UPDATE erp_sync_outbox SET status = 'sent', created_at = '2026-12-01T10:00:00.000Z', updated_at = '2026-12-01T10:00:00.000Z' WHERE tenant_id = 't-zrec'`)
    .run();

  // Step 2: 4 SKUs disappear from ERP -> stock drops from 6 to 0 (stock_zeroed created for all 4)
  const zeroRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml([activeRow]), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-zrec", "erp-zrec-1", "manual"),
  );
  assert.equal(zeroRes.status, "success");
  assert.equal(zeroRes.zeroedRows, 4);

  // Simulate historical states:
  // - 868ZEROREC: stock_zeroed outbox row was LOST (only older stock=6 'sent' row at T1 remains; erp_sku_state.updated_at is T2 > T1)
  // - 868ZEROSENT: stock_zeroed outbox row was 'sent'
  // - 868ZEROCLEARED: stock_zeroed outbox row was 'cleared'
  // - 868ZERONOOB: ALL outbox rows deleted (unverified)
  await d1
    .prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = 't-zrec' AND barcode = '868ZEROREC' AND change_type = 'stock_zeroed'`)
    .run();
  await d1
    .prepare(`UPDATE erp_sku_state SET updated_at = '2026-12-02T10:00:00.000Z' WHERE tenant_id = 't-zrec' AND barcode = '868ZEROREC'`)
    .run();
  await d1
    .prepare(`UPDATE erp_sync_outbox SET status = 'sent' WHERE tenant_id = 't-zrec' AND barcode = '868ZEROSENT' AND change_type = 'stock_zeroed'`)
    .run();
  await d1
    .prepare(`UPDATE erp_sync_outbox SET status = 'cleared' WHERE tenant_id = 't-zrec' AND barcode = '868ZEROCLEARED' AND change_type = 'stock_zeroed'`)
    .run();
  await d1
    .prepare(`DELETE FROM erp_sync_outbox WHERE tenant_id = 't-zrec' AND barcode = '868ZERONOOB'`)
    .run();

  // Step 3: Subsequent sync still only returns activeRow (the 4 SKUs are unseen and locally stock=0)
  const recRes = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml([activeRow]), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-zrec", "erp-zrec-1", "cron"),
  );
  assert.equal(recRes.status, "success", `Sifir stok kurtarma basarili olmali: ${recRes.message}`);
  assert.equal(recRes.recoveredOutboxRows, 1, "Yalnizca 868ZEROREC icin stock_zeroed kurtarilmali");
  assert.equal(recRes.unverifiedOutboxRows, 1, "Yalnizca 868ZERONOOB belirsiz olarak raporlanmali");

  // 868ZEROREC has exactly 1 pending stock_zeroed outbox row
  const zRecPending = (
    await d1
      .prepare(`SELECT change_type, status, payload_json FROM erp_sync_outbox WHERE tenant_id = 't-zrec' AND barcode = '868ZEROREC' AND status = 'pending'`)
      .all()
  ).results;
  assert.equal(zRecPending.length, 1, "868ZEROREC icin tam 1 kurtarilmis stock_zeroed kaydi olmali");
  assert.equal(zRecPending[0].change_type, "stock_zeroed");
  assert.equal(JSON.parse(zRecPending[0].payload_json).stockQuantity, 0);

  // 868ZEROSENT and 868ZEROCLEARED must NOT have any pending row
  const zSentPending = (await d1.prepare(`SELECT id FROM erp_sync_outbox WHERE tenant_id = 't-zrec' AND barcode = '868ZEROSENT' AND status = 'pending'`).all()).results;
  assert.equal(zSentPending.length, 0, "Gonderilmis stock_zeroed tekrar kuyruga alinmamali");

  const zClearedPending = (await d1.prepare(`SELECT id FROM erp_sync_outbox WHERE tenant_id = 't-zrec' AND barcode = '868ZEROCLEARED' AND status = 'pending'`).all()).results;
  assert.equal(zClearedPending.length, 0, "Temizlenmis stock_zeroed tekrar kuyruga alinmamali");

  // 868ZERONOOB must NOT be auto-enqueued and MUST be reported
  const zNoOb = (await d1.prepare(`SELECT id FROM erp_sync_outbox WHERE tenant_id = 't-zrec' AND barcode = '868ZERONOOB'`).all()).results;
  assert.equal(zNoOb.length, 0, "Kuyruk gecmisi olmayan sifir stok otomatik gonderilmemeli");

  const zAudit = (
    await d1
      .prepare(`SELECT barcode, stage, error_code FROM erp_sync_errors WHERE tenant_id = 't-zrec' AND stage = 'outbox_recovery'`)
      .all()
  ).results;
  assert.equal(zAudit.length, 1, "Belirsiz sifir stok erp_sync_errors tablosuna raporlanmali");
  assert.equal(zAudit[0].barcode, "868ZERONOOB");
  assert.equal(zAudit[0].error_code, "ERP_OUTBOX_STATUS_UNVERIFIED");

  // Step 4: Re-running sync again must NOT create duplicates and must preserve active SKU stock=8
  const recRes2 = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml([activeRow]), { status: 200, headers: { "Content-Type": "text/xml" } }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-zrec", "erp-zrec-1", "cron"),
  );
  assert.equal(recRes2.status, "success");
  assert.equal(recRes2.recoveredOutboxRows, 0, "Tekrar calistirmada mukerrer stock_zeroed olusmamali");

  const zRecPendingAfter = (
    await d1
      .prepare(`SELECT id FROM erp_sync_outbox WHERE tenant_id = 't-zrec' AND barcode = '868ZEROREC' AND status = 'pending'`)
      .all()
  ).results;
  assert.equal(zRecPendingAfter.length, 1, "868ZEROREC icin mukerrer pending stock_zeroed olusmamali");

  const activeSku = await d1.prepare(`SELECT stock_quantity FROM erp_sku_state WHERE tenant_id = 't-zrec' AND barcode = '868ZACTIVE'`).first();
  assert.equal(activeSku?.stock_quantity, 8, "Aktif urun stoku (8) korunmali");
});

suite.finish();
