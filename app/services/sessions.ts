/**
 * Git session records (migrations/0002_git_sessions.sql). A session holds the scope an agent
 * asked for, never a token, so `refresh_git_session` can mint again for the same scope.
 */

import type { Sql, SqlReader } from "apps";
import { BrokerError } from "./errors.js";

/**
 * How long a session can be refreshed after it was created. Long enough to survive an operator
 * being away for a weekend while an agent waits; after that the agent starts a new session.
 */
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface GitSession {
  readonly id: string;
  readonly agentName: string;
  readonly repositories: string[] | undefined;
  readonly permissions: Record<string, string> | undefined;
  readonly installationId: number | undefined;
  readonly asBotIdentity: boolean;
  readonly createdAt: number;
  readonly lastRefreshedAt: number;
  readonly refreshCount: number;
}

type SessionRow = {
  id: string;
  agent_name: string;
  requested_repositories: string | null;
  requested_permissions: string | null;
  installation_id: number | null;
  as_bot_identity: number;
  created_at: number;
  last_refreshed_at: number;
  refresh_count: number;
};

export function createSession(
  sql: Sql,
  session: Omit<GitSession, "id" | "createdAt" | "lastRefreshedAt" | "refreshCount">,
  now: number,
): string {
  const id = `gs_${crypto.randomUUID()}`;
  sql.exec(
    `INSERT INTO git_sessions (
       id, agent_name, requested_repositories, requested_permissions, installation_id,
       as_bot_identity, created_at, last_refreshed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    session.agentName,
    session.repositories && session.repositories.length > 0
      ? JSON.stringify(session.repositories)
      : null,
    session.permissions && Object.keys(session.permissions).length > 0
      ? JSON.stringify(session.permissions)
      : null,
    session.installationId ?? null,
    session.asBotIdentity ? 1 : 0,
    now,
    now,
  );
  return id;
}

/** Load a session that may still be refreshed, or fail closed. */
export function requireRefreshableSession(sql: SqlReader, id: string, now: number): GitSession {
  const row = sql.exec<SessionRow>("SELECT * FROM git_sessions WHERE id = ?", id).toArray()[0];
  if (!row) {
    throw new BrokerError(
      "unknown_session",
      `No git session "${id}". Start a new one with prepare_git_session.`,
    );
  }
  const session = fromRow(row);
  if (now - session.createdAt > SESSION_MAX_AGE_MS) {
    throw new BrokerError(
      "session_expired",
      `Git session "${id}" is older than 7 days and can no longer be refreshed. Start a new one with prepare_git_session.`,
    );
  }
  return session;
}

export function recordRefresh(sql: Sql, id: string, now: number): void {
  sql.exec(
    "UPDATE git_sessions SET last_refreshed_at = ?, refresh_count = refresh_count + 1 WHERE id = ?",
    now,
    id,
  );
}

export function deleteSessionsForAgent(sql: Sql, agentName: string): number {
  return sql.exec("DELETE FROM git_sessions WHERE agent_name = ?", agentName).rowsWritten;
}

function fromRow(row: SessionRow): GitSession {
  return {
    id: row.id,
    agentName: row.agent_name,
    repositories: row.requested_repositories
      ? (JSON.parse(row.requested_repositories) as string[])
      : undefined,
    permissions: row.requested_permissions
      ? (JSON.parse(row.requested_permissions) as Record<string, string>)
      : undefined,
    installationId: row.installation_id ?? undefined,
    asBotIdentity: row.as_bot_identity === 1,
    createdAt: row.created_at,
    lastRefreshedAt: row.last_refreshed_at,
    refreshCount: row.refresh_count,
  };
}
