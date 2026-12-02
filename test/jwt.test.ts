import { describe, expect, it } from "vite-plus/test";
import { createAppJwt } from "../app/services/jwt.js";
import { privateKeyToPkcs8 } from "../app/services/pem.js";
import { NOW, testKeys, verifyJwt } from "./helpers/github.js";

describe("App JWT", () => {
  it("signs a PKCS#1 key (GitHub's format) with RS256 and the expected claims", async () => {
    const jwt = await createAppJwt("12345", testKeys().pkcs1Pem, NOW);
    const header = JSON.parse(Buffer.from(jwt.split(".")[0] ?? "", "base64url").toString());
    const payload = verifyJwt(jwt);
    const now = Math.floor(NOW / 1000);
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({ iat: now - 60, exp: now + 540, iss: 12345 });
  });

  it("accepts a PKCS#8 key and a Client ID issuer", async () => {
    const payload = verifyJwt(await createAppJwt("Iv1.abc", testKeys().pkcs8Pem, NOW));
    expect(payload["iss"]).toBe("Iv1.abc");
  });

  it("accepts keys pasted without line breaks, with literal \\n, or base64-encoded", async () => {
    const pem = testKeys().pkcs1Pem;
    const variants = [
      pem.replace(/\n/g, " "),
      pem.replace(/\n/g, "\\n"),
      Buffer.from(pem).toString("base64"),
    ];
    for (const variant of variants) {
      verifyJwt(await createAppJwt("12345", variant, NOW));
    }
  });

  it("rejects text that is not a private key", () => {
    expect(() => privateKeyToPkcs8("not a key")).toThrow(/invalid_private_key/);
    expect(() =>
      privateKeyToPkcs8("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"),
    ).toThrow(/do not match/);
  });

  it("rejects a PEM whose body is not an RSA key", async () => {
    const bogus = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";
    await expect(createAppJwt("1", bogus, NOW)).rejects.toThrow(/invalid_private_key/);
  });
});
