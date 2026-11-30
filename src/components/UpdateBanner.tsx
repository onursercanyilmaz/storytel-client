"use client";

import React, { useEffect, useState } from "react";
import { Check, Copy, Download, ExternalLink, RefreshCw, Sparkles, X } from "lucide-react";
import type { DesktopUpdateState } from "./PlayerContext";
import { usePreferences } from "./PreferencesContext";

interface WebUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  npmCommand: string;
  releaseUrl: string;
}

const CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

export default function UpdateBanner() {
  const { lang } = usePreferences();
  const [updateState, setUpdateState] = useState<DesktopUpdateState | null>(null);
  const [webUpdate, setWebUpdate] = useState<WebUpdateInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined" && window.storytelAndroidTv?.isAndroidTv) {
      return;
    }
    const bridge = typeof window !== "undefined" ? window.storytelDesktop : undefined;

    if (bridge?.isElectron) {
      void bridge
        .getUpdateStatus?.()
        .then((s) => {
          if (s && s.status !== "idle" && s.status !== "not-available") {
            setUpdateState(s);
          }
        })
        .catch(() => {});

      const unsub = bridge.onUpdateStatus?.((next) => {
        setUpdateState(next);
        if (
          next.status === "downloaded" ||
          next.status === "available" ||
          next.status === "manual-available"
        ) {
          setDismissed(false);
        }
      });

      return () => {
        unsub?.();
      };
    }

    // Web / npm CLI update reminder (checked on mount & every 30 minutes)
    let active = true;
    const checkWeb = () => {
      try {
        if (sessionStorage.getItem("st_update_dismissed") === "1") return;
      } catch {}

      fetch("/api/app/version")
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!active || !data?.updateAvailable || !data?.latestVersion) return;
          setWebUpdate({
            currentVersion: data.currentVersion,
            latestVersion: data.latestVersion,
            npmCommand: data.npmCommand || "npm i -g storytel-client@latest",
            releaseUrl:
              data.releaseUrl ||
              "https://github.com/onursercanyilmaz/storytel-client/releases/latest",
          });
        })
        .catch(() => {});
    };

    checkWeb();
    const timer = setInterval(checkWeb, CHECK_INTERVAL_MS);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  if (dismissed) return null;

  // Web / npm CLI Update Reminder
  if (webUpdate) {
    const handleCopy = async () => {
      try {
        await navigator.clipboard.writeText(webUpdate.npmCommand);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch {}
    };

    const handleDismiss = () => {
      setDismissed(true);
      try {
        sessionStorage.setItem("st_update_dismissed", "1");
      } catch {}
    };

    return (
      <div className="fixed top-4 right-4 z-50 max-w-sm rounded-2xl st-surface border border-[#FF5500]/45 shadow-2xl p-3.5 space-y-2.5">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-xl st-accent-soft text-[#FF5500] flex items-center justify-center shrink-0">
            <Sparkles className="w-4 h-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-bold st-ink">
              {lang === "tr"
                ? `Yeni sürüm mevcut v${webUpdate.latestVersion}`
                : `New version available v${webUpdate.latestVersion}`}
            </div>
            <div className="text-[11px] st-muted mt-0.5">
              {lang === "tr"
                ? `Mevcut: v${webUpdate.currentVersion} · Güncellemek için komutu çalıştır:`
                : `Current: v${webUpdate.currentVersion} · Run to update:`}
            </div>
          </div>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Close"
            className="p-1 rounded-full st-muted hover:text-[#FF5500] cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="flex-1 px-2.5 py-1.5 rounded-xl st-bg border st-border text-[11px] font-mono st-ink flex items-center justify-between gap-2 hover:border-[#FF5500]/50 transition cursor-pointer min-w-0"
            title={lang === "tr" ? "Komutu kopyala" : "Copy command"}
          >
            <span className="truncate">{webUpdate.npmCommand}</span>
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            ) : (
              <Copy className="w-3.5 h-3.5 st-muted shrink-0" />
            )}
          </button>
          <a
            href={webUpdate.releaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="p-1.5 rounded-xl st-surface-alt st-muted hover:text-[#FF5500] transition shrink-0"
            title={lang === "tr" ? "Sürüm notları" : "Release notes"}
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>
    );
  }

  // Electron Desktop Auto-Updater & Fallback Banner
  if (!updateState) return null;
  if (
    updateState.status !== "available" &&
    updateState.status !== "manual-available" &&
    updateState.status !== "downloading" &&
    updateState.status !== "downloaded"
  ) {
    return null;
  }

  const isReady = updateState.status === "downloaded";
  const isManual = updateState.status === "manual-available";
  const versionLabel = updateState.version ? `v${updateState.version}` : "";

  return (
    <div className="fixed top-4 right-4 z-50 max-w-sm rounded-2xl st-surface border border-[#FF5500]/45 shadow-2xl p-3.5 flex items-center gap-3">
      <div className="w-9 h-9 rounded-xl st-accent-soft text-[#FF5500] flex items-center justify-center shrink-0">
        {isReady || isManual ? (
          <Sparkles className="w-4 h-4" />
        ) : (
          <Download className="w-4 h-4 animate-bounce" />
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="text-xs font-bold st-ink">
          {isReady
            ? lang === "tr"
              ? `Güncelleme hazır ${versionLabel}`
              : `Update ready ${versionLabel}`
            : isManual
              ? lang === "tr"
                ? `Yeni sürüm mevcut ${versionLabel}`
                : `New version available ${versionLabel}`
              : lang === "tr"
                ? `Güncelleme indiriliyor ${versionLabel}`
                : `Downloading update ${versionLabel}`}
        </div>
        <div className="text-[11px] st-muted mt-0.5">
          {isReady
            ? lang === "tr"
              ? "Kurmak için yeniden başlat"
              : "Restart to apply the new version"
            : isManual
              ? lang === "tr"
                ? "Yeni sürümü indirip güncelleyebilirsin"
                : "Download the latest release"
              : `${updateState.percent ?? 0}%`}
        </div>
      </div>

      {isReady && (
        <button
          type="button"
          onClick={() => void window.storytelDesktop?.installUpdate?.()}
          className="px-3 py-1.5 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-1.5 hover:opacity-95 transition cursor-pointer shrink-0 shadow"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>{lang === "tr" ? "Yeniden Başlat" : "Restart"}</span>
        </button>
      )}

      {isManual && (
        <a
          href={
            updateState.releaseUrl ||
            "https://github.com/onursercanyilmaz/storytel-client/releases/latest"
          }
          target="_blank"
          rel="noopener noreferrer"
          className="px-3 py-1.5 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-1 hover:opacity-95 transition shrink-0 shadow"
        >
          <span>{lang === "tr" ? "İndir" : "Download"}</span>
          <ExternalLink className="w-3 h-3" />
        </a>
      )}

      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Close"
        className="p-1 rounded-full st-muted hover:text-[#FF5500] cursor-pointer shrink-0"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
