import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedSession } from "@/lib/session";

export const dynamic = "force-dynamic";

function isPrivateLocalIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return false;

  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export async function POST(req: NextRequest) {
  const session = await getAuthenticatedSession();
  if (!session) {
    return NextResponse.json(
      { error: "Önce bilgisayarda oturum açmalısınız." },
      { status: 401 },
    );
  }

  let body: { tvUrl?: string; url?: string } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Geçersiz istek gövdesi." }, { status: 400 });
  }

  const rawUrl = (body.tvUrl || body.url || "").trim();
  if (!rawUrl) {
    return NextResponse.json(
      { error: "TV eşleştirme adresi boş olamaz." },
      { status: 400 },
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return NextResponse.json(
      { error: "Geçerli bir TV adresi girin (ör. http://192.168.1.45:54321/?t=...)." },
      { status: 400 },
    );
  }

  if (parsed.protocol !== "http:" || !isPrivateLocalIpv4(parsed.hostname)) {
    return NextResponse.json(
      { error: "Güvenlik nedeniyle yalnızca yerel ağdaki (192.168.x.x / 10.x.x.x / 172.16-31.x.x / 127.0.0.1) TV adreslerine izin verilir." },
      { status: 400 },
    );
  }

  const portNum = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return NextResponse.json({ error: "Geçersiz port numarası." }, { status: 400 });
  }

  const token = parsed.searchParams.get("t")?.trim() || "";
  if (!token) {
    return NextResponse.json(
      { error: "TV adresinde eşleştirme jetonu (?t=...) eksik." },
      { status: 400 },
    );
  }

  const targetEndpoint = `${parsed.origin}/pair/session?t=${encodeURIComponent(token)}`;
  const payload = {
    authMode: session.authMode,
    email: session.email,
    sso: session.sso,
    legacy: session.legacy,
  };

  try {
    const res = await fetch(targetEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      email?: string;
      authMode?: string;
      error?: string;
    };

    if (!res.ok) {
      return NextResponse.json(
        { error: data.error || `TV yanıtı başarısız (${res.status}).` },
        { status: res.status >= 400 && res.status < 500 ? res.status : 502 },
      );
    }

    return NextResponse.json({
      ok: true,
      email: data.email || session.email,
      authMode: data.authMode || session.authMode,
    });
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : "TV'ye ulaşılamadı. Aynı Wi-Fi ağında olduğunuzdan emin olun.";
    return NextResponse.json(
      { error: `TV'ye bağlanılamadı: ${msg}` },
      { status: 502 },
    );
  }
}
