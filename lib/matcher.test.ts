import { describe, it, expect } from "vitest";
import {
  normalizeTitle,
  normalizeArtist,
  normalizeArtists,
  diceCoefficient,
  durationScore,
  matchTrack,
  MATCH_THRESHOLDS,
  type Track,
} from "./matcher";

describe("normalizeTitle", () => {
  it("strips noise parentheticals (remaster / deluxe / edition / radio edit)", () => {
    expect(normalizeTitle("Blinding Lights (Remastered 2020)")).toBe(
      "blinding lights",
    );
    expect(normalizeTitle("Thriller (Deluxe Edition)")).toBe("thriller");
    expect(normalizeTitle("Song (Expanded Edition)")).toBe("song");
    expect(normalizeTitle("Track (Radio Edit)")).toBe("track");
    expect(normalizeTitle("Imagine (2010 Mono Remaster)")).toBe("imagine");
  });

  it("strips trailing feat / ft / featuring credits", () => {
    expect(normalizeTitle("Levitating (feat. DaBaby)")).toBe("levitating");
    expect(normalizeTitle("Stay ft. Justin Bieber")).toBe("stay");
    expect(normalizeTitle("Title featuring Someone")).toBe("title");
  });

  it("keeps meaningful parentheticals so versions don't blindly match", () => {
    expect(normalizeTitle("Song (Live)")).toBe("song live");
    expect(normalizeTitle("Song (Acoustic)")).toBe("song acoustic");
  });

  it("folds accents and unicode punctuation", () => {
    expect(normalizeTitle("Señorita")).toBe("senorita");
    expect(normalizeTitle("Beyoncé")).toBe("beyonce");
    expect(normalizeTitle("Don’t Start Now")).toBe("dont start now");
  });

  it("does not over-strip 'with', nor empty a feat-like title", () => {
    expect(normalizeTitle("With or Without You")).toBe("with or without you");
    expect(normalizeTitle("Ft. Lauderdale")).toBe("ft lauderdale");
  });
});

describe("normalizeArtist / normalizeArtists", () => {
  it("drops a leading 'the' and folds accents", () => {
    expect(normalizeArtist("The Weeknd")).toBe("weeknd");
    expect(normalizeArtist("Beyoncé")).toBe("beyonce");
  });

  it("is order-independent across multiple artists", () => {
    expect(normalizeArtists(["Dua Lipa", "Calvin Harris"])).toBe(
      normalizeArtists(["Calvin Harris", "Dua Lipa"]),
    );
  });
});

describe("diceCoefficient", () => {
  it("is 1 for identical non-empty strings, 0 for empty", () => {
    expect(diceCoefficient("blinding lights", "blinding lights")).toBe(1);
    expect(diceCoefficient("", "")).toBe(0);
  });

  it("is low for unrelated strings", () => {
    expect(diceCoefficient("sunflower", "bohemian rhapsody")).toBeLessThan(0.3);
  });
});

describe("durationScore", () => {
  it("is 1 within 3s, 0 past the decay window, neutral when unknown", () => {
    expect(durationScore(200000, 201000)).toBe(1);
    expect(durationScore(200000, 220000)).toBe(0);
    expect(durationScore(null, 200000)).toBe(0.5);
  });
});

describe("matchTrack", () => {
  const weeknd: Track = {
    id: "s",
    title: "Blinding Lights",
    artists: ["The Weeknd"],
    isrc: "USUG12000123",
    durationMs: 200040,
  };

  it("an ISRC match wins outright with full confidence", () => {
    const r = matchTrack(weeknd, [
      {
        id: "a",
        title: "Totally Different Title",
        artists: ["Someone"],
        isrc: "USUG12000123",
        durationMs: 123000,
      },
    ]);
    expect(r.status).toBe("matched");
    expect(r.confidence).toBe(1);
    expect(r.best?.isrcMatch).toBe(true);
    expect(r.best?.track.id).toBe("a");
  });

  it("prefers the ISRC hit even over a higher fuzzy-scoring candidate (case-insensitive)", () => {
    const r = matchTrack(weeknd, [
      {
        id: "fuzzyperfect",
        title: "Blinding Lights",
        artists: ["The Weeknd"],
        durationMs: 200040,
      },
      {
        id: "isrc",
        title: "Blinding Lights (Remastered)",
        artists: ["The Weeknd"],
        isrc: "usug12000123",
        durationMs: 199000,
      },
    ]);
    expect(r.best?.track.id).toBe("isrc");
    expect(r.best?.isrcMatch).toBe(true);
  });

  it("auto-accepts a strong fuzzy match", () => {
    const r = matchTrack(
      { id: "s2", title: "bad guy", artists: ["Billie Eilish"], durationMs: 194000 },
      [{ id: "d1", title: "Bad Guy", artists: ["Billie Eilish"], durationMs: 194000 }],
    );
    expect(r.status).toBe("matched");
    expect(r.confidence).toBeGreaterThanOrEqual(MATCH_THRESHOLDS.accept);
  });

  it("flags a 'different version' for review instead of auto-accepting", () => {
    const r = matchTrack(
      { id: "studio", title: "Bohemian Rhapsody", artists: ["Queen"], durationMs: 354000 },
      [
        {
          id: "live",
          title: "Bohemian Rhapsody (Live Aid)",
          artists: ["Queen"],
          durationMs: 372000,
        },
      ],
    );
    expect(r.confidence).toBeLessThan(MATCH_THRESHOLDS.accept);
    expect(r.confidence).toBeGreaterThanOrEqual(MATCH_THRESHOLDS.review);
    expect(r.status).toBe("review");
  });

  it("rejects unrelated tracks", () => {
    const r = matchTrack(
      { id: "s3", title: "Some Demo", artists: ["Nobody"], durationMs: 150000 },
      [{ id: "e1", title: "Completely Different", artists: ["Someone Else"], durationMs: 220000 }],
    );
    expect(r.status).toBe("unmatched");
    expect(r.confidence).toBeLessThan(MATCH_THRESHOLDS.review);
  });

  it("returns ranked candidates capped at 3, best first", () => {
    const r = matchTrack(weeknd, [
      { id: "x1", title: "Blinding Lights", artists: ["The Weeknd"], durationMs: 200000 },
      { id: "x2", title: "Blinding Light", artists: ["Weeknd"], durationMs: 201000 },
      { id: "x3", title: "Save Your Tears", artists: ["The Weeknd"], durationMs: 215000 },
      { id: "x4", title: "Random Noise", artists: ["Nobody"], durationMs: 100000 },
    ]);
    expect(r.candidates).toHaveLength(3);
    expect(r.candidates[0].score).toBeGreaterThanOrEqual(r.candidates[1].score);
    expect(r.candidates[1].score).toBeGreaterThanOrEqual(r.candidates[2].score);
  });

  it("returns unmatched with no best when there are no candidates", () => {
    const r = matchTrack(weeknd, []);
    expect(r.status).toBe("unmatched");
    expect(r.best).toBeNull();
    expect(r.confidence).toBe(0);
  });
});
