/**
 * Pure client-side ZPL II -> Canvas PNG renderer & Code128 SVG generator.
 * 100% offline (zero external API calls, KVKK-compliant).
 * Supports ^LH, ^PW/^LL, ^FW, ^LR, ^FO/^FT, ^FR (Field Reverse),
 * ^A/^A@/^CF font metrics, ^FB multi-line wrapping, ^GB boxes/lines/rounded corners,
 * ^BC Code128 (Auto Subset B/C, N/R/I/B), ^B3 Code39,
 * ^BX Data Matrix, ^BQ QR Code, ^B7 PDF417, ^BD MaxiCode (100% local via bwip-js),
 * ^GF ASCII Hex + RLE + :B64: + :Z64: (zlib via DecompressionStream),
 * ^FH UTF-8 hex escapes, label sizing (4x4, 4x3.1, 4x6) and canvas rotation.
 */

import bwipjs from "bwip-js/generic";
import { loadPrinterPreferences, type ZplPrintQualitySettings } from "./printerPrefs";

export interface Zpl2dNormalizedRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface ZplRenderOptions {
  readonly min2dBarcodes?: number;
  readonly minLinearBarcodes?: number;
  readonly targetIdentifiers?: readonly string[];
  readonly requireBarcodeMatch?: boolean;
  readonly requireLinearBarcodeMatch?: boolean;
  readonly rejectAmbiguousMultiLabel?: boolean;
}

export interface ZplRenderResult {
  readonly ok: boolean;
  readonly dataUrl: string;
  readonly error?: string;
  readonly warnings?: readonly string[];
  readonly labelCount?: number;
  readonly rendered2dCount: number;
  readonly renderedLinearCount?: number;
  readonly imageWidthPx?: number;
  readonly imageHeightPx?: number;
  readonly barcodes2dBounds?: readonly Zpl2dNormalizedRect[];
  readonly barcodesLinearBounds?: readonly Zpl2dNormalizedRect[];
}

export function buildZplRenderOptionsForLabel(label: {
  readonly source?: string | undefined;
  readonly cargo?: string | undefined;
  readonly zplSize?: string | undefined;
  readonly zplRotation?: number | undefined;
  readonly trackingNumber?: string | undefined;
  readonly rawOrderCode?: string | undefined;
  readonly orderCode?: string | undefined;
  readonly dhlReference?: string | undefined;
  readonly dhlPieceBarcode?: string | undefined;
  readonly shipmentPackageId?: string | undefined;
}): ZplRenderOptions {
  const src = (label.source || "").trim();
  const isOfficialCarrierSource = src.length > 0;
  const normRot = ((((label.zplRotation ?? 0) % 360) + 360) % 360);
  const normSize = (label.zplSize || "").trim().toLowerCase();
  const isHepsiJetOfficial4x31 =
    /hepsijet\s+resmi/i.test(src) &&
    normSize === "4x3.1" &&
    normRot === 270;
  const isHepsiburadaOrtak = /hepsiburada\s+ortak/i.test(src);
  const isTrendyolOrtak = /trendyol\s+ortak/i.test(src);
  const isDhlOrMng = /\b(dhl|mng)\b/i.test(src);

  const tracking = (label.trackingNumber || "").trim();
  const seen = new Set<string>();
  const targetIdentifiers: string[] = [];
  if (tracking.length >= 4) {
    targetIdentifiers.push(tracking);
  } else {
    // A parent order code alone cannot identify a specific HepsiJet package.
    // For T-Soft the worker supplies its verified delivery reference as trackingNumber.
    let fallbackCandidates = [label.shipmentPackageId, label.rawOrderCode, label.orderCode];
    if (isHepsiJetOfficial4x31 && label.shipmentPackageId?.trim()) fallbackCandidates = [];
    else if (isHepsiburadaOrtak || isTrendyolOrtak) fallbackCandidates = [label.shipmentPackageId];
    else if (isHepsiJetOfficial4x31 || isDhlOrMng) fallbackCandidates = [label.rawOrderCode, label.orderCode];
    for (const raw of fallbackCandidates) {
      const val = (raw || "").trim();
      if (val.length >= 4 && !seen.has(val)) {
        seen.add(val);
        targetIdentifiers.push(val);
      }
    }
  }

  if (isDhlOrMng) {
    for (const raw of [label.dhlPieceBarcode, label.dhlReference]) {
      const id = raw?.trim();
      if (id && id.length >= 4 && !targetIdentifiers.includes(id)) targetIdentifiers.push(id);
    }
  }
  return {
    ...(isHepsiJetOfficial4x31 ? { min2dBarcodes: 2, minLinearBarcodes: 1, requireLinearBarcodeMatch: true } : {}),
    ...(targetIdentifiers.length > 0 ? { targetIdentifiers } : {}),
    ...(tracking.length >= 4 || isOfficialCarrierSource ? { requireBarcodeMatch: true } : {}),
    rejectAmbiguousMultiLabel: true,
  };
}

const CLIP_ERROR_MSG =
  "Kare barkod etiket sınırlarının dışında kaldığı için yazdırma durduruldu. Lütfen etiket ölçülerini ve baskı ayarlarını kontrol edin.";

const LINEAR_CLIP_ERROR_MSG =
  "Çizgili barkod etiket sınırlarının dışında kaldığı için yazdırma durduruldu. Lütfen etiket ölçülerini ve baskı ayarlarını kontrol edin.";

const MISSING_DATA_ERROR_MSG =
  "Resmi kargo etiketindeki kare barkod verisi eksik olduğu için yazdırma durduruldu. Lütfen etiketi kontrol edin.";

const MISSING_LINEAR_DATA_ERROR_MSG =
  "Resmi kargo etiketindeki çizgili barkod verisi eksik olduğu için yazdırma durduruldu. Lütfen etiketi kontrol edin.";

const INCOMPLETE_ZPL_ERROR_MSG =
  "Resmi kargo etiketi eksik veya yarım geldiği için yazdırma durduruldu. Lütfen etiketi kontrol edin veya API'den yenileyin.";

const OBSCURED_2D_ERROR_MSG =
  "Resmi kargo etiketindeki kare barkod son görüntüde okunamadığı veya üzeri kapandığı için yazdırma durduruldu. Lütfen etiketi kontrol edin.";

const OBSCURED_LINEAR_ERROR_MSG =
  "Resmi kargo etiketindeki çizgili barkod son görüntüde okunamadığı veya üzeri kapandığı için yazdırma durduruldu. Lütfen etiketi kontrol edin.";

const UNVERIFIABLE_PACKAGE_ERROR_MSG =
  "Seçilen paket için taşıyıcının resmi formatına uygun doğrulanabilir takip veya paket kimliği bulunamadığı için yazdırma durduruldu.";

const MISMATCH_LINEAR_BARCODE_ERROR_MSG =
  "HepsiJet etiketindeki çizgili barkod verisi seçilen paketin takip/barkod kimliğiyle tam eşleşmediği için yazdırma durduruldu. Kare barkod eşleşmesi tek başına yeterli değildir.";

const MISMATCH_SINGLE_LABEL_ERROR_MSG =
  "ZPL etiketindeki barkod verisi seçilen paketin takip/barkod kimliğiyle tam eşleşmediği için yazdırma durduruldu. Lütfen etiketi kontrol edin.";

const MISMATCH_MULTI_LABEL_ERROR_MSG =
  "Çoklu ZPL verisinde seçilen paketle tam eşleşen barkodlu etiket bulunamadığı için yazdırma durduruldu. Lütfen paketi kontrol edin.";

const AMBIGUOUS_MULTI_LABEL_ERROR_MSG =
  "Çoklu ZPL verisinde seçilen paketle birden fazla etiket eşleştiği için yazdırma belirsizlik nedeniyle durduruldu.";

// Keep the original pixels and scale. Only correct small margin overruns
// on a complete label. At 100% the print stage has 3 mm padding per side.
export function resolveZplPrintMargin(result: ZplRenderResult, margin: Parameters<typeof validatePrint2dBounds>[1]) {
  const check = validatePrint2dBounds(result, margin);
  const isClipError = check.error === CLIP_ERROR_MSG || check.error === LINEAR_CLIP_ERROR_MSG;
  if (check.ok || !result.ok || !result.dataUrl || !isClipError ||
      Math.abs(margin.offsetXMm) > 10 || Math.abs(margin.offsetYMm) > 10 ||
      !(margin.scalePct >= 70 && margin.scalePct <= 100)) {
    return { ...check, margin, adjusted: false };
  }
  // Preserve at least 1 mm around the full image, including linear codes.
  const scale = margin.scalePct / 100;
  const fit = (offset: number, edge: number) =>
    Math.max(1 - 3 * scale, Math.min(offset, edge - 1 - (edge - 3) * scale));
  const fitted = { ...margin, offsetXMm: fit(margin.offsetXMm, 100), offsetYMm: fit(margin.offsetYMm, 150) };
  const verified = validatePrint2dBounds(result, fitted);
  return { ...verified, margin: fitted, adjusted: verified.ok };
}

export function validatePrint2dBounds(
  result: ZplRenderResult,
  margin: { readonly offsetXMm: number; readonly offsetYMm: number; readonly scalePct: number },
): { readonly ok: boolean; readonly error?: string } {
  if (!result.ok) {
    return { ok: false, error: result.error || MISSING_DATA_ERROR_MSG };
  }
  const bounds2d = result.barcodes2dBounds ?? [];
  const boundsLinear = result.barcodesLinearBounds ?? [];
  const imgW = result.imageWidthPx ?? 0;
  const imgH = result.imageHeightPx ?? 0;
  if ((bounds2d.length === 0 && boundsLinear.length === 0) || imgW <= 0 || imgH <= 0) {
    return { ok: true };
  }
  const innerW = 94;
  const innerH = 144;
  const fitScale = Math.min(innerW / imgW, innerH / imgH);
  const drawnW = imgW * fitScale;
  const drawnH = imgH * fitScale;
  const imgLeft = 3 + (innerW - drawnW) / 2;
  const imgTop = 3 + (innerH - drawnH) / 2;
  const scaleFactor = (Number.isFinite(margin.scalePct) && margin.scalePct > 0 ? margin.scalePct : 100) / 100;
  const offX = Number.isFinite(margin.offsetXMm) ? margin.offsetXMm : 0;
  const offY = Number.isFinite(margin.offsetYMm) ? margin.offsetYMm : 0;
  const eps = 0.15;
  const checkList = (list: readonly Zpl2dNormalizedRect[], errorMsg: string) => {
    for (const b of list) {
      const physMinX = offX + (imgLeft + b.minX * drawnW) * scaleFactor;
      const physMaxX = offX + (imgLeft + b.maxX * drawnW) * scaleFactor;
      const physMinY = offY + (imgTop + b.minY * drawnH) * scaleFactor;
      const physMaxY = offY + (imgTop + b.maxY * drawnH) * scaleFactor;
      if (physMinX < -eps || physMinY < -eps || physMaxX > 100 + eps || physMaxY > 150 + eps) {
        return { ok: false as const, error: errorMsg };
      }
    }
    return null;
  };
  const err2d = checkList(bounds2d, CLIP_ERROR_MSG);
  if (err2d) return err2d;
  const errLinear = checkList(boundsLinear, LINEAR_CLIP_ERROR_MSG);
  if (errLinear) return errLinear;
  return { ok: true };
}

const CODE128_PATTERNS: readonly string[] = [
  "212222","222122","222221","121223","121322","131222","122213","122312","132212","221213",
  "221312","231212","112232","122132","122231","113222","123122","123221","223211","221132",
  "221231","213212","223112","312131","311222","321122","321221","312212","322112","322211",
  "212123","212321","232121","111323","131123","131321","112313","132113","132311","211313",
  "231113","231311","112133","112331","132131","113123","113321","133121","313121","211331",
  "231131","213113","213311","213131","311123","311321","331121","312113","312311","332111",
  "314111","221411","431111","111224","111422","121124","121421","141122","141221","112214",
  "112412","122114","122411","142112","142211","241211","221114","413111","241112","134111",
  "111242","121142","121241","114212","124112","124211","411212","421112","421211","212141",
  "214121","412121","111143","111341","131141","114113","114311","411113","411311","113141",
  "114131","311141","411131","211412","211214","211232","2331112",
];

/**
 * Encodes text using Code 128 Auto (automatically switches between Subset C for
 * digit pairs and Subset B for alphanumeric text, matching Zebra ^BC output width).
 */
function encodeCode128Auto(text: string): number[] {
  const clean = text.replace(/[^\x20-\x7e]/g, "");
  if (!clean) {
    return [104, 104 % 103, 106];
  }

  const isDigit = (idx: number): boolean => {
    const ch = clean.charCodeAt(idx);
    return ch >= 48 && ch <= 57;
  };

  const countDigitsFrom = (idx: number): number => {
    let n = 0;
    while (idx + n < clean.length && isDigit(idx + n)) n++;
    return n;
  };

  const codes: number[] = [];
  let i = 0;
  let mode: "B" | "C";

  const initialDigits = countDigitsFrom(0);
  if (initialDigits >= 4 || (initialDigits === clean.length && initialDigits >= 2 && initialDigits % 2 === 0)) {
    mode = "C";
    codes.push(105); // Start Code C
  } else {
    mode = "B";
    codes.push(104); // Start Code B
  }

  while (i < clean.length) {
    if (mode === "C") {
      if (i + 1 < clean.length && isDigit(i) && isDigit(i + 1)) {
        codes.push(Number(clean.slice(i, i + 2)));
        i += 2;
      } else {
        mode = "B";
        codes.push(100); // Switch to Code B
        codes.push(clean.charCodeAt(i) - 32);
        i += 1;
      }
    } else {
      const remDigits = countDigitsFrom(i);
      const canFinishInC = i + remDigits === clean.length && remDigits >= 4 && remDigits % 2 === 0;
      if (remDigits >= 6 || canFinishInC) {
        mode = "C";
        codes.push(99); // Switch to Code C
        codes.push(Number(clean.slice(i, i + 2)));
        i += 2;
      } else {
        codes.push(clean.charCodeAt(i) - 32);
        i += 1;
      }
    }
  }

  let checksum = codes[0] ?? 104;
  for (let pos = 1; pos < codes.length; pos++) {
    checksum += (codes[pos] ?? 0) * pos;
  }
  codes.push(checksum % 103);
  codes.push(106); // Stop
  return codes;
}

