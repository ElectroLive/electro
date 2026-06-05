// Track matching — the core of Electro. Given a source track and a list of
// candidate tracks from the destination service, decide which candidate is the
// same recording and how confident we are.
//
// Cascade (a third, user-confirmation tier lives in the UI):
//   1. ISRC match — both Spotify and Apple expose an ISRC per track. Same ISRC
//      = same recording. Highest confidence, wins outright.
//   2. Fuzzy match — normalize title + artist (strip remaster/feat markers,
//      fold accents, drop punctuation), then score each candidate on string
//      similarity + duration proximity and classify by score.
//
// Everything here is pure and dependency-free so it's easy to unit-test and tune.

export interface Track {
  id: string;
  title: string;
  artists: string[]; // primary artist first
  isrc?: string | null;
  durationMs?: number | null;
  album?: string | null;
}

export type MatchStatus = "matched" | "review" | "unmatched";

export interface ScoredCandidate {
  track: Track;
  score: number; // 0..1 overall
  titleSimilarity: number; // 0..1
  artistSimilarity: number; // 0..1
  durationScore: number; // 0..1
  isrcMatch: boolean;
}

export interface MatchResult {
  status: MatchStatus;
  confidence: number; // 0..1 — score of the best candidate (1 for an ISRC hit)
  best: ScoredCandidate | null;
  candidates: ScoredCandidate[]; // ranked best-first, for the "did you mean?" UI
}

// ---- Tunable knobs (isolated so the matcher is easy to improve) -------------

export const MATCH_THRESHOLDS = {
  accept: 0.9, // at/above → auto-accept
  review: 0.7, // at/above → flag for user review ("different version?")
} as const;

const SCORE_WEIGHTS = {
  title: 0.55,
  artist: 0.35,
  duration: 0.1,
} as const;

const MAX_CANDIDATES = 3; // how many to surface for the confirmation tier

// Same recording, different service → durations differ by a second or two.
const DURATION_EXACT_MS = 3000;
// Past the exact window, the duration score decays linearly to 0 across this span.
const DURATION_DECAY_MS = 12000;

// ---- Normalization ----------------------------------------------------------

// "Noise" parentheticals — version/edition markers that don't change the
// underlying recording. We strip these but KEEP meaningful ones (live, acoustic,
// remix…) so a live cut doesn't silently match the studio version.
const NOISE_PARENTHETICAL =
  /[([]\s*[^)\]]*\b(remaster(ed)?|deluxe|expanded|edition|version|mono|stereo|bonus|anniversary|reissue|remastered\s*\d{4}|\d{4}\s*remaster|radio edit|single version|album version)\b[^)\]]*[)\]]/gi;

// A trailing "feat./ft./featuring …" credit — usually duplicated in the artist
// list, so it's noise for the title comparison. ("with" is deliberately omitted:
// too many real titles contain it, e.g. "With or Without You".)
const FEAT_CREDIT =
  /\s*[([{]?\s*\b(feat|ft|featuring)\b\.?\s+[^)\]}]*[)\]}]?\s*$/i;

