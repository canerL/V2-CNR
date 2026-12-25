import { app, BrowserWindow, ipcMain, safeStorage, screen, shell } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { autoUpdater } from "electron-updater";

let mainWindow: BrowserWindow | null = null;

interface UpdaterStatusPayload {
  readonly status: string;
  readonly detail?: string;
  readonly version?: string;
  readonly percent?: number;
  readonly mandatory?: boolean;
}

let mandatoryUpdateVersion: string | null = null;
let lastUpdateStatus: UpdaterStatusPayload = {
  status: "idle",
  detail: "GitHub Releases bağlantısı hazır",
  mandatory: false,
};

function sendUpdateStatus(payload: UpdaterStatusPayload): void {
  lastUpdateStatus = payload;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("updater:status", payload);
  }
}

function setupAutoUpdater(): void {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => {
    sendUpdateStatus({
      status: "checking",
      detail: "Yeni sürüm denetleniyor...",
      ...(mandatoryUpdateVersion ? { version: mandatoryUpdateVersion, mandatory: true } : { mandatory: false }),
    });
  });

  autoUpdater.on("update-available", (info) => {
    mandatoryUpdateVersion = info.version;
    sendUpdateStatus({
      status: "available",
      detail: `v${info.version} bulundu, indiriliyor...`,
      version: info.version,
      percent: 0,
      mandatory: true,
    });
  });

  autoUpdater.on("download-progress", (progress) => {
    const pct = Math.max(0, Math.min(100, Math.round(progress.percent)));
    const ver = mandatoryUpdateVersion ?? "";
    sendUpdateStatus({
      status: "available",
      detail: ver ? `v${ver} indiriliyor... %${pct}` : `Güncelleme indiriliyor... %${pct}`,
      ...(ver ? { version: ver } : {}),
      percent: pct,
      mandatory: true,
    });
  });

  autoUpdater.on("update-not-available", () => {
    mandatoryUpdateVersion = null;
    sendUpdateStatus({
      status: "idle",
      detail: `Güncel sürüm (v${app.getVersion()})`,
      mandatory: false,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    mandatoryUpdateVersion = info.version;
    sendUpdateStatus({
      status: "downloaded",
      detail: `v${info.version} kuruluma hazır`,
      version: info.version,
      percent: 100,
      mandatory: true,
    });
  });

  autoUpdater.on("error", (err) => {
    sendUpdateStatus({
      status: "error",
      detail: err.message || "Güncelleme kontrol edilemedi.",
      ...(mandatoryUpdateVersion ? { version: mandatoryUpdateVersion, mandatory: true } : { mandatory: false }),
    });
  });
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 680,
    title: "CONNECT Portal V2",
    icon: path.join(__dirname, "../resources/icon.ico"),
    backgroundColor: "#0b1220",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Security: Open explicit https/http links in system browser and deny arbitrary Electron popups
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    const devServerUrl = process.env["VITE_DEV_SERVER_URL"];
    const isAllowedDev = Boolean(devServerUrl && targetUrl.startsWith(devServerUrl));
    const isLocalFile = targetUrl.startsWith("file://");
    if (!isAllowedDev && !isLocalFile) {
      event.preventDefault();
    }
  });

  const devServerUrl = process.env["VITE_DEV_SERVER_URL"];
  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }
  mainWindow.on("closed", () => {
    for (const entry of activeToastWindows) {
      clearTimeout(entry.timer);
      if (!entry.win.isDestroyed()) entry.win.close();
    }
    activeToastWindows.length = 0;
    mainWindow = null;
  });
}

interface RememberedAuthPayload {
  readonly token?: string;
  readonly tenantCode?: string;
  readonly username?: string;
  readonly channel?: "email" | "sms";
}

function getRememberedAuthPath(): string {
  return path.join(app.getPath("userData"), "remembered-auth.enc");
}

ipcMain.handle("app:getVersion", () => app.getVersion());

ipcMain.handle("auth:loadRemembered", async (): Promise<{ readonly ok: boolean; readonly data: RememberedAuthPayload | null }> => {
  try {
    const filePath = getRememberedAuthPath();
    if (!fs.existsSync(filePath) || !safeStorage.isEncryptionAvailable()) {
      return { ok: true, data: null };
    }
    const encrypted = await fs.promises.readFile(filePath);
    const raw = safeStorage.decryptString(encrypted);
    const parsed = JSON.parse(raw) as RememberedAuthPayload;
    return { ok: true, data: parsed && typeof parsed === "object" ? parsed : null };
  } catch {
    return { ok: true, data: null };
  }
});

