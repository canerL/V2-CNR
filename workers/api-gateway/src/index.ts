import { Hono, type Context, type Next } from "hono";
import { cors } from "hono/cors";
import {
  CreateChannelConnectionInputSchema,
  CreateUserInputSchema,
  QueueEventSchema,
  RequestOtpInputSchema,
  ResetUserPasswordInputSchema,
  SessionClaimsSchema,
  UpdateUserDepartmentsInputSchema,
  UpdateUserInputSchema,
  VerifyOtpInputSchema,
  type DepartmentCode,
  type SessionClaims,
} from "@omni-commerce/shared-contracts";
import {
  createMaskedLogger,
  encryptAesGcm,
  generateNumericOtp,
  hashPasswordPbkdf2,
  sha256Hex,
  signJwtHs256,
  timingSafeEqual,
  verifyJwtHs256,
  verifyPasswordPbkdf2,
} from "@omni-commerce/core-security";

import { deliverOtpCode, type NotificationBindings } from "./notifications.js";

export interface GatewayBindings extends NotificationBindings {
  readonly ENVIRONMENT: string;
  readonly ALLOWED_ORIGINS?: string;
  readonly JWT_SECRET?: string;
  readonly ENCRYPTION_KEY?: string;
  readonly DB?: D1Database;
  readonly SYNC_QUEUE?: Queue<unknown>;
  readonly ERP_CONNECT?: Fetcher;
}

interface GatewayVariables {
  session: SessionClaims;
  tokenHash: string;
  correlationId: string;
}

const RATE_LIMIT_MAX_ATTEMPTS = 5;
const RATE_LIMIT_WINDOW_MS = 20 * 1000;

let connectPermSchemaVerified = false;

