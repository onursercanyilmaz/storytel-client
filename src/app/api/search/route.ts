import { NextResponse } from "next/server";
import { handleApiError, requireStorytelClient } from "@/lib/api-helpers";

export async function GET(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const { searchParams } = new URL(request.url);
    const q = (searchParams.get("q") || "").trim();
    const pageToken = searchParams.get("pageToken");
    const isCategory = searchParams.get("category") === "1";
    if (!q) {
      return NextResponse.json({ results: [], nextPageToken: null });
    }
    if (isCategory && !pageToken) {
      // Fetch up to 3 pages and prioritize/filter books whose category matches
      const collected: Awaited<ReturnType<typeof auth.client.searchCatalogPage>>["results"] = [];
      const seen = new Set<string>();
      let token: string | null = null;
      for (let i = 0; i < 3; i++) {
        const page = await auth.client.searchCatalogPage(q, token);
        for (const r of page.results) {
          if (!seen.has(r.id)) {
            seen.add(r.id);
            collected.push(r);
          }
        }
        token = page.nextPageToken;
        if (!token) break;
      }
      const qLower = q.toLowerCase();
      const catMatches = collected.filter((r) =>
        (r.category || "").toLowerCase().includes(qLower),
      );
      const others = collected.filter(
        (r) => !(r.category || "").toLowerCase().includes(qLower),
      );
      return NextResponse.json({
        results: catMatches.length >= 5 ? catMatches : [...catMatches, ...others],
        nextPageToken: token,
      });
    }
    const page = await auth.client.searchCatalogPage(q, pageToken);
    return NextResponse.json(page);
  } catch (err) {
    return handleApiError(err);
  }
}
