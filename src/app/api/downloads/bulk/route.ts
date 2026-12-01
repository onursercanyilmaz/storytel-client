import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";
import {
  type BulkFormatChoice,
  type BulkQueueBookInput,
  enqueueBulkDownloads,
  isValidBookId,
} from "@/lib/downloads";

export async function POST(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const body = (await request.json().catch(() => ({}))) as {
      books?: BulkQueueBookInput[];
      formats?: BulkFormatChoice;
      concurrency?: number;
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

    const result = enqueueBulkDownloads(
      books,
      formats,
      auth.client,
      body.concurrency,
    );

    return NextResponse.json({
      ok: true,
      ...result,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
