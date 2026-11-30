import fs from "fs";
import { Readable } from "stream";
import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";
import { findDownloadedFile } from "@/lib/downloads";

// Short-lived in-memory cache of signed CDN URLs so Range requests don't
// re-hit api.storytel.net on every seek!
const streamUrlCache = new Map<string, { url: string; expiresAt: number }>();
const inFlightUrlLookups = new Map<string, Promise<string>>();

// Cap open-ended Range requests (e.g. "bytes=0-") to 2 MB chunks so the browser
// starts playback immediately ("stream as it downloads") instead of pulling 200 MB.
const STREAM_CHUNK_BYTES = 2 * 1024 * 1024;

function buildBoundedRangeHeader(rangeHeader: string | null): string | null {
  if (!rangeHeader) return null;
  const match = rangeHeader.match(/bytes=(\d+)-(\d*)/i);
  if (!match) return rangeHeader;

  const start = parseInt(match[1], 10);
  if (Number.isNaN(start) || start < 0) return rangeHeader;

  if (!match[2]) {
    return `bytes=${start}-${start + STREAM_CHUNK_BYTES - 1}`;
  }

  const requestedEnd = parseInt(match[2], 10);
  if (Number.isNaN(requestedEnd) || requestedEnd < start) return rangeHeader;

  const cappedEnd = Math.min(requestedEnd, start + STREAM_CHUNK_BYTES * 2 - 1);
  return `bytes=${start}-${cappedEnd}`;
}

async function resolveSignedUrl(
  id: string,
  fetcher: () => Promise<string>,
  forceRefresh = false,
): Promise<string> {
  const now = Date.now();
  if (!forceRefresh) {
    const cached = streamUrlCache.get(id);
    if (cached && cached.expiresAt > now) {
      return cached.url;
    }
  }

  const existing = inFlightUrlLookups.get(id);
  if (existing && !forceRefresh) return existing;

  const promise = fetcher()
    .then((url) => {
      streamUrlCache.set(id, { url, expiresAt: Date.now() + 10 * 60 * 1000 });
      return url;
    })
    .finally(() => {
      inFlightUrlLookups.delete(id);
    });

  inFlightUrlLookups.set(id, promise);
  return promise;
}

function combineSignals(requestSignal: AbortSignal, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([requestSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (requestSignal.aborted) {
    controller.abort();
  } else {
    requestSignal.addEventListener("abort", onAbort, { once: true });
    timeoutSignal.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const { id } = await context.params;
    const { searchParams } = new URL(request.url);
    const abookId = searchParams.get("abookId");
    const range = request.headers.get("range");

    // 1. Serve from local disk if already downloaded (instant offline playback!)
    const localPath = findDownloadedFile(id);
    if (localPath && fs.existsSync(localPath)) {
      const stat = fs.statSync(localPath);
      const total = stat.size;

      if (range) {
        const match = range.match(/bytes=(\d*)-(\d*)/);
        const start = match?.[1] ? parseInt(match[1], 10) : 0;
        const requestedEnd = match?.[2] ? parseInt(match[2], 10) : total - 1;
        const end = Math.min(requestedEnd, start + STREAM_CHUNK_BYTES - 1, total - 1);

        if (start >= total || start > end) {
          return new NextResponse(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${total}` },
          });
        }

        const chunkSize = end - start + 1;
        const stream = fs.createReadStream(localPath, { start, end });
        const webStream = Readable.toWeb(stream) as ReadableStream;

        return new NextResponse(webStream, {
          status: 206,
          headers: {
            "Content-Type": "audio/mpeg",
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(chunkSize),
            "Cache-Control": "private, max-age=3600",
          },
        });
      }

      const stream = fs.createReadStream(localPath);
      const webStream = Readable.toWeb(stream) as ReadableStream;
      return new NextResponse(webStream, {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Accept-Ranges": "bytes",
          "Content-Length": String(total),
          "Cache-Control": "private, max-age=3600",
        },
      });
    }

    // 2. Otherwise proxy Storytel CDN signed URL with bounded Range chunks & abort propagation
    let signedUrl = await resolveSignedUrl(id, () =>
      auth.client.getAudioStreamUrl(id, abookId),
    );

    const boundedRange = buildBoundedRangeHeader(range);
    const upstreamHeaders: Record<string, string> = {};
    if (boundedRange) {
      upstreamHeaders["Range"] = boundedRange;
    }

    const signal = combineSignals(request.signal, 20000);
    let upstream = await fetch(signedUrl, { headers: upstreamHeaders, signal });

    if (upstream.status === 403 || upstream.status === 401) {
      signedUrl = await resolveSignedUrl(
        id,
        () => auth.client.getAudioStreamUrl(id, abookId),
        true,
      );
      upstream = await fetch(signedUrl, { headers: upstreamHeaders, signal });
    }

    const resHeaders = new Headers();
    resHeaders.set(
      "Content-Type",
      upstream.headers.get("content-type") || "audio/mpeg",
    );
    resHeaders.set("Accept-Ranges", "bytes");
    resHeaders.set("Cache-Control", "private, no-transform");
    for (const h of ["content-length", "content-range", "etag"]) {
      const val = upstream.headers.get(h);
      if (val) resHeaders.set(h, val);
    }

    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers: resHeaders,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return new NextResponse(null, { status: 499 });
    }
    return handleApiError(err);
  }
}
