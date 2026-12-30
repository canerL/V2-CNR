/**
 * T-Soft REST v1 shared D1-backed encrypted token cache test suite.
 * Tests real modules from packages/core-security, workers/orders-hub, and workers/erp-connect
 * against a real SQLite D1 instance (from actual migrations) and an offline mock T-Soft API.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, repoRoot, withOfflineFetch } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export {
  TSOFT_REST_DEFAULT_TTL_MS,
  TSOFT_REST_MAX_TTL_MS,
  TSOFT_REST_REFRESH_MARGIN_MS,
  TSOFT_REST_MIN_RELOGIN_AGE_MS,
  clearTsoftRestTokenMemoryCache,
  computeTsoftRestCacheKey,
  createTsoftRestTokenContext,
  getTsoftRestToken,
  isTsoftTokenInvalidError,
  normalizeTsoftRestDomain,
  parseTsoftExpirationMs,
  refreshTsoftRestToken,
} from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export {
  tsoftRestLogin,
  fetchOrdersForChannel,
  fetchTsoftOrderLines,
} from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/adapters.ts"))};
export {
  tsoftV1Login,
  tsoftV1TestConnection,
  tsoftV1FetchProductExtras,
} from ${JSON.stringify(path.join(repoRoot, "workers/erp-connect/src/tsoft-v1.ts"))};
`);

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64url");
const suite = createSuite("T-SOFT REST V1 PAYLASIMLI TOKEN TESTLERI");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function formatTrLocalDateTime(epochMs) {
  // Format as YYYY-MM-DD HH:mm:ss in UTC+3 (no timezone suffix, matching T-Soft REST v1)
  const tr = new Date(epochMs + 3 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${tr.getUTCFullYear()}-${pad(tr.getUTCMonth() + 1)}-${pad(tr.getUTCDate())} ${pad(tr.getUTCHours())}:${pad(tr.getUTCMinutes())}:${pad(tr.getUTCSeconds())}`;
}

function makeTsoftChannel(storeDomain, username, password, id = "ch-tsoft-1") {
  return {
    id,
    tenantId: "tenant-1",
    provider: "tsoft_rest",
    label: "Test Store",
    isEnabled: true,
    credentials: { storeDomain, username, password },
  };
}

// a. Bellek boşaltılıp art arda 10 işlem yapılınca toplam 1 giriş.
await suite.test("a. Bellek bosaltilip art arda 10 islem yapilinca toplam 1 giris yapilir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        return jsonResponse({
          success: true,
          data: [{ token: `tok-seq-${loginCount}`, expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      const tokens = [];
      for (let i = 0; i < 10; i += 1) {
        mod.clearTsoftRestTokenMemoryCache();
        const ctx = mod.createTsoftRestTokenContext({
          db: d1,
          tenantId: "tenant-a",
          encryptionKey: TEST_ENCRYPTION_KEY,
          now: () => baseNow + i * 1000,
        });
        const tok = await mod.tsoftRestLogin(ctx, "https://store-a.example.test/", "api_user_a", "pass_a");
        tokens.push(tok);
      }
      assert.equal(loginCount, 1, `10 ardisik islemde 1 giris bekleniyordu, ${loginCount} oldu`);
      assert.ok(tokens.every((t) => t === "tok-seq-1"), "Tum 10 islem ayni tokeni kullanmali");
    },
  );
});

// b. orders-hub'ın aldığı token'ı erp-connect giriş yapmadan kullanıyor.
await suite.test("b. orders-hub aldigi tokeni erp-connect giris yapmadan kullanir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        return jsonResponse({
          success: true,
          data: [{ token: `tok-cross-${loginCount}`, expirationTime: formatTrLocalDateTime(baseNow + 18 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      const ordersCtx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-shared",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const ordersToken = await mod.tsoftRestLogin(
        ordersCtx,
        "https://My-Store.Example.Test/",
        "shared_user",
        "shared_pass",
      );
      assert.equal(loginCount, 1);

      // Simulate different worker isolate (empty memory cache, bare lowercase domain)
      mod.clearTsoftRestTokenMemoryCache();
      const erpCtx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-shared",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow + 5000,
      });
      const erpToken = await mod.tsoftV1Login(erpCtx, "my-store.example.test", "shared_user", "shared_pass");
      assert.equal(loginCount, 1, `erp-connect yeni giris yapmamali, giris sayisi=${loginCount}`);
      assert.equal(erpToken, ordersToken);
    },
  );
});

// c. Aynı istekte 5 paralel çağrı: 1 giriş.
await suite.test("c. Ayni istekte 5 paralel cagri tek girisi paylasir (1 giris)", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return jsonResponse({
          success: true,
          data: [{ token: `tok-parallel-${loginCount}`, expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      const reqCtx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-par",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          mod.tsoftRestLogin(reqCtx, "https://parallel.example.test", "par_user", "par_pass"),
        ),
      );
      assert.equal(loginCount, 1, `5 paralel cagrida 1 giris bekleniyordu, ${loginCount} oldu`);
      assert.ok(results.every((t) => t === "tok-parallel-1"));
    },
  );
});

// d. Süresi dolan token: 1 yeni giriş (ve eski süresi dolmuş kayıtlar temizlenir).
await suite.test("d. Suresi dolan (veya bitise 10 dk kalan) token icin 1 yeni giris yapilir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1, sqlite } = createRealD1();
  let currentNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        return jsonResponse({
          success: true,
          data: [{ token: `tok-exp-${loginCount}`, expirationTime: formatTrLocalDateTime(currentNow + 2 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      const ctx1 = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-exp",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => currentNow,
      });
      const t1 = await mod.tsoftRestLogin(ctx1, "exp.example.test", "u1", "p1");
      assert.equal(t1, "tok-exp-1");
      assert.equal(loginCount, 1);

      // Insert an already-expired stale record for the same tenant to verify cleanup on write
      await d1
        .prepare(
          `INSERT INTO tsoft_rest_tokens (tenant_id, cache_key, token_encrypted, expires_at, obtained_at, updated_at)
           VALUES ('tenant-exp', 'stale-key', '{}', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`,
        )
        .run();

      // Advance to 5 minutes before expiry (within 10-min refresh margin)
      currentNow += 115 * 60 * 1000;
      const ctx2 = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-exp",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => currentNow,
      });
      const t2 = await mod.tsoftRestLogin(ctx2, "exp.example.test", "u1", "p1");
      assert.equal(t2, "tok-exp-2");
      assert.equal(loginCount, 2, `Suresi dolan token 1 yeni giris yapmali, toplam=${loginCount}`);

      const staleRow = sqlite
        .prepare("SELECT cache_key FROM tsoft_rest_tokens WHERE tenant_id = 'tenant-exp' AND cache_key = 'stale-key'")
        .get();
      assert.equal(staleRow, undefined, "Ayni tenant'in suresi dolmus kaydi yazma sirasinda silinmeli");
    },
  );
});

// e. Geçersiz token: 1 yeni giriş, işlem başarılı. Sipariş çekimi (paralel dahil) ve erp-connect dahil.
await suite.test("e. Gecersiz token durumunda 1 yeni giris ile islem basarili olur (siparis cekimi + erp-connect dahil)", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  let currentNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;
  let activeValidToken = "tok-old-1";

  await withOfflineFetch(
    async (url, init) => {
      const bodyStr = typeof init.body === "string" ? init.body : "";
      const params = new URLSearchParams(bodyStr);

      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        const tok = loginCount === 1 ? "tok-old-1" : `tok-refreshed-${loginCount}`;
        activeValidToken = tok;
        return jsonResponse({
          success: true,
          data: [{ token: tok, expirationTime: formatTrLocalDateTime(currentNow + 20 * 3600 * 1000) }],
        });
      }

      const sentToken = params.get("token");
      if (sentToken !== activeValidToken) {
        return jsonResponse(
          { success: false, message: [{ code: "AUI003", text: ["Invalid token"] }] },
          401,
        );
      }

      if (url.includes("/rest1/order/get")) {
        const orderCode = params.get("OrderCode");
        if (orderCode) {
          return jsonResponse({
            success: true,
            data: [
              {
                OrderCode: orderCode,
                OrderId: "501",
                OrderDetails: [
                  { ProductName: "Bot", Barcode: "8680001", ProductCode: "M100", Quantity: "2" },
                ],
              },
            ],
          });
        }
        const statusId = params.get("OrderStatusId") || "3";
        return jsonResponse({
          success: true,
          data: [
            {
              OrderCode: `TS-${statusId}-1`,
              OrderId: `900${statusId}`,
              OrderStatusId: statusId,
              OrderStatus: statusId === "9" ? "İptal Edildi" : "Ürün Hazırlanıyor",
              OrderTotalPrice: "100",
              Currency: "TRY",
            },
          ],
        });
      }

      if (url.includes("/rest1/customer/getCustomerGroups")) {
        return jsonResponse({
          success: true,
          data: [{ GroupId: "7", Name: "Bayi", GroupCode: "BAYI7" }],
        });
      }

      if (url.includes("/rest1/product/")) {
        return jsonResponse({
          success: true,
          data: [{ ProductId: "100", ProductCode: "M100", DefaultCategoryId: "12", CategoryIds: "12" }],
        });
      }

      return undefined;
    },
    async () => {
      // Initial login at T=0
      const seedCtx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-e",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => currentNow,
      });
      await mod.tsoftRestLogin(seedCtx, "https://orders.example.test", "u_e", "p_e");
      assert.equal(loginCount, 1);

      // Move clock forward > 60s so rejected token is eligible for re-login, and revoke tok-old-1 on mock server
      currentNow += 120 * 1000;
      activeValidToken = "server-revoked-old";

      // 1) fetchChannelOrders with includeAllStatuses=true (4 parallel order/get calls)
      const orderCtx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-e",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => currentNow,
      });
      const ch = makeTsoftChannel("https://orders.example.test", "u_e", "p_e");
      const orderRes = await mod.fetchOrdersForChannel(ch, {
        includeAllStatuses: true,
        bypassCache: true,
        tokenCtx: orderCtx,
      });
      assert.equal(orderRes.failed, undefined, `Siparis cekimi basarili olmali: ${orderRes.warning ?? ""}`);
      assert.ok(orderRes.orders.length >= 1, "Siparisler donmeli");
      assert.equal(loginCount, 2, `4 paralel siparis istegi tek yenileme girisi paylasmali, toplam=${loginCount}`);

      // 2) fetchTsoftOrderLines with revoked token -> 1 refresh login and lines returned
      currentNow += 120 * 1000;
      activeValidToken = "server-revoked-2";
      const lineCtx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-e",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => currentNow,
      });
      const lines = await mod.fetchTsoftOrderLines(ch, "TS-3-1", lineCtx);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].barcode, "8680001");
      assert.equal(loginCount, 3);

      // 3) erp-connect resolveV1CustomerGroupCode via tsoftV1FetchProductExtras with revoked token
      currentNow += 120 * 1000;
      activeValidToken = "server-revoked-3";
      const erpCtx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-e",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => currentNow,
      });
      const extras = await mod.tsoftV1FetchProductExtras(
        erpCtx,
        "orders.example.test",
        "u_e",
        "p_e",
        "100",
        "M100",
        "7",
        "Bayi",
      );
      assert.ok(extras.categoryIds.includes("12"), "erp-connect token yenileyip sonucu donmeli");
      assert.equal(loginCount, 4);
    },
  );
});

// f. Sürekli AUI hatası: giriş döngüsü yok (60s koruması + AUI001/002/007/011 yenilemeyi tetiklemez).
await suite.test("f. Surekli AUI hatasinda giris dongusu olusmaz ve AUI001/002/007/011 yenilemeyi tetiklemez", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");

  // Verify non-refreshable AUI codes directly
  for (const code of ["AUI001", "AUI002", "AUI007", "AUI011"]) {
    assert.equal(
      mod.isTsoftTokenInvalidError({ status: 401, message: `${code}: auth error`, errorCodes: [code] }),
      false,
      `${code} yenilemeyi tetiklememeli`,
    );
  }
  assert.equal(
    mod.isTsoftTokenInvalidError({ status: 401, message: "AUI003: token expired", errorCodes: ["AUI003"] }),
    true,
  );

  let loginCount = 0;
  let orderGetCalls = 0;
  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        return jsonResponse({
          success: true,
          data: [{ token: `tok-loop-${loginCount}`, expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      if (url.includes("/rest1/order/get")) {
        orderGetCalls += 1;
        return jsonResponse(
          { success: false, message: [{ code: "AUI003", text: ["Token invalid persistent"] }] },
          200,
        );
      }
      return undefined;
    },
    async () => {
      const ctx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-f",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const ch = makeTsoftChannel("https://loop.example.test", "u_f", "p_f");
      const res = await mod.fetchOrdersForChannel(ch, { bypassCache: true, tokenCtx: ctx });
      assert.equal(res.failed, true, "Surekli AUI hatasi basarisiz olarak donmeli");
      // Initial token was obtained at baseNow (< 60s old), so refresh must NOT re-login
      assert.equal(loginCount, 1, `60s altindaki token icin tekrar giris yapilmamali, loginCount=${loginCount}`);
      assert.equal(orderGetCalls, 2, `Yenileme reddedildiginde tekrar istek atilmamali, calls=${orderGetCalls}`);
    },
  );
});

// g. Şifre değişince eski token kullanılmıyor.
await suite.test("g. Sifre degisince bellek veya D1'deki eski token kullanilmaz", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url, init) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        const pass = new URLSearchParams(String(init.body ?? "")).get("pass");
        return jsonResponse({
          success: true,
          data: [{ token: `tok-for-${pass}-${loginCount}`, expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      const ctx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-g",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const t1 = await mod.tsoftRestLogin(ctx, "pwd.example.test", "user_g", "old-pass");
      assert.equal(t1, "tok-for-old-pass-1");
      assert.equal(loginCount, 1);

      // Password changes while memory cache is warm
      const t2 = await mod.tsoftRestLogin(ctx, "pwd.example.test", "user_g", "new-pass");
      assert.equal(t2, "tok-for-new-pass-2");
      assert.equal(loginCount, 2);

      // Password changes again with cold memory cache (D1 has new-pass, caller sends third-pass)
      mod.clearTsoftRestTokenMemoryCache();
      const t3 = await mod.tsoftRestLogin(ctx, "pwd.example.test", "user_g", "third-pass");
      assert.equal(t3, "tok-for-third-pass-3");
      assert.equal(loginCount, 3);
    },
  );
});

// h. Aynı mağaza ve kullanıcıya sahip iki tenant birbirinin kaydını okumuyor.
await suite.test("h. Ayni magaza ve kullaniciya sahip iki tenant birbirinin kaydini okumaz", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        return jsonResponse({
          success: true,
          data: [{ token: `tok-tenant-${loginCount}`, expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      const ctxA = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-alpha",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const tokA = await mod.tsoftRestLogin(ctxA, "shared-shop.example.test", "same_user", "same_pass");
      assert.equal(tokA, "tok-tenant-1");
      assert.equal(loginCount, 1);

      // Tenant B with warm memory cache
      const ctxB = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-beta",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const tokB = await mod.tsoftRestLogin(ctxB, "shared-shop.example.test", "same_user", "same_pass");
      assert.equal(tokB, "tok-tenant-2");
      assert.equal(loginCount, 2, "Tenant B, Tenant A'nin bellek/D1 kaydini okumamali");

      // Clear memory and verify each tenant reads its own D1 row
      mod.clearTsoftRestTokenMemoryCache();
      const tokA2 = await mod.tsoftRestLogin(ctxA, "shared-shop.example.test", "same_user", "same_pass");
      const tokB2 = await mod.tsoftRestLogin(ctxB, "shared-shop.example.test", "same_user", "same_pass");
      assert.equal(tokA2, "tok-tenant-1");
      assert.equal(tokB2, "tok-tenant-2");
      assert.equal(loginCount, 2);
    },
  );
});

// i. Tablo yokken işlem çalışıyor.
await suite.test("i. tsoft_rest_tokens tablosu yokken islem durmaz, giris yapip devam eder", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  // Only apply migrations 0001..0012 (no tsoft_rest_tokens table!)
  const { d1 } = createRealD1({ maxMigration: 12 });
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        return jsonResponse({
          success: true,
          data: [{ token: "tok-no-table", expirationTime: formatTrLocalDateTime(baseNow + 15 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      const ctx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-notable",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const tok = await mod.tsoftRestLogin(ctx, "notable.example.test", "u_nt", "p_nt");
      assert.equal(tok, "tok-no-table");
      assert.equal(loginCount, 1);
    },
  );
});

// j. Veritabanında ve loglarda açık token/şifre yok.
await suite.test("j. Veritabaninda, loglarda ve hata mesajlarinda acik token/sifre/kullanici adi yoktur", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1, sqlite } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  const SECRET_USER = "SENSITIVE_USER_777";
  const SECRET_PASS = "SENSITIVE_PASS_999";
  const SECRET_TOKEN = "SENSITIVE_TOKEN_ABC123";

  const capturedLogs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args) => capturedLogs.push(args.map(String).join(" "));
  console.warn = (...args) => capturedLogs.push(args.map(String).join(" "));
  console.error = (...args) => capturedLogs.push(args.map(String).join(" "));

  try {
    await withOfflineFetch(
      async (url) => {
        if (url.includes("/rest1/auth/login/")) {
          if (url.includes("fail-auth")) {
            return jsonResponse(
              {
                success: false,
                data: [{ token: SECRET_TOKEN }],
                message: [
                  {
                    code: "AUI999",
                    text: [`Failed for ${SECRET_USER} pass=${SECRET_PASS} tok=${SECRET_TOKEN}`],
                  },
                ],
              },
              401,
            );
          }
          return jsonResponse({
            success: true,
            data: [{ token: SECRET_TOKEN, expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
          });
        }
        return undefined;
      },
      async () => {
        const ctx = mod.createTsoftRestTokenContext({
          db: d1,
          tenantId: "tenant-sec",
          encryptionKey: TEST_ENCRYPTION_KEY,
          now: () => baseNow,
        });
        const tok = await mod.tsoftRestLogin(ctx, "sec.example.test", SECRET_USER, SECRET_PASS);
        assert.equal(tok, SECRET_TOKEN);

        // Inspect all DB rows in plaintext
        const rows = sqlite.prepare("SELECT * FROM tsoft_rest_tokens").all();
        assert.equal(rows.length, 1);
        const serializedDb = JSON.stringify(rows);
        assert.ok(!serializedDb.includes(SECRET_TOKEN), "DB'de acik token bulunmamali");
        assert.ok(!serializedDb.includes(SECRET_PASS), "DB'de acik sifre bulunmamali");
        assert.ok(!serializedDb.includes(SECRET_USER), "DB'de acik kullanici adi bulunmamali");

        // Trigger auth error echoing secrets and verify redaction in thrown Error
        let errMessage = "";
        try {
          await mod.tsoftRestLogin(ctx, "fail-auth.example.test", SECRET_USER, SECRET_PASS, true);
        } catch (err) {
          errMessage = err instanceof Error ? err.message : String(err);
        }
        assert.ok(errMessage.length > 0, "Hatali giris hata firlatmali");
        assert.ok(!errMessage.includes(SECRET_USER), "Hata mesajinda kullanici adi olmamali");
        assert.ok(!errMessage.includes(SECRET_PASS), "Hata mesajinda sifre olmamali");
        assert.ok(!errMessage.includes(SECRET_TOKEN), "Hata mesajinda token olmamali");
      },
    );
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }

  const allLogs = capturedLogs.join("\n");
  assert.ok(!allLogs.includes(SECRET_TOKEN), "Loglarda acik token olmamali");
  assert.ok(!allLogs.includes(SECRET_PASS), "Loglarda acik sifre olmamali");
  assert.ok(!allLogs.includes(SECRET_USER), "Loglarda acik kullanici adi olmamali");
});

// k. Saat dilimsiz expirationTime Türkiye saati (+03:00) olarak okunuyor.
await suite.test("k. Saat dilimsiz expirationTime Turkiye saati (+03:00) olarak okunur ve 12h/24h sinirlarina uyar", () => {
  const nowMs = Date.parse("2026-12-30T10:00:00Z"); // 13:00:00 +03:00
  const expectedUtc = Date.parse("2026-12-30T23:00:00+03:00"); // 20:00:00Z

  assert.equal(
    mod.parseTsoftExpirationMs("2026-12-30 23:00:00", nowMs),
    expectedUtc,
    "YYYY-MM-DD HH:mm:ss Turkiye saati (+03:00) olarak okunmali",
  );
  assert.equal(
    mod.parseTsoftExpirationMs("30.12.2026 23:00:00", nowMs),
    expectedUtc,
    "DD.MM.YYYY HH:mm:ss Turkiye saati (+03:00) olarak okunmali",
  );
  assert.equal(
    mod.parseTsoftExpirationMs("unreadable-date", nowMs),
    nowMs + 12 * 60 * 60 * 1000,
    "Okunamayan tarih 12 saat kabul edilmeli",
  );
  assert.equal(
    mod.parseTsoftExpirationMs("2027-01-05 23:00:00", nowMs),
    nowMs + 24 * 60 * 60 * 1000,
    "24 saatten uzun sure en fazla 24 saat saklanmali",
  );
});

// --- Ek Regresyon Testleri (includeAll kısmi hata, bitişe yakın token, başarısız giriş beklemesi) ---

// 2a. includeAll: durum 10 success:false dönünce ana siparişler geliyor, failed yok, warning var.
await suite.test("2a. includeAll: durum 10 success:false donunce ana siparisler gelir, failed yok, warning Iade icerir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");

  await withOfflineFetch(
    async (url, init) => {
      const params = new URLSearchParams(String(init.body ?? ""));
      if (url.includes("/rest1/auth/login/")) {
        return jsonResponse({
          success: true,
          data: [{ token: "tok-inc-a", expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      if (url.includes("/rest1/order/get")) {
        const statusId = params.get("OrderStatusId") || "";
        if (statusId === "10") {
          return jsonResponse({ success: false, message: [{ text: "Status 10 error" }] }, 200);
        }
        if (statusId === "1" || statusId === "9") {
          return jsonResponse({ success: true, data: [] });
        }
        return jsonResponse({
          success: true,
          data: [
            {
              OrderCode: "TS-MAIN-1",
              OrderId: "1001",
              OrderStatusId: "3",
              OrderStatus: "Ürün Hazırlanıyor",
              OrderTotalPrice: "150",
              Currency: "TRY",
            },
          ],
        });
      }
      return undefined;
    },
    async () => {
      const ctx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-inc-a",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const ch = makeTsoftChannel("https://inc-a.example.test", "u_inc", "p_inc", "ch-inc-a");
      const res = await mod.fetchOrdersForChannel(ch, {
        includeAllStatuses: true,
        bypassCache: true,
        tokenCtx: ctx,
      });
      assert.equal(res.failed, undefined, "Ana sorgu basariliysa failed verilmemeli");
      assert.equal(res.orders.length, 1, "Ana siparisler donmeli");
      assert.equal(res.orders[0].rawOrderCode, "TS-MAIN-1");
      assert.ok(res.warning && res.warning.includes("İade"), `warning 'İade' icermeli: ${res.warning ?? ""}`);
    },
  );
});

// 2b. includeAll: durum 10 bağlantı hatası verince aynı sonuç.
await suite.test("2b. includeAll: durum 10 baglanti hatasi verince ana siparisler gelir, failed yok, warning Iade icerir", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");

  await withOfflineFetch(
    async (url, init) => {
      const params = new URLSearchParams(String(init.body ?? ""));
      if (url.includes("/rest1/auth/login/")) {
        return jsonResponse({
          success: true,
          data: [{ token: "tok-inc-b", expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      if (url.includes("/rest1/order/get")) {
        const statusId = params.get("OrderStatusId") || "";
        if (statusId === "10") {
          throw new Error("ECONNRESET simulated network failure");
        }
        if (statusId === "1" || statusId === "9") {
          return jsonResponse({ success: true, data: [] });
        }
        return jsonResponse({
          success: true,
          data: [
            {
              OrderCode: "TS-MAIN-2",
              OrderId: "1002",
              OrderStatusId: "3",
              OrderStatus: "Ürün Hazırlanıyor",
              OrderTotalPrice: "200",
              Currency: "TRY",
            },
          ],
        });
      }
      return undefined;
    },
    async () => {
      const ctx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-inc-b",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const ch = makeTsoftChannel("https://inc-b.example.test", "u_inc", "p_inc", "ch-inc-b");
      const res = await mod.fetchOrdersForChannel(ch, {
        includeAllStatuses: true,
        bypassCache: true,
        tokenCtx: ctx,
      });
      assert.equal(res.failed, undefined, "Durum 10 ag hatasinda failed verilmemeli");
      assert.equal(res.orders.length, 1, "Ana siparisler donmeli");
      assert.equal(res.orders[0].rawOrderCode, "TS-MAIN-2");
      assert.ok(res.warning && res.warning.includes("İade"), `warning 'İade' icermeli: ${res.warning ?? ""}`);
    },
  );
});

// 2c. includeAll: ana sorgu hata verince failed: true.
await suite.test("2c. includeAll: ana sorgu hata verince failed: true ve uyari doner", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");

  await withOfflineFetch(
    async (url, init) => {
      const params = new URLSearchParams(String(init.body ?? ""));
      if (url.includes("/rest1/auth/login/")) {
        return jsonResponse({
          success: true,
          data: [{ token: "tok-inc-c", expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      if (url.includes("/rest1/order/get")) {
        const statusId = params.get("OrderStatusId") || "";
        if (!statusId) {
          return jsonResponse({ success: false, message: [{ text: "Primary query failed" }] }, 500);
        }
        return jsonResponse({ success: true, data: [] });
      }
      return undefined;
    },
    async () => {
      const ctx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-inc-c",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      const ch = makeTsoftChannel("https://inc-c.example.test", "u_inc", "p_inc", "ch-inc-c");
      const res = await mod.fetchOrdersForChannel(ch, {
        includeAllStatuses: true,
        bypassCache: true,
        tokenCtx: ctx,
      });
      assert.equal(res.failed, true, "Ana sorgu hatasinda failed: true donmeli");
      assert.equal(res.orders.length, 0);
      assert.ok(Boolean(res.warning), "Ana sorgu hatasinda warning donmeli");
    },
  );
});

// 2d. T-Soft hep aynı, 5 dakikası kalan token'ı dönüyor: 1'er saniye arayla 20 istekte 1 giriş.
await suite.test("2d. Bitmesine 5 dk kalan ayni token dondugunde 1er saniye arayla 20 istekte 1 giris yapilir (bellek ve D1)", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  const fixedExpStr = formatTrLocalDateTime(baseNow + 5 * 60 * 1000);
  let loginCount = 0;

  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        return jsonResponse({
          success: true,
          data: [{ token: "tok-near-exp-same", expirationTime: fixedExpStr }],
        });
      }
      return undefined;
    },
    async () => {
      for (let i = 0; i < 20; i += 1) {
        // Test both memory hit (even i) and D1 hit (odd i, memory cleared)
        if (i % 2 === 1) {
          mod.clearTsoftRestTokenMemoryCache();
        }
        const ctx = mod.createTsoftRestTokenContext({
          db: d1,
          tenantId: "tenant-near-exp",
          encryptionKey: TEST_ENCRYPTION_KEY,
          now: () => baseNow + i * 1000,
        });
        const tok = await mod.tsoftRestLogin(ctx, "near-exp.example.test", "u_near", "p_near");
        assert.equal(tok, "tok-near-exp-same");
      }
      assert.equal(loginCount, 1, `20 istekte (1er saniye arayla) 1 giris bekleniyordu, ${loginCount} oldu`);

      // Verify genuinely expired token is NEVER used even if obtained < 60s ago
      const expiredCtx = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-near-exp",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow + 5 * 60 * 1000 + 1000,
      });
      await mod.tsoftRestLogin(expiredCtx, "near-exp.example.test", "u_near", "p_near");
      assert.equal(loginCount, 2, "Suresi gercekten dolmus token kullanilmamali");
    },
  );
});

// 2e. AUI002 ile reddedilen girişte 20 istekte 1 giriş; şifre değişince hemen yeni giriş.
await suite.test("2e. AUI002 reddi 5 dk boyunca ayni kimlikte tekrar giris denemez (20 istekte 1 giris); sifre degisince hemen dener", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url, init) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        const pass = new URLSearchParams(String(init.body ?? "")).get("pass");
        if (pass === "wrong-pass") {
          return jsonResponse(
            { success: false, message: [{ code: "AUI002", text: ["Invalid credentials"] }] },
            401,
          );
        }
        return jsonResponse({
          success: true,
          data: [{ token: "tok-good-pass", expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      let firstError = "";
      for (let i = 0; i < 20; i += 1) {
        const ctx = mod.createTsoftRestTokenContext({
          db: d1,
          tenantId: "tenant-backoff",
          encryptionKey: TEST_ENCRYPTION_KEY,
          now: () => baseNow + i * 1000,
        });
        let msg = "";
        try {
          await mod.tsoftRestLogin(ctx, "backoff.example.test", "u_bo", "wrong-pass");
        } catch (err) {
          msg = err instanceof Error ? err.message : String(err);
        }
        assert.ok(msg.includes("AUI002"), `AUI002 hatasi bekleniyordu: ${msg}`);
        if (i === 0) firstError = msg;
        else assert.equal(msg, firstError, "Bekleme suresince ayni hata mesaji donmeli");
      }
      assert.equal(loginCount, 1, `AUI002 sonrasi 20 istekte 1 giris bekleniyordu, ${loginCount} oldu`);

      // Password changes -> immediate new login attempt succeeds
      const ctxNewPass = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-backoff",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow + 25 * 1000,
      });
      const tok = await mod.tsoftRestLogin(ctxNewPass, "backoff.example.test", "u_bo", "correct-pass");
      assert.equal(tok, "tok-good-pass");
      assert.equal(loginCount, 2, "Sifre degisince hemen yeni giris yapilmali");
    },
  );
});

// 2f. HTTP 500 sonrası sonraki istek yeniden giriş deniyor (ve forceLogin beklemeye takılmaz).
await suite.test("2f. HTTP 500 sonrasi bekleme baslamaz, sonraki istek hemen yeniden giris dener", async () => {
  mod.clearTsoftRestTokenMemoryCache();
  const { d1 } = createRealD1();
  const baseNow = Date.parse("2026-12-30T10:00:00Z");
  let loginCount = 0;

  await withOfflineFetch(
    async (url) => {
      if (url.includes("/rest1/auth/login/")) {
        loginCount += 1;
        if (loginCount === 1) {
          return jsonResponse({ success: false, message: [{ text: "Internal Server Error" }] }, 500);
        }
        return jsonResponse({
          success: true,
          data: [{ token: "tok-after-500", expirationTime: formatTrLocalDateTime(baseNow + 20 * 3600 * 1000) }],
        });
      }
      return undefined;
    },
    async () => {
      const ctx1 = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-500",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow,
      });
      await assert.rejects(() => mod.tsoftRestLogin(ctx1, "err500.example.test", "u_500", "p_500"));
      assert.equal(loginCount, 1);

      const ctx2 = mod.createTsoftRestTokenContext({
        db: d1,
        tenantId: "tenant-500",
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => baseNow + 1000,
      });
      const tok = await mod.tsoftRestLogin(ctx2, "err500.example.test", "u_500", "p_500");
      assert.equal(tok, "tok-after-500");
      assert.equal(loginCount, 2, "HTTP 500 sonrasi hemen yeniden giris denenmeli");
    },
  );
});

suite.finish();