export function buildCode128Svg(text: string, height = 64, barWidth = 2): string {
  const safeText = text.trim() || "0000000000";
  const codes = encodeCode128Auto(safeText);
  const bars: string[] = [];
  let x = 10;
  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code] || "";
    for (let i = 0; i < pattern.length; i++) {
      const w = Number(pattern[i]) * barWidth;
      if (i % 2 === 0) {
        bars.push(`<rect x="${x}" y="0" width="${w}" height="${height}" fill="#000"/>`);
      }
      x += w;
    }
  }
  const totalWidth = x + 10;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${height}" width="100%" height="${height}" preserveAspectRatio="xMidYMid meet">${bars.join("")}</svg>`;
}

function decodeZplHex(raw: string, hexChar: string): string {
  if (!hexChar) return raw;
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === hexChar && i + 2 < raw.length) {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const ch = raw.charCodeAt(i);
    if (ch < 128) {
      bytes.push(ch);
    } else {
      const encoded = new TextEncoder().encode(raw[i] || "");
      for (const b of encoded) bytes.push(b);
    }
  }
  try {
    return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
  } catch {
    return raw;
  }
}

function stripZplBarcodeControlCodes(raw: string): string {
  return raw
    .replace(/^>[:;9]/, "")
    .replace(/>[5678]/g, "");
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function decompressZlib(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === "undefined") return null;
  try {
    const stream = new Blob([bytes as unknown as BlobPart])
      .stream()
      .pipeThrough(new DecompressionStream("deflate"));
    const buf = await Promise.race([
      new Response(stream).arrayBuffer(),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 1500)),
    ]);
    return buf ? new Uint8Array(buf) : null;
  } catch {
    return null;
  }
}

/**
 * Decodes plain ZPL ^GF ASCII Hex data including Zebra RLE compression.
 * Never feed :Z64: or :B64: into this function.
 */
function decodeZplGfAscii(data: string, totalBytes: number, bytesPerRow: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  if (bytesPerRow <= 0 || totalBytes <= 0) return out;
  const rowHexLen = bytesPerRow * 2;
  let hexRow = "";
  let prevRowHex = "0".repeat(rowHexLen);
  let outByteOffset = 0;

  const flushRow = (rowStr: string) => {
    const padded = rowStr.length >= rowHexLen ? rowStr.slice(0, rowHexLen) : rowStr.padEnd(rowHexLen, "0");
    prevRowHex = padded;
    for (let b = 0; b < bytesPerRow && outByteOffset < totalBytes; b++) {
      const v = parseInt(padded.slice(b * 2, b * 2 + 2), 16);
      out[outByteOffset++] = Number.isNaN(v) ? 0 : v;
    }
  };

  let repeatCount = 0;
  for (let i = 0; i < data.length && outByteOffset < totalBytes; i++) {
    const ch = data[i] || "";
    if (ch === "\r" || ch === "\n" || ch === " " || ch === "\t") continue;
    const code = ch.charCodeAt(0);
    if (code >= 71 && code <= 89) {
      repeatCount += code - 70;
      continue;
    }
    if (code >= 103 && code <= 122) {
      repeatCount += (code - 102) * 20;
      continue;
    }
    if (ch === ",") {
      flushRow(hexRow);
      hexRow = "";
      repeatCount = 0;
      continue;
    }
    if (ch === "!") {
      flushRow(hexRow.padEnd(rowHexLen, "F"));
      hexRow = "";
      repeatCount = 0;
      continue;
    }
    if (ch === ":") {
      const times = Math.max(1, repeatCount);
      for (let t = 0; t < times && outByteOffset < totalBytes; t++) {
        flushRow(prevRowHex);
      }
      hexRow = "";
      repeatCount = 0;
      continue;
    }
    if (/^[0-9A-Fa-f]$/.test(ch)) {
      const count = Math.max(1, repeatCount);
      repeatCount = 0;
      hexRow += ch.repeat(count);
      while (hexRow.length >= rowHexLen && outByteOffset < totalBytes) {
        flushRow(hexRow.slice(0, rowHexLen));
        hexRow = hexRow.slice(rowHexLen);
      }
    }
  }
  if (hexRow.length > 0 && outByteOffset < totalBytes) {
    flushRow(hexRow);
  }
  return out;
}

function normalizeZplGraphicName(raw: string): string {
  let name = raw.trim().toUpperCase();
  if (!name) name = "UNKNOWN";
  if (!/^[A-Z]:/.test(name)) name = `R:${name}`;
  if (!/\.[A-Z0-9]+$/.test(name)) name = `${name}.GRF`;
  return name;
}

function drawGfBitmap(
  ctx: CanvasRenderingContext2D,
  bytes: Uint8Array,
  curX: number,
  curY: number,
  totalBytes: number,
  bytesPerRow: number,
  reverse: boolean,
  isFieldTypeset: boolean,
  mx = 1,
  my = 1,
): void {
  const rows = Math.floor(Math.min(totalBytes, bytes.length) / bytesPerRow);
  const scaleX = Math.max(1, Math.min(10, Math.round(mx)));
  const scaleY = Math.max(1, Math.min(10, Math.round(my)));
  const baseY = isFieldTypeset ? curY - rows * scaleY : curY;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  if (reverse) {
    ctx.globalCompositeOperation = "difference";
    ctx.fillStyle = "#ffffff";
  } else {
    ctx.fillStyle = "#000000";
  }
  for (let r = 0; r < rows; r++) {
    for (let b = 0; b < bytesPerRow; b++) {
      const byteVal = bytes[r * bytesPerRow + b] ?? 0;
      if (byteVal === 0) continue;
      for (let bit = 0; bit < 8; bit++) {
        if ((byteVal & (0x80 >> bit)) !== 0) {
          ctx.fillRect(curX + (b * 8 + bit) * scaleX, baseY + r * scaleY, scaleX, scaleY);
        }
      }
    }
  }
  ctx.restore();
}

const ITF_PATTERNS: readonly string[] = [
  "00110", "10001", "01001", "11000", "00101",
  "10100", "01100", "00011", "10010", "01010",
];

const CODE39_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%";
const CODE39_PATTERNS: Readonly<Record<string, string>> = {
  "0": "000110100", "1": "100100001", "2": "001100001", "3": "101100000", "4": "000110001",
  "5": "100110000", "6": "001110000", "7": "000100101", "8": "100100100", "9": "001100100",
  A: "100001001", B: "001001001", C: "101001000", D: "000011001", E: "100011000",
  F: "001011000", G: "000001101", H: "100001100", I: "001001100", J: "000011100",
  K: "100000011", L: "001000011", M: "101000010", N: "000010011", O: "100010010",
  P: "001010010", Q: "000000111", R: "100000110", S: "001000110", T: "000010110",
  U: "110000001", V: "011000001", W: "111000000", X: "010010001", Y: "110010000",
  Z: "011010000", "-": "010000101", ".": "110000100", " ": "011000100", $: "010101000",
  "/": "010100010", "+": "010001010", "%": "000101010", "*": "010010100",
};

function encodeCode128Runs(text: string, moduleW: number): number[] {
  const codes = encodeCode128Auto(text);
  const runs: number[] = [];
  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code] || "";
    for (let i = 0; i < pattern.length; i++) {
      runs.push(Math.round(Number(pattern[i]) * moduleW));
    }
  }
  return runs;
}

function encodeInterleaved2of5Runs(
  rawText: string,
  moduleW: number,
  wideRatio: number,
  addCheckDigit: boolean,
): { readonly runs: number[]; readonly displayText: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  let digits = trimmed;
  if (addCheckDigit) {
    let sum = 0;
    for (let i = digits.length - 1, pos = 0; i >= 0; i--, pos++) {
      const d = digits.charCodeAt(i) - 48;
      sum += pos % 2 === 0 ? d * 3 : d;
    }
    digits += String((10 - (sum % 10)) % 10);
  }
  if (digits.length % 2 !== 0) {
    digits = `0${digits}`;
  }
  const narrow = Math.max(1, Math.round(moduleW));
  const wide = Math.max(narrow + 1, Math.round(moduleW * Math.max(2.0, Math.min(3.0, wideRatio))));
  const runs: number[] = [narrow, narrow, narrow, narrow];
  for (let i = 0; i < digits.length; i += 2) {
    const p1 = ITF_PATTERNS[digits.charCodeAt(i) - 48] || "00110";
    const p2 = ITF_PATTERNS[digits.charCodeAt(i + 1) - 48] || "00110";
    for (let k = 0; k < 5; k++) {
      runs.push(p1[k] === "1" ? wide : narrow);
      runs.push(p2[k] === "1" ? wide : narrow);
    }
  }
  runs.push(wide, narrow, narrow);
  return { runs, displayText: digits };
}

function encodeCode39Runs(
  rawText: string,
  moduleW: number,
  wideRatio: number,
  addCheckDigit: boolean,
): { readonly runs: number[]; readonly displayText: string } | null {
  const stripped = rawText.trim().replace(/^\*+|\*+$/g, "").toUpperCase();
  if (!stripped) return null;
  for (let i = 0; i < stripped.length; i++) {
    if (CODE39_ALPHABET.indexOf(stripped[i] || "") === -1) return null;
  }
  let encoded = stripped;
  if (addCheckDigit) {
    let sum = 0;
    for (let i = 0; i < encoded.length; i++) {
      sum += CODE39_ALPHABET.indexOf(encoded[i] || "0");
    }
    encoded += CODE39_ALPHABET[sum % 43] || "0";
  }
  const full = `*${encoded}*`;
  const narrow = Math.max(1, Math.round(moduleW));
  const wide = Math.max(narrow + 1, Math.round(moduleW * Math.max(2.0, Math.min(3.0, wideRatio))));
  const runs: number[] = [];
  for (let c = 0; c < full.length; c++) {
    const pat = CODE39_PATTERNS[full[c] || "*"];
    if (!pat) return null;
    for (let k = 0; k < pat.length; k++) {
      runs.push(pat[k] === "1" ? wide : narrow);
    }
    if (c < full.length - 1) {
      runs.push(narrow);
    }
  }
  return { runs, displayText: encoded };
}

function drawLinearRunsOnCanvas(
  ctx: CanvasRenderingContext2D,
  runs: readonly number[],
  text: string,
  x: number,
  y: number,
  moduleW: number,
  height: number,
  showText: boolean,
  textAbove: boolean,
): void {
  let cursor = Math.round(x);
  const topY = Math.round(y);
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = "#000000";
  for (let i = 0; i < runs.length; i++) {
    const w = runs[i] ?? 0;
    if (i % 2 === 0 && w > 0) {
      ctx.fillRect(cursor, topY, w, Math.round(height));
    }
    cursor += w;
  }
  if (showText) {
    const totalW = cursor - Math.round(x);
    const fontPx = Math.max(15, Math.min(26, Math.round(moduleW * 8.5)));
    ctx.font = `700 ${fontPx}px Consolas, "Courier New", monospace`;
    ctx.textAlign = "center";
    if (textAbove) {
      ctx.textBaseline = "bottom";
      ctx.fillText(text, Math.round(x) + totalW / 2, topY - 4);
    } else {
      ctx.textBaseline = "top";
      ctx.fillText(text, Math.round(x) + totalW / 2, topY + Math.round(height) + 4);
    }
    ctx.textAlign = "left";
  }
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function wrapFieldBlockLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const paragraphs = text.split(/\\&|\n/);
  const lines: string[] = [];
  for (const para of paragraphs) {
    if (lines.length >= maxLines) break;
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push("");
      continue;
    }
    let current = words[0] || "";
    for (let i = 1; i < words.length; i++) {
      const candidate = `${current} ${words[i]}`;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        if (lines.length >= maxLines) break;
        current = words[i] || "";
      }
    }
    if (lines.length < maxLines) {
      lines.push(current);
    }
  }
  return lines.slice(0, maxLines);
}

function parseZplSizeDots(sizeStr?: string): { widthDots: number; heightDots: number } | null {
  if (!sizeStr) return null;
  const m = sizeStr.trim().match(/^(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)$/i);
  if (!m) return null;
  const wIn = Number(m[1]);
  const hIn = Number(m[2]);
  if (!Number.isFinite(wIn) || !Number.isFinite(hIn) || wIn <= 0 || hIn <= 0) return null;
  return {
    widthDots: Math.min(1800, Math.max(300, Math.round(wIn * 203))),
    heightDots: Math.min(2600, Math.max(300, Math.round(hIn * 203))),
  };
}

