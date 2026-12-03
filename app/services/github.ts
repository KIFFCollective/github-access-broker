/**
 * The few GitHub REST calls the broker makes, with errors mapped to BrokerError codes.
 *
 * Every `/app/...` call authenticates with a fresh App JWT built from the linked account. The
 * JWT and the App private key never leave this module. Responses are reduced to the fields the
 * broker uses so nothing unexpected flows back to callers.
 */

import { BrokerError } from "./errors.js";
import { createAppJwt } from "./jwt.js";

export const GITHUB_API = "https://api.github.com";
// VERIFY on upgrades: GitHub's REST API version header. https://docs.github.com/en/rest/about-the-rest-api/api-versions
export const GITHUB_API_VERSION = "2022-11-28";

/** The linked Executor account, reduced to what minting needs. */
export interface AppCredentials {
  /** Executor's account ID, recorded on identities as `github_app_account_id`. */
  readonly accountId: string;
  /** Numeric App ID or Client ID. */
  readonly appId: string;
  readonly privateKey: string;
  readonly defaultInstallationId?: number | undefined;
}

/** Network and clock capabilities, passed in so services stay testable without Executor. */
export interface Runtime {
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly signal: AbortSignal;
  readonly now: () => number;
}

export interface GitHubAppInfo {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly ownerLogin: string | undefined;
}

export interface InstallationInfo {
  readonly id: number;
  readonly accountLogin: string;
  /** "Organization" or "User". */
  readonly accountType: string;
  readonly repositorySelection: string;
  readonly permissions: Readonly<Record<string, string>>;
  readonly suspended: boolean;
}

export interface InstallationToken {
  readonly token: string;
  readonly expiresAt: string;
  readonly permissions: Readonly<Record<string, string>>;
  /** Full names (`org/repo`) when the token is limited to repositories; empty for all. */
  readonly repositories: readonly string[];
  readonly repositorySelection: string;
}

export interface TokenRequest {
  /** Repository names without the owner, as GitHub's API expects. */
  readonly repositories?: readonly string[] | undefined;
  readonly permissions?: Readonly<Record<string, string>> | undefined;
}

const BASE_HEADERS = {
  accept: "application/vnd.github+json",
  "x-github-api-version": GITHUB_API_VERSION,
  "user-agent": "github-access-broker",
};

export async function getApp(creds: AppCredentials, rt: Runtime): Promise<GitHubAppInfo> {
  const body = await appRequest(creds, rt, "GET", "/app", undefined, "read the GitHub App");
  const owner = asRecord(body["owner"]);
  return {
    id: asNumber(body["id"]),
    slug: asString(body["slug"]),
    name: asString(body["name"]),
    ownerLogin: typeof owner["login"] === "string" ? owner["login"] : undefined,
  };
}

export async function getInstallation(
  creds: AppCredentials,
  rt: Runtime,
  installationId: number,
): Promise<InstallationInfo> {
  const body = await appRequest(
    creds,
    rt,
    "GET",
    `/app/installations/${installationId}`,
    undefined,
    `read installation ${installationId}`,
  );
  return toInstallation(body);
}

export async function listInstallations(
  creds: AppCredentials,
  rt: Runtime,
): Promise<InstallationInfo[]> {
  const body = await appRequest(
    creds,
    rt,
    "GET",
    "/app/installations?per_page=100",
    undefined,
    "list installations",
  );
  return Array.isArray(body) ? body.map((item) => toInstallation(asRecord(item))) : [];
}

export async function createInstallationToken(
  creds: AppCredentials,
  rt: Runtime,
  installationId: number,
  request: TokenRequest,
): Promise<InstallationToken> {
  const payload: Record<string, unknown> = {};
  if (request.repositories && request.repositories.length > 0) {
    payload["repositories"] = request.repositories;
  }
  if (request.permissions && Object.keys(request.permissions).length > 0) {
    payload["permissions"] = request.permissions;
  }
  const body = await appRequest(
    creds,
    rt,
    "POST",
    `/app/installations/${installationId}/access_tokens`,
    payload,
    `mint a token for installation ${installationId}`,
  );
  const repositories = Array.isArray(body["repositories"])
    ? body["repositories"].map((repo) => asString(asRecord(repo)["full_name"]))
    : [];
  return {
    token: asString(body["token"]),
    expiresAt: asString(body["expires_at"]),
    permissions: asStringRecord(body["permissions"]),
    repositories,
    repositorySelection:
      typeof body["repository_selection"] === "string" ? body["repository_selection"] : "selected",
  };
}

/**
 * Revoke an installation token. Used by `health_check`, which mints a throwaway token to prove
 * minting works and must not leave it alive.
 */
