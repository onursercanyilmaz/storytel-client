"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  Award,
  BarChart3,
  CheckCircle2,
  Clock,
  Cloud,
  Download,
  ExternalLink,
  FileText,
  Flame,
  FolderOpen,
  HardDrive,
  Loader2,
  Music,
  Pause,
  Play,
  RotateCcw,
  Target,
  Trash2,
  Upload,
  XCircle,
} from "lucide-react";
import type {
  ActiveDownload,
  BookshelfBook,
  DownloadEntry,
  ListeningStats,
  LocalAudiobook,
} from "@/lib/storytel/types";
import type { StreakAndBadges } from "@/lib/srs";
import { formatBytes, formatDurationMs } from "@/lib/format";
import { type DesktopDownloadItem, toPlayingBook, usePlayer } from "./PlayerContext";

export function DownloadsView({
  books,
  onChanged,
}: {
  books: BookshelfBook[];
  onChanged: () => void;
}) {
  const { playBook, isElectronApp } = usePlayer();
  const [files, setFiles] = useState<DownloadEntry[]>([]);
  const [queue, setQueue] = useState<ActiveDownload[]>([]);
  const [autoRetryAt, setAutoRetryAt] = useState<string | null>(null);
  const [concurrency, setConcurrency] = useState<number>(2);
  const [totalBytes, setTotalBytes] = useState(0);
  const [downloadsDir, setDownloadsDir] = useState("");
  const [fileDownloads, setFileDownloads] = useState<DesktopDownloadItem[]>([]);
  const [localBooks, setLocalBooks] = useState<LocalAudiobook[]>([]);
  const [uploadingLocal, setUploadingLocal] = useState(false);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const prevFilesCountRef = useRef<number | null>(null);
  const hasRunningRef = useRef<boolean>(false);
  const [loading, setLoading] = useState(true);
  const [driveStatus, setDriveStatus] = useState<{
    configured: boolean;
    connected: boolean;
    clientId?: string;
    email?: string;
    folderName: string;
  } | null>(null);
  const [driveSetupOpen, setDriveSetupOpen] = useState(false);
  const [driveClientId, setDriveClientId] = useState("");
  const [driveClientSecret, setDriveClientSecret] = useState("");
  const [driveFolderName, setDriveFolderName] = useState("Storytel Client");
  const [driveBusy, setDriveBusy] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [pathEditorOpen, setPathEditorOpen] = useState(false);
  const [customDirInput, setCustomDirInput] = useState("");
  const [organizeByBookFolder, setOrganizeByBookFolder] = useState(true);
  const [savingPath, setSavingPath] = useState(false);

  const load = async (includeLocalBooks = false) => {
    try {
      const [dlRes, locRes] = await Promise.all([
        fetch("/api/downloads"),
        includeLocalBooks ? fetch("/api/local-books") : Promise.resolve(null),
      ]);
      if (dlRes.ok) {
        const data = await dlRes.json();
        const nextFiles: DownloadEntry[] = data.files || [];
        const nextQueue: ActiveDownload[] = data.queue || data.active || [];
        hasRunningRef.current = nextQueue.some(
          (q) => q.status === "downloading" || q.status === "queued",
        );
        if (
          prevFilesCountRef.current !== null &&
          nextFiles.length !== prevFilesCountRef.current
        ) {
          onChanged();
        }
        prevFilesCountRef.current = nextFiles.length;
        setFiles(nextFiles);
        setQueue(nextQueue);
        setAutoRetryAt(data.autoRetryAt || null);
        if (typeof data.concurrency === "number") {
          setConcurrency(data.concurrency);
        }
        setTotalBytes(data.totalBytes || 0);
        if (data.downloadsDir) setDownloadsDir(data.downloadsDir);
        if (data.settings) {
          setCustomDirInput((prev) =>
            pathEditorOpen ? prev : data.settings.customDownloadsDir || "",
          );
          setOrganizeByBookFolder(
            typeof data.settings.organizeByBookFolder === "boolean"
              ? data.settings.organizeByBookFolder
              : true,
          );
        }
      }
      if (locRes && locRes.ok) {
        const lData = await locRes.json();
        setLocalBooks(lData.books || []);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleLocalUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingLocal(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/local-books", { method: "POST", body: fd });
      if (res.ok) await load(true);
    } finally {
      setUploadingLocal(false);
      e.target.value = "";
    }
  };

  const handleDeleteLocal = async (id: string) => {
    await fetch(`/api/local-books?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    await load(true);
  };

  const loadDriveStatus = async () => {
    try {
      const res = await fetch("/api/gdrive/status");
      if (res.ok) {
        const data = await res.json();
        setDriveStatus(data);
        if (data.clientId && !driveClientId) setDriveClientId(data.clientId);
        if (data.folderName) setDriveFolderName(data.folderName);
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void load(true);
    void loadDriveStatus();
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
      // Poll fast (2.5s) ONLY while an item is actively downloading/queued;
      // when paused/idle, poll quietly once every 30s (12 ticks).
      if (hasRunningRef.current || ticks % 12 === 0) {
        void load(false);
      }
    }, 2500);

    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      if (ev.data?.type === "storytel-gdrive-auth") {
        void loadDriveStatus();
        if (ev.data.ok) {
          setDriveSetupOpen(false);
          setDriveError(null);
        } else {
          setDriveError(ev.data.message || "Google Drive bağlantısı başarısız.");
        }
      }
    };
    window.addEventListener("message", onMessage);

    const bridge = typeof window !== "undefined" ? window.storytelDesktop : undefined;
    const loadFileDownloads = () => {
      if (bridge?.getDesktopDownloads) {
        void bridge.getDesktopDownloads().then((list) => {
          if (Array.isArray(list)) setFileDownloads(list);
        }).catch(() => {});
      } else {
        try {
          const raw = JSON.parse(localStorage.getItem("st_web_downloads") || "[]");
          if (Array.isArray(raw)) setFileDownloads(raw);
        } catch {}
      }
    };

    loadFileDownloads();
    const unsubDl = bridge?.onDownloadUpdated?.((next) => {
      setFileDownloads((prev) => {
        const idx = prev.findIndex((d) => d.id === next.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = next;
          return copy;
        }
        return [next, ...prev].slice(0, 50);
      });
    });
    window.addEventListener("web-downloads-updated", loadFileDownloads);

    return () => {
      clearInterval(interval);
      unsubDl?.();
      window.removeEventListener("message", onMessage);
      window.removeEventListener("web-downloads-updated", loadFileDownloads);
    };
  }, []);

  const handleDelete = async (bookId: string, format?: "mp3" | "epub") => {
    const query = format ? `?format=${format}` : "";
    await fetch(`/api/downloads/${encodeURIComponent(bookId)}${query}`, {
      method: "DELETE",
    });
    await load();
    onChanged();
  };

  const handleQueueAction = async (
    action:
      | "pause"
      | "resume"
      | "pause_all"
      | "resume_all"
      | "retry"
      | "retry_all"
      | "set_concurrency",
    opts?: { id?: string; concurrency?: number },
  ) => {
    const res = await fetch("/api/downloads/queue", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...opts }),
    });
    if (res.ok) {
      const data = await res.json();
      setFiles(data.files || []);
      setQueue(data.queue || data.active || []);
      setAutoRetryAt(data.autoRetryAt || null);
      if (typeof data.concurrency === "number") setConcurrency(data.concurrency);
      setTotalBytes(data.totalBytes || 0);
    }
  };

  const handleCancelQueueItem = async (id?: string) => {
    const url = id
      ? `/api/downloads/queue?id=${encodeURIComponent(id)}`
      : "/api/downloads/queue";
    const res = await fetch(url, { method: "DELETE" });
    if (res.ok) {
      const data = await res.json();
      setFiles(data.files || []);
      setQueue(data.queue || data.active || []);
      setAutoRetryAt(data.autoRetryAt || null);
      setTotalBytes(data.totalBytes || 0);
    }
  };

  if (loading) {
    return (
      <div className="py-16 flex justify-center">
        <Loader2 className="w-6 h-6 text-[#FF5500] animate-spin" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="p-5 rounded-3xl st-surface border st-border shadow-sm space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-11 h-11 rounded-2xl st-accent-soft text-[#FF5500] flex items-center justify-center shrink-0">
              <HardDrive className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-bold st-ink">Çevrimdışı Depolama</div>
              <div className="text-xs st-muted">
                {files.length} kitap indirildi · Toplam {formatBytes(totalBytes)}
              </div>
              {downloadsDir && (
                <div className="text-[11px] st-muted font-mono truncate mt-0.5" title={downloadsDir}>
                  Konum: {downloadsDir} {organizeByBookFolder ? "(Kitap klasörlü)" : ""}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setPathEditorOpen((v) => !v)}
              className="px-3.5 py-2 rounded-full st-surface-alt text-xs font-semibold st-ink hover:text-[#FF5500] cursor-pointer"
            >
              {pathEditorOpen ? "Kapat" : "Konumu Değiştir"}
            </button>
            {isElectronApp && downloadsDir && (
              <button
                type="button"
                onClick={() => void window.storytelDesktop?.showItemInFolder?.(downloadsDir)}
                className="px-3.5 py-2 rounded-full st-surface-alt text-xs font-semibold st-ink hover:text-[#FF5500] flex items-center gap-1.5 cursor-pointer"
              >
                <FolderOpen className="w-4 h-4" />
                <span>Klasörü Aç</span>
              </button>
            )}
          </div>
        </div>

        {pathEditorOpen && (
          <div className="pt-3 border-t st-border space-y-2.5">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={customDirInput}
                onChange={(e) => setCustomDirInput(e.target.value)}
                placeholder="Özel klasör yolu (boş bırakılırsa varsayılan)"
                className="flex-1 min-w-0 px-3 py-2 rounded-xl st-surface-alt border st-border text-xs font-mono st-ink outline-none focus:border-[#FF5500]"
              />
              {typeof window !== "undefined" &&
                window.storytelDesktop?.selectDirectory && (
                  <button
                    type="button"
                    onClick={async () => {
                      const chosen =
                        await window.storytelDesktop?.selectDirectory?.();
                      if (chosen) setCustomDirInput(chosen);
                    }}
                    className="px-3 py-2 rounded-xl st-surface-alt border st-border text-xs font-semibold st-ink hover:border-[#FF5500] cursor-pointer shrink-0"
                  >
                    Gözat
                  </button>
                )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs st-ink cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={organizeByBookFolder}
                  onChange={(e) => setOrganizeByBookFolder(e.target.checked)}
                  className="accent-[#FF5500] w-3.5 h-3.5 rounded"
                />
                <span>Her kitap için kendi adında alt klasör oluştur (MP3 + EPUB)</span>
              </label>
              <button
                type="button"
                disabled={savingPath}
                onClick={async () => {
                  setSavingPath(true);
                  try {
                    const res = await fetch("/api/downloads/settings", {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        customDownloadsDir: customDirInput.trim(),
                        organizeByBookFolder,
                      }),
                    });
                    if (res.ok) {
                      setPathEditorOpen(false);
                      await load();
                    }
                  } finally {
                    setSavingPath(false);
                  }
                }}
                className="px-4 py-1.5 rounded-full st-accent-bg text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
              >
                {savingPath ? "Kaydediliyor..." : "Kaydet"}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Google Drive Integration Card */}
      <div className="p-5 rounded-3xl st-surface border st-border shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3.5 min-w-0">
            <div
              className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${
                driveStatus?.connected
                  ? "bg-emerald-500/15 text-emerald-500"
                  : "st-surface-alt st-muted"
              }`}
            >
              <Cloud className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold st-ink">Google Drive</span>
                {driveStatus?.connected && (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-500 text-[10px] font-bold">
                    Bağlı
                  </span>
                )}
              </div>
              <div className="text-xs st-muted truncate">
                {driveStatus?.connected
                  ? `${driveStatus.email || "Hesap bağlı"} · Klasör: ${driveStatus.folderName}`
                  : "Kitapları PC'ye indirmeden doğrudan Google Drive'a stream olarak yükleyin."}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {driveStatus?.connected ? (
              <>
                <button
                  type="button"
                  onClick={() => setDriveSetupOpen((v) => !v)}
                  className="px-3.5 py-2 rounded-full st-surface-alt text-xs font-semibold st-ink hover:text-[#FF5500] cursor-pointer"
                >
                  {driveSetupOpen ? "Gizle" : "Ayarlar"}
                </button>
                <button
                  type="button"
                  disabled={driveBusy}
                  onClick={async () => {
                    setDriveBusy(true);
                    try {
                      await fetch("/api/gdrive/disconnect", { method: "DELETE" });
                      await loadDriveStatus();
                    } finally {
                      setDriveBusy(false);
                    }
                  }}
                  className="px-3.5 py-2 rounded-full bg-red-500/10 text-red-500 text-xs font-semibold hover:bg-red-500/20 cursor-pointer"
                >
                  Bağlantıyı Kes
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setDriveSetupOpen((v) => !v)}
                className="px-4 py-2 rounded-full st-accent-bg text-white text-xs font-bold cursor-pointer"
              >
                {driveSetupOpen ? "Kapat" : "Google Drive Bağla"}
              </button>
            )}
          </div>
        </div>

        {driveSetupOpen && (
          <div className="pt-3 border-t st-border space-y-3">
            <div className="text-xs st-muted space-y-1">
              <p>
                Google Cloud Console → <strong>APIs &amp; Services → Credentials</strong>{" "}
                üzerinden bir <strong>OAuth 2.0 Client ID (Web application)</strong>{" "}
                oluşturup aşağıdaki Redirect URI&apos;yi ekleyin:
              </p>
              <div className="px-3 py-1.5 rounded-xl st-surface-alt font-mono text-[11px] st-ink select-all">
                {typeof window !== "undefined"
                  ? `${window.location.origin}/api/gdrive/callback`
                  : "http://127.0.0.1:3000/api/gdrive/callback"}
              </div>
            </div>

            <div className="grid sm:grid-cols-3 gap-2.5">
              <input
                type="text"
                name="gdrive-client-id"
                autoComplete="off"
                data-lpignore="true"
                value={driveClientId}
                onChange={(e) => setDriveClientId(e.target.value)}
                placeholder="Google OAuth Client ID (...apps.googleusercontent.com)"
                className="px-3 py-2 rounded-xl st-surface-alt border st-border text-xs st-ink outline-none focus:border-[#FF5500]"
              />
              <input
                type="password"
                name="gdrive-client-secret"
                autoComplete="new-password"
                data-lpignore="true"
                value={driveClientSecret}
                onChange={(e) => setDriveClientSecret(e.target.value)}
                placeholder="Client Secret (GOCSPX-...)"
                className="px-3 py-2 rounded-xl st-surface-alt border st-border text-xs st-ink outline-none focus:border-[#FF5500]"
              />
              <input
                type="text"
                name="gdrive-folder-name"
                autoComplete="off"
                value={driveFolderName}
                onChange={(e) => setDriveFolderName(e.target.value)}
                placeholder="Hedef Klasör (Storytel Client)"
                className="px-3 py-2 rounded-xl st-surface-alt border st-border text-xs st-ink outline-none focus:border-[#FF5500]"
              />
            </div>

            {driveError && (
              <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-500">
                {driveError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={driveBusy || !driveClientId.trim()}
                onClick={async () => {
                  setDriveBusy(true);
                  setDriveError(null);
                  try {
                    const res = await fetch("/api/gdrive/config", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        clientId: driveClientId.trim(),
                        clientSecret: driveClientSecret.trim() || undefined,
                        folderName: driveFolderName.trim() || "Storytel Client",
                        startAuth: true,
                      }),
                    });
                    const data = await res.json();
                    if (!res.ok) {
                      throw new Error(data.error || "Yapılandırma kaydedilemedi.");
                    }
                    await loadDriveStatus();
                    if (data.authUrl) {
                      window.open(
                        data.authUrl,
                        "storytel-gdrive-oauth",
                        "width=540,height=680",
                      );
                    }
                  } catch (err: any) {
                    setDriveError(err?.message || "Hata oluştu.");
                  } finally {
                    setDriveBusy(false);
                  }
                }}
                className="px-4 py-2 rounded-full st-accent-bg text-white text-xs font-bold disabled:opacity-50 cursor-pointer flex items-center gap-1.5"
              >
                {driveBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Kaydet ve Google ile Bağlan</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Desktop / Browser File Downloads (EPUB, MP3, PDF) */}
      {fileDownloads.length > 0 && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider st-muted">
              Dosya İndirmeleri (EPUB / MP3 / PDF)
            </h3>
            <button
              type="button"
              onClick={async () => {
                if (window.storytelDesktop?.clearDesktopDownloads) {
                  const remaining = await window.storytelDesktop.clearDesktopDownloads();
                  setFileDownloads(remaining || []);
                } else {
                  localStorage.removeItem("st_web_downloads");
                  setFileDownloads([]);
                }
              }}
              className="text-xs st-muted hover:text-[#FF5500] font-semibold cursor-pointer"
            >
              Geçmişi Temizle
            </button>
          </div>
          <div className="space-y-2">
            {fileDownloads.map((item) => (
              <div
                key={item.id}
                className="p-4 rounded-2xl st-surface border st-border flex flex-wrap items-center justify-between gap-3 shadow-sm"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div
                    className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                      item.state === "completed"
                        ? "bg-emerald-500/15 text-emerald-500"
                        : item.state === "failed" || item.state === "cancelled"
                          ? "bg-red-500/15 text-red-500"
                          : "st-accent-soft text-[#FF5500]"
                    }`}
                  >
                    {item.state === "completed" ? (
                      <CheckCircle2 className="w-5 h-5" />
                    ) : item.state === "failed" || item.state === "cancelled" ? (
                      <XCircle className="w-5 h-5" />
                    ) : (
                      <FileText className="w-5 h-5" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-bold st-ink truncate">{item.fileName}</div>
                    <div className="text-xs st-muted flex flex-wrap items-center gap-2">
                      <span>
                        {item.state === "downloading"
                          ? `İndiriliyor %${item.percent} (${formatBytes(item.receivedBytes)} / ${item.totalBytes > 0 ? formatBytes(item.totalBytes) : "..."})`
                          : item.state === "completed"
                            ? `Başarılı${item.totalBytes > 0 ? ` · ${formatBytes(item.totalBytes)}` : ""}`
                            : "Başarısız / İptal edildi"}
                      </span>
                    </div>
                    {item.savePath && (
                      <div className="text-[11px] st-muted font-mono truncate mt-0.5" title={item.savePath}>
                        {item.savePath}
                      </div>
                    )}
                    {item.state === "downloading" && (
                      <div className="h-1.5 st-surface-alt rounded-full overflow-hidden mt-2">
                        <div
                          className="h-full bg-[#FF5500] transition-all"
                          style={{ width: `${item.percent}%` }}
                        />
                      </div>
                    )}
                  </div>
                </div>

                {isElectronApp && item.state === "completed" && item.savePath && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void window.storytelDesktop?.showItemInFolder?.(item.savePath)}
                      className="px-3 py-1.5 rounded-full st-surface-alt text-xs font-semibold st-ink hover:text-[#FF5500] flex items-center gap-1.5 cursor-pointer"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      <span>Klasörde Göster</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void window.storytelDesktop?.openPath?.(item.savePath)}
                      className="px-3 py-1.5 rounded-full st-accent-bg text-white text-xs font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Aç</span>
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {queue.length > 0 && (() => {
        const downloadingItems = queue.filter((q) => q.status === "downloading");
        const queuedItems = queue.filter((q) => q.status === "queued");
        const pausedItems = queue.filter((q) => q.status === "paused");
        const errorItems = queue.filter((q) => q.status === "error");
        const doneCount = queue.filter(
          (q) => q.status === "completed" || q.status === "skipped",
        ).length;
        const clearableCount = queue.filter(
          (q) =>
            q.status === "completed" ||
            q.status === "skipped" ||
            q.status === "cancelled",
        ).length;
        const totalSpeed = downloadingItems.reduce(
          (acc, q) => acc + (q.speedBps || 0),
          0,
        );
        return (
          <div className="space-y-3">
            <div className="p-4 rounded-2xl st-surface border st-border flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-bold uppercase tracking-wider st-ink">
                  İndirme Kuyruğu ({doneCount}/{queue.length})
                </div>
                <div className="text-xs st-muted mt-0.5 flex flex-wrap items-center gap-2">
                  <span>{downloadingItems.length} aktif</span>
                  <span>· {queuedItems.length} sırada</span>
                  {pausedItems.length > 0 && (
                    <span>· {pausedItems.length} duraklatıldı</span>
                  )}
                  {errorItems.length > 0 && (
                    <span className="text-red-500 font-semibold">
                      · {errorItems.length} hatalı
                    </span>
                  )}
                  {autoRetryAt && (
                    <span className="text-amber-500 font-semibold">
                      · Otomatik deneme:{" "}
                      {new Date(autoRetryAt).toLocaleTimeString("tr-TR", {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  )}
                  {totalSpeed > 0 && (
                    <span className="text-[#FF5500] font-semibold">
                      · {formatBytes(totalSpeed)}/sn
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1 rounded-full st-surface-alt border st-border px-2 py-1">
                  <span className="text-[11px] st-muted px-1">Paralel:</span>
                  {[1, 2, 3, 4].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() =>
                        void handleQueueAction("set_concurrency", { concurrency: n })
                      }
                      className={`px-2 py-0.5 rounded-full text-[11px] font-bold cursor-pointer transition ${
                        concurrency === n
                          ? "st-accent-bg text-white"
                          : "st-muted hover:st-ink"
                      }`}
                    >
                      {n}x
                    </button>
                  ))}
                </div>

                {downloadingItems.length + queuedItems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleQueueAction("pause_all")}
                    className="px-3 py-1.5 rounded-full st-surface-alt border st-border text-xs font-semibold st-ink hover:text-[#FF5500] flex items-center gap-1 cursor-pointer"
                  >
                    <Pause className="w-3.5 h-3.5" />
                    <span>Duraklat</span>
                  </button>
                )}

                {pausedItems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleQueueAction("resume_all")}
                    className="px-3 py-1.5 rounded-full st-accent-bg text-white text-xs font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Devam Et ({pausedItems.length})</span>
                  </button>
                )}

                {errorItems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleQueueAction("retry_all")}
                    className="px-3 py-1.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-500 hover:bg-amber-500 hover:text-white text-xs font-bold flex items-center gap-1 transition cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Tüm Hatalıları Yeniden Dene ({errorItems.length})</span>
                  </button>
                )}

                {clearableCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleCancelQueueItem()}
                    className="px-3 py-1.5 rounded-full st-surface-alt text-xs font-semibold st-muted hover:st-ink cursor-pointer"
                  >
                    Tamamlananları Temizle
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-2">
              {queue.map((dl) => {
                const isActive = dl.status === "downloading";
                const isPaused = dl.status === "paused";
                const isError = dl.status === "error";
                const isDone =
                  dl.status === "completed" || dl.status === "skipped";
                return (
                  <div
                    key={dl.id || `${dl.bookId}:${dl.format}`}
                    className={`p-3.5 rounded-2xl st-surface border space-y-2 ${
                      isActive ? "border-[#FF5500]/50" : "st-border"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="px-1.5 py-0.5 rounded bg-[#FF5500]/15 text-[#FF5500] text-[10px] font-bold uppercase shrink-0">
                          {dl.format || "mp3"}
                        </span>
                        {dl.destination === "gdrive" && (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-500 text-[10px] font-bold uppercase shrink-0">
                            Drive
                          </span>
                        )}
                        <span className="font-bold st-ink truncate">
                          {dl.title}
                        </span>
                      </div>
                      <span className="text-xs font-mono font-bold shrink-0 text-[#FF5500]">
                        {dl.status === "skipped"
                          ? "Yerelde Mevcut"
                          : dl.status === "completed"
                            ? "Tamamlandı"
                            : dl.status === "queued"
                              ? "Sırada"
                              : dl.status === "paused"
                                ? `Duraklatıldı · %${dl.percentage}`
                                : dl.status === "error"
                                  ? "Hata"
                                  : `%${dl.percentage}`}
                      </span>
                    </div>

                    {(isActive || isPaused) && (
                      <div className="h-1.5 st-surface-alt rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all ${
                            isPaused ? "bg-amber-500" : "bg-[#FF5500]"
                          }`}
                          style={{ width: `${dl.percentage}%` }}
                        />
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2 text-xs st-muted">
                      <span className="truncate">
                        {isError
                          ? dl.error || "İndirme hatası"
                          : `${formatBytes(dl.downloadedBytes)} / ${
                              dl.totalBytes > 0
                                ? formatBytes(dl.totalBytes)
                                : "..."
                            }${
                              dl.speedBps && dl.speedBps > 0
                                ? ` · ${formatBytes(dl.speedBps)}/sn`
                                : ""
                            }`}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        {isActive && (
                          <button
                            type="button"
                            onClick={() =>
                              void handleQueueAction("pause", { id: dl.id })
                            }
                            className="text-amber-500 font-semibold hover:underline cursor-pointer flex items-center gap-1"
                          >
                            <Pause className="w-3 h-3" />
                            Duraklat
                          </button>
                        )}
                        {(isPaused || isError) && (
                          <button
                            type="button"
                            onClick={() =>
                              void handleQueueAction(
                                isError ? "retry" : "resume",
                                { id: dl.id },
                              )
                            }
                            className="text-[#FF5500] font-semibold hover:underline cursor-pointer flex items-center gap-1"
                          >
                            <RotateCcw className="w-3 h-3" />
                            {isError ? "Tekrar Dene" : "Devam Et"}
                          </button>
                        )}
                        {!isDone && (
                          <button
                            type="button"
                            onClick={() => void handleCancelQueueItem(dl.id)}
                            className="text-red-500 font-semibold hover:underline cursor-pointer"
                          >
                            İptal Et
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}

      {files.length === 0 ? (
        <div className="py-16 text-center space-y-2">
          <Download className="w-10 h-10 st-muted opacity-40 mx-auto" />
          <p className="text-sm font-semibold st-ink">
            Henüz indirilmiş sesli kitap yok
          </p>
          <p className="text-xs st-muted">
            Bir kitabın detayına tıklayıp &quot;İndir&quot; butonunu kullanabilirsin.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {files.map((f) => {
            const matched = books.find((b) => b.id === f.bookId);
            return (
              <div
                key={`${f.bookId}:${f.format || "mp3"}`}
                className="p-4 rounded-2xl st-surface border st-border flex items-center justify-between gap-4 shadow-sm"
              >
                <div className="flex items-center gap-3.5 min-w-0">
                  {matched?.coverUrl ? (
                    <img
                      src={matched.coverUrl}
                      alt={f.title}
                      className="w-14 h-14 rounded-xl object-cover st-cover-shadow shrink-0"
                    />
                  ) : (
                    <div className="w-14 h-14 rounded-xl st-surface-alt shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="px-1.5 py-0.5 rounded bg-[#FF5500]/15 text-[#FF5500] text-[10px] font-bold uppercase shrink-0">
                        {f.format || "mp3"}
                      </span>
                      <div className="text-sm font-bold st-ink truncate">
                        {matched?.title || f.title}
                      </div>
                    </div>
                    <div className="text-xs st-muted">
                      {formatBytes(f.bytes)} · Çevrimdışı Hazır
                    </div>
                    {f.filePath && (
                      <div className="text-[10px] st-muted font-mono truncate mt-0.5" title={f.filePath}>
                        {f.filePath}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {isElectronApp && f.filePath && (
                    <button
                      type="button"
                      onClick={() => void window.storytelDesktop?.showItemInFolder?.(f.filePath!)}
                      className="p-2 rounded-full st-bg border st-border st-muted hover:text-[#FF5500] transition cursor-pointer"
                      title="Klasörde göster"
                    >
                      <FolderOpen className="w-4 h-4" />
                    </button>
                  )}
                  {f.format !== "epub" && (
                    <button
                      type="button"
                      onClick={() =>
                        playBook(
                          matched
                            ? toPlayingBook(matched)
                            : {
                                id: f.bookId,
                                title: f.title,
                                authors: "",
                                coverUrl: "",
                                durationMs: 0,
                              },
                        )
                      }
                      className="px-4 py-2 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      Dinle
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDelete(f.bookId, f.format)}
                    className="p-2 rounded-full st-bg border st-border st-muted hover:text-red-500 transition cursor-pointer"
                    title="Dosyayı sil"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Local DRM-Free Audiobooks (.mp3 / .m4b / .m4a) */}
      <div className="pt-4 border-t st-border space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold st-ink flex items-center gap-2">
              <Music className="w-4 h-4 text-[#FF5500]" />
              Yerel Sesli Kitapların (.mp3 / .m4b / .m4a)
            </h3>
            <p className="text-xs st-muted mt-0.5">
              Bilgisayarındaki kendi sesli kitaplarını içe aktarıp aynı oynatıcıda dinle.
            </p>
          </div>
          <input
            ref={localInputRef}
            type="file"
            accept=".mp3,.m4b,.m4a,audio/*"
            onChange={handleLocalUpload}
            className="hidden"
          />
          <button
            type="button"
            disabled={uploadingLocal}
            onClick={() => localInputRef.current?.click()}
            className="px-4 py-2 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {uploadingLocal ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
            Ses Dosyası Ekle
          </button>
        </div>

        {localBooks.length > 0 && (
          <div className="space-y-2.5">
            {localBooks.map((lb) => (
              <div
                key={lb.id}
                className="p-3.5 rounded-2xl st-surface border st-border flex items-center justify-between gap-4"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-sm st-ink truncate">{lb.title}</div>
                  <div className="text-xs st-muted mt-0.5">
                    {lb.format.toUpperCase()} • {formatBytes(lb.bytes)}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      playBook({
                        id: lb.id,
                        title: lb.title,
                        authors: lb.authors,
                        coverUrl: "",
                        durationMs: 0,
                      })
                    }
                    className="px-4 py-2 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    Dinle
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteLocal(lb.id)}
                    className="p-2 rounded-full st-bg border st-border st-muted hover:text-red-500 transition cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type StatsPayload = ListeningStats & { streaksAndBadges?: StreakAndBadges };

export function StatsView({
  onOpenDetail,
}: {
  onOpenDetail: (bookId: string) => void;
}) {
  const [stats, setStats] = useState<StatsPayload | null>(null);
  const [goalInput, setGoalInput] = useState("20");
  const [backupMsg, setBackupMsg] = useState<string | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  const loadStats = () => {
    fetch("/api/stats")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: StatsPayload | null) => {
        if (data) {
          setStats(data);
          if (data.dailyGoalMinutes) setGoalInput(String(data.dailyGoalMinutes));
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadStats();
    window.addEventListener("profile-switched", loadStats);
    return () => window.removeEventListener("profile-switched", loadStats);
  }, []);

  const handleSaveGoal = async () => {
    const mins = Math.max(5, Math.min(600, Number(goalInput) || 20));
    const res = await fetch("/api/stats", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dailyGoalMinutes: mins }),
    });
    if (res.ok) setStats(await res.json());
  };

  const handleExportBackup = async () => {
    const res = await fetch("/api/backup");
    if (!res.ok) return;
    const data = await res.json();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `storytel-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const [importMode, setImportMode] = useState<"merge" | "replace">("merge");

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const res = await fetch("/api/backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...json, mode: importMode }),
      });
      if (res.ok) {
        setBackupMsg(
          importMode === "merge"
            ? "Mevcut veriler korunarak yedek birleştirildi! Sayfa yenileniyor..."
            : "Yedek başarıyla geri yüklendi! Sayfa yenileniyor...",
        );
        setTimeout(() => window.location.reload(), 1000);
      } else {
        setBackupMsg("Geçersiz yedek dosyası.");
      }
    } catch {
      setBackupMsg("Yedek dosyası okunamadı.");
    } finally {
      e.target.value = "";
    }
  };

  if (!stats) {
    return (
      <div className="py-16 flex justify-center">
        <Loader2 className="w-6 h-6 text-[#FF5500] animate-spin" />
      </div>
    );
  }

  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (6 - i));
    const key = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString("tr-TR", { weekday: "short" });
    const mins = Math.round((stats.dailySeconds[key] || 0) / 60);
    return { key, label, mins };
  });
  const maxMin = Math.max(10, ...days.map((d) => d.mins));

  const totalHours = (stats.totalSeconds / 3600).toFixed(1);
  const todayKey = new Date().toISOString().slice(0, 10);
  const todayMins = Math.round((stats.dailySeconds[todayKey] || 0) / 60);
  const sb = stats.streaksAndBadges;
  const dailyGoal = sb?.dailyGoalMinutes ?? stats.dailyGoalMinutes ?? 20;
  const goalPct = Math.min(100, Math.round((todayMins / Math.max(1, dailyGoal)) * 100));

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
        <div className="p-5 rounded-3xl st-surface border st-border shadow-sm">
          <div className="text-xs font-semibold st-muted flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-[#FF5500]" />
            Toplam Dinleme
          </div>
          <div className="font-serif-st text-3xl font-bold st-ink mt-2">
            {totalHours} sa
          </div>
        </div>
        <div className="p-5 rounded-3xl st-surface border st-border shadow-sm">
          <div className="text-xs font-semibold st-muted flex items-center gap-1.5">
            <BarChart3 className="w-3.5 h-3.5 text-emerald-600" />
            Bugün
          </div>
          <div className="font-serif-st text-3xl font-bold st-ink mt-2">
            {todayMins} dk
          </div>
        </div>
        <div className="p-5 rounded-3xl st-surface border st-border shadow-sm">
          <div className="text-xs font-semibold st-muted flex items-center gap-1.5">
            <Flame className="w-3.5 h-3.5 text-amber-500" />
            Dinleme Serisi
          </div>
          <div className="font-serif-st text-3xl font-bold st-ink mt-2">
            {sb?.currentStreakDays ?? 0} gün
          </div>
          <div className="text-[11px] st-muted mt-1">
            En uzun: {sb?.longestStreakDays ?? 0} gün
          </div>
        </div>
        <div className="p-5 rounded-3xl st-surface border st-border shadow-sm">
          <div className="text-xs font-semibold st-muted">Son Dinlenenler</div>
          <div className="font-serif-st text-3xl font-bold st-ink mt-2">
            {stats.recentBooks.length}
          </div>
        </div>
      </div>

      {/* Daily Goal Progress */}
      <div className="p-5 rounded-3xl st-surface border st-border shadow-sm space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm font-bold st-ink">
            <Target className="w-4 h-4 text-[#FF5500]" />
            <span>Günlük Dinleme Hedefi ({todayMins} / {dailyGoal} dk · %{goalPct})</span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={5}
              max={600}
              value={goalInput}
              onChange={(e) => setGoalInput(e.target.value)}
              className="w-20 px-2.5 py-1 rounded-xl st-bg border st-border text-xs st-ink"
            />
            <button
              type="button"
              onClick={handleSaveGoal}
              className="px-3 py-1 rounded-xl st-accent-bg text-white text-xs font-bold cursor-pointer"
            >
              Kaydet
            </button>
          </div>
        </div>
        <div className="h-2.5 rounded-full st-bg overflow-hidden">
          <div
            className="h-full bg-[#FF5500] transition-all"
            style={{ width: `${goalPct}%` }}
          />
        </div>
      </div>

      {/* Achievement Badges */}
      {sb && sb.badges.length > 0 && (
        <div className="p-5 rounded-3xl st-surface border st-border shadow-sm space-y-3">
          <h3 className="font-serif-st text-base font-bold st-ink flex items-center gap-2">
            <Award className="w-4 h-4 text-[#FF5500]" />
            Başarım Rozetleri
          </h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-3">
            {sb.badges.map((b) => (
              <div
                key={b.id}
                className={`p-3 rounded-2xl border text-center transition ${
                  b.unlocked
                    ? "st-accent-soft border-[#FF5500]/40 st-ink"
                    : "st-bg st-border opacity-45 grayscale"
                }`}
              >
                <div className="text-2xl">{b.icon}</div>
                <div className="text-[11px] font-bold mt-1.5">{b.titleTr}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="p-6 rounded-3xl st-surface border st-border shadow-sm">
        <h3 className="font-serif-st text-base font-bold st-ink mb-5">
          Son 7 Gün Dinleme Süresi (dk)
        </h3>
        <div className="grid grid-cols-7 gap-3 items-end h-40">
          {days.map((d) => (
            <div
              key={d.key}
              className="flex flex-col items-center gap-2 h-full justify-end"
            >
              <span className="text-[11px] st-muted font-mono">
                {d.mins > 0 ? d.mins : ""}
              </span>
              <div
                className="w-full max-w-[36px] rounded-t-xl bg-[#FF5500] transition-all"
                style={{
                  height: `${Math.max(5, Math.round((d.mins / maxMin) * 100))}%`,
                }}
              />
              <span className="text-xs font-semibold st-muted">{d.label}</span>
            </div>
          ))}
        </div>
      </div>

      {stats.recentBooks.length > 0 && (
        <div className="space-y-3">
          <h3 className="font-serif-st text-base font-bold st-ink">
            Son Dinlediklerin
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {stats.recentBooks.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => onOpenDetail(b.id)}
                className="p-3.5 rounded-2xl st-surface border st-border hover:border-[#FF5500]/50 flex items-center gap-3.5 text-left transition cursor-pointer shadow-sm"
              >
                {b.coverUrl ? (
                  <img
                    src={b.coverUrl}
                    alt={b.title}
                    className="w-14 h-14 rounded-xl object-cover st-cover-shadow shrink-0"
                  />
                ) : (
                  <div className="w-14 h-14 rounded-xl st-surface-alt shrink-0" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold st-ink truncate">
                    {b.title}
                  </div>
                  <div className="text-xs st-muted truncate">{b.authors}</div>
                  {b.durationMs > 0 && (
                    <div className="text-[11px] text-[#FF5500] font-semibold mt-1">
                      {formatDurationMs(b.positionMs)} /{" "}
                      {formatDurationMs(b.durationMs)}
                    </div>
                  )}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Full Backup Export / Import */}
      <div className="p-5 rounded-3xl st-surface border st-border shadow-sm flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-sm font-bold st-ink">Tam Yedekleme & Taşıma (JSON)</div>
          <div className="text-xs st-muted mt-0.5">
            Tüm profilleri, kelime defterlerini, vurguları, koleksiyonları ve istatistikleri dışa aktar veya geri yükle.
          </div>
          {backupMsg && <div className="text-xs text-[#FF5500] font-semibold mt-1">{backupMsg}</div>}
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={backupInputRef}
            type="file"
            accept=".json,application/json"
            onChange={handleImportBackup}
            className="hidden"
          />
          <button
            type="button"
            onClick={handleExportBackup}
            className="px-4 py-2 rounded-full st-bg border st-border hover:border-[#FF5500] text-xs font-bold st-ink flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-[#FF5500]" />
            Yedek İndir
          </button>
          <button
            type="button"
            onClick={() => {
              setImportMode("merge");
              backupInputRef.current?.click();
            }}
            className="px-4 py-2 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            Birleştirerek İçe Aktar
          </button>
          <button
            type="button"
            onClick={() => {
              setImportMode("replace");
              backupInputRef.current?.click();
            }}
            className="px-3.5 py-2 rounded-full st-bg border st-border hover:border-red-500 text-xs font-semibold st-muted hover:text-red-500 cursor-pointer"
            title="Mevcut verilerin üzerine yazar"
          >
            Üzerine Yaz
          </button>
        </div>
      </div>
    </div>
  );
}
