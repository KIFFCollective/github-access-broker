import { describe, expect, it } from "vite-plus/test";
import type { Sql } from "apps";
import { listAudit } from "../app/services/audit.js";
import { containsUndefined } from "../app/services/json.js";
import {
  deleteAgentIdentity,
  getAgentIdentity,
  healthCheck,
  listAgentIdentities,
  mintInstallationToken,
  prepareGitSession,
  refreshGitSession,
  upsertAgentIdentity,
  type UpsertRequest,
} from "../app/services/broker.js";
import type { Runtime } from "../app/services/github.js";
import { fakeGitHub, json, NOW, testCredentials, testKeys } from "./helpers/github.js";
import { createTestSql } from "./helpers/sql.js";
import { SESSION_MAX_AGE_MS } from "../app/services/sessions.js";

const creds = testCredentials();

function upsert(name: string, overrides: Partial<UpsertRequest> = {}): UpsertRequest {
  return {
    name,
    displayName: undefined,
    installationId: undefined,
    authorName: undefined,
    authorEmail: undefined,
    committerName: undefined,
    committerEmail: undefined,
    defaultPermissions: undefined,
    allowedRepositories: undefined,
    metadata: undefined,
    active: undefined,
    ...overrides,
  };
}

async function seed(sql: Sql, rt: Runtime, overrides: Partial<UpsertRequest> = {}) {
  return upsertAgentIdentity(creds, rt, sql, upsert("frontend-agent", overrides));
}

function session(agent = "frontend-agent", extra: Record<string, unknown> = {}) {
  return {
    agent,
    repositories: undefined,
    permissions: undefined,
    installationId: undefined,
    callerNote: undefined,
    asBotIdentity: true,
    ...extra,
  };
}

describe("upsert_agent_identity", () => {
  it("creates an identity bound to the linked account with the bot cached and the only installation filled in", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    const result = await seed(sql, runtime, { allowedRepositories: ["acme/web"] });
    expect(result.created).toBe(true);
    expect(result.identity).toMatchObject({
      name: "frontend-agent",
      display_name: "frontend-agent",
      tier: "app_bot",
      github_app_account_id: "acct_1",
      installation_id: 42,
      bot_login: "acme-agents[bot]",
      bot_user_id: 999,
      allowed_repositories: ["acme/web"],
      active: true,
    });
  });

  it("is idempotent by name, keeps omitted fields and clears with empty values", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime, { allowedRepositories: ["acme/web"], displayName: "Frontend" });
    const again = await seed(sql, runtime, { active: false });
    expect(again.created).toBe(false);
    expect(again.identity).toMatchObject({
      display_name: "Frontend",
      allowed_repositories: ["acme/web"],
      active: false,
    });
    const cleared = await seed(sql, runtime, { allowedRepositories: [] });
    expect(cleared.identity.allowed_repositories).toBeUndefined();
  });

  it("accepts an owner wildcard for the installation's account", async () => {
    const sql = createTestSql();
    const { runtime, calls } = fakeGitHub();
    const result = await seed(sql, runtime, { allowedRepositories: ["acme/*"] });
    expect(result.identity.allowed_repositories).toEqual(["acme/*"]);
    await expect(seed(sql, runtime, { allowedRepositories: ["other/*"] })).rejects.toThrow(
      /repository_owner_mismatch/,
    );
    const minted = await prepareGitSession(
      creds,
      runtime,
      sql,
      session("frontend-agent", { repositories: ["acme/fresh-fork"] }),
    );
    expect(minted.repositories).toEqual(["acme/fresh-fork"]);
    expect(calls.filter((c) => c.path.endsWith("/access_tokens")).at(-1)?.body).toMatchObject({
      repositories: ["fresh-fork"],
    });
  });

  it("refuses allowed repositories outside the installation's account", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await expect(seed(sql, runtime, { allowedRepositories: ["other/web"] })).rejects.toThrow(
      /repository_owner_mismatch/,
    );
  });

  it("rejects bad agent names before calling GitHub", async () => {
    const sql = createTestSql();
    const { runtime, calls } = fakeGitHub();
    await expect(upsertAgentIdentity(creds, runtime, sql, upsert("Bad Name"))).rejects.toThrow(
      /invalid_input/,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("prepare_git_session", () => {
  it("returns a scoped token, bot identity, git_env and notes in one call", async () => {
    const sql = createTestSql();
    const { runtime, calls } = fakeGitHub();
    await seed(sql, runtime);
    const result = await prepareGitSession(
      creds,
      runtime,
      sql,
      session("frontend-agent", { repositories: ["acme/web"] }),
    );

    expect(result.token).toBe("ghs_TESTTOKEN");
    expect(result.expires_at).toBe("2026-12-02T13:00:00Z");
    expect(result.repositories).toEqual(["acme/web"]);
    expect(result.identity).toMatchObject({
      agent: "frontend-agent",
      tier: "app_bot",
      author_name: "acme-agents[bot]",
      author_email: "999+acme-agents[bot]@users.noreply.github.com",
      bot_login: "acme-agents[bot]",
      identity_source: "app_bot",
    });
    expect(result.identity.attribution_note).toMatch(/not a separate GitHub user/);
    expect(result.git_env["GH_TOKEN"]).toBe("ghs_TESTTOKEN");
    expect(result.session_id).toMatch(/^gs_[0-9a-f-]{36}$/);

    const mint = calls.find((c) => c.path.endsWith("/access_tokens"));
    expect(mint?.body).toEqual({
      repositories: ["web"],
      permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    });
  });

  it("never returns the private key or the JWT", async () => {
    const sql = createTestSql();
    const { runtime, calls } = fakeGitHub();
    await seed(sql, runtime);
    const result = await prepareGitSession(creds, runtime, sql, session());
    const text = JSON.stringify(result);
    const keyBody = testKeys().pkcs1Pem.split("\n")[1] ?? "";
    expect(text).not.toContain(keyBody);
    const jwt = (calls.find((c) => c.path.endsWith("/access_tokens"))?.auth ?? "").replace(
      "Bearer ",
      "",
    );
    expect(text).not.toContain(jwt);
  });

  it("fails closed for unknown and inactive agents, and audits both", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await expect(prepareGitSession(creds, runtime, sql, session("ghost"))).rejects.toThrow(
      /unknown_agent/,
    );
    await seed(sql, runtime, { active: false });
    await expect(prepareGitSession(creds, runtime, sql, session())).rejects.toThrow(
      /inactive_agent/,
    );
    const audit = listAudit(sql, { limit: 10 });
    expect(audit.map((a) => [a.agentName, a.status, a.errorCode])).toEqual(
      expect.arrayContaining([
        ["ghost", "failure", "unknown_agent"],
        ["frontend-agent", "failure", "inactive_agent"],
      ]),
    );
  });

  it("enforces allowed_repositories", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime, { allowedRepositories: ["acme/web"] });
    await expect(
      prepareGitSession(
        creds,
        runtime,
        sql,
        session("frontend-agent", { repositories: ["acme/secret"] }),
      ),
    ).rejects.toThrow(/repository_not_allowed/);
    const ok = await prepareGitSession(creds, runtime, sql, session());
    expect(ok.repositories).toEqual(["acme/web"]);
  });

  it("refuses an identity saved against another App account", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime);
    const other = testCredentials({ accountId: "acct_2" });
    await expect(prepareGitSession(other, runtime, sql, session())).rejects.toThrow(
      /account_mismatch/,
    );
  });

  it("warns on personal-account installations and unscoped tokens", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub({ installationType: "User" });
    await seed(sql, runtime);
    const result = await prepareGitSession(creds, runtime, sql, session());
    const notes = result.usage_notes.join("\n");
    expect(notes).toMatch(/unsupported in v1/);
    expect(notes).toMatch(/every repository/);
  });

  it("audits success without storing the token", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime);
    await prepareGitSession(creds, runtime, sql, session("frontend-agent", { callerNote: "vm-7" }));
    const [entry] = listAudit(sql, { limit: 1 });
    expect(entry).toMatchObject({
      tool: "prepare_git_session",
      agentName: "frontend-agent",
      installationId: 42,
      status: "success",
      expiresAt: "2026-12-02T13:00:00Z",
      callerInfo: { caller_note: "vm-7", github_app_account_id: "acct_1" },
    });
    const allRows = JSON.stringify(sql.exec("SELECT * FROM mint_audit").toArray());
    expect(allRows).not.toContain("ghs_");
  });
});

