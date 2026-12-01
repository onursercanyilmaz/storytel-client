import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";
import {
  getDownloadSettings,
  getEffectiveDownloadsDir,
  saveDownloadSettings,
} from "@/lib/downloads";

export async function GET() {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  return NextResponse.json({
    settings: getDownloadSettings(),
    effectiveDownloadsDir: getEffectiveDownloadsDir(),
  });
}

export async function PATCH(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const body = (await request.json().catch(() => ({}))) as {
      customDownloadsDir?: string;
      organizeByBookFolder?: boolean;
    };

    const settings = saveDownloadSettings({
      customDownloadsDir: body.customDownloadsDir,
      organizeByBookFolder: body.organizeByBookFolder,
    });

    return NextResponse.json({
      ok: true,
      settings,
      effectiveDownloadsDir: getEffectiveDownloadsDir(),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
