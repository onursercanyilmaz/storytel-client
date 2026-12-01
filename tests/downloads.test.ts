import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "st-dl-test-"));
process.env.STORYTEL_DATA_DIR = tempDir;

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
