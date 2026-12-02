/**
 * A fake GitHub API for tests. It verifies the App JWT's signature with the test key pair, so
 * tests prove the real signing code produces tokens GitHub-style verification accepts.
 */

import { generateKeyPairSync, createVerify, type KeyObject } from "node:crypto";
import type { AppCredentials, Runtime } from "../../app/services/github.js";

export const NOW = Date.parse("2026-12-02T12:00:00Z");

export interface TestKeys {
  readonly pkcs1Pem: string;
  readonly pkcs8Pem: string;
  readonly publicKey: KeyObject;
}

let cachedKeys: TestKeys | undefined;

export function testKeys(): TestKeys {
  if (!cachedKeys) {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    cachedKeys = {
      pkcs1Pem: pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
      pkcs8Pem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKey: pair.publicKey,
    };
  }
  return cachedKeys;
}

export function testCredentials(overrides: Partial<AppCredentials> = {}): AppCredentials {
  return { accountId: "acct_1", appId: "12345", privateKey: testKeys().pkcs1Pem, ...overrides };
}

/** Verify an RS256 JWT with the test public key and return its payload. */
export function verifyJwt(jwt: string): Record<string, unknown> {
  const [header, payload, signature] = jwt.split(".");
  if (!header || !payload || !signature) {
    throw new Error("malformed JWT");
  }
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  if (!verifier.verify(testKeys().publicKey, Buffer.from(signature, "base64url"))) {
    throw new Error("bad JWT signature");
  }
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
}

export interface RecordedCall {
  readonly method: string;
  readonly path: string;
  readonly auth: string | null;
  readonly body: unknown;
}

export interface FakeGitHubOptions {
  installationOwner?: string;
  installationType?: string;
  installations?: number[];
  suspended?: boolean;
  /** Override any response by "METHOD /path". */
  override?: Record<string, () => Response>;
}

/** A Runtime whose fetch answers like GitHub for one App ("acme-agents", bot ID 999). */
export function fakeGitHub(options: FakeGitHubOptions = {}) {
  const calls: RecordedCall[] = [];
  const owner = options.installationOwner ?? "acme";
  const installations = options.installations ?? [42];

  const installation = (id: number) => ({
    id,
    account: { login: owner, type: options.installationType ?? "Organization" },
    repository_selection: "all",
    permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    suspended_at: options.suspended ? "2026-01-01T00:00:00Z" : null,
  });

  const fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization");
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const path = url.pathname + url.search;
    calls.push({ method, path, auth, body });

    const override = options.override?.[`${method} ${url.pathname}`];
    if (override) {
      return override();
    }
    if (url.pathname.startsWith("/app")) {
      verifyJwt((auth ?? "").replace(/^Bearer /, ""));
    }

    if (method === "GET" && url.pathname === "/app") {
      return json({ id: 12345, slug: "acme-agents", name: "Acme Agents", owner: { login: owner } });
    }
    if (method === "GET" && url.pathname === "/app/installations") {
      return json(installations.map(installation));
    }
    const single = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
    if (method === "GET" && single) {
      const id = Number(single[1]);
      return installations.includes(id)
        ? json(installation(id))
        : json({ message: "Not Found" }, 404);
    }
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (method === "POST" && mint) {
      const request = (body ?? {}) as {
        repositories?: string[];
        permissions?: Record<string, string>;
      };
      const response: Record<string, unknown> = {
        token: "ghs_TESTTOKEN",
        expires_at: "2026-12-02T13:00:00Z",
        permissions: request.permissions ?? installation(42).permissions,
        repository_selection: request.repositories ? "selected" : "all",
      };
      if (request.repositories) {
        response["repositories"] = request.repositories.map((name) => ({
          full_name: `${owner}/${name}`,
        }));
      }
      return json(response, 201);
    }
    if (method === "GET" && url.pathname === "/users/acme-agents%5Bbot%5D") {
      return json({ id: 999, login: "acme-agents[bot]" });
    }
    if (method === "DELETE" && url.pathname === "/installation/token") {
      return new Response(null, { status: 204 });
    }
    return json({ message: "Not Found" }, 404);
  };

  const runtime: Runtime = { fetch, signal: new AbortController().signal, now: () => NOW };
  return { runtime, calls };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
