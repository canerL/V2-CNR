/**
 * Edge/V8-compatible Web Crypto utilities (Cloudflare Workers + modern browsers).
 * Zero Node.js native dependencies (Rule 17).
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Cryptographically secure 6-digit OTP code (100000 - 999999).
 */
export function generateNumericOtp(): string {
  const random = new Uint32Array(1);
  crypto.getRandomValues(random);
  const value = 100000 + ((random[0] ?? 0) % 900000);
  return String(value);
}

/**
 * PBKDF2-SHA256 password hashing (100,000 iterations, random 16-byte salt).
 */
export async function hashPasswordPbkdf2(
  password: string,
  existingSaltHex?: string,
): Promise<{ readonly hashHex: string; readonly saltHex: string }> {
  const saltBytes = existingSaltHex
    ? new Uint8Array(
        (existingSaltHex.match(/.{1,2}/g) ?? []).map((byte) => Number.parseInt(byte, 16)),
      )
    : crypto.getRandomValues(new Uint8Array(16));

  const saltHex =
    existingSaltHex ??
    Array.from(saltBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

  const baseKey = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const derivedBits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations: 100_000, hash: "SHA-256" },
    baseKey,
    256,
  );
  const hashHex = Array.from(new Uint8Array(derivedBits))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return { hashHex, saltHex };
}

export async function verifyPasswordPbkdf2(
  password: string,
  expectedHashHex: string,
  saltHex: string,
): Promise<boolean> {
  const { hashHex } = await hashPasswordPbkdf2(password, saltHex);
  return timingSafeEqual(hashHex, expectedHashHex);
}

/**
 * Rule 10: AES-256-GCM encryption for marketplace/e-commerce/accounting credentials.
 * keyBase64Url must decode to exactly 32 bytes (256 bits).
 */
async function importAesKey(keyBase64Url: string, usage: KeyUsage[]): Promise<CryptoKey> {
  const rawKey = fromBase64Url(keyBase64Url);
  if (rawKey.byteLength !== 32) {
    throw new Error("ENCRYPTION_KEY must be a 32-byte (256-bit) base64url string.");
  }
  return crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, usage);
}

export async function encryptAesGcm(
  plaintext: string,
  keyBase64Url: string,
): Promise<{ readonly ciphertextBase64Url: string; readonly ivBase64Url: string }> {
  const key = await importAesKey(keyBase64Url, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext));
  return {
    ciphertextBase64Url: toBase64Url(new Uint8Array(encrypted)),
    ivBase64Url: toBase64Url(iv),
  };
}

export async function decryptAesGcm(
  ciphertextBase64Url: string,
  ivBase64Url: string,
  keyBase64Url: string,
): Promise<string> {
  const key = await importAesKey(keyBase64Url, ["decrypt"]);
  const iv = fromBase64Url(ivBase64Url);
  const ciphertext = fromBase64Url(ciphertextBase64Url);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  return decoder.decode(decrypted);
}

export async function signJwtHs256(payload: Record<string, unknown>, secret: string): Promise<string> {
  const headerPart = toBase64Url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payloadPart = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerPart}.${payloadPart}`;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
}

export async function verifyJwtHs256(token: string, secret: string): Promise<unknown | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) return null;

  const signingInput = `${headerPart}.${payloadPart}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expectedSig = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  const expectedPart = toBase64Url(new Uint8Array(expectedSig));
  if (!timingSafeEqual(signaturePart, expectedPart)) return null;

  try {
    const decoded = decoder.decode(fromBase64Url(payloadPart));
    return JSON.parse(decoded) as unknown;
  } catch {
    return null;
  }
}

const SENSITIVE_KEY_PATTERN =
  /(password|secret|token|apikey|api_key|authorization|cookie|otp|pin|tax|identity|phone|email|credential)/i;

export function maskSensitiveData(input: unknown): unknown {
  if (input === null || input === undefined) return input;
  if (Array.isArray(input)) {
    return input.map((item) => maskSensitiveData(item));
  }
  if (typeof input === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = "[REDACTED]";
      } else {
        output[key] = maskSensitiveData(value);
      }
    }
    return output;
  }
  return input;
}

export interface StructuredMaskedLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function createMaskedLogger(service: string, correlationId: string): StructuredMaskedLogger {
  const emit = (level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) => {
    const entry = {
      level,
      service,
      correlationId,
      message,
      timestampIso: new Date().toISOString(),
      ...(meta ? { meta: maskSensitiveData(meta) } : {}),
    };
    console[level](JSON.stringify(entry));
  };

  return {
    info: (message, meta) => emit("info", message, meta),
    warn: (message, meta) => emit("warn", message, meta),
    error: (message, meta) => emit("error", message, meta),
  };
}

export {
  TSOFT_REST_DEFAULT_TTL_MS,
  TSOFT_REST_MAX_TTL_MS,
  TSOFT_REST_MIN_RELOGIN_AGE_MS,
  TSOFT_REST_REFRESH_MARGIN_MS,
  clearTsoftRestTokenMemoryCache,
  computeTsoftRestCacheKey,
  computeTsoftRestCredHash,
  createTsoftRestTokenContext,
  getTsoftRestToken,
  isTsoftTokenInvalidError,
  normalizeTsoftRestDomain,
  parseTsoftExpirationMs,
  refreshTsoftRestToken,
  type TsoftRestTokenContext,
  type TsoftRestTokenD1Database,
  type TsoftRestTokenD1Statement,
  type TsoftRestTokenEntry,
  type TsoftRestTokenRefreshResult,
} from "./tsoft-rest-token.js";