ipcMain.handle("auth:saveRemembered", async (_event, payload: RememberedAuthPayload): Promise<{ readonly ok: boolean }> => {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false };
    }
    const clean: RememberedAuthPayload = {
      ...(payload.token ? { token: payload.token } : {}),
      ...(payload.tenantCode ? { tenantCode: payload.tenantCode } : {}),
      ...(payload.username ? { username: payload.username } : {}),
      ...(payload.channel === "email" || payload.channel === "sms" ? { channel: payload.channel } : {}),
    };
    const encrypted = safeStorage.encryptString(JSON.stringify(clean));
    await fs.promises.writeFile(getRememberedAuthPath(), encrypted);
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

ipcMain.handle("auth:clearRemembered", async (): Promise<{ readonly ok: boolean }> => {
  try {
    const filePath = getRememberedAuthPath();
    if (fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath);
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

ipcMain.handle("updater:getStatus", () => {
  return lastUpdateStatus;
});

ipcMain.handle("updater:check", async () => {
  if (!app.isPackaged) {
    sendUpdateStatus({
      status: "idle",
      detail: "Auto-update checks run in packaged GitHub release builds.",
      mandatory: false,
    });
    return { ok: true };
  }
  await autoUpdater.checkForUpdates();
  return { ok: true };
});

ipcMain.handle("updater:install", () => {
  autoUpdater.quitAndInstall(false, true);
  return { ok: true };
});

ipcMain.handle("printer:list", async () => {
  try {
    if (!mainWindow || mainWindow.isDestroyed() || typeof mainWindow.webContents.getPrintersAsync !== "function") {
      return { ok: true, printers: [] as Array<{ readonly name: string; readonly displayName: string; readonly isDefault: boolean }> };
    }
    const printers = await mainWindow.webContents.getPrintersAsync();
    const list = Array.isArray(printers) ? printers : [];
    return {
      ok: true,
      printers: list.map((p) => ({
        name: p.name,
        displayName: p.displayName || p.name,
        isDefault: Boolean(p.isDefault),
      })),
    };
  } catch (err) {
    return {
      ok: false,
      printers: [] as Array<{ readonly name: string; readonly displayName: string; readonly isDefault: boolean }>,
      error: err instanceof Error ? err.message : "Yazıcı listesi alınamadı.",
    };
  }
});

ipcMain.handle("printer:printLabel", async (_event, payload: { html?: string; deviceName?: string }) => {
  const rawHtml = typeof payload?.html === "string" ? payload.html : "";
  const preferredDevice = typeof payload?.deviceName === "string" ? payload.deviceName.trim() : "";
  if (!rawHtml.trim()) {
    return { ok: false, cancelled: false, error: "Yazdırılacak etiket içeriği boş." };
  }

  let printWin: BrowserWindow | null = null;
  let tmpFile = "";
  const cleanup = () => {
    if (printWin && !printWin.isDestroyed()) {
      try {
        printWin.close();
      } catch {
        // ignore
      }
    }
    printWin = null;
    if (tmpFile) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      tmpFile = "";
    }
  };

  try {
    printWin = new BrowserWindow({
      ...(mainWindow && !mainWindow.isDestroyed() ? { parent: mainWindow } : {}),
      show: false,
      width: 420,
      height: 620,
      title: "Kargo Etiketi",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        javascript: false,
      },
    });
    printWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    const safeHtml = rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
    tmpFile = path.join(os.tmpdir(), `omni-label-${crypto.randomUUID()}.html`);
    fs.writeFileSync(tmpFile, safeHtml, "utf8");
    await printWin.loadFile(tmpFile);
    await new Promise((r) => setTimeout(r, 150));

    let targetPrinter: Electron.PrinterInfo | null = null;
    try {
      if (printWin && !printWin.isDestroyed() && typeof printWin.webContents.getPrintersAsync === "function") {
        const printers = await printWin.webContents.getPrintersAsync();
        const list = Array.isArray(printers) ? printers : [];
        if (preferredDevice) {
          targetPrinter =
            list.find((p) => p.name === preferredDevice || (p.displayName || "") === preferredDevice) || null;
        }
        if (!targetPrinter) {
          const argoxMatches = list.filter((p) => /argox/i.test(`${p.name} ${p.displayName || ""}`));
          const thermalMatches = list.filter((p) =>
            /argox|zebra|tsc|xprinter|bixolon|godex/i.test(`${p.name} ${p.displayName || ""}`),
          );
          targetPrinter =
            argoxMatches.find((p) => p.isDefault) ||
            argoxMatches[0] ||
            thermalMatches.find((p) => p.isDefault) ||
            thermalMatches[0] ||
            null;
        }
      }
    } catch {
      targetPrinter = null;
    }

    return await new Promise((resolve) => {
      if (!printWin || printWin.isDestroyed()) {
        cleanup();
        resolve({ ok: false, cancelled: true, error: "Yazdırma penceresi kapandı." });
        return;
      }
      const runDialog = () => {
        if (!printWin || printWin.isDestroyed()) {
          cleanup();
          resolve({ ok: false, cancelled: true, error: "Yazdırma penceresi kapandı." });
          return;
        }
        printWin.webContents.print({ silent: false, printBackground: true }, (success, failureReason) => {
          cleanup();
          resolve({
            ok: Boolean(success),
            cancelled: !success,
            silent: false,
            ...(failureReason ? { error: String(failureReason) } : {}),
          });
        });
      };

      if (targetPrinter?.name) {
        const printerName = targetPrinter.name;
        printWin.webContents.print(
          {
            silent: true,
            deviceName: printerName,
            printBackground: true,
            margins: { marginType: "none" },
            pageSize: { width: 100000, height: 150000 },
            landscape: false,
            scaleFactor: 100,
          },
          (success) => {
            if (success) {
              cleanup();
              resolve({ ok: true, cancelled: false, silent: true, printer: printerName });
              return;
            }
            runDialog();
          },
        );
        return;
      }

      runDialog();
    });
  } catch (err) {
    cleanup();
    return {
      ok: false,
      cancelled: false,
      error: err instanceof Error ? err.message : "Yazdırma başlatılamadı.",
    };
  }
});

ipcMain.handle(
  "printer:printA5",
  async (
    _event,
    payload: { html?: string; deviceName?: string; paperMode?: "a5_a4_tray_center" | "a5_direct" | "a4_full" },
  ) => {
    const rawHtml = typeof payload?.html === "string" ? payload.html : "";
    const preferredDevice = typeof payload?.deviceName === "string" ? payload.deviceName.trim() : "";
    const paperMode = payload?.paperMode ?? "a5_a4_tray_center";
    const targetPageSize: "A4" | "A5" = paperMode === "a5_direct" ? "A5" : "A4";
  if (!rawHtml.trim()) {
    return { ok: false, cancelled: false, error: "Yazdırılacak toplama listesi içeriği boş." };
  }

  let printWin: BrowserWindow | null = null;
  let tmpFile = "";
  const cleanup = () => {
    if (printWin && !printWin.isDestroyed()) {
      try {
        printWin.close();
      } catch {
        // ignore
      }
    }
    printWin = null;
    if (tmpFile) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      tmpFile = "";
    }
  };

  try {
    printWin = new BrowserWindow({
      ...(mainWindow && !mainWindow.isDestroyed() ? { parent: mainWindow } : {}),
      show: false,
      width: 620,
      height: 860,
      title: "Sipariş Toplama Listesi (A5)",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        javascript: false,
      },
    });
    printWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    const safeHtml = rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
    tmpFile = path.join(os.tmpdir(), `omni-picklist-a5-${crypto.randomUUID()}.html`);
    fs.writeFileSync(tmpFile, safeHtml, "utf8");
    await printWin.loadFile(tmpFile);
    await new Promise((r) => setTimeout(r, 150));

    let targetPrinter: Electron.PrinterInfo | null = null;
    try {
      if (printWin && !printWin.isDestroyed() && typeof printWin.webContents.getPrintersAsync === "function") {
        const printers = await printWin.webContents.getPrintersAsync();
        const list = Array.isArray(printers) ? printers : [];
        if (preferredDevice) {
          targetPrinter =
            list.find((p) => p.name === preferredDevice || (p.displayName || "") === preferredDevice) || null;
        }
        if (!targetPrinter) {
          const isThermal = (p: Electron.PrinterInfo) =>
            /argox|zebra|tsc|xprinter|bixolon|godex|label|barkod|thermal/i.test(`${p.name} ${p.displayName || ""}`);
          const isVirtual = (p: Electron.PrinterInfo) =>
            /microsoft print to pdf|onenote|fax|xps|adobe pdf|foxit|cutepdf|pdfcreator/i.test(
              `${p.name} ${p.displayName || ""}`,
            );
          const normalPrinters = list.filter((p) => !isThermal(p) && !isVirtual(p));
          targetPrinter = normalPrinters.find((p) => p.isDefault) || normalPrinters[0] || null;
        }
      }
    } catch {
      targetPrinter = null;
    }

    return await new Promise((resolve) => {
      if (!printWin || printWin.isDestroyed()) {
        cleanup();
        resolve({ ok: false, cancelled: true, error: "Yazdırma penceresi kapandı." });
        return;
      }
      const runDialog = () => {
        if (!printWin || printWin.isDestroyed()) {
          cleanup();
          resolve({ ok: false, cancelled: true, error: "Yazdırma penceresi kapandı." });
          return;
        }
        printWin.webContents.print(
          { silent: false, printBackground: true, pageSize: targetPageSize, landscape: false },
          (success, failureReason) => {
            cleanup();
            resolve({
              ok: Boolean(success),
              cancelled: !success,
              silent: false,
              ...(failureReason ? { error: String(failureReason) } : {}),
            });
          },
        );
      };

      if (targetPrinter?.name) {
        const printerName = targetPrinter.name;
        const printerLabel = targetPrinter.displayName || targetPrinter.name;
        printWin.webContents.print(
          {
            silent: true,
            deviceName: printerName,
            printBackground: true,
            margins: { marginType: "none" },
            pageSize: targetPageSize,
            landscape: false,
            scaleFactor: 100,
          },
          (success) => {
            if (success) {
              cleanup();
              resolve({ ok: true, cancelled: false, silent: true, printer: printerLabel });
              return;
            }
            runDialog();
          },
        );
        return;
      }

      runDialog();
    });
  } catch (err) {
    cleanup();
    return {
      ok: false,
      cancelled: false,
      error: err instanceof Error ? err.message : "A5 yazdırma başlatılamadı.",
    };
  }
});

