import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";
import { buildDriveAuthUrl } from "@/lib/gdrive";

export async function GET(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const origin = new URL(request.url).origin;
    const authUrl = buildDriveAuthUrl(origin);
    return NextResponse.json({ authUrl });
  } catch (err) {
    return handleApiError(err);
  }
}
