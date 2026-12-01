import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "st-gdrive-test-"));
process.env.STORYTEL_DATA_DIR = tempDir;

test.after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("Google Drive credentials are encrypted on disk and status never exposes secrets", async () => {
  const {
    saveDriveCredentials,
    getDriveStatus,
    disconnectDrive,
    buildDriveAuthUrl,
  } = await import("../src/lib/gdrive");

  const status = saveDriveCredentials({
    clientId: "test-client-id.apps.googleusercontent.com",
    clientSecret: "super-secret-value",
    folderName: "My Storytel Books",
  });

  assert.equal(status.configured, true);
  assert.equal(status.connected, false);
  assert.equal(status.folderName, "My Storytel Books");
  assert.equal("clientSecret" in status, false);

  const encFile = path.join(tempDir, "gdrive.enc.json");
  assert.equal(fs.existsSync(encFile), true);
  const raw = fs.readFileSync(encFile, "utf8");
  assert.equal(raw.includes("super-secret-value"), false);

  const authUrl = buildDriveAuthUrl("http://127.0.0.1:3000");
  const parsed = new URL(authUrl);
  assert.equal(parsed.origin, "https://accounts.google.com");
  assert.equal(parsed.searchParams.get("client_id"), "test-client-id.apps.googleusercontent.com");
  assert.equal(parsed.searchParams.get("redirect_uri"), "http://127.0.0.1:3000/api/gdrive/callback");
  assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
  assert.equal(parsed.searchParams.get("access_type"), "offline");

  const cleared = disconnectDrive(true);
  assert.equal(cleared.configured, false);
  assert.equal(getDriveStatus().configured, false);
});

test("uploadStreamToDrive streams multi-chunk data via Resumable Upload without disk writes", async () => {
  const { uploadStreamToDrive } = await import("../src/lib/gdrive");

  const fullPayload = Buffer.from("A".repeat(1000) + "B".repeat(500));
  const receivedParts: Buffer[] = [];
  const seenContentRanges: Array<string | undefined> = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks);

    if (
      req.method === "POST" &&
      req.url?.startsWith("/upload/drive/v3/files?uploadType=resumable")
    ) {
      const addr = server.address() as { port: number };
      res.writeHead(200, {
        Location: `http://127.0.0.1:${addr.port}/upload-session/abc`,
      });
      res.end();
      return;
    }

    if (req.method === "PUT" && req.url === "/upload-session/abc") {
      receivedParts.push(body);
      seenContentRanges.push(req.headers["content-range"] as string | undefined);
      const totalUploaded = receivedParts.reduce((s, b) => s + b.length, 0);
      if (totalUploaded < fullPayload.length) {
        res.writeHead(308);
        res.end();
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "drive-file-123" }));
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const apiBase = `http://127.0.0.1:${addr.port}`;

  try {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(fullPayload.subarray(0, 400));
        controller.enqueue(fullPayload.subarray(400, 1100));
        controller.enqueue(fullPayload.subarray(1100));
        controller.close();
      },
    });

    const progressMarks: number[] = [];
    const result = await uploadStreamToDrive({
      accessToken: "mock-token",
      folderId: "folder-1",
      fileName: "Dune [123].mp3",
      mimeType: "audio/mpeg",
      totalBytes: fullPayload.length,
      body: stream,
      apiBase,
      chunkSize: 512,
      onProgress: (n) => progressMarks.push(n),
    });

    assert.equal(result.fileId, "drive-file-123");
    assert.equal(result.uploadedBytes, fullPayload.length);
    assert.deepEqual(Buffer.concat(receivedParts), fullPayload);
    assert.equal(seenContentRanges.length, 3);
    assert.equal(seenContentRanges[0], `bytes 0-511/${fullPayload.length}`);
    assert.equal(seenContentRanges[1], `bytes 512-1023/${fullPayload.length}`);
    assert.equal(seenContentRanges[2], `bytes 1024-1499/${fullPayload.length}`);
    assert.equal(progressMarks[progressMarks.length - 1], fullPayload.length);
  } finally {
    server.close();
  }
});

