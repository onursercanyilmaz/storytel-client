import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "st-dl-test-"));
process.env.STORYTEL_DATA_DIR = tempDir;
process.env.STORYTEL_URL_INTERVAL_MS = "0";

test.after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("isValidBookId blocks path traversal and non-numeric IDs", async () => {
  const { isValidBookId } = await import("../src/lib/downloads");
  assert.equal(isValidBookId("123456"), true);
  assert.equal(isValidBookId("../etc/passwd"), false);
  assert.equal(isValidBookId("123/456"), false);
  assert.equal(isValidBookId("abc"), false);
  assert.equal(isValidBookId(""), false);
});

test("listDownloads, findDownloadedFile and cancelOrDeleteDownload manage local MP3s", async () => {
  const {
    findDownloadedFile,
    listDownloads,
    getDownloadStatus,
    cancelOrDeleteDownload,
  } = await import("../src/lib/downloads");
  const { DOWNLOADS_DIR, ensureDataDirs } = await import("../src/lib/paths");

  ensureDataDirs();
  const sampleFile = path.join(DOWNLOADS_DIR, "Dune [998877].mp3");
  fs.writeFileSync(sampleFile, Buffer.alloc(4096, 1));

  assert.equal(findDownloadedFile("998877"), sampleFile);
  const status = getDownloadStatus("998877");
  assert.equal(status.downloaded, true);
  assert.equal(status.bytes, 4096);

  const list = listDownloads();
  assert.equal(list.files.length, 1);
  assert.equal(list.files[0].bookId, "998877");
  assert.equal(list.files[0].title, "Dune");
  assert.equal(list.totalBytes, 4096);

  assert.equal(cancelOrDeleteDownload("998877"), true);
  assert.equal(findDownloadedFile("998877"), null);
});

test("EPUB files are listed, status-checked, and deleted by format", async () => {
  const {
    findDownloadedFile,
    listDownloads,
    getDownloadStatus,
    cancelOrDeleteDownload,
  } = await import("../src/lib/downloads");
  const { DOWNLOADS_DIR, ensureDataDirs } = await import("../src/lib/paths");

  ensureDataDirs();
  const mp3File = path.join(DOWNLOADS_DIR, "Vakıf [112233].mp3");
  const epubFile = path.join(DOWNLOADS_DIR, "Vakıf [112233].epub");
  fs.writeFileSync(mp3File, Buffer.alloc(2048, 2));
  fs.writeFileSync(epubFile, Buffer.alloc(1024, 3));

  assert.equal(findDownloadedFile("112233", "mp3"), mp3File);
  assert.equal(findDownloadedFile("112233", "epub"), epubFile);

  const status = getDownloadStatus("112233");
  assert.equal(status.downloaded, true);
  assert.equal(status.epubDownloaded, true);
  assert.equal(status.bytes, 2048);
  assert.equal(status.epubBytes, 1024);

  const list = listDownloads();
  assert.equal(list.files.some((f) => f.bookId === "112233" && f.format === "epub"), true);

  // Delete only EPUB, MP3 should remain
  assert.equal(cancelOrDeleteDownload("112233", "epub"), true);
  assert.equal(findDownloadedFile("112233", "epub"), null);
  assert.equal(findDownloadedFile("112233", "mp3"), mp3File);

  assert.equal(cancelOrDeleteDownload("112233", "mp3"), true);
});

