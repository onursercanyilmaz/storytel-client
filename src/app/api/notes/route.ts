import { NextResponse } from "next/server";
import { z } from "zod";
import { requireStorytelClient } from "@/lib/api-helpers";
import {
  addBookNote,
  deleteBookNote,
  getBookNotes,
  updateBookNote,
} from "@/lib/local-store";

export const dynamic = "force-dynamic";

const createSchema = z.object({
  bookId: z.string().min(1).max(120),
  bookTitle: z.string().max(200).optional(),
  content: z.string().min(1).max(5000),
  positionSec: z.number().min(0).optional(),
  chapterTitle: z.string().max(200).optional(),
});

const patchSchema = z.object({
  id: z.string().min(1).max(120),
  content: z.string().min(1).max(5000),
});

export async function GET(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const bookId = searchParams.get("bookId") || undefined;
  const notes = getBookNotes(bookId);
  return NextResponse.json({ notes });
}

export async function POST(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  const parsed = createSchema.safeParse(await request.json());
  if (!parsed.success) {
    return NextResponse.json({ error: "Geçersiz not verisi." }, { status: 400 });
  }

  const note = addBookNote(parsed.data);
  return NextResponse.json({ note }, { status: 201 });
}

export async function PATCH(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  const parsed = patchSchema.safeParse(await request.json());
  if (!parsed.success) {
    return NextResponse.json({ error: "Geçersiz güncelleme verisi." }, { status: 400 });
  }

  const note = updateBookNote(parsed.data.id, parsed.data.content);
  if (!note) {
    return NextResponse.json({ error: "Not bulunamadı." }, { status: 404 });
  }
  return NextResponse.json({ note });
}

export async function DELETE(request: Request) {
  const auth = await requireStorytelClient();
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "ID gerekli." }, { status: 400 });
  }

  const deleted = deleteBookNote(id);
  if (!deleted) {
    return NextResponse.json({ error: "Not bulunamadı." }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
