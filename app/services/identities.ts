/**
 * AgentIdentity storage. Rows live in the app's SQLite database (migrations/0001_init.sql).
 */

import type { JsonObject, Sql, SqlReader } from "apps";
import { BrokerError } from "./errors.js";

export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface AgentIdentity {
  readonly name: string;
  readonly displayName: string;
  readonly tier: "app_bot";
  readonly githubAppAccountId: string;
  readonly installationId: number | undefined;
  readonly botLogin: string | undefined;
  readonly botUserId: number | undefined;
  readonly authorName: string | undefined;
  readonly authorEmail: string | undefined;
  readonly committerName: string | undefined;
  readonly committerEmail: string | undefined;
  readonly defaultPermissions: Record<string, string> | undefined;
  readonly allowedRepositories: string[] | undefined;
  readonly metadata: JsonObject;
  readonly active: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

type IdentityRow = {
  name: string;
  display_name: string;
  github_app_account_id: string;
  installation_id: number | null;
  bot_login: string | null;
  bot_user_id: number | null;
  author_name: string | null;
  author_email: string | null;
  committer_name: string | null;
  committer_email: string | null;
  default_permissions: string | null;
  allowed_repositories: string | null;
  metadata: string;
  active: number;
  created_at: number;
  updated_at: number;
};

export function assertAgentName(name: string): void {
  if (!AGENT_NAME.test(name)) {
    throw new BrokerError(
      "invalid_input",
      `"${name}" is not a valid agent name. Use 1 to 63 lowercase letters, digits and hyphens, starting with a letter or digit.`,
    );
  }
}

export function findIdentity(sql: SqlReader, name: string): AgentIdentity | undefined {
  const rows = sql
    .exec<IdentityRow>("SELECT * FROM agent_identities WHERE name = ?", name)
    .toArray();
  const row = rows[0];
  return row ? fromRow(row) : undefined;
}

/** Load an identity that may be used to mint, or fail closed. */
export function requireActiveIdentity(sql: SqlReader, name: string): AgentIdentity {
  assertAgentName(name);
  const identity = findIdentity(sql, name);
  if (!identity) {
    throw new BrokerError(
      "unknown_agent",
      `No agent identity named "${name}". Call list_agent_identities to see the configured agents.`,
    );
  }
  if (!identity.active) {
    throw new BrokerError("inactive_agent", `Agent identity "${name}" is inactive.`);
  }
  return identity;
}

export function listIdentities(sql: SqlReader): AgentIdentity[] {
  return sql
    .exec<IdentityRow>("SELECT * FROM agent_identities ORDER BY name")
    .toArray()
    .map(fromRow);
}

/** Insert or replace an identity by name. `createdAt` is kept from an existing row. */
export function saveIdentity(sql: Sql, identity: AgentIdentity): AgentIdentity {
  sql.exec(
    `INSERT INTO agent_identities (
       name, display_name, tier, github_app_account_id, installation_id, bot_login, bot_user_id,
       author_name, author_email, committer_name, committer_email, default_permissions,
       allowed_repositories, metadata, active, created_at, updated_at
     ) VALUES (?, ?, 'app_bot', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET
       display_name = excluded.display_name,
       github_app_account_id = excluded.github_app_account_id,
       installation_id = excluded.installation_id,
       bot_login = excluded.bot_login,
       bot_user_id = excluded.bot_user_id,
       author_name = excluded.author_name,
       author_email = excluded.author_email,
       committer_name = excluded.committer_name,
       committer_email = excluded.committer_email,
       default_permissions = excluded.default_permissions,
       allowed_repositories = excluded.allowed_repositories,
       metadata = excluded.metadata,
       active = excluded.active,
       updated_at = excluded.updated_at`,
    identity.name,
    identity.displayName,
    identity.githubAppAccountId,
    identity.installationId ?? null,
    identity.botLogin ?? null,
    identity.botUserId ?? null,
    identity.authorName ?? null,
    identity.authorEmail ?? null,
    identity.committerName ?? null,
    identity.committerEmail ?? null,
    identity.defaultPermissions ? JSON.stringify(identity.defaultPermissions) : null,
    identity.allowedRepositories ? JSON.stringify(identity.allowedRepositories) : null,
    JSON.stringify(identity.metadata),
    identity.active ? 1 : 0,
    identity.createdAt,
    identity.updatedAt,
  );
  const saved = findIdentity(sql, identity.name);
  if (!saved) {
    throw new Error(`Saving agent identity "${identity.name}" did not persist a row.`);
  }
  return saved;
}

/** Delete an identity row. Callers remove its sessions first. */
export function deleteIdentity(sql: Sql, name: string): void {
  sql.exec("DELETE FROM agent_identities WHERE name = ?", name);
}

/** Cache the bot login and user ID on an identity, learned during a session. */
export function updateBotIdentity(
  sql: Sql,
  name: string,
  botLogin: string,
  botUserId: number,
  now: number,
): void {
  sql.exec(
    "UPDATE agent_identities SET bot_login = ?, bot_user_id = ?, updated_at = ? WHERE name = ?",
    botLogin,
    botUserId,
    now,
    name,
  );
}

function fromRow(row: IdentityRow): AgentIdentity {
  return {
    name: row.name,
    displayName: row.display_name,
    tier: "app_bot",
    githubAppAccountId: row.github_app_account_id,
    installationId: row.installation_id ?? undefined,
    botLogin: row.bot_login ?? undefined,
    botUserId: row.bot_user_id ?? undefined,
    authorName: row.author_name ?? undefined,
    authorEmail: row.author_email ?? undefined,
    committerName: row.committer_name ?? undefined,
    committerEmail: row.committer_email ?? undefined,
    defaultPermissions: parseJson<Record<string, string>>(row.default_permissions),
    allowedRepositories: parseJson<string[]>(row.allowed_repositories),
    metadata: parseJson<JsonObject>(row.metadata) ?? {},
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseJson<T>(text: string | null): T | undefined {
  return text === null ? undefined : (JSON.parse(text) as T);
}