const zplPngCache = new Map<string, string>();

ipcMain.handle(
  "zpl:renderPng",
  async (
    _event,
    payload: { readonly zpl?: string; readonly size?: string; readonly rotation?: number },
  ): Promise<{ readonly ok: boolean; readonly dataUrl?: string; readonly error?: string }> => {
    const zpl = typeof payload?.zpl === "string" ? payload.zpl.trim() : "";
    if (!zpl || !zpl.includes("^XA")) {
      return { ok: false, error: "Geçersiz ZPL verisi." };
    }
    const rawSize = typeof payload?.size === "string" ? payload.size.trim() : "";
    const safeSize = /^\d+(?:\.\d+)?x\d+(?:\.\d+)?$/i.test(rawSize) ? rawSize : "4x6";
    const rawRot = typeof payload?.rotation === "number" && Number.isFinite(payload.rotation) ? payload.rotation : 0;
    const normRot = ((Math.round(rawRot / 90) * 90) % 360 + 360) % 360;

    const cacheKey = `${safeSize}|${normRot}|${zpl}`;
    const cached = zplPngCache.get(cacheKey);
    if (cached) {
      return { ok: true, dataUrl: cached };
    }

    const headers: Record<string, string> = {
      Accept: "image/png",
      "Content-Type": "application/x-www-form-urlencoded",
    };
    if (normRot === 90 || normRot === 180 || normRot === 270) {
      headers["X-Rotation"] = String(normRot);
    }

    const url = `https://api.labelary.com/v1/printers/8dpmm/labels/${safeSize}/0/`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers,
          body: zpl,
          signal: AbortSignal.timeout(10000),
        });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 0 && buf.length <= 2_000_000) {
            const dataUrl = `data:image/png;base64,${buf.toString("base64")}`;
            if (zplPngCache.size >= 80) {
              const firstKey = zplPngCache.keys().next().value;
              if (firstKey !== undefined) zplPngCache.delete(firstKey);
            }
            zplPngCache.set(cacheKey, dataUrl);
            return { ok: true, dataUrl };
          }
          return { ok: false, error: "Labelary boş veya çok büyük görsel döndürdü." };
        }
        if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        return { ok: false, error: `Labelary HTTP ${res.status}` };
      } catch (err) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Labelary isteği başarısız oldu.",
        };
      }
    }
    return { ok: false, error: "Labelary yanıt vermedi." };
  },
);

