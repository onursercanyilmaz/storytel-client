import fs from "fs";
import path from "path";
import { NextResponse } from "next/server";
import { requireStorytelClient } from "@/lib/api-helpers";
import { DATA_DIR, ensureDataDirs } from "@/lib/paths";
import { getProfilesStore } from "@/lib/profiles";

export const dynamic = "force-dynamic";

const BACKUP_FILES = [
  "library-meta.json",
  "listening-stats.json",
  "vocabulary.json",
  "highlights.json",
  "book-notes.json",
  "playback-positions.json",
] as const;

function readJsonSafe(filePath: string): any {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function mergeLibraryMeta(existing: any, incoming: any): any {
  const curFavs: string[] = Array.isArray(existing?.favorites) ? existing.favorites : [];
  const incFavs: string[] = Array.isArray(incoming?.favorites) ? incoming.favorites : [];
  const favorites = Array.from(new Set([...curFavs, ...incFavs]));

  const curCols: any[] = Array.isArray(existing?.collections) ? existing.collections : [];
  const incCols: any[] = Array.isArray(incoming?.collections) ? incoming.collections : [];
  const mergedCols = curCols.map((c) => ({
    ...c,
    bookIds: Array.isArray(c.bookIds) ? [...c.bookIds] : [],
  }));

  for (const col of incCols) {
    if (!col || typeof col.name !== "string") continue;
    const match = mergedCols.find(
      (c) =>
        (col.id && c.id === col.id) ||
        c.name.toLowerCase() === col.name.trim().toLowerCase(),
    );
    const incIds: string[] = Array.isArray(col.bookIds) ? col.bookIds : [];
    if (match) {
      match.bookIds = Array.from(new Set([...match.bookIds, ...incIds]));
    } else {
      mergedCols.push({
        ...col,
        bookIds: Array.from(new Set(incIds)),
      });
    }
  }

  return { favorites, collections: mergedCols };
}

function mergeListeningStats(existing: any, incoming: any): any {
  const dailySeconds: Record<string, number> = {
    ...(existing?.dailySeconds && typeof existing.dailySeconds === "object"
      ? existing.dailySeconds
      : {}),
  };
  if (incoming?.dailySeconds && typeof incoming.dailySeconds === "object") {
    for (const [day, sec] of Object.entries(incoming.dailySeconds)) {
      if (typeof sec === "number" && sec > 0) {
        dailySeconds[day] = Math.max(dailySeconds[day] || 0, sec);
      }
    }
  }
  const computedTotal = Object.values(dailySeconds).reduce((a, b) => a + b, 0);
  const totalSeconds = Math.max(
    computedTotal,
    Number(existing?.totalSeconds || 0),
    Number(incoming?.totalSeconds || 0),
  );

  const recentMap = new Map<string, any>();
  for (const r of [
    ...(Array.isArray(existing?.recentBooks) ? existing.recentBooks : []),
    ...(Array.isArray(incoming?.recentBooks) ? incoming.recentBooks : []),
  ]) {
    if (!r?.id) continue;
    const prev = recentMap.get(r.id);
    if (
      !prev ||
      new Date(r.lastPlayedAt || 0).getTime() >
        new Date(prev.lastPlayedAt || 0).getTime()
    ) {
      recentMap.set(r.id, r);
    }
  }
  const recentBooks = Array.from(recentMap.values())
    .sort(
      (a, b) =>
        new Date(b.lastPlayedAt || 0).getTime() -
        new Date(a.lastPlayedAt || 0).getTime(),
    )
    .slice(0, 30);

  return {
    totalSeconds,
    dailySeconds,
    dailyGoalMinutes: existing?.dailyGoalMinutes ?? incoming?.dailyGoalMinutes,
    yearlyBookGoal: existing?.yearlyBookGoal ?? incoming?.yearlyBookGoal,
    recentBooks,
  };
}

function mergeArrayByKey(
  existing: any,
  incoming: any,
  getKey: (item: any) => string | null,
  onConflict?: (cur: any, inc: any) => any,
): any[] {
  const map = new Map<string, any>();
  const curArr = Array.isArray(existing) ? existing : [];
  const incArr = Array.isArray(incoming) ? incoming : [];

  for (const item of curArr) {
    const k = getKey(item);
    if (k) map.set(k, item);
  }
  for (const item of incArr) {
    const k = getKey(item);
    if (!k) continue;
    const prev = map.get(k);
    map.set(k, prev && onConflict ? onConflict(prev, item) : prev || item);
  }
  return Array.from(map.values());
}

function mergePositions(existing: any, incoming: any): Record<string, any> {
  const out: Record<string, any> = {
    ...(existing && typeof existing === "object" ? existing : {}),
  };
  if (incoming && typeof incoming === "object") {
    for (const [bookId, incPos] of Object.entries(incoming as Record<string, any>)) {
      if (!incPos || typeof incPos !== "object") continue;
      const curPos = out[bookId];
      if (!curPos) {
        out[bookId] = incPos;
      } else {
        const curTime = new Date(curPos.updatedAt || 0).getTime();
        const incTime = new Date(incPos.updatedAt || 0).getTime();
        if (incTime > curTime) {
          out[bookId] = incPos;
        }
      }
    }
  }
  return out;
}

export async function GET() {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  ensureDataDirs();
  const store = getProfilesStore();
  const profileData: Record<string, Record<string, unknown>> = {};

  for (const p of store.profiles) {
    const dir = path.join(DATA_DIR, "profiles", p.id);
    profileData[p.id] = {};
    for (const fname of BACKUP_FILES) {
      const parsed = readJsonSafe(path.join(dir, fname));
      if (parsed !== null) {
        profileData[p.id][fname] = parsed;
      }
    }
  }

  return NextResponse.json({
    version: 1,
    exportedAt: new Date().toISOString(),
    profilesStore: store,
    profileData,
  });
}

export async function POST(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  try {
    const body = await request.json();
    const mode: "merge" | "replace" =
      body?.mode === "replace" ? "replace" : "merge";

    if (
      !body ||
      typeof body !== "object" ||
      !body.profilesStore ||
      !Array.isArray(body.profilesStore.profiles) ||
      typeof body.profileData !== "object"
    ) {
      return NextResponse.json({ error: "Geçersiz yedek dosyası." }, { status: 400 });
    }

    ensureDataDirs();

    if (mode === "replace") {
      fs.writeFileSync(
        path.join(DATA_DIR, "profiles.json"),
        JSON.stringify(body.profilesStore, null, 2),
        "utf8",
      );
    } else {
      const currentStore = getProfilesStore();
      for (const p of body.profilesStore.profiles) {
        if (
          p?.id &&
          !currentStore.profiles.some((ep) => ep.id === p.id) &&
          currentStore.profiles.length < 5
        ) {
          currentStore.profiles.push(p);
        }
      }
      fs.writeFileSync(
        path.join(DATA_DIR, "profiles.json"),
        JSON.stringify(currentStore, null, 2),
        "utf8",
      );
    }

    const allowedFiles = new Set<string>(BACKUP_FILES);

    for (const [pid, files] of Object.entries(
      body.profileData as Record<string, Record<string, unknown>>,
    )) {
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(pid)) continue;
      const dir = path.join(DATA_DIR, "profiles", pid);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      for (const [fname, content] of Object.entries(files || {})) {
        if (!allowedFiles.has(fname)) continue;
        const targetPath = path.join(dir, fname);

        if (mode === "replace") {
          fs.writeFileSync(targetPath, JSON.stringify(content, null, 2), "utf8");
          continue;
        }

        const existing = readJsonSafe(targetPath);
        let merged: unknown = content;
        if (existing !== null) {
          if (fname === "library-meta.json") {
            merged = mergeLibraryMeta(existing, content);
          } else if (fname === "listening-stats.json") {
            merged = mergeListeningStats(existing, content);
          } else if (fname === "vocabulary.json") {
            merged = mergeArrayByKey(
              existing,
              content,
              (v) =>
                v?.word
                  ? `${String(v.word).toLowerCase()}::${String(v.bookId || "")}`
                  : v?.id || null,
              (cur, inc) => ({
                ...cur,
                mastered: Boolean(cur.mastered || inc.mastered),
              }),
            );
          } else if (fname === "highlights.json" || fname === "book-notes.json") {
            merged = mergeArrayByKey(
              existing,
              content,
              (it) => (it?.id ? String(it.id) : null),
            );
          } else if (fname === "playback-positions.json") {
            merged = mergePositions(existing, content);
          }
        }

        fs.writeFileSync(targetPath, JSON.stringify(merged, null, 2), "utf8");
      }
    }

    return NextResponse.json({ ok: true, mode });
  } catch {
    return NextResponse.json({ error: "Yedek geri yüklenemedi." }, { status: 500 });
  }
}