test("enqueueBulkDownloads skips already-downloaded files and resumes .part via HTTP Range", async () => {
  const {
    enqueueBulkDownloads,
    findDownloadedFile,
    clearFinishedQueue,
    cancelOrDeleteDownload,
  } = await import("../src/lib/downloads");
  const { DOWNLOADS_DIR, ensureDataDirs } = await import("../src/lib/paths");

  ensureDataDirs();
  clearFinishedQueue();

  // Pre-existing completed file -> must be skipped without network request
  const existingMp3 = path.join(DOWNLOADS_DIR, "Existing [445566].mp3");
  fs.writeFileSync(existingMp3, Buffer.from("already-here"));

  // Pre-existing partial file (first 5 bytes of "HelloWorld!")
  const fullPayload = Buffer.from("HelloWorld!");
  const partPath = path.join(DOWNLOADS_DIR, "Resumed [778899].mp3.part");
  fs.writeFileSync(partPath, fullPayload.subarray(0, 5));

  const seenRanges: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    seenRanges.push(range);
    if (range && range.startsWith("bytes=5-")) {
      const slice = fullPayload.subarray(5);
      res.writeHead(206, {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(slice.length),
        "Content-Range": `bytes 5-${fullPayload.length - 1}/${fullPayload.length}`,
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(fullPayload.length),
    });
    res.end(fullPayload);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const mockClient = {
      getAudioStreamUrl: async (id: string) => `${baseUrl}/audio/${id}`,
      getEbookDownloadUrl: async (id: string) => `${baseUrl}/ebook/${id}`,
    } as any;

    const result = enqueueBulkDownloads(
      [
        { bookId: "445566", title: "Existing", hasEbook: false },
        { bookId: "778899", title: "Resumed", hasEbook: false },
      ],
      "mp3",
      mockClient,
      2,
    );

    assert.equal(result.skippedCount, 1);
    assert.equal(result.queuedCount, 1);

    // Wait for background worker to finish
    for (let i = 0; i < 40; i++) {
      if (findDownloadedFile("778899", "mp3")) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const finalPath = findDownloadedFile("778899", "mp3");
    assert.ok(finalPath, "Resumed MP3 should exist on disk");
    assert.deepEqual(fs.readFileSync(finalPath!), fullPayload);
    assert.equal(seenRanges.includes("bytes=5-"), true);
  } finally {
    server.close();
    cancelOrDeleteDownload("445566", "mp3");
    cancelOrDeleteDownload("778899", "mp3");
    clearFinishedQueue();
  }
});

test("enqueueBulkDownloads handles 'both' formats, respects hasAudio/hasEbook, and enforces concurrency", async () => {
  const {
    enqueueBulkDownloads,
    findDownloadedFile,
    listDownloads,
    clearFinishedQueue,
    cancelOrDeleteDownload,
  } = await import("../src/lib/downloads");
  const { ensureDataDirs } = await import("../src/lib/paths");

  ensureDataDirs();
  clearFinishedQueue();

  let currentActive = 0;
  let maxObservedActive = 0;
  const requestedPaths: string[] = [];

  const server = http.createServer(async (req, res) => {
    currentActive += 1;
    maxObservedActive = Math.max(maxObservedActive, currentActive);
    requestedPaths.push(req.url || "");
    await new Promise((r) => setTimeout(r, 40));
    currentActive -= 1;

    if (req.url?.startsWith("/ebook/")) {
      res.writeHead(200, {
        "Content-Type": "application/epub+zip",
        "Content-Length": "4",
      });
      res.end(Buffer.from("EPUB"));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Content-Length": "3",
    });
    res.end(Buffer.from("MP3"));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const mockClient = {
      getAudioStreamUrl: async (id: string) => `${baseUrl}/audio/${id}`,
      getEbookDownloadUrl: async (id: string) => `${baseUrl}/ebook/${id}`,
    } as any;

    const result = enqueueBulkDownloads(
      [
        { bookId: "1001", title: "Both Book", hasAudio: true, hasEbook: true },
        { bookId: "1002", title: "Audio Only", hasAudio: true, hasEbook: false },
        { bookId: "1003", title: "Ebook Only", hasAudio: false, hasEbook: true },
      ],
      "both",
      mockClient,
      2,
    );

    // 1001 (mp3+epub=2) + 1002 (mp3=1) + 1003 (epub=1) = 4 queued
    assert.equal(result.queuedCount, 4);
    assert.equal(result.skippedCount, 0);

    // Duplicate enqueue while queued/downloading should not add extra items
    const dup = enqueueBulkDownloads(
      [{ bookId: "1001", title: "Both Book", hasAudio: true, hasEbook: true }],
      "both",
      mockClient,
    );
    assert.equal(dup.queuedCount, 0);

    for (let i = 0; i < 60; i++) {
      const dl = listDownloads();
      if (dl.active.length === 0) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.ok(maxObservedActive <= 2, `Expected concurrency <= 2, got ${maxObservedActive}`);
    assert.ok(findDownloadedFile("1001", "mp3"));
    assert.ok(findDownloadedFile("1001", "epub"));
    assert.ok(findDownloadedFile("1002", "mp3"));
    assert.equal(findDownloadedFile("1002", "epub"), null);
    assert.equal(findDownloadedFile("1003", "mp3"), null);
    assert.ok(findDownloadedFile("1003", "epub"));
    assert.equal(requestedPaths.includes("/audio/1003"), false);
    assert.equal(requestedPaths.includes("/ebook/1002"), false);
  } finally {
    server.close();
    cancelOrDeleteDownload("1001");
    cancelOrDeleteDownload("1002");
    cancelOrDeleteDownload("1003");
    clearFinishedQueue();
  }
});

test("Bulk queue supports pause, resume with Range, cancel cleanup, 416 reset, and HTML EPUB rejection", async () => {
  const {
    enqueueBulkDownloads,
    pauseQueueItem,
    resumeQueueItem,
    cancelQueueItem,
    findDownloadedFile,
    listDownloads,
    clearFinishedQueue,
    cancelOrDeleteDownload,
  } = await import("../src/lib/downloads");
  const { DOWNLOADS_DIR, ensureDataDirs } = await import("../src/lib/paths");

  ensureDataDirs();
  clearFinishedQueue();

  const fullPayload = Buffer.alloc(64 * 1024, 0x41);
  let requestCount2001 = 0;
  let seen416Fallback = false;

  const server = http.createServer(async (req, res) => {
    const url = req.url || "";

    if (url === "/audio/2001") {
      requestCount2001 += 1;
      const range = req.headers.range;
      if (range && range.startsWith("bytes=")) {
        const start = parseInt(range.replace("bytes=", "").split("-")[0], 10);
        const slice = fullPayload.subarray(start);
        res.writeHead(206, {
          "Content-Type": "audio/mpeg",
          "Content-Length": String(slice.length),
          "Content-Range": `bytes ${start}-${fullPayload.length - 1}/${fullPayload.length}`,
        });
        res.end(slice);
        return;
      }

      // First request: stream slowly so we can pause mid-flight
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(fullPayload.length),
      });
      res.write(fullPayload.subarray(0, 16 * 1024));
      await new Promise((r) => setTimeout(r, 300));
      if (!res.destroyed) {
        res.end(fullPayload.subarray(16 * 1024));
      }
      return;
    }

    if (url === "/audio/2002") {
      // Simulate 416 Range Not Satisfiable on stale .part
      if (req.headers.range) {
        seen416Fallback = true;
        res.writeHead(416);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": "4",
      });
      res.end(Buffer.from("OKAY"));
      return;
    }

    if (url === "/ebook/2003") {
      // Simulate Storytel returning HTML instead of EPUB
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body>Not an epub</body></html>");
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Seed oversized .part for 2002 to trigger 416 fallback
    fs.writeFileSync(
      path.join(DOWNLOADS_DIR, "Range416 [2002].mp3.part"),
      Buffer.alloc(999, 0x55),
    );

    const mockClient = {
      getAudioStreamUrl: async (id: string) => `${baseUrl}/audio/${id}`,
      getEbookDownloadUrl: async (id: string) => `${baseUrl}/ebook/${id}`,
    } as any;

    enqueueBulkDownloads(
      [
        { bookId: "2001", title: "PauseResume", hasAudio: true, hasEbook: false },
        { bookId: "2002", title: "Range416", hasAudio: true, hasEbook: false },
        { bookId: "2003", title: "BadEpub", hasAudio: false, hasEbook: true },
      ],
      "both",
      mockClient,
      1,
    );

    // Wait until 2001 has started and written first chunk
    for (let i = 0; i < 40; i++) {
      const dl = listDownloads().queue.find((q) => q.id === "2001:mp3");
      if (dl && dl.status === "downloading" && dl.downloadedBytes > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(pauseQueueItem("2001:mp3"), true);

    // Wait for pause state to settle
    for (let i = 0; i < 40; i++) {
      const dl = listDownloads().queue.find((q) => q.id === "2001:mp3");
      if (dl?.status === "paused") break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const pausedItem = listDownloads().queue.find((q) => q.id === "2001:mp3");
    assert.equal(pausedItem?.status, "paused");

    // Resume 2001
    assert.equal(resumeQueueItem("2001:mp3", mockClient), true);

    // Wait for all queued items to finish
    for (let i = 0; i < 80; i++) {
      if (listDownloads().active.length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const mp3_2001 = findDownloadedFile("2001", "mp3");
    assert.ok(mp3_2001);
    assert.deepEqual(fs.readFileSync(mp3_2001!), fullPayload);
    assert.equal(requestCount2001, 2);

    const mp3_2002 = findDownloadedFile("2002", "mp3");
    assert.ok(mp3_2002);
    assert.equal(seen416Fallback, true);
    assert.equal(fs.readFileSync(mp3_2002!).toString(), "OKAY");

    const epub_2003 = findDownloadedFile("2003", "epub");
    assert.equal(epub_2003, null);
    const errItem = listDownloads().queue.find((q) => q.id === "2003:epub");
    assert.equal(errItem?.status, "error");

    // Test cancelQueueItem removes item & clears
    assert.equal(cancelQueueItem("2003:epub"), true);
    assert.equal(listDownloads().queue.some((q) => q.id === "2003:epub"), false);
  } finally {
    server.close();
    cancelOrDeleteDownload("2001");
    cancelOrDeleteDownload("2002");
    cancelOrDeleteDownload("2003");
    clearFinishedQueue();
  }
});

test("Custom download path creates a book-named folder containing both MP3 and EPUB", async () => {
  const {
    saveDownloadSettings,
    getEffectiveDownloadsDir,
    enqueueBulkDownloads,
    findDownloadedFile,
    listDownloads,
    cancelOrDeleteDownload,
    clearFinishedQueue,
  } = await import("../src/lib/downloads");

  const customRoot = path.join(tempDir, "my-custom-books");
  saveDownloadSettings({
    customDownloadsDir: customRoot,
    organizeByBookFolder: true,
  });

  assert.equal(getEffectiveDownloadsDir(), path.resolve(customRoot));

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/ebook/")) {
      res.writeHead(200, { "Content-Type": "application/epub+zip", "Content-Length": "4" });
      res.end(Buffer.from("EPUB"));
      return;
    }
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": "5" });
    res.end(Buffer.from("AUDIO"));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const mockClient = {
      getAudioStreamUrl: async (id: string) => `${baseUrl}/audio/${id}`,
      getEbookDownloadUrl: async (id: string) => `${baseUrl}/ebook/${id}`,
    } as any;

    enqueueBulkDownloads(
      [{ bookId: "556677", title: "Kürk Mantolu Madonna", hasAudio: true, hasEbook: true }],
      "both",
      mockClient,
      2,
    );

    for (let i = 0; i < 60; i++) {
      if (listDownloads().active.length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const expectedBookDir = path.join(path.resolve(customRoot), "Kürk Mantolu Madonna");
    const expectedMp3 = path.join(expectedBookDir, "Kürk Mantolu Madonna [556677].mp3");
    const expectedEpub = path.join(expectedBookDir, "Kürk Mantolu Madonna [556677].epub");

    assert.equal(fs.existsSync(expectedMp3), true);
    assert.equal(fs.existsSync(expectedEpub), true);
    assert.equal(findDownloadedFile("556677", "mp3"), expectedMp3);
    assert.equal(findDownloadedFile("556677", "epub"), expectedEpub);

    const listed = listDownloads();
    assert.equal(listed.files.some((f) => f.filePath === expectedMp3), true);
    assert.equal(listed.files.some((f) => f.filePath === expectedEpub), true);

    assert.equal(cancelOrDeleteDownload("556677"), true);
    assert.equal(fs.existsSync(expectedBookDir), false, "Empty book folder should be cleaned up");
  } finally {
    server.close();
    clearFinishedQueue();
    saveDownloadSettings({ customDownloadsDir: "", organizeByBookFolder: true });
  }
});

test("HTTP 429 auto-pauses remaining queue items and preserves error message on triggering item", async () => {
  const {
    enqueueBulkDownloads,
    listDownloads,
    cancelQueueItem,
    clearFinishedQueue,
  } = await import("../src/lib/downloads");

  clearFinishedQueue();

  let streamUrlCalls = 0;
  const mockClient = {
    getAudioStreamUrl: async () => {
      streamUrlCalls += 1;
      throw new Error("Storytel hız sınırına takıldı (HTTP 429).");
    },
  } as any;

  try {
    enqueueBulkDownloads(
      [
        { bookId: "9001", title: "First Book", hasAudio: true, hasEbook: false },
        { bookId: "9002", title: "Second Book", hasAudio: true, hasEbook: false },
        { bookId: "9003", title: "Third Book", hasAudio: true, hasEbook: false },
      ],
      "mp3",
      mockClient,
      1,
    );

    for (let i = 0; i < 40; i++) {
      const q = listDownloads().queue;
      const first = q.find((x) => x.id === "9001:mp3");
      if (first?.status === "error") break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const q = listDownloads().queue;
    const b1 = q.find((x) => x.id === "9001:mp3");
    const b2 = q.find((x) => x.id === "9002:mp3");
    const b3 = q.find((x) => x.id === "9003:mp3");

    assert.equal(b1?.status, "error");
    assert.ok(b1?.error?.includes("429"));
    assert.equal(b2?.status, "paused");
    assert.equal(b3?.status, "paused");
    assert.equal(streamUrlCalls, 1, "Remaining items must not call Storytel after 429");
  } finally {
    cancelQueueItem("9001:mp3");
    cancelQueueItem("9002:mp3");
    cancelQueueItem("9003:mp3");
    clearFinishedQueue();
  }
});
