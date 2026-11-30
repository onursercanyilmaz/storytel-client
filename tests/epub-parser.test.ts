import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { parseEpubBuffer, sanitizeChapterHtml } from "../src/lib/epub-parser";

/** Builds a minimal valid ZIP archive in memory (stored + deflate). */
function buildZip(files: Record<string, string>, compress = true): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.from(content, "utf8");
    const dataBuf = compress ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = compress ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, dataBuf);
    cdParts.push(cd);
    offset += local.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("parseEpubBuffer extracts Turkish chapters and strips XSS scripts", () => {
  const epub = buildZip({
    "META-INF/container.xml": `<?xml version="1.0"?>
      <container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`,
    "OEBPS/content.opf": `<package>
      <metadata><dc:title>Şeker Portakalı</dc:title></metadata>
      <manifest>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
    </package>`,
    "OEBPS/ch1.xhtml": `<html><body><h1>Bölüm 1: Ağaç</h1><p onclick="alert(1)">Merhaba dünya!</p><script>evil()</script></body></html>`,
    "OEBPS/ch2.xhtml": `<html><body><h2>Bölüm 2: İkinci Kısım</h2><p>Güneş doğarken yürüdüler.</p></body></html>`,
  });

  const parsed = parseEpubBuffer(epub);
  assert.equal(parsed.drmProtected, undefined);
  assert.equal(parsed.title, "Şeker Portakalı");
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.chapters[0].title, "Bölüm 1: Ağaç");
  assert.equal(parsed.chapters[0].html.includes("<script>"), false);
  assert.equal(parsed.chapters[0].html.includes("onclick"), false);
  assert.ok(parsed.chapters[0].html.includes("Merhaba dünya!"));
  assert.equal(parsed.chapters[1].title, "Bölüm 2: İkinci Kısım");
  assert.ok(parsed.totalChars > 20);
});

test("parseEpubBuffer detects DRM-encrypted EPUB archives", () => {
  const drmEpub = buildZip({
    "META-INF/encryption.xml": `<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>`,
    "META-INF/container.xml": `<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`,
  });

  const parsed = parseEpubBuffer(drmEpub);
  assert.equal(parsed.drmProtected, true);
  assert.equal(parsed.chapters.length, 0);
});

test("sanitizeChapterHtml enforces strict tag/attribute allowlist against XSS vectors", () => {
  const malicious = `
    <html><body>
      <h2>Güvenli Başlık</h2>
      <svg onload="alert(1)"><circle cx="10" cy="10" r="5"/></svg>
      <img src="x" onerror="1>2;alert('xss')" />
      <img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+" />
      <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" alt="kapak" onload="evil()" />
      <a href="jav&#x09;ascript:alert(1)">Kötü Link</a>
      <a href="https://storytel.com/tr" onclick="steal()">Temiz Link</a>
      <div style="background:url(javascript:alert(1))" data-secret="123" class="prose">İçerik metni</div>
      <iframe srcdoc="<script>alert(1)</script>"></iframe>
      <script>unclosed_evil()
    </body></html>
  `;

  const clean = sanitizeChapterHtml(malicious);
  assert.equal(clean.includes("<svg"), false);
  assert.equal(clean.includes("onerror"), false);
  assert.equal(clean.includes("onload"), false);
  assert.equal(clean.includes("onclick"), false);
  assert.equal(clean.includes("javascript:"), false);
  assert.equal(clean.includes("svg+xml"), false);
  assert.equal(clean.includes("style="), false);
  assert.equal(clean.includes("data-secret"), false);
  assert.equal(clean.includes("<iframe"), false);
  assert.equal(clean.includes("<script"), false);
  assert.equal(clean.includes("unclosed_evil"), false);

  // Preserves legitimate content, raster data-URI images, and safe links
  assert.ok(clean.includes("<h2>Güvenli Başlık</h2>"));
  assert.ok(clean.includes('src="data:image/png;base64,'));
  assert.ok(clean.includes('alt="kapak"'));
  assert.ok(clean.includes('href="https://storytel.com/tr"'));
  assert.ok(clean.includes('rel="noopener noreferrer"'));
  assert.ok(clean.includes('<div class="prose">İçerik metni</div>'));
});
