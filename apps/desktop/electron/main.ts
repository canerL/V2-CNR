import { app, BrowserWindow, ipcMain, shell } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { autoUpdater } from "electron-updater";

let mainWindow: BrowserWindow | null = null;

function sendUpdateStatus(status: string, detail?: string): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("updater:status", { status, detail });
  }
}

function setupAutoUpdater(): void {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => {
    sendUpdateStatus("checking", "Yeni sürüm denetleniyor...");
  });

  autoUpdater.on("update-available", (info) => {
    sendUpdateStatus("available", `v${info.version} bulundu, indiriliyor...`);
  });

  autoUpdater.on("update-not-available", () => {
    sendUpdateStatus("idle", `Güncel sürüm (v${app.getVersion()})`);
  });

  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateStatus("downloaded", `v${info.version} kuruluma hazır`);
  });

  autoUpdater.on("error", (err) => {
    sendUpdateStatus("error", err.message || "Güncelleme kontrol edilemedi.");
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
    backgroundColor: "#121431",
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
}

ipcMain.handle("app:getVersion", () => app.getVersion());

ipcMain.handle("updater:check", async () => {
  if (!app.isPackaged) {
    sendUpdateStatus("idle", "Auto-update checks run in packaged GitHub release builds.");
    return { ok: true };
  }
  await autoUpdater.checkForUpdates();
  return { ok: true };
});

ipcMain.handle("updater:install", () => {
  autoUpdater.quitAndInstall();
  return { ok: true };
});

ipcMain.handle("printer:printLabel", async (_event, payload: { html?: string }) => {
  const rawHtml = typeof payload?.html === "string" ? payload.html : "";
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
    }, 30 * 60 * 1000);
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