interface DesktopToastIpcPayload {
  readonly kind?: "order" | "cancel";
  readonly badge?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly detail?: string;
  readonly timeLabel?: string;
  readonly bgColor?: string;
  readonly textColor?: string;
  readonly accentColor?: string;
  readonly fontSize?: "sm" | "md" | "lg";
  readonly cardSize?: "compact" | "normal" | "large" | "xlarge";
  readonly position?: "bottom-right" | "top-right" | "bottom-left" | "top-left";
  readonly durationSec?: number;
}

interface ActiveToastEntry {
  readonly win: BrowserWindow;
  readonly position: "bottom-right" | "top-right" | "bottom-left" | "top-left";
  readonly width: number;
  readonly height: number;
  readonly timer: NodeJS.Timeout;
}

const activeToastWindows: ActiveToastEntry[] = [];

function escapeToastHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeToastHex(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const t = raw.trim();
  return /^#[0-9a-fA-F]{6}$/.test(t) ? t : fallback;
}

function repositionToastWindows(position: ActiveToastEntry["position"]): void {
  const { x: waX, y: waY, width: waW, height: waH } = screen.getPrimaryDisplay().workArea;
  const margin = 16;
  const gap = 10;
  const sameCorner = activeToastWindows.filter((t) => t.position === position && !t.win.isDestroyed());

  let offsetY = 0;
  for (const item of sameCorner) {
    const x = position.endsWith("right") ? waX + waW - item.width - margin : waX + margin;
    const y = position.startsWith("bottom")
      ? waY + waH - item.height - margin - offsetY
      : waY + margin + offsetY;
    item.win.setBounds({ x: Math.round(x), y: Math.round(y), width: item.width, height: item.height }, false);
    offsetY += item.height + gap;
  }
}

