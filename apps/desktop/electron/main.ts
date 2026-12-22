import { app, BrowserWindow, ipcMain, shell } from "electron";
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
    sendUpdateStatus("checking", "Checking GitHub Releases for updates...");
  });

  autoUpdater.on("update-available", (info) => {
    sendUpdateStatus("available", `Update v${info.version} found. Downloading...`);
  });

  autoUpdater.on("update-not-available", () => {
    sendUpdateStatus("idle", "Application is up to date.");
  });

  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateStatus("downloaded", `Update v${info.version} ready to install.`);
  });

  autoUpdater.on("error", (err) => {
    sendUpdateStatus("error", err.message);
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
    backgroundColor: "#f8fafc",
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

void app.whenReady().then(() => {
  setupAutoUpdater();
  createMainWindow();

  if (app.isPackaged) {
    void autoUpdater.checkForUpdatesAndNotify();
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
