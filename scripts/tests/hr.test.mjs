/**
 * HR (İnsan Kaynakları) Hub & API Gateway Regression Suite (npm.cmd run test:hr)
 *
 * Tests real workers/hr-hub Hono routes, real workers/api-gateway RBAC proxy,
 * real AES-256-GCM encryption & HMAC blind index, and real SQLite D1 migrations (0001..0011).
 * Uses 100% synthetic test data (KVKK compliant).
 */
import assert from "node:assert/strict";
import path from "node:path";
import { bundleTsModules, createRealD1, createSuite, repoRoot } from "./_helpers.mjs";

const mod = await bundleTsModules(`
export { default as gateway } from ${JSON.stringify(path.join(repoRoot, "workers/api-gateway/src/index.ts"))};
export { default as hrHubApp } from ${JSON.stringify(path.join(repoRoot, "workers/hr-hub/src/index.ts"))};
export { resetHrSchemaCacheForTests } from ${JSON.stringify(path.join(repoRoot, "workers/hr-hub/src/schema.ts"))};
export { signJwtHs256, sha256Hex } from ${JSON.stringify(path.join(repoRoot, "packages/core-security/src/index.ts"))};
export {
  isValidTurkishIdentityNumber,
  maskTurkishIdentityNumber,
  isValidIsoCalendarDate,
  CreateHrEmployeeInputSchema,
} from ${JSON.stringify(path.join(repoRoot, "packages/shared-contracts/src/hr.ts"))};
`);

const SUITE = createSuite("INSAN KAYNAKLARI (HR HUB) REGRESYON TESTLERI");
const ENC_KEY = Buffer.alloc(32, 11).toString("base64url");
const JWT_SECRET = "test-hr-jwt-secret-key-32-chars-min";
const INTERNAL_ORIGIN = "https://hr-hub.internal";

// Synthetic mathematically valid 11-digit T.C. Kimlik No generator (never real customer data)
function makeSyntheticTc(firstNine) {
  const d = Array.from(firstNine, (c) => Number(c));
  const odd = d[0] + d[2] + d[4] + d[6] + d[8];
  const even = d[1] + d[3] + d[5] + d[7];
  const d10 = (((odd * 7 - even) % 10) + 10) % 10;
  const d11 = (d.reduce((a, b) => a + b, 0) + d10) % 10;
  return `${firstNine}${d10}${d11}`;
}

const TC_SYN_1 = makeSyntheticTc("100000001");
const TC_SYN_2 = makeSyntheticTc("200000002");

