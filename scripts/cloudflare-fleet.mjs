import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const TARGETS_PATH = path.join(__dirname, "deploy-targets.local.json");
const MIGRATIONS_DIR = path.join(ROOT_DIR, "packages", "core-db", "migrations");
const TMP_CONFIG_NAME = "wrangler.deploy.tmp.toml";
const TMP_SQL_NAME = "admin-seed.tmp.sql";

const ALL_DEPARTMENTS = [
  "overview",
  "connect",
  "channels",
  "orders",
  "products",
  "warehouse",
  "accounting",
  "hr",
  "users",
  "settings",
];

function discoverWorkers() {
  const workersRoot = path.join(ROOT_DIR, "workers");
  if (!fs.existsSync(workersRoot)) return [];
  const entries = fs.readdirSync(workersRoot, { withFileTypes: true });
  const list = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(workersRoot, entry.name);
    const tomlPath = path.join(dir, "wrangler.toml");
    if (!fs.existsSync(tomlPath)) continue;
    const raw = fs.readFileSync(tomlPath, "utf8");
    const nameMatch = raw.match(/^\s*name\s*=\s*"([^"]+)"/m);
    const name = nameMatch ? nameMatch[1].trim() : `omni-commerce-${entry.name}`;
    const needsEncryptionKey = /ENCRYPTION_KEY/.test(raw);
    const needsJwtSecret = /JWT_SECRET/.test(raw);
    const serviceDeps = Array.from(raw.matchAll(/^\s*service\s*=\s*"([^"]+)"/gm), (m) => m[1].trim());
    list.push({ key: entry.name, dir, name, needsEncryptionKey, needsJwtSecret, serviceDeps });
  }
  // Topological deploy order:
  // 1) Base workers with no service bindings (e.g. erp-connect, hr-hub, orders-hub)
  // 2) Dependent sub-workers (e.g. warehouse-hub -> orders-hub)
  // 3) api-gateway ALWAYS deploys last (Service Bindings depend on all sub-workers)
  list.sort((a, b) => {
    if (a.key === "api-gateway" && b.key !== "api-gateway") return 1;
    if (b.key === "api-gateway" && a.key !== "api-gateway") return -1;
    if (a.serviceDeps.includes(b.name) && !b.serviceDeps.includes(a.name)) return 1;
    if (b.serviceDeps.includes(a.name) && !a.serviceDeps.includes(b.name)) return -1;
    if (a.serviceDeps.length !== b.serviceDeps.length) return a.serviceDeps.length - b.serviceDeps.length;
    return a.key.localeCompare(b.key);
  });
  return list;
}

function discoverMigrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

const WORKERS = discoverWorkers();
const MIGRATIONS = discoverMigrations();

function getGatewayWorkerDir() {
  const gw = WORKERS.find((w) => w.key === "api-gateway") || WORKERS[0];
  if (!gw) {
    throw new Error("workers/ klasorunde hicbir Worker bulunamadi.");
  }
  return gw.dir;
}

function randomBase64Url(bytes) {
  return crypto
    .randomBytes(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function toHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function escapeSql(value) {
  return String(value).replace(/'/g, "''");
}

async function hashPasswordPbkdf2(password) {
  const saltBytes = crypto.webcrypto.getRandomValues(new Uint8Array(16));
  const saltHex = toHex(saltBytes);
  const encoder = new TextEncoder();
  const baseKey = await crypto.webcrypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derivedBits = await crypto.webcrypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations: 100_000, hash: "SHA-256" },
    baseKey,
    256,
  );
  return { hashHex: toHex(new Uint8Array(derivedBits)), saltHex };
}

function slugifyId(raw) {
  const trMap = {
    ç: "c", Ç: "c", ğ: "g", Ğ: "g", ı: "i", İ: "i", I: "i",
    ö: "o", Ö: "o", ş: "s", Ş: "s", ü: "u", Ü: "u",
  };
  return String(raw || "")
    .trim()
    .replace(/[çÇğĞıİIöÖşŞüÜ]/g, (ch) => trMap[ch] || ch)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || `target-${Date.now()}`;
}

function loadTargetsFile() {
  if (!fs.existsSync(TARGETS_PATH)) {
    return { targets: [] };
  }
  const raw = fs.readFileSync(TARGETS_PATH, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.targets)) {
    throw new Error("scripts/deploy-targets.local.json formati gecersiz ('targets' dizisi bekleniyor).");
  }
  return parsed;
}

