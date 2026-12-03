/**
 * The broker's business logic. Tools in ../tools.ts are thin wrappers over these functions.
 *
 * Every function takes the linked App credentials, a Runtime (fetch, signal, clock) and the SQL
 * handle explicitly, so the flows can be tested without Executor.
 */

import type { JsonObject, Sql, SqlReader } from "apps";
import { finishAuditFailure, finishAuditSuccess, startAudit } from "./audit.js";
import { BrokerError, errorCodeOf, errorMessageOf } from "./errors.js";
import { jsonSafe } from "./json.js";
import {
  createSession,
  deleteSessionsForAgent,
  recordRefresh,
  requireRefreshableSession,
} from "./sessions.js";
import {
  type AppCredentials,
  type InstallationInfo,
  type Runtime,
  createInstallationToken,
  getApp,
  getBotUser,
  getInstallation,
  listInstallations,
  revokeInstallationToken,
} from "./github.js";
import {
  type AgentIdentity,
  assertAgentName,
  deleteIdentity,
  findIdentity,
  listIdentities,
  requireActiveIdentity,
  saveIdentity,
  updateBotIdentity,
} from "./identities.js";
import {
  normaliseRepositoryList,
  parseRepository,
  resolvePermissions,
  resolveRepositories,
  validatePermissions,
} from "./scope.js";
import {
  ATTRIBUTION_NOTE,
  type BotIdentity,
  CUSTOM_ATTRIBUTION_NOTE,
  commitIdentity,
  credentialHelperSnippet,
  gitEnv,
  suggestedTrailer,
  usageNotes,
} from "./session.js";

export interface MintRequest {
  readonly tool: string;
  readonly agent: string | undefined;
  readonly repositories: readonly string[] | undefined;
  readonly permissions: Readonly<Record<string, string>> | undefined;
  readonly installationId: number | undefined;
  readonly callerNote: string | undefined;
}

export interface MintResult {
  readonly token: string;
  readonly expiresAt: string;
  readonly permissions: Record<string, string>;
  readonly repositories: string[];
  readonly repositorySelection: string;
  readonly installation: InstallationInfo;
  readonly identity: AgentIdentity | undefined;
  readonly warnings: string[];
}

/**
 * Mint an installation token, optionally for a logical agent. Fails closed on an unknown or
 * inactive agent, a missing installation, a scope violation or any GitHub error. Every attempt,
 * including failures before GitHub is called, is audited without the token.
 */
export async function mintToken(
  creds: AppCredentials,
  rt: Runtime,
  sql: Sql,
  request: MintRequest,
): Promise<MintResult> {
  const auditId = startAudit(
    sql,
    {
      tool: request.tool,
      agentName: request.agent,
      installationId: request.installationId,
      requestedRepositories: request.repositories,
      requestedPermissions: request.permissions,
      callerInfo: {
        ...(request.callerNote ? { caller_note: request.callerNote.slice(0, 500) } : {}),
        github_app_account_id: creds.accountId,
      },
    },
    rt.now(),
  );

  let installationId: number | undefined;
  try {
    const identity = request.agent ? requireActiveIdentity(sql, request.agent) : undefined;
    if (identity) {
      assertSameAccount(identity, creds);
    }
    installationId =
      request.installationId ?? identity?.installationId ?? creds.defaultInstallationId;
    if (installationId === undefined) {
      throw new BrokerError(
        "missing_installation",
        "No installation ID: pass installation_id, set one on the agent identity, or set a default installation on the linked GitHub App account.",
      );
    }

    const installation = await getInstallation(creds, rt, installationId);
    if (installation.suspended) {
      throw new BrokerError(
        "installation_suspended",
        `Installation ${installationId} is suspended.`,
      );
    }
    const warnings = installationWarnings(installation);
    const scope = resolveRepositories({
      requested: request.repositories,
      allowed: identity?.allowedRepositories,
      installationOwner: installation.accountLogin,
    });
    const permissions = resolvePermissions({
      requested: request.permissions,
      identityDefault: identity?.defaultPermissions,
    });
    if (scope.names === undefined) {
      warnings.push(
        `The token covers every repository installation ${installationId} can access. Pass repositories to narrow it.`,
      );
    }

    const token = await createInstallationToken(creds, rt, installationId, {
      repositories: scope.names,
      permissions,
    });
    finishAuditSuccess(
      sql,
      auditId,
      {
        installationId,
        repositories: token.repositories,
        permissions: token.permissions,
        expiresAt: token.expiresAt,
      },
      rt.now(),
    );
    return {
      token: token.token,
      expiresAt: token.expiresAt,
      permissions: { ...token.permissions },
      repositories: [...token.repositories],
      repositorySelection: token.repositorySelection,
      installation,
      identity,
      warnings,
    };
  } catch (error) {
    finishAuditFailure(
      sql,
      auditId,
      { installationId, code: errorCodeOf(error), message: errorMessageOf(error) },
      rt.now(),
    );
    throw error;
  }
}

