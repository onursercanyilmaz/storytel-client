"use client";

import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Maximize2, Pause, Play, RotateCcw, RotateCw, X } from "lucide-react";
import { usePlayer } from "./PlayerContext";
import { formatTime } from "@/lib/format";

interface DocumentPictureInPictureApi {
  requestWindow: (opts?: { width?: number; height?: number }) => Promise<Window>;
  window?: Window | null;
}

interface MiniPlayerCardProps {
  onClose: () => void;
  isPipWindow?: boolean;
}

function MiniPlayerContent({ onClose, isPipWindow }: MiniPlayerCardProps) {
  const {
    currentBook,
    isPlaying,
    isBuffering,
    currentTime,
    duration,
    activeChapter,
    ambienceSound,
    togglePlay,
    skip,
    seek,
  } = usePlayer();

  if (!currentBook) return null;

  const progressPct =
    duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <div
      style={
        isPipWindow
          ? {
              height: "100%",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              padding: "12px 14px",
              background: "#0d0e12",
              color: "#f4f4f6",
              fontFamily: "system-ui, -apple-system, sans-serif",
              boxSizing: "border-box",
            }
          : undefined
      }
      className={
        isPipWindow
          ? ""
          : "fixed bottom-24 right-5 z-50 w-80 rounded-2xl st-surface border st-border shadow-2xl p-3.5 space-y-2.5"
      }
    >
      <div
        style={
          isPipWindow
            ? { display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }
            : undefined
        }
        className={isPipWindow ? "" : "flex items-center gap-2.5 min-w-0"}
      >
        {currentBook.coverUrl && (
          <img
            src={currentBook.coverUrl}
            alt={currentBook.title}
            style={
              isPipWindow
                ? {
                    width: "44px",
                    height: "44px",
                    borderRadius: "8px",
                    objectFit: "cover",
                    flexShrink: 0,
                  }
                : undefined
            }
            className={isPipWindow ? "" : "w-11 h-11 rounded-lg object-cover shrink-0"}
          />
        )}
        <div
          style={isPipWindow ? { flex: 1, minWidth: 0 } : undefined}
          className={isPipWindow ? "" : "flex-1 min-w-0"}
        >
          <div
            style={
              isPipWindow
                ? {
                    fontSize: "13px",
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }
                : undefined
            }
            className={isPipWindow ? "" : "text-xs font-bold st-ink truncate"}
          >
            {currentBook.title}
          </div>
          <div
            style={
              isPipWindow
                ? {
                    fontSize: "11px",
                    color: "#9ca3af",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }
                : undefined
            }
            className={isPipWindow ? "" : "text-[11px] st-muted truncate"}
          >
            {activeChapter?.title || currentBook.authors}
            {ambienceSound !== "off" ? ` · ${ambienceSound}` : ""}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Kapat / Normal Görünüm"
          style={
            isPipWindow
              ? {
                  background: "rgba(255,255,255,0.08)",
                  border: "none",
                  color: "#d1d5db",
                  borderRadius: "9999px",
                  width: "26px",
                  height: "26px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  flexShrink: 0,
                }
              : undefined
          }
          className={
            isPipWindow
              ? ""
              : "p-1.5 rounded-full st-surface-alt st-muted hover:text-[#FF5500] cursor-pointer shrink-0"
          }
        >
          {isPipWindow ? <Maximize2 size={13} /> : <X className="w-3.5 h-3.5" />}
        </button>
      </div>

      {/* Progress */}
      <div
        style={
          isPipWindow
            ? { display: "flex", flexDirection: "column", gap: "4px" }
            : undefined
        }
        className={isPipWindow ? "" : "space-y-1"}
      >
        <input
          type="range"
          min={0}
          max={duration || 100}
          step={1}
          value={Math.min(currentTime, duration || 100)}
          onChange={(e) => seek(parseFloat(e.target.value))}
          style={
            isPipWindow
              ? {
                  width: "100%",
                  accentColor: "#FF5500",
                  height: "4px",
                  cursor: "pointer",
                }
              : undefined
          }
          className={isPipWindow ? "" : "w-full audio-slider"}
        />
        <div
          style={
            isPipWindow
              ? {
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: "10px",
                  color: "#9ca3af",
                  fontVariantNumeric: "tabular-nums",
                }
              : undefined
          }
          className={
            isPipWindow ? "" : "flex justify-between text-[10px] font-mono st-muted tabular-nums"
          }
        >
          <span>{formatTime(currentTime)}</span>
          <span>{progressPct.toFixed(0)}% · -{formatTime(Math.max(0, duration - currentTime))}</span>
        </div>
      </div>

      {/* Controls */}
      <div
        style={
          isPipWindow
            ? {
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "18px",
              }
            : undefined
        }
        className={isPipWindow ? "" : "flex items-center justify-center gap-5"}
      >
        <button
          type="button"
          onClick={() => skip(-15)}
          title="15 sn geri"
          style={
            isPipWindow
              ? {
                  background: "transparent",
                  border: "none",
                  color: "#e5e7eb",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: "3px",
                  fontSize: "11px",
                  fontWeight: 700,
                }
              : undefined
          }
          className={isPipWindow ? "" : "p-1.5 st-ink hover:text-[#FF5500] cursor-pointer flex items-center gap-1 text-xs font-bold"}
        >
          <RotateCcw size={16} />
          <span>15</span>
        </button>

        <button
          type="button"
          onClick={togglePlay}
          style={
            isPipWindow
              ? {
                  width: "38px",
                  height: "38px",
                  borderRadius: "9999px",
                  border: "none",
                  background: "#FF5500",
                  color: "#fff",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                }
              : undefined
          }
          className={
            isPipWindow
              ? ""
              : "w-9 h-9 rounded-full st-accent-bg text-white flex items-center justify-center shadow-md cursor-pointer"
          }
        >
          {isBuffering ? (
            <Loader2 size={16} className="animate-spin" />
          ) : isPlaying ? (
            <Pause size={16} />
          ) : (
            <Play size={16} />
          )}
        </button>

        <button
          type="button"
          onClick={() => skip(15)}
          title="15 sn ileri"
          style={
            isPipWindow
              ? {
                  background: "transparent",
                  border: "none",
                  color: "#e5e7eb",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: "3px",
                  fontSize: "11px",
                  fontWeight: 700,
                }
              : undefined
          }
          className={isPipWindow ? "" : "p-1.5 st-ink hover:text-[#FF5500] cursor-pointer flex items-center gap-1 text-xs font-bold"}
        >
          <span>15</span>
          <RotateCw size={16} />
        </button>
      </div>
    </div>
  );
}

