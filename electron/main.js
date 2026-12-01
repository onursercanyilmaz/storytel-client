const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  safeStorage,
  shell,
} = require("electron");
const path = require("path");
const http = require("http");
const https = require("https");
const net = require("net");
const crypto = require("crypto");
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
let desktopDownloads = [];
let downloadTrackingReady = false;
let serverProcess = null;
const DEFAULT_PORT = 38421;
let activePort = DEFAULT_PORT;
let SERVER_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

function resolveAvailablePort(preferredPort = DEFAULT_PORT) {
  const tryListen = (port) =>
    new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.unref();
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => {
        const addr = probe.address();
        const chosen = typeof addr === "object" && addr ? addr.port : port;
        probe.close(() => resolve(chosen));
      });
    });

  return tryListen(preferredPort).catch(() => tryListen(0));
}

function loadOrMigrateMasterKey(userDataDir) {
  try {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) return;
    fs.mkdirSync(userDataDir, { recursive: true });

    const safeKeyPath = path.join(userDataDir, ".master.key.safe");
    const legacyKeyPath = path.join(userDataDir, ".master.key");

    if (fs.existsSync(safeKeyPath)) {
      const encBuf = fs.readFileSync(safeKeyPath);
      const hex = safeStorage.decryptString(encBuf).trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        process.env.STORYTEL_MASTER_KEY = hex;
        return;
      }
    }

    let hexKey = "";
    if (fs.existsSync(legacyKeyPath)) {
      const legacyHex = fs.readFileSync(legacyKeyPath, "utf8").trim();
      if (/^[0-9a-f]{64}$/i.test(legacyHex)) {
        hexKey = legacyHex;
      }
    }

    if (!hexKey) {
      hexKey = crypto.randomBytes(32).toString("hex");
    }

    const encrypted = safeStorage.encryptString(hexKey);
    fs.writeFileSync(safeKeyPath, encrypted, { mode: 0o600 });

    // Verify decryption before removing legacy plaintext key
    if (
      fs.existsSync(legacyKeyPath) &&
      safeStorage.decryptString(fs.readFileSync(safeKeyPath)).trim() === hexKey
    ) {
      fs.unlinkSync(legacyKeyPath);
    }

    process.env.STORYTEL_MASTER_KEY = hexKey;
  } catch (err) {
    console.warn("[Electron] OS keychain master key fallback to file store:", err);
  }
}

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
  const effectiveDataDir = process.env.STORYTEL_DATA_DIR || userDataDir;

  activePort = await resolveAvailablePort(DEFAULT_PORT);
  SERVER_URL = `http://127.0.0.1:${activePort}`;
  loadOrMigrateMasterKey(effectiveDataDir);

  console.log("[Electron] Starting Next.js standalone server in-process:", serverPath);
  console.log("[Electron] Using STORYTEL_DATA_DIR:", effectiveDataDir, "on port", activePort);

  process.env.PORT = String(activePort);
  process.env.HOSTNAME = "127.0.0.1";
  process.env.NODE_ENV = "production";
  process.env.STORYTEL_DATA_DIR = effectiveDataDir;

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
  setupDownloadTracking(mainWindow.webContents.session);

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
    mainWindow.setMinimumSize(250, 175);
    mainWindow.setSize(300, 220, true);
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
    console.warn("[Electron] AutoUpdater error, falling back to GitHub Releases:", err?.message || err);
    void checkGithubReleaseFallback(false);
  });
}

