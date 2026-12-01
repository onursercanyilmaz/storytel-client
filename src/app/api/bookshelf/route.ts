import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";
import {
  getAllProfilePositions,
  getLibraryMeta,
  syncRemoteCollections,
} from "@/lib/local-store";
import { getActiveProfile } from "@/lib/profiles";
import { listDownloads } from "@/lib/downloads";

export async function GET() {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const activeProfile = getActiveProfile();
    const isMain = activeProfile.isMain;
    const [books, remoteLists] = await Promise.all([
      auth.client.getBookshelf(),
      isMain ? auth.client.getCustomLists().catch(() => []) : Promise.resolve([]),
    ]);
    if (isMain && remoteLists.length > 0) {
      syncRemoteCollections(remoteLists);
    }
    const meta = getLibraryMeta();
    const downloads = listDownloads();
    const positions = getAllProfilePositions();

    const favSet = new Set(meta.favorites);
    const mp3Map = new Map(
      downloads.files
        .filter((f) => f.format === "mp3")
        .map((f) => [f.bookId, f.bytes]),
    );
    const epubSet = new Set(
      downloads.files
        .filter((f) => f.format === "epub")
        .map((f) => f.bookId),
    );

    const enriched = books.map((book) => {
      const pos = positions[book.id];
      const positionMs = isMain
        ? (pos ? pos.positionMs : book.positionMs)
        : (pos ? pos.positionMs : 0);

      const progress =
        book.durationMs > 0
          ? Math.min(100, Math.round((positionMs / book.durationMs) * 100))
          : (isMain ? book.progress : 0);

      const status = isMain
        ? (progress >= 99 ? "consumed" : pos && positionMs > 0 ? "consuming" : book.status)
        : (progress >= 99 ? "consumed" : positionMs > 0 ? "consuming" : "will_consume");

      return {
        ...book,
        positionMs,
        progress,
        status,
        isFavorite: favSet.has(book.id),
        collectionIds: meta.collections
          .filter((c) => c.bookIds.includes(book.id))
          .map((c) => c.id),
        isDownloaded: mp3Map.has(book.id),
        isEpubDownloaded: epubSet.has(book.id),
        downloadedBytes: mp3Map.get(book.id),
      };
    });

    return NextResponse.json({
      books: enriched,
      collections: meta.collections,
      favorites: meta.favorites,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
