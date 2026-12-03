/**
 * Decide which repositories and permissions a token is minted for.
 *
 * Rules (see docs/SPEC.md section 6):
 * - Repositories are written `owner/name`. The owner must be the installation's account, because
 *   GitHub's API takes bare names and would otherwise silently match a same-named repository.
 * - An identity's `allowed_repositories` is enforced: a request outside it fails closed. With no
 *   request, the token is limited to that list.
 * - An allowed entry `owner/*` matches every repository of that owner, including ones created
 *   later (such as new forks). With a wildcard and no request, the token is not narrowed, so it
 *   covers everything the installation can see; callers get a warning and should pass
 *   repositories. Requests themselves never contain wildcards.
 * - Permissions default to the identity's `default_permissions`, else DEFAULT_PERMISSIONS.
 */

import { BrokerError } from "./errors.js";

/** Enough for the spec's success path: clone, commit, push, open a pull request. */
export const DEFAULT_PERMISSIONS: Readonly<Record<string, string>> = {
  contents: "write",
  pull_requests: "write",
  metadata: "read",
};

const PERMISSION_LEVELS = new Set(["read", "write", "admin"]);
const PERMISSION_NAME = /^[a-z][a-z0-9_]*$/;
const REPO_PART = /^[A-Za-z0-9_.-]+$/;

export interface RepositoryRef {
  readonly owner: string;
  readonly name: string;
}

/** Parse `owner/name` (an optional `https://github.com/` prefix or `.git` suffix is tolerated). */
export function parseRepository(input: string): RepositoryRef {
  const trimmed = input
    .trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "");
  const parts = trimmed.split("/");
  const [owner, name] = parts;
  if (parts.length !== 2 || !owner || !name || !REPO_PART.test(owner) || !REPO_PART.test(name)) {
    throw new BrokerError(
      "invalid_input",
      `"${input}" is not a repository in owner/name form, such as "acme/web".`,
    );
  }
  return { owner, name };
}

export function formatRepository(ref: RepositoryRef): string {
  return `${ref.owner}/${ref.name}`;
}

export const WILDCARD = "*";

/** Parse an `allowed_repositories` entry: `owner/name` or `owner/*`. */
export function parseAllowedEntry(input: string): RepositoryRef {
  const trimmed = input.trim();
  if (trimmed.endsWith(`/${WILDCARD}`)) {
    const owner = trimmed.slice(0, -2);
    if (!REPO_PART.test(owner)) {
      throw new BrokerError(
        "invalid_input",
        `"${input}" is not a valid owner wildcard, such as "acme/*".`,
      );
    }
    return { owner, name: WILDCARD };
  }
  return parseRepository(trimmed);
}

export function isWildcard(ref: RepositoryRef): boolean {
  return ref.name === WILDCARD;
}

/** Normalise and de-duplicate a requested repository list (no wildcards). */
export function normaliseRepositoryList(inputs: readonly string[]): string[] {
  return dedupe(inputs.map((input) => formatRepository(parseRepository(input))));
}

/** Normalise and de-duplicate an `allowed_repositories` list (wildcards allowed). */
export function normaliseAllowedList(inputs: readonly string[]): string[] {
  return dedupe(inputs.map((input) => formatRepository(parseAllowedEntry(input))));
}

function dedupe(fullNames: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const full of fullNames) {
    seen.set(full.toLowerCase(), full);
  }
  return [...seen.values()];
}

/** Whether `full` (owner/name) is covered by an allowed list, exactly or by an owner wildcard. */
export function isAllowed(full: string, allowed: readonly string[]): boolean {
  const ref = parseRepository(full);
  const wanted = new Set([full.toLowerCase(), `${ref.owner}/${WILDCARD}`.toLowerCase()]);
  return allowed.some((entry) => wanted.has(entry.toLowerCase()));
}

export interface RepositoryScope {
  /** Bare names for GitHub's API, or undefined for every repository the installation can see. */
  readonly names: string[] | undefined;
  /** The same list as `owner/name`, for audit and output. */
  readonly fullNames: string[];
}

export function resolveRepositories(options: {
  readonly requested: readonly string[] | undefined;
  readonly allowed: readonly string[] | undefined;
  readonly installationOwner: string;
}): RepositoryScope {
  const allowed = options.allowed ?? [];
  const requested = options.requested ?? [];
  if (requested.length === 0) {
    const wildcards = allowed.map(parseAllowedEntry).filter(isWildcard);
    if (allowed.length === 0 || wildcards.length > 0) {
      // A wildcard owner was checked against the installation when it was saved, so an
      // unnarrowed token stays within that owner. Re-check in case the installation changed.
      for (const ref of wildcards) {
        assertOwner(ref, options.installationOwner);
      }
      return { names: undefined, fullNames: [] };
    }
  }

  const chosen = requested.length > 0 ? requested : allowed;
  const refs = normaliseRepositoryList(chosen).map(parseRepository);
  for (const ref of refs) {
    const full = formatRepository(ref);
    assertOwner(ref, options.installationOwner);
    if (allowed.length > 0 && !isAllowed(full, allowed)) {
      throw new BrokerError(
        "repository_not_allowed",
        `${full} is not in this agent's allowed_repositories. Ask an operator to add it with upsert_agent_identity.`,
      );
    }
  }
  return { names: refs.map((ref) => ref.name), fullNames: refs.map(formatRepository) };
}

function assertOwner(ref: RepositoryRef, installationOwner: string): void {
  if (ref.owner.toLowerCase() !== installationOwner.toLowerCase()) {
    const full = formatRepository(ref);
    throw new BrokerError(
      "repository_owner_mismatch",
      `${full} is not owned by ${installationOwner}, the account this installation belongs to. Use the installation for ${ref.owner}, or request repositories under ${installationOwner}.`,
    );
  }
}

/** Validate a permission map: names like `contents`, levels `read`, `write` or `admin`. */
export function validatePermissions(
  permissions: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, level] of Object.entries(permissions)) {
    if (!PERMISSION_NAME.test(name) || !PERMISSION_LEVELS.has(level)) {
      throw new BrokerError(
        "invalid_input",
        `Permission "${name}: ${level}" is not valid. Use GitHub App permission names with "read", "write" or "admin".`,
      );
    }
    out[name] = level;
  }
  return out;
}

export function resolvePermissions(options: {
  readonly requested: Readonly<Record<string, string>> | undefined;
  readonly identityDefault: Readonly<Record<string, string>> | undefined;
}): Record<string, string> {
  const source =
    options.requested && Object.keys(options.requested).length > 0
      ? options.requested
      : options.identityDefault && Object.keys(options.identityDefault).length > 0
        ? options.identityDefault
        : DEFAULT_PERMISSIONS;
  return validatePermissions(source);
}
