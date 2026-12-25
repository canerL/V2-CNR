/**
 * Pure client-side ZPL II -> Canvas PNG renderer & Code128 SVG generator.
 * 100% offline (zero external API calls, KVKK-compliant).
 * Supports ^LH, ^PW/^LL, ^FW, ^LR, ^FO/^FT, ^FR (Field Reverse),
 * ^A/^A@/^CF font metrics, ^FB multi-line wrapping, ^GB boxes/lines/rounded corners,
 * ^BC Code128 (Auto Subset B/C, N/R/I/B), ^B3 Code39,
 * ^GF ASCII Hex + RLE + :B64: + :Z64: (zlib via DecompressionStream),
 * ^FH UTF-8 hex escapes, label sizing (4x4, 4x3.1, 4x6) and canvas rotation.
 */

import { loadPrinterPreferences, type ZplPrintQualitySettings } from "./printerPrefs";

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

function drawGfBitmap(
  ctx: CanvasRenderingContext2D,
  bytes: Uint8Array,
  curX: number,
  curY: number,
  totalBytes: number,
  bytesPerRow: number,
  reverse: boolean,
  isFieldTypeset: boolean,
): void {
  const rows = Math.floor(Math.min(totalBytes, bytes.length) / bytesPerRow);
  const baseY = isFieldTypeset ? curY - rows : curY;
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
          ctx.fillRect(curX + b * 8 + bit, baseY + r, 1, 1);
        }
      }
    }
  }
  ctx.restore();
}

function measureCode128Width(text: string, moduleW: number): number {
  const codes = encodeCode128Auto(text);
  let total = 0;
  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code] || "";
    for (let i = 0; i < pattern.length; i++) {
      total += Math.round(Number(pattern[i]) * moduleW);
    }
  }
  return total;
}

function drawCode128OnCanvas(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  moduleW: number,
  height: number,
  showText: boolean,
  textAbove: boolean,
): void {
  const codes = encodeCode128Auto(text);
  let cursor = Math.round(x);
  const topY = Math.round(y);
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = "#000000";
  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code] || "";
    for (let i = 0; i < pattern.length; i++) {
      const w = Math.round(Number(pattern[i]) * moduleW);
      if (i % 2 === 0 && w > 0) {
        ctx.fillRect(cursor, topY, w, Math.round(height));
      }
      cursor += w;
    }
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