interface Zpl2dParams {
  readonly cmd: "^BX" | "^BQ" | "^B7" | "^BD" | string;
  readonly orient: "N" | "R" | "I" | "B";
  readonly dmModuleDots?: number;
  readonly dmQuality?: number;
  readonly dmCols?: number;
  readonly dmRows?: number;
  readonly dmEscapeChar?: string;
  readonly dmAspect?: number;
  readonly qrModel?: 1 | 2;
  readonly qrMag?: number;
  readonly qrEcLevel?: "H" | "Q" | "M" | "L";
  readonly pdfRowHeight?: number;
  readonly pdfSecurity?: number;
  readonly pdfCols?: number;
  readonly pdfRows?: number;
  readonly pdfTruncate?: boolean;
  readonly maxiMode?: number;
}

interface BwipRawMatrix {
  readonly pixs?: readonly number[];
  readonly pixx?: number;
  readonly pixy?: number;
}

function parseZplQrFieldData(
  decoded: string,
  fallbackEc: "H" | "Q" | "M" | "L",
): { readonly text: string; readonly ecLevel: "H" | "Q" | "M" | "L" } {
  let rest = decoded;
  const mixedMatch = rest.match(/^D\d{4}[0-9A-Fa-f]{2},/);
  if (mixedMatch) {
    rest = rest.slice(mixedMatch[0].length);
  }
  const swMatch = rest.match(/^([HQML])([AM]),/);
  if (!swMatch) {
    return { text: rest, ecLevel: fallbackEc };
  }
  const ecLevel = swMatch[1] as "H" | "Q" | "M" | "L";
  const inputMode = swMatch[2];
  const body = rest.slice(swMatch[0].length);
  if (inputMode === "A") {
    return { text: body, ecLevel };
  }
  let out = "";
  let idx = 0;
  while (idx < body.length) {
    const modeChar = body[idx];
    if (modeChar === "B" && idx + 5 <= body.length && /^\d{4}$/.test(body.slice(idx + 1, idx + 5))) {
      const count = parseInt(body.slice(idx + 1, idx + 5), 10);
      const start = idx + 5;
      out += body.slice(start, start + count);
      idx = start + count;
      if (body[idx] === ",") idx += 1;
    } else if (modeChar === "N" || modeChar === "A" || modeChar === "K") {
      const nextComma = body.indexOf(",", idx + 1);
      if (nextComma === -1) {
        out += body.slice(idx + 1);
        break;
      }
      out += body.slice(idx + 1, nextComma);
      idx = nextComma + 1;
    } else {
      out += body.slice(idx);
      break;
    }
  }
  return { text: out, ecLevel };
}

function parseZplDataMatrixFieldData(
  decoded: string,
  quality: number,
  escapeChar: string,
): { readonly text: string; readonly hasFnc1: boolean } {
  const raw = decoded.replace(/\\&/g, "\r\n").replace(/\\\\/g, "\\");
  if (quality !== 200 || !escapeChar) {
    return { text: raw, hasFnc1: false };
  }
  let out = "";
  let hasFnc1 = false;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === escapeChar && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === escapeChar) {
        out += escapeChar;
        i += 1;
        continue;
      }
      if (next === "1") {
        out += "^FNC1";
        hasFnc1 = true;
        i += 1;
        continue;
      }
      if (next === "d" && i + 4 < raw.length && /^\d{3}$/.test(raw.slice(i + 2, i + 5))) {
        const code = parseInt(raw.slice(i + 2, i + 5), 10);
        if (code >= 0 && code <= 255) {
          out += String.fromCharCode(code);
          i += 4;
          continue;
        }
      }
    }
    out += raw[i];
  }
  return { text: out, hasFnc1 };
}

interface DotRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function compute2dBarcodeBounds(
  orient: "N" | "R" | "I" | "B",
  curX: number,
  curY: number,
  symW: number,
  symH: number,
  isFieldTypeset: boolean,
): DotRect {
  if (orient === "R") {
    return { minX: curX, minY: curY, maxX: curX + symH, maxY: curY + symW };
  }
  if (orient === "B") {
    const baseX = isFieldTypeset ? curX - symH : curX;
    const baseY = isFieldTypeset ? curY : curY + symW;
    return { minX: baseX, minY: baseY - symW, maxX: baseX + symH, maxY: baseY };
  }
  if (orient === "I") {
    const baseX = isFieldTypeset ? curX : curX + symW;
    const baseY = curY + symH;
    return { minX: baseX - symW, minY: baseY - symH, maxX: baseX, maxY: baseY };
  }
  const baseY = isFieldTypeset ? curY - symH : curY;
  return { minX: curX, minY: baseY, maxX: curX + symW, maxY: baseY + symH };
}

function rotateRectPx(rect: DotRect, srcW: number, srcH: number, normRot: number): DotRect {
  if (normRot === 90) {
    return {
      minX: srcH - rect.maxY,
      minY: rect.minX,
      maxX: srcH - rect.minY,
      maxY: rect.maxX,
    };
  }
  if (normRot === 180) {
    return {
      minX: srcW - rect.maxX,
      minY: srcH - rect.maxY,
      maxX: srcW - rect.minX,
      maxY: srcH - rect.minY,
    };
  }
  if (normRot === 270) {
    return {
      minX: rect.minY,
      minY: srcW - rect.maxX,
      maxX: rect.maxY,
      maxY: srcW - rect.minX,
    };
  }
  return rect;
}

function applyBarcodePlacement(
  ctx: CanvasRenderingContext2D,
  orient: "N" | "R" | "I" | "B",
  curX: number,
  curY: number,
  symW: number,
  symH: number,
  isFieldTypeset: boolean,
): void {
  if (orient === "R") {
    ctx.translate(curX + symH, curY);
    ctx.rotate(Math.PI / 2);
  } else if (orient === "B") {
    const baseX = isFieldTypeset ? curX - symH : curX;
    const baseY = isFieldTypeset ? curY : curY + symW;
    ctx.translate(baseX, baseY);
    ctx.rotate(-Math.PI / 2);
  } else if (orient === "I") {
    const baseX = isFieldTypeset ? curX : curX + symW;
    const baseY = curY + symH;
    ctx.translate(baseX, baseY);
    ctx.rotate(Math.PI);
  } else {
    const baseY = isFieldTypeset ? curY - symH : curY;
    ctx.translate(curX, baseY);
  }
}

function drawMatrix2dOnCanvas(
  ctx: CanvasRenderingContext2D,
  pixs: readonly number[],
  cols: number,
  rows: number,
  modW: number,
  modH: number,
  orient: "N" | "R" | "I" | "B",
  curX: number,
  curY: number,
  isFieldTypeset: boolean,
  reverse: boolean,
): void {
  const symW = cols * modW;
  const symH = rows * modH;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  applyBarcodePlacement(ctx, orient, curX, curY, symW, symH, isFieldTypeset);
  if (reverse) {
    ctx.globalCompositeOperation = "difference";
    ctx.fillStyle = "#ffffff";
  } else {
    ctx.fillStyle = "#000000";
  }
  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      if (pixs[rowOff + c]) {
        ctx.fillRect(c * modW, r * modH, modW, modH);
      }
    }
  }
  ctx.restore();
}

function formatMaxiCodeData(decoded: string, mode: number): { readonly text: string; readonly parse: boolean } {
  if (decoded.startsWith("[)>")) {
    return { text: decoded, parse: false };
  }
  if ((mode === 2 || mode === 3) && /^\d{6}/.test(decoded)) {
    const cls = decoded.slice(0, 3);
    const country = decoded.slice(3, 6);
    const rest = decoded.slice(6);
    const gsIdx = rest.indexOf("\x1d");
    if (gsIdx > 0) {
      const postal = rest.slice(0, gsIdx);
      const msg = rest.slice(gsIdx + 1);
      return { text: `[)>\x1e01\x1d96${postal}\x1d${country}\x1d${cls}\x1d${msg}\x1e\x04`, parse: false };
    }
  }
  return { text: decoded, parse: false };
}

function drawMaxiCodeOnCanvas(
  ctx: CanvasRenderingContext2D,
  text: string,
  mode: number,
  curX: number,
  curY: number,
  isFieldTypeset: boolean,
  reverse: boolean,
  widthDots: number,
  heightDots: number,
): { readonly ok: boolean; readonly bounds: DotRect; readonly error?: string } {
  const targetScale = 2.8;
  let symW = 203;
  let symH = 203;
  const ops: Array<() => void> = [];
  const drawing = {
    init(w: number, h: number) {
      symW = Math.max(100, Math.round(w));
      symH = Math.max(100, Math.round(h));
    },
    scale() {},
    measure() {
      return { width: 0, ascent: 0, descent: 0 };
    },
    setcolor() {},
    line(x0: number, y0: number, x1: number, y1: number, lw: number) {
      ops.push(() => {
        ctx.lineWidth = Math.max(1, lw);
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
      });
    },
    polygon(pts: Array<[number, number]>) {
      ops.push(() => {
        const first = pts[0];
        if (pts.length < 3 || !first) return;
        ctx.beginPath();
        ctx.moveTo(first[0], first[1]);
        for (let i = 1; i < pts.length; i++) {
          const pt = pts[i];
          if (pt) ctx.lineTo(pt[0], pt[1]);
        }
        ctx.closePath();
        ctx.fill();
      });
    },
    hexagon(pts: Array<[number, number]>) {
      ops.push(() => {
        const first = pts[0];
        if (pts.length < 3 || !first) return;
        ctx.beginPath();
        ctx.moveTo(first[0], first[1]);
        for (let i = 1; i < pts.length; i++) {
          const pt = pts[i];
          if (pt) ctx.lineTo(pt[0], pt[1]);
        }
        ctx.closePath();
        ctx.fill();
      });
    },
    ellipse(x: number, y: number, rx: number, ry: number, ccw: boolean) {
      ops.push(() => {
        ctx.beginPath();
        ctx.fillStyle = ccw ? "#ffffff" : "#000000";
        if (typeof ctx.ellipse === "function") {
          ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
        } else {
          ctx.arc(x, y, (rx + ry) / 2, 0, Math.PI * 2);
        }
        ctx.fill();
        ctx.fillStyle = reverse ? "#ffffff" : "#000000";
      });
    },
    fill() {},
    end() {
      return true;
    },
  };
  const formatted = formatMaxiCodeData(text, mode);
  (bwipjs as unknown as { render: (opts: Record<string, unknown>, draw: unknown) => unknown }).render(
    {
      bcid: "maxicode",
      text: formatted.text,
      mode,
      parse: formatted.parse,
      scale: targetScale,
    },
    drawing,
  );
  const bounds = compute2dBarcodeBounds("N", curX, curY, symW, symH, isFieldTypeset);
  if (bounds.minX < 0 || bounds.minY < 0 || bounds.maxX > widthDots || bounds.maxY > heightDots) {
    return { ok: false, bounds, error: CLIP_ERROR_MSG };
  }
  ctx.save();
  applyBarcodePlacement(ctx, "N", curX, curY, symW, symH, isFieldTypeset);
  if (reverse) {
    ctx.globalCompositeOperation = "difference";
    ctx.fillStyle = "#ffffff";
  } else {
    ctx.fillStyle = "#000000";
  }
  for (const op of ops) op();
  ctx.restore();
  return { ok: true, bounds };
}

/**
 * Tokenizes ZPL II commands (^ and ~ prefixes) per official Zebra ZPL II spec:
 * ^FX comments terminate at the next caret (^) or tilde (~) command (not only ^FS),
 * and ^GF / ~DG graphic payloads stay intact until the next ZPL command.
 */
function tokenizeZplCommands(input: string): string[] {
  const normalized = input.replace(/\x02/g, "^XA").replace(/\x03/g, "^XZ");
  const tokens: string[] = [];
  const cmdStartRe = /(?:\^(?:A@|A[A-Z0-9]|B[A-Z0-9]|[A-Z]{2})|~[A-Z]{2})/gi;
  const len = normalized.length;
  let pos = 0;

  while (pos < len) {
    cmdStartRe.lastIndex = pos;
    const m = cmdStartRe.exec(normalized);
    if (!m) break;
    const start = m.index;
    const afterCmd = start + m[0].length;
    cmdStartRe.lastIndex = afterCmd;
    const nextMatch = cmdStartRe.exec(normalized);
    const end = nextMatch ? nextMatch.index : len;
    tokens.push(normalized.slice(start, end));
    pos = end;
  }
  return tokens;
}

interface StoredZplGraphic {
  readonly bytes: Uint8Array;
  readonly totalBytes: number;
  readonly bytesPerRow: number;
}

interface Drawn2dVerificationRecord {
  readonly kind: "matrix" | "maxicode";
  readonly pixs?: readonly number[];
  readonly cols?: number;
  readonly rows?: number;
  readonly modW?: number;
  readonly modH?: number;
  readonly orient: "N" | "R" | "I" | "B";
  readonly curX: number;
  readonly curY: number;
  readonly symW: number;
  readonly symH: number;
  readonly isFieldTypeset: boolean;
  readonly bounds: DotRect;
}

interface DrawnLinearVerificationRecord {
  readonly runs: readonly number[];
  readonly barcodeH: number;
  readonly orient: "N" | "R" | "I" | "B";
  readonly curX: number;
  readonly curY: number;
  readonly totalW: number;
  readonly isFieldTypeset: boolean;
}

interface ZplLabelBlock {
  readonly preTokens: readonly string[];
  readonly tokens: readonly string[];
}

function localBarcodePointToCanvasDot(
  lx: number,
  ly: number,
  orient: "N" | "R" | "I" | "B",
  curX: number,
  curY: number,
  symW: number,
  symH: number,
  isFieldTypeset: boolean,
): { readonly x: number; readonly y: number } {
  if (orient === "R") {
    return { x: curX + symH - ly, y: curY + lx };
  }
  if (orient === "B") {
    const baseX = isFieldTypeset ? curX - symH : curX;
    const baseY = isFieldTypeset ? curY : curY + symW;
    return { x: baseX + ly, y: baseY - lx };
  }
  if (orient === "I") {
    const baseX = isFieldTypeset ? curX : curX + symW;
    const baseY = curY + symH;
    return { x: baseX - lx, y: baseY - ly };
  }
  const baseY = isFieldTypeset ? curY - symH : curY;
  return { x: curX + lx, y: baseY + ly };
}

