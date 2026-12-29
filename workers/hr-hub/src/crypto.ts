import {
  decryptAesGcm,
  encryptAesGcm,
  fromBase64Url,
} from "@omni-commerce/core-security";

const encoder = new TextEncoder();

/**
 * Encrypts sensitive HR fields (T.C. Kimlik No, salary) using AES-256-GCM.
 * Format: "v1:<ivBase64Url>:<ciphertextBase64Url>"
 */
export async function sealHrField(plaintext: string, encryptionKey: string): Promise<string> {
  const { ciphertextBase64Url, ivBase64Url } = await encryptAesGcm(plaintext, encryptionKey);
  return `v1:${ivBase64Url}:${ciphertextBase64Url}`;
}

/**
 * Decrypts a sealed HR field produced by sealHrField.
 */
export async function openHrField(sealed: string, encryptionKey: string): Promise<string> {
  const parts = sealed.split(":");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) {
    throw new Error("Şifreli alan formatı geçersiz.");
  }
  return decryptAesGcm(parts[2], parts[1], encryptionKey);
}

/**
 * Computes a keyed HMAC-SHA256 blind index for (tenantId, tcNo) so duplicate
 * T.C. Kimlik No records are blocked within a tenant without storing plaintext TCKN.
 */
export async function computeTcBlindIndex(
  tenantId: string,
  tcNo: string,
  encryptionKey: string,
): Promise<string> {
  const rawKey = fromBase64Url(encryptionKey);
  if (rawKey.byteLength !== 32) {
    throw new Error("ENCRYPTION_KEY 32 bayt (256-bit) base64url olmalıdır.");
  }
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    hmacKey,
    encoder.encode(`hr-tc-v1:${tenantId}:${tcNo.trim()}`),
  );
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