function renderZplInternal(
  zplInput: string,
  sizeStr: string | undefined,
  rotationDeg: number,
  z64Cache: Map<string, Uint8Array>,
  quality: ZplPrintQualitySettings,
): string {
  let widthDots = 812;
  let heightDots = 1218;
  const parsedSize = parseZplSizeDots(sizeStr);
  const pwMatch = zplInput.match(/\^PW(\d+)/i);
  const llMatch = zplInput.match(/\^LL(\d+)/i);
  const zplW = pwMatch?.[1] ? Math.min(1600, Math.max(400, Number(pwMatch[1]))) : 0;
  const zplH = llMatch?.[1] ? Math.min(2400, Math.max(400, Number(llMatch[1]))) : 0;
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
  if (!ctx) return "";

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);

  const tokens = zplInput.split(/(?=\^(?:A@|[A-Z]{1,3}))/i);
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
  let defaultBarcodeH = 80;
  let barcodeType: "none" | "code128" | "skip2d" = "none";
  let barcodeOrient: "N" | "R" | "I" | "B" = "N";
  let barcodeH = 80;
  let barcodeShowText = true;
  let barcodeTextAbove = false;
  let fieldBlockWidth = 0;
  let fieldBlockMaxLines = 1;
  let fieldBlockLineSpacing = 0;
  let fieldBlockAlign: "L" | "C" | "R" = "L";

  const parseOrient = (ch?: string, fallback: "N" | "R" | "I" | "B" = defaultOrient): "N" | "R" | "I" | "B" => {
    const u = (ch || "").toUpperCase();
    if (u === "N" || u === "R" || u === "I" || u === "B") return u;
    return fallback;
  };

  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (!token.startsWith("^")) continue;
    const cmd = token.slice(0, 3).toUpperCase();
    const arg = token.slice(3);

    if (cmd === "^LH") {
      const parts = arg.split(",");
      labelHomeX = Number(parts[0]) || 0;
      labelHomeY = Number(parts[1]) || 0;
    } else if (cmd === "^LR") {
      labelReverse = arg.trim().toUpperCase().startsWith("Y");
    } else if (cmd === "^FW") {
      defaultOrient = parseOrient(arg.trim()[0], "N");
    } else if (cmd === "^FO" || cmd === "^FT") {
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
      fieldReverse = false;
      barcodeType = "none";
      barcodeH = defaultBarcodeH;
      fieldBlockWidth = 0;
      fieldBlockMaxLines = 1;
      fieldBlockLineSpacing = 0;
      fieldBlockAlign = "L";
      hexIndicator = "";
      fontH = defaultFontH;
      fontW = defaultFontW;
      fontOrient = defaultOrient;
    } else if (cmd === "^FR") {
      fieldReverse = true;
    } else if (cmd === "^FH") {
      hexIndicator = arg.trim()[0] || "_";
    } else if (cmd === "^BY") {
      const parts = arg.split(",");
      moduleW = Math.max(1, Math.min(6, Number(parts[0]) || 2));
      if (parts[2]) {
        defaultBarcodeH = Math.max(24, Number(parts[2]) || defaultBarcodeH);
        barcodeH = defaultBarcodeH;
      }
    } else if (cmd === "^CF") {
      const parts = arg.split(",");
      const h = Number(parts[1]);
      const w = Number(parts[2]);
      if (Number.isFinite(h) && h > 0) {
        defaultFontH = Math.max(10, Math.min(140, h));
        defaultFontW = Number.isFinite(w) && w > 0 ? Math.max(8, Math.min(140, w)) : Math.round(defaultFontH * 0.9);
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
      const h = Number(parts[0]);
      const w = Number(parts[1]);
      if (Number.isFinite(h) && h > 0) {
        fontH = Math.max(10, Math.min(160, h));
      }
      if (Number.isFinite(w) && w > 0) {
        fontW = Math.max(8, Math.min(160, w));
      } else {
        fontW = Math.round(fontH * 0.9);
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
      const color = (parts[3] || "B").toUpperCase();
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
      if (t >= w || t >= h) {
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
    } else if (cmd === "^BC" || cmd === "^B2") {
      const parts = arg.split(",");
      barcodeType = "code128";
      barcodeOrient = parseOrient(parts[0], defaultOrient);
      barcodeH = parts[1] && Number(parts[1]) > 0 ? Math.max(24, Number(parts[1])) : defaultBarcodeH;
      barcodeShowText = (parts[2] || "Y").toUpperCase() !== "N";
      barcodeTextAbove = (parts[3] || "N").toUpperCase() === "Y";
    } else if (cmd === "^B3") {
      const parts = arg.split(",");
      barcodeType = "code128";
      barcodeOrient = parseOrient(parts[0], defaultOrient);
      barcodeH = parts[2] && Number(parts[2]) > 0 ? Math.max(24, Number(parts[2])) : defaultBarcodeH;
      barcodeShowText = (parts[3] || "Y").toUpperCase() !== "N";
      barcodeTextAbove = (parts[4] || "N").toUpperCase() === "Y";
    } else if (cmd === "^BQ" || cmd === "^BX" || cmd === "^B7" || cmd === "^BD") {
      barcodeType = "skip2d";
    } else if (cmd === "^GF") {
      const parts = arg.split(",");
      const format = (parts[0] || "A").toUpperCase();
      const totalBytes = Number(parts[2]) || 0;
      const bytesPerRow = Number(parts[3]) || 0;
      const rawPayload = parts.slice(4).join(",").replace(/\^FS[\s\S]*$/i, "").trim();
      const effectiveReverse = fieldReverse !== labelReverse;
      if (bytesPerRow > 0 && totalBytes > 0 && rawPayload.length > 0) {
        const z64Match = rawPayload.match(/^:Z64:([A-Za-z0-9+/=\s]+):/i);
        const b64Match = rawPayload.match(/^:B64:([A-Za-z0-9+/=\s]+):/i);
        if (z64Match?.[1]) {
          const decoded = z64Cache.get(z64Match[1].replace(/\s+/g, ""));
          if (decoded) {
            drawGfBitmap(ctx, decoded, curX, curY, totalBytes, bytesPerRow, effectiveReverse, isFieldTypeset);
          }
        } else if (b64Match?.[1]) {
          try {
            const decoded = base64ToBytes(b64Match[1]);
            drawGfBitmap(ctx, decoded, curX, curY, totalBytes, bytesPerRow, effectiveReverse, isFieldTypeset);
          } catch {
            // ignore malformed B64
          }
        } else if (format === "A" && !rawPayload.startsWith(":")) {
          const bytes = decodeZplGfAscii(rawPayload, totalBytes, bytesPerRow);
          drawGfBitmap(ctx, bytes, curX, curY, totalBytes, bytesPerRow, effectiveReverse, isFieldTypeset);
        }
      }
    } else if (cmd === "^FD") {
      const rawData = arg.replace(/\^FS[\s\S]*$/i, "");
      const decodedText = decodeZplHex(rawData, hexIndicator);
      if (barcodeType === "skip2d") {
        // Do not render 2D barcode control payloads as overlapping plain text
      } else if (barcodeType === "code128") {
        const bcText = stripZplBarcodeControlCodes(decodedText);
        const bcTotalW = measureCode128Width(bcText, moduleW);
        ctx.save();
        if (barcodeOrient === "R") {
          // Both ^FO (upper-left) and ^FT (baseline) place R-rotated bars in rawX [curX, curX + barcodeH]
          ctx.translate(curX + barcodeH, curY);
          ctx.rotate(Math.PI / 2);
          drawCode128OnCanvas(ctx, bcText, 0, 0, moduleW, barcodeH, barcodeShowText, barcodeTextAbove);
        } else if (barcodeOrient === "B") {
          const baseX = isFieldTypeset ? curX - barcodeH : curX;
          const baseY = isFieldTypeset ? curY : curY + bcTotalW;
          ctx.translate(baseX, baseY);
          ctx.rotate(-Math.PI / 2);
          drawCode128OnCanvas(ctx, bcText, 0, 0, moduleW, barcodeH, barcodeShowText, barcodeTextAbove);
        } else if (barcodeOrient === "I") {
          const baseX = isFieldTypeset ? curX : curX + bcTotalW;
          const baseY = curY + barcodeH;
          ctx.translate(baseX, baseY);
          ctx.rotate(Math.PI);
          drawCode128OnCanvas(ctx, bcText, 0, 0, moduleW, barcodeH, barcodeShowText, barcodeTextAbove);
        } else {
          const baseY = isFieldTypeset ? Math.max(0, curY - barcodeH) : curY;
          drawCode128OnCanvas(ctx, bcText, curX, baseY, moduleW, barcodeH, barcodeShowText, barcodeTextAbove);
        }
        ctx.restore();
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
        const renderFontPx = Math.max(11, Math.round(fontH * 0.92 * (quality.fontScalePct / 100)));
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

  let finalCanvas: HTMLCanvasElement = canvas;
  const normRot = ((rotationDeg % 360) + 360) % 360;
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

  return finalizeThermalCanvas(
    finalCanvas,
    quality.quietZoneDots * scale,
    quality.monochrome1Bit,
    quality.darknessThreshold,
    quality.autoCrop,
  );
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
): string {
  if (!monochrome1Bit && !autoCrop) {
    return source.toDataURL("image/png");
  }
  const w = source.width;
  const h = source.height;
  const ctx = source.getContext("2d", { willReadFrequently: true });
  if (!ctx || w <= 0 || h <= 0) return source.toDataURL("image/png");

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
    return source.toDataURL("image/png");
  }

  const cropX = Math.max(0, minX - quietPadPx);
  const cropY = Math.max(0, minY - quietPadPx);
  const cropRight = Math.min(w, maxX + 1 + quietPadPx);
  const cropBottom = Math.min(h, maxY + 1 + quietPadPx);
  const cropW = cropRight - cropX;
  const cropH = cropBottom - cropY;

  if (cropW < 100 || cropH < 100 || (cropW >= w - quietPadPx && cropH >= h - quietPadPx)) {
    return source.toDataURL("image/png");
  }

  const outCanvas = document.createElement("canvas");
  outCanvas.width = cropW;
  outCanvas.height = cropH;
  const octx = outCanvas.getContext("2d");
  if (!octx) return source.toDataURL("image/png");
  octx.imageSmoothingEnabled = false;
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, cropW, cropH);
  octx.drawImage(source, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
  return outCanvas.toDataURL("image/png");
}

export function renderZplToDataUrl(zplInput: string, sizeStr?: string, rotationDeg = 0): string {
  const quality = loadPrinterPreferences().zplQuality;
  return renderZplInternal(zplInput, sizeStr, rotationDeg, new Map(), quality);
}

const localZplPngCache = new Map<string, string>();

export function clearZplRenderCache(): void {
  localZplPngCache.clear();
}

export async function renderZplToDataUrlAsync(
  zplInput: string,
  sizeStr?: string,
  rotationDeg = 0,
): Promise<string> {
  const quality = loadPrinterPreferences().zplQuality;
  const qKey = `${quality.autoCrop ? 1 : 0}:${quality.quietZoneDots}:${quality.monochrome1Bit ? 1 : 0}:${quality.darknessThreshold}:${quality.fontScalePct}:${quality.fontWidthPct}:${quality.boldText ? 1 : 0}:${quality.renderScale}`;
  const cacheKey = `${qKey}|${sizeStr || ""}|${rotationDeg}|${zplInput}`;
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
  const dataUrl = renderZplInternal(zplInput, sizeStr, rotationDeg, z64Cache, quality);
  if (dataUrl) {
    if (localZplPngCache.size >= 80) {
      const firstKey = localZplPngCache.keys().next().value;
      if (firstKey !== undefined) localZplPngCache.delete(firstKey);
    }
    localZplPngCache.set(cacheKey, dataUrl);
  }
  return dataUrl;
}
