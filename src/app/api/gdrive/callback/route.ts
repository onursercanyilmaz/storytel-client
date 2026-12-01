import { NextResponse } from "next/server";
import { exchangeDriveCode } from "@/lib/gdrive";

function renderCallbackHtml(ok: boolean, message: string): NextResponse {
  const safeMsg = message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  const html = `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8" />
  <title>Google Drive Bağlantısı</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #141210; color: #f5f2ef; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { max-width: 420px; padding: 28px; border-radius: 20px; background: #1e1b18; border: 1px solid #2e2925; text-align: center; }
    h1 { font-size: 18px; margin: 0 0 10px; color: ${ok ? "#34d399" : "#f87171"}; }
    p { font-size: 13px; color: #b8b0a8; line-height: 1.5; margin: 0 0 18px; }
    button { background: #ff5500; color: #fff; border: 0; border-radius: 999px; padding: 10px 20px; font-weight: 700; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${ok ? "Google Drive Bağlandı" : "Bağlantı Başarısız"}</h1>
    <p>${safeMsg}</p>
    <button onclick="window.close(); location.href='/';">Pencereyi Kapat</button>
  </div>
  <script>
    try {
      if (window.opener) {
        window.opener.postMessage({ type: "storytel-gdrive-auth", ok: ${ok}, message: ${JSON.stringify(message)} }, window.location.origin);
      }
    } catch (e) {}
    ${ok ? "setTimeout(() => { window.close(); }, 1200);" : ""}
  </script>
</body>
</html>`;

  return new NextResponse(html, {
    status: ok ? 200 : 400,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const error = url.searchParams.get("error");
  if (error) {
    return renderCallbackHtml(false, `Google yetkilendirmesi reddedildi: ${error}`);
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    return renderCallbackHtml(false, "Eksik OAuth code veya state parametresi.");
  }

  try {
    const status = await exchangeDriveCode(code, state, url.origin);
    return renderCallbackHtml(
      true,
      status.email
        ? `${status.email} hesabı bağlandı. Bu pencereyi kapatabilirsiniz.`
        : "Google Drive bağlantısı tamamlandı. Bu pencereyi kapatabilirsiniz.",
    );
  } catch (err: any) {
    return renderCallbackHtml(
      false,
      err?.message || "Google Drive bağlantısı tamamlanamadı.",
    );
  }
}
