const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("storytelDesktop", {
  isElectron: true,
  toggleMiniMode: () => ipcRenderer.invoke("desktop:toggle-mini-mode"),
  setMiniMode: (enabled) => ipcRenderer.invoke("desktop:set-mini-mode", Boolean(enabled)),
  getMiniMode: () => ipcRenderer.invoke("desktop:get-mini-mode"),
  sendPlayerState: (state) => ipcRenderer.send("desktop:player-state", state),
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
});
