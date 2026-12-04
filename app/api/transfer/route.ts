// Creates the playlist in the user's Apple Music library.
// POST { name, description?, songIds: string[] } → 200 { playlistId, name, added, url }

import { NextResponse, type NextRequest } from "next/server";
import { AppleApiError, AppleConfigError, createLibraryPlaylist } from "@/lib/apple";
import { clearAppleSession, readAppleSession } from "@/lib/session";

export const runtime = "nodejs";

const MAX_TRACKS = 10_000;

export async function POST(request: NextRequest) {
  let body: { name?: unknown; description?: unknown; songIds?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    // handled by validation below
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description =
    typeof body.description === "string" ? body.description.trim() : "";
  const songIds = Array.isArray(body.songIds)
    ? body.songIds.filter((id): id is string => typeof id === "string" && !!id)
    : [];

  if (!name) {
    return NextResponse.json({ error: "Missing playlist name." }, { status: 400 });
  }
  if (songIds.length === 0) {
    return NextResponse.json({ error: "No tracks to transfer." }, { status: 400 });
  }
  if (songIds.length > MAX_TRACKS) {
    return NextResponse.json({ error: "Too many tracks." }, { status: 400 });
  }

  const apple = readAppleSession(request);
  if (!apple) {
    return NextResponse.json({ error: "apple_not_connected" }, { status: 401 });
  }

  try {
    const created = await createLibraryPlaylist(apple.userToken, {
      name,
      description: description || null,
      songIds,
    });
    return NextResponse.json({
      playlistId: created.id,
      name: created.name,
      added: songIds.length,
      url: `https://music.apple.com/library/playlist/${encodeURIComponent(created.id)}`,
    });
  } catch (err) {
    if (err instanceof AppleConfigError) {
      return NextResponse.json({ error: "config" }, { status: 503 });
    }
    if (err instanceof AppleApiError && (err.status === 401 || err.status === 403)) {
      const response = NextResponse.json(
        { error: "apple_not_connected" },
        { status: 401 },
      );
      clearAppleSession(response);
      return response;
    }
    console.error("[transfer] failed", err);
    return NextResponse.json(
      { error: "Apple Music couldn't create the playlist. Please try again." },
      { status: 502 },
    );
  }
}
