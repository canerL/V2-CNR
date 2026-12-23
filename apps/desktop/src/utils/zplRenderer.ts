/**
 * Pure client-side ZPL II -> Canvas PNG renderer & Code128 SVG generator.
 * Supports ^FO/^FT, ^FR (Field Reverse), ^A/^CF font width/height scaling,
 * ^FB multi-line wrapping, ^GB boxes/lines, ^BC Code128 (N/R/I/B),
 * ^GF ASCII Hex + RLE + :B64: + :Z64: (zlib via DecompressionStream),
 * ^FH UTF-8 hex escapes, label sizing (4x4, 4x3.1, 4x6) and canvas rotation.
 */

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

function encodeCode128B(text: string): number[] {
  const clean = text.replace(/[^\x20-\x7e]/g, "");
  const codes: number[] = [104]; // Start Code B
  let checksum = 104;
  for (let i = 0; i < clean.length; i++) {
    const val = clean.charCodeAt(i) - 32;
    codes.push(val);
    checksum += val * (i + 1);
  }
  codes.push(checksum % 103);
  codes.push(106); // Stop
  return codes;
}

export function buildCode128Svg(text: string, height = 64, barWidth = 2): string {
  const safeText = text.trim() || "0000000000";
  const codes = encodeCode128B(safeText);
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
  fieldReverse: boolean,
): void {
  const rows = Math.floor(Math.min(totalBytes, bytes.length) / bytesPerRow);
  ctx.save();
  if (fieldReverse) {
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
          ctx.fillRect(curX + b * 8 + bit, curY + r, 1, 1);
        }
      }
    }
  }
  ctx.restore();
}