function isNewerSemver(latest, current) {
  const parse = (v) =>
    String(v || "")
      .replace(/^v/, "")
      .split("-")[0]
      .split(".")
      .map((n) => parseInt(n, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return false;
}

function checkGithubReleaseFallback(manual = false) {
  return new Promise((resolve) => {
    try {
      const req = https.get(
        "https://api.github.com/repos/onursercanyilmaz/storytel-client/releases/latest",
        { headers: { "User-Agent": "storytel-client-desktop" }, timeout: 8000 },
        (res) => {
          if (res.statusCode !== 200) {
            resolve(updateState);
            return;
          }
          let raw = "";
          res.on("data", (chunk) => (raw += chunk));
          res.on("end", () => {
            try {
              const rel = JSON.parse(raw);
              const latestTag = String(rel.tag_name || "").replace(/^v/, "");
              const current = app.getVersion();
              if (latestTag && isNewerSemver(latestTag, current)) {
                broadcastUpdateState({
                  status: "manual-available",
                  version: latestTag,
                  releaseUrl:
                    rel.html_url ||
                    "https://github.com/onursercanyilmaz/storytel-client/releases/latest",
                });
              } else {
                broadcastUpdateState({ status: "not-available" });
                if (manual && mainWindow) {
                  void dialog.showMessageBox(mainWindow, {
                    type: "info",
                    title: "Güncelleme Kontrolü",
                    message: `Storytel Client güncel (v${current}).`,
                    buttons: ["Tamam"],
                  });
                }
              }
            } catch {}
            resolve(updateState);
          });
        },
      );
      req.on("error", () => resolve(updateState));
    } catch {
      resolve(updateState);
    }
  });
}

async function checkForUpdatesNow(manual = false) {
  const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR);
  if (!autoUpdater || !app.isPackaged || isPortable) {
    return checkGithubReleaseFallback(manual);
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    if (manual && result?.updateInfo?.version && !isNewerSemver(result.updateInfo.version, app.getVersion()) && mainWindow) {
      void dialog.showMessageBox(mainWindow, {
        type: "info",
        title: "Güncelleme Kontrolü",
        message: `Storytel Client güncel (v${app.getVersion()}).`,
        buttons: ["Tamam"],
      });
    }
  } catch (err) {
    console.warn("[Electron] checkForUpdates failed, using fallback:", err?.message || err);
    return checkGithubReleaseFallback(manual);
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

function getDownloadsHistoryPath() {
  return path.join(app.getPath("userData"), "desktop-downloads.json");
}

function loadDownloadsHistory() {
  try {
    const raw = fs.readFileSync(getDownloadsHistoryPath(), "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      desktopDownloads = parsed.slice(0, 50);
    }
  } catch {
    desktopDownloads = [];
  }
}

function saveDownloadsHistory() {
  try {
    fs.writeFileSync(
      getDownloadsHistoryPath(),
      JSON.stringify(desktopDownloads.slice(0, 50), null, 2),
      "utf8",
    );
  } catch {}
}

function getUniqueDownloadPath(dir, fileName) {
  const safeName = (fileName || "download").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  const parsed = path.parse(safeName);
  let candidate = path.join(dir, safeName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${parsed.name} (${counter})${parsed.ext}`);
    counter++;
  }
  return candidate;
}

function upsertDesktopDownload(entry) {
  const idx = desktopDownloads.findIndex((d) => d.id === entry.id);
  if (idx >= 0) {
    desktopDownloads[idx] = entry;
  } else {
    desktopDownloads.unshift(entry);
    if (desktopDownloads.length > 50) desktopDownloads.length = 50;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("desktop:download-updated", entry);
  }
}

function setupDownloadTracking(ses) {
  if (downloadTrackingReady || !ses) return;
  downloadTrackingReady = true;
  loadDownloadsHistory();

  ses.on("will-download", (_event, item) => {
    const downloadsDir = app.getPath("downloads");
    const fileName = item.getFilename() || "storytel-file";
    const savePath = getUniqueDownloadPath(downloadsDir, fileName);
    item.setSavePath(savePath);

    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const baseEntry = {
      id,
      fileName: path.basename(savePath),
      savePath,
      totalBytes: item.getTotalBytes() || 0,
      receivedBytes: 0,
      percent: 0,
      state: "downloading",
      startedAt: new Date().toISOString(),
    };
    upsertDesktopDownload({ ...baseEntry });

    let lastEmit = 0;
    item.on("updated", (_ev, state) => {
      const total = item.getTotalBytes() || 0;
      const received = item.getReceivedBytes() || 0;
      const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
      const now = Date.now();
      if (now - lastEmit < 250 && state === "progressing") return;
      lastEmit = now;

      upsertDesktopDownload({
        ...baseEntry,
        totalBytes: total,
        receivedBytes: received,
        percent,
        state: state === "interrupted" ? "failed" : "downloading",
      });
    });

    item.once("done", (_ev, state) => {
      const total = item.getTotalBytes() || item.getReceivedBytes() || 0;
      const received = item.getReceivedBytes() || total;
      const finalEntry = {
        ...baseEntry,
        totalBytes: total,
        receivedBytes: received,
        percent: state === "completed" ? 100 : total > 0 ? Math.round((received / total) * 100) : 0,
        state:
          state === "completed"
            ? "completed"
            : state === "cancelled"
              ? "cancelled"
              : "failed",
        completedAt: new Date().toISOString(),
      };
      upsertDesktopDownload(finalEntry);
      saveDownloadsHistory();
    });
  });
}

ipcMain.handle("desktop:get-downloads", () => desktopDownloads);
ipcMain.handle("desktop:clear-downloads", () => {
  desktopDownloads = desktopDownloads.filter((d) => d.state === "downloading");
  saveDownloadsHistory();
  return desktopDownloads;
});
ipcMain.handle("desktop:show-in-folder", (_e, filePath) => {
  if (typeof filePath === "string" && filePath) {
    if (fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return true;
    }
    const dir = path.dirname(filePath);
    if (fs.existsSync(dir)) {
      void shell.openPath(dir);
      return true;
    }
  }
  return false;
});
ipcMain.handle("desktop:open-path", async (_e, filePath) => {
  if (typeof filePath === "string" && fs.existsSync(filePath)) {
    const err = await shell.openPath(filePath);
    return !err;
  }
  return false;
});
ipcMain.handle("desktop:select-directory", async () => {
  const res = await dialog.showOpenDialog(mainWindow || undefined, {
    properties: ["openDirectory", "createDirectory"],
  });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
    return null;
  }
  return res.filePaths[0];
});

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
      setInterval(() => void checkForUpdatesNow(false), 30 * 60 * 1000);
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
