"use client";

// Screens 6–8 on one page — matching preview, transfer, done — so the user's
// choices never get lost between screens. POSTs the playlist to /api/match,
// shows what matched / needs a look / wasn't found, lets the user fix the
// doubtful ones, then POSTs the final song list to /api/transfer.
//
// Before Apple Music is configured, /api/match answers with a "dry run": the
// playlist's tracks and how many carry an ISRC (those will match exactly).

import { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";

interface Track {
  id: string;
  title: string;
  artists: string[];
  isrc?: string | null;
  durationMs?: number | null;
  album?: string | null;
}
interface Playlist {
  id: string;
  name: string;
  description: string | null;
  imageUrl: string | null;
  spotifyUrl: string | null;
  trackCount: number;
}
type Status = "matched" | "review" | "unmatched";
interface TrackMatch {
  source: Track;
  status: Status;
  confidence: number;
  best: Track | null;
  candidates: { track: Track; score: number }[];
}
interface Summary {
  total: number;
  matched: number;
  review: number;
  unmatched: number;
}
interface MatchData {
  mode: "match";
  playlist: Playlist;
  matches: TrackMatch[];
  summary: Summary;
  skipped: number;
}
interface DryRunData {
  mode: "dry-run";
  playlist: Playlist;
  tracks: Track[];
  coverage: { total: number; withIsrc: number };
  skipped: number;
}
interface TransferResult {
  playlistId: string;
  name: string;
  added: number;
  url: string;
}

type LoadState =
  | { status: "loading" }
  | { status: "spotify_not_connected" }
  | { status: "error"; message: string }
  | { status: "loaded"; data: MatchData | DryRunData };

type Phase =
  | { kind: "idle" }
  | { kind: "transferring" }
  | { kind: "done"; result: TransferResult }
  | { kind: "failed"; message: string };

export default function PreviewPage() {
  return (
    <Suspense fallback={<Frame title="Preview">{null}</Frame>}>
      <Preview />
    </Suspense>
  );
}

function Preview() {
  const router = useRouter();
  const params = useSearchParams();
  const playlistId = params.get("playlist");

  const [load, setLoad] = useState<LoadState>(() =>
    playlistId
      ? { status: "loading" }
      : { status: "error", message: "No playlist selected." },
  );
  // index in `matches` → chosen Apple song id (null = skip)
  const [choices, setChoices] = useState<Record<number, string | null>>({});
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });

  useEffect(() => {
    if (!playlistId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/match", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ playlistId }),
        });
        const body = (await res.json().catch(() => null)) as
          | MatchData
          | DryRunData
          | { error?: string }
          | null;
        if (cancelled) return;

        if (res.status === 401) {
          const error = body && "error" in body ? body.error : undefined;
          if (error === "apple_not_connected") {
            router.replace(`/transfer/connect-dest?playlist=${encodeURIComponent(playlistId)}`);
          } else {
            setLoad({ status: "spotify_not_connected" });
          }
          return;
        }
        if (!res.ok || !body || !("mode" in body)) {
          const error = body && "error" in body ? body.error : undefined;
          setLoad({
            status: "error",
            message: typeof error === "string" ? error : "Could not prepare this transfer.",
          });
          return;
        }

        if (body.mode === "match") {
          const initial: Record<number, string | null> = {};
          body.matches.forEach((m, i) => {
            initial[i] = m.status === "unmatched" ? null : (m.best?.id ?? null);
          });
          setChoices(initial);
        }
        setLoad({ status: "loaded", data: body });
      } catch {
        if (!cancelled) {
          setLoad({ status: "error", message: "Could not reach the server. Please try again." });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [playlistId, router]);

  const data = load.status === "loaded" ? load.data : null;
  const selectedIds = useMemo(() => {
    if (!data || data.mode !== "match") return [];
    return data.matches
      .map((_, i) => choices[i] ?? null)
      .filter((id): id is string => !!id);
  }, [data, choices]);

  async function transfer() {
    if (!data || data.mode !== "match" || selectedIds.length === 0) return;
    setPhase({ kind: "transferring" });
    try {
      const res = await fetch("/api/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: data.playlist.name,
          description: data.playlist.description,
          songIds: selectedIds,
        }),
      });
      const body = (await res.json().catch(() => null)) as
        | TransferResult
        | { error?: string }
        | null;
      if (res.status === 401) {
        router.replace(`/transfer/connect-dest?playlist=${encodeURIComponent(data.playlist.id)}`);
        return;
      }
      if (!res.ok || !body || !("playlistId" in body)) {
        const error = body && "error" in body ? body.error : undefined;
        setPhase({
          kind: "failed",
          message: typeof error === "string" ? error : "The transfer failed. Please try again.",
        });
        return;
      }
      setPhase({ kind: "done", result: body });
    } catch {
      setPhase({ kind: "failed", message: "Could not reach the server. Please try again." });
    }
  }

  if (load.status === "loading") {
    return (
      <Frame title="Matching your playlist…">
        <p className="text-sm text-muted-foreground">
          Reading it from Spotify and looking every track up on Apple Music. This takes a
          few seconds for a big playlist.
        </p>
        <ul className="mt-6 flex flex-col gap-2" aria-hidden="true">
          {Array.from({ length: 6 }).map((_, i) => (
            <li key={i} className="rounded-xl border border-border bg-card p-3">
              <div className="h-4 w-2/3 animate-pulse rounded bg-muted" />
              <div className="mt-2 h-3 w-1/3 animate-pulse rounded bg-muted" />
            </li>
          ))}
        </ul>
      </Frame>
    );
  }

  if (load.status === "spotify_not_connected") {
    return (
      <Frame title="Connect Spotify first">
        <Empty
          body="Your Spotify session has expired. Reconnect to pick a playlist."
          href="/transfer/connect-source"
          label="Connect Spotify"
        />
      </Frame>
    );
  }

  if (load.status === "error") {
    return (
      <Frame title="Something went wrong">
        <Empty body={load.message} href="/transfer/playlists" label="Back to playlists" />
      </Frame>
    );
  }

  const { playlist } = load.data;

  if (phase.kind === "done" && data?.mode === "match") {
    const notMoved = data.matches.length - phase.result.added;
    return (
      <Frame title="Done" playlist={playlist}>
        <div className="rounded-xl border border-border bg-card px-5 py-8 text-center">
          <p className="text-xs font-medium uppercase tracking-[0.2em] text-electro-teal">
            Transferred
          </p>
          <p className="mt-3 text-3xl font-semibold tabular-nums">{phase.result.added}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {phase.result.added === 1 ? "track is" : "tracks are"} now in Apple Music as{" "}
            <span className="text-foreground">&ldquo;{phase.result.name}&rdquo;</span>
            {notMoved > 0 && ` · ${notMoved} skipped`}
            {data.skipped > 0 && ` · ${data.skipped} local/unavailable left out`}
          </p>
          <a
            href={phase.result.url}
            target="_blank"
            rel="noreferrer"
            className={cn(buttonVariants({ size: "lg" }), "mt-6 h-12 w-full text-base")}
          >
            Open in Apple Music
          </a>
          <Link
            href="/transfer/playlists"
            className="mt-4 inline-block text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            Transfer another playlist
          </Link>
        </div>
      </Frame>
    );
  }

  if (load.data.mode === "dry-run") {
    const { tracks, coverage, skipped } = load.data;
    const pct = coverage.total ? Math.round((coverage.withIsrc / coverage.total) * 100) : 0;
    return (
      <Frame title="Dry run" playlist={playlist}>
        <div
          role="status"
          className="rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground"
        >
          Apple Music isn&apos;t configured yet, so nothing can be transferred. This is what
          SWITCH will match once it is.
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-2">
          <Stat label="Tracks" value={coverage.total} />
          <Stat label="With ISRC" value={`${coverage.withIsrc} · ${pct}%`} hint="exact matches" />
        </dl>
        {skipped > 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            {skipped} local or unavailable {skipped === 1 ? "item" : "items"} left out.
          </p>
        )}
        <ul className="mt-6 flex flex-col gap-2">
          {tracks.map((t) => (
            <li key={t.id} className="flex items-center gap-3 rounded-xl border border-border bg-card p-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{t.title}</p>
                <p className="truncate text-sm text-muted-foreground">{t.artists.join(", ")}</p>
              </div>
              <span
                className={cn(
                  "shrink-0 rounded-md px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.14em]",
                  t.isrc
                    ? "bg-electro-teal/10 text-electro-teal"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {t.isrc ? "ISRC" : "No ISRC"}
              </span>
            </li>
          ))}
        </ul>
      </Frame>
    );
  }

  // mode === "match"
  const { matches, summary, skipped } = load.data;
  const busy = phase.kind === "transferring";

  return (
    <Frame title="Check the matches" playlist={playlist}>
      <dl className="grid grid-cols-3 gap-2">
        <Stat label="Matched" value={summary.matched} tone="good" />
        <Stat label="Check" value={summary.review} tone={summary.review ? "warn" : undefined} />
        <Stat label="Not found" value={summary.unmatched} tone={summary.unmatched ? "bad" : undefined} />
      </dl>
      {skipped > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          {skipped} local or unavailable {skipped === 1 ? "item" : "items"} left out.
        </p>
      )}

      {phase.kind === "failed" && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          {phase.message}
        </div>
      )}

      <ul className="mt-6 flex flex-col gap-2 pb-28">
        {matches.map((m, i) => {
          const chosen = choices[i] ?? null;
          const showPicker = m.status !== "matched" && m.candidates.length > 0;
          const bestDiffers =
            m.status === "matched" && m.best && m.best.title !== m.source.title;
          return (
            <li key={m.source.id + i} className="rounded-xl border border-border bg-card p-3">
              <div className="flex items-start gap-3">
                <StatusDot status={chosen ? m.status : "unmatched"} skipped={!chosen} />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{m.source.title}</p>
                  <p className="truncate text-sm text-muted-foreground">
                    {m.source.artists.join(", ")}
                  </p>
                  {bestDiffers && chosen && (
                    <p className="mt-1 truncate text-xs text-muted-foreground">
                      → {m.best!.title}
                      {m.best!.album ? ` · ${m.best!.album}` : ""}
                    </p>
                  )}
                  {showPicker && (
                    <select
                      id={`choice-${i}`}
                      aria-label={`Apple Music match for ${m.source.title}`}
                      value={chosen ?? ""}
                      disabled={busy}
                      onChange={(e) =>
                        setChoices((c) => ({ ...c, [i]: e.target.value || null }))
                      }
                      className="mt-2 h-10 w-full rounded-md border border-input bg-background px-2 text-sm"
                    >
                      <option value="">Skip this track</option>
                      {m.candidates.map((c) => (
                        <option key={c.track.id} value={c.track.id}>
                          {c.track.title} — {c.track.artists.join(", ")}
                          {c.track.album ? ` · ${c.track.album}` : ""} (
                          {Math.round(c.score * 100)}%)
                        </option>
                      ))}
                    </select>
                  )}
                  {m.status === "unmatched" && m.candidates.length === 0 && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Not on Apple Music — will be skipped.
                    </p>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="fixed inset-x-0 bottom-0 border-t border-border bg-background/90 px-5 py-4 backdrop-blur">
        <div className="mx-auto w-full max-w-md">
          <button
            type="button"
            onClick={transfer}
            disabled={busy || selectedIds.length === 0}
            className={cn(buttonVariants({ size: "lg" }), "h-12 w-full text-base")}
          >
            {busy
              ? "Adding to Apple Music…"
              : `Transfer ${selectedIds.length} ${selectedIds.length === 1 ? "track" : "tracks"} to Apple Music`}
          </button>
        </div>
      </div>
    </Frame>
  );
}

function Frame({
  title,
  playlist,
  children,
}: {
  title: string;
  playlist?: Playlist;
  children: React.ReactNode;
}) {
  return (
    <main className="mx-auto w-full max-w-md px-5 py-8">
      <header className="mb-6">
        <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
          Step 4 of 4
        </p>
        <h1 className="mt-2 text-2xl font-semibold">{title}</h1>
        {playlist && (
          <div className="mt-4 flex items-center gap-3">
            {playlist.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- remote Spotify CDN art
              <img
                src={playlist.imageUrl}
                alt=""
                width={48}
                height={48}
                className="size-12 shrink-0 rounded-md object-cover"
              />
            ) : (
              <div className="size-12 shrink-0 rounded-md bg-muted" />
            )}
            <div className="min-w-0">
              <p className="truncate font-medium">{playlist.name}</p>
              <p className="truncate text-sm text-muted-foreground">
                {playlist.trackCount} {playlist.trackCount === 1 ? "track" : "tracks"} · Spotify → Apple
                Music
              </p>
            </div>
          </div>
        )}
      </header>
      {children}
    </main>
  );
}

function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: number | string;
  hint?: string;
  tone?: "good" | "warn" | "bad";
}) {
  return (
    <div className="rounded-xl border border-border bg-card px-3 py-3">
      <dt className="text-[10px] font-medium uppercase tracking-[0.18em] text-muted-foreground">
        {label}
      </dt>
      <dd
        className={cn(
          "mt-1 text-xl font-semibold tabular-nums",
          tone === "good" && "text-electro-teal",
          tone === "warn" && "text-electro-orange",
          tone === "bad" && "text-destructive",
        )}
      >
        {value}
      </dd>
      {hint && <dd className="text-[11px] text-muted-foreground">{hint}</dd>}
    </div>
  );
}

function StatusDot({ status, skipped }: { status: Status; skipped: boolean }) {
  const label = skipped ? "Skipped" : status === "matched" ? "Matched" : status === "review" ? "Check this match" : "Not found";
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        "mt-1.5 inline-block size-2.5 shrink-0 rounded-full",
        skipped
          ? "bg-muted-foreground/40"
          : status === "matched"
            ? "bg-electro-teal"
            : status === "review"
              ? "bg-electro-orange"
              : "bg-destructive",
      )}
    />
  );
}

function Empty({ body, href, label }: { body: string; href: string; label: string }) {
  return (
    <div className="rounded-xl border border-border bg-card px-5 py-10 text-center">
      <p className="mx-auto max-w-xs text-sm text-muted-foreground">{body}</p>
      <Link href={href} className={cn(buttonVariants({ size: "lg" }), "mt-6 h-11 px-5")}>
        {label}
      </Link>
    </div>
  );
}