export async function revokeInstallationToken(token: string, rt: Runtime): Promise<void> {
  const response = await rt.fetch(`${GITHUB_API}/installation/token`, {
    method: "DELETE",
    headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` },
    signal: rt.signal,
  });
  if (response.status !== 204) {
    throw await toBrokerError(response, "revoke the health-check token", rt);
  }
}

/**
 * Look up the App's bot user, whose numeric ID forms the bot's noreply commit email. This is a
 * public endpoint; an App JWT is not accepted here, so the call is unauthenticated.
 */
export async function getBotUser(
  slug: string,
  rt: Runtime,
): Promise<{ id: number; login: string }> {
  const login = `${slug}[bot]`;
  const response = await rt.fetch(`${GITHUB_API}/users/${encodeURIComponent(login)}`, {
    headers: BASE_HEADERS,
    signal: rt.signal,
  });
  if (!response.ok) {
    throw new BrokerError(
      "bot_identity_unavailable",
      `Could not look up the bot user ${login} (GitHub answered ${response.status}). Try again later; the bot email needs its numeric user ID.`,
    );
  }
  const body = asRecord(await response.json());
  return { id: asNumber(body["id"]), login: asString(body["login"]) };
}

async function appRequest(
  creds: AppCredentials,
  rt: Runtime,
  method: "GET" | "POST",
  path: string,
  payload: unknown,
  action: string,
): Promise<Record<string, unknown>> {
  const jwt = await createAppJwt(creds.appId, creds.privateKey, rt.now());
  const headers: Record<string, string> = { ...BASE_HEADERS, authorization: `Bearer ${jwt}` };
  const init: RequestInit = { method, headers, signal: rt.signal };
  if (payload !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(payload);
  }
  const response = await rt.fetch(`${GITHUB_API}${path}`, init);
  if (!response.ok) {
    throw await toBrokerError(response, action, rt);
  }
  // Lists come back as arrays; callers that expect one check with Array.isArray.
  return (await response.json()) as Record<string, unknown>;
}

/** Map a GitHub error response to a BrokerError with an actionable message. */
export async function toBrokerError(
  response: Response,
  action: string,
  rt: Pick<Runtime, "now">,
): Promise<BrokerError> {
  const message = await readGitHubMessage(response);
  const said = message ? ` GitHub said: "${message}".` : "";
  const status = response.status;

  if (status === 401) {
    const skewSeconds = clockSkewSeconds(response, rt.now());
    const mentionsTime = /\b(iat|exp|expir|issued)/i.test(message);
    if (mentionsTime || (skewSeconds !== undefined && Math.abs(skewSeconds) > 30)) {
      const skewText =
        skewSeconds === undefined
          ? ""
          : ` Executor's clock differs from GitHub's by about ${skewSeconds} seconds.`;
      return new BrokerError(
        "clock_skew",
        `GitHub rejected the App JWT's timestamps while trying to ${action}.${skewText}${said} Fix the Executor host's clock (NTP) and retry.`,
      );
    }
    return new BrokerError(
      "github_auth_failed",
      `GitHub rejected the App credentials while trying to ${action}.${said} Check that the App ID or Client ID matches the private key, and that the key has not been revoked.`,
    );
  }
  if (status === 404 && action.includes("installation")) {
    return new BrokerError(
      "installation_not_found",
      `GitHub could not find the installation while trying to ${action}.${said} The installation ID may be wrong, belong to another App, or the App may have been uninstalled.`,
    );
  }
  if (status === 422 || (status === 403 && /permission/i.test(message))) {
    return new BrokerError(
      "insufficient_permissions",
      `GitHub refused to ${action}.${said} Request only permissions the installation was granted, and only repositories the installation can access.`,
    );
  }
  if (status === 403 && /suspend/i.test(message)) {
    return new BrokerError("installation_suspended", `The installation is suspended.${said}`);
  }
  return new BrokerError(
    "github_error",
    `GitHub answered ${status} while trying to ${action}.${said}`,
  );
}

async function readGitHubMessage(response: Response): Promise<string> {
  try {
    const body = asRecord(await response.json());
    return typeof body["message"] === "string" ? body["message"].slice(0, 300) : "";
  } catch {
    return "";
  }
}

/** Seconds GitHub's clock is ahead of ours, from the response Date header, when present. */
function clockSkewSeconds(response: Response, nowMs: number): number | undefined {
  const date = response.headers.get("date");
  if (!date) {
    return undefined;
  }
  const serverMs = Date.parse(date);
  return Number.isNaN(serverMs) ? undefined : Math.round((serverMs - nowMs) / 1000);
}

function toInstallation(body: Record<string, unknown>): InstallationInfo {
  const account = asRecord(body["account"]);
  return {
    id: asNumber(body["id"]),
    accountLogin: asString(account["login"]),
    accountType:
      typeof account["type"] === "string"
        ? account["type"]
        : typeof body["target_type"] === "string"
          ? body["target_type"]
          : "Unknown",
    repositorySelection:
      typeof body["repository_selection"] === "string" ? body["repository_selection"] : "unknown",
    permissions: asStringRecord(body["permissions"]),
    suspended: body["suspended_at"] !== null && body["suspended_at"] !== undefined,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  if (typeof value !== "string") {
    throw new BrokerError("github_error", "GitHub returned an unexpected response shape.");
  }
  return value;
}

function asNumber(value: unknown): number {
  if (typeof value !== "number") {
    throw new BrokerError("github_error", "GitHub returned an unexpected response shape.");
  }
  return value;
}

function asStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(asRecord(value))) {
    if (typeof item === "string") {
      out[key] = item;
    }
  }
  return out;
}
