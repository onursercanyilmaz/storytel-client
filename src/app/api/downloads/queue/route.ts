import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";
import {
  cancelQueueItem,
  clearFinishedQueue,
  listDownloads,
  pauseAllQueue,
  pauseQueueItem,
  resumeAllQueue,
  resumeQueueItem,
  retryAllErrorsQueue,
  setDownloadConcurrency,
} from "@/lib/downloads";

export async function PATCH(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      id?: string;
      concurrency?: number;
    };

    switch (body.action) {
      case "pause":
        if (body.id) pauseQueueItem(body.id, auth.client);
        break;
      case "resume":
      case "retry":
        if (body.id) resumeQueueItem(body.id, auth.client);
        break;
      case "pause_all":
        pauseAllQueue();
        break;
      case "resume_all":
        resumeAllQueue(auth.client);
        break;
      case "retry_all":
        retryAllErrorsQueue(auth.client);
        break;
      case "set_concurrency":
        if (typeof body.concurrency === "number") {
          setDownloadConcurrency(body.concurrency);
        }
        break;
      default:
        return NextResponse.json(
          { error: "Geçersiz kuyruk işlemi." },
          { status: 400 },
        );
    }

    return NextResponse.json(listDownloads());
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (id) {
      cancelQueueItem(id);
    } else {
      clearFinishedQueue();
    }

    return NextResponse.json(listDownloads());
  } catch (err) {
    return handleApiError(err);
  }
}
