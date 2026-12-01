export type BookStatus = "will_consume" | "consuming" | "consumed";

export interface BookshelfBook {
  id: string; // consumableId
  abookId: string | null;
  ebookId?: string | null;
  title: string;
  authors: string;
  narrators: string;
  coverUrl: string;
  category: string;
  language: string;
  languageName: string;
  status: BookStatus;
  durationMs: number;
  positionMs: number;
  progress: number; // 0..100
  stateUpdateTime?: string;
  positionUpdatedTime?: string;
  hasEbook: boolean;
  // Local enrichments
  isFavorite?: boolean;
  collectionIds?: string[];
  isDownloaded?: boolean;
  isEpubDownloaded?: boolean;
  downloadedBytes?: number;
  audioBytes?: number | null;
  ebookBytes?: number | null;
}

export interface SearchResultBook {
  id: string;
  title: string;
  authors: string;
  narrators: string;
  coverUrl: string;
  category: string;
  durationMs: number;
  description: string;
  hasAbook: boolean;
  hasEbook: boolean;
  language: string;
  languageName: string;
  onBookshelf?: boolean;
  recommendationReason?: string;
}

export interface BookChapter {
  index: number;
  title: string;
  startMs: number;
  durationMs: number;
}

export interface BookBookmark {
  id: string;
  positionMs: number;
  note: string;
  createdAt?: string;
}

export interface BookDetailResponse {
  id: string;
  abookId: string | null;
  ebookId?: string | null;
  hasAbook?: boolean;
  hasEbook?: boolean;
  audioBytes?: number | null;
  ebookBytes?: number | null;
  title: string;
  authors: string;
  narrators: string;
  coverUrl: string;
  category: string;
  language: string;
  languageName: string;
  description: string;
  durationMs: number;
  positionMs: number;
  chapters: BookChapter[];
  bookmarks: BookBookmark[];
  isDownloaded: boolean;
  downloadedBytes?: number;
}

export interface CustomCollection {
  id: string;
  name: string;
  color: string;
  icon: string;
  bookIds: string[];
  createdAt: string;
}

export type DownloadFormat = "mp3" | "epub";
export type DownloadDestination = "local" | "gdrive";

export type DownloadQueueStatus =
  | "queued"
  | "downloading"
  | "paused"
  | "completed"
  | "skipped"
  | "error"
  | "cancelled";

export interface DownloadEntry {
  bookId: string;
  format: DownloadFormat;
  title: string;
  fileName: string;
  filePath?: string;
  bytes: number;
  downloadedAt: string;
}

export interface ActiveDownload {
  id: string;
  bookId: string;
  format: DownloadFormat;
  title: string;
  percentage: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBps?: number;
  status: DownloadQueueStatus;
  destination?: DownloadDestination;
  driveFileId?: string;
  error?: string;
  addedAt?: string;
}

export interface ListeningStats {
  totalSeconds: number;
  dailySeconds: Record<string, number>; // YYYY-MM-DD -> seconds
  dailyGoalMinutes?: number;
  yearlyBookGoal?: number;
  recentBooks: {
    id: string;
    title: string;
    authors: string;
    coverUrl: string;
    lastPlayedAt: string;
    positionMs: number;
    durationMs: number;
  }[];
}

export interface VocabEntry {
  id: string;
  word: string;
  meaning: string;
  phonetic?: string;
  context?: string;
  bookId?: string;
  bookTitle?: string;
  mastered: boolean;
  createdAt: string;
  srsInterval?: number; // days
  srsEase?: number; // SM-2 ease factor (default 2.5)
  srsReps?: number;
  nextReviewAt?: string; // ISO date
}

export type HighlightColor = "yellow" | "green" | "pink" | "blue";

export interface BookHighlight {
  id: string;
  bookId: string;
  bookTitle?: string;
  chapterIndex: number;
  chapterTitle?: string;
  text: string;
  note?: string;
  color: HighlightColor;
  createdAt: string;
}

export interface BookNote {
  id: string;
  bookId: string;
  bookTitle?: string;
  content: string;
  positionSec?: number;
  chapterTitle?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LocalAudiobook {
  id: string;
  title: string;
  authors: string;
  fileName: string;
  filePath: string;
  bytes: number;
  format: "mp3" | "m4b" | "m4a";
  addedAt: string;
}