async function ensureConnectPermissionSchema(db: D1Database): Promise<void> {
  if (connectPermSchemaVerified) return;
  const meta = await db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_department_permissions' LIMIT 1`)
    .first<{ sql: string | null }>();
  const ddl = meta?.sql ?? "";
  if (ddl.includes("'connect'")) {
    connectPermSchemaVerified = true;
    return;
  }
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS user_department_permissions_new (
         tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
         user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         department_code TEXT NOT NULL CHECK (
           department_code IN ('overview', 'connect', 'channels', 'orders', 'products', 'warehouse', 'accounting', 'users', 'settings')
         ),
         granted_by_user_id TEXT REFERENCES users(id),
         created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         PRIMARY KEY (tenant_id, user_id, department_code)
       )`,
    ),
    db.prepare(
      `INSERT OR IGNORE INTO user_department_permissions_new (tenant_id, user_id, department_code, granted_by_user_id, created_at)
       SELECT tenant_id, user_id, department_code, granted_by_user_id, created_at
       FROM user_department_permissions`,
    ),
    db.prepare(`DROP TABLE user_department_permissions`),
    db.prepare(`ALTER TABLE user_department_permissions_new RENAME TO user_department_permissions`),
  ]);
  connectPermSchemaVerified = true;
}

const app = new Hono<{ Bindings: GatewayBindings; Variables: GatewayVariables }>();

// Correlation ID & strict HTTP security headers on every response
app.use("*", async (c, next) => {
  const correlationId = c.req.header("x-correlation-id") ?? crypto.randomUUID();
  c.set("correlationId", correlationId);
  await next();
  c.header("X-Correlation-Id", correlationId);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
});

// Strict origin allowlist CORS (no wildcard "*" in production)
app.use("*", async (c, next) => {
  const rawOrigins = c.env.ALLOWED_ORIGINS ?? "";
  const allowedList = rawOrigins
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  const middleware = cors({
    origin: (origin) => {
      if (!origin) return "";
      if (allowedList.includes(origin)) return origin;
      if (c.env.ENVIRONMENT !== "production" && origin.startsWith("http://localhost:")) {
        return origin;
      }
      return "";
    },
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Correlation-Id"],
    maxAge: 600,
  });

  return middleware(c, next);
});

async function checkAndIncrementRateLimit(db: D1Database, bucketKey: string): Promise<boolean> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const row = await db
    .prepare(
      `SELECT attempt_count, window_started_at, blocked_until FROM auth_rate_limits WHERE bucket_key = ? LIMIT 1`,
    )
    .bind(bucketKey)
    .first<{ attempt_count: number; window_started_at: string; blocked_until: string | null }>();

  const blockedUntilMs = row?.blocked_until ? new Date(row.blocked_until).getTime() : 0;
  const effectiveWindowEndMs = row?.window_started_at
    ? new Date(row.window_started_at).getTime() + RATE_LIMIT_WINDOW_MS
    : 0;
  if (blockedUntilMs > now && effectiveWindowEndMs > now) {
    return false;
  }

  const windowExpired =
    !row || now - new Date(row.window_started_at).getTime() > RATE_LIMIT_WINDOW_MS;

  if (windowExpired) {
    await db
      .prepare(
        `INSERT INTO auth_rate_limits (bucket_key, attempt_count, window_started_at, blocked_until)
         VALUES (?, 1, ?, NULL)
         ON CONFLICT(bucket_key) DO UPDATE SET attempt_count = 1, window_started_at = ?, blocked_until = NULL`,
      )
      .bind(bucketKey, nowIso, nowIso)
      .run();
    return true;
  }

  const nextCount = row.attempt_count + 1;
  const blockedUntil =
    nextCount >= RATE_LIMIT_MAX_ATTEMPTS
      ? new Date(now + RATE_LIMIT_WINDOW_MS).toISOString()
      : null;

  await db
    .prepare(`UPDATE auth_rate_limits SET attempt_count = ?, blocked_until = ? WHERE bucket_key = ?`)
    .bind(nextCount, blockedUntil, bucketKey)
    .run();

  return nextCount <= RATE_LIMIT_MAX_ATTEMPTS;
}

async function requireAuth(
  c: Context<{ Bindings: GatewayBindings; Variables: GatewayVariables }>,
  next: Next,
): Promise<Response | void> {
  const secret = c.env.JWT_SECRET;
  if (!secret) {
    return c.json(
      { ok: false, error: { code: "SERVER_MISCONFIGURED", message: "Auth secret not configured.", retryable: false } },
      500,
    );
  }

  const authHeader = c.req.header("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return c.json(
      { ok: false, error: { code: "UNAUTHORIZED", message: "Authentication required.", retryable: false } },
      401,
    );
  }

  const rawToken = authHeader.slice(7).trim();
  const rawPayload = await verifyJwtHs256(rawToken, secret);
  const parsed = SessionClaimsSchema.safeParse(rawPayload);
  if (!parsed.success || parsed.data.exp <= Math.floor(Date.now() / 1000)) {
    return c.json(
      { ok: false, error: { code: "INVALID_SESSION", message: "Session is invalid or expired.", retryable: false } },
      401,
    );
  }

  const tokenHash = await sha256Hex(rawToken);
  if (c.env.DB) {
    const sessionRow = await c.env.DB.prepare(
      `SELECT s.revoked_at, u.is_active
       FROM auth_sessions s
       INNER JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
       WHERE s.token_hash = ? AND s.tenant_id = ? LIMIT 1`,
    )
      .bind(tokenHash, parsed.data.tenantId)
      .first<{ revoked_at: string | null; is_active: number }>();

    if (!sessionRow || sessionRow.revoked_at !== null || sessionRow.is_active !== 1) {
      return c.json(
        { ok: false, error: { code: "SESSION_REVOKED", message: "Session has been revoked or user is inactive.", retryable: false } },
        401,
      );
    }
  }

  c.set("session", parsed.data);
  c.set("tokenHash", tokenHash);
  await next();
}

function requireSuperAdmin(
  c: Context<{ Bindings: GatewayBindings; Variables: GatewayVariables }>,
  next: Next,
): Promise<Response | void> {
  const session = c.get("session");
  if (session.role !== "super_admin") {
    return Promise.resolve(
      c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "Super admin permission required.", retryable: false } },
        403,
      ),
    );
  }
  return next();
}

app.get("/health", (c) => {
  return c.json({
    ok: true,
    service: "api-gateway",
    environment: c.env.ENVIRONMENT,
    timestampIso: new Date().toISOString(),
  });
});

/**
 * 2FA Step 1: Rate-limited Username + Password (PBKDF2) verification -> Mandatory SMS/Email OTP.
 */
app.post("/api/v1/auth/otp/request", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const logger = createMaskedLogger("api-gateway", c.get("correlationId"));
  const clientIp = c.req.header("cf-connecting-ip") ?? "unknown";
  const ipAllowed = await checkAndIncrementRateLimit(c.env.DB, `ip:${clientIp}`);
  if (!ipAllowed) {
    logger.warn("OTP request rate-limited by IP");
    return c.json(
      { ok: false, error: { code: "RATE_LIMITED", message: "Çok fazla deneme yapıldı. Lütfen 20 saniye sonra tekrar deneyin.", retryable: true } },
      429,
    );
  }

  const body: unknown = await c.req.json().catch(() => null);
  const parsed = RequestOtpInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "INVALID_INPUT", message: "Kullanıcı adı, şifre ve doğrulama kanalı zorunludur.", retryable: false } },
      400,
    );
  }

  const username = parsed.data.username.trim().toLowerCase();
  const userAllowed = await checkAndIncrementRateLimit(c.env.DB, `user:${username}`);
  if (!userAllowed) {
    logger.warn("OTP request rate-limited by username", { username });
    return c.json(
      { ok: false, error: { code: "RATE_LIMITED", message: "Bu hesap için çok fazla deneme yapıldı. Lütfen 20 saniye sonra tekrar deneyin.", retryable: true } },
      429,
    );
  }

  const userRow = await c.env.DB.prepare(
    `SELECT id, tenant_id, password_hash, password_salt, email, phone_e164
     FROM users WHERE LOWER(username) = ? AND is_active = 1 LIMIT 1`,
  )
    .bind(username)
    .first<{
      id: string;
      tenant_id: string;
      password_hash: string;
      password_salt: string;
      email: string | null;
      phone_e164: string | null;
    }>();

  if (!userRow) {
    return c.json(
      { ok: false, error: { code: "INVALID_CREDENTIALS", message: "Kullanıcı adı veya şifre hatalı.", retryable: false } },
      401,
    );
  }

  const passwordValid = await verifyPasswordPbkdf2(
    parsed.data.password,
    userRow.password_hash,
    userRow.password_salt,
  );
  if (!passwordValid) {
    return c.json(
      { ok: false, error: { code: "INVALID_CREDENTIALS", message: "Kullanıcı adı veya şifre hatalı.", retryable: false } },
      401,
    );
  }

  const destination = parsed.data.channel === "email" ? userRow.email : userRow.phone_e164;
  if (!destination) {
    return c.json(
      {
        ok: false,
        error: {
          code: "CHANNEL_NOT_CONFIGURED",
          message:
            parsed.data.channel === "email"
              ? "Bu kullanıcıda kayıtlı e-posta adresi bulunmuyor."
              : "Bu kullanıcıda kayıtlı telefon numarası bulunmuyor.",
          retryable: false,
        },
      },
      400,
    );
  }

  const otpCode = generateNumericOtp();
  const codeHash = await sha256Hex(otpCode);
  const challengeId = crypto.randomUUID();
  const expiresAtIso = new Date(Date.now() + 5 * 60 * 1000).toISOString();

  await c.env.DB.prepare(
    `INSERT INTO auth_otp_challenges (id, tenant_id, user_id, channel, destination, code_hash, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(challengeId, userRow.tenant_id, userRow.id, parsed.data.channel, destination, codeHash, expiresAtIso)
    .run();

  const delivery = await deliverOtpCode(c.env, parsed.data.channel, destination, otpCode);
  if (!delivery.ok) {
    logger.error("OTP delivery failed", {
      userId: userRow.id,
      channel: parsed.data.channel,
      errorCode: delivery.errorCode,
    });
    return c.json(
      {
        ok: false,
        error: {
          code: delivery.errorCode ?? "OTP_DELIVERY_FAILED",
          message: delivery.errorMessage ?? "Doğrulama kodu gönderilemedi.",
          retryable: true,
        },
      },
      502,
    );
  }

  logger.info("OTP challenge created and delivered", { userId: userRow.id, channel: parsed.data.channel });

  return c.json({
    ok: true,
    data: {
      challengeId,
      channel: parsed.data.channel,
      maskedDestination:
        parsed.data.channel === "email"
          ? destination.replace(/(^.).+(@.*$)/, "$1***$2")
          : destination.replace(/(\+\d{2})\d+(\d{2})/, "$1******$2"),
      expiresAtIso,
    },
  });
});