export interface SessionRequest extends Omit<MintRequest, "tool" | "agent"> {
  readonly agent: string;
  readonly asBotIdentity: boolean;
}

/**
 * prepare_git_session: mint a token, record a session for later refreshes, and package
 * everything an agent needs to commit and push.
 */
export async function prepareGitSession(
  creds: AppCredentials,
  rt: Runtime,
  sql: Sql,
  request: SessionRequest,
) {
  const minted = await mintToken(creds, rt, sql, { ...request, tool: "prepare_git_session" });
  const sessionId = createSession(
    sql,
    {
      agentName: request.agent,
      repositories: request.repositories ? [...request.repositories] : undefined,
      permissions: request.permissions ? { ...request.permissions } : undefined,
      installationId: request.installationId,
      asBotIdentity: request.asBotIdentity,
    },
    rt.now(),
  );
  return sessionPackage(creds, rt, sql, minted, sessionId, request.asBotIdentity);
}

/**
 * refresh_git_session: mint a fresh token for an existing session's scope. GitHub caps every
 * installation token at one hour and cannot extend one, so a refresh is a new token. The identity,
 * its allowed repositories and the installation are checked again, so a refresh fails closed if
 * an operator deactivated the agent or narrowed its access since the session started.
 */
export async function refreshGitSession(
  creds: AppCredentials,
  rt: Runtime,
  sql: Sql,
  request: { readonly sessionId: string; readonly callerNote: string | undefined },
) {
  const session = requireRefreshableSession(sql, request.sessionId, rt.now());
  const minted = await mintToken(creds, rt, sql, {
    tool: "refresh_git_session",
    agent: session.agentName,
    repositories: session.repositories,
    permissions: session.permissions,
    installationId: session.installationId,
    callerNote: request.callerNote ?? `refresh of ${session.id}`,
  });
  recordRefresh(sql, session.id, rt.now());
  return sessionPackage(creds, rt, sql, minted, session.id, session.asBotIdentity);
}

async function sessionPackage(
  creds: AppCredentials,
  rt: Runtime,
  sql: Sql,
  minted: MintResult,
  sessionId: string,
  asBotIdentity: boolean,
) {
  // mintToken always resolves the identity when an agent is given.
  const identity = minted.identity as AgentIdentity;
  const bot = await botIdentityFor(creds, rt, sql, identity);
  const commit = commitIdentity(identity, bot, asBotIdentity);
  return jsonSafe({
    session_id: sessionId,
    token: minted.token,
    expires_at: minted.expiresAt,
    permissions: minted.permissions,
    repositories: minted.repositories,
    repository_selection: minted.repositorySelection,
    installation: installationOutput(minted.installation),
    identity: {
      agent: identity.name,
      display_name: identity.displayName,
      tier: identity.tier,
      author_name: commit.authorName,
      author_email: commit.authorEmail,
      committer_name: commit.committerName,
      committer_email: commit.committerEmail,
      bot_login: bot.login,
      identity_source: commit.source,
      suggested_trailer: suggestedTrailer(identity),
      attribution_note: commit.source === "app_bot" ? ATTRIBUTION_NOTE : CUSTOM_ATTRIBUTION_NOTE,
    },
    git_env: gitEnv(minted.token, commit),
    credential_helper_snippet: credentialHelperSnippet(),
    usage_notes: usageNotes({
      expiresAt: minted.expiresAt,
      source: commit.source,
      warnings: minted.warnings,
    }),
  });
}

