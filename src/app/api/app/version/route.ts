import fs from "fs";
import path from "path";
import { NextResponse } from "next/server";

let cachedCheck: {
  checkedAt: number;
  latestVersion: string | null;
} = {
  checkedAt: 0,
  latestVersion: null,
};

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function readCurrentVersion(): string {
  try {
    const pkgPath = path.join(process.cwd(), "package.json");
    const raw = fs.readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed.version === "string" ? parsed.version : "1.0.0";
  } catch {
    return "1.0.0";
  }
}

function isNewerSemver(latest: string, current: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/, "")
      .split("-")[0]
      .split(".")
      .map((n) => parseInt(n, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return false;
}

export async function GET() {
  const currentVersion = readCurrentVersion();
  const now = Date.now();

  if (!cachedCheck.latestVersion || now - cachedCheck.checkedAt > CACHE_TTL_MS) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch("https://registry.npmjs.org/storytel-client/latest", {
        signal: controller.signal,
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      clearTimeout(timeout);

      if (res.ok) {
        const data = (await res.json()) as { version?: string };
        if (data?.version && data.version !== "0.0.0-stage") {
          cachedCheck = { checkedAt: now, latestVersion: data.version };
        }
      }
    } catch {
      // Offline or registry unreachable — fail silently
    }
  }

  const latestVersion = cachedCheck.latestVersion;
  const updateAvailable = Boolean(
    latestVersion && isNewerSemver(latestVersion, currentVersion),
  );

  return NextResponse.json({
    currentVersion,
    latestVersion,
    updateAvailable,
    npmCommand: "npm i -g storytel-client@latest",
    releaseUrl: "https://github.com/onursercanyilmaz/storytel-client/releases/latest",
  });
}