function buildToastOverlayHtml(p: Required<DesktopToastIpcPayload>): string {
  const sizeScale =
    p.cardSize === "xlarge" ? 1.32 : p.cardSize === "large" ? 1.16 : p.cardSize === "compact" ? 0.94 : 1.04;
  const baseTitle = p.fontSize === "lg" ? 16.5 : p.fontSize === "sm" ? 13 : 14.5;
  const baseSub = p.fontSize === "lg" ? 14 : p.fontSize === "sm" ? 11.5 : 12.5;
  const baseDetail = p.fontSize === "lg" ? 13 : p.fontSize === "sm" ? 11 : 12;
  const titlePx = Math.round(baseTitle * sizeScale * 10) / 10;
  const subPx = Math.round(baseSub * sizeScale * 10) / 10;
  const detailPx = Math.round(baseDetail * sizeScale * 10) / 10;
  const badgePx = Math.round(10.5 * sizeScale * 10) / 10;
  const timePx = Math.round(11 * sizeScale * 10) / 10;
  const iconPx = Math.round(19 * sizeScale);
  const padTop = Math.round(12 * sizeScale);
  const padRight = Math.round(15 * sizeScale);
  const padBottom = Math.round(10 * sizeScale);
  const padLeft = Math.round(19 * sizeScale);
  const gapPx = Math.round(5.5 * sizeScale);
  const accentWidth = Math.round(5.5 * sizeScale);
  const closeSize = Math.round(24 * sizeScale);
  const closeFont = Math.round(16 * sizeScale);
  const iconSvg =
    p.kind === "cancel"
      ? `<svg width="${iconPx}" height="${iconPx}" viewBox="0 0 24 24" fill="none" stroke="${p.accentColor}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`
      : `<svg width="${iconPx}" height="${iconPx}" viewBox="0 0 24 24" fill="none" stroke="${p.accentColor}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>`;

  return `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; }
  .wrap { width: 100%; height: 100%; padding: 6px; }
  .card {
    position: relative;
    width: 100%;
    height: 100%;
    background: ${p.bgColor};
    color: ${p.textColor};
    border-radius: 16px;
    border: 1.5px solid ${p.accentColor}66;
    box-shadow: 0 16px 38px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(255, 255, 255, 0.06) inset;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: hidden;
    cursor: pointer;
    animation: popIn 200ms cubic-bezier(0.2, 0.9, 0.25, 1) forwards;
  }
  .accent-bar { position: absolute; left: 0; top: 0; bottom: 0; width: ${accentWidth}px; background: ${p.accentColor}; }
  .body { padding: ${padTop}px ${padRight}px ${padBottom}px ${padLeft}px; display: flex; flex-direction: column; gap: ${gapPx}px; flex: 1; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .head-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .badge {
    font-size: ${badgePx}px;
    font-weight: 800;
    letter-spacing: 0.6px;
    text-transform: uppercase;
    color: ${p.accentColor};
    background: ${p.accentColor}22;
    border: 1px solid ${p.accentColor}55;
    padding: 3px 9px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .time { font-size: ${timePx}px; opacity: 0.72; font-variant-numeric: tabular-nums; }
  .close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: ${closeSize}px;
    height: ${closeSize}px;
    border-radius: 8px;
    color: ${p.textColor};
    opacity: 0.72;
    text-decoration: none;
    font-size: ${closeFont}px;
    line-height: 1;
    font-weight: 700;
    transition: background 120ms, opacity 120ms;
  }
  .close:hover { background: rgba(255,255,255,0.14); opacity: 1; }
  .title { font-size: ${titlePx}px; font-weight: 800; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { font-size: ${subPx}px; font-weight: 600; opacity: 0.92; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .detail { font-size: ${detailPx}px; opacity: 0.78; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .progress-track { width: 100%; height: 3px; background: rgba(255,255,255,0.08); }
  .progress-fill { height: 100%; width: 100%; background: ${p.accentColor}; transform-origin: left center; animation: shrink ${p.durationSec}s linear forwards; }
  @keyframes popIn { from { opacity: 0; transform: translateY(10px) scale(0.97); } to { opacity: 1; transform: translateY(0) scale(1); } }
  @keyframes shrink { from { transform: scaleX(1); } to { transform: scaleX(0); } }
</style>
</head>
<body>
  <div class="wrap">
    <div class="card" onclick="window.location.href='https://toast.local/open'">
      <div class="accent-bar"></div>
      <div class="body">
        <div class="head">
          <div class="head-left">
            ${iconSvg}
            <span class="badge">${escapeToastHtml(p.badge)}</span>
            <span class="time">${escapeToastHtml(p.timeLabel)}</span>
          </div>
          <a class="close" href="https://toast.local/close" onclick="event.stopPropagation()" title="Kapat">&times;</a>
        </div>
        <div class="title">${escapeToastHtml(p.title)}</div>
        ${p.subtitle ? `<div class="sub">${escapeToastHtml(p.subtitle)}</div>` : ""}
        ${p.detail ? `<div class="detail">${escapeToastHtml(p.detail)}</div>` : ""}
      </div>
      <div class="progress-track"><div class="progress-fill"></div></div>
    </div>
  </div>
</body>
</html>`;
}

