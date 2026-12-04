"use client";

// Screen 5 — Connect Apple Music. Apple has no OAuth redirect: MusicKit JS runs
// in the browser, we hand it our developer token (from /api/auth/apple/token),
// and `authorize()` opens Apple's sign-in and returns a Music User Token. We
// then POST that token to /api/auth/apple/session, which verifies it and stores
// it in an httpOnly cookie — the same session model as the Spotify side.

import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";

interface MusicKitInstance {
  authorize(): Promise<string>;
  isAuthorized: boolean;
}
interface MusicKitGlobal {
  configure(config: {
    developerToken: string;
    app: { name: string; build: string };
  }): Promise<MusicKitInstance> | MusicKitInstance;
  getInstance(): MusicKitInstance;
}
declare global {
  interface Window {
    MusicKit?: MusicKitGlobal;
  }
}

const MUSICKIT_SRC = "https://js-cdn.music.apple.com/musickit/v3/musickit.js";

function loadMusicKit(): Promise<MusicKitGlobal> {
  return new Promise((resolve, reject) => {
    if (window.MusicKit) {
      resolve(window.MusicKit);
      return;
    }
    document.addEventListener(
      "musickitloaded",
      () =>
        window.MusicKit
          ? resolve(window.MusicKit)
          : reject(new Error("Apple's MusicKit did not initialize.")),
      { once: true },
    );
    if (document.querySelector(`script[src="${MUSICKIT_SRC}"]`)) return;
    const script = document.createElement("script");
    script.src = MUSICKIT_SRC;
    script.async = true;
    script.onerror = () =>
      reject(
        new Error("Could not load Apple's MusicKit script. Check your connection and try again."),
      );
    document.head.appendChild(script);
  });
}

type State =
  | { status: "loading" }
  | { status: "unconfigured" }
  | { status: "ready"; music: MusicKitInstance }
  | { status: "authorizing"; music: MusicKitInstance }
  | { status: "error"; message: string; music?: MusicKitInstance };

export default function ConnectDestinationPage() {
  return (
    <Suspense fallback={<Shell />}>
      <ConnectDestination />
    </Suspense>
  );
}

function ConnectDestination() {
  const router = useRouter();
  const params = useSearchParams();
  const playlistId = params.get("playlist");
  const nextHref = playlistId
    ? `/transfer/preview?playlist=${encodeURIComponent(playlistId)}`
    : "/transfer/playlists";
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Already connected? Skip straight ahead.
        const session = await fetch("/api/auth/apple/session")
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        if (session?.connected) {
          router.replace(nextHref);
          return;
        }

        const tokenRes = await fetch("/api/auth/apple/token");
        if (tokenRes.status === 503) {
          if (!cancelled) setState({ status: "unconfigured" });
          return;
        }
        if (!tokenRes.ok) throw new Error("Could not get an Apple Music developer token.");
        const tokenBody = (await tokenRes.json()) as {
          token?: string;
          developerToken?: string;
        };
        const developerToken = tokenBody.token ?? tokenBody.developerToken;
        if (!developerToken) throw new Error("The Apple developer token was empty.");

        const MusicKit = await loadMusicKit();
        await Promise.resolve(
          MusicKit.configure({ developerToken, app: { name: "SWITCH", build: "1" } }),
        );
        if (!cancelled) setState({ status: "ready", music: MusicKit.getInstance() });
      } catch (err) {
        if (!cancelled) {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : "Something went wrong.",
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router, nextHref]);

  const connect = useCallback(
    async (music: MusicKitInstance) => {
      setState({ status: "authorizing", music });
      try {
        // Opens Apple's sign-in. Must run from a click (popup blockers).
        const userToken = await music.authorize();
        const res = await fetch("/api/auth/apple/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userToken }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(
            body?.error && body.error !== "config"
              ? body.error
              : "Apple Music rejected the sign-in. Please try again.",
          );
        }
        router.push(nextHref);
      } catch (err) {
        setState({
          status: "error",
          music,
          message:
            err instanceof Error && err.message
              ? err.message
              : "You cancelled the Apple Music sign-in. No problem — tap below to try again.",
        });
      }
    },
    [router, nextHref],
  );

  const music =
    state.status === "ready" || state.status === "authorizing" || state.status === "error"
      ? state.music
      : undefined;

  return (
    <Shell>
      {state.status === "unconfigured" && (
        <Notice tone="muted">
          Apple Music isn&apos;t configured yet. Add <code>APPLE_TEAM_ID</code>,{" "}
          <code>APPLE_KEY_ID</code> and <code>APPLE_MUSICKIT_PRIVATE_KEY</code> to{" "}
          <code>.env.local</code> (see <code>.env.example</code>), then restart the dev
          server. You can still preview the match as a dry run.
        </Notice>
      )}

      {state.status === "error" && <Notice tone="error">{state.message}</Notice>}

      {state.status === "unconfigured" ? (
        <a
          href={nextHref}
          className={cn(buttonVariants({ size: "lg" }), "mt-8 h-12 w-full text-base")}
        >
          Preview the match (dry run)
        </a>
      ) : (
        <button
          type="button"
          disabled={!music || state.status === "authorizing"}
          onClick={() => music && connect(music)}
          className={cn(buttonVariants({ size: "lg" }), "mt-8 h-12 w-full text-base")}
        >
          {state.status === "loading"
            ? "Loading Apple Music…"
            : state.status === "authorizing"
              ? "Waiting for Apple…"
              : "Continue with Apple Music"}
        </button>
      )}

      <p className="mt-6 text-xs leading-relaxed text-muted-foreground">
        We never store your music data. SWITCH only adds the playlist you chose to your
        library — your Apple Music token stays in a secure, session-only cookie and is
        never saved to a database. An active Apple Music subscription is required.
      </p>
    </Shell>
  );
}

function Shell({ children }: { children?: React.ReactNode }) {
  return (
    <main className="flex min-h-[100dvh] flex-col items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm text-center">
        <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
          Step 3 of 4
        </p>
        <h1 className="mt-3 text-2xl font-semibold">Connect Apple Music</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Sign in to Apple Music so SWITCH can create the playlist in your library.
        </p>
        {children}
      </div>
    </main>
  );
}

function Notice({
  tone,
  children,
}: {
  tone: "muted" | "error";
  children: React.ReactNode;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "mt-6 rounded-lg border px-4 py-3 text-left text-sm",
        tone === "error"
          ? "border-destructive/30 bg-destructive/10 text-destructive"
          : "border-border bg-card text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}
