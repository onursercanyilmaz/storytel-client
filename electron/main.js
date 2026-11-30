const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell } = require("electron");
const path = require("path");
const http = require("http");
const fs = require("fs");

let autoUpdater = null;
try {
  ({ autoUpdater } = require("electron-updater"));
} catch {
  autoUpdater = null;
}

let mainWindow = null;
let tray = null;
let isQuitting = false;
let isMiniMode = false;
let savedNormalBounds = null;
let playerState = { isPlaying: false, title: "" };
let updateState = { status: "idle", version: "", percent: 0 };
let serverProcess = null;
const PORT = 38421;
const SERVER_URL = `http://127.0.0.1:${PORT}`;

function waitForServer(url, timeoutMs = 25000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      http
        .get(url, (res) => {
          if (res.statusCode) return resolve(true);
          retry();
        })
        .on("error", () => {
          retry();
        });
    };

    const retry = () => {
      if (Date.now() - start > timeoutMs) {
        return reject(new Error("Next.js internal server failed to become ready"));
      }
      setTimeout(check, 250);
    };

    check();
  });
}

function findServerScript() {
  const candidates = [
    path.join(process.resourcesPath || "", "standalone", "server.js"),
    path.join(process.resourcesPath || "", "app.asar.unpacked", ".next", "standalone", "server.js"),
    path.join(process.resourcesPath || "", "app", ".next", "standalone", "server.js"),
    path.join(process.resourcesPath || "", ".next", "standalone", "server.js"),
    path.join(__dirname, "..", ".next", "standalone", "server.js"),
    path.join(app.getAppPath(), ".next", "standalone", "server.js"),
  ];

  for (const p of candidates) {
    try {
      if (require("fs").existsSync(p)) return p;
    } catch {}
  }
  return candidates[0];
}

async function startNextServer() {
  const serverPath = findServerScript();
  const userDataDir = path.join(app.getPath("userData"), "storytel-data");
  console.log("[Electron] Starting Next.js standalone server in-process:", serverPath);
  console.log("[Electron] Using STORYTEL_DATA_DIR:", userDataDir);

  process.env.PORT = String(PORT);
  process.env.HOSTNAME = "127.0.0.1";
  process.env.NODE_ENV = "production";
  if (!process.env.STORYTEL_DATA_DIR) {
    process.env.STORYTEL_DATA_DIR = userDataDir;
  }

  require(serverPath);

  await waitForServer(`${SERVER_URL}/api/auth/me`);
  console.log("[Electron] Server ready on", SERVER_URL);
}

