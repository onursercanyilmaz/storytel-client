import crypto from "crypto";
import fs from "fs";
import path from "path";
import { DATA_DIR, ensureDataDirs } from "./paths";
import { getActiveProfile, getProfileDir } from "./profiles";
import type {
  BookHighlight,
  BookNote,
  CustomCollection,
  HighlightColor,
  ListeningStats,
  VocabEntry,
} from "./storytel/types";

interface LibraryMetaData {
  favorites: string[];
  collections: CustomCollection[];
}

function getScopedMetaPath(profileId?: string): string {
  const pid = profileId || getActiveProfile().id;
  const dir = getProfileDir(pid);
  const p = path.join(dir, "library-meta.json");
  if (pid === "p-main" && !fs.existsSync(p)) {
    const legacy = path.join(DATA_DIR, "library-meta.json");
    if (fs.existsSync(legacy)) {
      try {
        fs.copyFileSync(legacy, p);
      } catch {}
    }
  }
  return p;
}

function getScopedStatsPath(profileId?: string): string {
  const pid = profileId || getActiveProfile().id;
  const dir = getProfileDir(pid);
  const p = path.join(dir, "listening-stats.json");
  if (pid === "p-main" && !fs.existsSync(p)) {
    const legacy = path.join(DATA_DIR, "listening-stats.json");
    if (fs.existsSync(legacy)) {
      try {
        fs.copyFileSync(legacy, p);
      } catch {}
    }
  }
  return p;
}

function getScopedVocabPath(profileId?: string): string {
  const pid = profileId || getActiveProfile().id;
  const dir = getProfileDir(pid);
  const p = path.join(dir, "vocabulary.json");
  if (pid === "p-main" && !fs.existsSync(p)) {
    const legacy = path.join(DATA_DIR, "vocabulary.json");
    if (fs.existsSync(legacy)) {
      try {
        fs.copyFileSync(legacy, p);
      } catch {}
    }
  }
  return p;
}

function getScopedPositionsPath(profileId?: string): string {
  const pid = profileId || getActiveProfile().id;
  const dir = getProfileDir(pid);
  return path.join(dir, "playback-positions.json");
}

function getScopedHighlightsPath(profileId?: string): string {
  const pid = profileId || getActiveProfile().id;
  const dir = getProfileDir(pid);
  return path.join(dir, "highlights.json");
}

function getScopedNotesPath(profileId?: string): string {
  const pid = profileId || getActiveProfile().id;
  const dir = getProfileDir(pid);
  return path.join(dir, "notes.json");
}

