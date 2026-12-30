/**
 * Shared T-Soft REST v1 token manager (D1-backed, AES-GCM encrypted, per-request single-flight).
 * Edge/V8-compatible: uses only Web Crypto API and standard fetch (Rule 17).
 * Never logs or exposes token, password, or username in error messages (Rule 10 & 23).
 */

import { decryptAesGcm, encryptAesGcm, sha256Hex, timingSafeEqual } from "./index.js";

export const TSOFT_REST_DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
export const TSOFT_REST_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const TSOFT_REST_REFRESH_MARGIN_MS = 10 * 60 * 1000;
export const TSOFT_REST_MIN_RELOGIN_AGE_MS = 60 * 1000;
export const TSOFT_REST_AUTH_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

export interface TsoftRestTokenD1Statement {
  bind(...values: unknown[]): TsoftRestTokenD1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface TsoftRestTokenD1Database {
  prepare(query: string): TsoftRestTokenD1Statement;
}

export interface TsoftRestTokenEntry {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly obtainedAtMs: number;
}

export interface TsoftRestTokenContext {
  readonly db: TsoftRestTokenD1Database | null | undefined;
  readonly tenantId: string;
  readonly encryptionKey: string;
  readonly inFlightLogins: Map<string, Promise<TsoftRestTokenEntry>>;
  readonly now?: () => number;
}

export function createTsoftRestTokenContext(params: {
  readonly db: TsoftRestTokenD1Database | null | undefined;
  readonly tenantId: string;
  readonly encryptionKey: string;
  readonly now?: () => number;
}): TsoftRestTokenContext {
  return {
    db: params.db,
    tenantId: params.tenantId,
    encryptionKey: params.encryptionKey,
    inFlightLogins: new Map<string, Promise<TsoftRestTokenEntry>>(),
    ...(params.now ? { now: params.now } : {}),
  };
}

interface MemoryTokenRecord {
  readonly token: string;
  readonly credHash: string;
  readonly expiresAtMs: number;
  readonly obtainedAtMs: number;
}

interface EncryptedTokenPayload {
  readonly token: string;
  readonly credHash: string;
}

interface EncryptedEnvelope {
  readonly ciphertextBase64Url: string;
  readonly ivBase64Url: string;
}

interface D1TokenRow {
  readonly token_encrypted?: unknown;
  readonly expires_at?: unknown;
  readonly obtained_at?: unknown;
}

interface AuthFailureBackoffRecord {
  readonly message: string;
  readonly retryAfterMs: number;
}

const MEMORY_TOKEN_CACHE = new Map<string, MemoryTokenRecord>();
const AUTH_FAILURE_BACKOFF_CACHE = new Map<string, AuthFailureBackoffRecord>();
const AUTH_FAILURE_BACKOFF_CODES = new Set(["AUI001", "AUI002", "AUI007", "AUI008", "AUI0010"]);

class TsoftLoginFailureError extends Error {
  readonly shouldBackoff: boolean;
  constructor(message: string, shouldBackoff: boolean) {
    super(message);
    this.shouldBackoff = shouldBackoff;
  }
}

export function clearTsoftRestTokenMemoryCache(): void {
  MEMORY_TOKEN_CACHE.clear();
  AUTH_FAILURE_BACKOFF_CACHE.clear();
}

export function normalizeTsoftRestDomain(rawDomain: string): string {
  return rawDomain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/\/+$/, "")
    .trim()
    .toLowerCase();
}

export async function computeTsoftRestCacheKey(storeDomain: string, username: string): Promise<string> {
  const domain = normalizeTsoftRestDomain(storeDomain);
  const user = username.trim();
  return sha256Hex(`${domain}|${user}`);
}

export async function computeTsoftRestCredHash(username: string, password: string): Promise<string> {
  return sha256Hex(`${username.trim()}|${password.trim()}`);
}

/**
 * Parses T-Soft REST v1 `expirationTime` into UTC epoch ms.
 * - No timezone in string -> treated as Turkey time (+03:00).
 * - Unreadable or in the past -> defaults to 12 hours from `nowMs`.
 * - Capped at most 24 hours from `nowMs`.
 */
