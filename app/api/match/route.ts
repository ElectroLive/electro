// Matches a Spotify playlist against the Apple Music catalog.
//
// POST { playlistId } →
//   200 { mode: "match",   playlist, matches, summary, skipped }
//   200 { mode: "dry-run", playlist, tracks, coverage, skipped }   ← Apple not configured yet
//   401 { error: "not_connected" }        Spotify session missing / dead
//   401 { error: "apple_not_connected" }  Apple configured but user hasn't connected

import { NextResponse, type NextRequest } from "next/server";
import {
  fetchPlaylistDetails,
  fetchPlaylistTracks,
  SpotifyApiError,
} from "@/lib/spotify";
import { resolveSpotifySession } from "@/lib/spotify-session";
import {
  clearAppleSession,
  clearSpotifySession,
  readAppleSession,
  writeSpotifySession,
} from "@/lib/session";
import {
  AppleApiError,
  isAppleConfigured,
  lookupSongsByIsrc,
  searchSongs,
} from "@/lib/apple";
import { isrcCoverage, matchPlaylist, summarize } from "@/lib/transfer";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  let playlistId: unknown;
  try {
    ({ playlistId } = (await request.json()) as { playlistId?: unknown });
  } catch {
    // handled below
  }
  if (typeof playlistId !== "string" || !playlistId) {
    return NextResponse.json({ error: "Missing playlistId." }, { status: 400 });
  }

  const spotify = await resolveSpotifySession(request);
  if (spotify.status !== "ok") {
    const response = NextResponse.json({ error: "not_connected" }, { status: 401 });
    if (spotify.status === "refresh_failed") clearSpotifySession(response);
    return response;
  }

  // Every success path persists a refreshed Spotify token back to the cookie.
  const respond = (body: unknown, init?: ResponseInit) => {
    const response = NextResponse.json(body, init);
    if (spotify.refreshed) writeSpotifySession(response, spotify.session);
    return response;
  };

  try {
    const [playlist, contents] = await Promise.all([
      fetchPlaylistDetails(spotify.session.accessToken, playlistId),
      fetchPlaylistTracks(spotify.session.accessToken, playlistId),
    ]);

    // Apple not configured yet → dry run: show what we'd match + ISRC coverage.
    if (!isAppleConfigured()) {
      return respond({
        mode: "dry-run",
        playlist,
        tracks: contents.tracks,
        coverage: isrcCoverage(contents.tracks),
        skipped: contents.skipped,
      });
    }

    const apple = readAppleSession(request);
    if (!apple) return respond({ error: "apple_not_connected" }, { status: 401 });

    const matches = await matchPlaylist(contents.tracks, {
      byIsrc: (isrcs) => lookupSongsByIsrc(apple.storefront, isrcs),
      search: (term, limit) => searchSongs(apple.storefront, term, limit),
    });

    return respond({
      mode: "match",
      playlist,
      matches,
      summary: summarize(matches),
      skipped: contents.skipped,
    });
  } catch (err) {
    if (err instanceof SpotifyApiError && err.status === 401) {
      const response = NextResponse.json({ error: "not_connected" }, { status: 401 });
      clearSpotifySession(response);
      return response;
    }
    if (err instanceof SpotifyApiError) {
      console.error("[match] spotify read failed", err);
      return respond(
        { error: "Could not read that playlist from Spotify. Please try again." },
        { status: 502 },
      );
    }
    if (err instanceof AppleApiError && (err.status === 401 || err.status === 403)) {
      const response = respond({ error: "apple_not_connected" }, { status: 401 });
      clearAppleSession(response);
      return response;
    }
    console.error("[match] failed", err);
    return respond(
      { error: "Could not match this playlist against Apple Music. Please try again." },
      { status: 502 },
    );
  }
}