/**
 * 2FA Step 2: Verifies 6-digit OTP, records revocable session in D1, and returns signed HS256 JWT.
 */
app.post("/api/v1/auth/otp/verify", async (c) => {
  if (!c.env.DB || !c.env.JWT_SECRET) {
    return c.json(
      { ok: false, error: { code: "SERVER_MISCONFIGURED", message: "Auth services not configured.", retryable: true } },
      503,
    );
  }

  const body: unknown = await c.req.json().catch(() => null);
  const parsed = VerifyOtpInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "INVALID_INPUT", message: "6 haneli doğrulama kodu gerekli.", retryable: false } },
      400,
    );
  }

  const challenge = await c.env.DB.prepare(
    `SELECT id, tenant_id, user_id, code_hash, attempts, max_attempts, expires_at, consumed_at
     FROM auth_otp_challenges WHERE id = ? LIMIT 1`,
  )
    .bind(parsed.data.challengeId)
    .first<{
      id: string;
      tenant_id: string;
      user_id: string;
      code_hash: string;
      attempts: number;
      max_attempts: number;
      expires_at: string;
      consumed_at: string | null;
    }>();

  if (!challenge || challenge.consumed_at || new Date(challenge.expires_at).getTime() < Date.now()) {
    return c.json(
      { ok: false, error: { code: "OTP_EXPIRED", message: "Doğrulama kodu geçersiz veya süresi dolmuş.", retryable: false } },
      401,
    );
  }

  if (challenge.attempts >= challenge.max_attempts) {
    return c.json(
      { ok: false, error: { code: "OTP_LOCKED", message: "Çok fazla hatalı deneme yapıldı.", retryable: false } },
      429,
    );
  }

  const candidateHash = await sha256Hex(parsed.data.code);
  if (!timingSafeEqual(candidateHash, challenge.code_hash)) {
    await c.env.DB.prepare(`UPDATE auth_otp_challenges SET attempts = attempts + 1 WHERE id = ?`)
      .bind(challenge.id)
      .run();
    return c.json(
      { ok: false, error: { code: "OTP_MISMATCH", message: "Doğrulama kodu hatalı.", retryable: false } },
      401,
    );
  }

  await c.env.DB.prepare(`UPDATE auth_otp_challenges SET consumed_at = ? WHERE id = ?`)
    .bind(new Date().toISOString(), challenge.id)
    .run();

  const user = await c.env.DB.prepare(
    `SELECT id, tenant_id, username, full_name, role FROM users WHERE id = ? AND tenant_id = ? AND is_active = 1 LIMIT 1`,
  )
    .bind(challenge.user_id, challenge.tenant_id)
    .first<{ id: string; tenant_id: string; username: string; full_name: string; role: "super_admin" | "staff" }>();

  if (!user) {
    return c.json(
      { ok: false, error: { code: "USER_INACTIVE", message: "Kullanıcı hesabı aktif değil.", retryable: false } },
      403,
    );
  }

  const permRows = await c.env.DB.prepare(
    `SELECT department_code FROM user_department_permissions WHERE tenant_id = ? AND user_id = ?`,
  )
    .bind(user.tenant_id, user.id)
    .all<{ department_code: DepartmentCode }>();

  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + 12 * 60 * 60;
  const claims: SessionClaims = {
    sub: user.id,
    tenantId: user.tenant_id,
    username: user.username,
    fullName: user.full_name,
    role: user.role,
    departments:
      user.role === "super_admin"
        ? [...ALL_SUPER_ADMIN_DEPARTMENTS]
        : permRows.results.map((r) => r.department_code),
    iat: nowSec,
    exp: expSec,
  };

  const token = await signJwtHs256(claims, c.env.JWT_SECRET);
  const tokenHash = await sha256Hex(token);

  await c.env.DB.prepare(
    `INSERT INTO auth_sessions (id, tenant_id, user_id, token_hash, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), user.tenant_id, user.id, tokenHash, new Date(expSec * 1000).toISOString())
    .run();

  return c.json({ ok: true, data: { token, session: claims } });
});

/**
 * Revokes the current active JWT session immediately.
 */
app.post("/api/v1/auth/logout", requireAuth, async (c) => {
  if (c.env.DB) {
    await c.env.DB.prepare(`UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ?`)
      .bind(new Date().toISOString(), c.get("tokenHash"))
      .run();
  }
  return c.json({ ok: true });
});

const ALL_SUPER_ADMIN_DEPARTMENTS: readonly DepartmentCode[] = [
  "overview",
  "connect",
  "channels",
  "orders",
  "products",
  "warehouse",
  "accounting",
  "users",
  "settings",
];

function requireDepartment(
  dept: DepartmentCode,
): (c: Context<{ Bindings: GatewayBindings; Variables: GatewayVariables }>, next: Next) => Promise<Response | void> {
  return (c, next) => {
    const session = c.get("session");
    if (session.role === "super_admin" || session.departments.includes(dept)) {
      return next();
    }
    return Promise.resolve(
      c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "Bu departman için yetkiniz bulunmuyor.", retryable: false } },
        403,
      ),
    );
  };
}

/**
 * Super Admin Only: List all users and their department permissions for the authenticated tenant.
 */
app.get("/api/v1/admin/users", requireAuth, requireSuperAdmin, async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const userRows = await c.env.DB.prepare(
    `SELECT id, tenant_id, username, full_name, email, phone_e164, role, is_active, created_at
     FROM users WHERE tenant_id = ? ORDER BY created_at ASC`,
  )
    .bind(session.tenantId)
    .all<{
      id: string;
      tenant_id: string;
      username: string;
      full_name: string;
      email: string | null;
      phone_e164: string | null;
      role: "super_admin" | "staff";
      is_active: number;
      created_at: string;
    }>();

  const permRows = await c.env.DB.prepare(
    `SELECT user_id, department_code FROM user_department_permissions WHERE tenant_id = ?`,
  )
    .bind(session.tenantId)
    .all<{ user_id: string; department_code: DepartmentCode }>();

  const deptMap = new Map<string, DepartmentCode[]>();
  for (const row of permRows.results) {
    const list = deptMap.get(row.user_id) ?? [];
    list.push(row.department_code);
    deptMap.set(row.user_id, list);
  }

  const users = userRows.results.map((u) => ({
    id: u.id,
    tenantId: u.tenant_id,
    username: u.username,
    fullName: u.full_name,
    ...(u.email ? { email: u.email } : {}),
    ...(u.phone_e164 ? { phoneE164: u.phone_e164 } : {}),
    role: u.role,
    departments: u.role === "super_admin" ? [...ALL_SUPER_ADMIN_DEPARTMENTS] : (deptMap.get(u.id) ?? []),
    isActive: u.is_active === 1,
    createdAtIso: u.created_at,
  }));

  return c.json({ ok: true, data: { users } });
});

/**
 * Super Admin Only: Provision a new user with PBKDF2 password hash and department permissions.
 */
app.post("/api/v1/admin/users", requireAuth, requireSuperAdmin, async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = CreateUserInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "INVALID_USER_INPUT", message: "Geçersiz kullanıcı bilgileri.", retryable: false } },
      422,
    );
  }

  const normalizedUsername = parsed.data.username.trim().toLowerCase();
  const existing = await c.env.DB.prepare(
    `SELECT id FROM users WHERE tenant_id = ? AND LOWER(username) = ? LIMIT 1`,
  )
    .bind(session.tenantId, normalizedUsername)
    .first<{ id: string }>();

  if (existing) {
    return c.json(
      { ok: false, error: { code: "USERNAME_EXISTS", message: "Bu kullanıcı adı zaten kayıtlı.", retryable: false } },
      409,
    );
  }

  const userId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const { hashHex, saltHex } = await hashPasswordPbkdf2(parsed.data.password);
  const effectiveDepts = parsed.data.role === "super_admin" ? ALL_SUPER_ADMIN_DEPARTMENTS : parsed.data.departments;

  await c.env.DB.prepare(
    `INSERT INTO users (id, tenant_id, username, password_hash, password_salt, full_name, email, phone_e164, role, created_by_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      userId,
      session.tenantId,
      normalizedUsername,
      hashHex,
      saltHex,
      parsed.data.fullName.trim(),
      parsed.data.email?.trim().toLowerCase() ?? null,
      parsed.data.phoneE164?.trim() ?? null,
      parsed.data.role,
      session.sub,
      nowIso,
      nowIso,
    )
    .run();

  await ensureConnectPermissionSchema(c.env.DB);

  for (const dept of effectiveDepts) {
    await c.env.DB.prepare(
      `INSERT INTO user_department_permissions (tenant_id, user_id, department_code, granted_by_user_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(tenant_id, user_id, department_code) DO NOTHING`,
    )
      .bind(session.tenantId, userId, dept, session.sub)
      .run();
  }

  return c.json(
    {
      ok: true,
      data: {
        user: {
          id: userId,
          tenantId: session.tenantId,
          username: normalizedUsername,
          fullName: parsed.data.fullName.trim(),
          ...(parsed.data.email ? { email: parsed.data.email.trim().toLowerCase() } : {}),
          ...(parsed.data.phoneE164 ? { phoneE164: parsed.data.phoneE164.trim() } : {}),
          role: parsed.data.role,
          departments: [...effectiveDepts],
          isActive: true,
          createdAtIso: nowIso,
        },
      },
    },
    201,
  );
});

