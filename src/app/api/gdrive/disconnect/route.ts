import { NextResponse } from "next/server";
import { requireStorytelClient } from "@/lib/api-helpers";
import { disconnectDrive } from "@/lib/gdrive";

export async function DELETE(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  const clearCredentials =
    new URL(request.url).searchParams.get("clearCredentials") === "1";
  const status = disconnectDrive(clearCredentials);
  return NextResponse.json({ ok: true, status });
}
