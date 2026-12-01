import fs from "fs";
import path from "path";
import { DOWNLOADS_DIR, ensureDataDirs } from "./paths";
import type { StorytelClient } from "./storytel/client";
import type {
  ActiveDownload,
  DownloadEntry,
  DownloadFormat,
} from "./storytel/types";

const MAX_TITLE_LEN = 110;
const DEFAULT_CONCURRENCY = 2;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 5;

export interface BulkQueueBookInput {
  bookId: string;
  title: string;
  abookId?: string | null;
  ebookId?: string | null;
  hasEbook?: boolean;
}

export type BulkFormatChoice = "mp3" | "epub" | "both";

interface QueueItemInternal {
  state: ActiveDownload;
  abookId?: string | null;
  ebookId?: string | null;
  directUrl?: string;
  controller: AbortController | null;
  finalPath: string;
  partPath: string;
  pauseRequested?: boolean;
  cancelRequested?: boolean;
}

interface DownloadManagerState {
  items: Map<string, QueueItemInternal>;
  concurrency: number;
  runningCount: number;
  client: StorytelClient | null;
}

const globalForDownloads = globalThis as unknown as {
  __storytelDownloadManager?: DownloadManagerState;
};

function getManager(): DownloadManagerState {
  if (!globalForDownloads.__storytelDownloadManager) {
    globalForDownloads.__storytelDownloadManager = {
      items: new Map(),
      concurrency: DEFAULT_CONCURRENCY,
      runningCount: 0,
      client: null,
    };
  }
  return globalForDownloads.__storytelDownloadManager;
}

export function makeQueueId(bookId: string, format: DownloadFormat): string {
  return `${bookId}:${format}`;
}

export function isValidBookId(bookId: unknown): bookId is string {
  return typeof bookId === "string" && /^\d+$/.test(bookId);
}