test("enqueueBulkDownloads rejects gdrive destination when Google Drive is disconnected", async () => {
  const { enqueueBulkDownloads } = await import("../src/lib/downloads");
  const { disconnectDrive } = await import("../src/lib/gdrive");

  disconnectDrive(true);

  assert.throws(
    () =>
      enqueueBulkDownloads(
        [{ bookId: "123", title: "Test", hasAudio: true }],
        "mp3",
        {} as any,
        2,
        "gdrive",
      ),
    /Google Drive bağlı değil/,
  );
});

test("ensureDriveFolder deduplicates concurrent folder creation and findDriveFile matches by bookId suffix", async () => {
  const {
    saveDriveCredentials,
    ensureDriveFolder,
    findDriveFile,
    disconnectDrive,
  } = await import("../src/lib/gdrive");

  saveDriveCredentials({
    clientId: "123456-test.apps.googleusercontent.com",
    clientSecret: "csec",
    folderName: "Storytel Client",
  });

  let folderCreateCount = 0;

  const server = http.createServer(async (req, res) => {
    const url = req.url || "";
    if (req.method === "GET" && url.startsWith("/drive/v3/files?")) {
      const parsed = new URL(`http://127.0.0.1${url}`);
      const q = parsed.searchParams.get("q") || "";
      if (q.includes("application/vnd.google-apps.folder")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ files: [] }));
        return;
      }
      if (q.includes("[999].mp3")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [{ id: "existing-999", name: "Old Title [999].mp3", size: "12345" }],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ files: [] }));
      return;
    }

    if (req.method === "POST" && url.startsWith("/drive/v3/files")) {
      folderCreateCount += 1;
      await new Promise((r) => setTimeout(r, 30));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "folder-created-1" }));
      return;
    }

    res.writeHead(500);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const apiBase = `http://127.0.0.1:${addr.port}`;

  try {
    const [f1, f2, f3] = await Promise.all([
      ensureDriveFolder("tok", apiBase),
      ensureDriveFolder("tok", apiBase),
      ensureDriveFolder("tok", apiBase),
    ]);
    assert.equal(f1, "folder-created-1");
    assert.equal(f2, "folder-created-1");
    assert.equal(f3, "folder-created-1");
    assert.equal(folderCreateCount, 1);

    const found = await findDriveFile(
      "tok",
      "folder-created-1",
      "New Title [999].mp3",
      apiBase,
      "[999].mp3",
    );
    assert.deepEqual(found, { id: "existing-999", size: 12345 });
  } finally {
    server.close();
    disconnectDrive(true);
  }
});

test("listAllDriveUploadedFiles + enqueueBulkDownloads skips already-uploaded Drive books upfront", async () => {
  const {
    saveDriveCredentials,
    saveDriveConfig,
    loadDriveConfig,
    listAllDriveUploadedFiles,
    disconnectDrive,
  } = await import("../src/lib/gdrive");
  const { enqueueBulkDownloads, clearFinishedQueue } = await import(
    "../src/lib/downloads"
  );

  saveDriveCredentials({
    clientId: "123456-test.apps.googleusercontent.com",
    clientSecret: "csec",
    folderName: "Storytel Client",
  });
  const cfg = loadDriveConfig()!;
  saveDriveConfig({ ...cfg, accessToken: "tok", expiresAt: Date.now() + 60_000 });

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/drive/v3/files?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          files: [
            { id: "df-1", name: "Already On Drive [111].mp3", size: "50000" },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const apiBase = `http://127.0.0.1:${addr.port}`;

  try {
    const driveIndex = await listAllDriveUploadedFiles("tok", apiBase);
    assert.equal(driveIndex.has("111:mp3"), true);

    const mockClient = {
      getAudioStreamUrl: async () => {
        throw new Error("Should not be called for skipped item");
      },
    } as any;

    const result = enqueueBulkDownloads(
      [
        { bookId: "111", title: "Already On Drive", hasAudio: true },
      ],
      "mp3",
      mockClient,
      1,
      "gdrive",
      driveIndex,
    );

    assert.equal(result.skippedCount, 1);
    assert.equal(result.queuedCount, 0);
    assert.equal(result.items[0].status, "skipped");
  } finally {
    server.close();
    clearFinishedQueue();
    disconnectDrive(true);
  }
});