/**
 * Super Admin Only: Update department visibility permissions for a staff user.
 */
app.put("/api/v1/admin/users/:id/departments", requireAuth, requireSuperAdmin, async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const targetUserId = c.req.param("id");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = UpdateUserDepartmentsInputSchema.safeParse(body);
  if (!parsed.success || !targetUserId) {
    return c.json(
      { ok: false, error: { code: "INVALID_DEPARTMENTS", message: "En az bir geçerli departman seçilmelidir.", retryable: false } },
      422,
    );
  }

  const targetUser = await c.env.DB.prepare(
    `SELECT id, role FROM users WHERE id = ? AND tenant_id = ? LIMIT 1`,
  )
    .bind(targetUserId, session.tenantId)
    .first<{ id: string; role: "super_admin" | "staff" }>();

  if (!targetUser) {
    return c.json(
      { ok: false, error: { code: "USER_NOT_FOUND", message: "Kullanıcı bulunamadı.", retryable: false } },
      404,
    );
  }

  if (targetUser.role === "super_admin") {
    return c.json(
      { ok: false, error: { code: "SUPER_ADMIN_LOCKED", message: "Tam yetkili yöneticinin departmanları kısıtlanamaz.", retryable: false } },
      400,
    );
  }

  await ensureConnectPermissionSchema(c.env.DB);

  const uniqueDepts = Array.from(new Set(parsed.data.departments));
  await c.env.DB.prepare(`DELETE FROM user_department_permissions WHERE tenant_id = ? AND user_id = ?`)
    .bind(session.tenantId, targetUserId)
    .run();

  for (const dept of uniqueDepts) {
    await c.env.DB.prepare(
      `INSERT INTO user_department_permissions (tenant_id, user_id, department_code, granted_by_user_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(tenant_id, user_id, department_code) DO NOTHING`,
    )
      .bind(session.tenantId, targetUserId, dept, session.sub)
      .run();
  }

  return c.json({ ok: true, data: { userId: targetUserId, departments: uniqueDepts } });
});

