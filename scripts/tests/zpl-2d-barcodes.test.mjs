#!/usr/bin/env node
/**
 * Permanent regression test suite for local offline ZPL 2D barcode rendering
 * (^BX Data Matrix, ^BQ QR Code, ^B7 PDF417, ^BD MaxiCode) and DHL eCommerce
 * 270-degree 4x4 -> 100x150 mm shipping label pipeline.
 *
 * Uses synthetic customer/order data only (KVKK-compliant).
 * Uses local zxing-wasm WASM binary with fetch() hard-blocked (zero network).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const DESKTOP_NM = path.join(ROOT, "apps/desktop/node_modules");
const require = createRequire(import.meta.url);

// Hard-block any external network call during the entire test run
globalThis.fetch = async () => {
  throw new Error("NETWORK_FORBIDDEN: ZPL rendering and decoding must be 100% offline");
};

const esbuild = require(path.join(DESKTOP_NM, "esbuild"));
const { prepareZXingModule, readBarcodes } = await import(
  pathToFileURL(path.join(DESKTOP_NM, "zxing-wasm/dist/es/reader/index.js")).href
);

// Load local WASM binary from disk (zero network)
const wasmBinary = fs.readFileSync(path.join(DESKTOP_NM, "zxing-wasm/dist/reader/zxing_reader.wasm"));
await prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });

// ---------- Pure-JS RGBA Canvas2D Mock for Real Rasterization in Node ----------

const renderedCanvases = new Map();
let nextDataUrlId = 1;

function mulMat(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMat(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function parseColor(style) {
  const s = String(style || "#000000").trim().toLowerCase();
  if (s === "#fff" || s === "#ffffff" || s === "white") return [255, 255, 255, 255];
  if (s === "#000" || s === "#000000" || s === "black") return [0, 0, 0, 255];
  const m = s.match(/^#([0-9a-f]{6})$/);
  if (m) {
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
  }
  return [0, 0, 0, 255];
}

function createMockCanvas() {
  let width = 300;
  let height = 150;
  let pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  const drawnTexts = [];

  const realloc = () => {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    width = w;
    height = h;
    pixels = new Uint8ClampedArray(w * h * 4).fill(255);
  };

  let mat = [1, 0, 0, 1, 0, 0];
  const stack = [];
  let fillStyle = "#000000";
  let strokeStyle = "#000000";
  let lineWidth = 1;
  let globalCompositeOperation = "source-over";
  let font = "700 20px Arial";
  let textAlign = "left";
  let textBaseline = "top";
  let pathOps = [];

  const putPixel = (px, py, rgba) => {
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const idx = (py * width + px) * 4;
    if (globalCompositeOperation === "difference") {
      pixels[idx] = Math.abs(pixels[idx] - rgba[0]);
      pixels[idx + 1] = Math.abs(pixels[idx + 1] - rgba[1]);
      pixels[idx + 2] = Math.abs(pixels[idx + 2] - rgba[2]);
      pixels[idx + 3] = 255;
    } else {
      pixels[idx] = rgba[0];
      pixels[idx + 1] = rgba[1];
      pixels[idx + 2] = rgba[2];
      pixels[idx + 3] = rgba[3];
    }
  };

  const fillTransformedRect = (x, y, w, h, rgba) => {
    const p0 = applyMat(mat, x, y);
    const p1 = applyMat(mat, x + w, y);
    const p2 = applyMat(mat, x + w, y + h);
    const p3 = applyMat(mat, x, y + h);
    const minX = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0], p3[0])));
    const maxX = Math.min(width, Math.ceil(Math.max(p0[0], p1[0], p2[0], p3[0])));
    const minY = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1], p3[1])));
    const maxY = Math.min(height, Math.ceil(Math.max(p0[1], p1[1], p2[1], p3[1])));
    for (let py = minY; py < maxY; py++) {
      for (let px = minX; px < maxX; px++) {
        putPixel(px, py, rgba);
      }
    }
  };

  const ctx = {
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = v; },
    get strokeStyle() { return strokeStyle; },
    set strokeStyle(v) { strokeStyle = v; },
    get lineWidth() { return lineWidth; },
    set lineWidth(v) { lineWidth = Number(v) || 1; },
    get globalCompositeOperation() { return globalCompositeOperation; },
    set globalCompositeOperation(v) { globalCompositeOperation = v; },
    get font() { return font; },
    set font(v) { font = String(v); },
    get textAlign() { return textAlign; },
    set textAlign(v) { textAlign = v; },
    get textBaseline() { return textBaseline; },
    set textBaseline(v) { textBaseline = v; },
    imageSmoothingEnabled: false,
    save() {
      stack.push({ mat: [...mat], fillStyle, strokeStyle, lineWidth, globalCompositeOperation, font, textAlign, textBaseline });
    },
    restore() {
      const s = stack.pop();
      if (s) {
        mat = s.mat;
        fillStyle = s.fillStyle;
        strokeStyle = s.strokeStyle;
        lineWidth = s.lineWidth;
        globalCompositeOperation = s.globalCompositeOperation;
        font = s.font;
        textAlign = s.textAlign;
        textBaseline = s.textBaseline;
      }
    },
    translate(tx, ty) { mat = mulMat(mat, [1, 0, 0, 1, tx, ty]); },
    scale(sx, sy) { mat = mulMat(mat, [sx, 0, 0, sy, 0, 0]); },
    rotate(rad) {
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      mat = mulMat(mat, [c, s, -s, c, 0, 0]);
    },
    fillRect(x, y, w, h) {
      fillTransformedRect(x, y, w, h, parseColor(fillStyle));
    },
    strokeRect(x, y, w, h) {
      const rgba = parseColor(strokeStyle);
      const t = Math.max(1, lineWidth);
      fillTransformedRect(x, y, w, t, rgba);
      fillTransformedRect(x, y + h - t, w, t, rgba);
      fillTransformedRect(x, y, t, h, rgba);
      fillTransformedRect(x + w - t, y, t, h, rgba);
    },
    beginPath() { pathOps = []; },
    moveTo(x, y) { pathOps.push({ op: "M", x, y }); },
    lineTo(x, y) { pathOps.push({ op: "L", x, y }); },
    quadraticCurveTo(cpx, cpy, x, y) { pathOps.push({ op: "L", x, y }); },
    arc(x, y, r) { pathOps.push({ op: "A", x, y, r }); },
    ellipse(x, y, rx, ry) { pathOps.push({ op: "E", x, y, rx, ry }); },
    closePath() { pathOps.push({ op: "Z" }); },
    fill() {
      const rgba = parseColor(fillStyle);
      const pts = [];
      for (const p of pathOps) {
        if (p.op === "M" || p.op === "L") {
          pts.push(applyMat(mat, p.x, p.y));
        } else if (p.op === "A" || p.op === "E") {
          const rx = p.op === "A" ? p.r : p.rx;
          const ry = p.op === "A" ? p.r : p.ry;
          const c = applyMat(mat, p.x, p.y);
          const pRight = applyMat(mat, p.x + rx, p.y);
          const pDown = applyMat(mat, p.x, p.y + ry);
          const srx = Math.hypot(pRight[0] - c[0], pRight[1] - c[1]);
          const sry = Math.hypot(pDown[0] - c[0], pDown[1] - c[1]);
          const minX = Math.max(0, Math.floor(c[0] - srx));
          const maxX = Math.min(width, Math.ceil(c[0] + srx));
          const minY = Math.max(0, Math.floor(c[1] - sry));
          const maxY = Math.min(height, Math.ceil(c[1] + sry));
          for (let py = minY; py < maxY; py++) {
            for (let px = minX; px < maxX; px++) {
              const dx = (px + 0.5 - c[0]) / Math.max(0.5, srx);
              const dy = (py + 0.5 - c[1]) / Math.max(0.5, sry);
              if (dx * dx + dy * dy <= 1) putPixel(px, py, rgba);
            }
          }
        }
      }
      if (pts.length >= 3) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const [x, y] of pts) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        const x0 = Math.max(0, Math.floor(minX));
        const x1 = Math.min(width, Math.ceil(maxX));
        const y0 = Math.max(0, Math.floor(minY));
        const y1 = Math.min(height, Math.ceil(maxY));
        for (let py = y0; py < y1; py++) {
          for (let px = x0; px < x1; px++) {
            let inside = false;
            for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
              const xi = pts[i][0], yi = pts[i][1];
              const xj = pts[j][0], yj = pts[j][1];
              const intersect = (yi > py + 0.5) !== (yj > py + 0.5) &&
                px + 0.5 < ((xj - xi) * (py + 0.5 - yi)) / (yj - yi) + xi;
              if (intersect) inside = !inside;
            }
            if (inside) putPixel(px, py, rgba);
          }
        }
      }
    },
    stroke() {
      const rgba = parseColor(strokeStyle);
      const half = Math.max(1, lineWidth) / 2;
      let prev = null;
      let first = null;
      const drawSeg = (a, b) => {
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
        const r = Math.max(1, Math.round(half * Math.hypot(mat[0], mat[1])));
        for (let s = 0; s <= steps; s++) {
          const cx = Math.round(a[0] + (dx * s) / steps);
          const cy = Math.round(a[1] + (dy * s) / steps);
          for (let oy = -r; oy <= r; oy++) {
            for (let ox = -r; ox <= r; ox++) {
              putPixel(cx + ox, cy + oy, rgba);
            }
          }
        }
      };
      for (const p of pathOps) {
        if (p.op === "M") {
          prev = applyMat(mat, p.x, p.y);
          first = prev;
        } else if (p.op === "L" && prev) {
          const cur = applyMat(mat, p.x, p.y);
          drawSeg(prev, cur);
          prev = cur;
        } else if (p.op === "Z" && prev && first) {
          drawSeg(prev, first);
          prev = first;
        }
      }
    },
    measureText(str) {
      const m = font.match(/(\d+(?:\.\d+)?)px/);
      const px = m ? Number(m[1]) : 16;
      return { width: String(str).length * px * 0.56 };
    },
    fillText(str, x, y) {
      const m = font.match(/(\d+(?:\.\d+)?)px/);
      const px = m ? Number(m[1]) : 16;
      const w = String(str).length * px * 0.56;
      const p0 = applyMat(mat, x, y);
      const p1 = applyMat(mat, x + w, y + px);
      drawnTexts.push({
        text: String(str),
        font,
        scaleX: Math.hypot(mat[0], mat[1]),
        box: {
          minX: Math.min(p0[0], p1[0]),
          maxX: Math.max(p0[0], p1[0]),
          minY: Math.min(p0[1], p1[1]),
          maxY: Math.max(p0[1], p1[1]),
        },
      });
      // Paint a faint dark marker block at text origin so auto-crop sees text bounds without obscuring barcodes
      const rgba = parseColor(fillStyle);
      fillTransformedRect(x, y, Math.min(w, 8), Math.min(px, 8), rgba);
    },
    getImageData(sx, sy, sw, sh) {
      const out = new Uint8ClampedArray(sw * sh * 4);
      for (let r = 0; r < sh; r++) {
        for (let c = 0; c < sw; c++) {
          const srcIdx = ((sy + r) * width + (sx + c)) * 4;
          const dstIdx = (r * sw + c) * 4;
          out[dstIdx] = pixels[srcIdx] ?? 255;
          out[dstIdx + 1] = pixels[srcIdx + 1] ?? 255;
          out[dstIdx + 2] = pixels[srcIdx + 2] ?? 255;
          out[dstIdx + 3] = pixels[srcIdx + 3] ?? 255;
        }
      }
      return { data: out, width: sw, height: sh };
    },
    putImageData(imgData, dx, dy) {
      for (let r = 0; r < imgData.height; r++) {
        for (let c = 0; c < imgData.width; c++) {
          const px = dx + c;
          const py = dy + r;
          if (px < 0 || py < 0 || px >= width || py >= height) continue;
          const srcIdx = (r * imgData.width + c) * 4;
          const dstIdx = (py * width + px) * 4;
          pixels[dstIdx] = imgData.data[srcIdx];
          pixels[dstIdx + 1] = imgData.data[srcIdx + 1];
          pixels[dstIdx + 2] = imgData.data[srcIdx + 2];
          pixels[dstIdx + 3] = imgData.data[srcIdx + 3];
        }
      }
    },
    drawImage(srcCanvas, ...args) {
      const srcBuf = srcCanvas._getImageBuffer();
      const sw = srcBuf.width;
      const sh = srcBuf.height;
      let sx = 0, sy = 0, sWidth = sw, sHeight = sh;
      let dx = 0, dy = 0, dWidth = sw, dHeight = sh;
      if (args.length === 2) {
        [dx, dy] = args;
      } else if (args.length === 4) {
        [dx, dy, dWidth, dHeight] = args;
      } else if (args.length === 8) {
        [sx, sy, sWidth, sHeight, dx, dy, dWidth, dHeight] = args;
      }
      // Fast exact copy/rotate using current transform matrix
      const invDet = mat[0] * mat[3] - mat[1] * mat[2];
      if (Math.abs(invDet) < 1e-9) return;
      const corners = [
        applyMat(mat, dx, dy),
        applyMat(mat, dx + dWidth, dy),
        applyMat(mat, dx + dWidth, dy + dHeight),
        applyMat(mat, dx, dy + dHeight),
      ];
      const minX = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[0]))));
      const maxX = Math.min(width, Math.ceil(Math.max(...corners.map((c) => c[0]))));
      const minY = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[1]))));
      const maxY = Math.min(height, Math.ceil(Math.max(...corners.map((c) => c[1]))));
      for (let py = minY; py < maxY; py++) {
        for (let px = minX; px < maxX; px++) {
          const rx = px + 0.5 - mat[4];
          const ry = py + 0.5 - mat[5];
          const ux = (mat[3] * rx - mat[2] * ry) / invDet;
          const uy = (-mat[1] * rx + mat[0] * ry) / invDet;
          const srcX = Math.floor(sx + ((ux - dx) / dWidth) * sWidth);
          const srcY = Math.floor(sy + ((uy - dy) / dHeight) * sHeight);
          if (srcX >= 0 && srcX < sw && srcY >= 0 && srcY < sh) {
            const sIdx = (srcY * sw + srcX) * 4;
            const dIdx = (py * width + px) * 4;
            pixels[dIdx] = srcBuf.data[sIdx];
            pixels[dIdx + 1] = srcBuf.data[sIdx + 1];
            pixels[dIdx + 2] = srcBuf.data[sIdx + 2];
            pixels[dIdx + 3] = srcBuf.data[sIdx + 3];
          }
        }
      }
    },
  };

  const canvas = {
    get width() { return width; },
    set width(v) { width = v; realloc(); },
    get height() { return height; },
    set height(v) { height = v; realloc(); },
    getContext(kind) { return kind === "2d" ? ctx : null; },
    _getImageBuffer() { return { data: new Uint8ClampedArray(pixels), width, height, drawnTexts: [...drawnTexts] }; },
    toDataURL(mime = "image/png") {
      const id = `mock_${nextDataUrlId++}`;
      renderedCanvases.set(id, { data: new Uint8ClampedArray(pixels), width, height, drawnTexts: [...drawnTexts] });
      return `data:${mime};base64,${Buffer.from(id).toString("base64")}`;
    },
  };
  return canvas;
}

function getCanvasFromDataUrl(dataUrl) {
  const m = String(dataUrl || "").match(/^data:image\/png;base64,(.+)$/);
  assert.ok(m, `Expected PNG data URL, got: ${String(dataUrl).slice(0, 60)}`);
  const id = Buffer.from(m[1], "base64").toString("utf8");
  const entry = renderedCanvases.get(id);
  assert.ok(entry, `Mock canvas buffer not found for id=${id}`);
  return entry;
}

// Install minimal browser globals for zplRenderer.ts + ordersPrint.ts
const storageMap = new Map();
let lastPrintedHtml = "";
globalThis.window = {
  localStorage: {
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  },
  setTimeout: globalThis.setTimeout,
  desktopBridge: {
    printLabelHtml: async (html) => {
      lastPrintedHtml = html;
      return { ok: true, silent: true, printer: "Test-Thermal-100x150" };
    },
  },
};
globalThis.document = {
  createElement: (tag) => {
    if (tag === "canvas") return createMockCanvas();
    throw new Error(`Unsupported mock element: ${tag}`);
  },
};

// Bundle real production zplRenderer.ts and ordersPrint.ts in temp dir
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cnr-zpl-2d-test-"));
const bundledZplPath = path.join(tmpDir, "zplRenderer.mjs");
const bundledPrintPath = path.join(tmpDir, "ordersPrint.mjs");

await esbuild.build({
  entryPoints: [path.join(ROOT, "apps/desktop/src/utils/zplRenderer.ts")],
  outfile: bundledZplPath,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  nodePaths: [DESKTOP_NM],
});

await esbuild.build({
  entryPoints: [path.join(ROOT, "apps/desktop/src/utils/ordersPrint.ts")],
  outfile: bundledPrintPath,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  nodePaths: [DESKTOP_NM],
});

const zplMod = await import(pathToFileURL(bundledZplPath).href);
const printMod = await import(pathToFileURL(bundledPrintPath).href);

// ---------- Test Runner ----------

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.message : String(err)}`);
  }
}

function setPrefs(overrides = {}) {
  storageMap.set(
    "commerce_hub_printer_prefs_v1",
    JSON.stringify({
      labelPrinter: "Test-Thermal-100x150",
      picklistPrinter: "",
      picklistPaperMode: "a5_a4_tray_center",
      zplQuality: {
        autoCrop: true,
        quietZoneDots: 14,
        monochrome1Bit: true,
        darknessThreshold: 185,
        fontScalePct: 100,
        fontWidthPct: 64,
        boldText: true,
        renderScale: 2,
        ...overrides,
      },
    }),
  );
  if (typeof zplMod.clearZplRenderCache === "function") zplMod.clearZplRenderCache();
}

function countDarkPixels(buf, x0, y0, x1, y1) {
  let dark = 0;
  const minX = Math.max(0, Math.floor(x0));
  const maxX = Math.min(buf.width, Math.ceil(x1));
  const minY = Math.max(0, Math.floor(y0));
  const maxY = Math.min(buf.height, Math.ceil(y1));
  for (let y = minY; y < maxY; y++) {
    for (let x = minX; x < maxX; x++) {
      const idx = (y * buf.width + x) * 4;
      if (buf.data[idx] < 128) dark++;
    }
  }
  return dark;
}

console.log("\n=== ZPL 2D Barkod Yerel Cizim & DHL Regresyon Testleri ===");

// 1. ^BX Data Matrix rendering + independent ZXing decode
await test("1. ^BX Data Matrix gercek cizim ve ZXing ile birebir veri dogrulama", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const payload = "DHL-TR-2026-REF987654321";
  const zpl = `^XA^PW812^LL812^FO120,120^BXN,8,200^FD${payload}^FS^XZ`;
  const url = await zplMod.renderZplToDataUrlAsync(zpl, "4x4", 0);
  const buf = getCanvasFromDataUrl(url);
  const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
  const dm = decoded.find((r) => r.format === "DataMatrix");
  assert.ok(dm, `DataMatrix okunamadi (bulunanlar: ${JSON.stringify(decoded.map((d) => d.format))})`);
  assert.equal(dm.text, payload);
});

// 2. ^BQ QR Code rendering + ^FD switches (QA,/MA,/LA,/HA,) + independent ZXing decode
await test("2. ^BQ QR Kod gercek cizim, ^FD anahtar ayristirma ve ZXing dogrulama", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const payload = "MNG|901234567890|IST|34000|TEST-ALICI";
  const zpl = `^XA^PW812^LL812^FO140,140^BQN,2,6,Q^FDQA,${payload}^FS^XZ`;
  const url = await zplMod.renderZplToDataUrlAsync(zpl, "4x4", 0);
  const buf = getCanvasFromDataUrl(url);
  const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
  const qr = decoded.find((r) => r.format === "QRCode");
  assert.ok(qr, `QRCode okunamadi (bulunanlar: ${JSON.stringify(decoded.map((d) => d.format))})`);
  assert.equal(qr.text, payload);
});

// 3. Linear ^BC + 2D square barcode together on the same label
await test("3. Cizgili (^BC) ve 2D kare barkod ayni etikette birlikte okunur", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const trackNo = "901234567890";
  const qrData = "DHL|TR|901234567890|PKG01";
  const zpl = [
    "^XA^PW812^LL812",
    `^FO80,60^BY3,2,100^BCN,100,N,N,N^FD${trackNo}^FS`,
    `^FO120,260^BXN,8,200^FD${qrData}^FS`,
    "^XZ",
  ].join("\n");
  const url = await zplMod.renderZplToDataUrlAsync(zpl, "4x4", 0);
  const buf = getCanvasFromDataUrl(url);
  const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
  const c128 = decoded.find((r) => r.format === "Code128");
  const dm = decoded.find((r) => r.format === "DataMatrix");
  assert.ok(c128, `Code128 okunamadi: ${JSON.stringify(decoded)}`);
  assert.ok(dm, `DataMatrix okunamadi: ${JSON.stringify(decoded)}`);
  assert.equal(c128.text, trackNo);
  assert.equal(dm.text, qrData);
});

// 4. 270-degree rotated DHL 4x4 label with both ^BC and 2D barcode
await test("4. 270 derece donuslu DHL 4x4 etiketinde cizgili + 2D barkod eksiksiz okunur", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  const trackNo = "412589630147";
  const dhl2d = "DHL-ECOMM-TR|412589630147|SUBE-34|DESI-2";
  const zpl = [
    "^XA^PW812^LL812",
    "^FO40,40^A0N,28,28^FDDHL eCommerce TEST^FS",
    `^FO60,110^BY3,2,90^BCN,90,N,N,N^FD${trackNo}^FS`,
    `^FO500,320^BXN,7,200^FD${dhl2d}^FS`,
    "^FO40,560^A0N,24,24^FDALICI: ORNEK MUSTERI ISTANBUL^FS",
    "^XZ",
  ].join("\n");
  const url = await zplMod.renderZplToDataUrlAsync(zpl, "4x4", 270);
  const buf = getCanvasFromDataUrl(url);
  const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
  const c128 = decoded.find((r) => r.format === "Code128");
  const dm = decoded.find((r) => r.format === "DataMatrix");
  assert.ok(c128, `270° DHL etiketinde Code128 okunamadi: ${JSON.stringify(decoded)}`);
  assert.ok(dm, `270° DHL etiketinde DataMatrix okunamadi: ${JSON.stringify(decoded)}`);
  assert.equal(c128.text, trackNo);
  assert.equal(dm.text, dhl2d);
});

// 5. 100x150 mm print output via printCargoLabel100x150
await test("5. 100x150 mm yazdirma ciktisi 2D barkodlu PNG ve marj/olcek ile uretilir", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  lastPrintedHtml = "";
  const zpl = "^XA^PW812^LL812^FO120,120^BQN,2,6,M^FDMA,DHL-PRINT-100X150^FS^XZ";
  const res = await printMod.printCargoLabel100x150({
    orderCode: "TEST-DHL-001",
    cargo: "DHL",
    format: "zpl",
    zpl,
    zplSize: "4x4",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 2, offsetYMm: -1, scalePct: 96 },
  });
  assert.equal(res.ok, true, `printCargoLabel100x150 basarisiz: ${res.error}`);
  assert.match(lastPrintedHtml, /@page\s*\{\s*size:\s*100mm\s+150mm;\s*margin:\s*0;\s*\}/);
  assert.match(lastPrintedHtml, /translate\(2mm,\s*-1mm\)\s*scale\(0\.96\)/);
  const imgMatch = lastPrintedHtml.match(/src="(data:image\/png;base64,[^"]+)"/);
  assert.ok(imgMatch, "Yazdirma HTML icinde PNG img bulunamadi");
  const buf = getCanvasFromDataUrl(imgMatch[1]);
  const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
  const qr = decoded.find((r) => r.format === "QRCode");
  assert.ok(qr && qr.text === "DHL-PRINT-100X150", `Yazdirilan HTML icindeki QR okunamadi: ${JSON.stringify(decoded)}`);
});

// 6. Different scale and margin settings (renderScale 2/3, autoCrop on/off, quietZoneDots)
await test("6. Farkli olcek (renderScale 2 ve 3) ve marj/kirpma ayarlarinda barkod bozulmaz", async () => {
  const payload = "SCALE-MARGIN-CHECK-2026";
  const zpl = `^XA^PW812^LL812^FO150,150^BXN,6,200^FD${payload}^FS^XZ`;
  for (const cfg of [
    { renderScale: 2, autoCrop: true, quietZoneDots: 8 },
    { renderScale: 3, autoCrop: true, quietZoneDots: 24 },
    { renderScale: 2, autoCrop: false, quietZoneDots: 14 },
  ]) {
    setPrefs(cfg);
    const url = await zplMod.renderZplToDataUrlAsync(zpl, "4x4", 270);
    const buf = getCanvasFromDataUrl(url);
    const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
    const dm = decoded.find((r) => r.format === "DataMatrix");
    assert.ok(dm && dm.text === payload, `Ayar ${JSON.stringify(cfg)} ile barkod okunamadi`);
  }
});

// 7. No clipping and no overlap between text, linear barcode, and 2D barcode
await test("7. Barkod tasmasi/kesilmesi ve metin/barkod cakismasi olmaz", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const payload = "NO-OVERLAP-99887766";
  const zpl = [
    "^XA^PW812^LL812",
    "^FO40,40^A0N,24,24^FDALICI: DENEME ADRESI^FS",
    "^FO40,120^BY2,2,80^BCN,80,N,N,N^FD887766554433^FS",
    `^FO500,450^BXN,6,200^FD${payload}^FS`,
    "^XZ",
  ].join("\n");
  const url = await zplMod.renderZplToDataUrlAsync(zpl, "4x4", 0);
  const buf = getCanvasFromDataUrl(url);
  const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
  const dm = decoded.find((r) => r.format === "DataMatrix");
  assert.ok(dm && dm.text === payload, "DataMatrix okunamadi");
  // Check 2D barcode bounding box is within canvas bounds and does not overlap text area (y < 100)
  const pos = dm.position;
  const xs = [pos.topLeft.x, pos.topRight.x, pos.bottomLeft.x, pos.bottomRight.x];
  const ys = [pos.topLeft.y, pos.topRight.y, pos.bottomLeft.y, pos.bottomRight.y];
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  assert.ok(minX >= 0 && maxX <= buf.width && minY >= 0 && maxY <= buf.height, "2D barkod sinir disina tasti");
  assert.ok(minY > 400, `2D barkod yanlis dikey konumda (minY=${minY}, beklenen > 400)`);
  assert.ok(minX > 900, `2D barkod yanlis yatay konumda (minX=${minX}, beklenen > 900)`);
});

// 8. Old cached ZPL labels render 2D barcode without re-calling DHL API
await test("8. Onbellekten gelen eski resmi ZPL etiketi yeni motorla 2D barkod cizer", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  // Simulate cached ZPL retrieved from KV/D1 without calling DHL API
  const cachedDhlZpl = [
    "^XA^PW812^LL812",
    "^FO60,60^BY2,2,80^BCN,80,N,N,N^FD554433221100^FS",
    "^FO420,420^BQN,2,5,M^FDMA,CACHED-DHL-ZPL-2026^FS",
    "^XZ",
  ].join("\n");
  const url = await zplMod.renderZplToDataUrlAsync(cachedDhlZpl, "4x4", 270);
  const buf = getCanvasFromDataUrl(url);
  const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
  const qr = decoded.find((r) => r.format === "QRCode");
  assert.ok(qr && qr.text === "CACHED-DHL-ZPL-2026", "Onbellekteki ZPL icindeki QR barkod cizilemedi");
});

// 9. Raw 2D barcode payload is NEVER rendered as plain text
await test("9. 2D barkod ham verisi (^BQ/^BX/^B7/^BD) duz metin olarak basilmaz", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const secretDm = "DM_RAW_NEVER_TEXT_123";
  const secretQr = "QR_RAW_NEVER_TEXT_456";
  const zpl = [
    "^XA^PW812^LL812",
    `^FO100,100^BXN,6,200^FD${secretDm}^FS`,
    `^FO400,100^BQN,2,5,Q^FDQA,${secretQr}^FS`,
    "^XZ",
  ].join("\n");
  const url = await zplMod.renderZplToDataUrlAsync(zpl, "4x4", 0);
  const buf = getCanvasFromDataUrl(url);
  const allTexts = buf.drawnTexts.map((t) => t.text).join(" ");
  assert.ok(!allTexts.includes(secretDm), "DataMatrix ham verisi metin olarak basildi");
  assert.ok(!allTexts.includes(secretQr), "QR ham verisi metin olarak basildi");
  assert.ok(!allTexts.includes("QA,"), "QR kontrol anahtari (QA,) metin olarak basildi");
});

// 10. ^B7 PDF417 + ^BD MaxiCode + ^FH hex decoding support
await test("10. ^B7 PDF417 (ZXing dogrulamali), ^BD MaxiCode ve ^FH hex cozumu desteklenir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  // ^B7 PDF417 decoded by ZXing
  const pdfPayload = "PDF417-TEST-2026-TR";
  const zplPdf = `^XA^PW812^LL812^FO80,100^BY2,3,10^B7N,10,2,0,0,N^FD${pdfPayload}^FS^XZ`;
  const urlPdf = await zplMod.renderZplToDataUrlAsync(zplPdf, "4x4", 0);
  const bufPdf = getCanvasFromDataUrl(urlPdf);
  const decPdf = await readBarcodes({ data: bufPdf.data, width: bufPdf.width, height: bufPdf.height });
  const p417 = decPdf.find((r) => r.format === "PDF417");
  assert.ok(p417 && p417.text === pdfPayload, `PDF417 okunamadi: ${JSON.stringify(decPdf)}`);

  // ^FH hex escape inside ^BX Data Matrix (_3A -> ':')
  const zplHex = "^XA^PW812^LL812^FO120,120^BXN,7,200^FH_^FDDHL_3A998877^FS^XZ";
  const urlHex = await zplMod.renderZplToDataUrlAsync(zplHex, "4x4", 0);
  const bufHex = getCanvasFromDataUrl(urlHex);
  const decHex = await readBarcodes({ data: bufHex.data, width: bufHex.width, height: bufHex.height });
  const dmHex = decHex.find((r) => r.format === "DataMatrix");
  assert.ok(dmHex && dmHex.text === "DHL:998877", `^FH hex DataMatrix yanlis: ${JSON.stringify(decHex)}`);

  // ^BD MaxiCode renders non-empty symbol without error
  const zplMaxi = "^XA^PW812^LL812^FO100,100^BD2,1,1^FH^FD001840152382802_1D840_1D001_1D1Z12345678_1DUPSN_1D123456_1D123_1D_1D1/1_1D10_1DN_1D_1DISTANBUL_1DTR^FS^XZ";
  const urlMaxi = await zplMod.renderZplToDataUrlAsync(zplMaxi, "4x4", 0);
  const bufMaxi = getCanvasFromDataUrl(urlMaxi);
  assert.ok(countDarkPixels(bufMaxi, 180, 180, 500, 500) > 500, "MaxiCode cizimi bos kaldi");
});

// 11. Zero external network calls (enforced globally via fetch override + source check)
await test("11. Dis ag erisimi olmadan calisir ve harici barkod servisi kullanmaz", async () => {
  const zplSrc = fs.readFileSync(path.join(ROOT, "apps/desktop/src/utils/zplRenderer.ts"), "utf8");
  assert.doesNotMatch(zplSrc, /labelary|api\.qrserver|chart\.googleapis|quickchart|cdn\.jsdelivr/i);
  // Global fetch is hard-blocked above; verify another render succeeds
  const url = await zplMod.renderZplToDataUrlAsync("^XA^PW812^LL812^FO100,100^BXN,7,200^FDOFFLINE-OK^FS^XZ", "4x4", 0);
  assert.ok(url.startsWith("data:image/png;base64,"));
});

// 12. Other carrier labels (HepsiJet 4x3.1 @ 270, Trendyol/HB 4x6 @ 0, ^GF graphic) remain intact
await test("12. Diger kargo etiketleri (HepsiJet, Trendyol, Hepsiburada, N11, T-Soft) bozulmaz", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  const hepsijetZpl = "^XA^PW812^LL629^FO50,50^GB700,4,4^FS^FO80,100^BY3,2,90^BCN,90,N,N,N^FDHJ9876543210^FS^XZ";
  const trendyolZpl = "^XA^PW812^LL1218^FO80,120^BY3,2,100^BCN,100,N,N,N^FD7340011223344^FS^XZ";
  for (const [label, zpl, size, rot, expected] of [
    ["HepsiJet", hepsijetZpl, "4x3.1", 270, "HJ9876543210"],
    ["Trendyol", trendyolZpl, "4x6", 0, "7340011223344"],
  ]) {
    const url = await zplMod.renderZplToDataUrlAsync(zpl, size, rot);
    const buf = getCanvasFromDataUrl(url);
    const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
    const c128 = decoded.find((r) => r.format === "Code128");
    assert.ok(c128 && c128.text === expected, `${label} barkodu okunamadi: ${JSON.stringify(decoded)}`);
  }
});

// 13. Malformed or unsupported 2D barcode commands fail explicitly (never silent skip/success)
await test("13. Hatali veya desteklenmeyen 2D barkod komutlari sessizce atlanmaz, acik hata verir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  assert.equal(typeof zplMod.renderZplToResultAsync, "function", "renderZplToResultAsync disari aktarilmali");

  // Unsupported 2D command (^B0 Aztec)
  const unsupZpl = "^XA^PW812^LL812^FO100,100^B0N,5,N,0,N,1,0^FDUNSUPPORTED-AZTEC^FS^XZ";
  const unsupRes = await zplMod.renderZplToResultAsync(unsupZpl, "4x4", 0);
  assert.equal(unsupRes.ok, false, "Desteklenmeyen ^B0 komutu basarili donmemeli");
  assert.ok(unsupRes.error && unsupRes.error.includes("^B0"), `Acik hata mesaji ^B0 icermeli: ${unsupRes.error}`);

  // Malformed empty ^BX payload
  const emptyBxZpl = "^XA^PW812^LL812^FO100,100^BXN,6,200^FD^FS^XZ";
  const emptyRes = await zplMod.renderZplToResultAsync(emptyBxZpl, "4x4", 0);
  assert.equal(emptyRes.ok, false, "Bos ^BX barkodu basarili donmemeli");

  // printCargoLabel100x150 MUST NOT print or return ok:true when a mandatory barcode fails
  lastPrintedHtml = "";
  const printFail = await printMod.printCargoLabel100x150({
    orderCode: "TEST-BAD-2D",
    cargo: "DHL",
    format: "zpl",
    zpl: unsupZpl,
    zplSize: "4x4",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(printFail.ok, false, "Hatali 2D barkodlu etiket yazdirilmis sayilmamali");
  assert.equal(lastPrintedHtml, "", "Hatali 2D barkodlu etiket yaziciya gonderilmemeli");
});

// 14. Exact Codex Repro #1: Right-edge clipping (^FO790,200 on 4x4 @ 270deg)
await test("14. Sagdan tasan kare barkod (Codex repro: ^FO790,200 4x4 270deg) kesilmeden engellenir", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  const codexClipZpl =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^FO790,200^BXN,6,200^FDDHL-LOCAL-TEST-2026^FS^XZ";
  const res = await zplMod.renderZplToResultAsync(codexClipZpl, "4x4", 270);
  assert.equal(res.ok, false, "Sagdan tasan kare barkod basarili donmemeli");
  assert.ok(res.error && /sınır|taş/i.test(res.error), `Acik sinir hatasi bekleniyordu: ${res.error}`);
  assert.ok(!res.error.includes("DHL-LOCAL-TEST-2026"), "Hata mesaji ham barkod verisi sizdirmamali");
  assert.ok(!res.error.includes("^XA"), "Hata mesaji ham ZPL sizdirmamali");

  // Physical print call must NOT fire
  lastPrintedHtml = "";
  const printRes = await printMod.printCargoLabel100x150({
    orderCode: "TEST-CLIP-RIGHT",
    cargo: "DHL",
    format: "zpl",
    zpl: codexClipZpl,
    zplSize: "4x4",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(printRes.ok, false, "Sagdan tasan barkod yazdirilmamali");
  assert.equal(lastPrintedHtml, "", "Hatali etikette fiziksel yazdirma cagrisi yapilmamali");
});

// 15. Left, Top, Bottom, and Completely-Outside 2D barcode clipping detection
await test("15. Soldan, ustten, alttan tasan ve tamamen etiket disinda kalan 2D barkodlar engellenir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const cases = [
    ["Soldan tasan (^FT B orient)", "^XA^PW812^LL812^FT30,400^BXB,6,200^FDLEFT-CLIP-TEST^FS^XZ"],
    ["Soldan tasan (negatif ^FO)", "^XA^PW812^LL812^FO-15,200^BXN,6,200^FDLEFT-NEG-TEST^FS^XZ"],
    ["Ustten tasan (^FT N orient)", "^XA^PW812^LL812^FT200,30^BXN,6,200^FDTOP-CLIP-TEST^FS^XZ"],
    ["Alttan tasan (^FO y=785)", "^XA^PW812^LL812^FO200,785^BXN,6,200^FDBOTTOM-CLIP-TEST^FS^XZ"],
    ["Tamamen disarida (^FO900,900)", "^XA^PW812^LL812^FO900,900^BQN,2,5,Q^FDQA,OUTSIDE-LABEL^FS^XZ"],
  ];
  for (const [label, zpl] of cases) {
    const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 0);
    assert.equal(res.ok, false, `${label} basarili donmemeli`);
    assert.ok(res.error && res.error.length > 0, `${label} icin acik hata mesaji donmeli`);
  }
});

// 16. Valid in-bounds ^FO/^FT, ^LH, ^FW, N/R/I/B orientations + 270deg + ZXing decode
await test("16. Gecerli sinir ici ^FO/^FT, ^LH, ^FW ve N/R/I/B yonlerinde kare barkodlar ZXing ile okunur", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  for (const orient of ["N", "R", "I", "B"]) {
    const payload = `ORIENT-${orient}-VALID-2026`;
    const zpl = `^XA^PW812^LL812^LH10,10^FW${orient}^FO260,260^BX,6,200^FD${payload}^FS^XZ`;
    const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 270);
    assert.equal(res.ok, true, `Yon ${orient} gecerli barkod reddedildi: ${res.error}`);
    const buf = getCanvasFromDataUrl(res.dataUrl);
    const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
    const dm = decoded.find((r) => r.format === "DataMatrix");
    assert.ok(dm && dm.text === payload, `Yon ${orient} DataMatrix ZXing ile okunamadi: ${JSON.stringify(decoded)}`);
  }

  // Valid ^FT in-bounds QR Code
  const ftPayload = "FT-VALID-QR-2026";
  const ftZpl = `^XA^PW812^LL812^FT160,360^BQN,2,5,M^FDMA,${ftPayload}^FS^XZ`;
  const ftRes = await zplMod.renderZplToResultAsync(ftZpl, "4x4", 0);
  assert.equal(ftRes.ok, true, `Gecerli ^FT QR reddedildi: ${ftRes.error}`);
  const ftBuf = getCanvasFromDataUrl(ftRes.dataUrl);
  const ftDec = await readBarcodes({ data: ftBuf.data, width: ftBuf.width, height: ftBuf.height });
  const ftQr = ftDec.find((r) => r.format === "QRCode");
  assert.ok(ftQr && ftQr.text === ftPayload, `^FT QR ZXing ile okunamadi: ${JSON.stringify(ftDec)}`);
});

// 17. Physical 100x150 mm print area margin/scale overflow blocks printing
await test("17. 100x150 mm fiziksel baski alanindan marj/olcek ile tasan kare barkod yazdirilmaz", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const validZpl = "^XA^PW812^LL812^FO580,580^BXN,6,200^FDPRINT-MARGIN-TEST^FS^XZ";
  // Safe margin/scale -> succeeds
  lastPrintedHtml = "";
  const okPrint = await printMod.printCargoLabel100x150({
    orderCode: "TEST-MARGIN-OK",
    cargo: "DHL",
    format: "zpl",
    zpl: validZpl,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(okPrint.ok, true, `Gecerli marj yazdirma basarisiz: ${okPrint.error}`);

  // Extreme positive offsetXMm pushing 2D barcode past 100mm right edge -> blocked!
  lastPrintedHtml = "";
  const overflowPrint = await printMod.printCargoLabel100x150({
    orderCode: "TEST-MARGIN-OVERFLOW",
    cargo: "DHL",
    format: "zpl",
    zpl: validZpl,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 35, offsetYMm: 0, scalePct: 120 },
  });
  assert.equal(overflowPrint.ok, false, "100x150 mm alanindan tasan marj/olcek ile yazdirma engellenmeli");
  assert.equal(lastPrintedHtml, "", "Tasan baski yaziciya gonderilmemeli");
});

// 18. Exact Codex Repro #2: ^BX command present without ^FD (^FS right after ^BX)
await test("18. ^FD tamamen eksik ^BX komutu (Codex repro) yakalanir ve yazdirilmaz", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  const codexMissingFdZpl =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^FO460,200^BXN,6,200^FS^XZ";
  const res = await zplMod.renderZplToResultAsync(codexMissingFdZpl, "4x4", 270);
  assert.equal(res.ok, false, "^FD eksik ^BX etiketi basarili donmemeli");
  assert.equal(res.rendered2dCount, 0);
  assert.ok(res.error && /eksik/i.test(res.error), `Acik eksik veri hatasi bekleniyordu: ${res.error}`);
  assert.ok(!res.error.includes("^XA") && !res.error.includes("123456789012"), "Hata mesaji ham ZPL/veri sizdirmamali");

  // Physical print call must NOT fire
  lastPrintedHtml = "";
  const printRes = await printMod.printCargoLabel100x150({
    orderCode: "TEST-MISSING-FD-BX",
    cargo: "DHL",
    format: "zpl",
    zpl: codexMissingFdZpl,
    zplSize: "4x4",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(printRes.ok, false, "^FD eksik etiket yazdirilmis sayilmamali");
  assert.equal(lastPrintedHtml, "", "^FD eksik etiket yaziciya gonderilmemeli");
});

// 19. Missing ^FD on ^BQ, ^B7, ^BD, before ^XZ, and truncated ZPL
await test("19. ^BQ, ^B7, ^BD eksik veri, ^XZ oncesi eksik veri ve yarim kalan ZPL engellenir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const cases = [
    ["^BQ ^FD eksik (^FS)", "^XA^PW812^LL812^FO100,100^BQN,2,5,Q^FS^XZ"],
    ["^B7 ^FD eksik (^FS)", "^XA^PW812^LL812^FO100,100^B7N,8,2,0,0,N^FS^XZ"],
    ["^BD ^FD eksik (^FS)", "^XA^PW812^LL812^FO100,100^BD2,1,1^FS^XZ"],
    ["^BX ^FD eksik (^XZ)", "^XA^PW812^LL812^FO100,100^BXN,6,200^XZ"],
    ["Yarim kalan ZPL (^FS/^XZ yok)", "^XA^PW812^LL812^FO100,100^BXN,6,200"],
    ["Gecersiz ^B7 cols*rows>928", "^XA^PW812^LL812^FO80,80^B7N,6,2,30,40,N^FDINVALID-PDF417^FS^XZ"],
  ];
  for (const [label, zpl] of cases) {
    const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 0);
    assert.equal(res.ok, false, `${label} basarili donmemeli`);
    assert.ok(res.error && !res.error.includes("^XA"), `${label} hata mesaji ham ZPL sizdirmamali`);
  }
});

// 20. Multiple 2D barcodes: 1 valid + 1 missing fails; 2 valid both decode cleanly
await test("20. Coklu 2D barkodda biri eksikse etiket reddedilir, ikisi de gecerliyse ikisi birden okunur", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  // One valid DataMatrix + one missing ^FD QR -> MUST FAIL
  const mixedZpl = [
    "^XA^PW812^LL812",
    "^FO100,100^BXN,6,200^FDVALID-FIRST-DM^FS",
    "^FO400,100^BQN,2,5,Q^FS",
    "^XZ",
  ].join("");
  const mixedRes = await zplMod.renderZplToResultAsync(mixedZpl, "4x4", 0);
  assert.equal(mixedRes.ok, false, "Bir gecerli + bir eksik 2D barkodlu etiket basarili donmemeli");

  // Two valid 2D barcodes (DataMatrix + QR) -> BOTH decoded by ZXing
  const bothValidZpl = [
    "^XA^PW812^LL812",
    "^FO100,100^BXN,7,200^FDMULTI-DM-2026^FS",
    "^FO420,100^BQN,2,5,Q^FDQA,MULTI-QR-2026^FS",
    "^XZ",
  ].join("");
  const bothRes = await zplMod.renderZplToResultAsync(bothValidZpl, "4x4", 0);
  assert.equal(bothRes.ok, true, `Iki gecerli 2D barkod reddedildi: ${bothRes.error}`);
  assert.equal(bothRes.rendered2dCount, 2);
  const buf = getCanvasFromDataUrl(bothRes.dataUrl);
  const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
  assert.ok(decoded.some((r) => r.format === "DataMatrix" && r.text === "MULTI-DM-2026"));
  assert.ok(decoded.some((r) => r.format === "QRCode" && r.text === "MULTI-QR-2026"));
});

// 21. Valid linear-only label + valid ^FV (Field Variable) + failed render NOT cached
await test("21. Yalnizca cizgili barkodlu etiket, gecerli ^FV alani ve hatali render onbellek korumasi", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  // Linear-only label must still pass
  const linearOnly = "^XA^PW812^LL812^FO60,100^BY3,2,90^BCN,90,N,N,N^FD998877665544^FS^XZ";
  const linRes = await zplMod.renderZplToResultAsync(linearOnly, "4x4", 0);
  assert.equal(linRes.ok, true, `Yalnizca cizgili etiket basarisiz: ${linRes.error}`);
  assert.equal(linRes.rendered2dCount, 0);

  // Valid ^FV (Field Variable) per official Zebra ZPL II spec
  const fvZpl = "^XA^PW812^LL812^FO120,120^BXN,7,200^FH_^FVDHL_3AFV2026^FS^XZ";
  const fvRes = await zplMod.renderZplToResultAsync(fvZpl, "4x4", 0);
  assert.equal(fvRes.ok, true, `Gecerli ^FV alani reddedildi: ${fvRes.error}`);
  const fvBuf = getCanvasFromDataUrl(fvRes.dataUrl);
  const fvDec = await readBarcodes({ data: fvBuf.data, width: fvBuf.width, height: fvBuf.height });
  assert.ok(fvDec.some((r) => r.format === "DataMatrix" && r.text === "DHL:FV2026"), `^FV DataMatrix okunamadi: ${JSON.stringify(fvDec)}`);

  // Failed render must NOT be cached (calling twice still returns ok:false, empty dataUrl)
  const badZpl = "^XA^PW812^LL812^FO460,200^BXN,6,200^FS^XZ";
  const fail1 = await zplMod.renderZplToResultAsync(badZpl, "4x4", 270);
  const fail2 = await zplMod.renderZplToResultAsync(badZpl, "4x4", 270);
  assert.equal(fail1.ok, false);
  assert.equal(fail2.ok, false);
  assert.equal(fail1.dataUrl, "");
  assert.equal(fail2.dataUrl, "");
});

// 22. Codex TEST 1 & TEST 2: ^BC followed by ^FO and ^FT (4x4, 270deg, X=5mm, Y=3mm, 100%)
await test("22. ^BC ardindan ^FO ve ^FT geldiginde iki Code128 barkodu da ZXing ile eksiksiz okunur", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const test1Zpl =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^BY2^BCN,70,N,N,N^FO50,125^FD654321098765^FS^XZ";
  const test2Zpl =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^BY2^BCN,70,N,N,N^FT50,180^FD654321098765^FS^XZ";

  for (const [label, zpl] of [
    ["TEST 1 (^BC -> ^FO)", test1Zpl],
    ["TEST 2 (^BC -> ^FT)", test2Zpl],
  ]) {
    const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 270);
    assert.equal(res.ok, true, `${label} basarisiz oldu: ${res.error}`);
    const marginCheck = zplMod.validatePrint2dBounds(res, { offsetXMm: 5, offsetYMm: 3, scalePct: 100 });
    assert.equal(marginCheck.ok, true, `${label} 5mm/3mm/%100 baski kontrolu basarisiz: ${marginCheck.error}`);
    const buf = getCanvasFromDataUrl(res.dataUrl);
    const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
    assert.ok(
      decoded.some((r) => r.format === "Code128" && r.text === "123456789012"),
      `${label} ilk Code128 okunamadi: ${JSON.stringify(decoded)}`,
    );
    assert.ok(
      decoded.some((r) => r.format === "Code128" && r.text === "654321098765"),
      `${label} ikinci Code128 (^FO/^FT sonrasi) kayboldu: ${JSON.stringify(decoded)}`,
    );
  }
});

// 23. Codex TEST 3: ^BX followed by ^FO and ^FT (4x4, 270deg, X=5mm, Y=3mm, 100%)
await test("23. ^BX ardindan ^FO ve ^FT geldiginde Code128 + Data Matrix birlikte okunur", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const test3Fo =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^BXN,6,200^FO460,200^FDDHL-LOCAL-TEST-2026^FS^XZ";
  const test3Ft =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^BXN,6,200^FT460,320^FDDHL-LOCAL-TEST-2026^FS^XZ";

  for (const [label, zpl] of [
    ["TEST 3 (^BX -> ^FO)", test3Fo],
    ["^BX -> ^FT", test3Ft],
  ]) {
    const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 270);
    assert.equal(res.ok, true, `${label} basarisiz oldu: ${res.error}`);
    assert.equal(res.rendered2dCount, 1, `${label} 2D sayisi 1 olmali`);
    const marginCheck = zplMod.validatePrint2dBounds(res, { offsetXMm: 5, offsetYMm: 3, scalePct: 100 });
    assert.equal(marginCheck.ok, true, `${label} 5mm/3mm/%100 baski kontrolu basarisiz: ${marginCheck.error}`);
    const buf = getCanvasFromDataUrl(res.dataUrl);
    const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
    assert.ok(
      decoded.some((r) => r.format === "Code128" && r.text === "123456789012"),
      `${label} Code128 okunamadi: ${JSON.stringify(decoded)}`,
    );
    assert.ok(
      decoded.some((r) => r.format === "DataMatrix" && r.text === "DHL-LOCAL-TEST-2026"),
      `${label} DataMatrix okunamadi: ${JSON.stringify(decoded)}`,
    );
  }
});

// 24. Codex TEST 4: ^BQ followed by ^FO and ^FT (4x4, 270deg, X=5mm, Y=3mm, 100%)
await test("24. ^BQ ardindan ^FO ve ^FT geldiginde Code128 + QR Code birlikte okunur", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const test4Fo =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^BQN,2,6^FO460,200^FDQA,DHL-LOCAL-TEST-2026^FS^XZ";
  const test4Ft =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^BQN,2,6^FT460,360^FDQA,DHL-LOCAL-TEST-2026^FS^XZ";

  for (const [label, zpl] of [
    ["TEST 4 (^BQ -> ^FO)", test4Fo],
    ["^BQ -> ^FT", test4Ft],
  ]) {
    const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 270);
    assert.equal(res.ok, true, `${label} basarisiz oldu: ${res.error}`);
    assert.equal(res.rendered2dCount, 1, `${label} 2D sayisi 1 olmali`);
    const marginCheck = zplMod.validatePrint2dBounds(res, { offsetXMm: 5, offsetYMm: 3, scalePct: 100 });
    assert.equal(marginCheck.ok, true, `${label} 5mm/3mm/%100 baski kontrolu basarisiz: ${marginCheck.error}`);
    const buf = getCanvasFromDataUrl(res.dataUrl);
    const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
    assert.ok(
      decoded.some((r) => r.format === "Code128" && r.text === "123456789012"),
      `${label} Code128 okunamadi: ${JSON.stringify(decoded)}`,
    );
    assert.ok(
      decoded.some((r) => r.format === "QRCode" && r.text === "DHL-LOCAL-TEST-2026"),
      `${label} QRCode okunamadi: ${JSON.stringify(decoded)}`,
    );
  }
});

// 25. Field isolation (text -> barcode -> text), ^FV/^FH with reversed ^FO order, and rotations
await test("25. Metin-barkod-metin izolasyonu, ^FV/^FH ve farkli donus acilarinda komut siralamasi korunur", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const mixedTextAndBarcodes = [
    "^XA^PW812^LL812",
    "^FO40,30^A0N,26,24^FDNORMAL-METIN-ONCESI^FS",
    "^BY2^BCN,80,N,N,N^FO40,90^FD112233445566^FS",
    "^FO40,210^A0N,26,24^FDNORMAL-METIN-SONRASI^FS",
    "^BXN,6,200^FO440,210^FH_^FVDHL_2DORDER_2D25^FS",
    "^FO40,380^A0N,26,24^FDSON-SATIR^FS",
    "^XZ",
  ].join("");

  for (const rot of [0, 90, 180, 270]) {
    const res = await zplMod.renderZplToResultAsync(mixedTextAndBarcodes, "4x4", rot);
    assert.equal(res.ok, true, `${rot} deg render basarisiz: ${res.error}`);
    assert.equal(res.rendered2dCount, 1);
    const buf = getCanvasFromDataUrl(res.dataUrl);
    const decoded = await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
    assert.ok(
      decoded.some((r) => r.format === "Code128" && r.text === "112233445566"),
      `${rot} deg Code128 okunamadi`,
    );
    assert.ok(
      decoded.some((r) => r.format === "DataMatrix" && r.text === "DHL-ORDER-25"),
      `${rot} deg DataMatrix (^FV+^FH) okunamadi`,
    );
  }
});

// 26. Missing linear barcode data (^BC without ^FD or empty ^FD) and partial valid+missing failure
await test("26. Cizgili barkodda eksik ^FD veya bos veri baskiyi engeller (duz metne dusmez)", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const cases = [
    ["^BC ^FD eksik", "^XA^PW812^LL812^FO40,100^BCN,80,N,N,N^FS^XZ"],
    ["^BC bos ^FD", "^XA^PW812^LL812^FO40,100^BCN,80,N,N,N^FD^FS^XZ"],
    [
      "Bir gecerli ^BX + bir eksik ^BC",
      "^XA^PW812^LL812^FO100,100^BXN,6,200^FDVALID-DM^FS^FO40,350^BCN,80,N,N,N^FS^XZ",
    ],
  ];
  for (const [label, zpl] of cases) {
    const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 0);
    assert.equal(res.ok, false, `${label} basarili donmemeli`);
    assert.equal(res.dataUrl, "", `${label} dataUrl bos olmali`);
    lastPrintedHtml = "";
    const printRes = await printMod.printCargoLabel100x150({
      orderCode: "TEST-MISSING-LINEAR",
      cargo: "DHL",
      format: "zpl",
      zpl,
      zplSize: "4x4",
      zplRotation: 0,
      official: true,
      margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
    });
    assert.equal(printRes.ok, false, `${label} yazdirilmamali`);
    assert.equal(lastPrintedHtml, "", `${label} yazici cagrisi yapmamali`);
  }
});

// 27. Exact Codex Issue #2 Repro: ^FD present on ^BX, but trailing ^FS and ^XZ missing
await test("27. Yarim kalan ZPL (Codex repro: ^FDDHL-TEST son ^FS/^XZ eksik) yazdirilmaz ve onbellege alinmaz", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const codexTruncatedZpl =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^FO460,200^BXN,6,200^FDDHL-TEST";
  const res = await zplMod.renderZplToResultAsync(codexTruncatedZpl, "4x4", 270);
  assert.equal(res.ok, false, "Yarim kalan ZPL basarili donmemeli");
  assert.equal(res.dataUrl, "", "Yarim kalan ZPL icin dataUrl uretilmemeli");
  assert.ok(
    res.error && res.error.includes("eksik veya yarım geldiği için yazdırma durduruldu"),
    `Beklenen yarim ZPL uyarisi gelmedi: ${res.error}`,
  );
  assert.ok(!res.error.includes("^XA") && !res.error.includes("DHL-TEST"), "Hata mesaji ham ZPL/veri sizdirmamali");

  // Physical print call must NOT fire
  lastPrintedHtml = "";
  const printRes = await printMod.printCargoLabel100x150({
    orderCode: "TEST-TRUNCATED-CODEX",
    cargo: "DHL",
    format: "zpl",
    zpl: codexTruncatedZpl,
    zplSize: "4x4",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(printRes.ok, false, "Yarim ZPL yazdirma basarili donmemeli");
  assert.equal(lastPrintedHtml, "", "Yarim ZPL yaziciya gonderilmemeli");

  // Second call still fails (not cached)
  const res2 = await zplMod.renderZplToResultAsync(codexTruncatedZpl, "4x4", 270);
  assert.equal(res2.ok, false);
});

// 28. Structural ZPL integrity matrix (missing ^XZ, truncated linear/2D, mid-label cut, truncated ^GF)
await test("28. Yapisi bozuk veya yarim kalan tum ZPL ve ^GF grafik varyasyonlari reddedilir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const invalidCases = [
    ["^XA var ^XZ yok (^FS mevcut)", "^XA^PW812^LL812^FO40,40^A0N,26,24^FDTEST^FS"],
    ["Cizgili barkod verisi yarim (^FS/^XZ yok)", "^XA^PW812^LL812^FO40,100^BCN,80,N,N,N^FD123456"],
    ["Etiket ortasinda veri kesilmesi", "^XA^PW812^LL812^FO40,40^A0N,26,24^FDALICI ADI"],
    ["Tamamlanmamis ^GF ASCII hex", "^XA^PW812^LL812^FO20,20^GFA,16,16,4,AABB^FS^XZ"],
    ["Tamamlanmamis ^GF :B64: (kapanis : yok)", "^XA^PW812^LL812^FO20,20^GFA,8,8,2,:B64:AAAA^FS^XZ"],
    ["Tamamlanmamis ^GF :Z64: (bozuk/yarim)", "^XA^PW812^LL812^FO20,20^GFA,8,8,2,:Z64:eJwL^FS^XZ"],
    ["^XA/^XZ olmayan parca", "^FO40,40^A0N,26,24^FDORPHAN^FS"],
  ];
  for (const [label, zpl] of invalidCases) {
    const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 0);
    assert.equal(res.ok, false, `${label} reddedilmeliydi`);
    assert.equal(res.dataUrl, "", `${label} dataUrl bos olmali`);
  }
});

// 29. Multi-label ZPL integrity (2 complete pass; 1st complete + 2nd truncated fails) & cached truncated ZPL
await test("29. Coklu ZPL etiketlerinde her blok bagimsiz dogrulanir; ikinci etiket yarimsa reddedilir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const twoValidLabels =
    "^XA^PW812^LL812^FO40,100^BY2,2,80^BCN,80,N,N,N^FD111122223333^FS^XZ" +
    "^XA^PW812^LL812^FO40,300^BXN,6,200^FDMULTI-LABEL-OK^FS^XZ";
  const okRes = await zplMod.renderZplToResultAsync(twoValidLabels, "4x4", 0);
  assert.equal(okRes.ok, true, `Iki tam etiket reddedildi: ${okRes.error}`);

  const firstOkSecondTruncated =
    "^XA^PW812^LL812^FO40,100^BY2,2,80^BCN,80,N,N,N^FD111122223333^FS^XZ" +
    "^XA^PW812^LL812^FO40,300^BXN,6,200^FDMULTI-LABEL-HALF";
  const failRes = await zplMod.renderZplToResultAsync(firstOkSecondTruncated, "4x4", 0);
  assert.equal(failRes.ok, false, "Ilk etiket tam ama ikinci etiket yarimken basarili donmemeli");

  // Cached truncated ZPL must also be rejected and never trigger print
  lastPrintedHtml = "";
  const cachedTruncRes = await printMod.printCargoLabel100x150({
    orderCode: "CACHED-TRUNC-001",
    cargo: "DHL",
    format: "zpl",
    zpl: firstOkSecondTruncated,
    zplSize: "4x4",
    zplRotation: 270,
    official: true,
    cached: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(cachedTruncRes.ok, false, "Onbellekten gelen yarim ZPL yazdirilmamali");
  assert.equal(lastPrintedHtml, "", "Onbellekten gelen yarim ZPL yaziciya gonderilmemeli");
});

// 30. Preview PNG === Printed PNG exact match & UI fail-safe guards
await test("30. Onizleme PNG ile yaziciya gonderilen PNG birebir aynidir ve UI onceki siparisi temizler", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const validZpl =
    "^XA^PW812^LL812^FO30,440^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^BXN,6,200^FO460,200^FDDHL-LOCAL-TEST-2026^FS^XZ";
  const previewRes = await zplMod.renderZplToResultAsync(validZpl, "4x4", 270);
  assert.equal(previewRes.ok, true);

  lastPrintedHtml = "";
  const printRes = await printMod.printCargoLabel100x150({
    orderCode: "MATCH-PNG-001",
    cargo: "DHL",
    format: "zpl",
    zpl: validZpl,
    zplSize: "4x4",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 5, offsetYMm: 3, scalePct: 100 },
  });
  assert.equal(printRes.ok, true, `Gecerli etiket yazdirilamadi: ${printRes.error}`);
  const imgMatch = lastPrintedHtml.match(/src="(data:image\/png;base64,[^"]+)"/);
  assert.ok(imgMatch?.[1], "Yazici HTML ciktisinda PNG dataUrl bulunamadi");
  const previewBuf = getCanvasFromDataUrl(previewRes.dataUrl);
  const printedBuf = getCanvasFromDataUrl(imgMatch[1]);
  assert.equal(printedBuf.width, previewBuf.width, "Yazici PNG genisligi onizleme ile ayni olmali");
  assert.equal(printedBuf.height, previewBuf.height, "Yazici PNG yuksekligi onizleme ile ayni olmali");
  assert.equal(
    Buffer.from(printedBuf.data).equals(Buffer.from(previewBuf.data)),
    true,
    "Yaziciya gonderilen PNG pikselleri onizleme PNG ile birebir ayni olmali",
  );

  // OrdersPage.tsx must clear previous preview on labelData change and disable print on error
  const ordersPageSrc = fs.readFileSync(path.resolve("apps/desktop/src/components/OrdersPage.tsx"), "utf8");
  assert.match(ordersPageSrc, /setZplPreviewUrl\(""\);\s*setZplRenderError\(""\);\s*setZplRenderResult\(null\);/);
  assert.match(ordersPageSrc, /disabled=\{labelPrinting \|\| Boolean\(labelData\.format === "zpl" && zplEffectiveError\)\}/);
});

await test("31. HepsiJet 270 derece X6 Y2: kenardaki QR kesilmeden basilir, kaynak tasmasi reddedilir", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  const label = {
    orderCode: "TEST", cargo: "HepsiJet", format: "zpl", official: true,
    zplSize: "4x3.1", zplRotation: 270, margin: { offsetXMm: 6, offsetYMm: 2, scalePct: 100 },
    zpl: "^XA^PW812^LL630^FO30,40^BY2,2,95^BCN,95,N,N,N^FD123456789012^FS^FO460,540^BQN,2,4^FDQA,TEST123^FS^XZ",
  };
  lastPrintedHtml = "";
  assert.equal((await printMod.printCargoLabel100x150(label)).ok, true);
  assert.ok(lastPrintedHtml.includes("translate(2mm, 2mm) scale(1)"));
  assert.equal(label.margin.offsetXMm, 6);
  lastPrintedHtml = "";
  assert.equal((await printMod.printCargoLabel100x150({ ...label, zpl: label.zpl.replace("460,540","790,540") })).ok, false);
  assert.equal(lastPrintedHtml, "");
});

// 32. HepsiJet 4x3.1 270deg full label: ^FX comments (without ^FS), ~DG/^XG logo, rounded ^GB boxes, 2x ^BX + right vertical ^BC
const decodeDataUrl = async (dataUrl) => {
  const buf = getCanvasFromDataUrl(dataUrl);
  return await readBarcodes({ data: buf.data, width: buf.width, height: buf.height });
};

await test("32. HepsiJet 4x3.1 270 derece: ^FX sonrasi barkod/kutu, ~DG/^XG logo ve 2 kare + 1 cizgili barkod ZXing ile okunur", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  const dmTopLeft = "SYNTH-HJ-DM-TOP-01";
  const dmBottomRight = "SYNTH-HJ-DM-BOT-02";
  const trackingCode = "SYNTH29120001HJ99";
  // 16x8 solid logo bitmap (2 bytes/row, 16 bytes total) downloaded via ~DG before ^XA
  const logoHex = "FFFF".repeat(8);
  const hepsiJetZpl = [
    `~DGR:HJLOGO.GRF,16,2,${logoHex}`,
    "^XA",
    "^PW812^LL630",
    "^FX Top-left DataMatrix (after 270deg rotation: rawX high, rawY low)",
    `^FO630,30^BXN,5,200^FD${dmTopLeft}^FS`,
    "^FX Main info rounded box border",
    "^FO220,30^GB360,390,3,B,2^FS",
    "^FX HepsiJet logo recalled via XG",
    "^FO520,280^XGR:HJLOGO.GRF,3,3^FS",
    "^FX Delivery rounded box",
    "^FO140,30^GB70,390,3,B,2^FS",
    "^FX Sender rounded box",
    "^FO90,30^GB45,390,3,B,2^FS",
    "^FX Receiver rounded box",
    "^FO20,30^GB65,390,3,B,2^FS",
    "^FX Right-side vertical linear barcode (raw horizontal BCN at high rawY)",
    `^BY2,3,90^FO200,490^BCN,90,N,N,N^FD${trackingCode}^FS`,
    "^FX Bottom-right DataMatrix",
    `^FO25,470^BXN,5,200^FD${dmBottomRight}^FS`,
    "^XZ",
  ].join("\n");

  const res = await zplMod.renderZplToResultAsync(hepsiJetZpl, "4x3.1", 270);
  assert.equal(res.ok, true, `HepsiJet tam etiketi cizilemedi: ${res.error}`);
  assert.equal(res.rendered2dCount, 2, "2 adet 2D barkod cizilmis olmali");

  const decoded = await decodeDataUrl(res.dataUrl);
  const dmTexts = decoded.filter((r) => r.format === "DataMatrix").map((r) => r.text);
  const c128Texts = decoded.filter((r) => r.format === "Code128").map((r) => r.text);
  assert.ok(dmTexts.includes(dmTopLeft), `Ust-sol DataMatrix okunamadi: ${JSON.stringify(decoded)}`);
  assert.ok(dmTexts.includes(dmBottomRight), `Alt-sag DataMatrix okunamadi: ${JSON.stringify(decoded)}`);
  assert.ok(c128Texts.includes(trackingCode), `Sag dikey Code128 barkod okunamadi: ${JSON.stringify(decoded)}`);

  // Verify ~DG/^XG logo pixels and rounded ^GB box border pixels are present in non-cropped render
  setPrefs({ autoCrop: false, renderScale: 2 });
  const fullRes = await zplMod.renderZplToResultAsync(hepsiJetZpl, "4x3.1", 270);
  assert.equal(fullRes.ok, true);
  const buf = getCanvasFromDataUrl(fullRes.dataUrl);
  const countBlackInRotated = (rawX0, rawY0, rawX1, rawY1) => {
    // 270deg CCW: rotX = rawY * scale, rotY = (widthDots - rawX) * scale
    const scale = 2;
    const rx0 = Math.max(0, Math.floor(rawY0 * scale));
    const rx1 = Math.min(buf.width, Math.ceil(rawY1 * scale));
    const ry0 = Math.max(0, Math.floor((812 - rawX1) * scale));
    const ry1 = Math.min(buf.height, Math.ceil((812 - rawX0) * scale));
    let black = 0;
    for (let y = ry0; y < ry1; y++) {
      for (let x = rx0; x < rx1; x++) {
        const idx = (y * buf.width + x) * 4;
        if (buf.data[idx] < 128) black += 1;
      }
    }
    return black;
  };
  assert.ok(countBlackInRotated(520, 280, 568, 304) > 500, "~DG/^XG logo pikselleri cizilmemis");
  assert.ok(countBlackInRotated(220, 30, 580, 36) > 100, "Ana bilgi kutusu ^GB cercevesi cizilmemis");
  assert.ok(countBlackInRotated(140, 30, 210, 36) > 30, "Teslimat kutusu ^GB cercevesi cizilmemis");

  // Preview PNG === Printed PNG
  lastPrintedHtml = "";
  const printRes = await printMod.printCargoLabel100x150({
    orderCode: "SYNTH-HJ-01",
    cargo: "HepsiJet",
    format: "zpl",
    zpl: hepsiJetZpl,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(printRes.ok, true, `HepsiJet baskisi basarisiz: ${printRes.error}`);
  const imgMatch = lastPrintedHtml.match(/src="(data:image\/png;base64,[^"]+)"/);
  assert.ok(imgMatch?.[1], "Yazici HTML ciktisinda PNG bulunamadi");
  assert.equal(
    Buffer.from(getCanvasFromDataUrl(imgMatch[1]).data).equals(Buffer.from(buf.data)),
    true,
    "HepsiJet onizleme PNG ve yazici PNG birebir ayni olmali",
  );
});

// 33. ^FX comments without ^FS must NOT swallow subsequent ^BY/^FO/^FT/^BC/^GB/^GF commands
await test("33. ^FX yorumlari ^FS olmadan sonraki barkod, kutu ve grafik komutlarini yutmaz", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const zpl = [
    "^XA^PW812^LL400",
    "^FX Comment without FS before barcode",
    "^BY2,3,80^FO40,60^BCN,80,N,N,N^FDFXBARCODE123^FS",
    "^FX Comment with explicit FS^FS",
    "^FO40,200^GB300,60,3^FS",
    "^FX Comment without FS before graphic",
    "^FO400,200^GFA,8,8,2,FFFFFFFFFFFFFFFF^FS",
    "^XZ",
  ].join("\n");
  const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 0);
  assert.equal(res.ok, true, `^FX sonrasi etiket cizilemedi: ${res.error}`);
  const decoded = await decodeDataUrl(res.dataUrl);
  assert.ok(
    decoded.some((r) => r.format === "Code128" && r.text === "FXBARCODE123"),
    `^FX sonrasi Code128 okunamadi: ${JSON.stringify(decoded)}`,
  );
});

// 34. Linear barcode clipping/disappearance must block printing (never allow silent missing linear barcode)
await test("34. Cizgili barkod etiket disina tastiginda veya marjla kesildiginde yazdirma engellenir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  // Linear barcode overflows right/bottom edge of 4x3.1 (812x629) canvas
  const clippedLinearZpl = "^XA^PW812^LL629^FO200,590^BY2,3,90^BCN,90,N,N,N^FDCLIPPEDLINEAR99^FS^XZ";
  const clipRes = await zplMod.renderZplToResultAsync(clippedLinearZpl, "4x3.1", 270);
  assert.equal(clipRes.ok, false, "Alt kenardan tasan cizgili barkod reddedilmeli");
  assert.equal(clipRes.dataUrl, "", "Tasan cizgili barkod icin dataUrl donmemeli");
  lastPrintedHtml = "";
  const clipPrint = await printMod.printCargoLabel100x150({
    orderCode: "CLIP-LINEAR-01",
    cargo: "HepsiJet",
    format: "zpl",
    zpl: clippedLinearZpl,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(clipPrint.ok, false, "Tasan cizgili barkod yazdirilmamali");
  assert.equal(lastPrintedHtml, "", "Tasan cizgili barkod yaziciya gonderilmemeli");

  // Valid linear barcode pushed off 100x150mm physical stage by excessive margin (>10mm)
  const validLinearZpl = "^XA^PW812^LL630^FO200,500^BY2,3,90^BCN,90,N,N,N^FDVALIDLINEAR88^FS^XZ";
  lastPrintedHtml = "";
  const marginClipPrint = await printMod.printCargoLabel100x150({
    orderCode: "CLIP-LINEAR-MARGIN",
    cargo: "HepsiJet",
    format: "zpl",
    zpl: validLinearZpl,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 25, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(marginClipPrint.ok, false, "Marjla kesilen cizgili barkod yazdirilmamali");
  assert.equal(lastPrintedHtml, "", "Marjla kesilen cizgili barkod yaziciya gonderilmemeli");
});

// 35. ^B2 (Interleaved 2 of 5) and ^B3 (Code 39) render as their actual symbologies, NOT Code128
await test("35. ^B2 (ITF) ve ^B3 (Code39) gercek barkod tiplerinde cizilir ve ZXing ile dogrulanir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const itfZpl = "^XA^PW812^LL400^FO60,60^BY2,3,90^B2N,90,N,N,N^FD1234567890^FS^XZ";
  const itfRes = await zplMod.renderZplToResultAsync(itfZpl, "4x4", 0);
  assert.equal(itfRes.ok, true, `^B2 cizilemedi: ${itfRes.error}`);
  const itfDecoded = await decodeDataUrl(itfRes.dataUrl);
  assert.ok(
    itfDecoded.some((r) => r.format === "ITF" && r.text === "1234567890"),
    `^B2 ITF olarak okunamadi (Code128 olmamali): ${JSON.stringify(itfDecoded)}`,
  );
  assert.ok(
    !itfDecoded.some((r) => r.format === "Code128"),
    `^B2 yanlislikla Code128 olarak cizilmis: ${JSON.stringify(itfDecoded)}`,
  );

  const c39Zpl = "^XA^PW812^LL400^FO60,60^BY2,3,90^B3N,N,90,N,N^FDAB-1234^FS^XZ";
  const c39Res = await zplMod.renderZplToResultAsync(c39Zpl, "4x4", 0);
  assert.equal(c39Res.ok, true, `^B3 cizilemedi: ${c39Res.error}`);
  const c39Decoded = await decodeDataUrl(c39Res.dataUrl);
  assert.ok(
    c39Decoded.some((r) => r.format === "Code39" && r.text === "AB-1234"),
    `^B3 Code39 olarak okunamadi (Code128 olmamali): ${JSON.stringify(c39Decoded)}`,
  );
  assert.ok(
    !c39Decoded.some((r) => r.format === "Code128"),
    `^B3 yanlislikla Code128 olarak cizilmis: ${JSON.stringify(c39Decoded)}`,
  );
});

// 36. ^A0 omitted width uses proportional fontH and full cap height (no 0.92 shrinkage)
await test("36. ^A0 yazi boyutu kucultulmez ve genislik belirtilmediginde orantili (fontH) uygulanir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2, fontScalePct: 100, fontWidthPct: 64 });
  const zpl = "^XA^PW812^LL300^FO40,40^A0N,40^FDHEADING^FS^XZ";
  const res = await zplMod.renderZplToResultAsync(zpl, "4x4", 0);
  assert.equal(res.ok, true);
  const buf = getCanvasFromDataUrl(res.dataUrl);
  const entry = buf.drawnTexts.find((t) => t.text === "HEADING");
  assert.ok(entry, "HEADING metni cizilmemis");
  assert.ok(entry.font.includes("40px"), `Beklenen 40px yerine: ${entry.font}`);
  // scaleX = renderScale(2) * (fontW/fontH = 1.0) * (fontWidthPct/100 = 0.64) = 1.28
  assert.ok(Math.abs(entry.scaleX - 1.28) < 0.02, `Orantili yatay olcek bekleniyordu (~1.28), gelen: ${entry.scaleX}`);
});

// 37. HepsiJet 4x3.1 official label: requires 2 readable 2D + 1 readable linear in FINAL image (blocks missing or obscured)
await test("37. HepsiJet 4x3.1 resmi etikette son goruntude 2 kare + 1 cizgili barkod dogrulanir, eksik veya kapanmis barkod engellenir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const baseHeader = "^XA^PW812^LL630^LH0,0";
  const dm1 = "^FO30,40^BXN,5,200^FDSYN-HJ-DM1-1001^FS";
  const dm2 = "^FO620,420^BXN,5,200^FDSYN-HJ-DM2-1002^FS";
  const lin = "^FO140,480^BY2,3,80^BCN,80,N,N,N^FDSYNHJLIN1003^FS";
  const completeZpl = `${baseHeader}${dm1}${dm2}${lin}^XZ`;

  // 37a: Complete 2 square + 1 linear -> succeeds and ZXing decodes all 3
  lastPrintedHtml = "";
  const okPrint = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-100",
    trackingNumber: "SYNHJLIN1003",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: completeZpl,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(okPrint.ok, true, `Tam HepsiJet etiketi yazdirilamadi: ${okPrint.error}`);
  assert.ok(lastPrintedHtml.includes("data:image/png;base64,"), "Tam HepsiJet etiketi yaziciya gonderilmedi");
  const mDataUrl = lastPrintedHtml.match(/src="(data:image\/png;base64,[^"]+)"/);
  assert.ok(mDataUrl?.[1], "Yazdirilan HTML icinde PNG dataUrl bulunamadi");
  const decodedOk = await decodeDataUrl(mDataUrl[1]);
  assert.ok(decodedOk.some((r) => r.format === "DataMatrix" && r.text === "SYN-HJ-DM1-1001"), `1. kare barkod okunamadi: ${JSON.stringify(decodedOk)}`);
  assert.ok(decodedOk.some((r) => r.format === "DataMatrix" && r.text === "SYN-HJ-DM2-1002"), `2. kare barkod okunamadi: ${JSON.stringify(decodedOk)}`);
  assert.ok(decodedOk.some((r) => r.format === "Code128" && r.text === "SYNHJLIN1003"), `Cizgili barkod okunamadi: ${JSON.stringify(decodedOk)}`);

  // 37b: Missing 2nd square barcode (only 1 square + 1 linear) -> blocked
  lastPrintedHtml = "";
  const missing2d = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-101",
    trackingNumber: "SYNHJLIN1003",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: `${baseHeader}${dm1}${lin}^XZ`,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(missing2d.ok, false, "Ikinci kare barkodu eksik HepsiJet etiketi engellenmeli");
  assert.equal(lastPrintedHtml, "", "Eksik kare barkodlu etiket yaziciya gitmemeli");

  // 37c: Missing linear barcode (2 squares + 0 linear) -> blocked
  lastPrintedHtml = "";
  const missingLin = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-102",
    trackingNumber: "SYN-HJ-DM1-1001",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL) (Önbellek)",
    format: "zpl",
    zpl: `${baseHeader}${dm1}${dm2}^XZ`,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(missingLin.ok, false, "Cizgili barkodu eksik HepsiJet etiketi engellenmeli");
  assert.equal(lastPrintedHtml, "", "Eksik cizgili barkodlu etiket yaziciya gitmemeli");

  // 37d: 2D barcode covered/obscured by a later solid black ^GB box -> blocked
  lastPrintedHtml = "";
  const obscured2d = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-103",
    trackingNumber: "SYNHJLIN1003",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: `${baseHeader}${dm1}${dm2}${lin}^FO25,35^GB120,120,120,B,0^FS^XZ`,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(obscured2d.ok, false, "Uzeri kapanmis kare barkodlu etiket engellenmeli");
  assert.equal(lastPrintedHtml, "", "Uzeri kapanmis kare barkod yaziciya gitmemeli");

  // 37e: Linear barcode covered/obscured by a later solid black ^GB box -> blocked
  lastPrintedHtml = "";
  const obscuredLin = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-104",
    trackingNumber: "SYNHJLIN1003",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: `${baseHeader}${dm1}${dm2}${lin}^FO135,475^GB360,90,90,B,0^FS^XZ`,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(obscuredLin.ok, false, "Uzeri kapanmis cizgili barkodlu etiket engellenmeli");
  assert.equal(lastPrintedHtml, "", "Uzeri kapanmis cizgili barkod yaziciya gitmemeli");
});

// 38. Other carriers (DHL, MNG, Trendyol, Hepsiburada Ortak Barkod) are NOT subject to HepsiJet's 2-square+1-linear rule
await test("38. Diger kargolara (DHL, MNG, Trendyol, Hepsiburada) HepsiJet barkod sayisi sarti uygulanmaz", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const cases = [
    {
      cargo: "DHL",
      source: "DHL Resmi Barkod (ZPL)",
      trackingNumber: "DHLSYN202601",
      zplSize: "4x6",
      zplRotation: 0,
      zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,Y,N,N^FDDHLSYN202601^FS^XZ",
    },
    {
      cargo: "MNG",
      source: "MNG Resmi Barkod (ZPL)",
      trackingNumber: "MNGSYN202602",
      zplSize: "4x4",
      zplRotation: 0,
      zpl: "^XA^PW812^LL812^FO60,60^BY2,3,90^BCN,90,Y,N,N^FDMNGSYN202602^FS^XZ",
    },
    {
      cargo: "Trendyol",
      source: "Trendyol Ortak Barkod (ZPL)",
      trackingNumber: "TYSYN202603",
      zplSize: "4x6",
      zplRotation: 0,
      zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,Y,N,N^FDTYSYN202603^FS^XZ",
    },
    {
      cargo: "HepsiJet",
      source: "Hepsiburada Ortak Barkod (ZPL)",
      shipmentPackageId: "HBSYN202604",
      zplSize: "4x6",
      zplRotation: 0,
      zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,Y,N,N^FDHBSYN202604^FS^FO60,220^BQN,2,4^FDQA,HBSYN202604^FS^XZ",
    },
  ];
  for (const c of cases) {
    lastPrintedHtml = "";
    const res = await printMod.printCargoLabel100x150({
      orderCode: `SYN-${c.cargo}`,
      ...(c.trackingNumber ? { trackingNumber: c.trackingNumber } : {}),
      ...(c.shipmentPackageId ? { shipmentPackageId: c.shipmentPackageId } : {}),
      cargo: c.cargo,
      source: c.source,
      format: "zpl",
      zpl: c.zpl,
      zplSize: c.zplSize,
      zplRotation: c.zplRotation,
      official: true,
      margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
    });
    assert.equal(res.ok, true, `${c.source} engellenmemeliydi: ${res.error}`);
    assert.ok(lastPrintedHtml.includes("data:image/png;base64,"), `${c.source} yazdirilmaliydi`);
  }
});

// 39. Multiple ^XA...^XZ blocks: NEVER overlaid on same canvas, ~DG preserved across blocks, mismatched/ambiguous blocked
await test("39. Birden fazla ^XA...^XZ blogu ust uste basilmaz, ~DG korunur, eslesmeyen/belirsiz paket engellenir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  // 2x4 monochrome logo stored via ~DG before first ^XA
  const dgLogo = "~DGE:SHAREDLOGO.GRF,8,2,FFFF80018001FFFF";
  const label1 = "^XA^PW812^LL400^FO30,30^XGE:SHAREDLOGO.GRF,2,2^FS^FO100,40^A0N,30,30^FDPKG-AAA-1111^FS^FO60,120^BY2,3,80^BCN,80,N,N,N^FDTRKAAA1111^FS^XZ";
  const label2 = "^XA^PW812^LL400^FO30,30^XGE:SHAREDLOGO.GRF,2,2^FS^FO100,40^A0N,30,30^FDPKG-BBB-2222^FS^FO60,120^BY2,3,80^BCN,80,N,N,N^FDTRKBBB2222^FS^XZ";
  const multiZpl = `${dgLogo}\n${label1}\n${label2}`;

  // 39a: Low-level render without options renders Block 1 ONLY (no overlay of Block 2)
  const rawRes = await zplMod.renderZplToResultAsync(multiZpl, "4x4", 0);
  assert.equal(rawRes.ok, true, `Coklu blok varsayilan render basarisiz: ${rawRes.error}`);
  const rawCanvas = getCanvasFromDataUrl(rawRes.dataUrl);
  assert.ok(rawCanvas.drawnTexts.some((t) => t.text === "PKG-AAA-1111"), "Ilk etiket metni cizilmeli");
  assert.ok(!rawCanvas.drawnTexts.some((t) => t.text === "PKG-BBB-2222"), "Ikinci etiket ilk etiketin ustune cizilmemeli");

  // 39b: Print targeting Block 2 selects Block 2 ONLY and preserves ~DG logo
  lastPrintedHtml = "";
  const matchB = await printMod.printCargoLabel100x150({
    orderCode: "ORD-BBB-2222",
    trackingNumber: "TRKBBB2222",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: multiZpl,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(matchB.ok, true, `Eslesen 2. etiket yazdirilamadi: ${matchB.error}`);
  const mBUrl = lastPrintedHtml.match(/src="(data:image\/png;base64,[^"]+)"/);
  assert.ok(mBUrl?.[1], "2. etiket PNG dataUrl bulunamadi");
  const canvasB = getCanvasFromDataUrl(mBUrl[1]);
  assert.ok(canvasB.drawnTexts.some((t) => t.text === "PKG-BBB-2222"), "Secilen 2. etiket metni olmali");
  assert.ok(!canvasB.drawnTexts.some((t) => t.text === "PKG-AAA-1111"), "1. etiket metni 2. etikete karismamali");
  // Verify ~DG logo pixel was preserved on Block 2 (at x=30*2=60, y=30*2=60)
  const logoIdx = (60 * canvasB.width + 60) * 4;
  assert.equal(canvasB.data[logoIdx], 0, "Blok 2'de ~DG grafik tanimi korunmaliydi");
  const decodedB = await decodeDataUrl(mBUrl[1]);
  assert.ok(decodedB.some((r) => r.text === "TRKBBB2222"), `2. etiket barkodu okunamadi: ${JSON.stringify(decodedB)}`);
  assert.ok(!decodedB.some((r) => r.text === "TRKAAA1111"), `1. etiket barkodu 2. etikette olmamali: ${JSON.stringify(decodedB)}`);

  // 39c: Mismatched package identifier -> blocked
  lastPrintedHtml = "";
  const mismatch = await printMod.printCargoLabel100x150({
    orderCode: "ORD-ZZZ-9999",
    trackingNumber: "TRKZZZ9999",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: multiZpl,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(mismatch.ok, false, "Secilen paketle eslesmeyen coklu etiket engellenmeli");
  assert.equal(lastPrintedHtml, "", "Eslesmeyen coklu etiket yaziciya gitmemeli");

  // 39d: Ambiguous multi-label (both blocks match same identifier) -> blocked
  const dupZpl =
    "^XA^PW812^LL400^FO60,60^BY2,3,80^BCN,80,N,N,N^FDTRKDUP5555^FS^XZ" +
    "^XA^PW812^LL400^FO60,60^BY2,3,80^BCN,80,N,N,N^FDTRKDUP5555^FS^XZ";
  lastPrintedHtml = "";
  const ambiguous = await printMod.printCargoLabel100x150({
    orderCode: "ORD-DUP-5555",
    trackingNumber: "TRKDUP5555",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: dupZpl,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(ambiguous.ok, false, "Belirsiz (birden fazla eslesen) coklu etiket engellenmeli");
  assert.equal(lastPrintedHtml, "", "Belirsiz coklu etiket yaziciya gitmemeli");
});

// 40. Missing ^XG logo produces a clear warning without blocking valid barcode print
await test("40. Eksik ^XG logosu sessizce atlanmaz, uyari uretir ama gecerli barkodun yazdirilmasini engellemez", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const zplMissingLogo =
    "^XA^PW812^LL630^LH0,0" +
    "^FO40,20^XGE:HJLOGO.GRF,1,1^FS" +
    "^FO30,100^BXN,5,200^FDSYN-LOGO-DM1^FS" +
    "^FO620,420^BXN,5,200^FDSYN-LOGO-DM2^FS" +
    "^FO140,480^BY2,3,80^BCN,80,N,N,N^FDSYNLOGOLIN01^FS^XZ";

  const renderRes = await zplMod.renderZplToResultAsync(zplMissingLogo, "4x3.1", 270);
  assert.equal(renderRes.ok, true, `Eksik logo gecerli barkod renderini engellememeli: ${renderRes.error}`);
  assert.ok(
    Array.isArray(renderRes.warnings) && renderRes.warnings.some((w) => /HJLOGO\.GRF/i.test(w)),
    `Eksik logo uyarisi bekleniyordu, gelen: ${JSON.stringify(renderRes.warnings)}`,
  );

  lastPrintedHtml = "";
  const printRes = await printMod.printCargoLabel100x150({
    orderCode: "SYN-LOGO-1",
    trackingNumber: "SYNLOGOLIN01",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: zplMissingLogo,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(printRes.ok, true, `Sadece logo eksikligi yazdirmayi engellememeli: ${printRes.error}`);
  assert.ok(lastPrintedHtml.includes("data:image/png;base64,"), "Gecerli barkod logo eksik olsa da yazdirilmali");
  assert.ok(
    Array.isArray(printRes.warnings) && printRes.warnings.some((w) => /HJLOGO\.GRF/i.test(w)),
    `printCargoLabel100x150 uyariyi iletmeli, gelen: ${JSON.stringify(printRes.warnings)}`,
  );

  // When ~DG defines E:HJLOGO.GRF, no warning is produced
  const zplWithLogo = `~DGE:HJLOGO.GRF,4,2,FFFF8001${zplMissingLogo}`;
  const withLogoRes = await zplMod.renderZplToResultAsync(zplWithLogo, "4x3.1", 270);
  assert.equal(withLogoRes.ok, true);
  assert.ok(!withLogoRes.warnings || withLogoRes.warnings.length === 0, `Tanimli logo icin uyari olmamali: ${JSON.stringify(withLogoRes.warnings)}`);

  // UI wiring check: OrdersPage renders zplRenderResult warnings and uses buildZplRenderOptionsForLabel
  const ordersPageSrc = fs.readFileSync(path.join(ROOT, "apps", "desktop", "src", "components", "OrdersPage.tsx"), "utf8");
  assert.ok(ordersPageSrc.includes("buildZplRenderOptionsForLabel"), "OrdersPage onizleme icin buildZplRenderOptionsForLabel kullanmali");
  assert.ok(ordersPageSrc.includes("zplRenderResult?.warnings"), "OrdersPage eksik logo uyarilarini kullaniciya gostermeli");
});

// 41. Exact barcode identifier matching: no includes() partial match, no plain text match, single & multi-label
await test("41. Kismi includes eslesmesi ve duz metin reddedilir; tekli/coklu etikette tam barkod kimligi dogrulanir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const blkLong = "^XA^PW812^LL400^FO40,40^A0N,30,30^FDPKG-LONG^FS^FO60,120^BY2,3,80^BCN,80,N,N,N^FD123456789012^FS^XZ";
  const blkOther = "^XA^PW812^LL400^FO40,40^A0N,30,30^FDPKG-OTHER^FS^FO60,120^BY2,3,80^BCN,80,N,N,N^FD999988887777^FS^XZ";
  const blkExact = "^XA^PW812^LL400^FO40,40^A0N,30,30^FDPKG-EXACT^FS^FO60,120^BY2,3,80^BCN,80,N,N,N^FD1234567890^FS^XZ";
  const blkTextOnly = "^XA^PW812^LL400^FO40,40^A0N,30,30^FD1234567890^FS^FO60,120^BY2,3,80^BCN,80,N,N,N^FD888877776666^FS^XZ";

  // 41a: Multi-label partial prefix (1234567890 vs 123456789012) MUST be blocked
  lastPrintedHtml = "";
  const multiPartial = await printMod.printCargoLabel100x150({
    orderCode: "SYN-ORD-41A",
    trackingNumber: "1234567890",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: `${blkLong}\n${blkOther}`,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(multiPartial.ok, false, "1234567890 ile 123456789012 coklu etikette eslesmemeli");
  assert.equal(lastPrintedHtml, "", "Yanlis kismi eslesme yaziciya gonderilmemeli");

  // 41b: Single-label partial prefix (1234567890 vs 123456789012) MUST be blocked
  lastPrintedHtml = "";
  const singlePartial = await printMod.printCargoLabel100x150({
    orderCode: "SYN-ORD-41B",
    trackingNumber: "1234567890",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: blkLong,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(singlePartial.ok, false, "1234567890 ile 123456789012 tekli etikette eslesmemeli");
  assert.equal(lastPrintedHtml, "", "Tekli etikette yanlis barkod yaziciya gonderilmemeli");

  // 41c: Plain text ^FD MUST NOT be accepted as barcode identifier (single & multi-label)
  lastPrintedHtml = "";
  const textOnlySingle = await printMod.printCargoLabel100x150({
    orderCode: "SYN-ORD-41C",
    trackingNumber: "1234567890",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: blkTextOnly,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(textOnlySingle.ok, false, "Duz metin alani barkod kimligi olarak kabul edilmemeli (tekli)");
  assert.equal(lastPrintedHtml, "");

  lastPrintedHtml = "";
  const textOnlyMulti = await printMod.printCargoLabel100x150({
    orderCode: "SYN-ORD-41C2",
    trackingNumber: "1234567890",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: `${blkTextOnly}\n${blkOther}`,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(textOnlyMulti.ok, false, "Duz metin alani barkod kimligi olarak kabul edilmemeli (coklu)");
  assert.equal(lastPrintedHtml, "");

  // 41d: Multi-label with prefix-colliding sibling selects ONLY the exact barcode block
  lastPrintedHtml = "";
  const multiExact = await printMod.printCargoLabel100x150({
    orderCode: "SYN-ORD-41D",
    trackingNumber: "1234567890",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: `${blkLong}\n${blkExact}`,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(multiExact.ok, true, `Tam eslesen blok secilmeliydi: ${multiExact.error}`);
  const exactImg = lastPrintedHtml.match(/src="(data:image\/png;base64,[^"]+)"/)?.[1];
  assert.ok(exactImg, "Tam eslesen blok PNG bulunamadi");
  const decodedExact = await decodeDataUrl(exactImg);
  assert.ok(decodedExact.some((r) => r.text === "1234567890"), `Tam barkod okunamadi: ${JSON.stringify(decodedExact)}`);
  assert.ok(!decodedExact.some((r) => r.text === "123456789012"), "Uzun onekli yanlis blok secilmemeli");

  // 41e: Single-label exact match succeeds
  lastPrintedHtml = "";
  const singleExact = await printMod.printCargoLabel100x150({
    orderCode: "SYN-ORD-41E",
    trackingNumber: "1234567890",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: blkExact,
    zplSize: "4x4",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(singleExact.ok, true, `Tekli tam eslesme basarili olmaliydi: ${singleExact.error}`);
});

// 42. Duplicate 2D barcode at same/overlapping position must NOT be counted as two separate barcodes
await test("42. Ayni konuma iki kez cizilen kare barkod iki ayri barkod sayilmaz; farkli konumlarda 2 kare + 1 cizgili dogrulanir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const hdr = "^XA^PW812^LL630^LH0,0";
  const lin = "^FO140,480^BY2,3,80^BCN,80,N,N,N^FDSYNHJDUP4200^FS";
  const dmSamePosTwice =
    `${hdr}^FO30,40^BXN,5,200^FDSYN-DM-SAME-42^FS^FO30,40^BXN,5,200^FDSYN-DM-SAME-42^FS${lin}^XZ`;

  // 42a: Low-level render counts distinct non-overlapping 2D barcodes as 1, NOT 2
  const rawDup = await zplMod.renderZplToResultAsync(dmSamePosTwice, "4x3.1", 270);
  assert.equal(rawDup.ok, true);
  assert.equal(rawDup.rendered2dCount, 1, `Ayni konumdaki cift kare barkod 1 sayilmali, gelen: ${rawDup.rendered2dCount}`);

  // HepsiJet 4x3.1 official print MUST reject duplicate-at-same-position 2D barcode
  lastPrintedHtml = "";
  const dupPrint = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-42A",
    trackingNumber: "SYNHJDUP4200",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: dmSamePosTwice,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(dupPrint.ok, false, "Ayni konuma iki kez cizilen kare barkod HepsiJet baskisinda engellenmeli");
  assert.equal(lastPrintedHtml, "", "Cift sayilan kare barkod yaziciya gonderilmemeli");

  // 42b: Overlapping 2D barcodes MUST also be rejected
  const dmOverlap =
    `${hdr}^FO30,40^BXN,5,200^FDSYN-DM-OVL-1^FS^FO45,50^BXN,5,200^FDSYN-DM-OVL-2^FS${lin}^XZ`;
  lastPrintedHtml = "";
  const ovlPrint = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-42B",
    trackingNumber: "SYNHJDUP4200",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: dmOverlap,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(ovlPrint.ok, false, "Cakisan iki kare barkod engellenmeli");
  assert.equal(lastPrintedHtml, "");

  // 42c: Distinct non-overlapping 2 square + 1 linear on HepsiJet 4x3.1 -> passes and ZXing decodes all 3
  const dmDistinct =
    `${hdr}^FO30,40^BXN,5,200^FDSYN-DM-DIST-1^FS^FO620,420^BXN,5,200^FDSYN-DM-DIST-2^FS${lin}^XZ`;
  lastPrintedHtml = "";
  const distPrint = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-42C",
    trackingNumber: "SYNHJDUP4200",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: dmDistinct,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(distPrint.ok, true, `Farkli konumlardaki 2 kare + 1 cizgili barkod gecmeliydi: ${distPrint.error}`);
  const distImg = lastPrintedHtml.match(/src="(data:image\/png;base64,[^"]+)"/)?.[1];
  assert.ok(distImg);
  const decodedDist = await decodeDataUrl(distImg);
  assert.ok(decodedDist.some((r) => r.format === "DataMatrix" && r.text === "SYN-DM-DIST-1"));
  assert.ok(decodedDist.some((r) => r.format === "DataMatrix" && r.text === "SYN-DM-DIST-2"));
  assert.ok(decodedDist.some((r) => r.format === "Code128" && r.text === "SYNHJDUP4200"));

  // 42d: Other carrier (DHL) with 1 matching linear barcode is NOT subject to HepsiJet's 2-square rule
  lastPrintedHtml = "";
  const dhlOk = await printMod.printCargoLabel100x150({
    orderCode: "SYN-DHL-42D",
    trackingNumber: "SYNDHL420001",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,N,N,N^FDSYNDHL420001^FS^XZ",
    zplSize: "4x6",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(dhlOk.ok, true, `DHL etiketine HepsiJet sayi sarti uygulanmamali: ${dhlOk.error}`);
});

// 43. Missing trackingNumber: verify carrier's official package identifier; block unmatched or unverifiable labels
await test("43. Takip numarasi yokken resmi paket kimligi dogrulanir, eslesmeyen/dogrulanamayan etiket engellenir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const hjHdr = "^XA^PW620^LL812^LH0,0";
  const hjDm = "^FO30,40^BXN,5,200^FDSYN-DM-43-1^FS^FO30,460^BXN,5,200^FDSYN-DM-43-2^FS";

  // 43a: HepsiJet without trackingNumber, linear barcode has WRONG package id -> BLOCKED
  lastPrintedHtml = "";
  const hjWrong = await printMod.printCargoLabel100x150({
    orderCode: "SYN-ORD-43A",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: `${hjHdr}${hjDm}^FO360,80^BY2,3,80^BCR,80,N,N,N^FDSYN-OTHER-9999^FS^XZ`,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(hjWrong.ok, false, "Takip no yokken yanlis barkodlu HepsiJet etiketi engellenmeli");
  assert.equal(lastPrintedHtml, "");

  // 43b: HepsiJet without trackingNumber, linear barcode matches official orderCode -> PASSES
  lastPrintedHtml = "";
  const hjOk = await printMod.printCargoLabel100x150({
    orderCode: "SYN-ORD-43B",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: `${hjHdr}${hjDm}^FO360,80^BY2,3,80^BCR,80,N,N,N^FDSYN-ORD-43B^FS^XZ`,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(hjOk.ok, true, `Takip no yokken resmi siparis koduyla eslesen HepsiJet gecmeli: ${hjOk.error}`);

  // 43c: Hepsiburada Ortak Barkod without trackingNumber AND without shipmentPackageId -> UNVERIFIABLE -> BLOCKED
  lastPrintedHtml = "";
  const hbUnverifiable = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HB-43C",
    cargo: "HepsiJet",
    source: "Hepsiburada Ortak Barkod (ZPL)",
    format: "zpl",
    zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,N,N,N^FDSYN-HB-43C^FS^XZ",
    zplSize: "4x6",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(hbUnverifiable.ok, false, "Takip no ve paket ID olmadan Hepsiburada Ortak Barkod engellenmeli");
  assert.equal(lastPrintedHtml, "");

  // 43d: Hepsiburada Ortak Barkod without trackingNumber, WITH shipmentPackageId -> exact matches, mismatch/prefix blocked
  lastPrintedHtml = "";
  const hbPkgOk = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HB-43D",
    shipmentPackageId: "SYNHBPKG4300",
    cargo: "HepsiJet",
    source: "Hepsiburada Ortak Barkod (ZPL)",
    format: "zpl",
    zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,N,N,N^FDSYNHBPKG4300^FS^XZ",
    zplSize: "4x6",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(hbPkgOk.ok, true, `Hepsiburada paket ID tam eslesince gecmeli: ${hbPkgOk.error}`);

  lastPrintedHtml = "";
  const hbPkgWrong = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HB-43D",
    shipmentPackageId: "SYNHBPKG4300",
    cargo: "HepsiJet",
    source: "Hepsiburada Ortak Barkod (ZPL)",
    format: "zpl",
    zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,N,N,N^FDSYNHBPKG430099^FS^XZ",
    zplSize: "4x6",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(hbPkgWrong.ok, false, "Hepsiburada kismi paket ID eslesmesi engellenmeli");
  assert.equal(lastPrintedHtml, "");

  // 43e: DHL without trackingNumber -> matches exact orderCode, blocks mismatch
  lastPrintedHtml = "";
  const dhlWrong = await printMod.printCargoLabel100x150({
    orderCode: "SYNDHL4300",
    cargo: "DHL",
    source: "DHL Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,N,N,N^FDSYNDHL9999^FS^XZ",
    zplSize: "4x6",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(dhlWrong.ok, false, "Takip no yokken DHL siparis koduyla eslesmeyen barkod engellenmeli");
  assert.equal(lastPrintedHtml, "");

  // 43f: Trendyol Ortak Barkod without trackingNumber and without shipmentPackageId -> BLOCKED
  lastPrintedHtml = "";
  const tyUnverifiable = await printMod.printCargoLabel100x150({
    orderCode: "SYNTY4300",
    cargo: "Trendyol",
    source: "Trendyol Ortak Barkod (ZPL)",
    format: "zpl",
    zpl: "^XA^PW812^LL1218^FO60,60^BY2,3,90^BCN,90,N,N,N^FDSYNTY4300^FS^XZ",
    zplSize: "4x6",
    zplRotation: 0,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(tyUnverifiable.ok, false, "Takip no ve paket ID olmadan Trendyol Ortak Barkod engellenmeli");
  assert.equal(lastPrintedHtml, "");
});

// 44. HepsiJet 4x3.1: 2D square barcode matching is NOT enough when linear barcode is wrong
await test("44. HepsiJet etiketinde kare barkod dogru, cizgili barkod yanlissa yazdirma engellenir", async () => {
  setPrefs({ autoCrop: false, renderScale: 2 });
  const hjHdr = "^XA^PW620^LL812^LH0,0";

  // 44a: Single HepsiJet label: 2D barcodes contain exact trackingNumber, linear barcode has WRONG trackingNumber -> BLOCKED
  const badLinearZpl =
    `${hjHdr}^FO30,40^BXN,5,200^FDSYNHJ440001^FS^FO30,460^BXN,5,200^FDSYNHJ440001^FS` +
    `^FO360,80^BY2,3,80^BCR,80,N,N,N^FDSYNHJ999999^FS^XZ`;
  lastPrintedHtml = "";
  const badLinearRes = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-44A",
    trackingNumber: "SYNHJ440001",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: badLinearZpl,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(badLinearRes.ok, false, "Kare barkod dogru olsa bile cizgili barkod yanlissa HepsiJet baskisi engellenmeli");
  assert.equal(lastPrintedHtml, "", "Cizgili barkodu yanlis HepsiJet etiketi yaziciya gitmemeli");

  // 44b: Multi-label HepsiJet ZPL: Block 1 has matching 2D but WRONG linear -> MUST NOT be selected
  const multiConflictZpl =
    `${hjHdr}^FO30,40^BXN,5,200^FDSYNHJ440001^FS^FO30,460^BXN,5,200^FDSYNHJ440001^FS^FO360,80^BY2,3,80^BCR,80,N,N,N^FDSYNHJ999999^FS^XZ\n` +
    `${hjHdr}^FO30,40^BXN,5,200^FDSYNHJ888888^FS^FO30,460^BXN,5,200^FDSYNHJ888888^FS^FO360,80^BY2,3,80^BCR,80,N,N,N^FDSYNHJ888888^FS^XZ`;
  lastPrintedHtml = "";
  const multiConflictRes = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-44B",
    trackingNumber: "SYNHJ440001",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: multiConflictZpl,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(multiConflictRes.ok, false, "Coklu HepsiJet ZPL'de sadece kare barkodu eslesen ama cizgili barkodu yanlis blok engellenmeli");
  assert.equal(lastPrintedHtml, "");

  // 44c: Single HepsiJet label: linear barcode matches exact trackingNumber + 2 distinct 2D barcodes -> PASSES & ZXing verifies all 3
  const goodLinearZpl =
    `${hjHdr}^FO30,40^BXN,5,200^FDSYN-DM-44-1^FS^FO30,460^BXN,5,200^FDSYN-DM-44-2^FS` +
    `^FO360,80^BY2,3,80^BCR,80,N,N,N^FDSYNHJ440001^FS^XZ`;
  lastPrintedHtml = "";
  const goodLinearRes = await printMod.printCargoLabel100x150({
    orderCode: "SYN-HJ-44C",
    trackingNumber: "SYNHJ440001",
    cargo: "HepsiJet",
    source: "HepsiJet Resmi Barkod (ZPL)",
    format: "zpl",
    zpl: goodLinearZpl,
    zplSize: "4x3.1",
    zplRotation: 270,
    official: true,
    margin: { offsetXMm: 0, offsetYMm: 0, scalePct: 100 },
  });
  assert.equal(goodLinearRes.ok, true, `Cizgili barkodu dogru olan gecerli HepsiJet etiketi gecmeli: ${goodLinearRes.error}`);
  const img = lastPrintedHtml.match(/src="(data:image\/png;base64,[^"]+)"/)?.[1];
  assert.ok(img);
  const decoded = await decodeDataUrl(img);
  assert.ok(decoded.some((r) => r.format === "DataMatrix" && r.text === "SYN-DM-44-1"));
  assert.ok(decoded.some((r) => r.format === "DataMatrix" && r.text === "SYN-DM-44-2"));
  assert.ok(decoded.some((r) => r.format === "Code128" && r.text === "SYNHJ440001"));
});

await test("45. HepsiJet: celiskili iki cizgili barkod ve paket yerine ortak siparis kodu reddedilir", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  const header = "^XA^PW812^LL630^FO30,510^BXN,6,200^FDBOTTOM89^FS^FO660,30^BXN,6,200^FDTEST123^FS";
  const right = "^FO200,510^BY2^BCN,80,N,N,N^FD999999999999^FS";
  const middle = "^FO200,250^BY2^BCN,80,N,N,N^FD123456789012^FS";
  const label = { source: "HepsiJet Resmi Barkod (ZPL) (Önbellek)", trackingNumber: "123456789012",
    cargo: "HepsiJet", format: "zpl", zplSize: "4x3.1", zplRotation: 270, official: true,
    margin: { offsetXMm: 6, offsetYMm: 2, scalePct: 100 } };
  for (const body of [right + middle, middle + right]) {
    lastPrintedHtml = "";
    const result = await printMod.printCargoLabel100x150({ ...label, zpl: header + body + "^XZ" });
    assert.equal(result.ok, false);
    assert.equal(lastPrintedHtml, "");
  }
  const single = header + middle + "^XZ";
  for (const zpl of [single, single + header + right + "^XZ"]) {
    lastPrintedHtml = "";
    const result = await printMod.printCargoLabel100x150({ ...label, trackingNumber: "", orderCode: "123456789012",
      shipmentPackageId: "777777777777", zpl });
    assert.equal(result.ok, false);
    assert.equal(lastPrintedHtml, "");
  }
  assert.equal((await printMod.printCargoLabel100x150({ ...label, zpl: single })).ok, true);
  assert.equal((await printMod.printCargoLabel100x150({ ...label, source: "DHL eCommerce Resmi Barkod (ZPL)",
    cargo: "DHL", zplSize: "4x4", zpl: header + right + middle + "^XZ" })).ok, true);
});

await test("46. DHL gonderi no, paket barkodu ve eski onbellek referansi ayri dogrulanir", async () => {
  setPrefs({ autoCrop: true, renderScale: 2 });
  const block = value => "^XA^PW812^LL812^FO75,80^BY2^BCN,90,N,N,N^FD" + value + "^FS^FO450,350^BXN,5,200^FDTEST-DM^FS^XZ";
  const base = { orderCode: "TS-TEST-5678", trackingNumber: "888888888888", cargo: "DHL", format: "zpl",
    source: "DHL eCommerce Resmi Barkod (ZPL) (Önbellek)", zplSize: "4x4", zplRotation: 270, official: true,
    margin: { offsetXMm: 5, offsetYMm: 3, scalePct: 100 }, dhlReference: "TS-TEST-5678" };
  const check = async (zpl, options, ok) => {
    lastPrintedHtml = "";
    const res = await printMod.printCargoLabel100x150({ ...base, ...options, zpl });
    assert.equal(res.ok, ok, res.error);
    assert.equal(Boolean(lastPrintedHtml), ok);
  };
  await check(block(base.orderCode), {}, true);
  await check(block("123456789012"), { dhlPieceBarcode: "123456789012" }, true);
  await check(block(base.trackingNumber), {}, true);
  await check(block("TS-TEST-56789"), {}, false);
  await check(block("OTHER999"), {}, false);
  await check(block(base.orderCode), { dhlReference: undefined }, false);
  await check(block(base.orderCode) + block(base.trackingNumber), {}, false);
  await check(block("OTHER999") + block(base.orderCode), {}, true);
  await check(block(base.orderCode), { source: "Trendyol Ortak Barkod (ZPL)", cargo: "Aras" }, false);
});

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\nSonuc: ${passed} gecti, ${failed} basarisiz`);
if (failed > 0) process.exit(1);