// Map common unicode punctuation to ASCII so feat/noise detection is robust.
function foldUnicodePunctuation(input: string): string {
  return input
    .replace(/[’‘‛`´]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/[–—‐-‒―]/g, "-")
    .replace(/…/g, "...");
}

// Fold accents/diacritics: "Señorita" → "Senorita".
function foldAccents(input: string): string {
  return input.normalize("NFKD").replace(/\p{M}+/gu, "");
}

// Keep only letters and numbers, separated by single spaces.
function stripPunctuationAndCollapse(input: string): string {
  return input
    .replace(/['’‘]/g, "") // drop apostrophes so "don't" === "dont"
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function normalizeTitle(title: string): string {
  let s = foldUnicodePunctuation(title);
  s = s.replace(NOISE_PARENTHETICAL, " ");
  const withoutFeat = s.replace(FEAT_CREDIT, " ");
  // Don't let feat-stripping erase the whole title (e.g. "Ft. Lauderdale").
  if (withoutFeat.trim().length > 0) s = withoutFeat;
  s = foldAccents(s);
  s = s.toLowerCase();
  return stripPunctuationAndCollapse(s);
}

export function normalizeArtist(artist: string): string {
  let s = foldUnicodePunctuation(artist);
  s = foldAccents(s);
  s = s.toLowerCase();
  s = s.replace(/^the\s+/, ""); // "The Beatles" ≈ "Beatles"
  return stripPunctuationAndCollapse(s);
}

// Fold all artists into one normalized, order-independent bag so "A & B" and
// "B, A" compare equal.
export function normalizeArtists(artists: string[]): string {
  return artists.map(normalizeArtist).filter(Boolean).sort().join(" ");
}

// ---- String similarity (Sørensen–Dice over character bigrams) ---------------

function bigrams(input: string): Map<string, number> {
  const grams = new Map<string, number>();
  const compact = input.replace(/\s+/g, "");
  for (let i = 0; i < compact.length - 1; i++) {
    const g = compact.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  return grams;
}

export function diceCoefficient(a: string, b: string): number {
  if (a === b) return a.length > 0 ? 1 : 0;
  if (a.length < 2 || b.length < 2) return 0;
  const aGrams = bigrams(a);
  const bGrams = bigrams(b);
  let aTotal = 0;
  for (const count of aGrams.values()) aTotal += count;
  let bTotal = 0;
  let intersection = 0;
  for (const [g, count] of bGrams) {
    bTotal += count;
    const aCount = aGrams.get(g);
    if (aCount) intersection += Math.min(aCount, count);
  }
  return (2 * intersection) / (aTotal + bTotal);
}

// ---- Duration ---------------------------------------------------------------

export function durationScore(
  aMs?: number | null,
  bMs?: number | null,
): number {
  if (aMs == null || bMs == null) return 0.5; // unknown — stay neutral
  const diff = Math.abs(aMs - bMs);
  if (diff <= DURATION_EXACT_MS) return 1;
  if (diff >= DURATION_DECAY_MS) return 0;
  return 1 - (diff - DURATION_EXACT_MS) / (DURATION_DECAY_MS - DURATION_EXACT_MS);
}

// ---- Scoring ----------------------------------------------------------------

export function scoreCandidate(
  source: Track,
  candidate: Track,
): ScoredCandidate {
  const isrcMatch =
    !!source.isrc &&
    !!candidate.isrc &&
    source.isrc.toUpperCase() === candidate.isrc.toUpperCase();

  const titleSimilarity = diceCoefficient(
    normalizeTitle(source.title),
    normalizeTitle(candidate.title),
  );
  const artistSimilarity = diceCoefficient(
    normalizeArtists(source.artists),
    normalizeArtists(candidate.artists),
  );
  const dScore = durationScore(source.durationMs, candidate.durationMs);

  const score = isrcMatch
    ? 1
    : SCORE_WEIGHTS.title * titleSimilarity +
      SCORE_WEIGHTS.artist * artistSimilarity +
      SCORE_WEIGHTS.duration * dScore;

  return {
    track: candidate,
    score,
    titleSimilarity,
    artistSimilarity,
    durationScore: dScore,
    isrcMatch,
  };
}

function classify(score: number): MatchStatus {
  if (score >= MATCH_THRESHOLDS.accept) return "matched";
  if (score >= MATCH_THRESHOLDS.review) return "review";
  return "unmatched";
}

// Match a source track against destination candidates. An exact ISRC hit wins
// outright; otherwise the best fuzzy score decides, with the top few candidates
// returned for the user-confirmation tier.
export function matchTrack(source: Track, candidates: Track[]): MatchResult {
  if (candidates.length === 0) {
    return { status: "unmatched", confidence: 0, best: null, candidates: [] };
  }

  const scored = candidates
    .map((candidate) => scoreCandidate(source, candidate))
    .sort((a, b) => b.score - a.score);

  // Prefer an ISRC hit even if another candidate edged it out on fuzzy score.
  const isrcHit = scored.find((c) => c.isrcMatch);
  const best = isrcHit ?? scored[0];

  return {
    status: isrcHit ? "matched" : classify(best.score),
    confidence: best.score,
    best,
    candidates: scored.slice(0, MAX_CANDIDATES),
  };
}
