/**
 * Decide which repositories and permissions a token is minted for.
 *
 * Rules (see docs/SPEC.md section 6):
 * - Repositories are written `owner/name`. The owner must be the installation's account, because
 *   GitHub's API takes bare names and would otherwise silently match a same-named repository.
 * - An identity's `allowed_repositories` is enforced: a request outside it fails closed. With no
 *   request, the token is limited to that list.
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

/** Normalise and de-duplicate a stored or requested repository list. */
export function normaliseRepositoryList(inputs: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const input of inputs) {
    const full = formatRepository(parseRepository(input));
    seen.set(full.toLowerCase(), full);
  }
  return [...seen.values()];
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
  const chosen = requested.length > 0 ? requested : allowed;
  if (chosen.length === 0) {
    return { names: undefined, fullNames: [] };
  }

  const allowedSet = new Set(allowed.map((repo) => repo.toLowerCase()));
  const refs = normaliseRepositoryList(chosen).map(parseRepository);
  for (const ref of refs) {
    const full = formatRepository(ref);
    if (ref.owner.toLowerCase() !== options.installationOwner.toLowerCase()) {
      throw new BrokerError(
        "repository_owner_mismatch",
        `${full} is not owned by ${options.installationOwner}, the account this installation belongs to. Use the installation for ${ref.owner}, or request repositories under ${options.installationOwner}.`,
      );
    }
    if (allowedSet.size > 0 && !allowedSet.has(full.toLowerCase())) {
      throw new BrokerError(
        "repository_not_allowed",
        `${full} is not in this agent's allowed_repositories. Ask an operator to add it with upsert_agent_identity.`,
      );
    }
  }
  return { names: refs.map((ref) => ref.name), fullNames: refs.map(formatRepository) };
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
