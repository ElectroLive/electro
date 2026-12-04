// Mints a short-lived Apple Music *developer token* for MusicKit JS in the
// browser. This is the app-level credential (signed from our .p8); it carries no
// user data and is safe to expose — the browser needs it to start the Apple
// Music login popup and obtain a Music User Token.

import { NextResponse } from "next/server";
import { generateDeveloperToken, AppleConfigError } from "@/lib/apple";

// node:crypto (ES256 signing) requires the Node.js runtime, not Edge.
export const runtime = "nodejs";

export async function GET() {
  try {
    const { token, expiresAt } = generateDeveloperToken();
    return NextResponse.json(
      { token, expiresAt },
      // Per-request token — don't let a browser or CDN cache it.
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    if (err instanceof AppleConfigError) {
      // Mirror the Spotify "config" handling: a clear, actionable message rather
      // than a 500 when credentials simply aren't set yet.
      return NextResponse.json(
        { error: "config", detail: err.message },
        { status: 503 },
      );
    }
    console.error("[apple/token] failed to mint developer token", err);
    return NextResponse.json(
      { error: "Could not initialize Apple Music. Please try again." },
      { status: 500 },
    );
  }
}
