import { describe, it, expect } from "vitest";
import { isrcCoverage, matchPlaylist, searchTerm, summarize } from "./transfer";
import { appleSongToTrack, chunkArray } from "./apple";
import { spotifyItemToTrack } from "./spotify";
import type { Track } from "./matcher";

const blinding: Track = {
  id: "sp1",
  title: "Blinding Lights",
  artists: ["The Weeknd"],
  isrc: "USUG11904206",
  durationMs: 200040,
};
const sunflower: Track = {
  id: "sp2",
  title: "Sunflower",
  artists: ["Post Malone", "Swae Lee"],
  isrc: null,
  durationMs: 158040,
};
const appleBlinding: Track = { ...blinding, id: "ap1", album: "After Hours" };
const appleSunflower: Track = {
  id: "ap2",
  title: "Sunflower",
  artists: ["Post Malone & Swae Lee"],
  isrc: "USUM71817735",
  durationMs: 157560,
  album: "Spider-Man: Into the Spider-Verse",
};

describe("matchPlaylist", () => {
  it("matches by ISRC without searching, and text-searches the rest", async () => {
    const searched: string[] = [];
    const matches = await matchPlaylist([blinding, sunflower], {
      byIsrc: async (isrcs) => {
        expect(isrcs).toEqual(["USUG11904206"]);
        return new Map([["USUG11904206", [appleBlinding]]]);
      },
      search: async (term) => {
        searched.push(term);
        return [appleSunflower];
      },
    });

    expect(matches[0].status).toBe("matched");
    expect(matches[0].confidence).toBe(1);
    expect(matches[0].best?.id).toBe("ap1");

    expect(searched).toEqual(["Sunflower Post Malone"]);
    expect(matches[1].status).toBe("matched");
    expect(matches[1].best?.id).toBe("ap2");
  });

  it("leaves a track unmatched when its search fails or finds nothing", async () => {
    const nothing: Track = { id: "sp3", title: "Nothing Here", artists: ["Nobody"] };
    const [a, b] = await matchPlaylist([sunflower, nothing], {
      byIsrc: async () => new Map(),
      search: async (term) => {
        if (term.startsWith("Sunflower")) throw new Error("boom");
        return [];
      },
    });
    expect(a.status).toBe("unmatched");
    expect(a.best).toBeNull();
    expect(b.status).toBe("unmatched");
  });

  it("keeps results in playlist order", async () => {
    const tracks = [sunflower, blinding, { ...sunflower, id: "sp4", title: "Circles" }];
    const matches = await matchPlaylist(tracks, {
      byIsrc: async () => new Map([["USUG11904206", [appleBlinding]]]),
      search: async () => [],
    });
    expect(matches.map((m) => m.source.id)).toEqual(["sp2", "sp1", "sp4"]);
  });
});

describe("summarize / searchTerm / isrcCoverage", () => {
  it("counts statuses", () => {
    const base = { source: blinding, confidence: 0, best: null, candidates: [] };
    expect(
      summarize([
        { ...base, status: "matched" },
        { ...base, status: "matched" },
        { ...base, status: "review" },
        { ...base, status: "unmatched" },
      ]),
    ).toEqual({ total: 4, matched: 2, review: 1, unmatched: 1 });
  });

  it("builds the search term from title + primary artist", () => {
    expect(searchTerm(sunflower)).toBe("Sunflower Post Malone");
    expect(searchTerm({ id: "x", title: "Solo", artists: [] })).toBe("Solo");
  });

  it("reports ISRC coverage", () => {
    expect(isrcCoverage([blinding, sunflower])).toEqual({ total: 2, withIsrc: 1 });
  });
});

describe("appleSongToTrack", () => {
  it("maps catalog attributes to a Track", () => {
    expect(
      appleSongToTrack({
        id: "1",
        attributes: {
          name: "A",
          artistName: "B",
          albumName: "C",
          durationInMillis: 1000,
          isrc: "X",
        },
      }),
    ).toEqual({ id: "1", title: "A", artists: ["B"], isrc: "X", durationMs: 1000, album: "C" });
  });

  it("tolerates missing attributes", () => {
    expect(appleSongToTrack({ id: "2" })).toEqual({
      id: "2",
      title: "",
      artists: [],
      isrc: null,
      durationMs: null,
      album: null,
    });
  });
});

describe("chunkArray", () => {
  it("splits into fixed-size chunks", () => {
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkArray([], 3)).toEqual([]);
  });
});

describe("spotifyItemToTrack", () => {
  const good = {
    track: {
      id: "t1",
      name: "Song",
      duration_ms: 123,
      is_local: false,
      type: "track" as const,
      external_ids: { isrc: "ABC" },
      artists: [{ name: "X" }, { name: "Y" }],
      album: { name: "Alb" },
    },
  };

  it("maps a normal track", () => {
    expect(spotifyItemToTrack(good)).toEqual({
      id: "t1",
      title: "Song",
      artists: ["X", "Y"],
      isrc: "ABC",
      durationMs: 123,
      album: "Alb",
    });
  });

  it("skips removed tracks, local files, episodes and id-less items", () => {
    expect(spotifyItemToTrack({ track: null })).toBeNull();
    expect(spotifyItemToTrack({ track: { ...good.track, is_local: true } })).toBeNull();
    expect(spotifyItemToTrack({ track: { ...good.track, type: "episode" } })).toBeNull();
    expect(spotifyItemToTrack({ track: { ...good.track, id: null } })).toBeNull();
  });
});
