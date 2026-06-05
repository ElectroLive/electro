import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Dev-only: we browse local dev at 127.0.0.1 (Spotify rejects "localhost" as
  // an OAuth redirect URI), so allow both hosts to load dev resources (HMR etc.)
  // without cross-origin warnings.
  allowedDevOrigins: ["127.0.0.1", "localhost"],
};

export default nextConfig;