function sanitizeTitle(title: string): string {
  return title
    .replace(/[<>:"/\\|?*#%\x00-\x1f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TITLE_LEN)
    .replace(/[. ]+$/, "");
}

function buildDownloadPath(
  bookId: string,
  title: string | undefined,
  format: DownloadFormat,
): string {
  ensureDataDirs();
  const safe = title ? sanitizeTitle(title) : "";
  const fileName = safe ? `${safe} [${bookId}].${format}` : `${bookId}.${format}`;
  return path.join(DOWNLOADS_DIR, fileName);
}

export function findDownloadedFile(
  bookId: string,
  format: DownloadFormat = "mp3",
): string | null {
  if (!isValidBookId(bookId)) return null;
  ensureDataDirs();
  const direct = path.join(DOWNLOADS_DIR, `${bookId}.${format}`);
  if (fs.existsSync(direct)) return direct;

  const suffix = ` [${bookId}].${format}`;
  const match = fs
    .readdirSync(DOWNLOADS_DIR)
    .find((name) => name.endsWith(suffix));
  return match ? path.join(DOWNLOADS_DIR, match) : null;
}

function findExistingPartFile(
  bookId: string,
  format: DownloadFormat,
  preferredPartPath: string,
): string | null {
  if (fs.existsSync(preferredPartPath)) return preferredPartPath;
  ensureDataDirs();
  const suffix = ` [${bookId}].${format}.part`;
  const directPart = path.join(DOWNLOADS_DIR, `${bookId}.${format}.part`);
  if (fs.existsSync(directPart)) return directPart;
  const match = fs
    .readdirSync(DOWNLOADS_DIR)
    .find((name) => name.endsWith(suffix));
  return match ? path.join(DOWNLOADS_DIR, match) : null;
}

function parseContentRangeTotal(header: string | null): number {
  if (!header) return 0;
  const match = header.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (!match) return 0;
  const parsed = parseInt(match[1], 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function listDownloads(): {
  files: DownloadEntry[];
  active: ActiveDownload[];
  queue: ActiveDownload[];
  concurrency: number;
  totalBytes: number;
  downloadsDir: string;
} {
  ensureDataDirs();
  const files: DownloadEntry[] = [];
  let totalBytes = 0;

  for (const name of fs.readdirSync(DOWNLOADS_DIR)) {
    const extMatch = name.match(/\.(mp3|epub)$/i);
    if (!extMatch) continue;
    const format = extMatch[1].toLowerCase() as DownloadFormat;
    const full = path.join(DOWNLOADS_DIR, name);
    try {
      const stat = fs.statSync(full);
      const idMatch =
        name.match(/\[(\d+)\]\.(?:mp3|epub)$/i) ||
        name.match(/^(\d+)\.(?:mp3|epub)$/i);
      if (!idMatch) continue;
      const bookId = idMatch[1];
      const title = name
        .replace(/\s*\[\d+\]\.(?:mp3|epub)$/i, "")
        .replace(/\.(?:mp3|epub)$/i, "");
      totalBytes += stat.size;
      files.push({
        bookId,
        format,
        title: title || `Kitap ${bookId}`,
        fileName: name,
        filePath: full,
        bytes: stat.size,
        downloadedAt: stat.mtime.toISOString(),
      });
    } catch {
      // ignore
    }
  }

  files.sort(
    (a, b) =>
      new Date(b.downloadedAt).getTime() - new Date(a.downloadedAt).getTime(),
  );

  const mgr = getManager();
  const queue = Array.from(mgr.items.values()).map((a) => ({ ...a.state }));
  const active = queue.filter(
    (q) => q.status === "downloading" || q.status === "queued" || q.status === "paused",
  );

  return {
    files,
    active,
    queue,
    concurrency: mgr.concurrency,
    totalBytes,
    downloadsDir: DOWNLOADS_DIR,
  };
}

export function getDownloadStatus(bookId: string): {
  downloaded: boolean;
  bytes?: number;
  epubDownloaded: boolean;
  epubBytes?: number;
  active?: ActiveDownload;
  epubActive?: ActiveDownload;
} {
  const mgr = getManager();
  const mp3Path = findDownloadedFile(bookId, "mp3");
  const epubPath = findDownloadedFile(bookId, "epub");

  let downloaded = false;
  let bytes: number | undefined;
  if (mp3Path) {
    downloaded = true;
    try {
      bytes = fs.statSync(mp3Path).size;
    } catch {
      // ignore
    }
  }

  let epubDownloaded = false;
  let epubBytes: number | undefined;
  if (epubPath) {
    epubDownloaded = true;
    try {
      epubBytes = fs.statSync(epubPath).size;
    } catch {
      // ignore
    }
  }

  const active = mgr.items.get(makeQueueId(bookId, "mp3"))?.state;
  const epubActive = mgr.items.get(makeQueueId(bookId, "epub"))?.state;

  return {
    downloaded,
    bytes,
    epubDownloaded,
    epubBytes,
    active: active ? { ...active } : undefined,
    epubActive: epubActive ? { ...epubActive } : undefined,
  };
}

async function resolveItemDownloadUrl(
  item: QueueItemInternal,
  client: StorytelClient | null,
): Promise<string> {
  if (item.directUrl) {
    return item.directUrl;
  }
  if (!client) {
    throw new Error("Oturum bulunamadı. Lütfen yeniden giriş yapın.");
  }
  if (item.state.format === "mp3") {
    return client.getAudioStreamUrl(item.state.bookId, item.abookId);
  }
  const raw = await client.getEbookDownloadUrl(item.state.bookId, item.ebookId);
  return raw.startsWith("/")
    ? new URL(raw, "https://www.storytel.com").toString()
    : raw;
}

async function runQueueItem(item: QueueItemInternal): Promise<void> {
  const mgr = getManager();
  const { bookId, format } = item.state;

  // Double-check local disk before touching the network
  const alreadyLocal = findDownloadedFile(bookId, format);
  if (alreadyLocal) {
    try {
      const stat = fs.statSync(alreadyLocal);
      item.state.downloadedBytes = stat.size;
      item.state.totalBytes = stat.size;
    } catch {
      // ignore
    }
    item.state.percentage = 100;
    item.state.speedBps = 0;
    item.state.status = "skipped";
    return;
  }

  const controller = new AbortController();
  item.controller = controller;
  item.pauseRequested = false;
  item.cancelRequested = false;
  item.state.status = "downloading";
  item.state.error = undefined;

  let writeStream: fs.WriteStream | null = null;
  try {
    const downloadUrl = await resolveItemDownloadUrl(item, mgr.client);

    // Check for existing .part file to resume from
    const existingPart = findExistingPartFile(bookId, format, item.partPath);
    if (existingPart && existingPart !== item.partPath) {
      try {
        fs.renameSync(existingPart, item.partPath);
      } catch {
        // ignore if rename fails
      }
    }

    let existingBytes = 0;
    if (fs.existsSync(item.partPath)) {
      try {
        existingBytes = fs.statSync(item.partPath).size;
      } catch {
        existingBytes = 0;
      }
    }

    const headers: Record<string, string> = {};
    if (existingBytes > 0) {
      headers["Range"] = `bytes=${existingBytes}-`;
    }

    let res = await fetch(downloadUrl, {
      headers,
      signal: controller.signal,
    });

    // If 416 Range Not Satisfiable, reset partial file and retry from 0
    if (res.status === 416 && existingBytes > 0) {
      existingBytes = 0;
      try {
        if (fs.existsSync(item.partPath)) fs.unlinkSync(item.partPath);
      } catch {
        // ignore
      }
      res = await fetch(downloadUrl, { signal: controller.signal });
    }

    if (!res.ok || !res.body) {
      throw new Error(`İndirme başarısız (HTTP ${res.status})`);
    }

    if (format === "epub") {
      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("text/html")) {
        throw new Error("Bu kitapta indirilebilir EPUB dosyası bulunmuyor.");
      }
    }

    const isPartial = res.status === 206 && existingBytes > 0;
    const contentLength = parseInt(res.headers.get("content-length") || "0", 10);
    const rangeTotal = parseContentRangeTotal(res.headers.get("content-range"));
    const totalBytes = isPartial
      ? rangeTotal || existingBytes + contentLength
      : contentLength;

    item.state.downloadedBytes = isPartial ? existingBytes : 0;
    item.state.totalBytes = totalBytes;
    if (totalBytes > 0 && item.state.downloadedBytes > 0) {
      item.state.percentage = Math.min(
        99,
        Math.round((item.state.downloadedBytes / totalBytes) * 100),
      );
    }

    writeStream = fs.createWriteStream(item.partPath, {
      flags: isPartial ? "a" : "w",
    });

    const reader = res.body.getReader();
    let lastSpeedCheckAt = Date.now();
    let bytesSinceLastCheck = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        item.state.downloadedBytes += value.byteLength;
        bytesSinceLastCheck += value.byteLength;

        const now = Date.now();
        const elapsedMs = now - lastSpeedCheckAt;
        if (elapsedMs >= 500) {
          item.state.speedBps = Math.round((bytesSinceLastCheck / elapsedMs) * 1000);
          lastSpeedCheckAt = now;
          bytesSinceLastCheck = 0;
        }

        if (totalBytes > 0) {
          item.state.percentage = Math.min(
            99,
            Math.round((item.state.downloadedBytes / totalBytes) * 100),
          );
        }

        if (!writeStream.write(value)) {
          await new Promise<void>((resolve) =>
            writeStream!.once("drain", resolve),
          );
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      writeStream!.end(() => resolve());
      writeStream!.on("error", reject);
    });

    fs.renameSync(item.partPath, item.finalPath);
    item.state.percentage = 100;
    item.state.speedBps = 0;
    item.state.status = "completed";
  } catch (err: any) {
    try {
      writeStream?.destroy();
    } catch {
      // ignore
    }

    item.state.speedBps = 0;

    if (item.cancelRequested) {
      try {
        if (fs.existsSync(item.partPath)) fs.unlinkSync(item.partPath);
      } catch {
        // ignore
      }
      item.state.status = "cancelled";
    } else if (item.pauseRequested || controller.signal.aborted) {
      // Keep .part file intact so it resumes from downloadedBytes!
      item.state.status = "paused";
    } else {
      // Keep .part file intact on transient network errors too!
      item.state.status = "error";
      item.state.error = err?.message || "İndirme hatası";
    }
  } finally {
    item.controller = null;
  }
}

function pumpQueue(): void {
  const mgr = getManager();
  while (mgr.runningCount < mgr.concurrency) {
    const next = Array.from(mgr.items.values()).find(
      (item) => item.state.status === "queued",
    );
    if (!next) break;

    mgr.runningCount += 1;
    void runQueueItem(next).finally(() => {
      mgr.runningCount = Math.max(0, mgr.runningCount - 1);
      pumpQueue();
    });
  }
}

export function setDownloadConcurrency(concurrency: number): number {
  const mgr = getManager();
  const clamped = Math.max(
    MIN_CONCURRENCY,
    Math.min(MAX_CONCURRENCY, Math.round(concurrency)),
  );
  mgr.concurrency = clamped;
  pumpQueue();
  return clamped;
}

export function startBackgroundDownload(
  bookId: string,
  title: string,
  streamUrl: string,
  format: DownloadFormat = "mp3",
): ActiveDownload {
  const mgr = getManager();
  const id = makeQueueId(bookId, format);
  const existing = mgr.items.get(id);
  if (
    existing &&
    (existing.state.status === "downloading" ||
      existing.state.status === "queued")
  ) {
    return { ...existing.state };
  }

  const finalPath = buildDownloadPath(bookId, title, format);
  const partPath = `${finalPath}.part`;

  const state: ActiveDownload = {
    id,
    bookId,
    format,
    title: title || `Kitap ${bookId}`,
    percentage: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    speedBps: 0,
    status: "queued",
    addedAt: new Date().toISOString(),
  };

  mgr.items.set(id, {
    state,
    directUrl: streamUrl,
    controller: null,
    finalPath,
    partPath,
  });

  pumpQueue();
  return { ...state };
}

export function enqueueBulkDownloads(
  books: BulkQueueBookInput[],
  formats: BulkFormatChoice,
  client: StorytelClient,
  concurrency?: number,
): {
  queuedCount: number;
  skippedCount: number;
  items: ActiveDownload[];
} {
  const mgr = getManager();
  mgr.client = client;

  if (typeof concurrency === "number" && !Number.isNaN(concurrency)) {
    setDownloadConcurrency(concurrency);
  }

  const targetFormats: DownloadFormat[] =
    formats === "both" ? ["mp3", "epub"] : [formats];

  let queuedCount = 0;
  let skippedCount = 0;
  const addedOrUpdated: ActiveDownload[] = [];

  for (const book of books) {
    if (!isValidBookId(book.bookId)) continue;

    for (const format of targetFormats) {
      if (format === "epub" && book.hasEbook === false) {
        continue;
      }

      const id = makeQueueId(book.bookId, format);
      const existing = mgr.items.get(id);

      // Already downloading or queued: don't duplicate
      if (
        existing &&
        (existing.state.status === "downloading" ||
          existing.state.status === "queued")
      ) {
        addedOrUpdated.push({ ...existing.state });
        continue;
      }

      // Check local disk first: never re-download completed files
      const localFile = findDownloadedFile(book.bookId, format);
      if (localFile) {
        let size = 0;
        try {
          size = fs.statSync(localFile).size;
        } catch {
          // ignore
        }
        const skippedState: ActiveDownload = {
          id,
          bookId: book.bookId,
          format,
          title: book.title || `Kitap ${book.bookId}`,
          percentage: 100,
          downloadedBytes: size,
          totalBytes: size,
          speedBps: 0,
          status: "skipped",
          addedAt: new Date().toISOString(),
        };
        mgr.items.set(id, {
          state: skippedState,
          abookId: book.abookId,
          ebookId: book.ebookId,
          controller: null,
          finalPath: localFile,
          partPath: `${localFile}.part`,
        });
        skippedCount += 1;
        addedOrUpdated.push({ ...skippedState });
        continue;
      }

      const finalPath = buildDownloadPath(book.bookId, book.title, format);
      const partPath = `${finalPath}.part`;
      let existingPartBytes = 0;
      const foundPart = findExistingPartFile(book.bookId, format, partPath);
      if (foundPart) {
        try {
          existingPartBytes = fs.statSync(foundPart).size;
        } catch {
          // ignore
        }
      }

      const state: ActiveDownload = {
        id,
        bookId: book.bookId,
        format,
        title: book.title || `Kitap ${book.bookId}`,
        percentage: 0,
        downloadedBytes: existingPartBytes,
        totalBytes: 0,
        speedBps: 0,
        status: "queued",
        addedAt: new Date().toISOString(),
      };

      mgr.items.set(id, {
        state,
        abookId: book.abookId,
        ebookId: book.ebookId,
        controller: null,
        finalPath,
        partPath,
      });

      queuedCount += 1;
      addedOrUpdated.push({ ...state });
    }
  }

  pumpQueue();
  return { queuedCount, skippedCount, items: addedOrUpdated };
}

export function pauseQueueItem(id: string, client?: StorytelClient): boolean {
  const mgr = getManager();
  if (client) mgr.client = client;
  const item = mgr.items.get(id);
  if (!item) return false;

  if (item.state.status === "downloading" && item.controller) {
    item.pauseRequested = true;
    item.controller.abort();
    return true;
  }
  if (item.state.status === "queued") {
    item.state.status = "paused";
    return true;
  }
  return false;
}

export function resumeQueueItem(id: string, client?: StorytelClient): boolean {
  const mgr = getManager();
  if (client) mgr.client = client;
  const item = mgr.items.get(id);
  if (!item) return false;

  if (
    item.state.status === "paused" ||
    item.state.status === "error" ||
    item.state.status === "cancelled"
  ) {
    item.state.status = "queued";
    item.state.error = undefined;
    pumpQueue();
    return true;
  }
  return false;
}

export function pauseAllQueue(): number {
  const mgr = getManager();
  let count = 0;
  for (const [id, item] of mgr.items.entries()) {
    if (
      item.state.status === "downloading" ||
      item.state.status === "queued"
    ) {
      if (pauseQueueItem(id)) count += 1;
    }
  }
  return count;
}

export function resumeAllQueue(client?: StorytelClient): number {
  const mgr = getManager();
  if (client) mgr.client = client;
  let count = 0;
  for (const [id, item] of mgr.items.entries()) {
    if (item.state.status === "paused" || item.state.status === "error") {
      if (resumeQueueItem(id, client)) count += 1;
    }
  }
  return count;
}

export function clearFinishedQueue(): number {
  const mgr = getManager();
  let removed = 0;
  for (const [id, item] of mgr.items.entries()) {
    if (
      item.state.status === "completed" ||
      item.state.status === "skipped" ||
      item.state.status === "cancelled" ||
      item.state.status === "error"
    ) {
      mgr.items.delete(id);
      removed += 1;
    }
  }
  return removed;
}

export function cancelQueueItem(id: string): boolean {
  const mgr = getManager();
  const item = mgr.items.get(id);
  if (!item) return false;

  if (item.state.status === "downloading" && item.controller) {
    item.cancelRequested = true;
    item.controller.abort();
  }
  try {
    if (fs.existsSync(item.partPath)) fs.unlinkSync(item.partPath);
  } catch {
    // ignore
  }
  mgr.items.delete(id);
  return true;
}

export function cancelOrDeleteDownload(
  bookId: string,
  format?: DownloadFormat,
): boolean {
  const formats: DownloadFormat[] = format ? [format] : ["mp3", "epub"];
  let didAny = false;

  for (const fmt of formats) {
    const id = makeQueueId(bookId, fmt);
    if (cancelQueueItem(id)) {
      didAny = true;
    }
    const filePath = findDownloadedFile(bookId, fmt);
    if (filePath && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        didAny = true;
      } catch {
        // ignore
      }
    }
  }

  return didAny;
}
