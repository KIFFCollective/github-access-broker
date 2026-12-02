/**
 * Mint audit rows, written with the reserve-call-publish pattern Executor recommends: insert a
 * pending row, call GitHub outside any transaction, then settle the row with a conditional
 * update. Token values are never written.
 */

import type { Sql, SqlReader } from "apps";

export interface AuditStart {
  readonly tool: string;
  readonly agentName: string | undefined;
  readonly installationId: number | undefined;
  readonly requestedRepositories: readonly string[] | undefined;
  readonly requestedPermissions: Readonly<Record<string, string>> | undefined;
  readonly callerInfo: Readonly<Record<string, unknown>>;
}

export interface AuditEntry {
  readonly id: string;
  readonly tool: string;
  readonly agentName: string | undefined;
  readonly installationId: number | undefined;
  readonly requestedRepositories: string[] | undefined;
  readonly requestedPermissions: Record<string, string> | undefined;
  readonly grantedRepositories: string[] | undefined;
  readonly grantedPermissions: Record<string, string> | undefined;
  readonly status: "pending" | "success" | "failure";
  readonly errorCode: string | undefined;
  readonly errorMessage: string | undefined;
  readonly expiresAt: string | undefined;
  readonly callerInfo: Record<string, unknown>;
  readonly createdAt: number;
  readonly finishedAt: number | undefined;
}

type AuditRow = {
  id: string;
  tool: string;
  agent_name: string | null;
  installation_id: number | null;
  requested_repositories: string | null;
  requested_permissions: string | null;
  granted_repositories: string | null;
  granted_permissions: string | null;
  status: "pending" | "success" | "failure";
  error_code: string | null;
  error_message: string | null;
  expires_at: string | null;
  caller_info: string | null;
  created_at: number;
  finished_at: number | null;
};

/** Reserve an audit row before calling GitHub. Returns its ID. */
export function startAudit(sql: Sql, entry: AuditStart, now: number): string {
  // Workers offer only UUID v4 (no package added for v7); rows are ordered by created_at.
  const id = crypto.randomUUID();
  sql.exec(
    `INSERT INTO mint_audit (
       id, tool, agent_name, installation_id, requested_repositories, requested_permissions,
       status, caller_info, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    id,
    entry.tool,
    entry.agentName ?? null,
    entry.installationId ?? null,
    entry.requestedRepositories ? JSON.stringify(entry.requestedRepositories) : null,
    entry.requestedPermissions ? JSON.stringify(entry.requestedPermissions) : null,
    JSON.stringify(entry.callerInfo),
    now,
  );
  return id;
}

export function finishAuditSuccess(
  sql: Sql,
  id: string,
  result: {
    readonly installationId: number;
    readonly repositories: readonly string[];
    readonly permissions: Readonly<Record<string, string>>;
    readonly expiresAt: string;
  },
  now: number,
): void {
  sql.exec(
    `UPDATE mint_audit
       SET status = 'success', installation_id = ?, granted_repositories = ?,
           granted_permissions = ?, expires_at = ?, finished_at = ?
     WHERE id = ? AND status = 'pending'`,
    result.installationId,
    JSON.stringify(result.repositories),
    JSON.stringify(result.permissions),
    result.expiresAt,
    now,
    id,
  );
}

export function finishAuditFailure(
  sql: Sql,
  id: string,
  failure: {
    readonly installationId: number | undefined;
    readonly code: string;
    readonly message: string;
  },
  now: number,
): void {
  sql.exec(
    `UPDATE mint_audit
       SET status = 'failure', installation_id = COALESCE(?, installation_id),
           error_code = ?, error_message = ?, finished_at = ?
     WHERE id = ? AND status = 'pending'`,
    failure.installationId ?? null,
    failure.code,
    failure.message,
    now,
    id,
  );
}

export function listAudit(
  sql: SqlReader,
  filter: {
    readonly agent?: string | undefined;
    readonly status?: string | undefined;
    readonly limit: number;
  },
): AuditEntry[] {
  const where: string[] = [];
  const bindings: (string | number)[] = [];
  if (filter.agent) {
    where.push("agent_name = ?");
    bindings.push(filter.agent);
  }
  if (filter.status) {
    where.push("status = ?");
    bindings.push(filter.status);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  return sql
    .exec<AuditRow>(
      `SELECT * FROM mint_audit ${clause} ORDER BY created_at DESC LIMIT ?`,
      ...bindings,
      filter.limit,
    )
    .toArray()
    .map(fromRow);
}

function fromRow(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    tool: row.tool,
    agentName: row.agent_name ?? undefined,
    installationId: row.installation_id ?? undefined,
    requestedRepositories: parseJson(row.requested_repositories),
    requestedPermissions: parseJson(row.requested_permissions),
    grantedRepositories: parseJson(row.granted_repositories),
    grantedPermissions: parseJson(row.granted_permissions),
    status: row.status,
    errorCode: row.error_code ?? undefined,
    errorMessage: row.error_message ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    callerInfo: parseJson<Record<string, unknown>>(row.caller_info) ?? {},
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? undefined,
  };
}

function parseJson<T>(text: string | null): T | undefined {
  return text === null ? undefined : (JSON.parse(text) as T);
}