function createMainWindow() {
  const iconPath = path.join(__dirname, "..", "public", "icon.png");

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "Storytel Client",
    backgroundColor: "#08080a",
    autoHideMenuBar: true,
    icon: iconPath,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  mainWindow.loadURL(SERVER_URL);

  // Open external links in default system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http:") || url.startsWith("https:")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.on("close", (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function getAppIconPath() {
  const candidates = [
    path.join(process.resourcesPath || "", "standalone", "public", "icon.png"),
    path.join(process.resourcesPath || "", "app.asar.unpacked", ".next", "standalone", "public", "icon.png"),
    path.join(__dirname, "..", "public", "icon.png"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return candidates[1];
}

function setMiniMode(enable) {
  if (!mainWindow) return false;
  const next = Boolean(enable);
  if (next === isMiniMode) return isMiniMode;

  if (next) {
    savedNormalBounds = mainWindow.getBounds();
    isMiniMode = true;
    mainWindow.setMinimumSize(340, 140);
    mainWindow.setSize(400, 164, true);
    mainWindow.setAlwaysOnTop(true, "floating");
    mainWindow.show();
    mainWindow.focus();
  } else {
    isMiniMode = false;
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setMinimumSize(960, 640);
    if (savedNormalBounds) {
      mainWindow.setBounds(savedNormalBounds, true);
    } else {
      mainWindow.setSize(1280, 860, true);
      mainWindow.center();
    }
  }

  mainWindow.webContents.send("desktop:mini-mode-changed", isMiniMode);
  updateTrayMenu();
  return isMiniMode;
}

function updateTrayMenu() {
  if (!tray) return;
  const playLabel = playerState.isPlaying ? "⏸ Duraklat" : "▶ Oynat";
  const miniLabel = isMiniMode ? "⤢ Normal Pencereye Dön" : "🗖 Mini Oynatıcı (Üstte)";
  const titleLine = playerState.title ? `📖 ${playerState.title.slice(0, 34)}` : "Storytel Client";

  const menu = Menu.buildFromTemplate([
    { label: titleLine, enabled: false },
    { type: "separator" },
    {
      label: playLabel,
      click: () => mainWindow?.webContents.send("desktop:tray-command", "toggle-play"),
    },
    {
      label: "↺ 15 sn Geri",
      click: () => mainWindow?.webContents.send("desktop:tray-command", "skip-back"),
    },
    {
      label: "↻ 15 sn İleri",
      click: () => mainWindow?.webContents.send("desktop:tray-command", "skip-forward"),
    },
    { type: "separator" },
    {
      label: miniLabel,
      click: () => {
        if (!mainWindow) createMainWindow();
        setMiniMode(!isMiniMode);
      },
    },
    {
      label: "Storytel Client'ı Göster",
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        } else {
          createMainWindow();
        }
      },
    },
    { type: "separator" },
    {
      label:
        updateState.status === "downloaded"
          ? `🔄 v${updateState.version} Hazır — Yeniden Başlat`
          : "Güncellemeleri Kontrol Et",
      click: () => {
        if (updateState.status === "downloaded" && autoUpdater) {
          isQuitting = true;
          autoUpdater.quitAndInstall(false, true);
        } else {
          void checkForUpdatesNow(true);
        }
      },
    },
    { type: "separator" },
    {
      label: "Çıkış",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(
    playerState.title
      ? `Storytel Client — ${playerState.title}`
      : "Storytel Client",
  );
}

function createTray() {
  try {
    const icon = nativeImage.createFromPath(getAppIconPath()).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    updateTrayMenu();
    tray.on("click", () => {
      if (mainWindow) {
        if (mainWindow.isVisible()) mainWindow.focus();
        else {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    });
  } catch (err) {
    console.warn("[Electron] Tray init skipped:", err?.message || err);
  }
}

ipcMain.handle("desktop:toggle-mini-mode", () => setMiniMode(!isMiniMode));
ipcMain.handle("desktop:set-mini-mode", (_e, enable) => setMiniMode(enable));
ipcMain.handle("desktop:get-mini-mode", () => isMiniMode);
ipcMain.on("desktop:player-state", (_e, state) => {
  if (state && typeof state === "object") {
    playerState = {
      isPlaying: Boolean(state.isPlaying),
      title: typeof state.title === "string" ? state.title : "",
    };
    updateTrayMenu();
  }
});

function broadcastUpdateState(next) {
  updateState = { ...updateState, ...next };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("desktop:update-status", updateState);
  }
  updateTrayMenu();
}

function setupAutoUpdater() {
  if (!autoUpdater || !app.isPackaged) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => {
    broadcastUpdateState({ status: "checking", error: undefined });
  });

  autoUpdater.on("update-available", (info) => {
    broadcastUpdateState({
      status: "available",
      version: info?.version || "",
      percent: 0,
    });
  });

  autoUpdater.on("update-not-available", () => {
    broadcastUpdateState({ status: "not-available" });
  });

  autoUpdater.on("download-progress", (progress) => {
    broadcastUpdateState({
      status: "downloading",
      percent: Math.round(progress?.percent || 0),
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    broadcastUpdateState({
      status: "downloaded",
      version: info?.version || updateState.version,
      percent: 100,
    });
  });

  autoUpdater.on("error", (err) => {
    console.warn("[Electron] AutoUpdater error:", err?.message || err);
    broadcastUpdateState({
      status: "error",
      error: err?.message || "Update check failed",
    });
  });
}

async function checkForUpdatesNow(manual = false) {
  if (!autoUpdater || !app.isPackaged) {
    if (manual) {
      broadcastUpdateState({ status: "not-available" });
    }
    return updateState;
  }
  try {
    await autoUpdater.checkForUpdates();
  } catch (err) {
    console.warn("[Electron] checkForUpdates failed:", err?.message || err);
  }
  return updateState;
}

ipcMain.handle("desktop:check-for-updates", () => checkForUpdatesNow(true));
ipcMain.handle("desktop:download-update", async () => {
  if (!autoUpdater || !app.isPackaged) return false;
  try {
    await autoUpdater.downloadUpdate();
    return true;
  } catch {
    return false;
  }
});
ipcMain.handle("desktop:install-update", () => {
  if (!autoUpdater || !app.isPackaged) return false;
  isQuitting = true;
  autoUpdater.quitAndInstall(false, true);
  return true;
});
ipcMain.handle("desktop:get-update-status", () => updateState);

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      await startNextServer();
      createMainWindow();
      createTray();
      setupAutoUpdater();
      setTimeout(() => void checkForUpdatesNow(false), 5000);
    } catch (err) {
      console.error("[Electron] Failed to start:", err);
      app.quit();
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && (isQuitting || !tray)) {
      app.quit();
    }
  });

  app.on("activate", () => {
    if (mainWindow === null) {
      createMainWindow();
    } else {
      mainWindow.show();
    }
  });

  app.on("before-quit", () => {
    isQuitting = true;
    if (serverProcess) {
      try {
        serverProcess.kill();
      } catch {}
      serverProcess = null;
    }
  });
}
