"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Cloud,
  Download,
  FolderOpen,
  HardDrive,
  Headphones,
  Layers,
  Loader2,
  X,
} from "lucide-react";
import type { BookshelfBook, DownloadDestination } from "@/lib/storytel/types";

type FormatOption = "mp3" | "epub" | "both";

interface DriveStatus {
  configured: boolean;
  connected: boolean;
  email?: string;
  folderName: string;
}

export function BulkDownloadModal({
  books,
  scopeTitle,
  onClose,
  onStarted,
}: {
  books: BookshelfBook[];
  scopeTitle: string;
  onClose: () => void;
  onStarted: (result: { queuedCount: number; skippedCount: number }) => void;
}) {
  const [format, setFormat] = useState<FormatOption>("mp3");
  const [destination, setDestination] = useState<DownloadDestination>("local");
  const [driveStatus, setDriveStatus] = useState<DriveStatus | null>(null);
  const [customDownloadsDir, setCustomDownloadsDir] = useState("");
  const [defaultDownloadsDir, setDefaultDownloadsDir] = useState("");
  const [driveFolderName, setDriveFolderName] = useState("Storytel Client");
  const [organizeByBookFolder, setOrganizeByBookFolder] = useState(true);
  const [concurrency, setConcurrency] = useState<number>(1);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void fetch("/api/gdrive/status")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) {
          setDriveStatus(data);
          if (data.folderName) setDriveFolderName(data.folderName);
        }
      })
      .catch(() => {});

    void fetch("/api/downloads/settings")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.settings) {
          setCustomDownloadsDir(data.settings.customDownloadsDir || "");
          setOrganizeByBookFolder(
            typeof data.settings.organizeByBookFolder === "boolean"
              ? data.settings.organizeByBookFolder
              : true,
          );
        }
        if (data?.effectiveDownloadsDir) {
          setDefaultDownloadsDir(data.effectiveDownloadsDir);
        }
      })
      .catch(() => {});
  }, []);

  const summary = useMemo(() => {
    const audioBooks = books.filter((b) => Boolean(b.abookId) || b.durationMs > 0);
    const epubBooks = books.filter((b) => b.hasEbook);
    const alreadyMp3 = audioBooks.filter((b) => b.isDownloaded).length;
    const alreadyEpub = epubBooks.filter((b) => b.isEpubDownloaded).length;
    return {
      total: books.length,
      audioTotal: audioBooks.length,
      epubTotal: epubBooks.length,
      alreadyMp3,
      alreadyEpub,
    };
  }, [books]);

  const handleStart = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const payload = {
        formats: format,
        destination,
        concurrency,
        organizeByBookFolder,
        ...(destination === "local"
          ? { customDownloadsDir: customDownloadsDir.trim() }
          : { driveFolderName: driveFolderName.trim() || "Storytel Client" }),
        books: books.map((b) => ({
          bookId: b.id,
          title: b.title,
          abookId: b.abookId,
          ebookId: b.ebookId,
          hasAudio: Boolean(b.abookId) || b.durationMs > 0,
          hasEbook: b.hasEbook,
        })),
      };
      const res = await fetch("/api/downloads/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Toplu indirme başlatılamadı.");
      }
      onStarted({
        queuedCount: data.queuedCount || 0,
        skippedCount: data.skippedCount || 0,
      });
    } catch (err: any) {
      setError(err?.message || "Toplu indirme başlatılamadı.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-3xl st-surface border st-border shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b st-border flex items-center justify-between">
          <div className="min-w-0">
            <h2 className="text-base font-bold st-ink truncate">
              Toplu İndirme · {scopeTitle}
            </h2>
            <p className="text-xs st-muted mt-0.5">
              {summary.total} kitap · {summary.audioTotal} sesli · {summary.epubTotal} e-kitap
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-full st-surface-alt st-muted hover:st-ink cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          {/* Format Selection */}
          <div className="space-y-2">
            <label className="text-xs font-bold uppercase tracking-wider st-muted block">
              İndirme Formatı
            </label>
            <div className="grid grid-cols-3 gap-2.5">
              {[
                {
                  id: "mp3" as FormatOption,
                  label: "Sesli (MP3)",
                  sub: `${summary.audioTotal - summary.alreadyMp3} yeni`,
                  icon: Headphones,
                },
                {
                  id: "epub" as FormatOption,
                  label: "E-Kitap (EPUB)",
                  sub: `${summary.epubTotal - summary.alreadyEpub} yeni`,
                  icon: BookOpen,
                },
                {
                  id: "both" as FormatOption,
                  label: "İkisi Birden",
                  sub: "MP3 + EPUB",
                  icon: Layers,
                },
              ].map((opt) => {
                const Icon = opt.icon;
                const active = format === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setFormat(opt.id)}
                    className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
                      active
                        ? "st-accent-soft border-[#FF5500] text-[#FF5500]"
                        : "st-surface-alt st-border st-ink hover:border-[#FF5500]/50"
                    }`}
                  >
                    <Icon className="w-4 h-4 mb-1.5" />
                    <div className="text-xs font-bold">{opt.label}</div>
                    <div className="text-[11px] opacity-75 mt-0.5">{opt.sub}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Destination Selection */}
          <div className="space-y-2">
            <label className="text-xs font-bold uppercase tracking-wider st-muted block">
              Hedef Konum
            </label>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setDestination("local")}
                className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
                  destination === "local"
                    ? "st-accent-soft border-[#FF5500] text-[#FF5500]"
                    : "st-surface-alt st-border st-ink hover:border-[#FF5500]/50"
                }`}
              >
                <HardDrive className="w-4 h-4 mb-1.5" />
                <div className="text-xs font-bold">Bilgisayara İndir</div>
                <div className="text-[11px] opacity-75 mt-0.5">
                  Lokal diske kaydet
                </div>
              </button>

              <button
                type="button"
                onClick={() => setDestination("gdrive")}
                className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
                  destination === "gdrive"
                    ? "st-accent-soft border-[#FF5500] text-[#FF5500]"
                    : "st-surface-alt st-border st-ink hover:border-[#FF5500]/50"
                }`}
              >
                <Cloud className="w-4 h-4 mb-1.5" />
                <div className="text-xs font-bold">Google Drive</div>
                <div className="text-[11px] opacity-75 mt-0.5 truncate">
                  {driveStatus?.connected
                    ? driveStatus.email || driveStatus.folderName
                    : "Bağlı değil (İndirilenler'den bağla)"}
                </div>
              </button>
            </div>
          </div>

          {/* Path & Book Folder Structure */}
          <div className="space-y-2.5">
            <label className="text-xs font-bold uppercase tracking-wider st-muted block">
              {destination === "gdrive" ? "Drive Hedef Klasörü" : "Kayıt Klasörü (Path)"}
            </label>

            {destination === "local" ? (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={customDownloadsDir}
                  onChange={(e) => setCustomDownloadsDir(e.target.value)}
                  placeholder={defaultDownloadsDir || "Varsayılan (.data/downloads)"}
                  className="flex-1 min-w-0 px-3 py-2 rounded-xl st-surface-alt border st-border text-xs font-mono st-ink outline-none focus:border-[#FF5500]"
                />
                {typeof window !== "undefined" &&
                  window.storytelDesktop?.selectDirectory && (
                    <button
                      type="button"
                      onClick={async () => {
                        const chosen =
                          await window.storytelDesktop?.selectDirectory?.();
                        if (chosen) setCustomDownloadsDir(chosen);
                      }}
                      className="px-3 py-2 rounded-xl st-surface-alt border st-border text-xs font-semibold st-ink hover:border-[#FF5500] flex items-center gap-1.5 shrink-0 cursor-pointer"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      <span>Klasör Seç</span>
                    </button>
                  )}
              </div>
            ) : (
              <input
                type="text"
                value={driveFolderName}
                onChange={(e) => setDriveFolderName(e.target.value)}
                placeholder="Storytel Client"
                className="w-full px-3 py-2 rounded-xl st-surface-alt border st-border text-xs st-ink outline-none focus:border-[#FF5500]"
              />
            )}

            <label className="flex items-center gap-2 text-xs st-ink cursor-pointer select-none">
              <input
                type="checkbox"
                checked={organizeByBookFolder}
                onChange={(e) => setOrganizeByBookFolder(e.target.checked)}
                className="accent-[#FF5500] w-3.5 h-3.5 rounded"
              />
              <span>
                Her kitap için kendi adında klasör oluştur (ses + e-kitap aynı klasörde)
              </span>
            </label>

            {organizeByBookFolder && (
              <div className="px-3 py-1.5 rounded-xl st-surface-alt text-[11px] font-mono st-muted truncate">
                Örnek:{" "}
                {destination === "gdrive"
                  ? `Drive/${driveFolderName || "Storytel Client"}/${books[0]?.title || "Kitap Adı"}/...`
                  : `${customDownloadsDir || defaultDownloadsDir || "downloads"}/${books[0]?.title || "Kitap Adı"}/...`}
              </div>
            )}
          </div>

          {/* Concurrency Selection */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold uppercase tracking-wider st-muted">
                Paralel İndirme Sayısı
              </label>
              <span className="text-[11px] st-muted">
                Aşırı yüklenmeyi önlemek için kontrollü kuyruk
              </span>
            </div>
            <div className="grid grid-cols-4 gap-2">
              {[
                { value: 1, label: "1x", desc: "Önerilen" },
                { value: 2, label: "2x", desc: "Dengeli" },
                { value: 3, label: "3x", desc: "Hızlı" },
                { value: 4, label: "4x", desc: "Maksimum" },
              ].map((c) => {
                const active = concurrency === c.value;
                return (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => setConcurrency(c.value)}
                    className={`py-2 px-3 rounded-xl border text-center transition cursor-pointer ${
                      active
                        ? "st-accent-bg text-white border-[#FF5500]"
                        : "st-surface-alt st-border st-ink hover:border-[#FF5500]/50"
                    }`}
                  >
                    <div className="text-xs font-bold">{c.label}</div>
                    <div className="text-[10px] opacity-80">{c.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="p-3.5 rounded-2xl st-surface-alt border st-border flex items-start gap-2.5 text-xs st-muted">
            <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
            <span>
              {destination === "gdrive"
                ? `Dosyalar PC'nizde yer kaplamadan doğrudan Google Drive (${driveStatus?.folderName || "Storytel Client"}) klasörüne stream olarak yüklenir. Drive'da zaten bulunanlar atlanır.`
                : "Zaten lokal diskte bulunan dosyalar tekrar indirilmez ve otomatik atlanır. Yarım kalan indirmeler kaldığı yerden devam eder."}
            </span>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-500">
              {error}
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t st-border flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-full st-surface-alt text-xs font-semibold st-ink cursor-pointer"
          >
            Vazgeç
          </button>
          <button
            type="button"
            disabled={
              submitting ||
              books.length === 0 ||
              (destination === "gdrive" && !driveStatus?.connected) ||
              (format === "mp3" && summary.audioTotal === 0) ||
              (format === "epub" && summary.epubTotal === 0) ||
              (format === "both" &&
                summary.audioTotal === 0 &&
                summary.epubTotal === 0)
            }
            onClick={handleStart}
            className="px-5 py-2 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-2 disabled:opacity-50 cursor-pointer"
          >
            {submitting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            <span>Kuyruğa Ekle ve Başlat</span>
          </button>
        </div>
      </div>
    </div>
  );
}
