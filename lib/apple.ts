// Apple Music (MusicKit) client + developer-token signing.
//
// Auth model — deliberately different from Spotify's. Apple doesn't hand you a
// token in exchange for a client secret; instead you SIGN your own short-lived
// "developer token" (an ES256-signed JWT) using a private key (.p8) downloaded
// once from the Apple Developer portal. That token authenticates *your app* to
// the Apple Music API and is what MusicKit JS needs in the browser to start the
// user-login popup.
//
// Two tokens are involved end to end:
//   1. Developer token  — signed here, server-side, from Team ID + Key ID + .p8.
//                         Identifies the app. Safe to expose to the browser; it
//                         cannot read user data on its own. Apple caps its TTL at
//                         ~6 months.
//   2. Music User Token — obtained later in the browser via MusicKit JS
//                         `authorize()` once the user logs in. Grants access to
//                         that user's library. (Built in the connect milestone.)
//
// We sign with Node's built-in `crypto` (ES256 / P-256) rather than pulling in a
// JWT dependency — per CLAUDE.md, solve it with the stack we already have. The
// one ES256 footgun is signature encoding: a JWT wants the raw 64-byte r‖s pair,
// NOT the DER form Node emits by default, which is exactly what
// `dsaEncoding: "ieee-p1363"` produces. Getting this wrong is the classic Apple
// "401 invalid developer token".

import type { Track } from "./matcher";

import crypto from "node:crypto";

// Thrown when the Apple credentials aren't set (or the key can't be parsed), so
// callers can show a helpful "configure Apple Music" message instead of a 500.
export class AppleConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppleConfigError";
  }
}

// Thrown for non-2xx responses from the Apple Music API, carrying the HTTP status
// so callers can react (e.g. clear the user token on 401). Used by the catalog /
// library calls added in the connect + transfer milestones.
export class AppleApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "AppleApiError";
    this.status = status;
  }
}

interface AppleConfig {
  teamId: string;
  keyId: string;
  privateKey: string; // PEM contents of the .p8 file
}

// Reads Apple credentials from the environment. Empty/unset values are treated as
// "not configured" and raise AppleConfigError.
export function getAppleConfig(): AppleConfig {
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  const keyId = process.env.APPLE_KEY_ID?.trim();

  // The .p8 is multi-line PEM. Pasted into .env.local it keeps real newlines, but
  // single-line env fields (e.g. Vercel) flatten them to the literal two-char
  // "\n" — restore real newlines before the key reaches the PEM parser so both
  // forms work.
  const rawKey = process.env.APPLE_MUSICKIT_PRIVATE_KEY;
  const privateKey = rawKey ? rawKey.replace(/\\n/g, "\n").trim() : undefined;

  if (!teamId || !keyId || !privateKey) {
    throw new AppleConfigError(
      "Apple Music credentials are not set. Add APPLE_TEAM_ID, APPLE_KEY_ID and " +
        "APPLE_MUSICKIT_PRIVATE_KEY to .env.local (see .env.example), then " +
        "restart the dev server.",
    );
  }

  return { teamId, keyId, privateKey };
}

// Apple caps developer-token lifetime at ~6 months. We mint a fresh, short-lived
// token per request instead — signing is sub-millisecond, and a shorter window
// limits exposure of the token we hand to the browser.
const DEVELOPER_TOKEN_TTL_SECONDS = 60 * 60 * 12; // 12 hours