function drawCode128OnCanvas(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  moduleW: number,
  height: number,
  showText: boolean,
): void {
  const codes = encodeCode128B(text);
  let cursor = x;
  ctx.fillStyle = "#000000";
  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code] || "";
    for (let i = 0; i < pattern.length; i++) {
      const w = Number(pattern[i]) * moduleW;
      if (i % 2 === 0) {
        ctx.fillRect(cursor, y, w, height);
      }
      cursor += w;
    }
  }
  if (showText) {
    const totalW = cursor - x;
    ctx.font = `600 ${Math.max(16, Math.round(moduleW * 7.5))}px monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(text, x + totalW / 2, y + height + 5);
    ctx.textAlign = "left";
  }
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
): string {
  let widthDots = 812;
  let heightDots = 1218;
  const parsedSize = parseZplSizeDots(sizeStr);
  if (parsedSize) {
    widthDots = parsedSize.widthDots;
    heightDots = parsedSize.heightDots;
  } else {
    const pwMatch = zplInput.match(/\^PW(\d+)/i);
    const llMatch = zplInput.match(/\^LL(\d+)/i);
    if (pwMatch?.[1]) widthDots = Math.min(1600, Math.max(400, Number(pwMatch[1])));
    if (llMatch?.[1]) heightDots = Math.min(2400, Math.max(400, Number(llMatch[1])));
  }

  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = widthDots * scale;
  canvas.height = heightDots * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);

  const tokens = zplInput.split(/(?=\^[A-Z]{1,3})/i);
  let curX = 0;
  let curY = 0;
  let isFieldTypeset = false;
  let fieldReverse = false;
  let fontH = 26;
  let fontW = 22;
  let fontOrient: "N" | "R" | "I" | "B" = "N";
  let defaultFontH = 26;
  let defaultFontW = 22;
  let hexIndicator = "";
  let moduleW = 2;
  let barcodeType: "none" | "code128" = "none";
  let barcodeOrient: "N" | "R" | "I" | "B" = "N";
  let barcodeH = 80;
  let barcodeShowText = true;
  let fieldBlockWidth = 0;
  let fieldBlockMaxLines = 1;
  let fieldBlockLineSpacing = 0;
  let fieldBlockAlign: "L" | "C" | "R" = "L";

  const parseOrient = (ch?: string): "N" | "R" | "I" | "B" => {
    const u = (ch || "N").toUpperCase();
    return u === "R" || u === "I" || u === "B" ? u : "N";
  };

  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (!token.startsWith("^")) continue;
    const cmd = token.slice(0, 3).toUpperCase();
    const arg = token.slice(3);

    if (cmd === "^FO" || cmd === "^FT") {
      const parts = arg.split(",");
      curX = Number(parts[0]) || 0;
      curY = Number(parts[1]) || 0;
      isFieldTypeset = cmd === "^FT";
      fieldReverse = false;
      barcodeType = "none";
      fieldBlockWidth = 0;
      fieldBlockMaxLines = 1;
      fieldBlockLineSpacing = 0;
      hexIndicator = "";
      fontH = defaultFontH;
      fontW = defaultFontW;
      fontOrient = "N";
    } else if (cmd === "^FS") {
      fieldReverse = false;
      barcodeType = "none";
      fieldBlockWidth = 0;
      hexIndicator = "";
    } else if (cmd === "^FR") {
      fieldReverse = true;
    } else if (cmd === "^FH") {
      hexIndicator = arg.trim()[0] || "_";
    } else if (cmd === "^BY") {
      const parts = arg.split(",");
      moduleW = Math.max(1, Math.min(6, Number(parts[0]) || 2));
      if (parts[2]) barcodeH = Math.max(24, Number(parts[2]) || 80);
    } else if (cmd === "^CF") {
      const parts = arg.split(",");
      const h = Number(parts[1]);
      const w = Number(parts[2]);
      if (Number.isFinite(h) && h > 0) {
        defaultFontH = Math.max(10, Math.min(140, h));
        defaultFontW = Number.isFinite(w) && w > 0 ? Math.max(8, Math.min(140, w)) : Math.round(defaultFontH * 0.85);
        fontH = defaultFontH;
        fontW = defaultFontW;
      }
    } else if (/^\^A[A-Z0-9]/i.test(cmd)) {
      const rest = token.slice(3);
      let paramStr = rest;
      if (rest[0] && /[NRIB]/i.test(rest[0])) {
        fontOrient = parseOrient(rest[0]);
        paramStr = rest.slice(1);
      } else {
        fontOrient = "N";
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
        fontW = Math.round(fontH * 0.82);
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
      ctx.save();
      if (fieldReverse) {
        ctx.globalCompositeOperation = "difference";
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = "#ffffff";
      } else {
        ctx.fillStyle = color === "W" ? "#ffffff" : "#000000";
        ctx.strokeStyle = ctx.fillStyle;
      }
      if (t >= w || t >= h) {
        ctx.fillRect(curX, curY, w, h);
      } else {
        ctx.lineWidth = t;
        ctx.strokeRect(curX + t / 2, curY + t / 2, w - t, h - t);
      }
      ctx.restore();
    } else if (cmd === "^BC") {
      const parts = arg.split(",");
      barcodeType = "code128";
      barcodeOrient = parseOrient(parts[0]);
      if (parts[1]) barcodeH = Math.max(24, Number(parts[1]) || barcodeH);
      barcodeShowText = (parts[2] || "Y").toUpperCase() !== "N";
    } else if (cmd === "^GF") {
      const parts = arg.split(",");
      const format = (parts[0] || "A").toUpperCase();
      const totalBytes = Number(parts[2]) || 0;
      const bytesPerRow = Number(parts[3]) || 0;
      const rawPayload = parts.slice(4).join(",").replace(/\^FS[\s\S]*$/i, "").trim();
      if (bytesPerRow > 0 && totalBytes > 0 && rawPayload.length > 0) {
        const z64Match = rawPayload.match(/^:Z64:([A-Za-z0-9+/=\s]+):/i);
        const b64Match = rawPayload.match(/^:B64:([A-Za-z0-9+/=\s]+):/i);
        if (z64Match?.[1]) {
          const decoded = z64Cache.get(z64Match[1].replace(/\s+/g, ""));
          if (decoded) {
            drawGfBitmap(ctx, decoded, curX, curY, totalBytes, bytesPerRow, fieldReverse);
          }
        } else if (b64Match?.[1]) {
          try {
            const decoded = base64ToBytes(b64Match[1]);
            drawGfBitmap(ctx, decoded, curX, curY, totalBytes, bytesPerRow, fieldReverse);
          } catch {
            // ignore malformed B64
          }
        } else if (format === "A" && !rawPayload.startsWith(":")) {
          const bytes = decodeZplGfAscii(rawPayload, totalBytes, bytesPerRow);
          drawGfBitmap(ctx, bytes, curX, curY, totalBytes, bytesPerRow, fieldReverse);
        }
      }
    } else if (cmd === "^FD") {
      const rawData = arg.replace(/\^FS[\s\S]*$/i, "");
      const text = decodeZplHex(rawData, hexIndicator).replace(/^>[:;568]/, "");
      if (barcodeType === "code128") {
        ctx.save();
        if (barcodeOrient === "R") {
          const baseX = isFieldTypeset ? curX : curX + barcodeH;
          ctx.translate(baseX, curY);
          ctx.rotate(Math.PI / 2);
          drawCode128OnCanvas(ctx, text, 0, 0, moduleW, barcodeH, barcodeShowText);
        } else if (barcodeOrient === "B") {
          ctx.translate(curX, curY);
          ctx.rotate(-Math.PI / 2);
          drawCode128OnCanvas(ctx, text, 0, 0, moduleW, barcodeH, barcodeShowText);
        } else if (barcodeOrient === "I") {
          ctx.translate(curX, curY);
          ctx.rotate(Math.PI);
          drawCode128OnCanvas(ctx, text, 0, 0, moduleW, barcodeH, barcodeShowText);
        } else {
          const baseY = isFieldTypeset ? Math.max(0, curY - barcodeH) : curY;
          drawCode128OnCanvas(ctx, text, curX, baseY, moduleW, barcodeH, barcodeShowText);
        }
        ctx.restore();
      } else {
        ctx.save();
        if (fieldReverse) {
          ctx.globalCompositeOperation = "difference";
          ctx.fillStyle = "#ffffff";
        } else {
          ctx.fillStyle = "#000000";
        }
        const renderFontPx = Math.max(10, Math.round(fontH * 0.84));
        const xScale = Math.max(0.45, Math.min(1.5, (fontW / Math.max(1, fontH)) * 0.78));
        ctx.font = `700 ${renderFontPx}px "Arial Narrow", Arial, Helvetica, sans-serif`;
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

        if (fontOrient === "R") {
          ctx.translate(isFieldTypeset ? curX : curX + fontH, curY);
          ctx.rotate(Math.PI / 2);
          drawLines(fieldBlockWidth);
        } else if (fontOrient === "B") {
          ctx.translate(curX, curY);
          ctx.rotate(-Math.PI / 2);
          drawLines(fieldBlockWidth);
        } else if (fontOrient === "I") {
          ctx.translate(curX, curY);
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

  const normRot = ((rotationDeg % 360) + 360) % 360;
  if (normRot === 0) {
    return canvas.toDataURL("image/png");
  }

  const rotCanvas = document.createElement("canvas");
  if (normRot === 90 || normRot === 270) {
    rotCanvas.width = canvas.height;
    rotCanvas.height = canvas.width;
  } else {
    rotCanvas.width = canvas.width;
    rotCanvas.height = canvas.height;
  }
  const rctx = rotCanvas.getContext("2d");
  if (!rctx) return canvas.toDataURL("image/png");
  rctx.fillStyle = "#ffffff";
  rctx.fillRect(0, 0, rotCanvas.width, rotCanvas.height);
  rctx.translate(rotCanvas.width / 2, rotCanvas.height / 2);
  rctx.rotate((normRot * Math.PI) / 180);
  rctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return rotCanvas.toDataURL("image/png");
}

export function renderZplToDataUrl(zplInput: string, sizeStr?: string, rotationDeg = 0): string {
  return renderZplInternal(zplInput, sizeStr, rotationDeg, new Map());
}

export async function renderZplToDataUrlAsync(
  zplInput: string,
  sizeStr?: string,
  rotationDeg = 0,
): Promise<string> {
  if (typeof window !== "undefined" && window.desktopBridge?.renderZplPng) {
    try {
      const res = await window.desktopBridge.renderZplPng(zplInput, sizeStr, rotationDeg);
      if (res?.ok && res.dataUrl) {
        return res.dataUrl;
      }
    } catch {
      // fall through to offline canvas renderer
    }
  }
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
  return renderZplInternal(zplInput, sizeStr, rotationDeg, z64Cache);
}
