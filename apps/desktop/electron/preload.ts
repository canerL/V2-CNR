import { contextBridge, ipcRenderer } from "electron";

export interface UpdateStatusPayload {
  readonly status: string;
  readonly detail?: string;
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

const desktopBridge = {
  getVersion: (): Promise<string> => ipcRenderer.invoke("app:getVersion"),
  checkForUpdates: (): Promise<{ readonly ok: boolean }> => ipcRenderer.invoke("updater:check"),
  installUpdate: (): Promise<{ readonly ok: boolean }> => ipcRenderer.invoke("updater:install"),
  printLabelHtml: (html: string): Promise<PrintLabelResult> =>
    ipcRenderer.invoke("printer:printLabel", { html }),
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
