import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";

export async function GET(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const { searchParams } = new URL(request.url);
    const q = (searchParams.get("q") || "").trim();
    const pageToken = searchParams.get("pageToken");
    if (!q) {
      return NextResponse.json({ results: [], nextPageToken: null });
    }
    const page = await auth.client.searchCatalogPage(q, pageToken);
    return NextResponse.json(page);
  } catch (err) {
    return handleApiError(err);
  }
}
