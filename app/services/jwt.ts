/**
 * The short-lived RS256 JWT a GitHub App uses to call `/app/...` endpoints.
 *
 * The JWT lives only inside this module's callers. It is never returned from a tool, stored or
 * logged. GitHub accepts at most 10 minutes of lifetime; we back-date `iat` by 60 seconds to
 * tolerate small clock drift, as GitHub recommends, and stay well under the limit.
 * https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
 */

import { BrokerError } from "./errors.js";
import { privateKeyToPkcs8 } from "./pem.js";

const BACKDATE_SECONDS = 60;
const LIFETIME_SECONDS = 9 * 60;

/**
 * `appId` may be the numeric App ID or the Client ID (`Iv1...`); GitHub accepts both as `iss`.
 * `nowMs` is passed in so tests can pin the clock.
 */
export async function createAppJwt(
  appId: string,
  privateKey: string,
  nowMs: number,
): Promise<string> {
  const issuer = appId.trim();
  if (!issuer) {
    throw new BrokerError(
      "invalid_input",
      "The linked GitHub App account has no App ID or Client ID.",
    );
  }
  const now = Math.floor(nowMs / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iat: now - BACKDATE_SECONDS,
    exp: now + LIFETIME_SECONDS,
    // A numeric App ID is sent as a number, like GitHub's own examples; a Client ID as a string.
    iss: /^\d+$/.test(issuer) ? Number(issuer) : issuer,
  };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const key = await importSigningKey(privateKey);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

async function importSigningKey(privateKey: string): Promise<CryptoKey> {
  const pkcs8 = privateKeyToPkcs8(privateKey);
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      pkcs8,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new BrokerError(
      "invalid_private_key",
      "The linked GitHub App private key is not a valid RSA key. Reconnect the GitHub App account in Executor with the .pem file contents.",
    );
  }
}

function base64UrlJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
