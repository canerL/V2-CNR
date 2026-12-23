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

export function maskSecretValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "****";
  if (trimmed.length <= 6) return "****";
  return `${trimmed.slice(0, 3)}...${trimmed.slice(-3)}`;
}
