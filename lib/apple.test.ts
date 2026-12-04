import { describe, it, expect, afterEach } from "vitest";
import crypto from "node:crypto";
import { generateDeveloperToken, AppleConfigError } from "./apple";

// A throwaway P-256 keypair stands in for a real Apple .p8 — the signing math is
// identical, so this proves the token verifies end-to-end without needing live
// credentials. When the real .p8 arrives it slots straight in.
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
});
const privateKeyPem = privateKey
  .export({ type: "pkcs8", format: "pem" })
  .toString();

const TEAM_ID = "TEAM123456";
const KEY_ID = "KEY7890123";

function setCreds(key: string = privateKeyPem): void {
  process.env.APPLE_TEAM_ID = TEAM_ID;
  process.env.APPLE_KEY_ID = KEY_ID;
  process.env.APPLE_MUSICKIT_PRIVATE_KEY = key;
}

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, "base64url").toString());
}

describe("generateDeveloperToken", () => {
  afterEach(() => {
    delete process.env.APPLE_TEAM_ID;
    delete process.env.APPLE_KEY_ID;
    delete process.env.APPLE_MUSICKIT_PRIVATE_KEY;
  });

  it("signs a verifiable ES256 JWT with the right header and claims", () => {
    setCreds();
    const { token, expiresAt } = generateDeveloperToken();
    const [headerSeg, payloadSeg, sigSeg] = token.split(".");

    const header = decodeSegment(headerSeg);
    const payload = decodeSegment(payloadSeg);

    expect(header.alg).toBe("ES256");
    expect(header.kid).toBe(KEY_ID); // Key ID rides in the header
    expect(payload.iss).toBe(TEAM_ID); // Team ID is the issuer
    expect(payload.exp as number).toBeGreaterThan(payload.iat as number);
    expect(expiresAt).toBe((payload.exp as number) * 1000);

    // The crux: the signature must verify against the public key using the raw
    // r‖s form. If we'd left Node on its default DER encoding, this would fail —
    // and so would Apple with a 401.
    const ok = crypto.verify(
      "sha256",
      Buffer.from(`${headerSeg}.${payloadSeg}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sigSeg, "base64url"),
    );
    expect(ok).toBe(true);
  });

  it("fails verification if the payload is tampered with", () => {
    setCreds();
    const { token } = generateDeveloperToken();
    const [headerSeg, payloadSeg, sigSeg] = token.split(".");

    const forged = decodeSegment(payloadSeg);
    forged.iss = "EVILTEAM00";
    const forgedSeg = Buffer.from(JSON.stringify(forged)).toString("base64url");

    const ok = crypto.verify(
      "sha256",
      Buffer.from(`${headerSeg}.${forgedSeg}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sigSeg, "base64url"),
    );
    expect(ok).toBe(false);
  });

  it("accepts a private key with escaped \\n newlines (Vercel env style)", () => {
    // Single-line env fields flatten the PEM's newlines to literal "\n".
    setCreds(privateKeyPem.replace(/\n/g, "\\n"));
    expect(() => generateDeveloperToken()).not.toThrow();
  });

  it("throws AppleConfigError when credentials are missing", () => {
    expect(() => generateDeveloperToken()).toThrow(AppleConfigError);
  });

  it("throws AppleConfigError when the private key is malformed", () => {
    setCreds("-----BEGIN PRIVATE KEY-----\nnotarealkey\n-----END PRIVATE KEY-----");
    expect(() => generateDeveloperToken()).toThrow(AppleConfigError);
  });
});
