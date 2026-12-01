const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("storytelDesktop", {
  isElectron: true,
  toggleMiniMode: () => ipcRenderer.invoke("desktop:toggle-mini-mode"),
  setMiniMode: (enabled) => ipcRenderer.invoke("desktop:set-mini-mode", Boolean(enabled)),
  getMiniMode: () => ipcRenderer.invoke("desktop:get-mini-mode"),
  sendPlayerState: (state) => ipcRenderer.send("desktop:player-state", state),
  checkForUpdates: () => ipcRenderer.invoke("desktop:check-for-updates"),
  downloadUpdate: () => ipcRenderer.invoke("desktop:download-update"),
  installUpdate: () => ipcRenderer.invoke("desktop:install-update"),
  getUpdateStatus: () => ipcRenderer.invoke("desktop:get-update-status"),
  getDesktopDownloads: () => ipcRenderer.invoke("desktop:get-downloads"),
  clearDesktopDownloads: () => ipcRenderer.invoke("desktop:clear-downloads"),
  showItemInFolder: (filePath) => ipcRenderer.invoke("desktop:show-in-folder", filePath),
  openPath: (filePath) => ipcRenderer.invoke("desktop:open-path", filePath),
  selectDirectory: () => ipcRenderer.invoke("desktop:select-directory"),
  onMiniModeChange: (callback) => {
    const handler = (_event, isMini) => callback(Boolean(isMini));
    ipcRenderer.on("desktop:mini-mode-changed", handler);
    return () => ipcRenderer.removeListener("desktop:mini-mode-changed", handler);
  },
  onTrayCommand: (callback) => {
    const handler = (_event, cmd) => callback(cmd);
    ipcRenderer.on("desktop:tray-command", handler);
    return () => ipcRenderer.removeListener("desktop:tray-command", handler);
  },
  onUpdateStatus: (callback) => {
    const handler = (_event, status) => callback(status);
    ipcRenderer.on("desktop:update-status", handler);
    return () => ipcRenderer.removeListener("desktop:update-status", handler);
  },
  onDownloadUpdated: (callback) => {
    const handler = (_event, item) => callback(item);
    ipcRenderer.on("desktop:download-updated", handler);
    return () => ipcRenderer.removeListener("desktop:download-updated", handler);
  },
});
