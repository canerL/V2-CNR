import { webcrypto } from "node:crypto";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const crypto = webcrypto;
const encoder = new TextEncoder();

function toHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function toBase64Url(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function escapeSql(value) {
  return value.replace(/'/g, "''");
}

async function hashPasswordPbkdf2(password) {
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const saltHex = toHex(saltBytes);
  const baseKey = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const derivedBits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations: 100_000, hash: "SHA-256" },
    baseKey,
    256,
  );
  return { hashHex: toHex(new Uint8Array(derivedBits)), saltHex };
}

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

async function main() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log("\n=== Ilk Tam Yetkili Yonetici (Super Admin) & Cloudflare Secrets Olusturucu ===\n");

    const tenantName = (await rl.question("1) Ilk calisma alani / firma profili adi (orn. Merkez): ")).trim() || "Merkez";
    const fullName = (await rl.question("2) Ad Soyad: ")).trim();
    const username = (await rl.question("3) Kullanici adi (en az 3 karakter, orn. admin): ")).trim().toLowerCase();
    const password = (await rl.question("4) Guclu sifre (en az 8 karakter): ")).trim();
    const email = (await rl.question("5) E-posta adresi (2FA icin, bos birakilabilir): ")).trim().toLowerCase();
    const phone = (await rl.question("6) Telefon numarasi (+905xxxxxxxxx formatinda, bos birakilabilir): ")).trim();

    if (fullName.length < 2) throw new Error("Ad Soyad en az 2 karakter olmali.");
    if (!/^[a-z0-9._-]{3,64}$/.test(username)) throw new Error("Gecersiz kullanici adi.");
    if (password.length < 8) throw new Error("Sifre en az 8 karakter olmali.");
    if (!email && !phone) throw new Error("2FA icin en az bir e-posta veya telefon zorunludur.");

    const tenantId = `tenant_${crypto.randomUUID().slice(0, 8)}`;
    const tenantCode =
      tenantName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "workspace-main";
    const userId = `usr_${crypto.randomUUID().slice(0, 8)}`;
    const { hashHex, saltHex } = await hashPasswordPbkdf2(password);

    const jwtSecret = toBase64Url(crypto.getRandomValues(new Uint8Array(48)));
    const encryptionKey = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

    const permStatements = ALL_DEPARTMENTS.map(
      (dept) =>
        `INSERT OR IGNORE INTO user_department_permissions (tenant_id, user_id, department_code, granted_by_user_id) VALUES ('${escapeSql(tenantId)}', '${escapeSql(userId)}', '${dept}', '${escapeSql(userId)}');`,
    ).join("\n");

    const sql = [
      `INSERT INTO tenants (id, code, display_name, status) VALUES ('${escapeSql(tenantId)}', '${escapeSql(tenantCode)}', '${escapeSql(tenantName)}', 'active');`,
      `INSERT INTO users (id, tenant_id, username, password_hash, password_salt, full_name, email, phone_e164, role, is_active, is_platform_admin, created_by_user_id) VALUES ('${escapeSql(userId)}', '${escapeSql(tenantId)}', '${escapeSql(username)}', '${hashHex}', '${saltHex}', '${escapeSql(fullName)}', ${email ? `'${escapeSql(email)}'` : "NULL"}, ${phone ? `'${escapeSql(phone)}'` : "NULL"}, 'super_admin', 1, 1, '${escapeSql(userId)}');`,
      permStatements,
    ].join("\n");

    console.log("\n---------------- CLOUDFLARE D1 CONSOLE SQL ----------------\n");
    console.log(sql);
    console.log("\n------------ CLOUDFLARE WORKER SECRETS (KOPYALA) ----------\n");
    console.log(`JWT_SECRET     = ${jwtSecret}`);
    console.log(`ENCRYPTION_KEY = ${encryptionKey}`);
    console.log("\nNot: Bu gizli anahtarlari sadece Cloudflare Dashboard -> Settings -> Variables and Secrets (Secret) alanina ekleyin.\n");
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error("\nHata:", err instanceof Error ? err.message : err);
  process.exit(1);
});
