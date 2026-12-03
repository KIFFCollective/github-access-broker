/**
 * One error type for every failure the broker reports to a caller.
 *
 * Executor shows a thrown error's message to the caller, so messages are written for an agent or
 * operator to act on. They never contain a token, a JWT or key material.
 */

export type BrokerErrorCode =
  | "invalid_input"
  | "unknown_agent"
  | "inactive_agent"
  | "account_mismatch"
  | "missing_installation"
  | "installation_not_found"
  | "installation_suspended"
  | "repository_owner_mismatch"
  | "repository_not_allowed"
  | "invalid_private_key"
  | "github_auth_failed"
  | "clock_skew"
  | "insufficient_permissions"
  | "bot_identity_unavailable"
  | "unknown_session"
  | "session_expired"
  | "github_error";

export class BrokerError extends Error {
  readonly code: BrokerErrorCode;

  constructor(code: BrokerErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = "BrokerError";
    this.code = code;
  }
}

/** The code for audit rows: a BrokerError's own code, or a generic one for anything else. */
export function errorCodeOf(error: unknown): string {
  return error instanceof BrokerError ? error.code : "internal_error";
}

/** A short, safe message for audit rows. */
export function errorMessageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 1000);
}
