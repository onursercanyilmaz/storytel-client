import { NextResponse } from "next/server";
import { requireStorytelClient } from "@/lib/api-helpers";
import { getDriveStatus } from "@/lib/gdrive";

export async function GET() {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  return NextResponse.json(getDriveStatus());
}
