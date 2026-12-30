import { decryptAesGcm, encryptAesGcm } from "@omni-commerce/core-security";

export async function sealSecret(plaintext: string, encryptionKey: string): Promise<string> {
  const enc = await encryptAesGcm(plaintext, encryptionKey);
  return JSON.stringify(enc);
}

export async function unsealSecret(blob: string, encryptionKey: string): Promise<string> {
  const parsed = JSON.parse(blob) as {
    ciphertextBase64Url?: string;
    ivBase64Url?: string;
    ciphertext?: string;
    iv?: string;
  };
  const ct = parsed.ciphertextBase64Url ?? parsed.ciphertext ?? "";
  const iv = parsed.ivBase64Url ?? parsed.iv ?? "";
  return decryptAesGcm(ct, iv, encryptionKey);
}

export const ENCRYPTED_LABEL_PREFIX = "enc:v1:";

export async function sealLabelPayload(payload: string, encryptionKey: string): Promise<string> {
  return `${ENCRYPTED_LABEL_PREFIX}${await sealSecret(payload, encryptionKey)}`;
}

export async function unsealLabelPayload(stored: string, encryptionKey: string): Promise<string | null> {
  if (!stored) return null;
  if (!stored.startsWith(ENCRYPTED_LABEL_PREFIX)) return stored;
  try {
    const plain = await unsealSecret(stored.slice(ENCRYPTED_LABEL_PREFIX.length), encryptionKey);
    return plain || null;
  } catch {
    return null;
  }
}

export function maskSecretValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "****";
  if (trimmed.length <= 6) return "****";
  return `${trimmed.slice(0, 3)}...${trimmed.slice(-3)}`;
}
