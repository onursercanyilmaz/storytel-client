import fs from "fs";
import path from "path";
import {
  ensureDriveFolder,
  ensureDriveSubfolder,
  findDriveFile,
  getDriveStatus,
  getValidDriveAccessToken,
  uploadStreamToDrive,
} from "./gdrive";
import { DATA_DIR, DOWNLOADS_DIR, ensureDataDirs } from "./paths";
import type { StorytelClient } from "./storytel/client";
import type {
  ActiveDownload,
  DownloadDestination,
  DownloadEntry,
  DownloadFormat,
} from "./storytel/types";

const MAX_TITLE_LEN = 110;
const DEFAULT_CONCURRENCY = 1;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 5;

function getMinUrlIntervalMs(): number {
  const raw = process.env.STORYTEL_URL_INTERVAL_MS;
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
  }
  return 8000;
}

const CACHED_URL_TTL_MS = 20 * 60 * 1000; // 20 minutes
const BATCH_BREATHER_EVERY = 20;
const BATCH_BREATHER_MS = 120_000; // 2-minute breather every 20 URL fetches

export interface BulkQueueBookInput {
  bookId: string;
  title: string;
  abookId?: string | null;
  ebookId?: string | null;
  hasAudio?: boolean;
  hasEbook?: boolean;
}

export type BulkFormatChoice = "mp3" | "epub" | "both";

interface QueueItemInternal {
  state: ActiveDownload;
  destination: DownloadDestination;
  fileName: string;
  bookFolderName?: string;
  abookId?: string | null;
  ebookId?: string | null;
  directUrl?: string;
  cachedUrl?: string;
  cachedUrlExpiresAt?: number;
  controller: AbortController | null;
  finalPath: string;
  partPath: string;
  pauseRequested?: boolean;
  cancelRequested?: boolean;
}

export interface DownloadSettings {
  customDownloadsDir?: string;
  organizeByBookFolder: boolean;
}

function getSettingsFilePath(): string {
  return path.join(
    process.env.STORYTEL_DATA_DIR || DATA_DIR,
    "download-settings.json",
  );
}

export function getDownloadSettings(): DownloadSettings {
  const settingsPath = getSettingsFilePath();
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(
        fs.readFileSync(settingsPath, "utf8"),
      ) as Partial<DownloadSettings>;
      return {
        customDownloadsDir:
          typeof parsed.customDownloadsDir === "string" &&
          parsed.customDownloadsDir.trim()
            ? parsed.customDownloadsDir.trim()
            : undefined,
        organizeByBookFolder:
          typeof parsed.organizeByBookFolder === "boolean"
            ? parsed.organizeByBookFolder
            : true,
      };
    }
  } catch {
    // ignore
  }
  return { organizeByBookFolder: true };
}

export function saveDownloadSettings(
  partial: Partial<DownloadSettings>,
): DownloadSettings {
  ensureDataDirs();
  const current = getDownloadSettings();
  let nextCustomDir = current.customDownloadsDir;

  if (partial.customDownloadsDir !== undefined) {
    const trimmed = partial.customDownloadsDir.trim();
    if (!trimmed) {
      nextCustomDir = undefined;
    } else {
      const resolved = path.resolve(trimmed);
      fs.mkdirSync(resolved, { recursive: true });
      nextCustomDir = resolved;
    }
  }

  const next: DownloadSettings = {
    customDownloadsDir: nextCustomDir,
    organizeByBookFolder:
      typeof partial.organizeByBookFolder === "boolean"
        ? partial.organizeByBookFolder
        : current.organizeByBookFolder,
  };

  const settingsPath = getSettingsFilePath();
  const dir = path.dirname(settingsPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(settingsPath, JSON.stringify(next, null, 2), "utf8");
  return next;
}

export function getEffectiveDownloadsDir(): string {
  ensureDataDirs();
  const settings = getDownloadSettings();
  if (settings.customDownloadsDir) {
    try {
      if (!fs.existsSync(settings.customDownloadsDir)) {
        fs.mkdirSync(settings.customDownloadsDir, { recursive: true });
      }
      return settings.customDownloadsDir;
    } catch {
      // Fall back to default if custom drive/mount is unavailable
    }
  }
  return process.env.STORYTEL_DATA_DIR
    ? path.join(process.env.STORYTEL_DATA_DIR, "downloads")
    : DOWNLOADS_DIR;
}

interface DownloadManagerState {
  items: Map<string, QueueItemInternal>;
  concurrency: number;
  runningCount: number;
  client: StorytelClient | null;
  rateLimitUntil: number;
  lastUrlRequestAt: number;
  urlFetchCountSinceBreather: number;
  autoRetryAt?: number | null;
  autoRetryTimer?: ReturnType<typeof setTimeout> | null;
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
      rateLimitUntil: 0,
      lastUrlRequestAt: 0,
      urlFetchCountSinceBreather: 0,
    };
  }
  return globalForDownloads.__storytelDownloadManager;
}