/** mint_installation_token: the bare token, with identity metadata when an agent is named. */
export async function mintInstallationToken(
  creds: AppCredentials,
  rt: Runtime,
  sql: Sql,
  request: Omit<MintRequest, "tool">,
) {
  const minted = await mintToken(creds, rt, sql, { ...request, tool: "mint_installation_token" });
  return jsonSafe({
    token: minted.token,
    expires_at: minted.expiresAt,
    permissions: minted.permissions,
    repositories: minted.repositories,
    repository_selection: minted.repositorySelection,
    installation: installationOutput(minted.installation),
    identity: minted.identity ? identityOutput(minted.identity) : undefined,
    warnings: minted.warnings,
  });
}

export interface UpsertRequest {
  readonly name: string;
  readonly displayName: string | undefined;
  readonly installationId: number | undefined;
  readonly authorName: string | undefined;
  readonly authorEmail: string | undefined;
  readonly committerName: string | undefined;
  readonly committerEmail: string | undefined;
  readonly defaultPermissions: Readonly<Record<string, string>> | undefined;
  readonly allowedRepositories: readonly string[] | undefined;
  readonly metadata: JsonObject | undefined;
  readonly active: boolean | undefined;
}

/**
 * Create or update an identity by name. Omitted fields keep their stored value; an empty string,
 * empty list, empty object or installation ID 0 clears the field. The App, its bot user and the
 * installation are checked against GitHub before anything is written.
 */
