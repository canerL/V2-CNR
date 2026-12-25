import { contextBridge, ipcRenderer } from "electron";

export interface UpdateStatusPayload {
  readonly status: string;
  readonly detail?: string;
  readonly version?: string;
  readonly percent?: number;
  readonly mandatory?: boolean;
}

export interface PrintLabelResult {
  readonly ok: boolean;
  readonly cancelled?: boolean;
  readonly silent?: boolean;
  readonly printer?: string;
  readonly error?: string;
}

export interface RenderZplPngResult {
  readonly ok: boolean;
  readonly dataUrl?: string;
  readonly error?: string;
}

export interface SystemPrinterInfo {
  readonly name: string;
  readonly displayName: string;
  readonly isDefault: boolean;
}

export interface ListPrintersResult {
  readonly ok: boolean;
  readonly printers: readonly SystemPrinterInfo[];
  readonly error?: string;
}

export interface RememberedAuthData {
  readonly token?: string;
  readonly tenantCode?: string;
  readonly username?: string;
  readonly channel?: "email" | "sms";
}

export interface DesktopToastPayload {
  readonly kind: "order" | "cancel";
  readonly badge: string;
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly timeLabel: string;
  readonly bgColor: string;
  readonly textColor: string;
  readonly accentColor: string;
  readonly fontSize: "sm" | "md" | "lg";
  readonly cardSize?: "compact" | "normal" | "large" | "xlarge";
  readonly position: "bottom-right" | "top-right" | "bottom-left" | "top-left";
  readonly durationSec: number;
}

const desktopBridge = {
  getVersion: (): Promise<string> => ipcRenderer.invoke("app:getVersion"),
  loadRememberedAuth: (): Promise<{ readonly ok: boolean; readonly data: RememberedAuthData | null }> =>
    ipcRenderer.invoke("auth:loadRemembered"),
  saveRememberedAuth: (payload: RememberedAuthData): Promise<{ readonly ok: boolean }> =>
    ipcRenderer.invoke("auth:saveRemembered", payload),
  clearRememberedAuth: (): Promise<{ readonly ok: boolean }> =>
    ipcRenderer.invoke("auth:clearRemembered"),
  showDesktopToast: (payload: DesktopToastPayload): Promise<{ readonly ok: boolean }> =>
    ipcRenderer.invoke("notification:showToast", payload),
  onNotificationClicked: (callback: (payload: { readonly kind: "order" | "cancel" }) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { readonly kind: "order" | "cancel" }) => {
      callback(payload);
    };
    ipcRenderer.on("notification:clicked", listener);
    return () => {
      ipcRenderer.removeListener("notification:clicked", listener);
    };
  },
  getUpdateStatus: (): Promise<UpdateStatusPayload> => ipcRenderer.invoke("updater:getStatus"),
  checkForUpdates: (): Promise<{ readonly ok: boolean }> => ipcRenderer.invoke("updater:check"),
  installUpdate: (): Promise<{ readonly ok: boolean }> => ipcRenderer.invoke("updater:install"),
  listPrinters: (): Promise<ListPrintersResult> => ipcRenderer.invoke("printer:list"),
  printLabelHtml: (html: string, deviceName?: string): Promise<PrintLabelResult> =>
    ipcRenderer.invoke("printer:printLabel", { html, ...(deviceName ? { deviceName } : {}) }),
  printA5Html: (
    html: string,
    opts?: { readonly deviceName?: string; readonly paperMode?: "a5_a4_tray_center" | "a5_direct" | "a4_full" },
  ): Promise<PrintLabelResult> =>
    ipcRenderer.invoke("printer:printA5", {
      html,
      ...(opts?.deviceName ? { deviceName: opts.deviceName } : {}),
      ...(opts?.paperMode ? { paperMode: opts.paperMode } : {}),
    }),
  renderZplPng: (zpl: string, size?: string, rotation?: number): Promise<RenderZplPngResult> =>
    ipcRenderer.invoke("zpl:renderPng", { zpl, size, rotation }),
  onUpdateStatus: (callback: (payload: UpdateStatusPayload) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: UpdateStatusPayload) => {
      callback(payload);
    };
    ipcRenderer.on("updater:status", listener);
    return () => {
      ipcRenderer.removeListener("updater:status", listener);
    };
  },
};

contextBridge.exposeInMainWorld("desktopBridge", desktopBridge);
