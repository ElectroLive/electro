// Resolves the Spotify session for an API route: reads the cookie, refreshes the
// access token if it has expired, and reports whether the cookie needs
// re-writing — so each route handler doesn't repeat the refresh dance.

import type { NextRequest } from "next/server";
import { refreshAccessToken, type SpotifySession } from "./spotify";
import { readSpotifySession } from "./session";

export type ResolvedSpotifySession =
  | { status: "ok"; session: SpotifySession; refreshed: boolean }
  | { status: "not_connected" }
  | { status: "refresh_failed" }; // refresh token is dead → caller clears the cookie

export async function resolveSpotifySession(
  request: NextRequest,
): Promise<ResolvedSpotifySession> {
  const session = readSpotifySession(request);
  if (!session) return { status: "not_connected" };
  if (Date.now() < session.expiresAt) {
    return { status: "ok", session, refreshed: false };
  }
  try {
    const refreshed = await refreshAccessToken(session.refreshToken);
    return { status: "ok", session: refreshed, refreshed: true };
  } catch (err) {
    console.error("[spotify] token refresh failed", err);
    return { status: "refresh_failed" };
  }
}
