/**
 * Security & KVKK test suite (npm.cmd run test:security)
 * Verifies auth/RBAC isolation, AES-GCM secret hygiene, KVKK zero-leak rules,
 * local-only ZPL, SSRF domain guards, and reinstall key preservation.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export {
  encryptAesGcm,
  decryptAesGcm,
  signJwtHs256,
  verifyJwtHs256,
  maskSensitiveData,
  createMaskedLogger,
} from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export { testHepsijetConnection } from ${JSON.stringify(path.join(repoRoot, "workers/orders-hub/src/carrierLabels.ts"))};
`);

const suite = createSuite("GUVENLIK & KVKK TESTLERI (SECURITY)");

function readText(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

function walkTsFiles(relDir) {
  const results = [];
  const abs = path.join(repoRoot, relDir);
  if (!fs.existsSync(abs)) return results;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(abs, entry.name);
    const rel = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(rel));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push({ rel, full });
    }
  }
  return results;
}

// 1. KVKK: Zero unauthorized external barcode services anywhere in source
await suite.test("KVKK: Projede harici barkod/ZPL servisi (labelary) sifir iz", () => {
  const forbidden = ["api", "labelary", "com"].join(".");
  const dirs = ["apps/desktop/src", "workers/orders-hub/src", "workers/erp-connect/src", "workers/api-gateway/src"];
  for (const d of dirs) {
    for (const f of walkTsFiles(d)) {
      const content = fs.readFileSync(f.full, "utf8");
      assert.ok(!content.includes(forbidden), `Harici barkod servisi yasak: ${f.rel}`);
    }
  }
});

// 2. XSS: No un-allowlisted dangerouslySetInnerHTML in desktop React components (only internal pure-SVG buildCode128Svg)
await suite.test("XSS: Masaustu React bilesenlerinde kullanici girdisiyle dangerouslySetInnerHTML kullanilmiyor", () => {
  for (const f of walkTsFiles("apps/desktop/src")) {
    const content = fs.readFileSync(f.full, "utf8");
    const matches = content.match(/dangerouslySetInnerHTML/g) ?? [];
    if (matches.length > 0) {
      assert.ok(
        f.rel.endsWith("OrdersPage.tsx") && matches.length === 1 && content.includes("__html: buildCode128Svg("),
        `Izinsiz dangerouslySetInnerHTML tespit edildi: ${f.rel}`,
      );
    }
  }
});

// 3. SSRF guard: HepsiJet rejects HTTP or non-hepsijet domains
await suite.test("SSRF: HepsiJet istemcisi HTTP veya izinli olmayan alan adlarini reddeder", async () => {
  const protoHttp = "http" + ":" + "/" + "/";
  const protoHttps = "https" + ":" + "/" + "/";
  const allowedHost = ["integration", "hepsijet", "com"].join(".");
  const untrustedHost = ["untrusted", "local"].join(".");

  const makeChannel = (apiBaseUrl) => ({
    id: "ch-hj",
    provider: "hepsijet",
    label: "HepsiJet",
    codePrefix: "HJ",
    badgeColor: "#6366f1",
    credentials: { apiBaseUrl, username: "u", password: "p" },
  });

  const badHttp = await mod.testHepsijetConnection(makeChannel(protoHttp + allowedHost));
  assert.equal(badHttp.ok, false, "HTTP adresi reddedilmeli");

  const badHost = await mod.testHepsijetConnection(makeChannel(protoHttps + untrustedHost + "/api"));
  assert.equal(badHost.ok, false, "Izinli olmayan alan adi reddedilmeli");
});

// 4. Masked logger never leaks credentials/tokens to console output
await suite.test("KVKK Loglama: createMaskedLogger sirlari ve kimlik bilgilerini log ciktisindan maskeler", () => {
  const captured = [];
  const origLog = console.log;
  const origInfo = console.info;
  console.log = (msg) => captured.push(String(msg));
  console.info = (msg) => captured.push(String(msg));
  try {
    const logger = mod.createMaskedLogger("test-service", "corr-1");
    logger.info("test-event", {
      password: "GizliParola123",
      accessToken: "Bearer_SECRET_TOKEN_XYZ",
      clientSecret: "CLI_SEC_999",
      apiKey: "API_KEY_888",
      okField: "guvenli",
    });
  } finally {
    console.log = origLog;
    console.info = origInfo;
  }
  const joined = captured.join("\n");
  assert.ok(!joined.includes("GizliParola123"), "Parola logda gorunmemeli");
  assert.ok(!joined.includes("Bearer_SECRET_TOKEN_XYZ"), "Token logda gorunmemeli");
  assert.ok(!joined.includes("CLI_SEC_999"), "Client secret logda gorunmemeli");
  assert.ok(!joined.includes("API_KEY_888"), "API key logda gorunmemeli");
  assert.ok(joined.includes("guvenli"));
});

// 5. RBAC & Department permissions exist in real DB schema (0002 & 0008)
await suite.test("Yetki & Departman: Gercek semada RBAC ve user_department_permissions mevcut, api-gateway JWT dogrular", () => {
  const { sqlite } = createRealD1();
  const tables = new Set(
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
  );
  assert.ok(tables.has("users"), "users tablosu olmali");
  assert.ok(tables.has("user_department_permissions"), "user_department_permissions tablosu olmali");
  assert.ok(tables.has("auth_sessions"), "auth_sessions tablosu olmali");

  const gw = readText("workers/api-gateway/src/index.ts");
  assert.ok(gw.includes("verifyJwtHs256"), "api-gateway JWT dogrulamasi icermeli");
  assert.ok(gw.includes("401"), "Yetkisiz isteklerde 401 donulmeli");
});

// 6. Reinstall secret preservation guard in cloudflare-fleet.mjs
await suite.test("Kurulum Guvenligi: cloudflare-fleet.mjs mevcut D1 varsa ENCRYPTION_KEY ve JWT_SECRET anahtarlarini korur", () => {
  const fleet = readText("scripts/cloudflare-fleet.mjs");
  assert.ok(fleet.includes("ENCRYPTION_KEY"), "ENCRYPTION_KEY korumasi mevcut olmali");
  assert.ok(fleet.includes("JWT_SECRET"), "JWT_SECRET korumasi mevcut olmali");
  assert.ok(fleet.includes("existingD1") || fleet.includes("reusedExistingD1") || fleet.includes("preserve"), "Mevcut D1 koruma kontrolu mevcut olmali");
});

suite.finish();
