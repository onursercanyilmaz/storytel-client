import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";
import {
  type BulkFormatChoice,
  type BulkQueueBookInput,
  enqueueBulkDownloads,
  isValidBookId,
  saveDownloadSettings,
} from "@/lib/downloads";
import {
  getValidDriveAccessToken,
  listAllDriveUploadedFiles,
  setDriveFolderName,
} from "@/lib/gdrive";
import type { DownloadDestination } from "@/lib/storytel/types";

export async function POST(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const body = (await request.json().catch(() => ({}))) as {
      books?: BulkQueueBookInput[];
      formats?: BulkFormatChoice;
      concurrency?: number;
      destination?: DownloadDestination;
      customDownloadsDir?: string;
      organizeByBookFolder?: boolean;
      driveFolderName?: string;
    };

    const books = Array.isArray(body.books)
      ? body.books.filter((b) => b && isValidBookId(b.bookId))
      : [];

    if (books.length === 0) {
      return NextResponse.json(
        { error: "İndirilecek geçerli kitap seçilmedi." },
        { status: 400 },
      );
    }

    const formats: BulkFormatChoice =
      body.formats === "epub" || body.formats === "both"
        ? body.formats
        : "mp3";
    const destination: DownloadDestination =
      body.destination === "gdrive" ? "gdrive" : "local";

    if (
      body.customDownloadsDir !== undefined ||
      typeof body.organizeByBookFolder === "boolean"
    ) {
      saveDownloadSettings({
        customDownloadsDir: body.customDownloadsDir,
        organizeByBookFolder: body.organizeByBookFolder,
      });
    }

    if (destination === "gdrive" && typeof body.driveFolderName === "string" && body.driveFolderName.trim()) {
      setDriveFolderName(body.driveFolderName);
    }

    let existingDriveFiles:
      | Map<string, { id: string; name: string; size: number }>
      | undefined;
    if (destination === "gdrive") {
      const token = await getValidDriveAccessToken();
      existingDriveFiles = await listAllDriveUploadedFiles(token);
    }

    const result = enqueueBulkDownloads(
      books,
      formats,
      auth.client,
      body.concurrency,
      destination,
      existingDriveFiles,
    );

    return NextResponse.json({
      ok: true,
      ...result,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