export function useFloatingMiniPlayer() {
  const { isElectronApp, toggleElectronMini } = usePlayer();
  const [pipWindow, setPipWindow] = useState<Window | null>(null);
  const [fallbackOpen, setFallbackOpen] = useState(false);

  const closePip = () => {
    if (pipWindow && !pipWindow.closed) {
      pipWindow.close();
    }
    setPipWindow(null);
    setFallbackOpen(false);
  };

  const openOrToggleMini = async () => {
    if (isElectronApp) {
      await toggleElectronMini();
      return;
    }

    if (pipWindow && !pipWindow.closed) {
      pipWindow.close();
      setPipWindow(null);
      return;
    }

    const docPip = (
      window as unknown as { documentPictureInPicture?: DocumentPictureInPictureApi }
    ).documentPictureInPicture;

    if (docPip?.requestWindow) {
      try {
        const win = await docPip.requestWindow({ width: 380, height: 168 });
        win.document.body.style.margin = "0";
        win.document.body.style.background = "#0d0e12";
        win.document.title = "Storytel Mini Player";
        win.addEventListener("pagehide", () => {
          setPipWindow(null);
        });
        setPipWindow(win);
        return;
      } catch {
        // Fallback to in-app floating mini card
      }
    }

    setFallbackOpen((prev) => !prev);
  };

  useEffect(() => {
    return () => {
      if (pipWindow && !pipWindow.closed) {
        pipWindow.close();
      }
    };
  }, [pipWindow]);

  const portalElement =
    pipWindow && !pipWindow.closed
      ? createPortal(
          <MiniPlayerContent onClose={closePip} isPipWindow />,
          pipWindow.document.body,
        )
      : fallbackOpen
        ? <MiniPlayerContent onClose={() => setFallbackOpen(false)} />
        : null;

  return {
    isMiniOpen: Boolean((pipWindow && !pipWindow.closed) || fallbackOpen),
    openOrToggleMini,
    portalElement,
  };
}