/**
 * Super Admin Only: Reset/update password for any user in the tenant.
 */
app.put("/api/v1/admin/users/:id/password", requireAuth, requireSuperAdmin, async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const targetUserId = c.req.param("id");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = ResetUserPasswordInputSchema.safeParse(body);
  if (!parsed.success || !targetUserId) {
    return c.json(
      { ok: false, error: { code: "INVALID_PASSWORD", message: "Geçerli bir yeni şifre girilmelidir.", retryable: false } },
      422,
    );
  }

  const targetUser = await c.env.DB.prepare(
    `SELECT id FROM users WHERE id = ? AND tenant_id = ? LIMIT 1`,
  )
    .bind(targetUserId, session.tenantId)
    .first<{ id: string }>();

  if (!targetUser) {
    return c.json(
      { ok: false, error: { code: "USER_NOT_FOUND", message: "Kullanıcı bulunamadı.", retryable: false } },
      404,
    );
  }

  const { hashHex, saltHex } = await hashPasswordPbkdf2(parsed.data.password);
  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(hashHex, saltHex, nowIso, targetUserId, session.tenantId)
    .run();

  return c.json({ ok: true, data: { userId: targetUserId, updated: true } });
});

/**
 * Super Admin Only: Update user profile (fullName, email, phoneE164, role, optional password).
 */
