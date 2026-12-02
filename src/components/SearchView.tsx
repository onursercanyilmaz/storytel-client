"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  Check,
  CheckSquare,
  FolderPlus,
  Headphones,
  Loader2,
  Play,
  Plus,
  RotateCw,
  Sparkles,
} from "lucide-react";
import type {
  BookshelfBook,
  CustomCollection,
  SearchResultBook,
} from "@/lib/storytel/types";
import { formatDurationMs, getLanguageLabel } from "@/lib/format";
import { usePlayer } from "./PlayerContext";
import { usePreferences } from "./PreferencesContext";
import { useProfiles } from "./ProfileContext";
import { CollectionIcon } from "./CollectionIcon";

interface SearchViewProps {
  query: string;
  searchNonce: number;
  categoryMode?: boolean;
  shelfBookIds: Set<string>;
  shelfBooks?: BookshelfBook[];
  collections?: CustomCollection[];
  onToggleCollection?: (collectionId: string, bookId: string) => Promise<void>;
  onCreateCollection?: (name: string) => Promise<void>;
  onBulkAddToLibrary?: (bookIds: string[], collectionId?: string) => Promise<void>;
  onSearchQuery?: (q: string, isCategory?: boolean) => void;
  onAddToShelf: (bookId: string) => Promise<void>;
  onOpenDetail: (bookId: string) => void;
  onOpenReadListen: (book: BookshelfBook) => void;
}

function searchBookToShelfBook(book: SearchResultBook): BookshelfBook {
  return {
    id: book.id,
    abookId: book.hasAbook ? book.id : null,
    ebookId: book.hasEbook ? book.id : null,
    title: book.title,
    authors: book.authors,
    narrators: book.narrators,
    coverUrl: book.coverUrl,
    category: book.category,
    language: book.language,
    languageName: book.languageName,
    status: "will_consume",
    durationMs: book.durationMs,
    positionMs: 0,
    progress: 0,
    hasEbook: book.hasEbook,
  };
}