ipcMain.handle(
  "notification:showToast",
  async (_event, rawPayload: DesktopToastIpcPayload): Promise<{ readonly ok: boolean }> => {
    try {
      const kind: "order" | "cancel" = rawPayload?.kind === "cancel" ? "cancel" : "order";
      const validPos = ["bottom-right", "top-right", "bottom-left", "top-left"] as const;
      const position = validPos.includes(rawPayload?.position as (typeof validPos)[number])
        ? (rawPayload.position as (typeof validPos)[number])
        : "bottom-right";
      const validFont = ["sm", "md", "lg"] as const;
      const fontSize = validFont.includes(rawPayload?.fontSize as (typeof validFont)[number])
        ? (rawPayload.fontSize as (typeof validFont)[number])
        : "md";
      const validCard = ["compact", "normal", "large", "xlarge"] as const;
      const cardSize = validCard.includes(rawPayload?.cardSize as (typeof validCard)[number])
        ? (rawPayload.cardSize as (typeof validCard)[number])
        : "large";
      const durationSec =
        typeof rawPayload?.durationSec === "number" && Number.isFinite(rawPayload.durationSec)
          ? Math.max(4, Math.min(30, Math.round(rawPayload.durationSec)))
          : 10;

      const payload: Required<DesktopToastIpcPayload> = {
        kind,
        badge: typeof rawPayload?.badge === "string" && rawPayload.badge.trim() ? rawPayload.badge.trim() : kind === "cancel" ? "YENİ İPTAL TALEBİ" : "YENİ SİPARİŞ",
        title: typeof rawPayload?.title === "string" ? rawPayload.title.trim() : "Yeni Bildirim",
        subtitle: typeof rawPayload?.subtitle === "string" ? rawPayload.subtitle.trim() : "",
        detail: typeof rawPayload?.detail === "string" ? rawPayload.detail.trim() : "",
        timeLabel: typeof rawPayload?.timeLabel === "string" ? rawPayload.timeLabel.trim() : "",
        bgColor: sanitizeToastHex(rawPayload?.bgColor, kind === "cancel" ? "#1f1215" : "#0f172a"),
        textColor: sanitizeToastHex(rawPayload?.textColor, "#f8fafc"),
        accentColor: sanitizeToastHex(rawPayload?.accentColor, kind === "cancel" ? "#ef4444" : "#22c55e"),
        fontSize,
        cardSize,
        position,
        durationSec,
      };

      // Cap stacked toasts at 4 (dismiss oldest if exceeded)
      while (activeToastWindows.length >= 4) {
        const oldest = activeToastWindows.shift();
        if (oldest) {
          clearTimeout(oldest.timer);
          if (!oldest.win.isDestroyed()) oldest.win.close();
        }
      }

      const cardDims: Record<(typeof validCard)[number], { w: number; h: number }> = {
        compact: { w: 360, h: 118 },
        normal: { w: 420, h: 138 },
        large: { w: 490, h: 162 },
        xlarge: { w: 580, h: 192 },
      };
      const fontBonusW = fontSize === "lg" ? 30 : fontSize === "sm" ? -16 : 0;
      const fontBonusH = fontSize === "lg" ? 12 : fontSize === "sm" ? -6 : 0;
      const width = cardDims[cardSize].w + fontBonusW;
      const height = cardDims[cardSize].h + fontBonusH;

      const toastWin = new BrowserWindow({
        width,
        height,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        focusable: false,
        alwaysOnTop: true,
        hasShadow: false,
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });

      // Keep above fullscreen/DND overlays on Windows without stealing focus
      toastWin.setAlwaysOnTop(true, "screen-saver");
      toastWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

      const removeAndClose = () => {
        const idx = activeToastWindows.findIndex((t) => t.win === toastWin);
        if (idx >= 0) {
          const [removed] = activeToastWindows.splice(idx, 1);
          if (removed) clearTimeout(removed.timer);
        }
        if (!toastWin.isDestroyed()) {
          toastWin.close();
        }
        repositionToastWindows(position);
      };

      const timer = setTimeout(removeAndClose, durationSec * 1000 + 250);
      activeToastWindows.push({ win: toastWin, position, width, height, timer });
      repositionToastWindows(position);

      toastWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      toastWin.webContents.on("will-navigate", (ev, targetUrl) => {
        ev.preventDefault();
        if (targetUrl.endsWith("/close")) {
          removeAndClose();
        } else if (targetUrl.endsWith("/open")) {
          removeAndClose();
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
            mainWindow.webContents.send("notification:clicked", { kind });
          }
        }
      });

      const html = buildToastOverlayHtml(payload);
      await toastWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      if (!toastWin.isDestroyed()) {
        toastWin.showInactive();
      }
      return { ok: true };
    } catch {
      return { ok: false };
    }
  },
);

if (process.platform === "win32") {
  app.setAppUserModelId("com.omnicommerce.desktop");
}

void app.whenReady().then(() => {
  setupAutoUpdater();
  createMainWindow();

  if (app.isPackaged) {
    void autoUpdater.checkForUpdatesAndNotify();
    setInterval(() => {
      void autoUpdater.checkForUpdatesAndNotify();
    }, 15 * 60 * 1000);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
