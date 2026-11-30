import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "st-notes-dl-test-"));
process.env.STORYTEL_DATA_DIR = tempDir;

test.after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("BookNotes CRUD supports optional timestamps, per-book filtering, and profile isolation", async () => {
  const {
    addBookNote,
    getBookNotes,
    updateBookNote,
    deleteBookNote,
  } = await import("../src/lib/local-store");

  const n1 = addBookNote(
    {
      bookId: "1001",
      bookTitle: "Ye O Kurbağayı!",
      content: "İlk iş en zor görevi bitir.",
      positionSec: 56,
      chapterTitle: "Bölüm 1",
    },
    "main",
  );
  const n2 = addBookNote(
    {
      bookId: "2002",
      bookTitle: "Dune",
      content: "Korku aklı öldürür.",
    },
    "main",
  );

  assert.equal(n1.positionSec, 56);
  assert.equal(n1.chapterTitle, "Bölüm 1");
  assert.equal(n2.positionSec, undefined);

  const book1Notes = getBookNotes("1001", "main");
  assert.equal(book1Notes.length, 1);
  assert.equal(book1Notes[0].content, "İlk iş en zor görevi bitir.");

  // Profile isolation
  assert.equal(getBookNotes("1001", "kid").length, 0);

  // Update
  const updated = updateBookNote(n1.id, "Güncellenmiş not içeriği", "main");
  assert.ok(updated);
  assert.equal(updated.content, "Güncellenmiş not içeriği");

  // Delete
  assert.equal(deleteBookNote(n1.id, "main"), true);
  assert.equal(deleteBookNote(n1.id, "main"), false);
  assert.equal(getBookNotes("1001", "main").length, 0);
  assert.equal(getBookNotes("2002", "main").length, 1);
});

test("listDownloads includes downloadsDir and filePath on downloaded MP3 entries", async () => {
  const { listDownloads } = await import("../src/lib/downloads");
  const { DOWNLOADS_DIR, ensureDataDirs } = await import("../src/lib/paths");

  ensureDataDirs();
  const sampleFile = path.join(DOWNLOADS_DIR, "Test Kitap [998877].mp3");
  fs.writeFileSync(sampleFile, Buffer.from("ID3-test-audio"));

  const res = listDownloads();
  assert.equal(res.downloadsDir, DOWNLOADS_DIR);
  const entry = res.files.find((f) => f.bookId === "998877");
  assert.ok(entry);
  assert.equal(entry.filePath, sampleFile);
  assert.equal(entry.title, "Test Kitap");
});
