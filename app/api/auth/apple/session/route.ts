// Apple Music user session. The browser gets a Music User Token from MusicKit JS
// `authorize()` and POSTs it here; we prove it works (storefront lookup) and
// store it in an httpOnly cookie — mirroring the Spotify session model.
// GET reports connection state; DELETE disconnects.

import { NextResponse, type NextRequest } from "next/server";
import { AppleApiError, AppleConfigError, fetchStorefront } from "@/lib/apple";
import {
  clearAppleSession,
  readAppleSession,
  writeAppleSession,
} from "@/lib/session";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const session = readAppleSession(request);
  return NextResponse.json(
    session
      ? { connected: true, storefront: session.storefront }
      : { connected: false },
  );
}

export async function POST(request: NextRequest) {
  let userToken: unknown;
  try {
    ({ userToken } = (await request.json()) as { userToken?: unknown });
  } catch {
    // no / malformed body → handled below
  }
  if (typeof userToken !== "string" || !userToken.trim()) {
    return NextResponse.json({ error: "Missing user token." }, { status: 400 });
  }

  try {
    const storefront = await fetchStorefront(userToken);
    const response = NextResponse.json({ connected: true, storefront });
    writeAppleSession(response, { userToken, storefront });
    return response;
  } catch (err) {
    if (err instanceof AppleConfigError) {
      return NextResponse.json({ error: "config" }, { status: 503 });
    }
    if (err instanceof AppleApiError && (err.status === 401 || err.status === 403)) {
      return NextResponse.json(
        { error: "Apple Music rejected the sign-in. Please try again." },
        { status: 401 },
      );
    }
    console.error("[apple session] failed", err);
    return NextResponse.json(
      { error: "Could not connect Apple Music. Please try again." },
      { status: 502 },
    );
  }
}

export async function DELETE() {
  const response = NextResponse.json({ connected: false });
  clearAppleSession(response);
  return response;
}
