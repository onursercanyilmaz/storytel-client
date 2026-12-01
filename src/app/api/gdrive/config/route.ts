import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";
import { buildDriveAuthUrl, saveDriveCredentials } from "@/lib/gdrive";

export async function POST(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const body = (await request.json().catch(() => ({}))) as {
      clientId?: string;
      clientSecret?: string;
      folderName?: string;
      startAuth?: boolean;
    };

    const status = saveDriveCredentials({
      clientId: body.clientId || "",
      clientSecret: body.clientSecret,
      folderName: body.folderName,
    });

    const origin = new URL(request.url).origin;
    const authUrl = body.startAuth ? buildDriveAuthUrl(origin) : undefined;

    return NextResponse.json({
      ok: true,
      status,
      authUrl,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
