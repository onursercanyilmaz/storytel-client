"use client";

import React, { useEffect, useState } from "react";
import {
  Check,
  Clock,
  Download,
  Edit3,
  Loader2,
  Plus,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import type { BookNote } from "@/lib/storytel/types";
import { formatTime } from "@/lib/format";
import { usePlayer } from "./PlayerContext";
import { usePreferences } from "./PreferencesContext";

interface BookNotesPanelProps {
  bookId: string;
  bookTitle: string;
  onJumpToTime?: (seconds: number) => void;
  onClose?: () => void;
  isDrawer?: boolean;
}

export default function BookNotesPanel({
  bookId,
  bookTitle,
  onJumpToTime,
  onClose,
  isDrawer = false,
}: BookNotesPanelProps) {
  const { lang } = usePreferences();
  const { currentBook, currentTime, activeChapter, seek } = usePlayer();
  const isCurrentPlayingBook = currentBook?.id === bookId;

  const [notes, setNotes] = useState<BookNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [content, setContent] = useState("");
  const [includeTimestamp, setIncludeTimestamp] = useState(isCurrentPlayingBook);
  const [saving, setSaving] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");

  useEffect(() => {
    setIncludeTimestamp(isCurrentPlayingBook);
  }, [isCurrentPlayingBook]);

  const load = async () => {
    try {
      const res = await fetch(`/api/notes?bookId=${encodeURIComponent(bookId)}`, {
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        setNotes(Array.isArray(data.notes) ? data.notes : []);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLoading(true);
    void load();
    const onReload = (e: Event) => {
      const ce = e as CustomEvent<{ bookId?: string }>;
      if (!ce.detail?.bookId || ce.detail.bookId === bookId) {
        void load();
      }
    };
    window.addEventListener("notes-updated", onReload);
    window.addEventListener("profile-switched", onReload);
    return () => {
      window.removeEventListener("notes-updated", onReload);
      window.removeEventListener("profile-switched", onReload);
    };
  }, [bookId]);

  const notifyUpdated = () => {
    window.dispatchEvent(new CustomEvent("notes-updated", { detail: { bookId } }));
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = content.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      const payload: {
        bookId: string;
        bookTitle: string;
        content: string;
        positionSec?: number;
        chapterTitle?: string;
      } = {
        bookId,
        bookTitle,
        content: trimmed,
      };
      if (includeTimestamp && isCurrentPlayingBook) {
        payload.positionSec = Math.floor(currentTime || 0);
        if (activeChapter?.title) payload.chapterTitle = activeChapter.title;
      }

      const res = await fetch("/api/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.note) {
          setNotes((prev) => [data.note, ...prev]);
        } else {
          await load();
        }
        setContent("");
        notifyUpdated();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSaveEdit = async (id: string) => {
    const trimmed = editingContent.trim();
    if (!trimmed) return;
    const res = await fetch("/api/notes", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, content: trimmed }),
    });
    if (res.ok) {
      const data = await res.json();
      setNotes((prev) =>
        prev.map((n) => (n.id === id ? data.note || { ...n, content: trimmed } : n)),
      );
      setEditingId(null);
      setEditingContent("");
      notifyUpdated();
    }
  };

  const handleDelete = async (id: string) => {
    const res = await fetch(`/api/notes?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (res.ok) {
      setNotes((prev) => prev.filter((n) => n.id !== id));
      notifyUpdated();
    }
  };

  const handleExportMd = () => {
    const lines = [
      `# ${bookTitle} — ${lang === "tr" ? "Notlarım" : "My Notes"}`,
      "",
      ...notes.map((n) => {
        const ts =
          typeof n.positionSec === "number" ? `[${formatTime(n.positionSec)}] ` : "";
        const ch = n.chapterTitle ? `_(${n.chapterTitle})_ ` : "";
        return `- ${ts}${ch}${n.content}`;
      }),
    ];
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${bookTitle.replace(/[^a-zA-Z0-9ğüşöçıİĞÜŞÖÇ _-]/g, "_")}-notlar.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleTimestampClick = (sec: number) => {
    if (onJumpToTime) {
      onJumpToTime(sec);
    } else if (isCurrentPlayingBook) {
      seek(sec);
    }
  };

  return (
    <div
      className={
        isDrawer
          ? "w-96 max-w-[calc(100vw-2rem)] rounded-3xl st-surface border st-border shadow-2xl p-5 max-h-[65vh] flex flex-col"
          : "space-y-4"
      }
    >
      {isDrawer && (
        <div className="flex items-center justify-between mb-3 pb-2.5 border-b st-border shrink-0">
          <div className="flex items-center gap-2">
            <StickyNote className="w-4 h-4 text-[#FF5500]" />
            <h3 className="text-sm font-bold st-ink">
              {lang === "tr" ? "Kitap Notları" : "Book Notes"} ({notes.length})
            </h3>
          </div>
          <div className="flex items-center gap-1.5">
            {notes.length > 0 && (
              <button
                type="button"
                onClick={handleExportMd}
                className="p-1.5 rounded-full st-surface-alt st-muted hover:text-[#FF5500] cursor-pointer"
                title={lang === "tr" ? "Markdown olarak indir" : "Export Markdown"}
              >
                <Download className="w-3.5 h-3.5" />
              </button>
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="st-muted hover:text-[#FF5500] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Add Note Form */}
      <form onSubmit={handleAdd} className="space-y-2.5 shrink-0">
        <textarea
          rows={2}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder={
            lang === "tr"
              ? "Bu kitap hakkında notunu yaz..."
              : "Write a note about this book..."
          }
          className="w-full px-3.5 py-2.5 rounded-2xl st-bg border st-border text-xs st-ink resize-none focus:outline-none focus:border-[#FF5500]"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          {isCurrentPlayingBook ? (
            <label className="flex items-center gap-1.5 text-[11px] st-muted cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeTimestamp}
                onChange={(e) => setIncludeTimestamp(e.target.checked)}
                className="accent-[#FF5500] rounded"
              />
              <Clock className="w-3 h-3 text-[#FF5500]" />
              <span>
                {lang === "tr"
                  ? `Zaman damgası ekle (${formatTime(currentTime)})`
                  : `Add timestamp (${formatTime(currentTime)})`}
              </span>
            </label>
          ) : (
            <span className="text-[11px] st-muted">
              {lang === "tr"
                ? "Bu kitaba özel kaydedilir"
                : "Saved specifically for this book"}
            </span>
          )}

          <div className="flex items-center gap-2 ml-auto">
            {!isDrawer && notes.length > 0 && (
              <button
                type="button"
                onClick={handleExportMd}
                className="px-3 py-1.5 rounded-full st-surface-alt text-[11px] font-semibold st-ink hover:text-[#FF5500] flex items-center gap-1 cursor-pointer"
              >
                <Download className="w-3 h-3" />
                <span>.md</span>
              </button>
            )}
            <button
              type="submit"
              disabled={saving || !content.trim()}
              className="px-3.5 py-1.5 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              <span>{lang === "tr" ? "Notu Kaydet" : "Save Note"}</span>
            </button>
          </div>
        </div>
      </form>

      {/* Notes List */}
      <div className={isDrawer ? "overflow-y-auto space-y-2 pr-1 mt-3" : "space-y-2.5"}>
        {loading ? (
          <div className="py-8 flex justify-center">
            <Loader2 className="w-5 h-5 text-[#FF5500] animate-spin" />
          </div>
        ) : notes.length === 0 ? (
          <p className="text-xs st-muted text-center py-6">
            {lang === "tr"
              ? "Bu kitap için henüz not eklemedin."
              : "No notes added for this book yet."}
          </p>
        ) : (
          notes.map((n) => (
            <div
              key={n.id}
              className="p-3 rounded-2xl st-bg border st-border space-y-1.5"
            >
              {editingId === n.id ? (
                <div className="space-y-2">
                  <textarea
                    rows={2}
                    value={editingContent}
                    onChange={(e) => setEditingContent(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl st-surface border st-border text-xs st-ink resize-none focus:outline-none focus:border-[#FF5500]"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(null);
                        setEditingContent("");
                      }}
                      className="px-2.5 py-1 rounded-full st-surface-alt text-[11px] st-muted cursor-pointer"
                    >
                      {lang === "tr" ? "İptal" : "Cancel"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSaveEdit(n.id)}
                      className="px-2.5 py-1 rounded-full st-accent-bg text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                    >
                      <Check className="w-3 h-3" />
                      <span>{lang === "tr" ? "Kaydet" : "Save"}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="text-xs st-ink whitespace-pre-wrap leading-relaxed">
                    {n.content}
                  </p>
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      {typeof n.positionSec === "number" && (
                        <button
                          type="button"
                          onClick={() => handleTimestampClick(n.positionSec!)}
                          className="px-2 py-0.5 rounded-full st-accent-soft text-[#FF5500] text-[10px] font-mono font-bold flex items-center gap-1 hover:opacity-80 cursor-pointer"
                          title={lang === "tr" ? "Bu saniyeye git" : "Jump to timestamp"}
                        >
                          <Clock className="w-2.5 h-2.5" />
                          <span>{formatTime(n.positionSec)}</span>
                        </button>
                      )}
                      {n.chapterTitle && (
                        <span className="text-[10px] st-muted truncate max-w-[160px]">
                          {n.chapterTitle}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(n.id);
                          setEditingContent(n.content);
                        }}
                        className="p-1 st-muted hover:text-[#FF5500] cursor-pointer"
                        title={lang === "tr" ? "Düzenle" : "Edit"}
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(n.id)}
                        className="p-1 st-muted hover:text-red-500 cursor-pointer"
                        title={lang === "tr" ? "Sil" : "Delete"}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