function saveTargetsFile(data) {
  fs.writeFileSync(TARGETS_PATH, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function askQuestion(rl, promptText, defaultVal = "") {
  return new Promise((resolve) => {
    const suffix = defaultVal ? ` [${defaultVal}]` : "";
    rl.question(`${promptText}${suffix}: `, (answer) => {
      const trimmed = answer.trim();
      resolve(trimmed || defaultVal);
    });
  });
}

async function cfApi(apiToken, method, apiPath, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.success === false) {
    const errText =
      json?.errors?.map((e) => `${e.code ?? ""} ${e.message ?? ""}`.trim()).join("; ") ||
      `HTTP ${res.status}`;
    throw new Error(`Cloudflare API hatasi (${method} ${apiPath}): ${errText}`);
  }
  return json.result;
}

function buildTempWranglerToml(baseTomlPath, databaseName, databaseId, preserveEnvironment = false) {
  let content = fs.readFileSync(baseTomlPath, "utf8");
  content = content.replace(/database_name\s*=\s*"[^"]*"/g, `database_name = "${databaseName}"`);
  content = content.replace(/database_id\s*=\s*"[^"]*"/g, `database_id = "${databaseId}"`);
  if (!preserveEnvironment) {
    content = content.replace(/ENVIRONMENT\s*=\s*"development"/g, 'ENVIRONMENT = "production"');
  }
  return content;
}

function quoteWinArg(arg) {
  const str = String(arg);
  if (str === "" || /[\s"&|<>^()]/.test(str)) {
    return `"${str.replace(/"/g, '\\"')}"`;
  }
  return str;
}

function runCommand(cmd, args, opts = {}) {
  const isWin = process.platform === "win32";
  const actualCmd = isWin && (cmd === "npx" || cmd === "npm") ? `${cmd}.cmd` : cmd;
  const stdio = opts.capture
    ? ["pipe", "pipe", "pipe"]
    : [opts.input !== undefined ? "pipe" : "inherit", "inherit", "inherit"];
  const commonOpts = {
    cwd: opts.cwd || ROOT_DIR,
    env: opts.env || process.env,
    input: opts.input,
    stdio,
    encoding: "utf8",
  };
  const res = isWin
    ? spawnSync([actualCmd, ...args.map(quoteWinArg)].join(" "), [], { ...commonOpts, shell: true })
    : spawnSync(actualCmd, args, { ...commonOpts, shell: false });
  if (res.error) {
    throw res.error;
  }
  return res;
}

function ensureWorkerDeps(workerDir) {
  if (!fs.existsSync(path.join(workerDir, "node_modules"))) {
    console.log(`  -> Bagimliliklar yukleniyor (${path.basename(workerDir)})...`);
    const inst = runCommand("npm", ["install"], { cwd: workerDir });
    if (inst.status !== 0) {
      throw new Error(`${path.basename(workerDir)} npm install basarisiz oldu.`);
    }
  }
}

function buildTargetEnv(target) {
  const env = { ...process.env };
  if (target.useDefaultWranglerLogin) {
    delete env.CLOUDFLARE_API_TOKEN;
    delete env.CLOUDFLARE_ACCOUNT_ID;
  } else {
    env.CLOUDFLARE_ACCOUNT_ID = String(target.accountId || "").trim();
    env.CLOUDFLARE_API_TOKEN = String(target.apiToken || "").trim();
  }
  return env;
}

function withTempWranglerConfig(workerDir, target, fn) {
  const dbName = target.databaseName || "omni-commerce-core";
  const dbId = String(target.databaseId || "").trim();
  if (!dbId) {
    throw new Error(`'${target.label}' hedefinde databaseId bos.`);
  }
  const preserveEnv = Boolean(target.preserveEnvironment || target.useDefaultWranglerLogin);
  const baseToml = path.join(workerDir, "wrangler.toml");
  const tmpToml = path.join(workerDir, TMP_CONFIG_NAME);
  try {
    const tmpContent = buildTempWranglerToml(baseToml, dbName, dbId, preserveEnv);
    fs.writeFileSync(tmpToml, tmpContent, "utf8");
    return fn({ dbName, dbId, env: buildTargetEnv(target), tmpConfigName: TMP_CONFIG_NAME });
  } finally {
    if (fs.existsSync(tmpToml)) {
      fs.unlinkSync(tmpToml);
    }
  }
}

function hasExistingTenantsTable(target) {
  const gwDir = getGatewayWorkerDir();
  ensureWorkerDeps(gwDir);
  return withTempWranglerConfig(gwDir, target, ({ dbName, env, tmpConfigName }) => {
    const res = runCommand(
      "npx",
      [
        "wrangler",
        "d1",
        "execute",
        dbName,
        "--remote",
        "--yes",
        "--json",
        "--command",
        "SELECT name FROM sqlite_master WHERE type='table' AND name='tenants';",
        "--config",
        tmpConfigName,
      ],
      { cwd: gwDir, env, capture: true },
    );
    if (res.status !== 0) return false;
    try {
      const parsed = JSON.parse(res.stdout || "[]");
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      const rows = Array.isArray(first?.results) ? first.results : [];
      return rows.some((r) => String(r?.name || "") === "tenants");
    } catch {
      return false;
    }
  });
}

function applyPendingMigrationsForTarget(target, opts = {}) {
  if (MIGRATIONS.length === 0) return false;
  const applied = new Set(Array.isArray(target.appliedMigrations) ? target.appliedMigrations : []);
  const pending = MIGRATIONS.filter((file) => !applied.has(file));
  if (pending.length === 0) {
    console.log(`  -> D1 migration'lar guncel (${applied.size}/${MIGRATIONS.length}).`);
    return false;
  }

  if (opts.checkExistingSchema && applied.size === 0) {
    const alreadyInitialized = hasExistingTenantsTable(target);
    if (alreadyInitialized) {
      console.log(`  -> Mevcut D1 veritabaninda tablolar zaten kurulu tespit edildi (${MIGRATIONS.length} mevcut migration kayda aliniyor).`);
      target.appliedMigrations = [...MIGRATIONS];
      return true;
    }
  }

  const gwDir = getGatewayWorkerDir();
  ensureWorkerDeps(gwDir);
  let changed = false;

  withTempWranglerConfig(gwDir, target, ({ dbName, env, tmpConfigName }) => {
    for (const file of pending) {
      const sqlPath = path.join(MIGRATIONS_DIR, file);
      console.log(`  -> D1 migration uygulaniyor: ${file}...`);
      const res = runCommand(
        "npx",
        [
          "wrangler",
          "d1",
          "execute",
          dbName,
          "--remote",
          "--yes",
          "--file",
          sqlPath,
          "--config",
          tmpConfigName,
        ],
        { cwd: gwDir, env },
      );
      if (res.status !== 0) {
        target.appliedMigrations = Array.from(applied);
        throw new Error(`D1 migration basarisiz oldu: ${file} (exit ${res.status}).`);
      }
      applied.add(file);
      changed = true;
    }
  });

  target.appliedMigrations = Array.from(applied);
  return changed;
}

function pushSecretToWorker(workerDir, target, secretName, secretValue) {
  withTempWranglerConfig(workerDir, target, ({ env, tmpConfigName }) => {
    const res = runCommand(
      "npx",
      ["wrangler", "secret", "put", secretName, "--config", tmpConfigName],
      {
        cwd: workerDir,
        env,
        input: `${secretValue}\n`,
      },
    );
    if (res.status !== 0) {
      throw new Error(`${path.basename(workerDir)} -> ${secretName} secret yazilamadi.`);
    }
  });
}

function deployAllWorkersForTarget(target) {
  const knownWorkers = new Set(Array.isArray(target.deployedWorkers) ? target.deployedWorkers : []);
  let changed = false;

  for (const w of WORKERS) {
    ensureWorkerDeps(w.dir);
    const isNewWorkerForTarget = !knownWorkers.has(w.key);
    console.log(`  -> Deploy ediliyor: ${w.name}${isNewWorkerForTarget ? " (YENI WORKER)" : ""}...`);

    withTempWranglerConfig(w.dir, target, ({ env, tmpConfigName }) => {
      const res = runCommand(
        "npx",
        ["wrangler", "deploy", "--config", tmpConfigName, "--keep-vars"],
        { cwd: w.dir, env },
      );
      if (res.status !== 0) {
        throw new Error(`${w.name} deploy basarisiz oldu (exit ${res.status}).`);
      }
    });

    // Automatically push required secrets when a brand-new worker is added later
    if (isNewWorkerForTarget) {
      if (w.needsEncryptionKey) {
        if (target.encryptionKey) {
          console.log(`     -> Yeni worker'a ENCRYPTION_KEY ekleniyor (${w.name})...`);
          pushSecretToWorker(w.dir, target, "ENCRYPTION_KEY", target.encryptionKey);
        } else {
          console.warn(
            `     [UYARI] ${w.name} icin ENCRYPTION_KEY tanimli degil; bu hesapta manuel 'wrangler secret put ENCRYPTION_KEY' gerekebilir.`,
          );
        }
      }
      if (w.needsJwtSecret) {
        if (target.jwtSecret) {
          console.log(`     -> Yeni worker'a JWT_SECRET ekleniyor (${w.name})...`);
          pushSecretToWorker(w.dir, target, "JWT_SECRET", target.jwtSecret);
        } else {
          console.warn(
            `     [UYARI] ${w.name} icin JWT_SECRET tanimli degil; bu hesapta manuel 'wrangler secret put JWT_SECRET' gerekebilir.`,
          );
        }
      }
      knownWorkers.add(w.key);
      changed = true;
    }
  }

  target.deployedWorkers = Array.from(knownWorkers);
  return changed;
}

async function createFirstSuperAdminInD1(rl, target) {
  const answer = await askQuestion(
    rl,
    "\nIlk yonetici (Super Admin) kullanicisini simdi veritabanina eklemek ister misiniz? (E/h)",
    "E",
  );
  if (!/^e|evet|y|yes$/i.test(answer)) {
    return;
  }

  const tenantName = await askQuestion(rl, "  Firma / Calisma alani adi", target.label || "Merkez");
  const fullName = await askQuestion(rl, "  Yonetici Ad Soyad");
  const username = (await askQuestion(rl, "  Kullanici adi (en az 3 karakter, orn. admin)", "admin")).toLowerCase();
  const password = await askQuestion(rl, "  Guclu sifre (en az 8 karakter)");
  const email = (await askQuestion(rl, "  E-posta adresi (2FA icin, bos birakilabilir)")).toLowerCase();
  const phone = await askQuestion(rl, "  Telefon numarasi (+905xxxxxxxxx, bos birakilabilir)");

  if (fullName.length < 2) throw new Error("Ad Soyad en az 2 karakter olmali.");
  if (!/^[a-z0-9._-]{3,64}$/.test(username)) throw new Error("Gecersiz kullanici adi (sadece kucuk harf, rakam, ., _, -).");
  if (password.length < 8) throw new Error("Sifre en az 8 karakter olmali.");
  if (!email && !phone) throw new Error("2FA icin en az bir e-posta veya telefon zorunludur.");

  const tenantId = `tenant_${crypto.randomUUID().slice(0, 8)}`;
  const tenantCode = slugifyId(tenantName) || "workspace-main";
  const userId = `usr_${crypto.randomUUID().slice(0, 8)}`;
  const { hashHex, saltHex } = await hashPasswordPbkdf2(password);

  const permStatements = ALL_DEPARTMENTS.map(
    (dept) =>
      `INSERT OR IGNORE INTO user_department_permissions (tenant_id, user_id, department_code, granted_by_user_id) VALUES ('${escapeSql(tenantId)}', '${escapeSql(userId)}', '${dept}', '${escapeSql(userId)}');`,
  ).join("\n");

  const sql = [
    `INSERT INTO tenants (id, code, display_name, status) VALUES ('${escapeSql(tenantId)}', '${escapeSql(tenantCode)}', '${escapeSql(tenantName)}', 'active');`,
    `INSERT INTO users (id, tenant_id, username, password_hash, password_salt, full_name, email, phone_e164, role, is_active, is_platform_admin, created_by_user_id) VALUES ('${escapeSql(userId)}', '${escapeSql(tenantId)}', '${escapeSql(username)}', '${hashHex}', '${saltHex}', '${escapeSql(fullName)}', ${email ? `'${escapeSql(email)}'` : "NULL"}, ${phone ? `'${escapeSql(phone)}'` : "NULL"}, 'super_admin', 1, 1, '${escapeSql(userId)}');`,
    permStatements,
  ].join("\n");

  const gwDir = getGatewayWorkerDir();
  const tmpSqlPath = path.join(gwDir, TMP_SQL_NAME);
  try {
    fs.writeFileSync(tmpSqlPath, `${sql}\n`, "utf8");
    withTempWranglerConfig(gwDir, target, ({ dbName, env, tmpConfigName }) => {
      const res = runCommand(
        "npx",
        [
          "wrangler",
          "d1",
          "execute",
          dbName,
          "--remote",
          "--yes",
          "--file",
          tmpSqlPath,
          "--config",
          tmpConfigName,
        ],
        { cwd: gwDir, env },
      );
      if (res.status !== 0) {
        throw new Error(`Ilk yonetici D1 kaydi basarisiz oldu (exit ${res.status}).`);
      }
    });
    console.log(`  -> Super Admin olusturuldu: ${username} (${tenantName})`);
  } finally {
    if (fs.existsSync(tmpSqlPath)) {
      fs.unlinkSync(tmpSqlPath);
    }
  }
}

async function verifyGatewayHealth(gatewayUrl) {
  if (!gatewayUrl) return { ok: false, detail: "URL tanimli degil" };
  try {
    const clean = gatewayUrl.replace(/\/+$/, "");
    const res = await fetch(`${clean}/health`);
    if (res.ok) return { ok: true, detail: `HTTP ${res.status}` };
    return { ok: false, detail: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : "Erisilemedi" };
  }
}

function runPreDeployTypecheck() {
  console.log(`=== 0. Dagitim Oncesi Tip Kontrolu (${WORKERS.length} Worker: ${WORKERS.map((w) => w.key).join(", ")}) ===`);
  for (const w of WORKERS) {
    const res = runCommand("npm", ["--prefix", w.dir, "run", "typecheck"], { cwd: ROOT_DIR });
    if (res.status !== 0) {
      throw new Error(`${w.key} tip kontrolu basarisiz! Hicbir hesaba dagitim yapilmadi.`);
    }
  }
  console.log("Tum Worker tip kontrolleri basarili.\n");
}

async function handleProvision() {
  console.log("\n=== YENI CLOUDFLARE HESABI TEK TIKLA KURULUM SIHIRBAZI ===\n");
  console.log("Not: Mevcut wrangler.toml dosyalari ve mevcut musteri AYARLARINA DOKUNULMAZ.");
  console.log("Gerekli API Token izinleri: Workers Scripts (Edit), D1 (Edit), Account Settings (Read)\n");

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const label = await askQuestion(rl, "Hedef / Firma Etiketi (ornek: Ana SaaS veya X Firmasi)");
    if (!label) throw new Error("Etiket bos olamaz.");

    const accountId = await askQuestion(rl, "Cloudflare Account ID (32 karakter)");
    if (!/^[a-f0-9]{32}$/i.test(accountId)) {
      throw new Error("Gecersiz Account ID formati (32 karakter hex bekleniyor).");
    }

    const apiToken = await askQuestion(rl, "Cloudflare API Token");
    if (apiToken.length < 20) {
      throw new Error("Gecersiz API Token.");
    }

    const databaseName = await askQuestion(rl, "D1 Veritabani Adi", "omni-commerce-core");

    console.log("\n1) Cloudflare API baglantisi ve D1 veritabani kontrol ediliyor...");
    const existingDbs = await cfApi(
      apiToken,
      "GET",
      `/accounts/${accountId}/d1/database?name=${encodeURIComponent(databaseName)}`,
    );
    const matchedDb = Array.isArray(existingDbs)
      ? existingDbs.find((d) => String(d.name || "").toLowerCase() === databaseName.toLowerCase())
      : null;

    let databaseId = matchedDb?.uuid ? String(matchedDb.uuid) : "";
    const existedBefore = Boolean(databaseId);
    if (databaseId) {
      console.log(`   Mevcut D1 veritabani bulundu: ${databaseName} (${databaseId})`);
    } else {
      console.log(`   Yeni D1 veritabani olusturuluyor: ${databaseName}...`);
      const createdDb = await cfApi(apiToken, "POST", `/accounts/${accountId}/d1/database`, { name: databaseName });
      databaseId = String(createdDb?.uuid || "");
      if (!databaseId) {
        throw new Error("D1 veritabani olusturuldu ancak UUID alinamadi.");
      }
      console.log(`   Olusturuldu: ${databaseName} (${databaseId})`);
    }

    const encryptionKey = existedBefore ? "" : randomBase64Url(32);
    const jwtSecret = existedBefore ? "" : randomBase64Url(48);
    if (existedBefore) {
      console.log(
        "   [KORUMA] Mevcut D1 veritabani tespit edildi — mevcut ENCRYPTION_KEY ve JWT_SECRET uzerine YAZILMAYACAK.",
      );
    }
    const target = {
      id: slugifyId(label),
      label,
      accountId,
      apiToken,
      databaseName,
      databaseId,
      encryptionKey,
      jwtSecret,
      preserveEnvironment: existedBefore,
      appliedMigrations: [],
      deployedWorkers: [],
      gatewayUrl: "",
      enabled: true,
      createdAt: new Date().toISOString(),
    };

    runPreDeployTypecheck();

    console.log(`\n2) D1 veritabani tablolari (${MIGRATIONS.length} migration) uygulaniyor...`);
    applyPendingMigrationsForTarget(target, { checkExistingSchema: existedBefore });
    console.log("   D1 veritabani semasi hazir.");

    console.log(`\n3) ${WORKERS.length} Worker (${WORKERS.map((w) => w.key).join(" -> ")}) kuruluyor ve secret'lar yaziliyor...`);
    deployAllWorkersForTarget(target);
    console.log("   Tum Worker'lar ve secret'lar (ENCRYPTION_KEY & JWT_SECRET) basariyla kuruldu.");

    console.log("\n4) Gateway URL cozumleniyor...");
    try {
      const subRes = await cfApi(apiToken, "GET", `/accounts/${accountId}/workers/subdomain`);
      const subdomain = String(subRes?.subdomain || "").trim();
      if (subdomain) {
        target.gatewayUrl = `https://omni-commerce-api-gateway.${subdomain}.workers.dev`;
      }
    } catch {
      // Subdomain henuz aktif degilse kullanici daha sonra ekleyebilir
    }

    if (target.gatewayUrl) {
      const health = await verifyGatewayHealth(target.gatewayUrl);
      console.log(`   Gateway URL : ${target.gatewayUrl}`);
      console.log(`   Saglik testi: ${health.ok ? "BASARILI" : "UYARI"} (${health.detail})`);
    }

    const store = loadTargetsFile();
    const existingIdx = store.targets.findIndex((t) => t.accountId === accountId || t.id === target.id);
    if (existingIdx >= 0) {
      const prev = store.targets[existingIdx];
      store.targets[existingIdx] = {
        ...target,
        encryptionKey: target.encryptionKey || prev.encryptionKey || "",
        jwtSecret: target.jwtSecret || prev.jwtSecret || "",
        appliedMigrations: Array.from(
          new Set([...(Array.isArray(prev.appliedMigrations) ? prev.appliedMigrations : []), ...target.appliedMigrations]),
        ),
        createdAt: prev.createdAt || target.createdAt,
      };
    } else {
      store.targets.push(target);
    }
    saveTargetsFile(store);

    await createFirstSuperAdminInD1(rl, target);

    console.log("\n============================================================");
    console.log("KURULUM TAMAMLANDI!");
    console.log(`Hedef kaydedildi: scripts/deploy-targets.local.json (${target.id})`);
    console.log(`Migration'lar   : ${target.appliedMigrations.length}/${MIGRATIONS.length} uygulandi`);
    console.log(`Worker'lar      : ${target.deployedWorkers.length}/${WORKERS.length} yayinda`);
    if (target.gatewayUrl) {
      console.log(`Gateway URL     : ${target.gatewayUrl}`);
    } else {
      console.log("Not             : Cloudflare Paneli -> Workers & Pages kismindan workers.dev alt alan adini aktif edin.");
    }
    console.log("============================================================\n");
  } finally {
    rl.close();
  }
}

async function handleDeployAll(onlyId) {
  const store = loadTargetsFile();
  let list = store.targets.filter((t) => t.enabled !== false);
  if (onlyId) {
    list = list.filter((t) => t.id === onlyId);
  }
  if (list.length === 0) {
    console.log("\nAktif deploy hedefi bulunamadi.");
    console.log("Yeni bir Cloudflare hesabi eklemek icin scripts\\yeni-musteri-kur.bat calistirin.");
    console.log("Veya scripts\\deploy-targets.example.json dosyasini scripts\\deploy-targets.local.json olarak kopyalayin.\n");
    process.exit(1);
  }

  runPreDeployTypecheck();

  const summary = [];
  for (let i = 0; i < list.length; i += 1) {
    const target = list[i];
    console.log(`\n=== [${i + 1}/${list.length}] ${target.label} (${target.id}) ===`);
    let targetDirty = false;
    try {
      const migChanged = applyPendingMigrationsForTarget(target, { checkExistingSchema: false });
      if (migChanged) {
        targetDirty = true;
        saveTargetsFile(store);
      }
      const workersChanged = deployAllWorkersForTarget(target);
      if (workersChanged) {
        targetDirty = true;
        saveTargetsFile(store);
      }
      const health = target.gatewayUrl ? await verifyGatewayHealth(target.gatewayUrl) : { ok: true, detail: "URL yok" };
      summary.push({ id: target.id, label: target.label, ok: true, detail: health.detail });
      console.log(`BASARILI: ${target.label} (${health.detail})`);
    } catch (err) {
      if (targetDirty) {
        saveTargetsFile(store);
      }
      const msg = err instanceof Error ? err.message : String(err);
      summary.push({ id: target.id, label: target.label, ok: false, detail: msg });
      console.error(`HATA (${target.label}): ${msg}`);
    }
  }

  console.log("\n==================== TOPLU DEPLOY OZETI ====================");
  let failCount = 0;
  for (const row of summary) {
    const badge = row.ok ? "[BASARILI]" : "[HATA]    ";
    console.log(`${badge} ${row.label} (${row.id}) -> ${row.detail}`);
    if (!row.ok) failCount += 1;
  }
  console.log("============================================================\n");

  if (failCount > 0) {
    process.exit(1);
  }
}

function handleList() {
  console.log(`Algilanan Worker'lar (${WORKERS.length}): ${WORKERS.map((w) => w.key).join(" -> ")}`);
  console.log(`Algilanan D1 Migration'lar (${MIGRATIONS.length}): ${MIGRATIONS[0] || "-"} .. ${MIGRATIONS[MIGRATIONS.length - 1] || "-"}`);
  const store = loadTargetsFile();
  if (store.targets.length === 0) {
    console.log("Kayitli hedef yok (scripts/deploy-targets.local.json bos).");
    return;
  }
  console.log("\nKayitli Cloudflare Deploy Hedefleri:");
  for (const t of store.targets) {
    const state = t.enabled === false ? "PASIF" : "AKTIF";
    const migCount = Array.isArray(t.appliedMigrations) ? t.appliedMigrations.length : 0;
    const wrkCount = Array.isArray(t.deployedWorkers) ? t.deployedWorkers.length : 0;
    console.log(
      `- [${state}] ${t.id} | ${t.label} | DB: ${t.databaseId} | Mig: ${migCount}/${MIGRATIONS.length} | Worker: ${wrkCount}/${WORKERS.length} | ${t.gatewayUrl || "-"}`,
    );
  }
  console.log("");
}

async function main() {
  const cmd = process.argv[2] || "list";
  const onlyArg = process.argv.find((a) => a.startsWith("--only="));
  const onlyId = onlyArg ? onlyArg.slice("--only=".length).trim() : "";

  if (cmd === "provision") {
    await handleProvision();
  } else if (cmd === "deploy-all") {
    await handleDeployAll(onlyId);
  } else if (cmd === "check") {
    runPreDeployTypecheck();
    const gwDir = getGatewayWorkerDir();
    const wRes = runCommand("npx", ["wrangler", "--version"], { cwd: gwDir, capture: true });
    if (wRes.status !== 0) {
      throw new Error(`wrangler kontrolu basarisiz (exit ${wRes.status}).`);
    }
    console.log(`Wrangler hazir: ${(wRes.stdout || "").trim()}`);
  } else if (cmd === "list") {
    handleList();
  } else {
    console.log("Kullanim: node scripts/cloudflare-fleet.mjs <provision|deploy-all|check|list> [--only=<id>]");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("\nISLEM HATASI:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