function rotatePointPx(
  px: number,
  py: number,
  srcW: number,
  srcH: number,
  normRot: number,
): { readonly x: number; readonly y: number } {
  if (normRot === 90) return { x: srcH - py, y: px };
  if (normRot === 180) return { x: srcW - px, y: srcH - py };
  if (normRot === 270) return { x: py, y: srcW - px };
  return { x: px, y: py };
}

function sampleFinalPixelDark(
  pixels: Uint8ClampedArray,
  outW: number,
  outH: number,
  fx: number,
  fy: number,
): boolean | null {
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  if (ix < 0 || iy < 0 || ix >= outW || iy >= outH) return null;
  const idx = (iy * outW + ix) * 4;
  const lum = ((pixels[idx] ?? 255) * 77 + (pixels[idx + 1] ?? 255) * 150 + (pixels[idx + 2] ?? 255) * 29) >> 8;
  return lum < 128;
}

function verify2dBarcodeInFinalImage(
  rec: Drawn2dVerificationRecord,
  pixels: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  scale: number,
  normRot: number,
  cropX: number,
  cropY: number,
  outW: number,
  outH: number,
): boolean {
  if (rec.kind === "maxicode") {
    const rb = rotateRectPx(
      {
        minX: rec.bounds.minX * scale,
        minY: rec.bounds.minY * scale,
        maxX: rec.bounds.maxX * scale,
        maxY: rec.bounds.maxY * scale,
      },
      srcW,
      srcH,
      normRot,
    );
    const x0 = Math.max(0, Math.floor(rb.minX - cropX));
    const y0 = Math.max(0, Math.floor(rb.minY - cropY));
    const x1 = Math.min(outW - 1, Math.ceil(rb.maxX - cropX));
    const y1 = Math.min(outH - 1, Math.ceil(rb.maxY - cropY));
    if (x1 <= x0 || y1 <= y0) return false;
    let total = 0;
    let dark = 0;
    const step = Math.max(1, Math.floor((x1 - x0) / 24));
    for (let y = y0; y <= y1; y += step) {
      for (let x = x0; x <= x1; x += step) {
        const d = sampleFinalPixelDark(pixels, outW, outH, x, y);
        if (d !== null) {
          total += 1;
          if (d) dark += 1;
        }
      }
    }
    if (total === 0) return false;
    const ratio = dark / total;
    return ratio >= 0.05 && ratio <= 0.95;
  }

  const { pixs, cols, rows, modW, modH } = rec;
  if (!pixs || !cols || !rows || !modW || !modH) return false;
  let normalMatches = 0;
  let invertedMatches = 0;
  const total = cols * rows;
  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    const ly = (r + 0.5) * modH;
    for (let c = 0; c < cols; c++) {
      const lx = (c + 0.5) * modW;
      const dot = localBarcodePointToCanvasDot(
        lx,
        ly,
        rec.orient,
        rec.curX,
        rec.curY,
        rec.symW,
        rec.symH,
        rec.isFieldTypeset,
      );
      const rot = rotatePointPx(dot.x * scale, dot.y * scale, srcW, srcH, normRot);
      const isDark = sampleFinalPixelDark(pixels, outW, outH, rot.x - cropX, rot.y - cropY);
      if (isDark === null) return false;
      const expectedDark = Boolean(pixs[rowOff + c]);
      if (isDark === expectedDark) normalMatches += 1;
      else invertedMatches += 1;
    }
  }
  return Math.max(normalMatches, invertedMatches) / Math.max(1, total) >= 0.99;
}

function verifyLinearBarcodeInFinalImage(
  rec: DrawnLinearVerificationRecord,
  pixels: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  scale: number,
  normRot: number,
  cropX: number,
  cropY: number,
  outW: number,
  outH: number,
): boolean {
  if (rec.runs.length === 0 || rec.barcodeH <= 0) return false;
  const scanFracs = [0.25, 0.5, 0.75] as const;
  for (const frac of scanFracs) {
    const ly = rec.barcodeH * frac;
    let xAcc = 0;
    let matches = 0;
    for (let i = 0; i < rec.runs.length; i++) {
      const w = rec.runs[i] ?? 0;
      const lx = xAcc + w * 0.5;
      xAcc += w;
      const dot = localBarcodePointToCanvasDot(
        lx,
        ly,
        rec.orient,
        rec.curX,
        rec.curY,
        rec.totalW,
        rec.barcodeH,
        rec.isFieldTypeset,
      );
      const rot = rotatePointPx(dot.x * scale, dot.y * scale, srcW, srcH, normRot);
      const isDark = sampleFinalPixelDark(pixels, outW, outH, rot.x - cropX, rot.y - cropY);
      if (isDark === null) return false;
      const expectedDark = i % 2 === 0;
      if (isDark === expectedDark) matches += 1;
    }
    if (matches / rec.runs.length < 0.98) {
      return false;
    }
  }
  return true;
}

