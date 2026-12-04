// Matching orchestration for a playlist transfer: batched ISRC lookups first,
// text search for the leftovers, then the matcher decides per track. The Apple
// calls are injected so this is unit-testable without the network.

import { matchTrack, type MatchResult, type Track } from "./matcher";

export interface CatalogLookups {
  byIsrc: (isrcs: string[]) => Promise<Map<string, Track[]>>;
  search: (term: string, limit?: number) => Promise<Track[]>;
}

// Wire-friendly match result: what the preview screen renders per track.
export interface TrackMatch {
  source: Track;
  status: MatchResult["status"];
  confidence: number;
  best: Track | null;
  candidates: { track: Track; score: number }[];
}

export interface MatchSummary {
  total: number;
  matched: number;
  review: number;
  unmatched: number;
}

export function summarize(matches: TrackMatch[]): MatchSummary {
  const summary: MatchSummary = {
    total: matches.length,
    matched: 0,
    review: 0,
    unmatched: 0,
  };
  for (const m of matches) summary[m.status]++;
  return summary;
}

// What to type into the search box when there's no ISRC hit: title + primary artist.
export function searchTerm(track: Track): string {
  return [track.title, track.artists[0]].filter(Boolean).join(" ");
}

// Share of tracks carrying an ISRC — the best predictor of match quality and the
// headline number for the dry run (before Apple Music is configured).
export function isrcCoverage(tracks: Track[]): { total: number; withIsrc: number } {
  return { total: tracks.length, withIsrc: tracks.filter((t) => !!t.isrc).length };
}

const SEARCH_CONCURRENCY = 4; // parallel text searches — polite to the API

export async function matchPlaylist(
  tracks: Track[],
  lookups: CatalogLookups,
): Promise<TrackMatch[]> {
  const isrcs = tracks.map((t) => t.isrc).filter((i): i is string => !!i);
  const byIsrc = isrcs.length ? await lookups.byIsrc(isrcs) : new Map<string, Track[]>();

  const results: TrackMatch[] = new Array(tracks.length);
  const needSearch: number[] = [];

  tracks.forEach((track, i) => {
    const hits = track.isrc ? (byIsrc.get(track.isrc.toUpperCase()) ?? []) : [];
    if (hits.length) results[i] = toTrackMatch(track, matchTrack(track, hits));
    else needSearch.push(i);
  });

  // Text-search the leftovers with bounded concurrency. A failed search just
  // leaves that track unmatched rather than failing the whole playlist.
  let cursor = 0;
  const worker = async () => {
    while (cursor < needSearch.length) {
      const i = needSearch[cursor++];
      const track = tracks[i];
      let candidates: Track[] = [];
      try {
        candidates = await lookups.search(searchTerm(track));
      } catch (err) {
        console.error("[match] search failed for", track.title, err);
      }
      results[i] = toTrackMatch(track, matchTrack(track, candidates));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SEARCH_CONCURRENCY, needSearch.length) }, worker),
  );

  return results;
}

function toTrackMatch(source: Track, result: MatchResult): TrackMatch {
  return {
    source,
    status: result.status,
    confidence: result.confidence,
    best: result.best?.track ?? null,
    candidates: result.candidates.map((c) => ({ track: c.track, score: c.score })),
  };
}