async function callHrHub(d1, { method = "GET", pathAndQuery, tenantId = "tenant-hr-a", actor = "ik_uzmani", role = "staff", body, internalGateway = "omni-api-gateway" }) {
  const headers = {
    ...(internalGateway ? { "x-internal-gateway": internalGateway } : {}),
    ...(tenantId ? { "x-internal-tenant-id": tenantId } : {}),
    "x-internal-actor": actor,
    "x-internal-role": role,
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const req = new Request(`${INTERNAL_ORIGIN}${pathAndQuery}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await mod.hrHubApp.fetch(req, {
    DB: d1,
    ENCRYPTION_KEY: ENC_KEY,
    ENVIRONMENT: "test",
  });
  const json = await res.json();
  return { status: res.status, json, headers: res.headers };
}

function seedTenant(sqlite, tenantId, code) {
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO tenants (id, code, display_name, status)
       VALUES (?, ?, ?, 'active')`,
    )
    .run(tenantId, code, `Test Firma ${code}`);
}

// 1. T.C. Kimlik No algorithm, date & kuruş validation
await SUITE.test("01. T.C. Kimlik No algoritmasi, tarih kurallari ve kurus hassasiyeti dogrulanir", () => {
  assert.equal(mod.isValidTurkishIdentityNumber(TC_SYN_1), true);
  assert.equal(mod.isValidTurkishIdentityNumber("01234567890"), false, "Ilk hane 0 olamaz");
  assert.equal(mod.isValidTurkishIdentityNumber("1234567890"), false, "10 haneli reddedilmeli");
  assert.equal(mod.isValidTurkishIdentityNumber(`${TC_SYN_1.slice(0, 10)}${(Number(TC_SYN_1[10]) + 1) % 10}`), false, "11. hane hatali reddedilmeli");
  assert.equal(mod.maskTurkishIdentityNumber(TC_SYN_1), `${TC_SYN_1.slice(0, 2)}*******${TC_SYN_1.slice(-2)}`);

  assert.equal(mod.isValidIsoCalendarDate("2026-02-30"), false, "Gecersiz takvim tarihi reddedilmeli");
  assert.equal(mod.isValidIsoCalendarDate("1992-05-14"), true);

  // Termination before hire date must fail
  const badTerm = mod.CreateHrEmployeeInputSchema.safeParse({
    fullName: "Test Personel",
    tcNo: TC_SYN_1,
    birthDate: "1992-05-14",
    hireDate: "2024-03-01",
    terminationDate: "2024-02-15",
    salaryMinor: 3500000,
    salaryType: "net",
  });
  assert.equal(badTerm.success, false, "Isten cikis ise giristen once olamaz");

  // Float salary must fail (Rule 8)
  const floatSalary = mod.CreateHrEmployeeInputSchema.safeParse({
    fullName: "Test Personel",
    tcNo: TC_SYN_1,
    birthDate: "1992-05-14",
    hireDate: "2024-03-01",
    salaryMinor: 35000.5,
    salaryType: "gross",
  });
  assert.equal(floatSalary.success, false, "Float ucret reddedilmeli, tam sayi kurus zorunlu");
});

// 2. AES-256-GCM encryption at rest + masked list (KVKK) + click-to-reveal scopes
await SUITE.test("02. Personel kaydi veritabaninda sifreli saklanir; listede TCKN ve ucret maskeli gelir, tiklayinca tekil cozulur", async () => {
  mod.resetHrSchemaCacheForTests();
  const { d1, sqlite } = createRealD1();
  seedTenant(sqlite, "tenant-hr-a", "firma-a");

  const createRes = await callHrHub(d1, {
    method: "POST",
    pathAndQuery: "/internal/employees",
    tenantId: "tenant-hr-a",
    body: {
      fullName: "Sentetik Personel Bir",
      tcNo: TC_SYN_1,
      birthDate: "1993-04-12",
      hireDate: "2023-06-01",
      terminationDate: null,
      salaryMinor: 4250050, // 42.500,50 TRY
      salaryType: "net",
      currency: "TRY",
      idempotencyKey: "idem_hr_create_001",
    },
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.json.ok, true);
  assert.equal(createRes.json.data.salaryMasked, true);
  assert.equal("salaryMinor" in createRes.json.data, false, "Create yanitinda acik ucret donmemeli");
  assert.equal("tcNo" in createRes.json.data, false, "Create yanitinda acik TCKN donmemeli");

  const empId = createRes.json.data.id;

  // Verify raw SQLite database NEVER stores plaintext TCKN or plaintext salary
  const rawRow = sqlite.prepare("SELECT * FROM hr_employees WHERE id = ?").get(empId);
  assert.ok(rawRow);
  assert.equal(rawRow.tc_no_encrypted.includes(TC_SYN_1), false, "TCKN veritabaninda acik saklanmamali");
  assert.equal(rawRow.salary_minor_encrypted.includes("4250050"), false, "Ucret veritabaninda acik saklanmamali");
  assert.equal(rawRow.tc_no_masked, mod.maskTurkishIdentityNumber(TC_SYN_1));

  // List returns masked TCKN & masked salary (never plaintext)
  const listRes = await callHrHub(d1, { pathAndQuery: "/internal/employees", tenantId: "tenant-hr-a" });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.data.employees.length, 1);
  const listed = listRes.json.data.employees[0];
  assert.equal(listed.salaryMasked, true);
  assert.equal("salaryMinor" in listed, false, "Liste yanitinda acik ucret donmemeli");
  assert.equal("tcNo" in listed, false, "Liste yanitinda acik TCKN donmemeli");
  assert.equal(listed.salaryType, "net");

  // Click-to-reveal salary ONLY (scope=salary must NOT leak tcNo)
  const revealSalary = await callHrHub(d1, {
    pathAndQuery: `/internal/employees/${empId}/reveal?scope=salary`,
    tenantId: "tenant-hr-a",
  });
  assert.equal(revealSalary.status, 200);
  assert.equal(revealSalary.json.data.salaryMinor, 4250050);
  assert.equal(revealSalary.json.data.tcNo, undefined, "scope=salary TCKN donmemeli");

  // Click-to-reveal TCKN ONLY (scope=tc must NOT leak salaryMinor)
  const revealTc = await callHrHub(d1, {
    pathAndQuery: `/internal/employees/${empId}/reveal?scope=tc`,
    tenantId: "tenant-hr-a",
  });
  assert.equal(revealTc.status, 200);
  assert.equal(revealTc.json.data.tcNo, TC_SYN_1);
  assert.equal(revealTc.json.data.salaryMinor, undefined, "scope=tc ucret donmemeli");
});

// 3. Idempotency, duplicate TCKN protection, optimistic concurrency (409), and cross-tenant isolation
await SUITE.test("03. Idempotency, mukerrer TCKN, eszamanli guncelleme (409) ve firma izolasyonu korunur", async () => {
  mod.resetHrSchemaCacheForTests();
  const { d1, sqlite } = createRealD1();
  seedTenant(sqlite, "tenant-hr-a", "firma-a");
  seedTenant(sqlite, "tenant-hr-b", "firma-b");

  const basePayload = {
    fullName: "Sentetik Personel Iki",
    tcNo: TC_SYN_1,
    birthDate: "1990-01-10",
    hireDate: "2022-09-01",
    terminationDate: null,
    salaryMinor: 5000000,
    salaryType: "gross",
    currency: "TRY",
    idempotencyKey: "idem_hr_dup_001",
  };

  const first = await callHrHub(d1, { method: "POST", pathAndQuery: "/internal/employees", tenantId: "tenant-hr-a", body: basePayload });
  assert.equal(first.status, 201);

  // Resending same idempotencyKey returns 200 with same employee ID (no duplicate row)
  const retry = await callHrHub(d1, { method: "POST", pathAndQuery: "/internal/employees", tenantId: "tenant-hr-a", body: basePayload });
  assert.equal(retry.status, 200);
  assert.equal(retry.json.data.id, first.json.data.id);

  // Different idempotencyKey with same TCKN in same tenant -> 409 Conflict
  const dupTc = await callHrHub(d1, {
    method: "POST",
    pathAndQuery: "/internal/employees",
    tenantId: "tenant-hr-a",
    body: { ...basePayload, idempotencyKey: "idem_hr_dup_002" },
  });
  assert.equal(dupTc.status, 409);

  // Same TCKN in a DIFFERENT tenant -> allowed & strictly isolated
  const otherTenantCreate = await callHrHub(d1, {
    method: "POST",
    pathAndQuery: "/internal/employees",
    tenantId: "tenant-hr-b",
    body: { ...basePayload, idempotencyKey: "idem_hr_tenant_b" },
  });
  assert.equal(otherTenantCreate.status, 201);

  // Tenant B CANNOT reveal, update, or delete Tenant A's employee
  const empAId = first.json.data.id;
  const crossReveal = await callHrHub(d1, { pathAndQuery: `/internal/employees/${empAId}/reveal?scope=all`, tenantId: "tenant-hr-b" });
  assert.equal(crossReveal.status, 404);
  const crossDelete = await callHrHub(d1, { method: "DELETE", pathAndQuery: `/internal/employees/${empAId}`, tenantId: "tenant-hr-b" });
  assert.equal(crossDelete.status, 404);

  // Optimistic concurrency conflict (stale expectedUpdatedAt -> 409)
  const stalePatch = await callHrHub(d1, {
    method: "PATCH",
    pathAndQuery: `/internal/employees/${empAId}`,
    tenantId: "tenant-hr-a",
    body: {
      fullName: "Guncel Ad",
      tcNo: TC_SYN_2,
      birthDate: "1990-01-10",
      hireDate: "2022-09-01",
      terminationDate: "2026-12-01",
      salaryMinor: 5500000,
      salaryType: "gross",
      currency: "TRY",
      expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    },
  });
  assert.equal(stalePatch.status, 409);

  // Direct internal call without gateway header -> 403
  const unauth = await callHrHub(d1, { pathAndQuery: "/internal/employees", tenantId: "tenant-hr-a", internalGateway: "" });
  assert.equal(unauth.status, 403);
});

// 4. API Gateway RBAC & Service Binding isolation for /api/v1/hr/*
await SUITE.test("04. API Gateway yalnizca hr yetkili oturuma izin verir; yetkisiz personele 403 doner", async () => {
  mod.resetHrSchemaCacheForTests();
  const { d1, sqlite } = createRealD1();
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO tenants (id, code, display_name, status, enabled_modules_json)
       VALUES ('tenant-hr-gw', 'firma-gw', 'Test Firma GW', 'active', '["overview","hr","users","settings"]')`,
    )
    .run();

  const makeToken = async (userId, departments) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const token = await mod.signJwtHs256(
      {
        sub: userId,
        tenantId: "tenant-hr-gw",
        username: userId,
        fullName: "Test Kullanici",
        role: "staff",
        departments,
        iat: nowSec,
        exp: nowSec + 3600,
      },
      JWT_SECRET,
    );
    const tokenHash = await mod.sha256Hex(token);
    sqlite
      .prepare(
        `INSERT INTO users (id, tenant_id, username, full_name, email, password_hash, password_salt, role, is_active)
         VALUES (?, 'tenant-hr-gw', ?, 'Test Kullanici', ?, 'h', 's', 'staff', 1)`,
      )
      .run(userId, userId, `${userId}@test.local`);
    sqlite
      .prepare(
        `INSERT INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at)
         VALUES (?, 'tenant-hr-gw', ?, ?, ?)`,
      )
      .run(`sess_${userId}`, userId, tokenHash, new Date(Date.now() + 3600_000).toISOString());
    for (const dept of departments) {
      sqlite
        .prepare(
          `INSERT INTO user_department_permissions (tenant_id, user_id, department_code)
           VALUES ('tenant-hr-gw', ?, ?)`,
        )
        .run(userId, dept);
    }
    return token;
  };

  const tokenNoHr = await makeToken("usr_orders_only", ["orders", "warehouse"]);
  const tokenWithHr = await makeToken("usr_hr_staff", ["hr"]);

  const hrFetcher = {
    fetch: (url, init) =>
      mod.hrHubApp.fetch(new Request(url, init), {
        DB: d1,
        ENCRYPTION_KEY: ENC_KEY,
        ENVIRONMENT: "test",
      }),
  };

  // Staff WITHOUT 'hr' department -> 403 Forbidden
  const deniedRes = await mod.gateway.fetch(
    new Request("https://gateway.local/api/v1/hr/employees", {
      headers: { authorization: `Bearer ${tokenNoHr}` },
    }),
    { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, HR_HUB: hrFetcher },
  );
  assert.equal(deniedRes.status, 403);

  // Staff WITH 'hr' department -> 200 OK via HR_HUB Service Binding
  const allowedRes = await mod.gateway.fetch(
    new Request("https://gateway.local/api/v1/hr/employees", {
      headers: { authorization: `Bearer ${tokenWithHr}` },
    }),
    { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1, HR_HUB: hrFetcher },
  );
  assert.equal(allowedRes.status, 200);
  const allowedJson = await allowedRes.json();
  assert.equal(allowedJson.ok, true);
  assert.deepEqual(allowedJson.data.employees, []);

  // Missing HR_HUB binding -> 503 HR_HUB_UNBOUND (never fakes success)
  const unboundRes = await mod.gateway.fetch(
    new Request("https://gateway.local/api/v1/hr/employees", {
      headers: { authorization: `Bearer ${tokenWithHr}` },
    }),
    { ENVIRONMENT: "test", JWT_SECRET, ENCRYPTION_KEY: ENC_KEY, DB: d1 },
  );
  assert.equal(unboundRes.status, 503);
});

SUITE.finish();