function applyZplDownloadGraphic(
  arg: string,
  z64Cache: Map<string, Uint8Array>,
  downloadedGraphics: Map<string, StoredZplGraphic>,
): boolean {
  const parts = arg.split(",");
  const gName = normalizeZplGraphicName(parts[0] || "R:UNKNOWN.GRF");
  const totalBytes = Number(parts[1]) || 0;
  const bytesPerRow = Number(parts[2]) || 0;
  const rawPayload = parts.slice(3).join(",").trim();
  if (bytesPerRow <= 0 || totalBytes <= 0 || rawPayload.length === 0) {
    return false;
  }
  if (/^:Z64:/i.test(rawPayload)) {
    const z64Match = rawPayload.match(/^:Z64:([A-Za-z0-9+/=\s]+):/i);
    const decoded = z64Match?.[1] ? z64Cache.get(z64Match[1].replace(/\s+/g, "")) : undefined;
    if (decoded && decoded.length > 0) {
      downloadedGraphics.set(gName, { bytes: decoded, totalBytes, bytesPerRow });
      return true;
    }
    return false;
  }
  if (/^:B64:/i.test(rawPayload)) {
    const b64Match = rawPayload.match(/^:B64:([A-Za-z0-9+/=\s]+):/i);
    if (!b64Match?.[1]) return false;
    try {
      const decoded = base64ToBytes(b64Match[1]);
      if (decoded.length > 0) {
        downloadedGraphics.set(gName, { bytes: decoded, totalBytes, bytesPerRow });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  if (!rawPayload.startsWith(":")) {
    const hasRleOrShorthand = /[G-Zg-z,:!]/.test(rawPayload);
    const pureHexLen = rawPayload.replace(/[^0-9A-Fa-f]/g, "").length;
    if (!hasRleOrShorthand && pureHexLen < totalBytes * 2) {
      return false;
    }
    const bytes = decodeZplGfAscii(rawPayload, totalBytes, bytesPerRow);
    downloadedGraphics.set(gName, { bytes, totalBytes, bytesPerRow });
    return true;
  }
  return false;
}

function applyZplImageDelete(arg: string, downloadedGraphics: Map<string, StoredZplGraphic>): void {
  const raw = arg.trim().toUpperCase();
  if (!raw) return;
  const target = normalizeZplGraphicName(raw);
  if (!target.includes("*")) {
    downloadedGraphics.delete(target);
    return;
  }
  const escaped = target.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  const re = new RegExp(`^${escaped}$`, "i");
  for (const key of Array.from(downloadedGraphics.keys())) {
    if (re.test(key)) downloadedGraphics.delete(key);
  }
}

function splitZplLabelBlocks(tokens: readonly string[]): {
  readonly ok: boolean;
  readonly blocks: readonly ZplLabelBlock[];
} {
  const blocks: ZplLabelBlock[] = [];
  let pendingPre: string[] = [];
  let currentBlock: string[] | null = null;

  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (!token.startsWith("^") && !token.startsWith("~")) continue;
    const cmd = token.slice(0, 3).toUpperCase();

    if (cmd === "^XA") {
      if (currentBlock !== null) {
        return { ok: false, blocks: [] };
      }
      currentBlock = [token];
    } else if (cmd === "^XZ") {
      if (currentBlock === null) {
        return { ok: false, blocks: [] };
      }
      currentBlock.push(token);
      blocks.push({ preTokens: pendingPre, tokens: currentBlock });
      pendingPre = [];
      currentBlock = null;
    } else if (currentBlock !== null) {
      currentBlock.push(token);
    } else {
      if (cmd === "~DG" || cmd === "^ID") {
        pendingPre.push(token);
      } else if (cmd === "^FX" || token.startsWith("~")) {
        // Non-label control commands or comments outside ^XA...^XZ are valid per Zebra ZPL II
        continue;
      } else {
        // Label content outside ^XA...^XZ -> structurally incomplete
        return { ok: false, blocks: [] };
      }
    }
  }

  if (currentBlock !== null || blocks.length === 0) {
    return { ok: false, blocks: [] };
  }
  return { ok: true, blocks };
}

interface DrawnBarcodePayload {
  readonly kind: "linear" | "2d";
  readonly value: string;
}

interface SingleBlockRenderOutcome {
  readonly result: ZplRenderResult;
  readonly barcodePayloads: readonly DrawnBarcodePayload[];
}

function barcodePayloadMatchesExactId(payload: DrawnBarcodePayload, targetId: string): boolean {
  const normTarget = targetId.trim().toUpperCase();
  const normVal = payload.value.trim().toUpperCase();
  if (!normTarget || !normVal) return false;
  if (normVal === normTarget) return true;
  if (payload.kind === "2d") {
    const tokens = normVal.split(/[\x00-\x20|,;=:/\\{}[\]"'<>?]+/).filter(Boolean);
    return tokens.some((tok) => tok === normTarget);
  }
  return false;
}

function rectsOverlap(a: Zpl2dNormalizedRect, b: Zpl2dNormalizedRect): boolean {
  return Math.min(a.maxX, b.maxX) > Math.max(a.minX, b.minX) && Math.min(a.maxY, b.maxY) > Math.max(a.minY, b.minY);
}

function countDistinctNonOverlappingRects(rects: readonly Zpl2dNormalizedRect[]): number {
  const distinct: Zpl2dNormalizedRect[] = [];
  for (const r of rects) {
    if (!distinct.some((prev) => rectsOverlap(prev, r))) {
      distinct.push(r);
    }
  }
  return distinct.length;
}

function renderSingleZplBlock(
  block: ZplLabelBlock,
  downloadedGraphics: Map<string, StoredZplGraphic>,
  sizeStr: string | undefined,
  rotationDeg: number,
  z64Cache: Map<string, Uint8Array>,
  quality: ZplPrintQualitySettings,
): SingleBlockRenderOutcome {
  let widthDots = 812;
  let heightDots = 1218;
  const parsedSize = parseZplSizeDots(sizeStr);
  let zplW = 0;
  let zplH = 0;
  for (const t of block.tokens) {
    const c = t.slice(0, 3).toUpperCase();
    if (c === "^PW") {
      const n = Number(t.slice(3).trim());
      if (Number.isFinite(n) && n > 0) zplW = Math.min(1600, Math.max(400, n));
    } else if (c === "^LL") {
      const n = Number(t.slice(3).trim());
      if (Number.isFinite(n) && n > 0) zplH = Math.min(2400, Math.max(400, n));
    }
  }
  if (parsedSize) {
    widthDots = zplW > parsedSize.widthDots ? zplW : parsedSize.widthDots;
    heightDots = zplH > parsedSize.heightDots ? zplH : parsedSize.heightDots;
  } else {
    if (zplW > 0) widthDots = zplW;
    if (zplH > 0) heightDots = zplH;
  }

  const scale = quality.renderScale;
  const canvas = document.createElement("canvas");
  canvas.width = widthDots * scale;
  canvas.height = heightDots * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return {
      result: { ok: false, dataUrl: "", error: "Canvas 2D bağlamı oluşturulamadı.", rendered2dCount: 0 },
      barcodePayloads: [],
    };
  }

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);

  let hasIncompleteGraphic = false;
  for (const preToken of block.preTokens) {
    const pCmd = preToken.slice(0, 3).toUpperCase();
    const pArg = preToken.slice(3);
    if (pCmd === "~DG") {
      if (!applyZplDownloadGraphic(pArg, z64Cache, downloadedGraphics)) {
        hasIncompleteGraphic = true;
      }
    } else if (pCmd === "^ID") {
      applyZplImageDelete(pArg, downloadedGraphics);
    }
  }

  let labelHomeX = 0;
  let labelHomeY = 0;
  let labelReverse = false;
  let defaultOrient: "N" | "R" | "I" | "B" = "N";
  let curX = 0;
  let curY = 0;
  let isFieldTypeset = false;
  let fieldReverse = false;
  let fontH = 26;
  let fontW = 24;
  let fontOrient: "N" | "R" | "I" | "B" = "N";
  let defaultFontH = 26;
  let defaultFontW = 24;
  let hexIndicator = "";
  let moduleW = 2;
  let wideRatio = 3.0;
  let defaultBarcodeH = 80;
  let barcodeType: "none" | "code128" | "itf" | "code39" | "datamatrix" | "qrcode" | "pdf417" | "maxicode" | "unsupported2d" = "none";
  let barcodeOrient: "N" | "R" | "I" | "B" = "N";
  let barcodeH = 80;
  let barcodeShowText = true;
  let barcodeTextAbove = false;
  let barcodeCheckDigit = false;
  let barcode2dParams: Zpl2dParams | null = null;
  let pendingBarcode: { readonly cmd: string; readonly kind: "linear" | "2d" | "unsupported2d"; satisfied: boolean } | null = null;
  let fieldDataRendered = false;
  let inLabel = false;
  let completedLabelCount = 0;
  let hasIncompleteLabel = false;
  let openFieldNeedsFsOrXz = false;
  let rendered2dCount = 0;
  let renderedLinearCount = 0;
  const drawn2dDotBounds: DotRect[] = [];
  const drawnLinearDotBounds: DotRect[] = [];
  const drawn2dVerifyRecords: Drawn2dVerificationRecord[] = [];
  const drawnLinearVerifyRecords: DrawnLinearVerificationRecord[] = [];
  const barcodePayloads: DrawnBarcodePayload[] = [];
  const barcodeErrors: string[] = [];
  const warnings: string[] = [];
  let fieldBlockWidth = 0;
  let fieldBlockMaxLines = 1;
  let fieldBlockLineSpacing = 0;
  let fieldBlockAlign: "L" | "C" | "R" = "L";

  const pushErrorUnique = (msg: string) => {
    if (!barcodeErrors.includes(msg)) barcodeErrors.push(msg);
  };

  const pushWarningUnique = (msg: string) => {
    if (!warnings.includes(msg)) warnings.push(msg);
  };

  const flushPendingBarcodeIfMissing = () => {
    if (pendingBarcode && !pendingBarcode.satisfied) {
      if (pendingBarcode.kind === "unsupported2d") {
        pushErrorUnique(`Desteklenmeyen 2D barkod komutu (${pendingBarcode.cmd}) çizilemedi.`);
      } else if (pendingBarcode.kind === "2d") {
        pushErrorUnique(MISSING_DATA_ERROR_MSG);
      } else {
        pushErrorUnique(MISSING_LINEAR_DATA_ERROR_MSG);
      }
    }
    pendingBarcode = null;
  };

  const resetFieldState = () => {
    fieldReverse = false;
    barcodeType = "none";
    barcodeCheckDigit = false;
    barcode2dParams = null;
    barcodeH = defaultBarcodeH;
    fieldBlockWidth = 0;
    fieldBlockMaxLines = 1;
    fieldBlockLineSpacing = 0;
    fieldBlockAlign = "L";
    hexIndicator = "";
    fontH = defaultFontH;
    fontW = defaultFontW;
    fontOrient = defaultOrient;
    fieldDataRendered = false;
  };

  const parseOrient = (ch?: string, fallback: "N" | "R" | "I" | "B" = defaultOrient): "N" | "R" | "I" | "B" => {
    const u = (ch || "").toUpperCase();
    if (u === "N" || u === "R" || u === "I" || u === "B") return u;
    return fallback;
  };

  for (const rawToken of block.tokens) {
    const token = rawToken.trim();
    if (!token.startsWith("^") && !token.startsWith("~")) continue;
    const cmd = token.slice(0, 3).toUpperCase();
    const arg = token.slice(3);

    if (cmd === "^XA") {
      if (inLabel) {
        hasIncompleteLabel = true;
        flushPendingBarcodeIfMissing();
        resetFieldState();
      }
      inLabel = true;
      openFieldNeedsFsOrXz = false;
    } else if (cmd === "^FX") {
      continue;
    } else if (cmd === "^LH") {
      const parts = arg.split(",");
      labelHomeX = Number(parts[0]) || 0;
      labelHomeY = Number(parts[1]) || 0;
    } else if (cmd === "^LR") {
      labelReverse = arg.trim().toUpperCase().startsWith("Y");
    } else if (cmd === "^FW") {
      defaultOrient = parseOrient(arg.trim()[0], "N");
    } else if (cmd === "^FO" || cmd === "^FT") {
      if (!inLabel) hasIncompleteLabel = true;
      if (fieldDataRendered) {
        resetFieldState();
      }
      const parts = arg.split(",");
      isFieldTypeset = cmd === "^FT";
      if (isFieldTypeset) {
        if (parts[0] !== undefined && parts[0].trim() !== "") {
          curX = labelHomeX + (Number(parts[0]) || 0);
        }
        if (parts[1] !== undefined && parts[1].trim() !== "") {
          curY = labelHomeY + (Number(parts[1]) || 0);
        }
      } else {
        curX = labelHomeX + (Number(parts[0]) || 0);
        curY = labelHomeY + (Number(parts[1]) || 0);
      }
    } else if (cmd === "^FS") {
      flushPendingBarcodeIfMissing();
      resetFieldState();
      openFieldNeedsFsOrXz = false;
    } else if (cmd === "^XZ") {
      if (!inLabel) {
        hasIncompleteLabel = true;
      } else {
        flushPendingBarcodeIfMissing();
        resetFieldState();
        inLabel = false;
        openFieldNeedsFsOrXz = false;
        completedLabelCount += 1;
      }
    } else if (cmd === "^FR") {
      fieldReverse = true;
    } else if (cmd === "^FH") {
      hexIndicator = arg.trim()[0] || "_";
    } else if (cmd === "~DG") {
      if (!applyZplDownloadGraphic(arg, z64Cache, downloadedGraphics)) {
        hasIncompleteGraphic = true;
      }
    } else if (cmd === "^ID") {
      applyZplImageDelete(arg, downloadedGraphics);
    } else if (cmd === "^XG") {
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      const parts = arg.split(",");
      const gName = normalizeZplGraphicName(parts[0] || "");
      const mx = Math.max(1, Math.min(10, Math.round(Number(parts[1]) || 1)));
      const my = Math.max(1, Math.min(10, Math.round(Number(parts[2]) || 1)));
      let graphic = downloadedGraphics.get(gName);
      if (!graphic) {
        const baseOnly = gName.replace(/^[A-Z]:/, "");
        for (const [k, v] of downloadedGraphics.entries()) {
          if (k.endsWith(`:${baseOnly}`)) {
            graphic = v;
            break;
          }
        }
      }
      if (graphic) {
        const effectiveReverse = fieldReverse !== labelReverse;
        drawGfBitmap(ctx, graphic.bytes, curX, curY, graphic.totalBytes, graphic.bytesPerRow, effectiveReverse, isFieldTypeset, mx, my);
      } else {
        pushWarningUnique(
          `Logo/grafik bulunamadı (${gName}). Geçerli barkodlar korundu ancak etiket logosuz basılabilir.`,
        );
      }
    } else if (cmd === "^BY") {
      const parts = arg.split(",");
      if (parts[0] !== undefined && parts[0].trim() !== "") {
        moduleW = Math.max(1, Math.min(10, Number(parts[0]) || 2));
      }
      if (parts[1] !== undefined && parts[1].trim() !== "") {
        const rVal = Number(parts[1]);
        if (Number.isFinite(rVal) && rVal >= 2.0 && rVal <= 3.0) {
          wideRatio = rVal;
        }
      }
      if (parts[2] !== undefined && parts[2].trim() !== "") {
        defaultBarcodeH = Math.max(24, Number(parts[2]) || defaultBarcodeH);
        barcodeH = defaultBarcodeH;
      }
    } else if (cmd === "^CF") {
      const parts = arg.split(",");
      const hRaw = parts[1]?.trim() ?? "";
      const wRaw = parts[2]?.trim() ?? "";
      const h = hRaw !== "" ? Number(hRaw) : NaN;
      const w = wRaw !== "" ? Number(wRaw) : NaN;
      if (Number.isFinite(h) && h > 0) {
        defaultFontH = Math.max(10, Math.min(200, h));
        defaultFontW = Number.isFinite(w) && w > 0 ? Math.max(8, Math.min(200, w)) : defaultFontH;
        fontH = defaultFontH;
        fontW = defaultFontW;
      } else if (Number.isFinite(w) && w > 0) {
        defaultFontW = Math.max(8, Math.min(200, w));
        defaultFontH = defaultFontW;
        fontH = defaultFontH;
        fontW = defaultFontW;
      }
    } else if (cmd === "^A@" || /^\^A[A-Z0-9]/i.test(cmd)) {
      const rest = token.slice(3);
      let paramStr = rest;
      if (rest[0] && /[NRIB]/i.test(rest[0])) {
        fontOrient = parseOrient(rest[0], defaultOrient);
        paramStr = rest.slice(1);
      } else {
        fontOrient = defaultOrient;
      }
      const parts = paramStr.replace(/^,/, "").split(",");
      const hRaw = parts[0]?.trim() ?? "";
      const wRaw = parts[1]?.trim() ?? "";
      const h = hRaw !== "" ? Number(hRaw) : NaN;
      const w = wRaw !== "" ? Number(wRaw) : NaN;
      if (Number.isFinite(h) && h > 0) {
        fontH = Math.max(10, Math.min(200, h));
        fontW = Number.isFinite(w) && w > 0 ? Math.max(8, Math.min(200, w)) : fontH;
      } else if (Number.isFinite(w) && w > 0) {
        fontW = Math.max(8, Math.min(200, w));
        fontH = fontW;
      }
    } else if (cmd === "^FB") {
      const parts = arg.split(",");
      fieldBlockWidth = Number(parts[0]) || 0;
      fieldBlockMaxLines = Math.max(1, Number(parts[1]) || 1);
      fieldBlockLineSpacing = Number(parts[2]) || 0;
      const al = (parts[3] || "L").toUpperCase();
      fieldBlockAlign = al === "C" ? "C" : al === "R" ? "R" : "L";
    } else if (cmd === "^GB") {
      const parts = arg.split(",");
      const t = Math.max(1, Number(parts[2]) || 1);
      const rawW = Number(parts[0]);
      const rawH = Number(parts[1]);
      const w = Number.isFinite(rawW) && rawW > 0 ? rawW : t;
      const h = Number.isFinite(rawH) && rawH > 0 ? rawH : t;
      const color = (parts[3] || "B").trim().toUpperCase() || "B";
      const rounding = Math.max(0, Math.min(8, Number(parts[4]) || 0));
      const radius = rounding > 0 ? (rounding / 8) * (Math.min(w, h) / 2) : 0;
      const boxY = isFieldTypeset ? curY - h : curY;
      const effectiveReverse = fieldReverse !== labelReverse;

      ctx.save();
      if (effectiveReverse) {
        ctx.globalCompositeOperation = "difference";
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = "#ffffff";
      } else {
        ctx.fillStyle = color === "W" ? "#ffffff" : "#000000";
        ctx.strokeStyle = ctx.fillStyle;
      }
      if (t * 2 >= w || t * 2 >= h) {
        if (radius > 0) {
          drawRoundedRectPath(ctx, curX, boxY, w, h, radius);
          ctx.fill();
        } else {
          ctx.fillRect(curX, boxY, w, h);
        }
      } else {
        ctx.lineWidth = t;
        if (radius > 0) {
          drawRoundedRectPath(ctx, curX + t / 2, boxY + t / 2, w - t, h - t, Math.max(0, radius - t / 2));
          ctx.stroke();
        } else {
          ctx.strokeRect(curX + t / 2, boxY + t / 2, w - t, h - t);
        }
      }
      ctx.restore();
    } else if (cmd === "^BC") {
      flushPendingBarcodeIfMissing();
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = false;
      const parts = arg.split(",");
      barcodeType = "code128";
      barcodeCheckDigit = false;
      barcode2dParams = null;
      pendingBarcode = { cmd, kind: "linear", satisfied: false };
      barcodeOrient = parseOrient(parts[0], defaultOrient);
      barcodeH = parts[1] && Number(parts[1]) > 0 ? Math.max(24, Number(parts[1])) : defaultBarcodeH;
      barcodeShowText = (parts[2] || "Y").trim().toUpperCase() !== "N";
      barcodeTextAbove = (parts[3] || "N").trim().toUpperCase() === "Y";
    } else if (cmd === "^B2") {
      flushPendingBarcodeIfMissing();
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = false;
      const parts = arg.split(",");
      barcodeType = "itf";
      barcodeCheckDigit = (parts[4] || "N").trim().toUpperCase() === "Y";
      barcode2dParams = null;
      pendingBarcode = { cmd, kind: "linear", satisfied: false };
      barcodeOrient = parseOrient(parts[0], defaultOrient);
      barcodeH = parts[1] && Number(parts[1]) > 0 ? Math.max(24, Number(parts[1])) : defaultBarcodeH;
      barcodeShowText = (parts[2] || "Y").trim().toUpperCase() !== "N";
      barcodeTextAbove = (parts[3] || "N").trim().toUpperCase() === "Y";
    } else if (cmd === "^B3") {
      flushPendingBarcodeIfMissing();
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = false;
      const parts = arg.split(",");
      barcodeType = "code39";
      barcodeCheckDigit = (parts[1] || "N").trim().toUpperCase() === "Y";
      barcode2dParams = null;
      pendingBarcode = { cmd, kind: "linear", satisfied: false };
      barcodeOrient = parseOrient(parts[0], defaultOrient);
      barcodeH = parts[2] && Number(parts[2]) > 0 ? Math.max(24, Number(parts[2])) : defaultBarcodeH;
      barcodeShowText = (parts[3] || "Y").trim().toUpperCase() !== "N";
      barcodeTextAbove = (parts[4] || "N").trim().toUpperCase() === "Y";
    } else if (cmd === "^BX") {
      flushPendingBarcodeIfMissing();
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = false;
      const parts = arg.split(",");
      const orient = parseOrient(parts[0], defaultOrient);
      const hVal = Number(parts[1]);
      const sVal = parts[2] !== undefined && parts[2].trim() !== "" ? Number(parts[2]) : 200;
      const cVal = Number(parts[3]);
      const rVal = Number(parts[4]);
      const gChar = (parts[6] !== undefined && parts[6].length > 0 ? parts[6][0] : "_") || "_";
      const aVal = Number(parts[7]);
      barcodeType = "datamatrix";
      barcodeOrient = orient;
      pendingBarcode = { cmd: "^BX", kind: "2d", satisfied: false };
      barcode2dParams = {
        cmd: "^BX",
        orient,
        dmModuleDots: Number.isFinite(hVal) && hVal > 0 ? Math.min(40, Math.round(hVal)) : Math.max(2, Math.round(defaultBarcodeH / 16)),
        dmQuality: Number.isFinite(sVal) ? sVal : 200,
        dmCols: Number.isFinite(cVal) && cVal >= 9 && cVal <= 49 ? Math.round(cVal) : 0,
        dmRows: Number.isFinite(rVal) && rVal >= 9 && rVal <= 49 ? Math.round(rVal) : 0,
        dmEscapeChar: gChar,
        dmAspect: aVal === 2 ? 2 : 1,
      };
    } else if (cmd === "^BQ") {
      flushPendingBarcodeIfMissing();
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = false;
      const parts = arg.split(",");
      const orient = parseOrient(parts[0], "N");
      const modelVal = Number(parts[1]);
      const magVal = Number(parts[2]);
      const ecRaw = (parts[3] || "").trim().toUpperCase();
      const ecLevel: "H" | "Q" | "M" | "L" =
        ecRaw === "H" || ecRaw === "Q" || ecRaw === "M" || ecRaw === "L"
          ? ecRaw
          : ecRaw === ""
            ? "Q"
            : "M";
      barcodeType = "qrcode";
      barcodeOrient = orient;
      pendingBarcode = { cmd: "^BQ", kind: "2d", satisfied: false };
      barcode2dParams = {
        cmd: "^BQ",
        orient,
        qrModel: modelVal === 1 ? 1 : 2,
        qrMag: Number.isFinite(magVal) && magVal >= 1 ? Math.min(10, Math.round(magVal)) : 2,
        qrEcLevel: ecLevel,
      };
    } else if (cmd === "^B7") {
      flushPendingBarcodeIfMissing();
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = false;
      const parts = arg.split(",");
      const orient = parseOrient(parts[0], defaultOrient);
      const hVal = Number(parts[1]);
      const sVal = Number(parts[2]);
      const cVal = Number(parts[3]);
      const rVal = Number(parts[4]);
      const trunc = (parts[5] || "N").trim().toUpperCase() === "Y";
      barcodeType = "pdf417";
      barcodeOrient = orient;
      pendingBarcode = { cmd: "^B7", kind: "2d", satisfied: false };
      barcode2dParams = {
        cmd: "^B7",
        orient,
        pdfRowHeight: Number.isFinite(hVal) && hVal > 0 ? Math.min(40, Math.round(hVal)) : Math.max(4, Math.round(defaultBarcodeH / 10)),
        pdfSecurity: Number.isFinite(sVal) && sVal >= 0 && sVal <= 8 ? Math.round(sVal) : 0,
        pdfCols: Number.isFinite(cVal) && cVal >= 1 && cVal <= 30 ? Math.round(cVal) : 0,
        pdfRows: Number.isFinite(rVal) && rVal >= 3 && rVal <= 90 ? Math.round(rVal) : 0,
        pdfTruncate: trunc,
      };
    } else if (cmd === "^BD") {
      flushPendingBarcodeIfMissing();
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = false;
      const parts = arg.split(",");
      const mVal = Number(parts[0]);
      const mode = mVal >= 2 && mVal <= 6 ? Math.round(mVal) : 2;
      barcodeType = "maxicode";
      barcodeOrient = "N";
      pendingBarcode = { cmd: "^BD", kind: "2d", satisfied: false };
      barcode2dParams = {
        cmd: "^BD",
        orient: "N",
        maxiMode: mode,
      };
    } else if (cmd === "^B0" || cmd === "^BO" || cmd === "^B4" || cmd === "^BB" || cmd === "^BF" || cmd === "^BT") {
      flushPendingBarcodeIfMissing();
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = false;
      barcodeType = "unsupported2d";
      pendingBarcode = { cmd, kind: "unsupported2d", satisfied: false };
      barcode2dParams = { cmd, orient: defaultOrient };
    } else if (cmd === "^GF") {
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      const parts = arg.split(",");
      const format = (parts[0] || "A").trim().toUpperCase() || "A";
      const rawTotal = parts[2]?.trim() ?? "";
      const totalBytes = rawTotal !== "" ? (Number(rawTotal) || 0) : (Number(parts[1]) || 0);
      const bytesPerRow = Number(parts[3]) || 0;
      const rawPayload = parts.slice(4).join(",").replace(/\^FS[\s\S]*$/i, "").trim();
      const effectiveReverse = fieldReverse !== labelReverse;
      if (bytesPerRow <= 0 || totalBytes <= 0 || rawPayload.length === 0) {
        hasIncompleteGraphic = true;
      } else if (/^:Z64:/i.test(rawPayload)) {
        const z64Match = rawPayload.match(/^:Z64:([A-Za-z0-9+/=\s]+):/i);
        const decoded = z64Match?.[1] ? z64Cache.get(z64Match[1].replace(/\s+/g, "")) : undefined;
        if (decoded && decoded.length > 0) {
          drawGfBitmap(ctx, decoded, curX, curY, totalBytes, bytesPerRow, effectiveReverse, isFieldTypeset);
        } else {
          hasIncompleteGraphic = true;
        }
      } else if (/^:B64:/i.test(rawPayload)) {
        const b64Match = rawPayload.match(/^:B64:([A-Za-z0-9+/=\s]+):/i);
        if (!b64Match?.[1]) {
          hasIncompleteGraphic = true;
        } else {
          try {
            const decoded = base64ToBytes(b64Match[1]);
            if (decoded.length > 0) {
              drawGfBitmap(ctx, decoded, curX, curY, totalBytes, bytesPerRow, effectiveReverse, isFieldTypeset);
            } else {
              hasIncompleteGraphic = true;
            }
          } catch {
            hasIncompleteGraphic = true;
          }
        }
      } else if (format === "A" && !rawPayload.startsWith(":")) {
        const hasRleOrShorthand = /[G-Zg-z,:!]/.test(rawPayload);
        const pureHexLen = rawPayload.replace(/[^0-9A-Fa-f]/g, "").length;
        if (!hasRleOrShorthand && pureHexLen < totalBytes * 2) {
          hasIncompleteGraphic = true;
        } else {
          const bytes = decodeZplGfAscii(rawPayload, totalBytes, bytesPerRow);
          drawGfBitmap(ctx, bytes, curX, curY, totalBytes, bytesPerRow, effectiveReverse, isFieldTypeset);
        }
      }
    } else if (cmd === "^FD" || cmd === "^FV") {
      if (!inLabel) hasIncompleteLabel = true;
      openFieldNeedsFsOrXz = true;
      fieldDataRendered = true;
      const rawData = arg.replace(/\^(?:FS|XZ)[\s\S]*$/i, "");
      const decodedText = decodeZplHex(rawData, hexIndicator);
      const effectiveReverse = fieldReverse !== labelReverse;
      if (barcodeType === "unsupported2d") {
        if (pendingBarcode) pendingBarcode.satisfied = true;
        const uCmd = barcode2dParams?.cmd || "2D";
        pushErrorUnique(`Desteklenmeyen 2D barkod komutu (${uCmd}) çizilemedi.`);
      } else if (barcodeType === "datamatrix" && barcode2dParams) {
        if (pendingBarcode) pendingBarcode.satisfied = true;
        const { text: dmText, hasFnc1 } = parseZplDataMatrixFieldData(
          decodedText,
          barcode2dParams.dmQuality ?? 200,
          barcode2dParams.dmEscapeChar ?? "_",
        );
        if (!dmText) {
          pushErrorUnique(MISSING_DATA_ERROR_MSG);
        } else {
          try {
            const opts: Record<string, unknown> = { bcid: "datamatrix", text: dmText };
            if (barcode2dParams.dmCols) opts.columns = barcode2dParams.dmCols;
            if (barcode2dParams.dmRows) opts.rows = barcode2dParams.dmRows;
            if (barcode2dParams.dmAspect === 2) opts.format = "rectangular";
            if (hasFnc1) opts.parsefnc = true;
            const rawArr = (bwipjs as unknown as { raw: (o: Record<string, unknown>) => BwipRawMatrix[] }).raw(opts);
            const mat = rawArr?.[0];
            if (!mat?.pixs || !mat.pixx || !mat.pixy) {
              pushErrorUnique("ZPL Data Matrix (^BX) matrisi üretilemedi.");
            } else {
              const mod = barcode2dParams.dmModuleDots ?? 4;
              const symW = mat.pixx * mod;
              const symH = mat.pixy * mod;
              const bounds = compute2dBarcodeBounds(barcode2dParams.orient, curX, curY, symW, symH, isFieldTypeset);
              if (bounds.minX < 0 || bounds.minY < 0 || bounds.maxX > widthDots || bounds.maxY > heightDots) {
                pushErrorUnique(CLIP_ERROR_MSG);
              } else {
                drawMatrix2dOnCanvas(ctx, mat.pixs, mat.pixx, mat.pixy, mod, mod, barcode2dParams.orient, curX, curY, isFieldTypeset, effectiveReverse);
                drawn2dDotBounds.push(bounds);
                drawn2dVerifyRecords.push({
                  kind: "matrix",
                  pixs: mat.pixs,
                  cols: mat.pixx,
                  rows: mat.pixy,
                  modW: mod,
                  modH: mod,
                  orient: barcode2dParams.orient,
                  curX,
                  curY,
                  symW,
                  symH,
                  isFieldTypeset,
                  bounds,
                });
                barcodePayloads.push({ kind: "2d", value: dmText });
                rendered2dCount += 1;
              }
            }
          } catch {
            pushErrorUnique("ZPL Data Matrix (^BX) barkodu geçersiz veri nedeniyle çizilemedi.");
          }
        }
      } else if (barcodeType === "qrcode" && barcode2dParams) {
        if (pendingBarcode) pendingBarcode.satisfied = true;
        const { text: qrText, ecLevel } = parseZplQrFieldData(decodedText, barcode2dParams.qrEcLevel ?? "Q");
        if (!qrText) {
          pushErrorUnique(MISSING_DATA_ERROR_MSG);
        } else {
          try {
            const opts: Record<string, unknown> = {
              bcid: "qrcode",
              text: qrText,
              eclevel: ecLevel,
            };
            const rawArr = (bwipjs as unknown as { raw: (o: Record<string, unknown>) => BwipRawMatrix[] }).raw(opts);
            const mat = rawArr?.[0];
            if (!mat?.pixs || !mat.pixx || !mat.pixy) {
              pushErrorUnique("ZPL QR kod (^BQ) matrisi üretilemedi.");
            } else {
              const mod = barcode2dParams.qrMag ?? 2;
              const symW = mat.pixx * mod;
              const symH = mat.pixy * mod;
              const bounds = compute2dBarcodeBounds(barcode2dParams.orient, curX, curY, symW, symH, isFieldTypeset);
              if (bounds.minX < 0 || bounds.minY < 0 || bounds.maxX > widthDots || bounds.maxY > heightDots) {
                pushErrorUnique(CLIP_ERROR_MSG);
              } else {
                drawMatrix2dOnCanvas(ctx, mat.pixs, mat.pixx, mat.pixy, mod, mod, barcode2dParams.orient, curX, curY, isFieldTypeset, effectiveReverse);
                drawn2dDotBounds.push(bounds);
                drawn2dVerifyRecords.push({
                  kind: "matrix",
                  pixs: mat.pixs,
                  cols: mat.pixx,
                  rows: mat.pixy,
                  modW: mod,
                  modH: mod,
                  orient: barcode2dParams.orient,
                  curX,
                  curY,
                  symW,
                  symH,
                  isFieldTypeset,
                  bounds,
                });
                barcodePayloads.push({ kind: "2d", value: qrText });
                rendered2dCount += 1;
              }
            }
          } catch {
            pushErrorUnique("ZPL QR kod (^BQ) barkodu geçersiz veri nedeniyle çizilemedi.");
          }
        }
      } else if (barcodeType === "pdf417" && barcode2dParams) {
        if (pendingBarcode) pendingBarcode.satisfied = true;
        const pdfText = decodedText.replace(/\\&/g, "\r\n").replace(/\\\\/g, "\\");
        if (!pdfText) {
          pushErrorUnique(MISSING_DATA_ERROR_MSG);
        } else if (
          barcode2dParams.pdfCols &&
          barcode2dParams.pdfRows &&
          barcode2dParams.pdfCols * barcode2dParams.pdfRows > 928
        ) {
          pushErrorUnique("ZPL PDF417 (^B7) satır ve sütun çarpımı 928 sınırını aşıyor.");
        } else {
          try {
            const opts: Record<string, unknown> = {
              bcid: "pdf417",
              text: pdfText,
              eclevel: barcode2dParams.pdfSecurity ?? 0,
            };
            if (barcode2dParams.pdfCols) opts.columns = barcode2dParams.pdfCols;
            if (barcode2dParams.pdfRows) opts.rows = barcode2dParams.pdfRows;
            if (barcode2dParams.pdfTruncate) opts.compact = true;
            const rawArr = (bwipjs as unknown as { raw: (o: Record<string, unknown>) => BwipRawMatrix[] }).raw(opts);
            const mat = rawArr?.[0];
            const cols = mat?.pixx || 0;
            const rows = cols > 0 && mat?.pixs ? Math.floor(mat.pixs.length / cols) : 0;
            if (!mat?.pixs || cols <= 0 || rows <= 0) {
              pushErrorUnique("ZPL PDF417 (^B7) matrisi üretilemedi.");
            } else {
              const modW = Math.max(1, moduleW);
              const modH = barcode2dParams.pdfRowHeight ?? Math.max(4, modW * 3);
              const symW = cols * modW;
              const symH = rows * modH;
              const bounds = compute2dBarcodeBounds(barcode2dParams.orient, curX, curY, symW, symH, isFieldTypeset);
              if (bounds.minX < 0 || bounds.minY < 0 || bounds.maxX > widthDots || bounds.maxY > heightDots) {
                pushErrorUnique(CLIP_ERROR_MSG);
              } else {
                drawMatrix2dOnCanvas(ctx, mat.pixs, cols, rows, modW, modH, barcode2dParams.orient, curX, curY, isFieldTypeset, effectiveReverse);
                drawn2dDotBounds.push(bounds);
                drawn2dVerifyRecords.push({
                  kind: "matrix",
                  pixs: mat.pixs,
                  cols,
                  rows,
                  modW,
                  modH,
                  orient: barcode2dParams.orient,
                  curX,
                  curY,
                  symW,
                  symH,
                  isFieldTypeset,
                  bounds,
                });
                barcodePayloads.push({ kind: "2d", value: pdfText });
                rendered2dCount += 1;
              }
            }
          } catch {
            pushErrorUnique("ZPL PDF417 (^B7) barkodu geçersiz veri nedeniyle çizilemedi.");
          }
        }
      } else if (barcodeType === "maxicode" && barcode2dParams) {
        if (pendingBarcode) pendingBarcode.satisfied = true;
        if (!decodedText) {
          pushErrorUnique(MISSING_DATA_ERROR_MSG);
        } else {
          try {
            const maxiRes = drawMaxiCodeOnCanvas(
              ctx,
              decodedText,
              barcode2dParams.maxiMode ?? 2,
              curX,
              curY,
              isFieldTypeset,
              effectiveReverse,
              widthDots,
              heightDots,
            );
            if (!maxiRes.ok) {
              pushErrorUnique(maxiRes.error || CLIP_ERROR_MSG);
            } else {
              drawn2dDotBounds.push(maxiRes.bounds);
              drawn2dVerifyRecords.push({
                kind: "maxicode",
                orient: "N",
                curX,
                curY,
                symW: maxiRes.bounds.maxX - maxiRes.bounds.minX,
                symH: maxiRes.bounds.maxY - maxiRes.bounds.minY,
                isFieldTypeset,
                bounds: maxiRes.bounds,
              });
              barcodePayloads.push({ kind: "2d", value: decodedText });
              rendered2dCount += 1;
            }
          } catch {
            pushErrorUnique("ZPL MaxiCode (^BD) barkodu geçersiz veri nedeniyle çizilemedi.");
          }
        }
      } else if (barcodeType === "code128" || barcodeType === "itf" || barcodeType === "code39") {
        if (pendingBarcode) pendingBarcode.satisfied = true;
        let runs: number[] | null = null;
        let displayText = "";
        if (barcodeType === "code128") {
          const bcText = stripZplBarcodeControlCodes(decodedText);
          if (bcText.trim()) {
            runs = encodeCode128Runs(bcText, moduleW);
            displayText = bcText;
          }
        } else if (barcodeType === "itf") {
          const enc = encodeInterleaved2of5Runs(decodedText, moduleW, wideRatio, barcodeCheckDigit);
          if (enc) {
            runs = enc.runs;
            displayText = enc.displayText;
          }
        } else if (barcodeType === "code39") {
          const enc = encodeCode39Runs(decodedText, moduleW, wideRatio, barcodeCheckDigit);
          if (enc) {
            runs = enc.runs;
            displayText = enc.displayText;
          }
        }
        if (!runs || runs.length === 0) {
          pushErrorUnique(MISSING_LINEAR_DATA_ERROR_MSG);
        } else {
          const bcTotalW = runs.reduce((acc, v) => acc + v, 0);
          const bounds = compute2dBarcodeBounds(barcodeOrient, curX, curY, bcTotalW, barcodeH, isFieldTypeset);
          if (bounds.minX < 0 || bounds.minY < 0 || bounds.maxX > widthDots || bounds.maxY > heightDots) {
            pushErrorUnique(LINEAR_CLIP_ERROR_MSG);
          } else {
            ctx.save();
            if (barcodeOrient === "R") {
              ctx.translate(curX + barcodeH, curY);
              ctx.rotate(Math.PI / 2);
              drawLinearRunsOnCanvas(ctx, runs, displayText, 0, 0, moduleW, barcodeH, barcodeShowText, barcodeTextAbove);
            } else if (barcodeOrient === "B") {
              const baseX = isFieldTypeset ? curX - barcodeH : curX;
              const baseY = isFieldTypeset ? curY : curY + bcTotalW;
              ctx.translate(baseX, baseY);
              ctx.rotate(-Math.PI / 2);
              drawLinearRunsOnCanvas(ctx, runs, displayText, 0, 0, moduleW, barcodeH, barcodeShowText, barcodeTextAbove);
            } else if (barcodeOrient === "I") {
              const baseX = isFieldTypeset ? curX : curX + bcTotalW;
              const baseY = curY + barcodeH;
              ctx.translate(baseX, baseY);
              ctx.rotate(Math.PI);
              drawLinearRunsOnCanvas(ctx, runs, displayText, 0, 0, moduleW, barcodeH, barcodeShowText, barcodeTextAbove);
            } else {
              const baseY = isFieldTypeset ? curY - barcodeH : curY;
              drawLinearRunsOnCanvas(ctx, runs, displayText, curX, baseY, moduleW, barcodeH, barcodeShowText, barcodeTextAbove);
            }
            ctx.restore();
            drawnLinearDotBounds.push(bounds);
            drawnLinearVerifyRecords.push({
              runs,
              barcodeH,
              orient: barcodeOrient,
              curX,
              curY,
              totalW: bcTotalW,
              isFieldTypeset,
            });
            if (displayText.trim()) barcodePayloads.push({ kind: "linear", value: displayText });
            renderedLinearCount += 1;
          }
        }
      } else {
        const text = decodedText;
        const effectiveReverse = fieldReverse !== labelReverse;
        ctx.save();
        if (effectiveReverse) {
          ctx.globalCompositeOperation = "difference";
          ctx.fillStyle = "#ffffff";
        } else {
          ctx.fillStyle = "#000000";
        }
        const renderFontPx = Math.max(10, Math.round(fontH * (quality.fontScalePct / 100)));
        const ratio = fontW / Math.max(1, fontH);
        const xScale = Math.max(0.4, Math.min(1.25, ratio * (quality.fontWidthPct / 100)));
        const fontWeight = quality.boldText || renderFontPx >= 22 ? "700" : "600";
        ctx.font = `${fontWeight} ${renderFontPx}px Arial, "Segoe UI", Helvetica, sans-serif`;
        ctx.textBaseline = isFieldTypeset ? "alphabetic" : "top";

        const drawLines = (maxW: number) => {
          const scaledMaxW = maxW > 0 ? maxW / xScale : 0;
          const lines =
            scaledMaxW > 0
              ? wrapFieldBlockLines(ctx, text, scaledMaxW, fieldBlockMaxLines)
              : text.split(/\\&|\n/);
          const lineStep = fontH + fieldBlockLineSpacing;
          ctx.scale(xScale, 1);
          lines.forEach((line, idx) => {
            const yOff = idx * lineStep;
            if (scaledMaxW > 0) {
              ctx.textAlign = fieldBlockAlign === "C" ? "center" : fieldBlockAlign === "R" ? "right" : "left";
              const xOff =
                fieldBlockAlign === "C" ? scaledMaxW / 2 : fieldBlockAlign === "R" ? scaledMaxW : 0;
              ctx.fillText(line, xOff, yOff);
            } else {
              ctx.textAlign = "left";
              ctx.fillText(line, 0, yOff);
            }
          });
          ctx.textAlign = "left";
        };

        const measureTextSpan = (): number => {
          if (fieldBlockWidth > 0) return fieldBlockWidth;
          const parts = text.split(/\\&|\n/);
          let maxW = 0;
          for (const part of parts) {
            const w = ctx.measureText(part).width * xScale;
            if (w > maxW) maxW = w;
          }
          return maxW;
        };

        if (fontOrient === "R") {
          ctx.translate(isFieldTypeset ? curX : curX + fontH, curY);
          ctx.rotate(Math.PI / 2);
          drawLines(fieldBlockWidth);
        } else if (fontOrient === "B") {
          const baseY = isFieldTypeset ? curY : curY + measureTextSpan();
          ctx.translate(curX, baseY);
          ctx.rotate(-Math.PI / 2);
          drawLines(fieldBlockWidth);
        } else if (fontOrient === "I") {
          const baseX = isFieldTypeset ? curX : curX + measureTextSpan();
          const baseY = isFieldTypeset ? curY : curY + fontH;
          ctx.translate(baseX, baseY);
          ctx.rotate(Math.PI);
          drawLines(fieldBlockWidth);
        } else {
          ctx.translate(curX, curY);
          drawLines(fieldBlockWidth);
        }
        ctx.restore();
      }
    }
  }
  flushPendingBarcodeIfMissing();
  if (inLabel || completedLabelCount === 0 || hasIncompleteLabel || hasIncompleteGraphic || openFieldNeedsFsOrXz) {
    pushErrorUnique(INCOMPLETE_ZPL_ERROR_MSG);
  }

  if (barcodeErrors.length > 0) {
    return {
      result: {
        ok: false,
        dataUrl: "",
        error: barcodeErrors.join(" "),
        rendered2dCount,
        renderedLinearCount,
      },
      barcodePayloads,
    };
  }

  let finalCanvas: HTMLCanvasElement = canvas;
  const normRot = ((rotationDeg % 360) + 360) % 360;
  const rotatedBoundsPx: DotRect[] = drawn2dDotBounds.map((b) =>
    rotateRectPx(
      { minX: b.minX * scale, minY: b.minY * scale, maxX: b.maxX * scale, maxY: b.maxY * scale },
      canvas.width,
      canvas.height,
      normRot,
    ),
  );
  const rotatedLinearBoundsPx: DotRect[] = drawnLinearDotBounds.map((b) =>
    rotateRectPx(
      { minX: b.minX * scale, minY: b.minY * scale, maxX: b.maxX * scale, maxY: b.maxY * scale },
      canvas.width,
      canvas.height,
      normRot,
    ),
  );
  if (normRot !== 0) {
    const rotCanvas = document.createElement("canvas");
    if (normRot === 90 || normRot === 270) {
      rotCanvas.width = canvas.height;
      rotCanvas.height = canvas.width;
    } else {
      rotCanvas.width = canvas.width;
      rotCanvas.height = canvas.height;
    }
    const rctx = rotCanvas.getContext("2d");
    if (rctx) {
      rctx.imageSmoothingEnabled = false;
      rctx.fillStyle = "#ffffff";
      rctx.fillRect(0, 0, rotCanvas.width, rotCanvas.height);
      rctx.translate(rotCanvas.width / 2, rotCanvas.height / 2);
      rctx.rotate((normRot * Math.PI) / 180);
      rctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
      finalCanvas = rotCanvas;
    }
  }

  const finalized = finalizeThermalCanvas(
    finalCanvas,
    quality.quietZoneDots * scale,
    quality.monochrome1Bit,
    quality.darknessThreshold,
    quality.autoCrop,
  );
  if (!finalized.dataUrl) {
    return {
      result: {
        ok: false,
        dataUrl: "",
        error: "ZPL etiketi PNG görüntüsüne dönüştürülemedi.",
        rendered2dCount,
        renderedLinearCount,
      },
      barcodePayloads,
    };
  }

  const outW = finalized.width;
  const outH = finalized.height;
  const normalizedBounds: Zpl2dNormalizedRect[] = [];
  for (const rb of rotatedBoundsPx) {
    const x0 = rb.minX - finalized.cropX;
    const y0 = rb.minY - finalized.cropY;
    const x1 = rb.maxX - finalized.cropX;
    const y1 = rb.maxY - finalized.cropY;
    if (x0 < -0.5 || y0 < -0.5 || x1 > outW + 0.5 || y1 > outH + 0.5) {
      return {
        result: {
          ok: false,
          dataUrl: "",
          error: CLIP_ERROR_MSG,
          rendered2dCount,
          renderedLinearCount,
        },
        barcodePayloads,
      };
    }
    normalizedBounds.push({
      minX: Math.max(0, x0) / Math.max(1, outW),
      minY: Math.max(0, y0) / Math.max(1, outH),
      maxX: Math.min(outW, x1) / Math.max(1, outW),
      maxY: Math.min(outH, y1) / Math.max(1, outH),
    });
  }

  const normalizedLinearBounds: Zpl2dNormalizedRect[] = [];
  for (const rb of rotatedLinearBoundsPx) {
    const x0 = rb.minX - finalized.cropX;
    const y0 = rb.minY - finalized.cropY;
    const x1 = rb.maxX - finalized.cropX;
    const y1 = rb.maxY - finalized.cropY;
    if (x0 < -0.5 || y0 < -0.5 || x1 > outW + 0.5 || y1 > outH + 0.5) {
      return {
        result: {
          ok: false,
          dataUrl: "",
          error: LINEAR_CLIP_ERROR_MSG,
          rendered2dCount,
          renderedLinearCount,
        },
        barcodePayloads,
      };
    }
    normalizedLinearBounds.push({
      minX: Math.max(0, x0) / Math.max(1, outW),
      minY: Math.max(0, y0) / Math.max(1, outH),
      maxX: Math.min(outW, x1) / Math.max(1, outW),
      maxY: Math.min(outH, y1) / Math.max(1, outH),
    });
  }

  // Final-image pixel-level readability verification: catches barcodes covered/obscured by later boxes/graphics/text
  if (finalized.pixels) {
    for (const rec of drawn2dVerifyRecords) {
      const intact = verify2dBarcodeInFinalImage(
        rec,
        finalized.pixels,
        canvas.width,
        canvas.height,
        scale,
        normRot,
        finalized.cropX,
        finalized.cropY,
        outW,
        outH,
      );
      if (!intact) {
        return {
          result: {
            ok: false,
            dataUrl: "",
            error: OBSCURED_2D_ERROR_MSG,
            rendered2dCount,
            renderedLinearCount,
          },
          barcodePayloads,
        };
      }
    }
    for (const rec of drawnLinearVerifyRecords) {
      const intact = verifyLinearBarcodeInFinalImage(
        rec,
        finalized.pixels,
        canvas.width,
        canvas.height,
        scale,
        normRot,
        finalized.cropX,
        finalized.cropY,
        outW,
        outH,
      );
      if (!intact) {
        return {
          result: {
            ok: false,
            dataUrl: "",
            error: OBSCURED_LINEAR_ERROR_MSG,
            rendered2dCount,
            renderedLinearCount,
          },
          barcodePayloads,
        };
      }
    }
  }

  const distinct2dCount = countDistinctNonOverlappingRects(normalizedBounds);
  const distinctLinearCount = countDistinctNonOverlappingRects(normalizedLinearBounds);

  return {
    result: {
      ok: true,
      dataUrl: finalized.dataUrl,
      ...(warnings.length > 0 ? { warnings } : {}),
      rendered2dCount: distinct2dCount,
      renderedLinearCount: distinctLinearCount,
      imageWidthPx: outW,
      imageHeightPx: outH,
      barcodes2dBounds: normalizedBounds,
      barcodesLinearBounds: normalizedLinearBounds,
    },
    barcodePayloads,
  };
}

function renderZplInternal(
  zplInput: string,
  sizeStr: string | undefined,
  rotationDeg: number,
  z64Cache: Map<string, Uint8Array>,
  quality: ZplPrintQualitySettings,
  options?: ZplRenderOptions,
): ZplRenderResult {
  const tokens = tokenizeZplCommands(zplInput);
  const split = splitZplLabelBlocks(tokens);
  if (!split.ok || split.blocks.length === 0) {
    return {
      ok: false,
      dataUrl: "",
      error: INCOMPLETE_ZPL_ERROR_MSG,
      rendered2dCount: 0,
    };
  }

  const downloadedGraphics = new Map<string, StoredZplGraphic>();
  const outcomes: SingleBlockRenderOutcome[] = [];
  for (const block of split.blocks) {
    const outcome = renderSingleZplBlock(block, downloadedGraphics, sizeStr, rotationDeg, z64Cache, quality);
    if (!outcome.result.ok) {
      return {
        ...outcome.result,
        labelCount: split.blocks.length,
      };
    }
    outcomes.push(outcome);
  }

  const ids = (options?.targetIdentifiers ?? []).map((v) => v.trim().toUpperCase()).filter((v) => v.length >= 4);
  if (options?.requireBarcodeMatch && ids.length === 0) {
    return {
      ok: false,
      dataUrl: "",
      error: UNVERIFIABLE_PACKAGE_ERROR_MSG,
      labelCount: outcomes.length,
      rendered2dCount: 0,
    };
  }
  const requireLinear = Boolean(options?.requireLinearBarcodeMatch);
  const outcomeMatchesId = (o: SingleBlockRenderOutcome, id: string): boolean => {
    if (!requireLinear) return o.barcodePayloads.some(bp => barcodePayloadMatchesExactId(bp, id));
    // On official HepsiJet 4x3.1 labels one correct code must not mask a conflicting one.
    const linear = o.barcodePayloads.filter(bp => bp.kind === "linear");
    return linear.length > 0 && linear.every(bp => barcodePayloadMatchesExactId(bp, id));
  };

  let selected: SingleBlockRenderOutcome | null = null;
  if (outcomes.length === 1) {
    const single = outcomes[0] ?? null;
    if (single && options?.requireBarcodeMatch) {
      const matched = ids.some((id) => outcomeMatchesId(single, id));
      if (!matched) {
        return {
          ok: false,
          dataUrl: "",
          error: requireLinear ? MISMATCH_LINEAR_BARCODE_ERROR_MSG : MISMATCH_SINGLE_LABEL_ERROR_MSG,
          labelCount: 1,
          rendered2dCount: 0,
        };
      }
    }
    selected = single;
  } else {
    if (ids.length > 0 || options?.rejectAmbiguousMultiLabel) {
      const matched = outcomes.filter(o => ids.some(id => outcomeMatchesId(o, id)));
      const hadAmbiguous = matched.length > 1;
      if (matched.length === 1) selected = matched[0] ?? null;
      if (!selected) {
        return {
          ok: false,
          dataUrl: "",
          error: hadAmbiguous || ids.length === 0
            ? AMBIGUOUS_MULTI_LABEL_ERROR_MSG
            : (requireLinear ? MISMATCH_LINEAR_BARCODE_ERROR_MSG : MISMATCH_MULTI_LABEL_ERROR_MSG),
          labelCount: outcomes.length,
          rendered2dCount: 0,
        };
      }
    } else {
      selected = outcomes[0] ?? null;
    }
  }

  if (!selected) {
    return {
      ok: false,
      dataUrl: "",
      error: INCOMPLETE_ZPL_ERROR_MSG,
      rendered2dCount: 0,
    };
  }

  const res = selected.result;
  if (options?.min2dBarcodes && res.rendered2dCount < options.min2dBarcodes) {
    return {
      ok: false,
      dataUrl: "",
      error: `Resmi kargo etiketinde en az ${options.min2dBarcodes} okunabilir kare barkod bulunması gerekirken ${res.rendered2dCount} adet doğrulandı; yazdırma durduruldu.`,
      labelCount: outcomes.length,
      rendered2dCount: res.rendered2dCount,
      renderedLinearCount: res.renderedLinearCount ?? 0,
    };
  }
  if (options?.minLinearBarcodes && (res.renderedLinearCount ?? 0) < options.minLinearBarcodes) {
    return {
      ok: false,
      dataUrl: "",
      error: `Resmi kargo etiketinde en az ${options.minLinearBarcodes} okunabilir çizgili barkod bulunması gerekirken ${res.renderedLinearCount ?? 0} adet doğrulandı; yazdırma durduruldu.`,
      labelCount: outcomes.length,
      rendered2dCount: res.rendered2dCount,
      renderedLinearCount: res.renderedLinearCount ?? 0,
    };
  }

  return {
    ...res,
    labelCount: outcomes.length,
  };
}

/**
 * Converts anti-aliased canvas output to pure 1-bit monochrome (#000 / #fff)
 * for zero dithering on 203/300 DPI thermal printers, and trims excess dead
 * white margins while preserving a safe quiet zone around barcodes.
 */
function finalizeThermalCanvas(
  source: HTMLCanvasElement,
  quietPadPx: number,
  monochrome1Bit: boolean,
  darknessThreshold: number,
  autoCrop: boolean,
): {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly cropX: number;
  readonly cropY: number;
  readonly pixels: Uint8ClampedArray | null;
} {
  const w = source.width;
  const h = source.height;
  const ctx = source.getContext("2d", { willReadFrequently: true });
  if (!ctx || w <= 0 || h <= 0) {
    return { dataUrl: source.toDataURL("image/png"), width: w, height: h, cropX: 0, cropY: 0, pixels: null };
  }
  if (!monochrome1Bit && !autoCrop) {
    const rawData = ctx.getImageData(0, 0, w, h).data;
    return { dataUrl: source.toDataURL("image/png"), width: w, height: h, cropX: 0, cropY: 0, pixels: rawData };
  }

  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  const threshold = monochrome1Bit ? darknessThreshold : 240;

  for (let y = 0; y < h; y++) {
    const rowOffset = y * w * 4;
    for (let x = 0; x < w; x++) {
      const i = rowOffset + x * 4;
      const lum = ((data[i] ?? 255) * 77 + (data[i + 1] ?? 255) * 150 + (data[i + 2] ?? 255) * 29) >> 8;
      if (lum < threshold) {
        if (monochrome1Bit) {
          data[i] = 0;
          data[i + 1] = 0;
          data[i + 2] = 0;
          data[i + 3] = 255;
        }
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      } else if (monochrome1Bit) {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
        data[i + 3] = 255;
      }
    }
  }
  if (monochrome1Bit) {
    ctx.putImageData(imgData, 0, 0);
  }

  if (!autoCrop || maxX < minX || maxY < minY) {
    return { dataUrl: source.toDataURL("image/png"), width: w, height: h, cropX: 0, cropY: 0, pixels: data };
  }

  const cropX = Math.max(0, minX - quietPadPx);
  const cropY = Math.max(0, minY - quietPadPx);
  const cropRight = Math.min(w, maxX + 1 + quietPadPx);
  const cropBottom = Math.min(h, maxY + 1 + quietPadPx);
  const cropW = cropRight - cropX;
  const cropH = cropBottom - cropY;

  if (cropW < 100 || cropH < 100 || (cropW >= w - quietPadPx && cropH >= h - quietPadPx)) {
    return { dataUrl: source.toDataURL("image/png"), width: w, height: h, cropX: 0, cropY: 0, pixels: data };
  }

  const outCanvas = document.createElement("canvas");
  outCanvas.width = cropW;
  outCanvas.height = cropH;
  const octx = outCanvas.getContext("2d", { willReadFrequently: true });
  if (!octx) {
    return { dataUrl: source.toDataURL("image/png"), width: w, height: h, cropX: 0, cropY: 0, pixels: data };
  }
  octx.imageSmoothingEnabled = false;
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, cropW, cropH);
  octx.drawImage(source, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
  const croppedPixels = octx.getImageData(0, 0, cropW, cropH).data;
  return { dataUrl: outCanvas.toDataURL("image/png"), width: cropW, height: cropH, cropX, cropY, pixels: croppedPixels };
}

export function renderZplToDataUrl(
  zplInput: string,
  sizeStr?: string,
  rotationDeg = 0,
  options?: ZplRenderOptions,
): string {
  const quality = loadPrinterPreferences().zplQuality;
  const res = renderZplInternal(zplInput, sizeStr, rotationDeg, new Map(), quality, options);
  return res.ok ? res.dataUrl : "";
}

const localZplPngCache = new Map<string, ZplRenderResult>();

export function clearZplRenderCache(): void {
  localZplPngCache.clear();
}

export async function renderZplToResultAsync(
  zplInput: string,
  sizeStr?: string,
  rotationDeg = 0,
  options?: ZplRenderOptions,
): Promise<ZplRenderResult> {
  const quality = loadPrinterPreferences().zplQuality;
  const qKey = `${quality.autoCrop ? 1 : 0}:${quality.quietZoneDots}:${quality.monochrome1Bit ? 1 : 0}:${quality.darknessThreshold}:${quality.fontScalePct}:${quality.fontWidthPct}:${quality.boldText ? 1 : 0}:${quality.renderScale}`;
  const optKey = options
    ? `${options.min2dBarcodes ?? ""}:${options.minLinearBarcodes ?? ""}:${options.requireBarcodeMatch ? 1 : 0}:${options.requireLinearBarcodeMatch ? 1 : 0}:${options.rejectAmbiguousMultiLabel ? 1 : 0}:${JSON.stringify(options.targetIdentifiers ?? [])}`
    : "";
  const cacheKey = `${qKey}|${optKey}|${sizeStr || ""}|${rotationDeg}|${zplInput}`;
  const cached = localZplPngCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  // 100% local offline ZPL rendering (no external third-party API calls, KVKK-compliant)
  const z64Cache = new Map<string, Uint8Array>();
  const uniqueKeys = new Set<string>();
  for (const m of zplInput.matchAll(/:Z64:([A-Za-z0-9+/=\s]+):/gi)) {
    const key = (m[1] || "").replace(/\s+/g, "");
    if (key) uniqueKeys.add(key);
  }
  await Promise.all(
    Array.from(uniqueKeys).map(async (key) => {
      try {
        const raw = base64ToBytes(key);
        const inflated = await decompressZlib(raw);
        if (inflated) z64Cache.set(key, inflated);
      } catch {
        // skip invalid Z64 block
      }
    }),
  );
  const result = renderZplInternal(zplInput, sizeStr, rotationDeg, z64Cache, quality, options);
  if (result.ok && result.dataUrl) {
    if (localZplPngCache.size >= 80) {
      const firstKey = localZplPngCache.keys().next().value;
      if (firstKey !== undefined) localZplPngCache.delete(firstKey);
    }
    localZplPngCache.set(cacheKey, result);
  }
  return result;
}

export async function renderZplToDataUrlAsync(
  zplInput: string,
  sizeStr?: string,
  rotationDeg = 0,
  options?: ZplRenderOptions,
): Promise<string> {
  const result = await renderZplToResultAsync(zplInput, sizeStr, rotationDeg, options);
  if (!result.ok) {
    throw new Error(result.error || "ZPL barkod etiketi çizilemedi.");
  }
  return result.dataUrl;
}