export interface DeveloperToken {
  token: string;
  expiresAt: number; // epoch milliseconds
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

// Signs an Apple Music developer token (ES256 JWT) from the configured Team ID,
// Key ID and .p8 private key. The token's `kid` header is the Key ID and its
// `iss` claim is the Team ID, per Apple's spec.
export function generateDeveloperToken(): DeveloperToken {
  const { teamId, keyId, privateKey } = getAppleConfig();

  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + DEVELOPER_TOKEN_TTL_SECONDS;

  const header = { alg: "ES256", kid: keyId };
  const payload = { iss: teamId, iat: issuedAt, exp: expiresAt };

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(
    JSON.stringify(payload),
  )}`;

  let signature: Buffer;
  try {
    signature = crypto.sign("sha256", Buffer.from(signingInput), {
      key: privateKey,
      // ES256 JWTs use the raw 64-byte r‖s signature, NOT the DER form Node
      // emits by default. This is THE Apple-token footgun.
      dsaEncoding: "ieee-p1363",
    });
  } catch (err) {
    throw new AppleConfigError(
      "Could not sign the Apple developer token — the private key looks " +
        "malformed. Make sure APPLE_MUSICKIT_PRIVATE_KEY holds the full " +
        "contents of your .p8 file, including the BEGIN/END lines. " +
        `(${(err as Error).message})`,
    );
  }

  return {
    token: `${signingInput}.${base64url(signature)}`,
    expiresAt: expiresAt * 1000,
  };
}

// ---- Apple Music API client --------------------------------------------------
//
// Two auth headers. `Authorization: Bearer <developer token>` identifies the app
// and is enough for catalog reads. `Music-User-Token` (from MusicKit JS
// `authorize()` in the browser, stored in our httpOnly cookie) identifies the
// user for library reads/writes.

const API_BASE = "https://api.music.apple.com";

// True when the Apple credentials are present — lets callers offer a graceful
// "dry run" instead of failing before the account is set up.
export function isAppleConfigured(): boolean {
  try {
    getAppleConfig();
    return true;
  } catch (err) {
    if (err instanceof AppleConfigError) return false;
    throw err;
  }
}

interface AppleFetchOptions {
  userToken?: string;
  method?: "GET" | "POST";
  body?: unknown;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function appleErrorDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as {
      errors?: { title?: string; detail?: string }[];
    };
    return (
      body.errors?.[0]?.detail || body.errors?.[0]?.title || `HTTP ${res.status}`
    );
  } catch {
    return `HTTP ${res.status}`;
  }
}

// Authenticated request against the Apple Music API, with one polite retry on a
// 429 (honoring Retry-After) — mirrors the Spotify client. A fresh developer
// token is minted per call; signing is sub-millisecond.
async function appleFetch<T>(
  path: string,
  options: AppleFetchOptions = {},
): Promise<T> {
  const { token } = generateDeveloperToken();
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (options.userToken) headers["Music-User-Token"] = options.userToken;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: "no-store",
    });

    if (res.status === 429 && attempt === 0) {
      const retryAfter = Number(res.headers.get("Retry-After") ?? "1");
      await sleep(Math.min(Number.isFinite(retryAfter) ? retryAfter : 1, 5) * 1000);
      continue;
    }

    if (!res.ok) throw new AppleApiError(res.status, await appleErrorDetail(res));
    if (res.status === 204) return undefined as unknown as T;
    return (await res.json()) as T;
  }

  throw new AppleApiError(429, "Apple Music is rate-limiting requests. Please try again.");
}

// Apple's catalog song object, trimmed to what matching needs.
export interface AppleSong {
  id: string;
  attributes?: {
    name?: string;
    artistName?: string;
    albumName?: string;
    durationInMillis?: number;
    isrc?: string;
    url?: string;
  };
}

export function appleSongToTrack(song: AppleSong): Track {
  const a = song.attributes ?? {};
  return {
    id: song.id,
    title: a.name ?? "",
    artists: a.artistName ? [a.artistName] : [],
    isrc: a.isrc ?? null,
    durationMs: a.durationInMillis ?? null,
    album: a.albumName ?? null,
  };
}

// The user's storefront (country code, e.g. "us" or "sg"). Catalog lookups must
// use it so we only match songs actually available in their region. Also our
// cheapest way to prove a Music User Token works.
export async function fetchStorefront(userToken: string): Promise<string> {
  const data = await appleFetch<{ data?: { id: string }[] }>("/v1/me/storefront", {
    userToken,
  });
  const id = data.data?.[0]?.id;
  if (!id) throw new AppleApiError(502, "Apple Music did not return a storefront.");
  return id;
}

export function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const ISRC_LOOKUP_BATCH = 20; // comma-separated ISRCs per catalog request

// Catalog lookup by ISRC — the highest-confidence path. One ISRC can map to
// several catalog songs (the same recording on different albums), so the result
// is a list per ISRC; the matcher picks among them.
export async function lookupSongsByIsrc(
  storefront: string,
  isrcs: string[],
): Promise<Map<string, Track[]>> {
  const result = new Map<string, Track[]>();
  const unique = [...new Set(isrcs.map((i) => i.toUpperCase()).filter(Boolean))];

  for (const batch of chunkArray(unique, ISRC_LOOKUP_BATCH)) {
    const data = await appleFetch<{ data?: AppleSong[] }>(
      `/v1/catalog/${encodeURIComponent(storefront)}/songs?filter[isrc]=${encodeURIComponent(batch.join(","))}`,
    );
    for (const song of data.data ?? []) {
      const track = appleSongToTrack(song);
      const key = track.isrc?.toUpperCase();
      if (!key) continue;
      const list = result.get(key) ?? [];
      list.push(track);
      result.set(key, list);
    }
  }

  return result;
}

// Catalog text search — the fallback when there's no ISRC hit.
export async function searchSongs(
  storefront: string,
  term: string,
  limit = 5,
): Promise<Track[]> {
  const params = new URLSearchParams({ term, types: "songs", limit: String(limit) });
  const data = await appleFetch<{ results?: { songs?: { data?: AppleSong[] } } }>(
    `/v1/catalog/${encodeURIComponent(storefront)}/search?${params.toString()}`,
  );
  return (data.results?.songs?.data ?? []).map(appleSongToTrack);
}

export const LIBRARY_ADD_BATCH = 25; // songs per add-tracks request (conservative)

export interface CreatedPlaylist {
  id: string; // library playlist id ("p.…")
  name: string;
}

// Creates a playlist in the user's library and fills it in batches: the create
// call takes the first batch, the rest go through the add-tracks endpoint.
export async function createLibraryPlaylist(
  userToken: string,
  input: { name: string; description?: string | null; songIds: string[] },
): Promise<CreatedPlaylist> {
  const [first = [], ...rest] = chunkArray(input.songIds, LIBRARY_ADD_BATCH);
  const toRefs = (ids: string[]) => ids.map((id) => ({ id, type: "songs" as const }));

  const created = await appleFetch<{
    data?: { id: string; attributes?: { name?: string } }[];
  }>("/v1/me/library/playlists", {
    userToken,
    method: "POST",
    body: {
      attributes: {
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
      },
      ...(first.length ? { relationships: { tracks: { data: toRefs(first) } } } : {}),
    },
  });

  const playlist = created.data?.[0];
  if (!playlist?.id) {
    throw new AppleApiError(502, "Apple Music did not return the new playlist.");
  }

  for (const batch of rest) {
    await appleFetch<void>(
      `/v1/me/library/playlists/${encodeURIComponent(playlist.id)}/tracks`,
      { userToken, method: "POST", body: { data: toRefs(batch) } },
    );
  }

  return { id: playlist.id, name: playlist.attributes?.name ?? input.name };
}
