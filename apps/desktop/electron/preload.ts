import { contextBridge, ipcRenderer } from "electron";

export interface UpdateStatusPayload {
  readonly status: string;
  readonly detail?: string;
}

const desktopBridge = {
  getVersion: (): Promise<string> => ipcRenderer.invoke("app:getVersion"),
  checkForUpdates: (): Promise<{ readonly ok: boolean }> => ipcRenderer.invoke("updater:check"),
  installUpdate: (): Promise<{ readonly ok: boolean }> => ipcRenderer.invoke("updater:install"),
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