describe("GitHub error mapping", () => {
  async function failingMint(
    status: number,
    message: string,
    headers: Record<string, string> = {},
  ) {
    const sql = createTestSql();
    const setup = fakeGitHub();
    await seed(sql, setup.runtime);
    const { runtime } = fakeGitHub({
      override: {
        "POST /app/installations/42/access_tokens": () => json({ message }, status, headers),
      },
    });
    return mintInstallationToken(creds, runtime, sql, {
      agent: "frontend-agent",
      repositories: undefined,
      permissions: undefined,
      installationId: undefined,
      callerNote: undefined,
    });
  }

  it("reports clock skew from GitHub's iat/exp complaints", async () => {
    await expect(
      failingMint(401, "'Expiration time' claim ('exp') is too far in the future", {
        date: new Date(NOW + 15 * 60_000).toUTCString(),
      }),
    ).rejects.toThrow(/clock_skew.*900 seconds/);
  });

  it("reports bad credentials", async () => {
    await expect(failingMint(401, "A JSON web token could not be decoded")).rejects.toThrow(
      /github_auth_failed/,
    );
  });

  it("reports permissions the installation was not granted", async () => {
    await expect(
      failingMint(422, "The permissions requested are not granted to this installation."),
    ).rejects.toThrow(/insufficient_permissions/);
  });

  it("reports a wrong installation", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime);
    await expect(
      prepareGitSession(creds, runtime, sql, session("frontend-agent", { installationId: 7 })),
    ).rejects.toThrow(/installation_not_found/);
  });

  it("requires an installation when none can be resolved", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await expect(
      mintInstallationToken(creds, runtime, sql, {
        agent: undefined,
        repositories: undefined,
        permissions: undefined,
        installationId: undefined,
        callerNote: undefined,
      }),
    ).rejects.toThrow(/missing_installation/);
  });
});