export default function SearchView({
  query,
  searchNonce,
  categoryMode = false,
  shelfBookIds,
  shelfBooks,
  collections = [],
  onToggleCollection,
  onCreateCollection,
  onBulkAddToLibrary,
  onSearchQuery,
  onAddToShelf,
  onOpenDetail,
  onOpenReadListen,
}: SearchViewProps) {
  const { playBook } = usePlayer();
  const { t, lang } = usePreferences();
  const { activeProfile } = useProfiles();

  const [results, setResults] = useState<SearchResultBook[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [newColOpen, setNewColOpen] = useState(false);
  const [newColName, setNewColName] = useState("");
  const [creatingCol, setCreatingCol] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [bulkAdding, setBulkAdding] = useState(false);
  const [bulkTargetColId, setBulkTargetColId] = useState<string>("");
  const [detailFormats, setDetailFormats] = useState<
    Record<
      string,
      {
        hasAbook: boolean;
        hasEbook: boolean;
        abookId?: string | null;
        ebookId?: string | null;
      }
    >
  >({});

  // Recommendations state
  const [recommendations, setRecommendations] = useState<SearchResultBook[]>([]);
  const [recChips, setRecChips] = useState<
    { label: string; query: string; type: "author" | "category" }[]
  >([]);
  const [recsLoading, setRecsLoading] = useState(false);
  const [refreshingRecs, setRefreshingRecs] = useState(false);

  const fetchRecommendations = useCallback(async (force = false) => {
    if (force) setRefreshingRecs(true);
    else setRecsLoading(true);
    try {
      const res = await fetch(
        `/api/recommendations${force ? "?refresh=true" : ""}`,
      );
      if (res.ok) {
        const data = await res.json();
        setRecommendations(data.recommendations || []);
        setRecChips(data.chips || []);
      }
    } catch {
      // ignore
    } finally {
      setRecsLoading(false);
      setRefreshingRecs(false);
    }
  }, []);

  useEffect(() => {
    if (!hasSearched && recommendations.length === 0) {
      void fetchRecommendations();
    }
  }, [hasSearched, recommendations.length, fetchRecommendations]);

  const [langFilter, setLangFilter] = useState<string>("all");
  const [formatFilter, setFormatFilter] = useState<
    "all" | "abook" | "ebook" | "both"
  >("all");
  const [durationFilter, setDurationFilter] = useState<
    "all" | "short" | "medium" | "long"
  >("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<
    "relevant" | "duration_asc" | "duration_desc"
  >("relevant");

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setHasSearched(false);
      setResults([]);
      setNextPageToken(null);
      return;
    }
    let active = true;
    setLoading(true);
    setHasSearched(true);
    setLangFilter("all");
    setFormatFilter("all");
    setDurationFilter("all");
    setCategoryFilter("all");

    fetch(
      `/api/search?q=${encodeURIComponent(trimmed)}${categoryMode ? "&category=1" : ""}`,
    )
      .then((res) => res.json())
      .then((data) => {
        if (!active) return;
        const items: SearchResultBook[] = Array.isArray(data.results)
          ? data.results
          : [];
        setResults(items);
        setNextPageToken(
          typeof data.nextPageToken === "string" ? data.nextPageToken : null,
        );
        setSelectedId(items[0]?.id ?? null);
      })
      .catch(() => {
        if (!active) return;
        setResults([]);
        setNextPageToken(null);
        setSelectedId(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [query, searchNonce, categoryMode]);

  const languageCounts = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const r of results) {
      if (!r.language) continue;
      const cur = counts.get(r.language);
      if (cur) cur.count++;
      else
        counts.set(r.language, {
          label: getLanguageLabel(r.language, r.languageName),
          count: 1,
        });
    }
    return Array.from(counts.entries()).sort((a, b) => b[1].count - a[1].count);
  }, [results]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of results) {
      const cat = r.category?.trim();
      if (!cat) continue;
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [results]);

  const filtered = useMemo(() => {
    const list = results.filter((r) => {
      if (langFilter !== "all" && r.language !== langFilter) return false;
      if (categoryFilter !== "all" && (r.category?.trim() || "") !== categoryFilter) {
        return false;
      }
      if (formatFilter === "abook" && !r.hasAbook) return false;
      if (formatFilter === "ebook" && !r.hasEbook) return false;
      if (formatFilter === "both" && !(r.hasAbook && r.hasEbook)) return false;
      if (durationFilter !== "all" && r.durationMs > 0) {
        const hours = r.durationMs / 3600000;
        if (durationFilter === "short" && hours >= 5) return false;
        if (durationFilter === "medium" && (hours < 5 || hours > 15))
          return false;
        if (durationFilter === "long" && hours <= 15) return false;
      }
      if (activeProfile?.isKid) {
        const cat = (r.category || "").toLowerCase();
        const sensitive = ["korku", "gerilim", "erotik", "cinayet", "suç", "horror", "thriller"];
        if (sensitive.some((s) => cat.includes(s))) return false;
      }
      return true;
    });

    if (sortBy === "duration_asc") {
      return [...list].sort((a, b) => a.durationMs - b.durationMs);
    }
    if (sortBy === "duration_desc") {
      return [...list].sort((a, b) => b.durationMs - a.durationMs);
    }
    return list;
  }, [results, langFilter, categoryFilter, formatFilter, durationFilter, sortBy, activeProfile?.isKid]);

  const selectedBook = useMemo(
    () => filtered.find((b) => b.id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId],
  );

  useEffect(() => {
    if (!selectedBook) return;
    const id = selectedBook.id;
    if (detailFormats[id]) return;
    let active = true;
    fetch(`/api/books/${encodeURIComponent(id)}?quick=1`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!active || !d) return;
        setDetailFormats((prev) => ({
          ...prev,
          [id]: {
            hasAbook: Boolean(d.hasAbook),
            hasEbook: Boolean(d.hasEbook),
            abookId: d.abookId ?? null,
            ebookId: d.ebookId ?? null,
          },
        }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [selectedBook, detailFormats]);

  return (
    <div className="space-y-5">
      {activeProfile?.isKid && (
        <div className="p-3.5 sm:p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-between gap-3 text-emerald-500">
          <div className="flex items-center gap-2.5">
            <span className="text-2xl">👦</span>
            <div>
              <div className="text-xs sm:text-sm font-bold text-emerald-400 flex items-center gap-1.5">
                <span>Çocuk Modu Aktif ({activeProfile.name})</span>
                <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-extrabold">
                  🛡️ Güvenli Arama
                </span>
              </div>
              <div className="text-[11px] text-emerald-500/80 mt-0.5">
                Korku, gerilim ve yetişkin içerikleri gizlenir; masallar, eğitici ve çocuk kitapları önceliklendirilir.
              </div>
            </div>
          </div>
        </div>
      )}

      {loading ? (
        <div className="py-24 flex flex-col items-center gap-3 st-muted">
          <Loader2 className="w-7 h-7 text-[#FF5500] animate-spin" />
          <span className="text-sm">{t("search.searching")}</span>
        </div>
      ) : !hasSearched ? (
        <div className="space-y-8">
          {/* Header Banner */}
          <div className="p-6 md:p-8 rounded-3xl st-surface border st-border relative overflow-hidden bg-gradient-to-r from-orange-500/10 via-transparent to-rose-500/10">
            <div className="max-w-2xl space-y-2">
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold st-accent-soft text-[#FF5500]">
                <Sparkles className="w-3.5 h-3.5" />
                {t("search.recommendedTitle")}
              </div>
              <h2 className="text-xl md:text-2xl font-bold st-ink">
                {t("search.emptyTitle")}
              </h2>
              <p className="text-sm st-muted leading-relaxed">
                {t("search.emptyDesc")}
              </p>
            </div>

            {/* Quick Chips extracted from shelf */}
            {recChips.length > 0 && (
              <div className="mt-5 pt-5 border-t st-border space-y-2.5">
                <div className="text-xs font-semibold st-muted flex items-center justify-between">
                  <span>{t("search.quickChips")}</span>
                  <button
                    type="button"
                    onClick={() => void fetchRecommendations(true)}
                    disabled={refreshingRecs}
                    className="flex items-center gap-1 text-[11px] text-[#FF5500] hover:underline cursor-pointer disabled:opacity-50"
                  >
                    <RotateCw
                      className={`w-3 h-3 ${refreshingRecs ? "animate-spin" : ""}`}
                    />
                    {t("search.refreshRecs")}
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {recChips.map((chip, idx) => (
                    <button
                      key={`${chip.type}-${chip.label}-${idx}`}
                      type="button"
                      onClick={() => onSearchQuery?.(chip.query)}
                      className="px-3.5 py-1.5 rounded-full st-bg border st-border text-xs font-medium st-ink hover:border-[#FF5500] hover:text-[#FF5500] flex items-center gap-1.5 transition cursor-pointer group"
                    >
                      <span className="text-[#FF5500] font-bold">
                        {chip.type === "author" ? "👤" : "🏷️"}
                      </span>
                      <span>{chip.label}</span>
                      <span className="opacity-0 group-hover:opacity-100 transition text-[10px] text-muted">
                        →
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Quick Category Browse Strip */}
            <div className="pt-2 space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider st-muted">
                {lang === "tr" ? "Kategorilere Göre Keşfet" : "Browse by Category"}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  "Roman",
                  "Bilim Kurgu",
                  "Fantastik",
                  "Polisiye",
                  "Gerilim",
                  "Tarih",
                  "Ekonomi & İş",
                  "İş Kitapları",
                  "Girişimcilik",
                  "Programming",
                  "Teknoloji",
                  "Yapay Zeka",
                  "Kişisel Gelişim",
                  "Psikoloji",
                  "Felsefe",
                  "Biyografi",
                  "Klasikler",
                  "Öykü",
                  "Bilim",
                  "Finans",
                  "Pazarlama",
                  "Sosyoloji",
                  "Sanat",
                  "Çocuk",
                ].map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => onSearchQuery?.(cat, true)}
                    className="px-3 py-1.5 rounded-full st-bg border st-border text-xs font-medium st-ink hover:border-[#FF5500] hover:text-[#FF5500] transition cursor-pointer"
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Recommendations Grid */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold st-ink flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-[#FF5500]" />
                  {t("search.recommendedTitle")}
                </h3>
                <p className="text-xs st-muted">
                  {t("search.recommendedDesc")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void fetchRecommendations(true)}
                disabled={refreshingRecs}
                className="px-3 py-1.5 rounded-full st-surface border st-border text-xs font-semibold st-ink hover:border-[#FF5500] flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                title="Yeni öneriler getir"
              >
                <RotateCw
                  className={`w-3.5 h-3.5 ${refreshingRecs ? "animate-spin" : ""}`}
                />
                <span className="hidden sm:inline">
                  {t("search.refreshRecs")}
                </span>
              </button>
            </div>

            {recsLoading ? (
              <div className="py-20 flex flex-col items-center gap-3 st-muted">
                <Loader2 className="w-7 h-7 text-[#FF5500] animate-spin" />
                <span className="text-sm">
                  Kitaplığına benzer öneriler hazırlanıyor...
                </span>
              </div>
            ) : recommendations.length === 0 ? (
              <div className="py-16 text-center text-sm st-muted">
                {t("search.noResults")}
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
                {recommendations.map((book) => {
                  const onShelf = shelfBookIds.has(book.id);
                  const isAdding = addingId === book.id;
                  return (
                    <div
                      key={book.id}
                      className="group flex flex-col rounded-2xl st-surface border st-border overflow-hidden hover:border-[#FF5500]/50 transition-all shadow-sm hover:shadow-md cursor-pointer"
                      onClick={() => onOpenDetail(book.id)}
                    >
                      {/* Cover with Format Badges */}
                      <div className="relative aspect-square overflow-hidden bg-zinc-900">
                        {book.coverUrl ? (
                          <img
                            src={book.coverUrl}
                            alt={book.title}
                            className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                            loading="lazy"
                          />
                        ) : (
                          <div className="w-full h-full st-surface-alt flex items-center justify-center text-xs st-muted">
                            Kapak Yok
                          </div>
                        )}

                        {/* Format badges */}
                        <div className="absolute top-2 left-2 flex items-center gap-1">
                          {book.hasAbook && (
                            <span
                              className="w-6 h-6 rounded-full bg-black/75 backdrop-blur-sm text-white flex items-center justify-center text-[10px] shadow"
                              title="Sesli Kitap"
                            >
                              <Headphones className="w-3 h-3 text-[#FF5500]" />
                            </span>
                          )}
                          {book.hasEbook && (
                            <span
                              className="w-6 h-6 rounded-full bg-black/75 backdrop-blur-sm text-white flex items-center justify-center text-[10px] shadow"
                              title="E-Kitap (EPUB)"
                            >
                              <BookOpen className="w-3 h-3 text-emerald-400" />
                            </span>
                          )}
                        </div>

                        {/* Duration pill */}
                        {book.durationMs > 0 && (
                          <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded-full bg-black/80 backdrop-blur-sm text-[10px] font-medium text-white shadow">
                            {formatDurationMs(book.durationMs)}
                          </span>
                        )}
                      </div>

                      {/* Content */}
                      <div className="p-3 flex-1 flex flex-col justify-between space-y-2">
                        <div className="space-y-1">
                          {book.recommendationReason && (
                            <div
                              className="text-[10px] font-semibold text-[#FF5500] line-clamp-1"
                              title={book.recommendationReason}
                            >
                              ✨ {book.recommendationReason}
                            </div>
                          )}
                          <h4 className="text-xs font-bold st-ink line-clamp-2 leading-snug group-hover:text-[#FF5500] transition">
                            {book.title}
                          </h4>
                          <p className="text-[11px] st-muted line-clamp-1">
                            {book.authors || "Bilinmeyen Yazar"}
                          </p>
                        </div>

                        {/* Actions */}
                        <div
                          className="pt-2 border-t st-border flex items-center gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            disabled={onShelf || isAdding}
                            onClick={async () => {
                              setAddingId(book.id);
                              await onAddToShelf(book.id);
                              setAddingId(null);
                            }}
                            className={`flex-1 py-1.5 px-2 rounded-xl text-[11px] font-bold flex items-center justify-center gap-1 transition cursor-pointer ${
                              onShelf
                                ? "bg-emerald-500/15 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                                : "st-accent-soft border border-[#FF5500]/30 text-[#FF5500] hover:bg-[#FF5500] hover:text-white"
                            }`}
                          >
                            {isAdding ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : onShelf ? (
                              <>
                                <Check className="w-3 h-3" />
                                <span>{t("search.onShelf")}</span>
                              </>
                            ) : (
                              <>
                                <Plus className="w-3 h-3" />
                                <span>{t("search.add")}</span>
                              </>
                            )}
                          </button>

                          {book.hasAbook && (
                            <button
                              type="button"
                              onClick={() =>
                                playBook(searchBookToShelfBook(book), 0)
                              }
                              className="p-1.5 rounded-xl st-surface-alt border st-border st-ink hover:text-[#FF5500] hover:border-[#FF5500] transition cursor-pointer shrink-0"
                              title={t("search.listen")}
                            >
                              <Play className="w-3 h-3 fill-current" />
                            </button>
                          )}

                          {book.hasEbook && onOpenReadListen && (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenReadListen(searchBookToShelfBook(book))
                              }
                              className="p-1.5 rounded-xl st-surface-alt border st-border st-ink hover:text-emerald-500 hover:border-emerald-500 transition cursor-pointer shrink-0"
                              title="Oku & Dinle"
                            >
                              <BookOpen className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : results.length === 0 ? (
        <div className="py-20 text-center text-sm st-muted">
          {t("search.noResults")}
        </div>
      ) : (
        /* Pro 3-Column Desktop Layout (Left Filter Rail | Center List | Right Preview Pane) */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Filter Rail */}
          <aside className="lg:col-span-2 space-y-6">
            <div>
              <h3 className="text-[11px] font-bold uppercase tracking-wider st-muted mb-2.5">
                {lang === "tr" ? "DİL" : "LANGUAGE"}
              </h3>
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => setLangFilter("all")}
                  className={`w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center justify-between transition cursor-pointer ${
                    langFilter === "all"
                      ? "st-accent-soft border border-[#FF5500]/40 st-ink"
                      : "st-muted hover:st-ink hover:bg-white/5"
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span
                      className={`w-3.5 h-3.5 rounded flex items-center justify-center ${
                        langFilter === "all"
                          ? "bg-[#FF5500] text-white"
                          : "border st-border"
                      }`}
                    >
                      {langFilter === "all" && <Check className="w-2.5 h-2.5" />}
                    </span>
                    {lang === "tr" ? "Tümü" : "All"}
                  </span>
                  <span className="px-1.5 py-0.5 rounded-full st-surface-alt text-[10px]">
                    {results.length}
                  </span>
                </button>

                {languageCounts.map(([code, info]) => {
                  const active = langFilter === code;
                  return (
                    <button
                      key={code}
                      type="button"
                      onClick={() => setLangFilter(code)}
                      className={`w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center justify-between transition cursor-pointer ${
                        active
                          ? "st-accent-soft border border-[#FF5500]/40 st-ink"
                          : "st-muted hover:st-ink hover:bg-white/5"
                      }`}
                    >
                      <span className="flex items-center gap-2 truncate">
                        <span
                          className={`w-3.5 h-3.5 rounded flex items-center justify-center shrink-0 ${
                            active
                              ? "bg-[#FF5500] text-white"
                              : "border st-border"
                          }`}
                        >
                          {active && <Check className="w-2.5 h-2.5" />}
                        </span>
                        <span className="truncate">{info.label}</span>
                      </span>
                      <span className="px-1.5 py-0.5 rounded-full st-surface-alt text-[10px]">
                        {info.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <h3 className="text-[11px] font-bold uppercase tracking-wider st-muted mb-2.5">
                {lang === "tr" ? "FORMAT" : "FORMAT"}
              </h3>
              <div className="space-y-1">
                {(
                  [
                    { id: "all", label: lang === "tr" ? "Tümü" : "All" },
                    { id: "abook", label: lang === "tr" ? "Sesli Kitap" : "Audiobook" },
                    { id: "ebook", label: lang === "tr" ? "E-Kitap" : "E-book" },
                    { id: "both", label: lang === "tr" ? "Oku & Dinle" : "Read & Listen" },
                  ] as const
                ).map((opt) => {
                  const active = formatFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFormatFilter(opt.id)}
                      className={`w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-2 transition cursor-pointer ${
                        active
                          ? "st-accent-soft border border-[#FF5500]/40 st-ink"
                          : "st-muted hover:st-ink hover:bg-white/5"
                      }`}
                    >
                      <span
                        className={`w-3.5 h-3.5 rounded flex items-center justify-center ${
                          active
                            ? "bg-[#FF5500] text-white"
                            : "border st-border"
                        }`}
                      >
                        {active && <Check className="w-2.5 h-2.5" />}
                      </span>
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <h3 className="text-[11px] font-bold uppercase tracking-wider st-muted mb-2.5">
                {lang === "tr" ? "SÜRE" : "LENGTH"}
              </h3>
              <div className="space-y-1">
                {(
                  [
                    { id: "all", label: t("search.allDurations") },
                    { id: "short", label: "< 5 h" },
                    { id: "medium", label: "5–15 h" },
                    { id: "long", label: "> 15 h" },
                  ] as const
                ).map((opt) => {
                  const active = durationFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setDurationFilter(opt.id)}
                      className={`w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-2 transition cursor-pointer ${
                        active
                          ? "st-accent-soft border border-[#FF5500]/40 st-ink"
                          : "st-muted hover:st-ink hover:bg-white/5"
                      }`}
                    >
                      <span
                        className={`w-3.5 h-3.5 rounded flex items-center justify-center ${
                          active
                            ? "bg-[#FF5500] text-white"
                            : "border st-border"
                        }`}
                      >
                        {active && <Check className="w-2.5 h-2.5" />}
                      </span>
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {categoryCounts.length > 0 && (
              <div>
                <div className="text-[11px] font-bold uppercase tracking-wider st-muted mb-2.5">
                  {lang === "tr" ? "KATEGORİ" : "CATEGORY"}
                </div>
                <div className="space-y-1 max-h-52 overflow-y-auto pr-1">
                  <button
                    type="button"
                    onClick={() => setCategoryFilter("all")}
                    className={`w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center justify-between transition cursor-pointer ${
                      categoryFilter === "all"
                        ? "st-accent-soft border border-[#FF5500]/40 st-ink"
                        : "st-muted hover:st-ink hover:bg-white/5"
                    }`}
                  >
                    <span>{lang === "tr" ? "Tümü" : "All"}</span>
                    <span>{results.length}</span>
                  </button>
                  {categoryCounts.map(([cat, count]) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategoryFilter(cat)}
                      className={`w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center justify-between transition cursor-pointer ${
                        categoryFilter === cat
                          ? "st-accent-soft border border-[#FF5500]/40 st-ink"
                          : "st-muted hover:st-ink hover:bg-white/5"
                      }`}
                    >
                      <span className="truncate text-left">{cat}</span>
                      <span className="shrink-0 ml-2">{count}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </aside>

          {/* Center Results List */}
          <div className="lg:col-span-6 space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-xs st-muted pb-1">
              <span>
                {filtered.length} {t("search.booksCount")}
              </span>
              <div className="flex items-center gap-2">
                {onBulkAddToLibrary && filtered.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectMode((v) => !v);
                      setCheckedIds(new Set());
                    }}
                    className={`px-2.5 py-1 rounded-lg border text-xs font-semibold flex items-center gap-1 cursor-pointer transition ${
                      selectMode
                        ? "st-accent-soft border-[#FF5500] text-[#FF5500]"
                        : "st-surface st-border st-ink hover:border-[#FF5500]/50"
                    }`}
                  >
                    <CheckSquare className="w-3.5 h-3.5" />
                    <span>{selectMode ? (lang === "tr" ? "Kapat" : "Done") : (lang === "tr" ? "Seç" : "Select")}</span>
                  </button>
                )}
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as any)}
                  className="px-2.5 py-1 rounded-lg st-surface border st-border text-xs st-ink focus:outline-none focus:border-[#FF5500]"
                >
                  <option value="relevant">
                    {lang === "tr" ? "En Alakalı" : "Most relevant"}
                  </option>
                  <option value="duration_asc">
                    {lang === "tr" ? "Süre (Artan)" : "Shortest first"}
                  </option>
                  <option value="duration_desc">
                    {lang === "tr" ? "Süre (Azalan)" : "Longest first"}
                  </option>
                </select>
              </div>
            </div>

            {selectMode && onBulkAddToLibrary && (
              <div className="p-3 rounded-2xl st-surface border border-[#FF5500]/40 space-y-2.5 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-bold st-ink">
                    {checkedIds.size} {lang === "tr" ? "kitap seçildi" : "selected"}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (checkedIds.size === filtered.length) {
                        setCheckedIds(new Set());
                      } else {
                        setCheckedIds(new Set(filtered.map((b) => b.id)));
                      }
                    }}
                    className="text-[#FF5500] font-semibold hover:underline cursor-pointer"
                  >
                    {checkedIds.size === filtered.length
                      ? lang === "tr"
                        ? "Seçimi Temizle"
                        : "Clear"
                      : lang === "tr"
                        ? "Tümünü Seç"
                        : "Select All"}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {collections.length > 0 && (
                    <select
                      value={bulkTargetColId}
                      onChange={(e) => setBulkTargetColId(e.target.value)}
                      className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded-xl st-surface-alt border st-border text-xs st-ink outline-none focus:border-[#FF5500]"
                    >
                      <option value="">
                        {lang === "tr" ? "Sadece Ana Kitaplık" : "Main Library Only"}
                      </option>
                      {collections.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  )}

                  <button
                    type="button"
                    disabled={checkedIds.size === 0 || bulkAdding}
                    onClick={async () => {
                      if (checkedIds.size === 0 || bulkAdding) return;
                      setBulkAdding(true);
                      try {
                        await onBulkAddToLibrary(
                          Array.from(checkedIds),
                          bulkTargetColId || undefined,
                        );
                        setSelectMode(false);
                        setCheckedIds(new Set());
                      } finally {
                        setBulkAdding(false);
                      }
                    }}
                    className="px-3.5 py-1.5 rounded-full st-accent-bg text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                  >
                    {bulkAdding ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Plus className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {lang === "tr" ? "Seçilenleri Ekle" : "Add Selected"}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {filtered.map((book) => {
              const isSelected = selectedBook?.id === book.id;
              const isChecked = checkedIds.has(book.id);
              const onShelf = shelfBookIds.has(book.id);
              return (
                <div
                  key={book.id}
                  onClick={() => {
                    if (selectMode) {
                      setCheckedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(book.id)) next.delete(book.id);
                        else next.add(book.id);
                        return next;
                      });
                    } else {
                      setSelectedId(book.id);
                    }
                  }}
                  className={`p-3 rounded-2xl border flex items-center gap-3.5 transition cursor-pointer ${
                    selectMode && isChecked
                      ? "st-accent-soft border-[#FF5500]"
                      : isSelected
                        ? "st-accent-soft border-[#FF5500]/50"
                        : "st-surface st-border hover:border-[#FF5500]/30"
                  }`}
                >
                  {selectMode && (
                    <span
                      className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${
                        isChecked
                          ? "bg-[#FF5500] border-[#FF5500] text-white"
                          : "st-surface-alt st-border"
                      }`}
                    >
                      {isChecked && <Check className="w-3.5 h-3.5" />}
                    </span>
                  )}
                  {book.coverUrl ? (
                    <img
                      src={book.coverUrl}
                      alt={book.title}
                      className="w-14 h-14 rounded-xl object-cover shrink-0 st-cover-shadow"
                    />
                  ) : (
                    <div className="w-14 h-14 rounded-xl st-surface-alt shrink-0" />
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                      {book.hasAbook && (
                        <span className="px-1.5 py-0.5 rounded bg-[#FF5500]/15 text-[#FF5500] font-bold tracking-wide">
                          AUDIOBOOK
                        </span>
                      )}
                      {book.hasEbook && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-500 font-bold tracking-wide">
                          EBOOK
                        </span>
                      )}
                      {book.language && (
                        <span className="px-1.5 py-0.5 rounded st-surface-alt st-ink font-semibold uppercase">
                          {book.language}
                        </span>
                      )}
                      {book.durationMs > 0 && (
                        <span className="st-muted">
                          {formatDurationMs(book.durationMs)}
                        </span>
                      )}
                      {book.category && (
                        <span className="st-muted truncate">
                          · {book.category}
                        </span>
                      )}
                    </div>

                    <div
                      className={`text-sm font-bold truncate mt-1 ${
                        isSelected ? "text-[#FF5500]" : "st-ink"
                      }`}
                    >
                      {book.title}
                    </div>
                    <div className="text-xs st-muted truncate">
                      {book.authors}
                      {book.narrators ? ` · ${book.narrators}` : ""}
                    </div>
                  </div>

                  <div
                    className="flex items-center gap-2 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {onShelf ? (
                      <span
                        className="w-8 h-8 rounded-full bg-emerald-500/15 text-emerald-500 flex items-center justify-center"
                        title={t("search.onShelf")}
                      >
                        <Check className="w-4 h-4" />
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={addingId === book.id}
                        onClick={async () => {
                          setAddingId(book.id);
                          await onAddToShelf(book.id);
                          setAddingId(null);
                        }}
                        className="w-8 h-8 rounded-full st-surface-alt border st-border hover:border-[#FF5500] st-ink flex items-center justify-center transition cursor-pointer"
                        title={t("detail.addShelf")}
                      >
                        {addingId === book.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Plus className="w-4 h-4" />
                        )}
                      </button>
                    )}

                    {book.hasEbook && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenReadListen(searchBookToShelfBook(book))
                        }
                        className="px-3 py-1.5 rounded-full bg-emerald-500/15 hover:bg-emerald-500 text-emerald-500 hover:text-white text-xs font-bold flex items-center gap-1 transition cursor-pointer"
                        title={
                          book.hasAbook
                            ? lang === "tr"
                              ? "Oku & Dinle"
                              : "Read & Listen"
                            : lang === "tr"
                              ? "E-Kitabı Oku"
                              : "Read E-book"
                        }
                      >
                        <BookOpen className="w-3 h-3" />
                        {lang === "tr" ? "Oku" : "Read"}
                      </button>
                    )}

                    {book.hasAbook && (
                      <button
                        type="button"
                        onClick={() =>
                          playBook({
                            id: book.id,
                            title: book.title,
                            authors: book.authors,
                            narrators: book.narrators,
                            coverUrl: book.coverUrl,
                            durationMs: book.durationMs,
                          })
                        }
                        className={`px-3.5 py-1.5 rounded-full text-xs font-bold flex items-center gap-1 transition cursor-pointer ${
                          isSelected
                            ? "st-accent-bg text-white shadow-md shadow-[#FF5500]/25"
                            : "st-surface-alt border st-border st-ink hover:border-[#FF5500]"
                        }`}
                      >
                        <Play className="w-3 h-3 fill-current" />
                        {t("search.listen")}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {nextPageToken && (
              <div className="pt-2 flex justify-center">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={async () => {
                    if (!nextPageToken || loadingMore) return;
                    setLoadingMore(true);
                    try {
                      const res = await fetch(
                        `/api/search?q=${encodeURIComponent(query.trim())}&pageToken=${encodeURIComponent(nextPageToken)}`,
                      );
                      if (res.ok) {
                        const data = await res.json();
                        const more: SearchResultBook[] = Array.isArray(data.results)
                          ? data.results
                          : [];
                        setResults((prev) => {
                          const seen = new Set(prev.map((x) => x.id));
                          return [...prev, ...more.filter((x) => !seen.has(x.id))];
                        });
                        setNextPageToken(
                          typeof data.nextPageToken === "string"
                            ? data.nextPageToken
                            : null,
                        );
                      }
                    } finally {
                      setLoadingMore(false);
                    }
                  }}
                  className="px-6 py-2.5 rounded-full st-surface border st-border hover:border-[#FF5500] text-xs font-bold st-ink flex items-center gap-2 transition cursor-pointer disabled:opacity-50"
                >
                  {loadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#FF5500]" />}
                  <span>
                    {loadingMore
                      ? lang === "tr"
                        ? "Yükleniyor..."
                        : "Loading..."
                      : lang === "tr"
                        ? "Daha Fazla Göster"
                        : "Load More"}
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* Right Preview Pane */}
          {selectedBook && (() => {
            const enriched = detailFormats[selectedBook.id];
            const hasAbook = enriched?.hasAbook ?? selectedBook.hasAbook;
            const hasEbook = enriched?.hasEbook ?? selectedBook.hasEbook;
            const toShelfBook = (): BookshelfBook => ({
              ...searchBookToShelfBook(selectedBook),
              abookId: enriched?.abookId ?? (hasAbook ? selectedBook.id : null),
              ebookId: enriched?.ebookId ?? (hasEbook ? selectedBook.id : null),
              hasEbook,
            });
            return (
            <aside className="lg:col-span-4 st-surface border st-border rounded-3xl p-6 sticky top-20 space-y-5">
              <div className="flex flex-col items-center text-center">
                {selectedBook.coverUrl ? (
                  <img
                    src={selectedBook.coverUrl}
                    alt={selectedBook.title}
                    className="w-44 h-44 rounded-2xl object-cover st-cover-shadow mb-4"
                  />
                ) : (
                  <div className="w-44 h-44 rounded-2xl st-surface-alt mb-4" />
                )}
                <h3 className="text-lg font-bold st-ink leading-snug">
                  {selectedBook.title}
                </h3>
                <p className="text-sm st-muted mt-0.5">{selectedBook.authors}</p>
              </div>

              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2.5">
                  {hasAbook ? (
                    <button
                      type="button"
                      onClick={() =>
                        playBook({
                          id: selectedBook.id,
                          title: selectedBook.title,
                          authors: selectedBook.authors,
                          narrators: selectedBook.narrators,
                          coverUrl: selectedBook.coverUrl,
                          durationMs: selectedBook.durationMs,
                        })
                      }
                      className="py-2.5 px-4 rounded-xl st-accent-bg text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-md shadow-[#FF5500]/25 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      {t("search.listen")}
                    </button>
                  ) : hasEbook ? (
                    <button
                      type="button"
                      onClick={() => onOpenReadListen(toShelfBook())}
                      className="py-2.5 px-4 rounded-xl st-accent-bg text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-md shadow-[#FF5500]/25 cursor-pointer"
                    >
                      <BookOpen className="w-3.5 h-3.5" />
                      {lang === "tr" ? "E-Kitabı Oku" : "Read E-book"}
                    </button>
                  ) : null}

                  {shelfBookIds.has(selectedBook.id) ? (
                    <button
                      type="button"
                      onClick={() => onOpenDetail(selectedBook.id)}
                      className="py-2.5 px-4 rounded-xl bg-emerald-500/15 text-emerald-500 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" />
                      {t("search.onShelf")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={addingId === selectedBook.id}
                      onClick={async () => {
                        setAddingId(selectedBook.id);
                        await onAddToShelf(selectedBook.id);
                        setAddingId(null);
                      }}
                      className="py-2.5 px-4 rounded-xl st-surface-alt border st-border hover:border-[#FF5500] st-ink text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {t("detail.addShelf")}
                    </button>
                  )}
                </div>

                {hasAbook && hasEbook && (
                  <button
                    type="button"
                    onClick={() => onOpenReadListen(toShelfBook())}
                    className="w-full py-2.5 px-4 rounded-xl st-accent-soft border border-[#FF5500]/40 text-[#FF5500] hover:bg-[#FF5500] hover:text-white text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer"
                  >
                    <BookOpen className="w-3.5 h-3.5" />
                    {lang === "tr" ? "Oku & Dinle (Yan Yana)" : "Read & Listen (Split View)"}
                  </button>
                )}

                {onToggleCollection && (
                  <div className="pt-2 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wider st-muted flex items-center gap-1">
                        <FolderPlus className="w-3.5 h-3.5" />
                        {lang === "tr" ? "Kitaplıklarıma Ekle" : "Add to Library"}
                      </span>
                      {onCreateCollection && (
                        <button
                          type="button"
                          onClick={() => setNewColOpen((v) => !v)}
                          className="text-[11px] font-semibold text-[#FF5500] hover:underline cursor-pointer"
                        >
                          {newColOpen ? (lang === "tr" ? "Kapat" : "Close") : (lang === "tr" ? "+ Yeni Kitaplık" : "+ New")}
                        </button>
                      )}
                    </div>

                    {newColOpen && onCreateCollection && (
                      <form
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (!newColName.trim() || creatingCol) return;
                          setCreatingCol(true);
                          try {
                            await onCreateCollection(newColName.trim());
                            setNewColName("");
                            setNewColOpen(false);
                          } finally {
                            setCreatingCol(false);
                          }
                        }}
                        className="flex items-center gap-1.5"
                      >
                        <input
                          type="text"
                          value={newColName}
                          onChange={(e) => setNewColName(e.target.value)}
                          placeholder={lang === "tr" ? "Koleksiyon adı (örn. AI)" : "Collection name"}
                          className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg st-surface-alt border st-border text-xs st-ink outline-none focus:border-[#FF5500]"
                        />
                        <button
                          type="submit"
                          disabled={creatingCol || !newColName.trim()}
                          className="px-2.5 py-1.5 rounded-lg st-accent-bg text-white text-[11px] font-bold disabled:opacity-50 cursor-pointer"
                        >
                          {lang === "tr" ? "Ekle" : "Add"}
                        </button>
                      </form>
                    )}

                    {collections.length === 0 ? (
                      <p className="text-[11px] st-muted">
                        {lang === "tr"
                          ? "Henüz koleksiyon yok. Yukarıdan + Yeni ile oluşturabilirsiniz."
                          : "No collections yet."}
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {collections.map((col) => {
                          const isMember = col.bookIds.includes(selectedBook.id);
                          return (
                            <button
                              key={col.id}
                              type="button"
                              onClick={() =>
                                void onToggleCollection(col.id, selectedBook.id)
                              }
                              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border flex items-center gap-1 transition cursor-pointer ${
                                isMember
                                  ? "border-[#FF5500] st-accent-soft text-[#FF5500]"
                                  : "st-surface-alt st-border st-muted hover:st-ink"
                              }`}
                            >
                              {isMember ? (
                                <Check className="w-3 h-3" />
                              ) : (
                                <CollectionIcon
                                  icon={col.icon}
                                  color={col.color}
                                  className="w-3 h-3"
                                />
                              )}
                              <span>{col.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="divide-y st-border text-xs">
                {selectedBook.language && (
                  <div className="py-2.5 flex justify-between">
                    <span className="st-muted">
                      {lang === "tr" ? "Dil" : "Language"}
                    </span>
                    <span className="font-semibold st-ink">
                      {getLanguageLabel(
                        selectedBook.language,
                        selectedBook.languageName,
                      )}
                    </span>
                  </div>
                )}
                {selectedBook.durationMs > 0 && (
                  <div className="py-2.5 flex justify-between">
                    <span className="st-muted">
                      {lang === "tr" ? "Süre" : "Duration"}
                    </span>
                    <span className="font-semibold st-ink">
                      {formatDurationMs(selectedBook.durationMs)}
                    </span>
                  </div>
                )}
                {selectedBook.narrators && (
                  <div className="py-2.5 flex justify-between gap-4">
                    <span className="st-muted shrink-0">
                      {lang === "tr" ? "Seslendiren" : "Narrator"}
                    </span>
                    <span className="font-semibold st-ink text-right truncate">
                      {selectedBook.narrators}
                    </span>
                  </div>
                )}
                {selectedBook.category && (
                  <div className="py-2.5 flex justify-between items-center gap-2">
                    <span className="st-muted">
                      {lang === "tr" ? "Kategori" : "Category"}
                    </span>
                    <button
                      type="button"
                      onClick={() => onSearchQuery?.(selectedBook.category, true)}
                      className="font-semibold text-[#FF5500] hover:underline cursor-pointer text-right"
                      title={lang === "tr" ? "Bu kategoride ara" : "Search in this category"}
                    >
                      {selectedBook.category}
                    </button>
                  </div>
                )}
              </div>

              {selectedBook.description && (
                <div>
                  <div className="text-[11px] font-bold uppercase tracking-wider st-muted mb-1.5">
                    {lang === "tr" ? "AÇIKLAMA" : "DESCRIPTION"}
                  </div>
                  <p className="text-xs st-muted leading-relaxed line-clamp-6">
                    {selectedBook.description}
                  </p>
                </div>
              )}
            </aside>
            );
          })()}
        </div>
      )}
    </div>
  );
}