app.put("/api/v1/admin/users/:id", requireAuth, requireSuperAdmin, async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const targetUserId = c.req.param("id");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = UpdateUserInputSchema.safeParse(body);
  if (!parsed.success || !targetUserId) {
    const firstIssue = parsed.success ? "Geçersiz kullanıcı bilgisi." : (parsed.error.issues[0]?.message ?? "Geçersiz kullanıcı bilgisi.");
    return c.json(
      { ok: false, error: { code: "INVALID_USER_UPDATE", message: firstIssue, retryable: false } },
      422,
    );
  }

  const targetUser = await c.env.DB.prepare(
    `SELECT id, username, role, is_active, created_at FROM users WHERE id = ? AND tenant_id = ? LIMIT 1`,
  )
    .bind(targetUserId, session.tenantId)
    .first<{ id: string; username: string; role: "super_admin" | "staff"; is_active: number; created_at: string }>();

  if (!targetUser) {
    return c.json(
      { ok: false, error: { code: "USER_NOT_FOUND", message: "Kullanıcı bulunamadı.", retryable: false } },
      404,
    );
  }

  const nextFullName = parsed.data.fullName.trim();
  const nextEmail = parsed.data.email?.trim() ? parsed.data.email.trim().toLowerCase() : null;
  const nextPhone = parsed.data.phoneE164?.trim() ? parsed.data.phoneE164.trim() : null;
  const nextRole = targetUserId === session.sub ? targetUser.role : (parsed.data.role ?? targetUser.role);
  const nextPassword = parsed.data.password && parsed.data.password.length > 0 ? parsed.data.password : null;
  const nowIso = new Date().toISOString();

  if (nextPassword) {
    const { hashHex, saltHex } = await hashPasswordPbkdf2(nextPassword);
    await c.env.DB.prepare(
      `UPDATE users
       SET full_name = ?, email = ?, phone_e164 = ?, role = ?, password_hash = ?, password_salt = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`,
    )
      .bind(nextFullName, nextEmail, nextPhone, nextRole, hashHex, saltHex, nowIso, targetUserId, session.tenantId)
      .run();
  } else {
    await c.env.DB.prepare(
      `UPDATE users
       SET full_name = ?, email = ?, phone_e164 = ?, role = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`,
    )
      .bind(nextFullName, nextEmail, nextPhone, nextRole, nowIso, targetUserId, session.tenantId)
      .run();
  }

  return c.json({
    ok: true,
    data: {
      user: {
        id: targetUser.id,
        tenantId: session.tenantId,
        username: targetUser.username,
        fullName: nextFullName,
        ...(nextEmail ? { email: nextEmail } : {}),
        ...(nextPhone ? { phoneE164: nextPhone } : {}),
        role: nextRole,
        isActive: targetUser.is_active === 1,
        createdAtIso: targetUser.created_at,
      },
    },
  });
});

/**
 * Super Admin Only: Suspend a user and immediately revoke all of their active sessions.
 */
