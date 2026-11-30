"use client";

import React, { useEffect, useState } from "react";
import { CheckCircle2, Download, ExternalLink, FolderOpen, Loader2, X, XCircle } from "lucide-react";
import type { DesktopDownloadItem } from "./PlayerContext";
import { formatBytes } from "@/lib/format";

export default function DownloadToast() {
  const [item, setItem] = useState<DesktopDownloadItem | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.storytelDesktop : undefined;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleAutoHide = (state: DesktopDownloadItem["state"]) => {
      if (hideTimer) clearTimeout(hideTimer);
      if (state === "completed" || state === "failed" || state === "cancelled") {
        hideTimer = setTimeout(() => setVisible(false), 9000);
      }
    };

    const unsub = bridge?.onDownloadUpdated?.((next) => {
      setItem(next);
      setVisible(true);
      scheduleAutoHide(next.state);
    });

    const onWebDownload = (e: Event) => {
      if (bridge?.isElectron) return;
      const detail = (e as CustomEvent<{ title?: string; format?: string }>).detail;
      const synthetic: DesktopDownloadItem = {
        id: `web-${Date.now()}`,
        fileName: `${detail?.title || "Kitap"}.${(detail?.format || "epub").toLowerCase()}`,
        savePath: "Tarayıcı İndirilenler Klasörü",
        totalBytes: 0,
        receivedBytes: 0,
        percent: 100,
        state: "completed",
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      };
      try {
        const prev = JSON.parse(localStorage.getItem("st_web_downloads") || "[]");
        const list = Array.isArray(prev) ? [synthetic, ...prev].slice(0, 30) : [synthetic];
        localStorage.setItem("st_web_downloads", JSON.stringify(list));
        window.dispatchEvent(new Event("web-downloads-updated"));
      } catch {}
      setItem(synthetic);
      setVisible(true);
      scheduleAutoHide("completed");
    };

    window.addEventListener("storytel-web-download", onWebDownload);

    return () => {
      unsub?.();
      window.removeEventListener("storytel-web-download", onWebDownload);
      if (hideTimer) clearTimeout(hideTimer);
    };
  }, []);

  if (!visible || !item) return null;

  const isElectron = Boolean(typeof window !== "undefined" && window.storytelDesktop?.isElectron);

  return (
    <div className="fixed bottom-24 left-5 z-50 w-80 max-w-[calc(100vw-2.5rem)] rounded-2xl st-surface border st-border shadow-2xl p-3.5 space-y-2.5">
      <div className="flex items-start gap-2.5">
        <div
          className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
            item.state === "completed"
              ? "bg-emerald-500/15 text-emerald-500"
              : item.state === "failed" || item.state === "cancelled"
                ? "bg-red-500/15 text-red-500"
                : "st-accent-soft text-[#FF5500]"
          }`}
        >
          {item.state === "completed" ? (
            <CheckCircle2 className="w-4 h-4" />
          ) : item.state === "failed" || item.state === "cancelled" ? (
            <XCircle className="w-4 h-4" />
          ) : (
            <Loader2 className="w-4 h-4 animate-spin" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="text-xs font-bold st-ink truncate">{item.fileName}</div>
          <div className="text-[11px] st-muted mt-0.5">
            {item.state === "downloading"
              ? `İndiriliyor... %${item.percent}${item.totalBytes > 0 ? ` (${formatBytes(item.receivedBytes)} / ${formatBytes(item.totalBytes)})` : ""}`
              : item.state === "completed"
                ? `İndirme tamamlandı${item.totalBytes > 0 ? ` · ${formatBytes(item.totalBytes)}` : ""}`
                : "İndirme tamamlanamadı"}
          </div>
          {item.savePath && (
            <div className="text-[10px] st-muted truncate mt-0.5 font-mono" title={item.savePath}>
              {item.savePath}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => setVisible(false)}
          className="p-1 rounded-full st-muted hover:text-[#FF5500] cursor-pointer shrink-0"
          aria-label="Kapat"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {item.state === "downloading" && (
        <div className="h-1.5 st-surface-alt rounded-full overflow-hidden">
          <div
            className="h-full bg-[#FF5500] transition-all"
            style={{ width: `${item.percent}%` }}
          />
        </div>
      )}

      {item.state === "completed" && isElectron && item.savePath && (
        <div className="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => void window.storytelDesktop?.showItemInFolder?.(item.savePath)}
            className="flex-1 py-1.5 px-2.5 rounded-xl st-surface-alt text-[11px] font-semibold st-ink hover:text-[#FF5500] flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>Klasörde Göster</span>
          </button>
          <button
            type="button"
            onClick={() => void window.storytelDesktop?.openPath?.(item.savePath)}
            className="py-1.5 px-3 rounded-xl st-accent-bg text-white text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer"
          >
            <ExternalLink className="w-3 h-3" />
            <span>Aç</span>
          </button>
        </div>
      )}
    </div>
  );
}