function readJson<T>(filePath: string, fallback: T): T {
  ensureDataDirs();
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJson<T>(filePath: string, data: T): void {
  ensureDataDirs();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

// --- Favorites & Custom Collections ---

export function getLibraryMeta(profileId?: string): LibraryMetaData {
  const p = getScopedMetaPath(profileId);
  const data = readJson<LibraryMetaData>(p, {
    favorites: [],
    collections: [],
  });
  return {
    favorites: Array.isArray(data.favorites) ? data.favorites : [],
    collections: Array.isArray(data.collections) ? data.collections : [],
  };
}

export function toggleFavorite(
  bookId: string,
  profileId?: string,
): { isFavorite: boolean; favorites: string[] } {
  const p = getScopedMetaPath(profileId);
  const meta = getLibraryMeta(profileId);
  const exists = meta.favorites.includes(bookId);
  if (exists) {
    meta.favorites = meta.favorites.filter((id) => id !== bookId);
  } else {
    meta.favorites.unshift(bookId);
  }
  writeJson(p, meta);
  return { isFavorite: !exists, favorites: meta.favorites };
}

export function createCollection(
  name: string,
  color = "#ff5a1f",
  icon = "folder",
  profileId?: string,
): CustomCollection {
  const p = getScopedMetaPath(profileId);
  const meta = getLibraryMeta(profileId);
  const collection: CustomCollection = {
    id: crypto.randomUUID(),
    name: name.trim(),
    color,
    icon,
    bookIds: [],
    createdAt: new Date().toISOString(),
  };
  meta.collections.push(collection);
  writeJson(p, meta);
  return collection;
}

export function syncRemoteCollections(
  remoteLists: Array<{ id: string; name: string; bookIds: string[] }>,
  profileId?: string,
): CustomCollection[] {
  if (!remoteLists || remoteLists.length === 0) {
    return getLibraryMeta(profileId).collections;
  }
  const p = getScopedMetaPath(profileId);
  const meta = getLibraryMeta(profileId);
  let changed = false;

  for (const remote of remoteLists) {
    const cleanName = remote.name.trim();
    if (!cleanName) continue;
    let target = meta.collections.find(
      (c) =>
        c.id === `storytel:${remote.id}` ||
        c.name.toLowerCase() === cleanName.toLowerCase(),
    );
    if (!target) {
      target = {
        id: `storytel:${remote.id}`,
        name: cleanName,
        color: "#ff5a1f",
        icon: "folder",
        bookIds: Array.from(new Set(remote.bookIds)),
        createdAt: new Date().toISOString(),
      };
      meta.collections.push(target);
      changed = true;
    } else {
      const merged = new Set([...target.bookIds, ...remote.bookIds]);
      if (merged.size !== target.bookIds.length) {
        target.bookIds = Array.from(merged);
        changed = true;
      }
    }
  }

  if (changed) {
    writeJson(p, meta);
  }
  return meta.collections;
}

export function updateCollection(
  id: string,
  patch: {
    name?: string;
    color?: string;
    icon?: string;
    addBookId?: string;
    addBookIds?: string[];
    removeBookId?: string;
    toggleBookId?: string;
  },
  profileId?: string,
): CustomCollection | null {
  const p = getScopedMetaPath(profileId);
  const meta = getLibraryMeta(profileId);
  const col = meta.collections.find((c) => c.id === id);
  if (!col) return null;

  if (typeof patch.name === "string" && patch.name.trim()) {
    col.name = patch.name.trim();
  }
  if (typeof patch.color === "string" && patch.color.trim()) {
    col.color = patch.color.trim();
  }
  if (typeof patch.icon === "string" && patch.icon.trim()) {
    col.icon = patch.icon.trim();
  }
  if (patch.addBookId && !col.bookIds.includes(patch.addBookId)) {
    col.bookIds.unshift(patch.addBookId);
  }
  if (Array.isArray(patch.addBookIds)) {
    for (const bid of patch.addBookIds) {
      if (bid && !col.bookIds.includes(bid)) {
        col.bookIds.unshift(bid);
      }
    }
  }
  if (patch.removeBookId) {
    col.bookIds = col.bookIds.filter((b) => b !== patch.removeBookId);
  }
  if (patch.toggleBookId) {
    if (col.bookIds.includes(patch.toggleBookId)) {
      col.bookIds = col.bookIds.filter((b) => b !== patch.toggleBookId);
    } else {
      col.bookIds.unshift(patch.toggleBookId);
    }
  }

  writeJson(p, meta);
  return col;
}

export function deleteCollection(id: string, profileId?: string): boolean {
  const p = getScopedMetaPath(profileId);
  const meta = getLibraryMeta(profileId);
  const before = meta.collections.length;
  meta.collections = meta.collections.filter((c) => c.id !== id);
  if (meta.collections.length === before) return false;
  writeJson(p, meta);
  return true;
}

// --- Listening Stats ---

export function getListeningStats(profileId?: string): ListeningStats {
  const p = getScopedStatsPath(profileId);
  const data = readJson<ListeningStats>(p, {
    totalSeconds: 0,
    dailySeconds: {},
    recentBooks: [],
  });
  return {
    totalSeconds: Number(data.totalSeconds || 0),
    dailySeconds: data.dailySeconds || {},
    recentBooks: Array.isArray(data.recentBooks) ? data.recentBooks : [],
  };
}

export function recordListeningProgress(
  input: {
    seconds: number;
    book?: {
      id: string;
      title: string;
      authors: string;
      coverUrl: string;
      positionMs: number;
      durationMs: number;
    };
  },
  profileId?: string,
): ListeningStats {
  const p = getScopedStatsPath(profileId);
  const stats = getListeningStats(profileId);
  const sec = Math.max(0, Math.min(300, Math.round(input.seconds)));
  if (sec > 0) {
    const today = new Date().toISOString().slice(0, 10);
    stats.totalSeconds += sec;
    stats.dailySeconds[today] = (stats.dailySeconds[today] || 0) + sec;
  }

  if (input.book) {
    stats.recentBooks = [
      {
        ...input.book,
        lastPlayedAt: new Date().toISOString(),
      },
      ...stats.recentBooks.filter((b) => b.id !== input.book!.id),
    ].slice(0, 20);

    // Also persist position in profile-scoped positions store
    saveProfilePosition(
      input.book.id,
      input.book.positionMs,
      input.book.durationMs,
      profileId,
    );
  }

  writeJson(p, stats);
  return stats;
}

// --- Profile Playback Positions (Resume) ---

export interface StoredPosition {
  positionMs: number;
  durationMs?: number;
  updatedAt: string;
}

export function getAllProfilePositions(
  profileId?: string,
): Record<string, StoredPosition> {
  const p = getScopedPositionsPath(profileId);
  return readJson<Record<string, StoredPosition>>(p, {});
}

export function getProfilePosition(
  bookId: string,
  profileId?: string,
): StoredPosition | null {
  const dict = getAllProfilePositions(profileId);
  return dict[bookId] || null;
}

export function saveProfilePosition(
  bookId: string,
  positionMs: number,
  durationMs?: number,
  profileId?: string,
): void {
  const p = getScopedPositionsPath(profileId);
  const dict = getAllProfilePositions(profileId);
  dict[bookId] = {
    positionMs: Math.max(0, Math.round(positionMs)),
    durationMs: durationMs ? Math.round(durationMs) : undefined,
    updatedAt: new Date().toISOString(),
  };
  writeJson(p, dict);
}

// --- Vocabulary Builder ---

export function getVocabulary(profileId?: string): VocabEntry[] {
  const p = getScopedVocabPath(profileId);
  const list = readJson<VocabEntry[]>(p, []);
  return Array.isArray(list) ? list : [];
}

export function addVocabEntry(
  input: {
    word: string;
    meaning: string;
    phonetic?: string;
    context?: string;
    bookId?: string;
    bookTitle?: string;
  },
  profileId?: string,
): VocabEntry {
  const p = getScopedVocabPath(profileId);
  const list = getVocabulary(profileId);
  const normalized = input.word.trim();
  const existing = list.find(
    (v) => v.word.toLowerCase() === normalized.toLowerCase(),
  );
  if (existing) {
    if (input.meaning.trim()) existing.meaning = input.meaning.trim();
    if (input.context?.trim()) existing.context = input.context.trim();
    if (input.phonetic?.trim()) existing.phonetic = input.phonetic.trim();
    writeJson(p, list);
    return existing;
  }

  const entry: VocabEntry = {
    id: crypto.randomUUID(),
    word: normalized,
    meaning: input.meaning.trim(),
    phonetic: input.phonetic?.trim() || undefined,
    context: input.context?.trim() || undefined,
    bookId: input.bookId,
    bookTitle: input.bookTitle,
    mastered: false,
    createdAt: new Date().toISOString(),
  };
  list.unshift(entry);
  writeJson(p, list);
  return entry;
}

export function updateVocabEntry(
  id: string,
  patch: {
    word?: string;
    meaning?: string;
    context?: string;
    mastered?: boolean;
    srsInterval?: number;
    srsEase?: number;
    srsReps?: number;
    nextReviewAt?: string;
  },
  profileId?: string,
): VocabEntry | null {
  const p = getScopedVocabPath(profileId);
  const list = getVocabulary(profileId);
  const item = list.find((v) => v.id === id);
  if (!item) return null;

  if (typeof patch.word === "string" && patch.word.trim()) {
    item.word = patch.word.trim();
  }
  if (typeof patch.meaning === "string") {
    item.meaning = patch.meaning.trim();
  }
  if (typeof patch.context === "string") {
    item.context = patch.context.trim();
  }
  if (typeof patch.mastered === "boolean") {
    item.mastered = patch.mastered;
  }
  if (typeof patch.srsInterval === "number") {
    item.srsInterval = patch.srsInterval;
  }
  if (typeof patch.srsEase === "number") {
    item.srsEase = patch.srsEase;
  }
  if (typeof patch.srsReps === "number") {
    item.srsReps = patch.srsReps;
  }
  if (typeof patch.nextReviewAt === "string") {
    item.nextReviewAt = patch.nextReviewAt;
  }

  writeJson(p, list);
  return item;
}

export function deleteVocabEntry(id: string, profileId?: string): boolean {
  const p = getScopedVocabPath(profileId);
  const list = getVocabulary(profileId);
  const next = list.filter((v) => v.id !== id);
  if (next.length === list.length) return false;
  writeJson(p, next);
  return true;
}

export function updateListeningGoals(
  goals: { dailyGoalMinutes?: number; yearlyBookGoal?: number },
  profileId?: string,
): ListeningStats {
  const p = getScopedStatsPath(profileId);
  const stats = getListeningStats(profileId);
  if (typeof goals.dailyGoalMinutes === "number" && goals.dailyGoalMinutes >= 5) {
    stats.dailyGoalMinutes = Math.min(600, Math.round(goals.dailyGoalMinutes));
  }
  if (typeof goals.yearlyBookGoal === "number" && goals.yearlyBookGoal >= 1) {
    stats.yearlyBookGoal = Math.min(500, Math.round(goals.yearlyBookGoal));
  }
  writeJson(p, stats);
  return stats;
}

// --- E-Book Highlights & Margin Notes ---

export function getHighlights(bookId?: string, profileId?: string): BookHighlight[] {
  const p = getScopedHighlightsPath(profileId);
  const list = readJson<BookHighlight[]>(p, []);
  const arr = Array.isArray(list) ? list : [];
  return bookId ? arr.filter((h) => h.bookId === bookId) : arr;
}

export function addHighlight(
  input: {
    bookId: string;
    bookTitle?: string;
    chapterIndex: number;
    chapterTitle?: string;
    text: string;
    note?: string;
    color?: HighlightColor;
  },
  profileId?: string,
): BookHighlight {
  const p = getScopedHighlightsPath(profileId);
  const list = getHighlights(undefined, profileId);
  const entry: BookHighlight = {
    id: crypto.randomUUID(),
    bookId: input.bookId,
    bookTitle: input.bookTitle,
    chapterIndex: input.chapterIndex,
    chapterTitle: input.chapterTitle,
    text: input.text.trim(),
    note: input.note?.trim() || undefined,
    color: input.color || "yellow",
    createdAt: new Date().toISOString(),
  };
  list.unshift(entry);
  writeJson(p, list);
  return entry;
}

export function deleteHighlight(id: string, profileId?: string): boolean {
  const p = getScopedHighlightsPath(profileId);
  const list = getHighlights(undefined, profileId);
  const next = list.filter((h) => h.id !== id);
  if (next.length === list.length) return false;
  writeJson(p, next);
  return true;
}

// --- Per-Book Notes (with optional audiobook timestamp) ---

export function getBookNotes(bookId?: string, profileId?: string): BookNote[] {
  const p = getScopedNotesPath(profileId);
  const list = readJson<BookNote[]>(p, []);
  const arr = Array.isArray(list) ? list : [];
  return bookId ? arr.filter((n) => n.bookId === bookId) : arr;
}

export function addBookNote(
  input: {
    bookId: string;
    bookTitle?: string;
    content: string;
    positionSec?: number;
    chapterTitle?: string;
  },
  profileId?: string,
): BookNote {
  const p = getScopedNotesPath(profileId);
  const list = getBookNotes(undefined, profileId);
  const now = new Date().toISOString();
  const entry: BookNote = {
    id: crypto.randomUUID(),
    bookId: input.bookId,
    bookTitle: input.bookTitle,
    content: input.content.trim(),
    positionSec:
      typeof input.positionSec === "number" && Number.isFinite(input.positionSec) && input.positionSec >= 0
        ? Math.floor(input.positionSec)
        : undefined,
    chapterTitle: input.chapterTitle?.trim() || undefined,
    createdAt: now,
    updatedAt: now,
  };
  list.unshift(entry);
  writeJson(p, list);
  return entry;
}

export function updateBookNote(
  id: string,
  content: string,
  profileId?: string,
): BookNote | null {
  const p = getScopedNotesPath(profileId);
  const list = getBookNotes(undefined, profileId);
  const idx = list.findIndex((n) => n.id === id);
  if (idx < 0) return null;
  list[idx] = {
    ...list[idx],
    content: content.trim(),
    updatedAt: new Date().toISOString(),
  };
  writeJson(p, list);
  return list[idx];
}

export function deleteBookNote(id: string, profileId?: string): boolean {
  const p = getScopedNotesPath(profileId);
  const list = getBookNotes(undefined, profileId);
  const next = list.filter((n) => n.id !== id);
  if (next.length === list.length) return false;
  writeJson(p, next);
  return true;
}