describe("health_check", () => {
  it("proves minting works and revokes the throwaway token", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime);
    const probe = fakeGitHub();
    const result = await healthCheck(creds, probe.runtime, sql);
    expect(result.ok).toBe(true);
    expect(result.app?.bot_login).toBe("acme-agents[bot]");
    expect(result.mint_checks).toEqual([{ installation_id: 42, can_mint: true }]);
    expect(probe.calls.some((c) => c.method === "DELETE" && c.path === "/installation/token")).toBe(
      true,
    );
    expect(JSON.stringify(result)).not.toContain("ghs_");
  });

  it("detects broken App credentials", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub({
      override: {
        "GET /app": () => json({ message: "A JSON web token could not be decoded" }, 401),
      },
    });
    const result = await healthCheck(creds, runtime, sql);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/github_auth_failed/);
  });
});

describe("refresh_git_session", () => {
  const refresh = (sessionId: string) => ({ sessionId, callerNote: undefined });

  it("mints again for the session's stored scope and audits it as a refresh", async () => {
    const sql = createTestSql();
    const { runtime, calls } = fakeGitHub();
    await seed(sql, runtime);
    const first = await prepareGitSession(
      creds,
      runtime,
      sql,
      session("frontend-agent", { repositories: ["acme/web"], permissions: { contents: "read" } }),
    );
    const refreshed = await refreshGitSession(creds, runtime, sql, refresh(first.session_id));

    expect(refreshed.session_id).toBe(first.session_id);
    expect(refreshed.token).toBe("ghs_TESTTOKEN");
    expect(refreshed.identity.agent).toBe("frontend-agent");
    const mints = calls.filter((c) => c.path.endsWith("/access_tokens"));
    expect(mints).toHaveLength(2);
    expect(mints[1]?.body).toEqual(mints[0]?.body);
    expect(mints[1]?.body).toEqual({ repositories: ["web"], permissions: { contents: "read" } });
    const [latest] = listAudit(sql, { limit: 1 });
    expect(latest).toMatchObject({ tool: "refresh_git_session", status: "success" });
  });

  it("re-checks the agent, so a deactivated agent cannot refresh", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime);
    const first = await prepareGitSession(creds, runtime, sql, session());
    await seed(sql, runtime, { active: false });
    await expect(refreshGitSession(creds, runtime, sql, refresh(first.session_id))).rejects.toThrow(
      /inactive_agent/,
    );
  });

  it("refuses unknown and expired sessions", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime);
    await expect(refreshGitSession(creds, runtime, sql, refresh("gs_nope"))).rejects.toThrow(
      /unknown_session/,
    );
    const first = await prepareGitSession(creds, runtime, sql, session());
    const later = { ...runtime, now: () => NOW + SESSION_MAX_AGE_MS + 1 };
    await expect(refreshGitSession(creds, later, sql, refresh(first.session_id))).rejects.toThrow(
      /session_expired/,
    );
  });
});

describe("delete_agent_identity", () => {
  it("removes the identity and its sessions but keeps the audit", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    await seed(sql, runtime);
    const first = await prepareGitSession(creds, runtime, sql, session());
    const result = deleteAgentIdentity(sql, "frontend-agent");

    expect(result).toEqual({ deleted: "frontend-agent", sessions_deleted: 1 });
    expect(listAgentIdentities(sql).identities).toHaveLength(0);
    await expect(
      refreshGitSession(creds, runtime, sql, {
        sessionId: first.session_id,
        callerNote: undefined,
      }),
    ).rejects.toThrow(/unknown_session/);
    expect(listAudit(sql, { limit: 10 }).length).toBeGreaterThan(0);
  });

  it("reports an unknown agent", () => {
    expect(() => deleteAgentIdentity(createTestSql(), "ghost")).toThrow(/unknown_agent/);
  });
});

describe("tool outputs are JSON-safe", () => {
  // Executor's host fails a tool call with an opaque 502 when its output holds `undefined`.
  it("never contains undefined values", async () => {
    const sql = createTestSql();
    const { runtime } = fakeGitHub();
    const upserted = await seed(sql, runtime);
    const prepared = await prepareGitSession(creds, runtime, sql, session());
    const outputs: unknown[] = [
      upserted,
      getAgentIdentity(sql, "frontend-agent"),
      listAgentIdentities(sql),
      prepared,
      await refreshGitSession(creds, runtime, sql, {
        sessionId: prepared.session_id,
        callerNote: undefined,
      }),
      await mintInstallationToken(creds, runtime, sql, {
        agent: undefined,
        repositories: ["acme/web"],
        permissions: undefined,
        installationId: 42,
        callerNote: undefined,
      }),
      await healthCheck(creds, runtime, sql),
      await healthCheck(
        creds,
        fakeGitHub({ override: { "GET /app": () => json({ message: "bad" }, 401) } }).runtime,
        sql,
      ),
      deleteAgentIdentity(sql, "frontend-agent"),
    ];
    for (const output of outputs) {
      expect(containsUndefined(output)).toBe(false);
    }
  });
});