app.post("/api/v1/admin/users/:id/suspend", requireAuth, requireSuperAdmin, async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const targetUserId = c.req.param("id");
  if (!targetUserId || targetUserId === session.sub) {
    return c.json(
      { ok: false, error: { code: "INVALID_TARGET", message: "Kendi yönetici hesabınızı askıya alamazsınız.", retryable: false } },
      400,
    );
  }

  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE users SET is_active = 0, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(nowIso, targetUserId, session.tenantId)
    .run();

  await c.env.DB.prepare(
    `UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND tenant_id = ? AND revoked_at IS NULL`,
  )
    .bind(nowIso, targetUserId, session.tenantId)
    .run();

  return c.json({ ok: true, data: { suspendedUserId: targetUserId, isActive: false } });
});

/**
 * Super Admin Only: Reactivate a suspended user.
 */
app.post("/api/v1/admin/users/:id/activate", requireAuth, requireSuperAdmin, async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const targetUserId = c.req.param("id");
  if (!targetUserId) {
    return c.json(
      { ok: false, error: { code: "INVALID_TARGET", message: "Geçersiz kullanıcı kimliği.", retryable: false } },
      400,
    );
  }

  await c.env.DB.prepare(
    `UPDATE users SET is_active = 1, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(new Date().toISOString(), targetUserId, session.tenantId)
    .run();

  return c.json({ ok: true, data: { activatedUserId: targetUserId, isActive: true } });
});

/**
 * Channels: List configured connections for the authenticated tenant (credentials are never returned).
 */
app.get("/api/v1/channels", requireAuth, async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const rows = await c.env.DB.prepare(
    `SELECT id, tenant_id, category, provider_code, label, is_enabled, created_at, updated_at
     FROM channel_connections WHERE tenant_id = ? ORDER BY created_at DESC`,
  )
    .bind(session.tenantId)
    .all<{
      id: string;
      tenant_id: string;
      category: "ecommerce" | "marketplace" | "accounting" | "shipping";
      provider_code: string;
      label: string;
      is_enabled: number;
      created_at: string;
      updated_at: string;
    }>();

  const channels = rows.results.map((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    category: r.category,
    providerCode: r.provider_code,
    label: r.label,
    status: r.is_enabled === 1 ? ("connected" as const) : ("pending" as const),
    lastSyncText: `Şifreli kayıt (${r.updated_at.slice(0, 10)})`,
  }));

  return c.json({ ok: true, data: { channels } });
});

/**
 * Channels: Create a new channel connection with AES-256-GCM encrypted credentials in D1.
 */
app.post("/api/v1/channels", requireAuth, requireDepartment("channels"), async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "SERVER_MISCONFIGURED", message: "Veritabanı veya ENCRYPTION_KEY yapılandırılmamış.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = CreateChannelConnectionInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "INVALID_CHANNEL_INPUT", message: "Kanal etiketi, altyapı kodu ve API anahtarı zorunludur.", retryable: false } },
      422,
    );
  }

  const secretPayload = JSON.stringify({
    ...(parsed.data.baseUrl ? { baseUrl: parsed.data.baseUrl.trim() } : {}),
    apiKey: parsed.data.apiKey.trim(),
    ...(parsed.data.apiSecret ? { apiSecret: parsed.data.apiSecret.trim() } : {}),
    ...(parsed.data.storeCode ? { storeCode: parsed.data.storeCode.trim() } : {}),
  });

  const encrypted = await encryptAesGcm(secretPayload, c.env.ENCRYPTION_KEY);
  const channelId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO channel_connections (id, tenant_id, category, provider_code, label, encrypted_credentials, encryption_iv, is_enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind(
      channelId,
      session.tenantId,
      parsed.data.category,
      parsed.data.providerCode,
      parsed.data.label.trim(),
      encrypted.ciphertextBase64Url,
      encrypted.ivBase64Url,
      nowIso,
      nowIso,
    )
    .run();

  await c.env.DB.prepare(
    `INSERT INTO audit_logs (id, tenant_id, correlation_id, actor, action, target_type, target_id, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      session.tenantId,
      c.get("correlationId"),
      session.username,
      "channel.created",
      "channel_connection",
      channelId,
      JSON.stringify({ providerCode: parsed.data.providerCode, category: parsed.data.category }),
    )
    .run();

  return c.json(
    {
      ok: true,
      data: {
        channel: {
          id: channelId,
          tenantId: session.tenantId,
          category: parsed.data.category,
          providerCode: parsed.data.providerCode,
          label: parsed.data.label.trim(),
          status: "connected" as const,
          lastSyncText: `Şifreli kayıt (${nowIso.slice(0, 10)})`,
        },
      },
    },
    201,
  );
});

/**
 * Channels: Remove a channel connection scoped strictly to the authenticated tenant.
 */
