/**
 * Comprehensive Integration & Fault-Matrix test suite (npm.cmd run test:integration)
 * Runs real ERP delta-engine, T-Soft V3 API clients, and storefront routes against
 * real SQLite migrations (0001..0010) and offline mock HTTP fault injection.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, withOfflineFetch, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export { encryptAesGcm, signJwtHs256, sha256Hex, createTsoftRestTokenContext } from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export { runErpConnectionSync } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/delta-engine.ts"))};
export { autoCreateMissingDraftProducts } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/outbox-drainer.ts"))};
export { default as erpConnectApp } from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/index.ts"))};
export { default as gatewayApp } from ${JSON.stringify(path.join(repoRoot, "workers/api-gateway/src/index.ts"))};
export { loadTenantOrderChannels, fetchOrdersForChannel } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/adapters.ts"))};
export { ensureOrdersHubSchema } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/schema.ts"))};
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
      return new Response(
        buildKorgunSoapXml([
          { barcode: "8687001", productCode: "M700", productName: "Yeni Urun Adi", colorCode: "SYH", colorName: "SİYAH", sizeName: "40", stock: 0, vat: "0", listPrice: "0", salePrice: "0" },
        ]),
        { status: 200, headers: { "Content-Type": "text/xml" } },
      );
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

// 14. [Kategori Ayari #1] Iki magaza farkli default_category_id ile kendi kategorisine urun acar
await suite.test("Magaza Ayari #1: Iki magaza farkli kategori ayariyla kendi kategorisine pasif taslak urun acar", async () => {
  const { d1 } = createRealD1();
  const now = new Date().toISOString();
  const encCreds = JSON.stringify(
    await mod.encryptAesGcm(
      JSON.stringify({ clientId: "cid", clientSecret: "csec", restV1Username: "u1", restV1Password: "p1" }),
      ENC_KEY,
    ),
  );
  const encToken = JSON.stringify(await mod.encryptAesGcm("v3-tok", ENC_KEY));
  const futureExp = new Date(Date.now() + 3600_000).toISOString();

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-cat-2sf', 't-cat', 'ERP', 'ACC', 'korgun_soap', '{}', 'iv', '{}', 1)`,
    )
    .run();

  for (const [sfId, domain, label, catId] of [
    ["sf-a", "shop-a.mock.test", "Magaza A", "101"],
    ["sf-b", "shop-b.mock.test", "Magaza B", "202"],
  ]) {
    await d1
      .prepare(
        `INSERT INTO storefront_connections (
           id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version,
           encrypted_credentials_json, cached_token_encrypted, token_expires_at, default_category_id, is_enabled, created_at, updated_at
         ) VALUES (?, 't-cat', 'erp-cat-2sf', ?, 'tsoft_v3', ?, '2026-01', ?, ?, ?, ?, 1, ?, ?)`,
      )
      .bind(sfId, label, domain, encCreds, encToken, futureExp, catId, now, now)
      .run();
  }

  await d1
    .prepare(
      `INSERT INTO erp_sku_state (
         tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name,
         stock_quantity, site_list_minor, site_sale_minor, vat_rate_bps, currency, payload_hash, updated_at
       ) VALUES ('t-cat', 'erp-cat-2sf', '868TWOSF1', 'M2SF', 'Cift Magaza Urun', 'SYH', 'Siyah', '41', '41', 5, 100000, 100000, 1000, 'TRY', 'h1', ?)`,
    )
    .bind(now)
    .run();

  const createdByDomain = {};
  const res = await withOfflineFetch(
    async (url, init) => {
      const u = String(url);
      const host = new URL(u).hostname;
      if (u.includes("/rest1/auth/login/")) {
        return new Response(JSON.stringify({ success: true, data: [{ token: "v1-tok" }] }), { status: 200 });
      }
      if (u.includes("/rest1/category/get")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              { CategoryId: "101", CategoryCode: "CAT101" },
              { CategoryId: "202", CategoryCode: "CAT202" },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/rest1/product/get")) {
        if (createdByDomain[host]) {
          return new Response(
            JSON.stringify({
              success: true,
              data: [{ ProductId: host === "shop-a.mock.test" ? "501" : "502", ProductCode: "M2SF-SYH" }],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
      }
      if (u.includes("/rest1/product/createProducts")) {
        const body = String(init?.body ?? "");
        const params = new URLSearchParams(body);
        const items = JSON.parse(params.get("data") || "[]");
        createdByDomain[host] = items[0]?.DefaultCategoryCode ?? "";
        return new Response(JSON.stringify({ success: true, data: [{ ProductId: host === "shop-a.mock.test" ? "501" : "502" }] }), { status: 200 });
      }
      if (u.includes("/products") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (u.includes("/variants") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (u.includes("/catalog/variant-group-options")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (u.includes("/products/") && init?.method === "PATCH") {
        return new Response(JSON.stringify({ data: { id: "501" } }), { status: 200 });
      }
      if (u.includes("/variants") && init?.method === "POST") {
        return new Response(JSON.stringify({ data: { id: "901" } }), { status: 201 });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    },
    () => mod.autoCreateMissingDraftProducts(d1, ENC_KEY, "t-cat", "erp-cat-2sf", 3),
  );

  assert.equal(createdByDomain["shop-a.mock.test"], "CAT101", "Magaza A kendi kategorisine (101/CAT101) urun acmali");
  assert.equal(createdByDomain["shop-b.mock.test"], "CAT202", "Magaza B kendi kategorisine (202/CAT202) urun acmali");
  assert.equal(res.created, 2, "Iki magazada toplam 2 yeni urun acilmali");
});

// 15. [Kategori Ayari #2] Kategori secilmemisse urun acma istegi gitmez, hata/log olusmaz, mevcut urun eslestirme calisir
await suite.test("Magaza Ayari #2: Kategori secilmemisse yeni urun acilmaz, hata/log yazilmaz, mevcut urun eslestirme surer", async () => {
  const { d1 } = createRealD1();
  const now = new Date().toISOString();
  const encCreds = JSON.stringify(
    await mod.encryptAesGcm(
      JSON.stringify({ clientId: "cid", clientSecret: "csec", restV1Username: "u1", restV1Password: "p1" }),
      ENC_KEY,
    ),
  );
  const encToken = JSON.stringify(await mod.encryptAesGcm("v3-tok", ENC_KEY));
  const futureExp = new Date(Date.now() + 3600_000).toISOString();

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-nocat', 't-nocat', 'ERP', 'ACC', 'korgun_soap', '{}', 'iv', '{}', 1)`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO storefront_connections (
         id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version,
         encrypted_credentials_json, cached_token_encrypted, token_expires_at, is_enabled, created_at, updated_at
       ) VALUES ('sf-nocat', 't-nocat', 'erp-nocat', 'Ana Magaza', 'tsoft_v3', 'nocat.mock.test', '2026-01', ?, ?, ?, 1, ?, ?)`,
    )
    .bind(encCreds, encToken, futureExp, now, now)
    .run();

  // Model 1: T-Soft'ta yok -> kategori bos oldugu icin acilmamali
  await d1
    .prepare(
      `INSERT INTO erp_sku_state (
         tenant_id, connection_id, barcode, product_code, product_name, color_code, color_name, size_code, size_name,
         stock_quantity, site_list_minor, site_sale_minor, vat_rate_bps, currency, payload_hash, updated_at
       ) VALUES ('t-nocat', 'erp-nocat', '868NOCAT1', 'MNEW', 'Yeni Urun', 'SYH', 'Siyah', '40', '40', 5, 100000, 100000, 1000, 'TRY', 'h1', ?)`,
    )
    .bind(now)
    .run();

  let createProductCalls = 0;
  const resNoMatch = await withOfflineFetch(
    async (url) => {
      const u = String(url);
      if (u.includes("/rest1/product/createProducts")) createProductCalls += 1;
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    },
    () => mod.autoCreateMissingDraftProducts(d1, ENC_KEY, "t-nocat", "erp-nocat", 5),
  );

  assert.equal(createProductCalls, 0, "Kategori secilmemisken createProducts istegi gitmemeli");
  assert.equal(resNoMatch.created, 0);
  assert.equal(resNoMatch.failed, 0, "Kategori eksikligi failed sayilmamali");
  assert.ok(
    resNoMatch.message.includes("1 yeni ürün açılmadı: Ana Magaza için yeni ürün kategorisi seçilmemiş."),
    `Beklenen uyari mesaji bulunamadi: ${resNoMatch.message}`,
  );
  assert.ok(
    !resNoMatch.message.includes("eksik yeni ürün bulunamadı"),
    `Kategori eksik iken 'eksik yeni urun bulunamadi' mesaji cikmamali: ${resNoMatch.message}`,
  );

  const errCnt = Number((await d1.prepare(`SELECT COUNT(*) AS c FROM erp_sync_errors WHERE tenant_id = 't-nocat'`).first())?.c ?? 0);
  const logCnt = Number((await d1.prepare(`SELECT COUNT(*) AS c FROM erp_sync_logs WHERE tenant_id = 't-nocat'`).first())?.c ?? 0);
  assert.equal(errCnt, 0, "erp_sync_errors tablosuna kayit yazilmamali");
  assert.equal(logCnt, 0, "erp_sync_logs tablosuna kayit yazilmamali");

  // Model 2: T-Soft'ta zaten mevcut -> kategori secilmemis olsa bile eslestirme calismali
  const resMatch = await withOfflineFetch(
    async (url) => {
      const u = String(url);
      if (u.includes("/rest1/product/createProducts")) createProductCalls += 1;
      if (u.includes("/products")) {
        return new Response(
          JSON.stringify({ data: [{ id: "777", attributes: { code: "MNEW-SYH", visibility: true } }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    },
    () => mod.autoCreateMissingDraftProducts(d1, ENC_KEY, "t-nocat", "erp-nocat", 5),
  );
  assert.equal(createProductCalls, 0, "Mevcut urun eslesmesinde createProducts gitmemeli");
  assert.equal(resMatch.linked, 1, "Kategori bos olsa da mevcut T-Soft urunu eslestirilmeli");
});

// 16. [Kategori Ayari #3] PATCH /:id/default-category: gecerli, temizleme, 422, baska firma 404 ve Test Et koruma
await suite.test("Magaza Ayari #3: default-category gecerli kayit, temizleme, 422 olmayan kategori, 404 baska firma ve Test Et sonrasi koruma", async () => {
  const { d1 } = createRealD1();
  const now = new Date().toISOString();
  const encCreds = JSON.stringify(
    await mod.encryptAesGcm(JSON.stringify({ clientId: "cid", clientSecret: "csec" }), ENC_KEY),
  );
  const encToken = JSON.stringify(await mod.encryptAesGcm("v3-tok", ENC_KEY));
  const futureExp = new Date(Date.now() + 3600_000).toISOString();

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-1', 't-one', 'ERP 1', 'ACC', 'korgun_soap', '{}', 'iv', '{}', 1)`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO storefront_connections (
         id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version,
         encrypted_credentials_json, cached_token_encrypted, token_expires_at, is_enabled, created_at, updated_at
       ) VALUES ('sf-1', 't-one', 'erp-1', 'Shop 1', 'tsoft_v3', 'shop1.mock.test', '2026-01', ?, ?, ?, 1, ?, ?)`,
    )
    .bind(encCreds, encToken, futureExp, now, now)
    .run();
  await d1
    .prepare(
      `INSERT INTO catalog_categories (tenant_id, connection_id, category_id, parent_id, name, full_path, sort_order, is_active)
       VALUES ('t-one', 'erp-1', '310', '', 'Aktif Kat', 'Aktif Kat', 1, 1),
              ('t-one', 'erp-1', '311', '', 'Pasif Kat', 'Pasif Kat', 2, 0)`,
    )
    .run();

  const env = { DB: d1, ENCRYPTION_KEY: ENC_KEY, ENVIRONMENT: "test" };
  const callErp = (method, urlPath, tenantId, body) =>
    mod.erpConnectApp.fetch(
      new Request(`https://erp-connect.internal${urlPath}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-internal-gateway": "omni-api-gateway",
          "x-internal-tenant-id": tenantId,
          "x-internal-actor": "admin",
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );

  // Olmayan kategori -> 422 CATEGORY_NOT_FOUND
  const missingRes = await callErp("PATCH", "/internal/storefronts/sf-1/default-category", "t-one", { defaultCategoryId: "999" });
  assert.equal(missingRes.status, 422, "Olmayan kategori 422 donmeli");
  const missingJson = await missingRes.json();
  assert.equal(missingJson?.error?.code, "CATEGORY_NOT_FOUND");

  // Pasif kategori -> 422 CATEGORY_NOT_FOUND
  const inactiveRes = await callErp("PATCH", "/internal/storefronts/sf-1/default-category", "t-one", { defaultCategoryId: "311" });
  assert.equal(inactiveRes.status, 422, "Pasif kategori 422 donmeli");

  // Baska firmanin magazasi -> 404
  const otherTenantRes = await callErp("PATCH", "/internal/storefronts/sf-1/default-category", "t-other", { defaultCategoryId: "310" });
  assert.equal(otherTenantRes.status, 404, "Baska firmanin magazasi 404 donmeli");

  // Gecerli aktif kategori -> 200 ve storefront.defaultCategoryId = '310'
  const okRes = await callErp("PATCH", "/internal/storefronts/sf-1/default-category", "t-one", { defaultCategoryId: "310" });
  assert.equal(okRes.status, 200, "Gecerli aktif kategori 200 donmeli");
  const okJson = await okRes.json();
  assert.equal(okJson?.data?.storefront?.defaultCategoryId, "310");

  // Test Et sonrasi secim korunmali
  await withOfflineFetch(async (url) => {
    const u = String(url);
    if (u.includes("/auth/client-tokens")) {
      return new Response(JSON.stringify({ data: { attributes: { accessToken: "new-tok", expiresIn: 3600 } } }), { status: 200 });
    }
    if (u.includes("/products")) {
      return new Response(JSON.stringify({ meta: { total: 5 }, data: [] }), { status: 200 });
    }
    if (u.includes("/customer-groups")) {
      return new Response(JSON.stringify({ data: [{ id: "12", attributes: { name: "Bayi" } }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }, async () => {
    const testRes = await callErp("POST", "/internal/storefronts/sf-1/test", "t-one");
    assert.equal(testRes.status, 200, "Test Et basarili olmali");
  });
  const listRes = await callErp("GET", "/internal/storefronts", "t-one");
  const listJson = await listRes.json();
  assert.equal(listJson?.data?.storefronts?.[0]?.defaultCategoryId, "310", "Test Et sonrasi defaultCategoryId korunmali");

  // Bos metin secimi temizler
  const clearRes = await callErp("PATCH", "/internal/storefronts/sf-1/default-category", "t-one", { defaultCategoryId: "" });
  assert.equal(clearRes.status, 200);
  const clearJson = await clearRes.json();
  assert.equal(clearJson?.data?.storefront?.defaultCategoryId ?? "", "", "Bos metin secimi temizlemeli");
});

// 17. [Bayi Grubu #1] Siparislerde magaza bayi grubu eslesmesi: 12 secili -> 12 bayi, 9 degil; secimsiz -> 9 degil; 9 secili -> T9 ve 9 bayi
await suite.test("Bayi Grubu #1: Siparis bayi tespiti yalnizca secili magaza grubunu kullanir (T9 varsayilani yok)", async () => {
  const { d1 } = createRealD1();
  await mod.ensureOrdersHubSchema(d1);
  const now = new Date().toISOString();
  const encCreds = JSON.stringify(
    await mod.encryptAesGcm(
      JSON.stringify({ clientId: "cid", clientSecret: "csec", restV1Username: "u1", restV1Password: "p1" }),
      ENC_KEY,
    ),
  );

  let caseIdx = 0;
  const runCase = async (customerGroupsJson, rawOrders) => {
    caseIdx += 1;
    const sfId = `sf-ord-${caseIdx}`;
    await d1.prepare(`DELETE FROM storefront_connections WHERE tenant_id = 't-ord'`).run();
    await d1
      .prepare(
        `INSERT INTO storefront_connections (
           id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version,
           encrypted_credentials_json, customer_groups_json, is_enabled, created_at, updated_at
         ) VALUES (?, 't-ord', 'erp-ord', 'Shop Ord', 'tsoft_v3', ?, '2026-01', ?, ?, 1, ?, ?)`,
      )
      .bind(sfId, `ord-${caseIdx}.mock.test`, encCreds, customerGroupsJson, now, now)
      .run();
    const channels = await mod.loadTenantOrderChannels(d1, "t-ord", ENC_KEY);
    assert.equal(channels.length, 1);
    const res = await withOfflineFetch(async (url) => {
      const u = String(url);
      if (u.includes("/rest1/auth/login/")) {
        return new Response(JSON.stringify({ success: true, data: [{ token: "v1-tok" }] }), { status: 200 });
      }
      if (u.includes("/rest1/order/get")) {
        return new Response(JSON.stringify({ success: true, data: rawOrders }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    }, () => mod.fetchOrdersForChannel(channels[0], { lookbackDays: 3, tokenCtx: mod.createTsoftRestTokenContext({ db: d1, tenantId: "t-ord", encryptionKey: ENC_KEY }) }));
    return res.orders;
  };

  const makeRawOrder = (code, groupId, groupCode) => ({
    OrderId: code,
    OrderCode: code,
    OrderDate: Math.floor(Date.now() / 1000),
    OrderStatusId: "1",
    OrderStatus: "Onaylandı",
    CustomerName: "Test Musteri",
    Cargo: "Aras Kargo",
    PaymentTypeName: "Kredi Kartı",
    CustomerGroupId: groupId,
    CustomerGroupCode: groupCode,
  });

  // Durum 1: Magaza grubu 12 secili -> 12 bayi, 9 bayi degil
  const orders12 = await runCase(
    JSON.stringify({ groups: [{ id: "12", name: "Toptan", code: "GRP12" }], defaultDealerGroupId: "12" }),
    [makeRawOrder("ORD-12", "12", ""), makeRawOrder("ORD-9", "9", "T9")],
  );
  assert.equal(orders12.find((o) => o.orderCode === "ORD-12")?.isBayi, true, "Grup 12 bayi olmali");
  assert.equal(orders12.find((o) => o.orderCode === "ORD-9")?.isBayi, false, "Grup 12 seciliyken 9 bayi olmamali");

  // Durum 2: Secim yok -> 9 bayi degil
  const ordersNone = await runCase(
    JSON.stringify({ groups: [{ id: "9", name: "Grup 9" }] }),
    [makeRawOrder("ORD-9N", "9", "T9")],
  );
  assert.equal(ordersNone.find((o) => o.orderCode === "ORD-9N")?.isBayi, false, "Secim yokken 9 bayi olmamali");

  // Durum 3: Grup 9 secili -> hem T9 kodu hem 9 kimligi bayi
  const orders9 = await runCase(
    JSON.stringify({ groups: [{ id: "9", name: "Grup 9" }], defaultDealerGroupId: "9" }),
    [makeRawOrder("ORD-T9", "", "T9"), makeRawOrder("ORD-ID9", "9", "")],
  );
  assert.equal(orders9.find((o) => o.orderCode === "ORD-T9")?.isBayi, true, "Grup 9 seciliyken T9 kodu bayi olmali");
  assert.equal(orders9.find((o) => o.orderCode === "ORD-ID9")?.isBayi, true, "Grup 9 seciliyken 9 kimligi bayi olmali");
});

// 18. [Bayi Grubu #2] Satirda harfli eski kod ('T9') varken magaza grubu bossa NO_DEALER_GROUP ve T-Soft'a istek gitmez; magaza grubu 12 ise 12 kullanilir
await suite.test("Bayi Grubu #2: Harfli eski kod (T9) reddedilir (NO_DEALER_GROUP), magaza grubu 12 seciliyse 12 kullanilir", async () => {
  const { d1 } = createRealD1();
  const now = new Date().toISOString();
  const encCreds = JSON.stringify(
    await mod.encryptAesGcm(
      JSON.stringify({ clientId: "cid", clientSecret: "csec", restV1Username: "u1", restV1Password: "p1" }),
      ENC_KEY,
    ),
  );
  const encToken = JSON.stringify(await mod.encryptAesGcm("v3-tok", ENC_KEY));
  const futureExp = new Date(Date.now() + 3600_000).toISOString();

  await d1
    .prepare(
      `INSERT INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES ('erp-dg', 't-dg', 'ERP DG', 'ACC', 'korgun_soap', '{}', 'iv', '{}', 1)`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO storefront_connections (
         id, tenant_id, erp_connection_id, label, provider_code, store_domain, api_version,
         encrypted_credentials_json, cached_token_encrypted, token_expires_at, customer_groups_json, is_enabled, created_at, updated_at
       ) VALUES ('sf-dg', 't-dg', 'erp-dg', 'Shop DG', 'tsoft_v3', 'dg.mock.test', '2026-01', ?, ?, ?, '[]', 1, ?, ?)`,
    )
    .bind(encCreds, encToken, futureExp, now, now)
    .run();
  // 0005 default 'T9' harfli eski kod
  await d1
    .prepare(
      `INSERT INTO catalog_models (
         tenant_id, connection_id, group_key, product_code, color_code, dealer_group_code, dealer_price_minor, external_product_id
       ) VALUES ('t-dg', 'erp-dg', 'MDG::SYH', 'MDG', 'SYH', 'T9', 50000, '888')`,
    )
    .run();

  const env = { DB: d1, ENCRYPTION_KEY: ENC_KEY, ENVIRONMENT: "test" };
  const toggleDealer = () =>
    mod.erpConnectApp.fetch(
      new Request("https://erp-connect.internal/internal/storefronts/sf-dg/toggle-dealer", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-gateway": "omni-api-gateway",
          "x-internal-tenant-id": "t-dg",
          "x-internal-actor": "admin",
        },
        body: JSON.stringify({ connectionId: "erp-dg", groupKey: "MDG::SYH", dealerActive: true, dealerPriceMinor: 50000 }),
      }),
      env,
    );

  // Magaza grubu secilmemis + satirda 'T9' -> 422 NO_DEALER_GROUP ve T-Soft'a 0 istek
  let tsoftCalls = 0;
  const resNoGroup = await withOfflineFetch(async () => {
    tsoftCalls += 1;
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }, toggleDealer);
  assert.equal(resNoGroup.status, 422, "Harfli eski kodla magaza grubu yokken 422 donmeli");
  const noGroupJson = await resNoGroup.json();
  assert.equal(noGroupJson?.error?.code, "NO_DEALER_GROUP");
  assert.equal(tsoftCalls, 0, "NO_DEALER_GROUP durumunda T-Soft'a hic istek gitmemeli");

  // Magaza grubu 12 secili -> 12 kullanilir
  await d1
    .prepare(`UPDATE storefront_connections SET customer_groups_json = ? WHERE tenant_id = 't-dg' AND id = 'sf-dg'`)
    .bind(JSON.stringify({ groups: [{ id: "12", name: "Bayi 12" }], defaultDealerGroupId: "12" }))
    .run();

  let seenGroupId = "";
  const resWith12 = await withOfflineFetch(async (url, init) => {
    const u = String(url);
    if (u.includes("/rest1/auth/login/")) {
      return new Response(JSON.stringify({ success: true, data: [{ token: "v1-tok" }] }), { status: 200 });
    }
    if (u.includes("/rest1/product/getProducts")) {
      return new Response(
        JSON.stringify({ success: true, data: [{ ProductId: "888", ProductCode: "MDG-SYH", CustomerGroupDisplay: "" }] }),
        { status: 200 },
      );
    }
    if (u.includes("/rest1/product/updateProducts")) {
      const body = String(init?.body ?? "");
      seenGroupId = body;
      return new Response(JSON.stringify({ success: true, data: [{ ProductId: "888" }] }), { status: 200 });
    }
    if (u.includes("/rest1/product/setSpecialPrice") || u.includes("/rest1/product/")) {
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { id: "888" } }), { status: 200 });
  }, toggleDealer);
  assert.equal(resWith12.status, 200, "Magaza grubu 12 ile bayi gorunurlugu basarili olmali");
  const decodedUpdateData = new URLSearchParams(seenGroupId).get("data") ?? seenGroupId;
  assert.ok(decodedUpdateData.includes("T12"), `Grup 12 (T12) gonderilmeli, gelen: ${decodedUpdateData}`);
});

// 19. [Yetki] super_admin olmayan kullanici rest-v1, dealer-group ve default-category yollarinda PATCH ve PUT ile 403 alir
await suite.test("Yetki: super_admin olmayan kullanici rest-v1, dealer-group ve default-category yollarinda PATCH ve PUT ile 403 alir", async () => {
  const { d1 } = createRealD1();
  const jwtSecret = "test-jwt-secret-32-chars-minimum-len";
  const nowSec = Math.floor(Date.now() / 1000);
  const sessionId = "sess-non-admin";

  await d1
    .prepare(
      `INSERT INTO tenants (id, code, display_name, status) VALUES ('t-auth', 't-auth', 'Auth Tenant', 'active')`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO users (id, tenant_id, username, password_hash, password_salt, full_name, email, role, is_active)
       VALUES ('u-op', 't-auth', 'operator1', 'h', 's', 'Operator', 'op@test.local', 'staff', 1)`,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO user_department_permissions (tenant_id, user_id, department_code)
       VALUES ('t-auth', 'u-op', 'connect')`,
    )
    .run();

  const token = await mod.signJwtHs256(
    {
      sub: "u-op",
      tenantId: "t-auth",
      username: "operator1",
      fullName: "Operator",
      role: "staff",
      departments: ["connect"],
      iat: nowSec,
      exp: nowSec + 3600,
    },
    jwtSecret,
  );
  const tokenHash = await mod.sha256Hex(token);
  await d1
    .prepare(
      `INSERT INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at)
       VALUES (?, 't-auth', 'u-op', ?, ?)`,
    )
    .bind(sessionId, tokenHash, new Date(Date.now() + 3600_000).toISOString())
    .run();

  let erpReached = 0;
  const gatewayEnv = {
    DB: d1,
    JWT_SECRET: jwtSecret,
    ENVIRONMENT: "test",
    ERP_CONNECT: {
      async fetch() {
        erpReached += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
  };

  for (const route of ["rest-v1", "dealer-group", "default-category"]) {
    for (const method of ["PATCH", "PUT"]) {
      const res = await mod.gatewayApp.fetch(
        new Request(`https://gateway.internal/api/v1/connect/storefronts/sf-1/${route}`, {
          method,
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        }),
        gatewayEnv,
      );
      assert.equal(res.status, 403, `${method} /${route} super_admin disinda 403 donmeli`);
    }
  }
  assert.equal(erpReached, 0, "Yetkisiz istek erp-connect'e hic ulasmamali");
});

// ============================================================================
// GOREV A (STOK: BOS/BOZUK DEPO YANITI KORUMASI) + GOREV B (SIPARIS YETKILERI)
// ============================================================================

async function seedMockKorgunConnection(d1, { tenantId, connId, locations }) {
  const secrets = { endpointUrl: "https" + ":" + "//erp.mock.test/service.asmx" };
  const enc = await mod.encryptAesGcm(JSON.stringify(secrets), ENC_KEY);
  const config = {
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
    zeroStockMinCatalogCount: 0,
    protectZeroPrice: true,
    syncIntervalMinutes: 15,
  };
  await d1
    .prepare(
      `INSERT OR REPLACE INTO erp_connections (id, tenant_id, label, account_code, provider_code, encrypted_secrets, encryption_iv, config_json, is_enabled)
       VALUES (?, ?, 'Mock ERP', 'ACC', 'korgun_soap', ?, ?, ?, 1)`,
    )
    .bind(connId, tenantId, enc.ciphertextBase64Url, enc.ivBase64Url, JSON.stringify(config))
    .run();
  await d1
    .prepare(
      `INSERT OR REPLACE INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json)
       VALUES (?, ?, 'wsdl_param_map', ?)`,
    )
    .bind(tenantId, connId, JSON.stringify({ StokListesi: ["depo"] }))
    .run();
  return config;
}

// A-Test 1 & 2: Bos depo yanitinda stoklar/fiyatlar/kuyruk/location_row_counts degismez; sonra iki depo da donunce cikan urun sifirlanir
await suite.test("Stok #1 & #2: Iki depodan biri bos donunce error (veri degismez), sonraki tam cekimde cikan urun sifirlanir", async () => {
  const { d1 } = createRealD1();
  await seedMockKorgunConnection(d1, { tenantId: "t-loc1", connId: "erp-loc1", locations: ["LOCA", "LOCB"] });

  const rowSharedA = { barcode: "868LOCSHARED", productCode: "MSH", productName: "Ortak Urun", stock: 5, vat: "10", listPrice: "100,00", salePrice: "90,00" };
  const rowSharedB = { barcode: "868LOCSHARED", productCode: "MSH", productName: "Ortak Urun", stock: 3, vat: "10", listPrice: "0", salePrice: "0" };
  const rowOnlyB = { barcode: "868LOCONLYB", productCode: "MONLYB", productName: "Sadece B Urun", stock: 7, vat: "10", listPrice: "200,00", salePrice: "180,00" };
  const rowOnlyA = { barcode: "868LOCONLYA", productCode: "MONLYA", productName: "Sadece A Urun", stock: 4, vat: "10", listPrice: "150,00", salePrice: "140,00" };

  // Ilk cekim: iki depo da urun dondurur
  const r1 = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("<depo>LOCA</depo>")) {
        return new Response(buildKorgunSoapXml([rowSharedA, rowOnlyA]), { status: 200 });
      }
      return new Response(buildKorgunSoapXml([rowSharedB, rowOnlyB]), { status: 200 });
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-loc1", "erp-loc1", "manual"),
  );
  assert.equal(r1.status, "success");

  const kvBefore = await d1
    .prepare(`SELECT value_json FROM erp_runtime_kv WHERE tenant_id = 't-loc1' AND connection_id = 'erp-loc1' AND kv_key = 'location_row_counts'`)
    .first();
  assert.ok(kvBefore?.value_json, "location_row_counts kaydedilmeli");
  assert.deepEqual(JSON.parse(kvBefore.value_json), { LOCA: 2, LOCB: 2 });

  const outboxCountBefore = Number(
    (await d1.prepare(`SELECT COUNT(*) AS c FROM erp_sync_outbox WHERE tenant_id = 't-loc1'`).first())?.c ?? 0,
  );

  // Ikinci cekim: LOCB bos doner -> error olmali, stok/fiyat/kuyruk/location_row_counts degismemeli
  const r2 = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("<depo>LOCA</depo>")) {
        return new Response(buildKorgunSoapXml([rowSharedA, rowOnlyA]), { status: 200 });
      }
      return new Response(buildKorgunSoapXml([]), { status: 200 });
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-loc1", "erp-loc1", "cron"),
  );
  assert.equal(r2.status, "error", "Onceki cekimde urun donen depo bos donunce error olmali");
  assert.ok(
    r2.message.includes("'LOCB' deposundan ürün gelmedi; stoklar değiştirilmedi. Bu depo artık kullanılmıyorsa ERP bağlantı ayarından çıkarın."),
    `Beklenen hata mesaji yok: ${r2.message}`,
  );

  const sharedAfterErr = await d1
    .prepare(`SELECT stock_quantity, site_list_minor, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-loc1' AND barcode = '868LOCSHARED'`)
    .first();
  const onlyBAfterErr = await d1
    .prepare(`SELECT stock_quantity, site_list_minor, site_sale_minor FROM erp_sku_state WHERE tenant_id = 't-loc1' AND barcode = '868LOCONLYB'`)
    .first();
  assert.equal(sharedAfterErr?.stock_quantity, 8, "Ortak urun stoku 8 olarak korunmali");
  assert.equal(sharedAfterErr?.site_list_minor, 10000);
  assert.equal(onlyBAfterErr?.stock_quantity, 7, "Bos donen depoya ozel urunun stoku 7 olarak korunmali");
  assert.equal(onlyBAfterErr?.site_sale_minor, 18000);

  const outboxCountAfterErr = Number(
    (await d1.prepare(`SELECT COUNT(*) AS c FROM erp_sync_outbox WHERE tenant_id = 't-loc1'`).first())?.c ?? 0,
  );
  assert.equal(outboxCountAfterErr, outboxCountBefore, "Hata durumunda kuyruk kaydi degismemeli");

  const kvAfterErr = await d1
    .prepare(`SELECT value_json FROM erp_runtime_kv WHERE tenant_id = 't-loc1' AND connection_id = 'erp-loc1' AND kv_key = 'location_row_counts'`)
    .first();
  assert.deepEqual(JSON.parse(kvAfterErr.value_json), { LOCA: 2, LOCB: 2 }, "location_row_counts degismemeli");

  // Ucuncu cekim (#2): iki depo da urun dondurur ama 868LOCONLYA listeden cikar -> success ve 868LOCONLYA sifirlanir
  const r3 = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("<depo>LOCA</depo>")) {
        return new Response(buildKorgunSoapXml([rowSharedA]), { status: 200 });
      }
      return new Response(buildKorgunSoapXml([rowSharedB, rowOnlyB]), { status: 200 });
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-loc1", "erp-loc1", "cron"),
  );
  assert.equal(r3.status, "success", `Iki depo da urun donunce success olmali: ${r3.message}`);
  const onlyAAfterR3 = await d1
    .prepare(`SELECT stock_quantity FROM erp_sku_state WHERE tenant_id = 't-loc1' AND barcode = '868LOCONLYA'`)
    .first();
  assert.equal(onlyAAfterR3?.stock_quantity, 0, "Gercekten listeden cikan urun sifirlanmali");
});

// A-Test 3: Barkodsuz satirlar ve kapanis Envelope'u olmayan yanit error versin, stok degismesin (tek depoda da)
await suite.test("Stok #3: Barkodsuz satirlar ve kapanis Envelope'u olmayan yarim yanit error verir, stok degismez (tek depo dahil)", async () => {
  const { d1 } = createRealD1();
  await seedMockKorgunConnection(d1, { tenantId: "t-corrupt", connId: "erp-single", locations: ["TEKDEPO"] });

  const goodRow = { barcode: "868CORR1", productCode: "MCORR", productName: "Saglam Urun", stock: 9, vat: "10", listPrice: "100,00", salePrice: "90,00" };
  const okRun = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml([goodRow]), { status: 200 }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-corrupt", "erp-single", "manual"),
  );
  assert.equal(okRun.status, "success");

  // 3a) Kapanis Envelope etiketi olmayan yarim yanit
  const soapNs = "http" + ":" + "//schemas.xmlsoap.org/soap/envelope/";
  const truncatedXml = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="${soapNs}"><soap:Body><StokListesiResponse><NewDataSet><Table><Barkod>868CORR1</Barkod></Table>`;
  const truncRun = await withOfflineFetch(
    async () => new Response(truncatedXml, { status: 200 }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-corrupt", "erp-single", "cron"),
  );
  assert.equal(truncRun.status, "error", "Kapanis Envelope olmayan yanit error donmeli");

  // 3b) Satir var ama hicbirinden barkodlu urun cikmiyor
  const noBarcodeXml = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="${soapNs}"><soap:Body><StokListesiResponse><NewDataSet><Table><StokKodu>M1</StokKodu><Miktar>5</Miktar></Table></NewDataSet></StokListesiResponse></soap:Body></soap:Envelope>`;
  const noBarcodeRun = await withOfflineFetch(
    async () => new Response(noBarcodeXml, { status: 200 }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-corrupt", "erp-single", "cron"),
  );
  assert.equal(noBarcodeRun.status, "error", "Barkodsuz satirlar error donmeli");

  const sku = await d1
    .prepare(`SELECT stock_quantity FROM erp_sku_state WHERE tenant_id = 't-corrupt' AND barcode = '868CORR1'`)
    .first();
  assert.equal(sku?.stock_quantity, 9, "Bozuk yanitlarda stok degismemeli");
});

// A-Test 4: Kaydi olmayan depo bastan bossa cekim success olsun
await suite.test("Stok #4: Kaydi olmayan depo bastan bossa cekim success olur", async () => {
  const { d1 } = createRealD1();
  await seedMockKorgunConnection(d1, { tenantId: "t-init-empty", connId: "erp-ie", locations: ["D1", "D2"] });

  const row = { barcode: "868IE1", productCode: "MIE", productName: "Ilk Bos Test", stock: 6, vat: "10", listPrice: "100,00", salePrice: "90,00" };
  const res = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("<depo>D1</depo>")) {
        return new Response(buildKorgunSoapXml([row]), { status: 200 });
      }
      return new Response(buildKorgunSoapXml([]), { status: 200 });
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-init-empty", "erp-ie", "manual"),
  );
  assert.equal(res.status, "success", `Bastan bos depo ile cekim basarili olmali: ${res.message}`);
});

// A-Test 5: Bosalan depo ayardan cikarilinca cekim calisir ve eski kaydi silinir; bos geri eklenince de calisir
await suite.test("Stok #5: Bosalan depo ayardan cikarilinca cekim calisir, eski kaydi silinir; bos geri eklenince de calisir", async () => {
  const { d1 } = createRealD1();
  const cfg = await seedMockKorgunConnection(d1, { tenantId: "t-rmloc", connId: "erp-rm", locations: ["D1", "D2"] });

  const rowA = { barcode: "868RM1", productCode: "MRM1", productName: "Urun 1", stock: 5, vat: "10", listPrice: "100,00", salePrice: "90,00" };
  const rowB = { barcode: "868RM2", productCode: "MRM2", productName: "Urun 2", stock: 3, vat: "10", listPrice: "100,00", salePrice: "90,00" };

  const r1 = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("<depo>D1</depo>")) return new Response(buildKorgunSoapXml([rowA]), { status: 200 });
      return new Response(buildKorgunSoapXml([rowB]), { status: 200 });
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-rmloc", "erp-rm", "manual"),
  );
  assert.equal(r1.status, "success");

  // D2 ayardan cikarilir -> tek depo D1 kalir
  await d1
    .prepare(`UPDATE erp_connections SET config_json = ? WHERE tenant_id = 't-rmloc' AND id = 'erp-rm'`)
    .bind(JSON.stringify({ ...cfg, locations: ["D1"] }))
    .run();

  const r2 = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml([rowA]), { status: 200 }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-rmloc", "erp-rm", "manual"),
  );
  assert.equal(r2.status, "success", `D2 cikarildiktan sonra cekim basarili olmali: ${r2.message}`);

  const kvAfterRemove = await d1
    .prepare(`SELECT value_json FROM erp_runtime_kv WHERE tenant_id = 't-rmloc' AND connection_id = 'erp-rm' AND kv_key = 'location_row_counts'`)
    .first();
  assert.deepEqual(JSON.parse(kvAfterRemove.value_json), { D1: 1 }, "Ayardan cikarilan D2 kaydi silinmis olmali");

  // D2 bos olarak geri eklenir -> kaydi artik olmadigi icin basarili olmali
  await d1
    .prepare(`UPDATE erp_connections SET config_json = ? WHERE tenant_id = 't-rmloc' AND id = 'erp-rm'`)
    .bind(JSON.stringify({ ...cfg, locations: ["D1", "D2"] }))
    .run();

  const r3 = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("<depo>D1</depo>")) return new Response(buildKorgunSoapXml([rowA]), { status: 200 });
      return new Response(buildKorgunSoapXml([]), { status: 200 });
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-rmloc", "erp-rm", "manual"),
  );
  assert.equal(r3.status, "success", `D2 bos geri eklenince de cekim basarili olmali: ${r3.message}`);
});

// A-Test 6: Bir firmanin depo kaydi baska firmanin cekimini etkilemesin
await suite.test("Stok #6: Bir firmanin location_row_counts kaydi baska firmanin cekimini etkilemez", async () => {
  const { d1 } = createRealD1();
  await seedMockKorgunConnection(d1, { tenantId: "t-iso-a", connId: "erp-iso-a", locations: ["D1", "D2"] });
  await seedMockKorgunConnection(d1, { tenantId: "t-iso-b", connId: "erp-iso-b", locations: ["D1", "D2"] });
  // Ayni connection_id icin farkli tenant_id kaydi olsa bile izole kalmali
  await d1
    .prepare(
      `INSERT INTO erp_runtime_kv (tenant_id, connection_id, kv_key, value_json) VALUES ('t-iso-a', 'erp-iso-b', 'location_row_counts', '{"D1":5,"D2":5}')`,
    )
    .run();

  const row = { barcode: "868ISO1", productCode: "MISO", productName: "Izole Urun", stock: 5, vat: "10", listPrice: "100,00", salePrice: "90,00" };
  // Firma A'da D2 dolu kaydedilir
  const rA = await withOfflineFetch(
    async () => new Response(buildKorgunSoapXml([row]), { status: 200 }),
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-iso-a", "erp-iso-a", "manual"),
  );
  assert.equal(rA.status, "success");

  // Firma B'de D2 bastan bos doner -> Firma A'nin kaydindan etkilenmemeli
  const rB = await withOfflineFetch(
    async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("<depo>D1</depo>")) return new Response(buildKorgunSoapXml([row]), { status: 200 });
      return new Response(buildKorgunSoapXml([]), { status: 200 });
    },
    () => mod.runErpConnectionSync(d1, ENC_KEY, "t-iso-b", "erp-iso-b", "manual"),
  );
  assert.equal(rB.status, "success", `Baska firmanin depo kaydi bu firmayi etkilememeli: ${rB.message}`);
});

// Helper for Gateway Orders RBAC tests (#7..#11)
async function setupOrdersGatewayTest(d1, { userId, username, role, departments }) {
  const jwtSecret = "test-orders-rbac-jwt-secret-32chars";
  const nowSec = Math.floor(Date.now() / 1000);
  await d1
    .prepare(`INSERT OR IGNORE INTO tenants (id, code, display_name, status) VALUES ('t-ord-rbac', 't-ord-rbac', 'RBAC Tenant', 'active')`)
    .run();
  await d1
    .prepare(
      `INSERT OR REPLACE INTO users (id, tenant_id, username, password_hash, password_salt, full_name, email, role, is_active)
       VALUES (?, 't-ord-rbac', ?, 'h', 's', ?, ?, ?, 1)`,
    )
    .bind(userId, username, username, `${username}@test.local`, role)
    .run();
  await d1.prepare(`DELETE FROM user_department_permissions WHERE tenant_id = 't-ord-rbac' AND user_id = ?`).bind(userId).run();
  for (const dep of departments) {
    await d1
      .prepare(`INSERT INTO user_department_permissions (tenant_id, user_id, department_code) VALUES ('t-ord-rbac', ?, ?)`)
      .bind(userId, dep)
      .run();
  }
  const token = await mod.signJwtHs256(
    {
      sub: userId,
      tenantId: "t-ord-rbac",
      username,
      fullName: username,
      role,
      departments,
      iat: nowSec,
      exp: nowSec + 3600,
    },
    jwtSecret,
  );
  const tokenHash = await mod.sha256Hex(token);
  await d1
    .prepare(`INSERT OR REPLACE INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at) VALUES (?, 't-ord-rbac', ?, ?, ?)`)
    .bind(`sess-${userId}`, userId, tokenHash, new Date(Date.now() + 3600_000).toISOString())
    .run();

  const forwardedRequests = [];
  const env = {
    DB: d1,
    JWT_SECRET: jwtSecret,
    ENVIRONMENT: "test",
    ORDERS_HUB: {
      async fetch(url, init) {
        forwardedRequests.push({ url: String(url), method: String(init?.method ?? "GET") });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
  };
  const send = (method, path) =>
    mod.gatewayApp.fetch(
      new Request(`https://gateway.internal/api/v1/orders${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        ...(method !== "GET" && method !== "HEAD" ? { body: JSON.stringify({}) } : {}),
      }),
      env,
    );
  return { send, forwardedRequests };
}

// B-Test 7: Yalnizca overview
await suite.test("Yetki #7: Yalnizca overview sadece 4 GET yoluna erisebilir, digerleri 403 doner ve ORDERS_HUB'a ulasmaz", async () => {
  const { d1 } = createRealD1();
  const { send, forwardedRequests } = await setupOrdersGatewayTest(d1, {
    userId: "u-ov",
    username: "ov1",
    role: "staff",
    departments: ["overview"],
  });

  for (const okPath of ["/health", "/channels", "/all-orders", "/report", "/report/"]) {
    const res = await send("GET", okPath);
    assert.equal(res.status, 200, `overview GET ${okPath} 200 donmeli`);
  }

  const forwardedBeforeForbidden = forwardedRequests.length;
  const forbiddenCases = [
    ["PUT", "/settings/n11-auto-approve"],
    ["POST", "/cargo-label/mark-printed"],
    ["DELETE", "/cargo-label/mark-printed"],
    ["PUT", "/cargo-label/margin"],
    ["GET", "/cargo-label"],
    ["GET", "/cargo-query"],
    ["GET", "/detail"],
    ["GET", "/picklist"],
    ["POST", "/picklist/mark-printed"],
    ["DELETE", "/picklist/mark-printed"],
    ["POST", "/picklist/recalc"],
    ["POST", "/cancellations/ack"],
    ["POST", "/channels/x/test"],
  ];
  for (const [m, p] of forbiddenCases) {
    const res = await send(m, p);
    assert.equal(res.status, 403, `overview ${m} ${p} 403 donmeli`);
  }
  assert.equal(forwardedRequests.length, forwardedBeforeForbidden, "Yetkisiz istekler ORDERS_HUB'a hic ulasmamali");
});

// B-Test 8: Yalnizca channels
await suite.test("Yetki #8: Yalnizca channels overview ile ayni izinlere ek olarak POST /channels/x/test yapabilir", async () => {
  const { d1 } = createRealD1();
  const { send, forwardedRequests } = await setupOrdersGatewayTest(d1, {
    userId: "u-ch",
    username: "ch1",
    role: "staff",
    departments: ["channels"],
  });

  for (const [m, p] of [
    ["GET", "/health"],
    ["GET", "/channels"],
    ["GET", "/all-orders"],
    ["GET", "/report"],
    ["POST", "/channels/x/test"],
    ["POST", "/channels/x/test/"],
  ]) {
    const res = await send(m, p);
    assert.equal(res.status, 200, `channels ${m} ${p} 200 donmeli`);
  }

  const before = forwardedRequests.length;
  for (const [m, p] of [
    ["PUT", "/settings/n11-auto-approve"],
    ["POST", "/cargo-label/mark-printed"],
    ["GET", "/picklist"],
    ["POST", "/cancellations/ack"],
  ]) {
    const res = await send(m, p);
    assert.equal(res.status, 403, `channels ${m} ${p} 403 donmeli`);
  }
  assert.equal(forwardedRequests.length, before, "channels yetkisiz istekleri ORDERS_HUB'a ulasmamali");
});

// B-Test 9: orders ve warehouse ayri ayri
await suite.test("Yetki #9: orders ve warehouse kullanicilari operasyonel yollari kullanir, PUT /settings/n11-auto-approve 403 alir", async () => {
  const { d1 } = createRealD1();
  for (const dep of ["orders", "warehouse"]) {
    const { send, forwardedRequests } = await setupOrdersGatewayTest(d1, {
      userId: `u-${dep}`,
      username: `user_${dep}`,
      role: "staff",
      departments: [dep],
    });
    for (const [m, p] of [
      ["POST", "/cargo-label/mark-printed"],
      ["POST", "/picklist/mark-printed"],
      ["GET", "/picklist"],
      ["GET", "/cargo-label"],
      ["POST", "/cancellations/ack"],
    ]) {
      const res = await send(m, p);
      assert.equal(res.status, 200, `${dep} ${m} ${p} 200 donmeli`);
    }
    const before = forwardedRequests.length;
    const n11Put = await send("PUT", "/settings/n11-auto-approve");
    assert.equal(n11Put.status, 403, `${dep} PUT /settings/n11-auto-approve 403 donmeli`);
    const n11PutSlash = await send("PUT", "/settings/n11-auto-approve/");
    assert.equal(n11PutSlash.status, 403, `${dep} PUT /settings/n11-auto-approve/ 403 donmeli`);
    assert.equal(forwardedRequests.length, before, `${dep} icin n11-auto-approve ORDERS_HUB'a ulasmamali`);
  }
});

// B-Test 10: super_admin hepsini yapabilir
await suite.test("Yetki #10: super_admin tum siparis yollarini ve PUT /settings/n11-auto-approve islemini yapabilir", async () => {
  const { d1 } = createRealD1();
  const { send } = await setupOrdersGatewayTest(d1, {
    userId: "u-sa",
    username: "super1",
    role: "super_admin",
    departments: ["overview"],
  });
  for (const [m, p] of [
    ["PUT", "/settings/n11-auto-approve"],
    ["POST", "/channels/x/test"],
    ["POST", "/cargo-label/mark-printed"],
    ["DELETE", "/cargo-label/mark-printed"],
    ["GET", "/picklist"],
    ["POST", "/cancellations/ack"],
  ]) {
    const res = await send(m, p);
    assert.equal(res.status, 200, `super_admin ${m} ${p} 200 donmeli`);
  }
});

// B-Test 11: overview GET /report?tab=pending&readOnly=0 -> readOnly=1; orders -> readOnly eklenmez
await suite.test("Yetki #11: overview GET /report istegine readOnly=1 zorlanir, orders istegine eklenmez", async () => {
  const { d1 } = createRealD1();
  const ov = await setupOrdersGatewayTest(d1, {
    userId: "u-ov-ro",
    username: "ov_ro",
    role: "staff",
    departments: ["overview"],
  });
  const ovRes = await ov.send("GET", "/report?tab=pending&readOnly=0");
  assert.equal(ovRes.status, 200);
  const ovUrl = new URL(ov.forwardedRequests[0].url);
  assert.equal(ovUrl.searchParams.get("tab"), "pending", "tab=pending parametresi korunmali");
  assert.equal(ovUrl.searchParams.get("readOnly"), "1", "overview icin readOnly=1 zorlanmali");

  const ord = await setupOrdersGatewayTest(d1, {
    userId: "u-ord-ro",
    username: "ord_ro",
    role: "staff",
    departments: ["orders"],
  });
  const ordRes = await ord.send("GET", "/report?tab=pending");
  assert.equal(ordRes.status, 200);
  const ordUrl = new URL(ord.forwardedRequests[0].url);
  assert.equal(ordUrl.searchParams.get("tab"), "pending");
  assert.equal(ordUrl.searchParams.get("readOnly"), null, "orders kullanicisina readOnly eklenmemeli");
});

// ============================================================================
// URL ENCODING BYPASS KORUMASI (GATEWAY /api/v1/connect/* ve /api/v1/orders/*)
// ============================================================================

async function setupDualGatewayTest(d1, { userId, username, role, departments }) {
  const jwtSecret = "test-url-decode-rbac-jwt-secret-32c";
  const nowSec = Math.floor(Date.now() / 1000);
  await d1
    .prepare(`INSERT OR IGNORE INTO tenants (id, code, display_name, status) VALUES ('t-enc-rbac', 't-enc-rbac', 'Enc RBAC Tenant', 'active')`)
    .run();
  await d1
    .prepare(
      `INSERT OR REPLACE INTO users (id, tenant_id, username, password_hash, password_salt, full_name, email, role, is_active)
       VALUES (?, 't-enc-rbac', ?, 'h', 's', ?, ?, ?, 1)`,
    )
    .bind(userId, username, username, `${username}@test.local`, role)
    .run();
  await d1.prepare(`DELETE FROM user_department_permissions WHERE tenant_id = 't-enc-rbac' AND user_id = ?`).bind(userId).run();
  for (const dep of departments) {
    await d1
      .prepare(`INSERT INTO user_department_permissions (tenant_id, user_id, department_code) VALUES ('t-enc-rbac', ?, ?)`)
      .bind(userId, dep)
      .run();
  }
  const token = await mod.signJwtHs256(
    {
      sub: userId,
      tenantId: "t-enc-rbac",
      username,
      fullName: username,
      role,
      departments,
      iat: nowSec,
      exp: nowSec + 3600,
    },
    jwtSecret,
  );
  const tokenHash = await mod.sha256Hex(token);
  await d1
    .prepare(`INSERT OR REPLACE INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at) VALUES (?, 't-enc-rbac', ?, ?, ?)`)
    .bind(`sess-enc-${userId}`, userId, tokenHash, new Date(Date.now() + 3600_000).toISOString())
    .run();

  const erpForwarded = [];
  const ordersForwarded = [];
  const env = {
    DB: d1,
    JWT_SECRET: jwtSecret,
    ENVIRONMENT: "test",
    ERP_CONNECT: {
      async fetch(url, init) {
        erpForwarded.push({ url: String(url), method: String(init?.method ?? "GET") });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
    ORDERS_HUB: {
      async fetch(url, init) {
        ordersForwarded.push({ url: String(url), method: String(init?.method ?? "GET") });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
  };
  const send = (prefix, method, path) =>
    mod.gatewayApp.fetch(
      new Request(`https://gateway.internal${prefix}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        ...(method !== "GET" && method !== "HEAD" ? { body: JSON.stringify({}) } : {}),
      }),
      env,
    );
  return { send, erpForwarded, ordersForwarded };
}

// Enc-Test 1: connect departmani olan ama super_admin olmayan kullanici kodlu adreslerde 403 alir, ERP_CONNECT cagrilmaz
await suite.test("URL Yetki #1: connect kullanicisi yuzde-kodlu yonetici yollarinda 403 alir ve ERP_CONNECT cagrilmaz", async () => {
  const { d1 } = createRealD1();
  const { send, erpForwarded } = await setupDualGatewayTest(d1, {
    userId: "u-enc-conn",
    username: "enc_conn",
    role: "staff",
    departments: ["connect"],
  });

  const cases = [
    ["DELETE", "/%63onnections/x"],
    ["DELETE", "/%73torefronts/x"],
    ["POST", "/%63onnections"],
    ["POST", "/outbox/%63lear"],
    ["PATCH", "/storefronts/x/rest%2Dv1"],
    ["PUT", "/storefronts/x/rest%2Dv1"],
  ];
  for (const [m, p] of cases) {
    const res = await send("/api/v1/connect", m, p);
    assert.equal(res.status, 403, `connect ${m} ${p} 403 donmeli`);
  }
  assert.equal(erpForwarded.length, 0, "Yetkisiz kodlu istekler ERP_CONNECT'e hic ulasmamali");
});

// Enc-Test 2: orders kullanicisi kodlu yonetici/depo yollarinda 403 alir, ORDERS_HUB cagrilmaz
await suite.test("URL Yetki #2: orders kullanicisi yuzde-kodlu yonetici ve depo yollarinda 403 alir, ORDERS_HUB cagrilmaz", async () => {
  const { d1 } = createRealD1();
  const { send, ordersForwarded } = await setupDualGatewayTest(d1, {
    userId: "u-enc-ord",
    username: "enc_ord",
    role: "staff",
    departments: ["orders"],
  });

  const cases = [
    ["PUT", "/settings/n11-auto%2Dapprove"],
    ["DELETE", "/%63hannels/x"],
    ["POST", "/%63hannels"],
    ["POST", "/cancellations/%64elete"],
    ["GET", "/%77arehouse-overview"],
    ["GET", "/settings/warehouse%2Dtsoft-status"],
  ];
  for (const [m, p] of cases) {
    const res = await send("/api/v1/orders", m, p);
    assert.equal(res.status, 403, `orders ${m} ${p} 403 donmeli`);
  }
  assert.equal(ordersForwarded.length, 0, "Yetkisiz kodlu istekler ORDERS_HUB'a hic ulasmamali");
});

// Enc-Test 3: overview kullanicisinin GET /%72eport?readOnly=0 istegi ORDERS_HUB'a readOnly=1 ile gider
await suite.test("URL Yetki #3: overview GET /%72eport?readOnly=0 istegi ORDERS_HUB'a readOnly=1 ile gider", async () => {
  const { d1 } = createRealD1();
  const { send, ordersForwarded } = await setupDualGatewayTest(d1, {
    userId: "u-enc-ov",
    username: "enc_ov",
    role: "staff",
    departments: ["overview"],
  });

  const res = await send("/api/v1/orders", "GET", "/%72eport?readOnly=0");
  assert.equal(res.status, 200, "overview GET /%72eport 200 donmeli");
  assert.equal(ordersForwarded.length, 1);
  const fwdUrl = new URL(ordersForwarded[0].url);
  assert.equal(fwdUrl.searchParams.get("readOnly"), "1", "Kodlu /%72eport istegine readOnly=1 zorlanmali");
});

// Enc-Test 4: Bozuk adres (/connections/%E0%A4%A) her iki yonlendirmede 400 doner, alt servis cagrilmaz
await suite.test("URL Yetki #4: Bozuk yuzde kodlu adres connect ve orders yonlendirmelerinde 400 BAD_REQUEST doner", async () => {
  const { d1 } = createRealD1();
  const { send, erpForwarded, ordersForwarded } = await setupDualGatewayTest(d1, {
    userId: "u-enc-bad",
    username: "enc_bad",
    role: "super_admin",
    departments: ["connect", "orders"],
  });

  const connRes = await send("/api/v1/connect", "GET", "/connections/%E0%A4%A");
  assert.equal(connRes.status, 400, "connect bozuk adres 400 donmeli");
  const connJson = await connRes.json();
  assert.equal(connJson?.error?.code, "BAD_REQUEST");
  assert.equal(connJson?.error?.message, "Geçersiz adres.");

  const ordRes = await send("/api/v1/orders", "GET", "/connections/%E0%A4%A");
  assert.equal(ordRes.status, 400, "orders bozuk adres 400 donmeli");
  const ordJson = await ordRes.json();
  assert.equal(ordJson?.error?.code, "BAD_REQUEST");
  assert.equal(ordJson?.error?.message, "Geçersiz adres.");

  assert.equal(erpForwarded.length, 0, "Bozuk adres ERP_CONNECT'e ulasmamali");
  assert.equal(ordersForwarded.length, 0, "Bozuk adres ORDERS_HUB'a ulasmamali");
});

// Enc-Test 5: super_admin kodlu adresleri kullanabilir; channels kullanicisinda /channels/a%20b/test ham haliyle iletilir
await suite.test("URL Yetki #5: super_admin kodlu adresleri kullanabilir; channels /channels/a%20b/test ham haliyle iletilir", async () => {
  const { d1 } = createRealD1();
  const sa = await setupDualGatewayTest(d1, {
    userId: "u-enc-sa",
    username: "enc_sa",
    role: "super_admin",
    departments: ["connect", "orders"],
  });

  const saConn = await sa.send("/api/v1/connect", "DELETE", "/%63onnections/x");
  assert.equal(saConn.status, 200, "super_admin DELETE /%63onnections/x 200 donmeli");
  const saOrd = await sa.send("/api/v1/orders", "PUT", "/settings/n11-auto%2Dapprove");
  assert.equal(saOrd.status, 200, "super_admin PUT /settings/n11-auto%2Dapprove 200 donmeli");

  const ch = await setupDualGatewayTest(d1, {
    userId: "u-enc-ch",
    username: "enc_ch",
    role: "staff",
    departments: ["channels"],
  });
  const chRes = await ch.send("/api/v1/orders", "POST", "/channels/a%20b/test");
  assert.equal(chRes.status, 200, "channels POST /channels/a%20b/test 200 donmeli");
  assert.equal(ch.ordersForwarded.length, 1);
  assert.ok(
    ch.ordersForwarded[0].url.endsWith("/internal/channels/a%20b/test"),
    `Ham subPath korunmali, gelen: ${ch.ordersForwarded[0].url}`,
  );
});

suite.finish();