export async function upsertAgentIdentity(
  creds: AppCredentials,
  rt: Runtime,
  sql: Sql,
  request: UpsertRequest,
) {
  assertAgentName(request.name);
  const existing = findIdentity(sql, request.name);
  const warnings: string[] = [];

  const app = await getApp(creds, rt);
  const botLogin = `${app.slug}[bot]`;
  let botUserId: number | undefined;
  try {
    botUserId = (await getBotUser(app.slug, rt)).id;
  } catch (error) {
    // Not fatal: prepare_git_session looks it up again and caches it.
    warnings.push(errorMessageOf(error));
  }

  let installationId = pick(request.installationId, existing?.installationId, (id) => id === 0);
  if (installationId === undefined && creds.defaultInstallationId === undefined) {
    const installations = await listInstallations(creds, rt);
    if (installations.length === 1 && installations[0]) {
      installationId = installations[0].id;
      warnings.push(
        `Using installation ${installationId} (${installations[0].accountLogin}), the App's only installation.`,
      );
    } else {
      warnings.push(
        `No installation ID set and the App has ${installations.length} installations; callers must pass installation_id.`,
      );
    }
  }

  const allowedRepositories = pick(
    request.allowedRepositories ? normaliseRepositoryList(request.allowedRepositories) : undefined,
    existing?.allowedRepositories,
    (list) => list.length === 0,
  );
  const effectiveInstallation = installationId ?? creds.defaultInstallationId;
  if (effectiveInstallation !== undefined) {
    const installation = await getInstallation(creds, rt, effectiveInstallation);
    warnings.push(...installationWarnings(installation));
    for (const repo of allowedRepositories ?? []) {
      if (parseRepository(repo).owner.toLowerCase() !== installation.accountLogin.toLowerCase()) {
        throw new BrokerError(
          "repository_owner_mismatch",
          `${repo} is not owned by ${installation.accountLogin}, the account installation ${effectiveInstallation} belongs to.`,
        );
      }
    }
  }

  const now = rt.now();
  const text = (value: string | undefined, current: string | undefined) =>
    pick(value?.trim(), current, (v) => v.length === 0);
  const saved = saveIdentity(sql, {
    name: request.name,
    displayName: request.displayName?.trim() || existing?.displayName || request.name,
    tier: "app_bot",
    githubAppAccountId: creds.accountId,
    installationId,
    botLogin,
    botUserId: botUserId ?? (existing?.botLogin === botLogin ? existing.botUserId : undefined),
    authorName: text(request.authorName, existing?.authorName),
    authorEmail: text(request.authorEmail, existing?.authorEmail),
    committerName: text(request.committerName, existing?.committerName),
    committerEmail: text(request.committerEmail, existing?.committerEmail),
    defaultPermissions: pick(
      request.defaultPermissions ? validatePermissions(request.defaultPermissions) : undefined,
      existing?.defaultPermissions,
      (p) => Object.keys(p).length === 0,
    ),
    allowedRepositories,
    metadata: request.metadata ? { ...request.metadata } : (existing?.metadata ?? {}),
    active: request.active ?? existing?.active ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  if (saved.authorName || saved.authorEmail || saved.committerName || saved.committerEmail) {
    warnings.push(
      "Custom author/committer values are used only when a caller passes as_bot_identity: false, and GitHub treats them as unverified labels.",
    );
  }
  return jsonSafe({ identity: identityOutput(saved), created: existing === undefined, warnings });
}

export function getAgentIdentity(sql: SqlReader, name: string) {
  assertAgentName(name);
  const identity = findIdentity(sql, name);
  if (!identity) {
    throw new BrokerError("unknown_agent", `No agent identity named "${name}".`);
  }
  return jsonSafe(identityOutput(identity));
}

/**
 * Delete an identity and its git sessions. Audit rows stay: they record what happened. A token
 * already issued to the agent keeps working until it expires (at most one hour); GitHub offers
 * no way to revoke a token without holding it.
 */
export function deleteAgentIdentity(sql: Sql, name: string) {
  assertAgentName(name);
  if (!findIdentity(sql, name)) {
    throw new BrokerError("unknown_agent", `No agent identity named "${name}".`);
  }
  const sessions = deleteSessionsForAgent(sql, name);
  deleteIdentity(sql, name);
  return jsonSafe({ deleted: name, sessions_deleted: sessions });
}

export function listAgentIdentities(sql: SqlReader) {
  return jsonSafe({ identities: listIdentities(sql).map(identityOutput) });
}

/**
 * Check that the linked App can authenticate and mint for each installation active identities
 * use. Each check mints a token limited to `metadata: read` and revokes it at once; no token is
 * returned or stored.
 */
export async function healthCheck(creds: AppCredentials, rt: Runtime, sql: SqlReader) {
  const problems: string[] = [];
  let app: Awaited<ReturnType<typeof getApp>> | undefined;
  try {
    app = await getApp(creds, rt);
  } catch (error) {
    problems.push(errorMessageOf(error));
  }

  let installations: InstallationInfo[] = [];
  if (app) {
    try {
      installations = await listInstallations(creds, rt);
    } catch (error) {
      problems.push(errorMessageOf(error));
    }
  }

  const identities = listIdentities(sql);
  const wanted = new Set<number>();
  if (creds.defaultInstallationId !== undefined) {
    wanted.add(creds.defaultInstallationId);
  }
  for (const identity of identities) {
    if (identity.active && identity.installationId !== undefined) {
      wanted.add(identity.installationId);
    }
  }

  const mintChecks: { installation_id: number; can_mint: boolean; problem?: string }[] = [];
  if (app) {
    for (const id of wanted) {
      try {
        const token = await createInstallationToken(creds, rt, id, {
          permissions: { metadata: "read" },
        });
        await revokeInstallationToken(token.token, rt);
        mintChecks.push({ installation_id: id, can_mint: true });
      } catch (error) {
        const problem = errorMessageOf(error);
        problems.push(`Installation ${id}: ${problem}`);
        mintChecks.push({ installation_id: id, can_mint: false, problem });
      }
    }
  }

  const identityChecks = identities.map((identity) => {
    const issues: string[] = [];
    if (identity.githubAppAccountId !== creds.accountId) {
      issues.push(
        "saved against a different GitHub App account; save it again with upsert_agent_identity",
      );
    }
    if (identity.installationId === undefined && creds.defaultInstallationId === undefined) {
      issues.push("no installation ID; callers must pass installation_id");
    }
    if (app && identity.botLogin !== `${app.slug}[bot]`) {
      issues.push(
        "cached bot login does not match the App; save it again with upsert_agent_identity",
      );
    }
    if (identity.active) {
      problems.push(...issues.map((issue) => `Agent ${identity.name}: ${issue}`));
    }
    return { name: identity.name, active: identity.active, issues };
  });

  return jsonSafe({
    ok: problems.length === 0,
    app: app
      ? {
          id: app.id,
          slug: app.slug,
          name: app.name,
          owner: app.ownerLogin,
          bot_login: `${app.slug}[bot]`,
        }
      : undefined,
    installations: installations.map(installationOutput),
    mint_checks: mintChecks,
    identities: identityChecks,
    problems,
  });
}

/** The bot's login and numeric ID, from the identity's cache or GitHub (then cached). */
async function botIdentityFor(
  creds: AppCredentials,
  rt: Runtime,
  sql: Sql,
  identity: AgentIdentity,
): Promise<BotIdentity> {
  if (identity.botLogin && identity.botUserId !== undefined) {
    return { login: identity.botLogin, userId: identity.botUserId };
  }
  const app = await getApp(creds, rt);
  const user = await getBotUser(app.slug, rt);
  updateBotIdentity(sql, identity.name, user.login, user.id, rt.now());
  return { login: user.login, userId: user.id };
}

function assertSameAccount(identity: AgentIdentity, creds: AppCredentials): void {
  if (identity.githubAppAccountId !== creds.accountId) {
    throw new BrokerError(
      "account_mismatch",
      `Agent "${identity.name}" was saved against GitHub App account ${identity.githubAppAccountId}, but this app is linked to ${creds.accountId}. An operator must save the identity again with upsert_agent_identity.`,
    );
  }
}

function installationWarnings(installation: InstallationInfo): string[] {
  return installation.accountType === "Organization"
    ? []
    : [
        `Installation ${installation.id} is on a ${installation.accountType} account (${installation.accountLogin}). This broker is designed for organization installations; personal-account repositories are unsupported in v1 and may behave poorly.`,
      ];
}

function installationOutput(installation: InstallationInfo) {
  return {
    id: installation.id,
    account: installation.accountLogin,
    account_type: installation.accountType,
    repository_selection: installation.repositorySelection,
    suspended: installation.suspended,
  };
}

function identityOutput(identity: AgentIdentity) {
  return {
    name: identity.name,
    display_name: identity.displayName,
    tier: identity.tier,
    github_app_account_id: identity.githubAppAccountId,
    installation_id: identity.installationId,
    bot_login: identity.botLogin,
    bot_user_id: identity.botUserId,
    author_name: identity.authorName,
    author_email: identity.authorEmail,
    committer_name: identity.committerName,
    committer_email: identity.committerEmail,
    default_permissions: identity.defaultPermissions,
    allowed_repositories: identity.allowedRepositories,
    metadata: identity.metadata,
    active: identity.active,
    created_at: new Date(identity.createdAt).toISOString(),
    updated_at: new Date(identity.updatedAt).toISOString(),
  };
}

/**
 * Upsert semantics for one field: undefined keeps `current`; a value that `isClear` matches
 * clears the field; anything else replaces it.
 */
function pick<T>(
  value: T | undefined,
  current: T | undefined,
  isClear: (value: T) => boolean,
): T | undefined {
  if (value === undefined) {
    return current;
  }
  return isClear(value) ? undefined : value;
}