export function makeQueueId(
  bookId: string,
  format: DownloadFormat,
  destination: DownloadDestination = "local",
): string {
  return destination === "gdrive"
    ? `${bookId}:${format}:gdrive`
    : `${bookId}:${format}`;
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

function buildFileName(
  bookId: string,
  title: string | undefined,
  format: DownloadFormat,
): string {
  const safe = title ? sanitizeTitle(title) : "";
  return safe ? `${safe} [${bookId}].${format}` : `${bookId}.${format}`;
}

function buildBookFolderName(bookId: string, title: string | undefined): string {
  const safe = title ? sanitizeTitle(title) : "";
  return safe || `Kitap ${bookId}`;
}

function buildDownloadPath(
  bookId: string,
  title: string | undefined,
  format: DownloadFormat,
  organizeByBookFolder?: boolean,
): string {
  const baseDir = getEffectiveDownloadsDir();
  const fileName = buildFileName(bookId, title, format);
  const useFolder =
    typeof organizeByBookFolder === "boolean"
      ? organizeByBookFolder
      : getDownloadSettings().organizeByBookFolder;
  if (useFolder) {
    return path.join(baseDir, buildBookFolderName(bookId, title), fileName);
  }
  return path.join(baseDir, fileName);
}

function collectFilesInDownloadRoot(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isFile()) {
      results.push(full);
    } else if (entry.isDirectory()) {
      try {
        for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
          if (sub.isFile()) {
            results.push(path.join(full, sub.name));
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }
  }
  return results;
}

export function findDownloadedFile(
  bookId: string,
  format: DownloadFormat = "mp3",
): string | null {
  if (!isValidBookId(bookId)) return null;
  const baseDir = getEffectiveDownloadsDir();
  const direct = path.join(baseDir, `${bookId}.${format}`);
  if (fs.existsSync(direct)) return direct;

  const suffix = ` [${bookId}].${format}`;
  const exactBare = `${bookId}.${format}`;
  const allFiles = collectFilesInDownloadRoot(baseDir);
  return (
    allFiles.find((full) => {
      const name = path.basename(full);
      return name.endsWith(suffix) || name === exactBare;
    }) || null
  );
}

function findExistingPartFile(
  bookId: string,
  format: DownloadFormat,
  preferredPartPath: string,
): string | null {
  if (fs.existsSync(preferredPartPath)) return preferredPartPath;
  const baseDir = getEffectiveDownloadsDir();
  const suffix = ` [${bookId}].${format}.part`;
  const exactBare = `${bookId}.${format}.part`;
  const allFiles = collectFilesInDownloadRoot(baseDir);
  return (
    allFiles.find((full) => {
      const name = path.basename(full);
      return name.endsWith(suffix) || name === exactBare;
    }) || null
  );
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
  settings: DownloadSettings;
  autoRetryAt: string | null;
} {
  const baseDir = getEffectiveDownloadsDir();
  const settings = getDownloadSettings();
  const files: DownloadEntry[] = [];
  let totalBytes = 0;

  for (const full of collectFilesInDownloadRoot(baseDir)) {
    const name = path.basename(full);
    const extMatch = name.match(/\.(mp3|epub)$/i);
    if (!extMatch) continue;
    const format = extMatch[1].toLowerCase() as DownloadFormat;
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
  clearAutoRetryTimer();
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
    downloadsDir: baseDir,
    settings,
    autoRetryAt: null,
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

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw new Error("İptal edildi");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("İptal edildi"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function clearAutoRetryTimer(): void {
  const mgr = getManager();
  if (mgr.autoRetryTimer) {
    clearTimeout(mgr.autoRetryTimer);
    mgr.autoRetryTimer = null;
  }
  mgr.autoRetryAt = null;
}

function pauseOtherQueueItems(excludeId: string): number {
  const mgr = getManager();
  mgr.lastUrlRequestAt = 0;
  mgr.urlFetchCountSinceBreather = 0;
  let count = 0;
  for (const [id, item] of mgr.items.entries()) {
    if (id === excludeId) continue;
    if (
      item.state.status === "downloading" ||
      item.state.status === "queued"
    ) {
      if (pauseQueueItem(id)) count += 1;
    }
  }
  return count;
}

async function resolveItemDownloadUrl(
  item: QueueItemInternal,
  client: StorytelClient | null,
  signal?: AbortSignal,
): Promise<string> {
  if (item.directUrl) {
    return item.directUrl;
  }
  if (
    item.cachedUrl &&
    item.cachedUrlExpiresAt &&
    Date.now() < item.cachedUrlExpiresAt
  ) {
    return item.cachedUrl;
  }
  if (!client) {
    throw new Error("Oturum bulunamadı. Lütfen yeniden giriş yapın.");
  }

  const mgr = getManager();
  const minInterval = getMinUrlIntervalMs();
  if (minInterval > 0) {
    const nowTs = Date.now();
    let extraBreather = 0;
    mgr.urlFetchCountSinceBreather = (mgr.urlFetchCountSinceBreather || 0) + 1;
    if (mgr.urlFetchCountSinceBreather >= BATCH_BREATHER_EVERY) {
      mgr.urlFetchCountSinceBreather = 0;
      extraBreather = BATCH_BREATHER_MS;
    }

    const jitter = Math.floor(Math.random() * 2000);
    const targetAt =
      mgr.lastUrlRequestAt === 0
        ? nowTs
        : Math.max(nowTs, mgr.lastUrlRequestAt + minInterval + jitter) +
          extraBreather;
    // Reserve slot atomically before awaiting so concurrent workers queue cleanly
    mgr.lastUrlRequestAt = targetAt;

    if (targetAt > nowTs) {
      await waitWithAbort(targetAt - nowTs, signal);
    }
  }

  const now = Date.now();
  if (mgr.rateLimitUntil > now) {
    await waitWithAbort(mgr.rateLimitUntil - now, signal);
  }

  try {
    let resolved: string;
    if (item.state.format === "mp3") {
      resolved = await client.getAudioStreamUrl(item.state.bookId, item.abookId);
    } else {
      const raw = await client.getEbookDownloadUrl(
        item.state.bookId,
        item.ebookId,
      );
      resolved = raw.startsWith("/")
        ? new URL(raw, "https://www.storytel.com").toString()
        : raw;
    }
    item.cachedUrl = resolved;
    item.cachedUrlExpiresAt = Date.now() + CACHED_URL_TTL_MS;
    return resolved;
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (msg.includes("429")) {
      // Immediately pause all OTHER items so this item keeps its clear 429 error state
      // while the rest of the queue stops hammering Storytel.
      mgr.rateLimitUntil = Date.now() + 60_000;
      pauseOtherQueueItems(item.state.id);
      throw new Error(
        "Storytel hız sınırı (HTTP 429) — kuyruk koruması için duraklatıldı. Bir süre bekleyip Devam Et veya Tüm Hatalıları Yeniden Dene'ye basın.",
      );
    }
    throw err;
  }
}

async function runDriveUploadItem(
  item: QueueItemInternal,
  controller: AbortController,
): Promise<void> {
  const mgr = getManager();
  const { format } = item.state;

  const accessToken = await getValidDriveAccessToken();
  const bookIdSuffix = `[${item.state.bookId}].${format}`;

  // Check if file already exists in Drive BEFORE creating any subfolder or downloading
  const existingDrive = await findDriveFile(
    accessToken,
    undefined,
    item.fileName,
    undefined,
    bookIdSuffix,
  );
  if (existingDrive) {
    item.state.driveFileId = existingDrive.id;
    item.state.downloadedBytes = existingDrive.size;
    item.state.totalBytes = existingDrive.size;
    item.state.percentage = 100;
    item.state.speedBps = 0;
    item.state.status = "skipped";
    return;
  }

  const downloadUrl = await resolveItemDownloadUrl(
    item,
    mgr.client,
    controller.signal,
  );
  const res = await fetch(downloadUrl, { signal: controller.signal });
  if (!res.ok || !res.body) {
    if (res.status === 401 || res.status === 403) {
      item.cachedUrl = undefined;
      item.cachedUrlExpiresAt = undefined;
    }
    throw new Error(`İndirme başarısız (HTTP ${res.status})`);
  }

  if (format === "epub") {
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("text/html")) {
      throw new Error("Bu kitapta indirilebilir EPUB dosyası bulunmuyor.");
    }
  }

  // Only create Drive folder/subfolder once we have a confirmed downloadable stream
  const baseFolderId = await ensureDriveFolder(accessToken);
  const folderId = item.bookFolderName
    ? await ensureDriveSubfolder(accessToken, baseFolderId, item.bookFolderName)
    : baseFolderId;

  const totalBytes = parseInt(res.headers.get("content-length") || "0", 10);
  item.state.downloadedBytes = 0;
  item.state.totalBytes = totalBytes;

  let lastSpeedCheckAt = Date.now();
  let lastBytes = 0;

  const mimeType = format === "epub" ? "application/epub+zip" : "audio/mpeg";
  const uploaded = await uploadStreamToDrive({
    accessToken,
    folderId,
    fileName: item.fileName,
    mimeType,
    totalBytes,
    body: res.body,
    signal: controller.signal,
    onProgress: (uploadedBytes) => {
      item.state.downloadedBytes = uploadedBytes;
      const now = Date.now();
      const elapsedMs = now - lastSpeedCheckAt;
      if (elapsedMs >= 500) {
        item.state.speedBps = Math.round(
          ((uploadedBytes - lastBytes) / elapsedMs) * 1000,
        );
        lastSpeedCheckAt = now;
        lastBytes = uploadedBytes;
      }
      if (totalBytes > 0) {
        item.state.percentage = Math.min(
          99,
          Math.round((uploadedBytes / totalBytes) * 100),
        );
      }
    },
  });

  item.state.driveFileId = uploaded.fileId;
  item.state.downloadedBytes = uploaded.uploadedBytes;
  item.state.totalBytes = uploaded.uploadedBytes;
  item.state.percentage = 100;
  item.state.speedBps = 0;
  item.state.status = "completed";
  console.log(`[download-queue] Completed: ${item.state.id} (${item.state.title})`);
}

async function runQueueItem(item: QueueItemInternal): Promise<void> {
  const mgr = getManager();
  const { bookId, format } = item.state;

  if (item.destination === "local") {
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
  }

  const controller = new AbortController();
  item.controller = controller;
  item.pauseRequested = false;
  item.cancelRequested = false;
  item.state.status = "downloading";
  item.state.error = undefined;

  let writeStream: fs.WriteStream | null = null;
  try {
    if (item.destination === "gdrive") {
      await runDriveUploadItem(item, controller);
      return;
    }

    const downloadUrl = await resolveItemDownloadUrl(
    item,
    mgr.client,
    controller.signal,
  );

    // Check for existing .part file to resume from
    const existingPart = findExistingPartFile(bookId, format, item.partPath);
    if (existingPart && existingPart !== item.partPath) {
      try {
        const partDir = path.dirname(item.partPath);
        if (!fs.existsSync(partDir)) {
          fs.mkdirSync(partDir, { recursive: true });
        }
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
      if (res.status === 401 || res.status === 403) {
        item.cachedUrl = undefined;
        item.cachedUrlExpiresAt = undefined;
      }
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

    const partDir = path.dirname(item.partPath);
    if (!fs.existsSync(partDir)) {
      fs.mkdirSync(partDir, { recursive: true });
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
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              cleanup();
              resolve();
            };
            const onError = (e: Error) => {
              cleanup();
              reject(e);
            };
            const onClose = () => {
              cleanup();
              reject(new Error("Yazma akışı beklenmedik şekilde kapandı"));
            };
            const cleanup = () => {
              writeStream?.off("drain", onDrain);
              writeStream?.off("error", onError);
              writeStream?.off("close", onClose);
            };
            writeStream!.once("drain", onDrain);
            writeStream!.once("error", onError);
            writeStream!.once("close", onClose);
          });
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      writeStream!.once("error", reject);
      writeStream!.end(() => resolve());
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
      console.error(
        `[download-queue] ${item.state.id} (${item.destination}) failed:`,
        item.state.error,
      );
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

  const fileName = buildFileName(bookId, title, format);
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
    destination: "local",
    addedAt: new Date().toISOString(),
  };

  mgr.items.set(id, {
    state,
    destination: "local",
    fileName,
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
  destination: DownloadDestination = "local",
  existingDriveFiles?: Map<string, { id: string; name: string; size: number }>,
): {
  queuedCount: number;
  skippedCount: number;
  items: ActiveDownload[];
} {
  if (destination === "gdrive" && !getDriveStatus().connected) {
    throw new Error(
      "Google Drive bağlı değil. Önce İndirilenler sekmesinden Google Drive'ı bağlayın.",
    );
  }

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
      if (format === "mp3" && book.hasAudio === false) {
        continue;
      }
      if (format === "epub" && book.hasEbook === false) {
        continue;
      }

      const id = makeQueueId(book.bookId, format, destination);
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

      const fileName = buildFileName(book.bookId, book.title, format);

      // Check local disk or pre-fetched Drive index first: never re-download completed files
      if (destination === "gdrive" && existingDriveFiles) {
        const driveHit = existingDriveFiles.get(`${book.bookId}:${format}`);
        if (driveHit) {
          const skippedState: ActiveDownload = {
            id,
            bookId: book.bookId,
            format,
            title: book.title || `Kitap ${book.bookId}`,
            percentage: 100,
            downloadedBytes: driveHit.size,
            totalBytes: driveHit.size,
            speedBps: 0,
            status: "skipped",
            destination,
            driveFileId: driveHit.id,
            addedAt: new Date().toISOString(),
          };
          mgr.items.set(id, {
            state: skippedState,
            destination,
            fileName,
            abookId: book.abookId,
            ebookId: book.ebookId,
            controller: null,
            finalPath: path.join(getEffectiveDownloadsDir(), fileName),
            partPath: path.join(getEffectiveDownloadsDir(), `${fileName}.part`),
          });
          skippedCount += 1;
          addedOrUpdated.push({ ...skippedState });
          continue;
        }
      }

      if (destination === "local") {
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
            destination,
            addedAt: new Date().toISOString(),
          };
          mgr.items.set(id, {
            state: skippedState,
            destination,
            fileName,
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
      }

      const settings = getDownloadSettings();
      const bookFolderName = settings.organizeByBookFolder
        ? buildBookFolderName(book.bookId, book.title)
        : undefined;
      const finalPath =
        destination === "local"
          ? buildDownloadPath(
              book.bookId,
              book.title,
              format,
              settings.organizeByBookFolder,
            )
          : path.join(getEffectiveDownloadsDir(), fileName);
      const partPath = `${finalPath}.part`;
      let existingPartBytes = 0;
      if (destination === "local") {
        const foundPart = findExistingPartFile(book.bookId, format, partPath);
        if (foundPart) {
          try {
            existingPartBytes = fs.statSync(foundPart).size;
          } catch {
            // ignore
          }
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
        destination,
        addedAt: new Date().toISOString(),
      };

      mgr.items.set(id, {
        state,
        destination,
        fileName,
        bookFolderName,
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
  clearAutoRetryTimer();
  const mgr = getManager();
  mgr.lastUrlRequestAt = 0;
  mgr.urlFetchCountSinceBreather = 0;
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
  clearAutoRetryTimer();
  const mgr = getManager();
  if (client) mgr.client = client;
  mgr.rateLimitUntil = 0;
  mgr.lastUrlRequestAt = 0;
  mgr.urlFetchCountSinceBreather = 0;
  let count = 0;
  for (const [id, item] of mgr.items.entries()) {
    if (item.state.status === "paused") {
      if (resumeQueueItem(id, client)) count += 1;
    }
  }
  return count;
}

export function retryAllErrorsQueue(client?: StorytelClient): number {
  clearAutoRetryTimer();
  const mgr = getManager();
  if (client) mgr.client = client;
  mgr.rateLimitUntil = 0;
  mgr.lastUrlRequestAt = 0;
  mgr.urlFetchCountSinceBreather = 0;
  let count = 0;
  for (const [id, item] of mgr.items.entries()) {
    if (item.state.status === "error") {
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
      item.state.status === "cancelled"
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
        // Remove empty book subfolder if applicable
        const parentDir = path.dirname(filePath);
        const baseDir = getEffectiveDownloadsDir();
        if (
          path.resolve(parentDir) !== path.resolve(baseDir) &&
          fs.existsSync(parentDir) &&
          fs.readdirSync(parentDir).length === 0
        ) {
          fs.rmdirSync(parentDir);
        }
      } catch {
        // ignore
      }
    }
  }

  return didAny;
}