app.delete("/api/v1/channels/:id", requireAuth, requireDepartment("channels"), async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "DB_UNAVAILABLE", message: "Database binding is not configured.", retryable: true } },
      503,
    );
  }

  const session = c.get("session");
  const channelId = c.req.param("id");
  if (!channelId) {
    return c.json(
      { ok: false, error: { code: "INVALID_CHANNEL_ID", message: "Geçersiz kanal kimliği.", retryable: false } },
      400,
    );
  }

  await c.env.DB.prepare(`DELETE FROM channel_connections WHERE id = ? AND tenant_id = ?`)
    .bind(channelId, session.tenantId)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO audit_logs (id, tenant_id, correlation_id, actor, action, target_type, target_id, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      session.tenantId,
      c.get("correlationId"),
      session.username,
      "channel.deleted",
      "channel_connection",
      channelId,
      null,
    )
    .run();

  return c.json({ ok: true, data: { deletedChannelId: channelId } });
});

/**
 * Protected Queue Event Ingestion: tenantId is enforced from signed JWT (Rule 20).
 */
app.post("/api/v1/events", requireAuth, async (c) => {
  const session = c.get("session");
  const body: unknown = await c.req.json().catch(() => null);
  const parsedEvent = QueueEventSchema.safeParse(body);
  if (!parsedEvent.success) {
    return c.json(
      {
        ok: false,
        error: {
          code: "INVALID_EVENT_PAYLOAD",
          message: "Event payload does not conform to shared-contracts QueueEventSchema.",
          retryable: false,
        },
      },
      422,
    );
  }

  if (parsedEvent.data.tenantId !== session.tenantId) {
    return c.json(
      {
        ok: false,
        error: {
          code: "TENANT_MISMATCH",
          message: "Authenticated tenant does not match event payload tenantId.",
          retryable: false,
        },
      },
      403,
    );
  }

  if (c.env.SYNC_QUEUE) {
    await c.env.SYNC_QUEUE.send(parsedEvent.data);
  }

  return c.json(
    {
      ok: true,
      data: {
        queued: Boolean(c.env.SYNC_QUEUE),
        eventId: parsedEvent.data.eventId,
        idempotencyKey: parsedEvent.data.idempotencyKey,
      },
    },
    202,
  );
});

/**
 * Connect Department Proxy -> Dedicated workers/erp-connect Service Binding.
 * Enforces JWT authentication, 'connect' department RBAC, and tenant isolation.
 */
app.all("/api/v1/connect/*", requireAuth, requireDepartment("connect"), async (c) => {
  if (!c.env.ERP_CONNECT) {
    return c.json(
      {
        ok: false,
        error: {
          code: "ERP_CONNECT_UNBOUND",
          message: "ERP Connect servisi henüz bağlı değil (omni-commerce-erp-connect dağıtılmalı).",
          retryable: true,
        },
      },
      503,
    );
  }

  const session = c.get("session");
  const incomingUrl = new URL(c.req.url);
  const subPath = incomingUrl.pathname.replace(/^\/api\/v1\/connect/, "") || "/health";
  const method = c.req.method.toUpperCase();

  const isAdminOnlyConnectAction =
    (method === "POST" && /^\/connections\/?$/.test(subPath)) ||
    (method === "DELETE" && /^\/connections\/[^/]+\/?$/.test(subPath)) ||
    (method === "POST" && /^\/connections\/[^/]+\/(auto-sync|test)\/?$/.test(subPath)) ||
    (method === "POST" && /^\/outbox\/clear\/?$/.test(subPath)) ||
    (method === "POST" && /^\/storefronts\/?$/.test(subPath)) ||
    (method === "DELETE" && /^\/storefronts\/[^/]+\/?$/.test(subPath)) ||
    (method === "PUT" && /^\/storefronts\/[^/]+\/(rest-v1|dealer-group)\/?$/.test(subPath)) ||
    (method === "POST" && /^\/storefronts\/[^/]+\/test\/?$/.test(subPath));

  if (isAdminOnlyConnectAction && session.role !== "super_admin") {
    return c.json(
      {
        ok: false,
        error: {
          code: "FORBIDDEN",
          message: "ERP ve mağaza bağlantı ayarlarını yalnızca tam yetkili yöneticiler değiştirebilir.",
          retryable: false,
        },
      },
      403,
    );
  }

  const targetUrl = `https://erp-connect.internal/internal${subPath}${incomingUrl.search}`;

  const headers = new Headers();
  const contentType = c.req.header("content-type");
  if (contentType) headers.set("content-type", contentType);
  headers.set("x-internal-gateway", "omni-api-gateway");
  headers.set("x-internal-tenant-id", session.tenantId);
  headers.set("x-internal-actor", session.username);
  headers.set("x-correlation-id", c.get("correlationId"));

  const init: RequestInit = {
    method,
    headers,
  };
  if (method !== "GET" && method !== "HEAD") {
    init.body = await c.req.text();
  }

  const upstream = await c.env.ERP_CONNECT.fetch(targetUrl, init);
  const responseBody = await upstream.text();
  return new Response(responseBody, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
    },
  });
});

export default app;