export function parseTsoftExpirationMs(rawExp: unknown, nowMs = Date.now()): number {
  const fallback = nowMs + TSOFT_REST_DEFAULT_TTL_MS;
  const maxAllowed = nowMs + TSOFT_REST_MAX_TTL_MS;

  let parsedMs = Number.NaN;

  if (typeof rawExp === "number" && Number.isFinite(rawExp)) {
    if (rawExp > 1e12) {
      parsedMs = rawExp;
    } else if (rawExp > 1e9) {
      parsedMs = rawExp * 1000;
    }
  } else if (typeof rawExp === "string") {
    const trimmed = rawExp.trim();
    if (trimmed) {
      if (/^\d+$/.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isFinite(n)) {
          if (n > 1e12) {
            parsedMs = n;
          } else if (n > 1e9) {
            parsedMs = n * 1000;
          }
        }
      } else {
        const trDotMatch = /^(\d{2})[./](\d{2})[./](\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
        if (trDotMatch) {
          const [, dd, mm, yyyy, hh, min, ss = "00"] = trDotMatch;
          parsedMs = Date.parse(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+03:00`);
        } else {
          const isoNormalized = trimmed.replace(
            /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)/,
            "$1T$2",
          );
          const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(isoNormalized);
          if (!hasExplicitTz && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(isoNormalized)) {
            parsedMs = Date.parse(`${isoNormalized}+03:00`);
          } else if (hasExplicitTz) {
            parsedMs = Date.parse(isoNormalized);
          }
        }
      }
    }
  }

  if (!Number.isFinite(parsedMs) || parsedMs <= nowMs) {
    return fallback;
  }
  return Math.min(parsedMs, maxAllowed);
}

const NON_REFRESHABLE_AUI_CODES = new Set(["AUI001", "AUI002", "AUI007", "AUI011"]);
const NON_REFRESHABLE_AUI_REGEX = /\b(?:AUI001|AUI002|AUI007|AUI011)\b/i;

export function isTsoftTokenInvalidError(params: {
  readonly status?: number;
  readonly message?: string;
  readonly errorCodes?: readonly string[];
}): boolean {
  const msg = (params.message ?? "").trim();
  const codes = (params.errorCodes ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean);
  if (codes.some((c) => NON_REFRESHABLE_AUI_CODES.has(c)) || NON_REFRESHABLE_AUI_REGEX.test(msg)) {
    return false;
  }
  if (params.status === 401) {
    return true;
  }
  if (codes.some((c) => c.includes("AUI"))) {
    return true;
  }
  const lower = msg.toLowerCase();
  return lower.includes("token") || msg.toUpperCase().includes("AUI");
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function redactSecretStrings(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    const trimmed = s.trim();
    if (trimmed.length >= 2 && out.includes(trimmed)) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

function extractTsoftAuthErrorMessage(payload: Record<string, unknown>, secrets: readonly string[]): string {
  const rawMsg = payload.message;
  const items = Array.isArray(rawMsg) ? rawMsg : rawMsg ? [rawMsg] : [];
  const parts: string[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;
    const code = String(rec.code ?? "").trim();
    const texts = Array.isArray(rec.text)
      ? rec.text.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const singleText = typeof rec.text === "string" ? rec.text.trim() : "";
    const text = texts.length > 0 ? texts.join(" ") : singleText;
    if (code === "AUI002") {
      parts.push("Geçersiz REST v1 webservis kullanıcı adı veya şifre (AUI002).");
    } else if (code === "AUI007") {
      parts.push("Mağazada REST v1 webservis lisansı aktif değil (AUI007).");
    } else if (code === "AUI008") {
      parts.push("Webservis kullanıcısı pasif durumda (AUI008).");
    } else if (code === "AUI0010") {
      parts.push("Sunucu IP adresi REST v1 için yetkili değil (AUI0010).");
    } else if (code || text) {
      parts.push([code, text].filter(Boolean).join(": "));
    }
  }
  return redactSecretStrings(parts.join(" ").trim(), secrets);
}

function extractTsoftAuthErrorCodes(payload: Record<string, unknown>): string[] {
  const rawMsg = payload.message;
  const items = Array.isArray(rawMsg) ? rawMsg : rawMsg ? [rawMsg] : [];
  const codes: string[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;
    const code = String(rec.code ?? "").trim().toUpperCase();
    if (code) codes.push(code);
  }
  return codes;
}

function getNowMs(ctx: TsoftRestTokenContext): number {
  return ctx.now ? ctx.now() : Date.now();
}

function isEntryUsable(expiresAtMs: number, obtainedAtMs: number, nowMs: number): boolean {
  if (expiresAtMs <= nowMs) {
    return false;
  }
  if (expiresAtMs - TSOFT_REST_REFRESH_MARGIN_MS > nowMs) {
    return true;
  }
  return nowMs - obtainedAtMs < TSOFT_REST_MIN_RELOGIN_AGE_MS;
}

function getActiveAuthBackoff(backoffKey: string, nowMs: number): AuthFailureBackoffRecord | null {
  const rec = AUTH_FAILURE_BACKOFF_CACHE.get(backoffKey);
  if (!rec) return null;
  if (rec.retryAfterMs <= nowMs) {
    AUTH_FAILURE_BACKOFF_CACHE.delete(backoffKey);
    return null;
  }
  return rec;
}

async function readD1TokenRecord(
  ctx: TsoftRestTokenContext,
  cacheKey: string,
): Promise<MemoryTokenRecord | null> {
  if (!ctx.db || !ctx.tenantId || !ctx.encryptionKey) {
    return null;
  }
  try {
    const row = await ctx.db
      .prepare(
        `SELECT token_encrypted, expires_at, obtained_at
         FROM tsoft_rest_tokens
         WHERE tenant_id = ? AND cache_key = ?
         LIMIT 1`,
      )
      .bind(ctx.tenantId, cacheKey)
      .first<D1TokenRow>();

    if (!row || typeof row.token_encrypted !== "string" || !row.token_encrypted) {
      return null;
    }

    const envelope = JSON.parse(row.token_encrypted) as Partial<EncryptedEnvelope>;
    if (!envelope.ciphertextBase64Url || !envelope.ivBase64Url) {
      return null;
    }

    const plain = await decryptAesGcm(
      envelope.ciphertextBase64Url,
      envelope.ivBase64Url,
      ctx.encryptionKey,
    );
    const payload = JSON.parse(plain) as Partial<EncryptedTokenPayload>;
    if (typeof payload.token !== "string" || !payload.token || typeof payload.credHash !== "string" || !payload.credHash) {
      return null;
    }

    const expiresAtMs = typeof row.expires_at === "string" ? Date.parse(row.expires_at) : Number.NaN;
    const obtainedAtMs = typeof row.obtained_at === "string" ? Date.parse(row.obtained_at) : Number.NaN;
    if (!Number.isFinite(expiresAtMs) || !Number.isFinite(obtainedAtMs)) {
      return null;
    }

    return {
      token: payload.token,
      credHash: payload.credHash,
      expiresAtMs,
      obtainedAtMs,
    };
  } catch {
    return null;
  }
}

async function writeD1TokenRecord(
  ctx: TsoftRestTokenContext,
  cacheKey: string,
  record: MemoryTokenRecord,
  nowMs: number,
): Promise<void> {
  if (!ctx.db || !ctx.tenantId || !ctx.encryptionKey) {
    return;
  }
  try {
    const payloadJson = JSON.stringify({
      token: record.token,
      credHash: record.credHash,
    } satisfies EncryptedTokenPayload);
    const encrypted = await encryptAesGcm(payloadJson, ctx.encryptionKey);
    const tokenEncrypted = JSON.stringify(encrypted);
    const expiresAtIso = new Date(record.expiresAtMs).toISOString();
    const obtainedAtIso = new Date(record.obtainedAtMs).toISOString();
    const nowIso = new Date(nowMs).toISOString();

    await ctx.db
      .prepare(
        `INSERT INTO tsoft_rest_tokens (tenant_id, cache_key, token_encrypted, expires_at, obtained_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, cache_key) DO UPDATE SET
           token_encrypted = excluded.token_encrypted,
           expires_at = excluded.expires_at,
           obtained_at = excluded.obtained_at,
           updated_at = excluded.updated_at
         WHERE tsoft_rest_tokens.tenant_id = excluded.tenant_id`,
      )
      .bind(ctx.tenantId, cacheKey, tokenEncrypted, expiresAtIso, obtainedAtIso, nowIso)
      .run();

    await ctx.db
      .prepare(`DELETE FROM tsoft_rest_tokens WHERE tenant_id = ? AND expires_at <= ?`)
      .bind(ctx.tenantId, nowIso)
      .run();
  } catch {
    // Non-fatal: continue with in-memory token if D1 is unavailable or table is missing
  }
}

async function performTsoftRestLoginRequest(
  domain: string,
  username: string,
  password: string,
  nowMs: number,
): Promise<TsoftRestTokenEntry> {
  const url = `https://${domain}/rest1/auth/login/${encodeURIComponent(username)}`;
  const body = new URLSearchParams({ pass: password });
  const secrets = [username, encodeURIComponent(username), password];
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSecretStrings(rawMsg, secrets);
    throw new Error(`T-Soft REST v1 bağlantı hatası: ${safeMsg}`);
  }

  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`T-Soft REST v1 giriş yanıtı JSON değil (HTTP ${res.status}).`);
  }

  const dataArr = Array.isArray(json.data) ? json.data : json.data ? [json.data] : [];
  const first = asRecord(dataArr[0]);
  const token = typeof first?.token === "string" ? first.token.trim() : "";

  if (!res.ok || json.success === false || !token) {
    const detail =
      extractTsoftAuthErrorMessage(json, [...secrets, token]) ||
      `T-Soft REST v1 giriş hatası (HTTP ${res.status}).`;
    const codes = extractTsoftAuthErrorCodes(json);
    const shouldBackoff = res.status < 500 && codes.some((c) => AUTH_FAILURE_BACKOFF_CODES.has(c));
    throw new TsoftLoginFailureError(detail, shouldBackoff);
  }

  const expiresAtMs = parseTsoftExpirationMs(first?.expirationTime, nowMs);
  return {
    token,
    expiresAtMs,
    obtainedAtMs: nowMs,
  };
}

export async function getTsoftRestToken(
  ctx: TsoftRestTokenContext,
  params: {
    readonly storeDomain: string;
    readonly username: string;
    readonly password: string;
    readonly forceLogin?: boolean;
  },
): Promise<TsoftRestTokenEntry> {
  const domain = normalizeTsoftRestDomain(params.storeDomain);
  const user = params.username.trim();
  const pass = params.password.trim();
  if (!domain || !user || !pass) {
    throw new Error("T-Soft REST v1 mağaza adresi, kullanıcı adı ve şifre boş olamaz.");
  }

  const [cacheKey, credHash] = await Promise.all([
    computeTsoftRestCacheKey(domain, user),
    computeTsoftRestCredHash(user, pass),
  ]);
  const memKey = `${ctx.tenantId}|${cacheKey}`;
  const backoffKey = `${ctx.tenantId}|${cacheKey}|${credHash}`;
  const nowMs = getNowMs(ctx);

  if (!params.forceLogin) {
    const mem = MEMORY_TOKEN_CACHE.get(memKey);
    if (mem && timingSafeEqual(mem.credHash, credHash) && isEntryUsable(mem.expiresAtMs, mem.obtainedAtMs, nowMs)) {
      return {
        token: mem.token,
        expiresAtMs: mem.expiresAtMs,
        obtainedAtMs: mem.obtainedAtMs,
      };
    }
    const activeBackoff = getActiveAuthBackoff(backoffKey, nowMs);
    if (activeBackoff) {
      throw new Error(activeBackoff.message);
    }
  }

  const flightKey = params.forceLogin
    ? `force|${ctx.tenantId}|${cacheKey}|${credHash}`
    : `get|${ctx.tenantId}|${cacheKey}|${credHash}`;

  const existingFlight = ctx.inFlightLogins.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = (async (): Promise<TsoftRestTokenEntry> => {
    const currentNowMs = getNowMs(ctx);
    if (!params.forceLogin) {
      const memAgain = MEMORY_TOKEN_CACHE.get(memKey);
      if (
        memAgain &&
        timingSafeEqual(memAgain.credHash, credHash) &&
        isEntryUsable(memAgain.expiresAtMs, memAgain.obtainedAtMs, currentNowMs)
      ) {
        return {
          token: memAgain.token,
          expiresAtMs: memAgain.expiresAtMs,
          obtainedAtMs: memAgain.obtainedAtMs,
        };
      }

      const d1Rec = await readD1TokenRecord(ctx, cacheKey);
      if (
        d1Rec &&
        timingSafeEqual(d1Rec.credHash, credHash) &&
        isEntryUsable(d1Rec.expiresAtMs, d1Rec.obtainedAtMs, currentNowMs)
      ) {
        MEMORY_TOKEN_CACHE.set(memKey, d1Rec);
        return {
          token: d1Rec.token,
          expiresAtMs: d1Rec.expiresAtMs,
          obtainedAtMs: d1Rec.obtainedAtMs,
        };
      }

      const activeBackoff = getActiveAuthBackoff(backoffKey, currentNowMs);
      if (activeBackoff) {
        throw new Error(activeBackoff.message);
      }
    }

    let fresh: TsoftRestTokenEntry;
    try {
      fresh = await performTsoftRestLoginRequest(domain, user, pass, currentNowMs);
    } catch (err) {
      if (err instanceof TsoftLoginFailureError) {
        if (err.shouldBackoff) {
          AUTH_FAILURE_BACKOFF_CACHE.set(backoffKey, {
            message: err.message,
            retryAfterMs: currentNowMs + TSOFT_REST_AUTH_FAILURE_BACKOFF_MS,
          });
        }
        throw new Error(err.message);
      }
      throw err;
    }
    AUTH_FAILURE_BACKOFF_CACHE.delete(backoffKey);
    const record: MemoryTokenRecord = {
      token: fresh.token,
      credHash,
      expiresAtMs: fresh.expiresAtMs,
      obtainedAtMs: fresh.obtainedAtMs,
    };
    MEMORY_TOKEN_CACHE.set(memKey, record);
    await writeD1TokenRecord(ctx, cacheKey, record, currentNowMs);
    return fresh;
  })();

  ctx.inFlightLogins.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    ctx.inFlightLogins.delete(flightKey);
  }
}

export type TsoftRestTokenRefreshResult =
  | { readonly refreshed: true; readonly entry: TsoftRestTokenEntry }
  | { readonly refreshed: false; readonly reason: "recently_obtained" };

/**
 * Refreshes a rejected T-Soft REST v1 token:
 * 1) Re-checks D1 first: if a different valid token already exists for these credentials, reuses it without logging in.
 * 2) If the rejected token is newer than 60 seconds, refuses to re-login (returns `recently_obtained`).
 * 3) Otherwise performs a fresh login, saves to D1 + memory, and returns the new token.
 */
export async function refreshTsoftRestToken(
  ctx: TsoftRestTokenContext,
  params: {
    readonly storeDomain: string;
    readonly username: string;
    readonly password: string;
    readonly rejectedToken: string;
    readonly rejectedObtainedAtMs?: number;
  },
): Promise<TsoftRestTokenRefreshResult> {
  const domain = normalizeTsoftRestDomain(params.storeDomain);
  const user = params.username.trim();
  const pass = params.password.trim();
  if (!domain || !user || !pass) {
    throw new Error("T-Soft REST v1 mağaza adresi, kullanıcı adı ve şifre boş olamaz.");
  }

  const [cacheKey, credHash] = await Promise.all([
    computeTsoftRestCacheKey(domain, user),
    computeTsoftRestCredHash(user, pass),
  ]);
  const memKey = `${ctx.tenantId}|${cacheKey}`;
  const backoffKey = `${ctx.tenantId}|${cacheKey}|${credHash}`;
  const rejectedToken = params.rejectedToken.trim();
  const nowMs = getNowMs(ctx);

  // If memory already holds a newer, different valid token for the same credentials, reuse it.
  const memCurrent = MEMORY_TOKEN_CACHE.get(memKey);
  if (
    memCurrent &&
    timingSafeEqual(memCurrent.credHash, credHash) &&
    isEntryUsable(memCurrent.expiresAtMs, memCurrent.obtainedAtMs, nowMs) &&
    memCurrent.token !== rejectedToken
  ) {
    return {
      refreshed: true,
      entry: {
        token: memCurrent.token,
        expiresAtMs: memCurrent.expiresAtMs,
        obtainedAtMs: memCurrent.obtainedAtMs,
      },
    };
  }

  const flightKey = `refresh|${ctx.tenantId}|${cacheKey}|${credHash}|${rejectedToken}`;
  const existingFlight = ctx.inFlightLogins.get(flightKey);
  if (existingFlight) {
    const entry = await existingFlight;
    if (entry.token === rejectedToken) {
      return { refreshed: false, reason: "recently_obtained" };
    }
    return { refreshed: true, entry };
  }

  let didRefuseRecent = false;
  const promise = (async (): Promise<TsoftRestTokenEntry> => {
    const currentNowMs = getNowMs(ctx);

    // 1) Re-check D1 before logging in
    const d1Rec = await readD1TokenRecord(ctx, cacheKey);
    if (
      d1Rec &&
      timingSafeEqual(d1Rec.credHash, credHash) &&
      isEntryUsable(d1Rec.expiresAtMs, d1Rec.obtainedAtMs, currentNowMs) &&
      d1Rec.token !== rejectedToken
    ) {
      MEMORY_TOKEN_CACHE.set(memKey, d1Rec);
      return {
        token: d1Rec.token,
        expiresAtMs: d1Rec.expiresAtMs,
        obtainedAtMs: d1Rec.obtainedAtMs,
      };
    }

    // 2) Determine obtainedAtMs of rejectedToken; if < 60s old, do NOT re-login
    let rejectedObtainedAtMs = params.rejectedObtainedAtMs;
    if (rejectedObtainedAtMs === undefined && memCurrent && memCurrent.token === rejectedToken) {
      rejectedObtainedAtMs = memCurrent.obtainedAtMs;
    }
    if (rejectedObtainedAtMs === undefined && d1Rec && d1Rec.token === rejectedToken) {
      rejectedObtainedAtMs = d1Rec.obtainedAtMs;
    }

    if (
      rejectedObtainedAtMs !== undefined &&
      currentNowMs - rejectedObtainedAtMs < TSOFT_REST_MIN_RELOGIN_AGE_MS
    ) {
      didRefuseRecent = true;
      return {
        token: rejectedToken,
        expiresAtMs: memCurrent?.expiresAtMs ?? d1Rec?.expiresAtMs ?? currentNowMs,
        obtainedAtMs: rejectedObtainedAtMs,
      };
    }

    const activeBackoff = getActiveAuthBackoff(backoffKey, currentNowMs);
    if (activeBackoff) {
      throw new Error(activeBackoff.message);
    }

    // 3) Perform a fresh login
    let fresh: TsoftRestTokenEntry;
    try {
      fresh = await performTsoftRestLoginRequest(domain, user, pass, currentNowMs);
    } catch (err) {
      if (err instanceof TsoftLoginFailureError) {
        if (err.shouldBackoff) {
          AUTH_FAILURE_BACKOFF_CACHE.set(backoffKey, {
            message: err.message,
            retryAfterMs: currentNowMs + TSOFT_REST_AUTH_FAILURE_BACKOFF_MS,
          });
        }
        throw new Error(err.message);
      }
      throw err;
    }
    AUTH_FAILURE_BACKOFF_CACHE.delete(backoffKey);
    const record: MemoryTokenRecord = {
      token: fresh.token,
      credHash,
      expiresAtMs: fresh.expiresAtMs,
      obtainedAtMs: fresh.obtainedAtMs,
    };
    MEMORY_TOKEN_CACHE.set(memKey, record);
    await writeD1TokenRecord(ctx, cacheKey, record, currentNowMs);
    return fresh;
  })();

  ctx.inFlightLogins.set(flightKey, promise);
  try {
    const entry = await promise;
    if (didRefuseRecent || entry.token === rejectedToken) {
      return { refreshed: false, reason: "recently_obtained" };
    }
    return { refreshed: true, entry };
  } finally {
    ctx.inFlightLogins.delete(flightKey);
  }
}
