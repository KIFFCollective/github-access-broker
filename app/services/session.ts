/**
 * Turn a minted token and an identity into what an agent applies: a commit identity, an
 * environment block and usage notes. Pure functions; no I/O.
 *
 * Attribution (docs/SPEC.md section 10): with the App bot identity, commits are attributed to
 * the App's `[bot]` account. Every logical agent sharing the App shares that face. Commits made
 * with `git commit` and pushed over HTTPS are not signed, so GitHub does not mark them Verified.
 */

import type { AgentIdentity } from "./identities.js";

export const ATTRIBUTION_NOTE =
  "Commits using these author/committer values are attributed to the GitHub App bot. Logical agent name is not a separate GitHub user.";

export const CUSTOM_ATTRIBUTION_NOTE =
  "These author/committer values are custom text set for this agent. GitHub treats them as unverified labels: they are not tied to the GitHub App or to any GitHub user, and they are not Verified.";

export interface BotIdentity {
  /** For example `acme-agents[bot]`. */
  readonly login: string;
  readonly userId: number;
}

export interface CommitIdentity {
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly source: "app_bot" | "custom";
}

/** GitHub's noreply address for a bot: `<id>+<login>@users.noreply.github.com`. */
export function botNoreplyEmail(bot: BotIdentity): string {
  return `${bot.userId}+${bot.login}@users.noreply.github.com`;
}

/**
 * The commit identity to apply. `asBotIdentity` (the default) always uses the App bot. Otherwise
 * the identity's custom values are used, each falling back to the bot's when unset.
 */
export function commitIdentity(
  identity: AgentIdentity,
  bot: BotIdentity,
  asBotIdentity: boolean,
): CommitIdentity {
  const botName = bot.login;
  const botEmail = botNoreplyEmail(bot);
  const hasCustom =
    identity.authorName !== undefined ||
    identity.authorEmail !== undefined ||
    identity.committerName !== undefined ||
    identity.committerEmail !== undefined;
  if (asBotIdentity || !hasCustom) {
    return {
      authorName: botName,
      authorEmail: botEmail,
      committerName: botName,
      committerEmail: botEmail,
      source: "app_bot",
    };
  }
  const authorName = identity.authorName ?? botName;
  const authorEmail = identity.authorEmail ?? botEmail;
  return {
    authorName,
    authorEmail,
    committerName: identity.committerName ?? authorName,
    committerEmail: identity.committerEmail ?? authorEmail,
    source: "custom",
  };
}

/**
 * The optional, non-enforced commit trailer naming the logical agent (SPEC 7.4). An email is
 * added only when the operator set `metadata.trailer_email`.
 */
export function suggestedTrailer(identity: AgentIdentity): string {
  const email = identity.metadata["trailer_email"];
  return typeof email === "string" && email.length > 0
    ? `Agent: ${identity.name} <${email}>`
    : `Agent: ${identity.name}`;
}

/**
 * The credential helper, as one git config value. It answers git's `get` request with the token
 * from `$GH_TOKEN` at the moment git asks, so the token is never written to `.git/config` or any
 * other file. The empty helper value before it clears helpers configured elsewhere (such as a
 * keychain), so no other helper stores the short-lived token.
 */
export const CREDENTIAL_HELPER =
  '!f() { test "$1" = get || return 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';

const HELPER_KEY = "credential.https://github.com.helper";

/**
 * Rewrites SSH remotes to HTTPS for this environment only, so clones made with
 * `git@github.com:owner/repo.git` push with the broker token instead of a personal SSH key.
 * `insteadOf` is multi-valued; each entry adds one prefix.
 */
export const HTTPS_REWRITE_KEY = "url.https://github.com/.insteadOf";
export const SSH_PREFIXES = ["git@github.com:", "ssh://git@github.com/"] as const;

/**
 * Environment variables to export before running git or gh.
 *
 * `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` (git 2.31 and later) add config
 * for every git command in the environment without writing any file, so exporting this block is
 * enough for `git push` over HTTPS, including from clones whose remote is an SSH URL. If the agent
 * already sets `GIT_CONFIG_COUNT`, it must merge.
 */
export function gitEnv(token: string, identity: CommitIdentity): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: identity.authorName,
    GIT_AUTHOR_EMAIL: identity.authorEmail,
    GIT_COMMITTER_NAME: identity.committerName,
    GIT_COMMITTER_EMAIL: identity.committerEmail,
    GH_TOKEN: token,
    GITHUB_TOKEN: token,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(2 + SSH_PREFIXES.length),
    GIT_CONFIG_KEY_0: HELPER_KEY,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: HELPER_KEY,
    GIT_CONFIG_VALUE_1: CREDENTIAL_HELPER,
    ...Object.fromEntries(
      SSH_PREFIXES.flatMap((prefix, i) => [
        [`GIT_CONFIG_KEY_${i + 2}`, HTTPS_REWRITE_KEY],
        [`GIT_CONFIG_VALUE_${i + 2}`, prefix],
      ]),
    ),
  };
}

/**
 * A one-shot alternative to the GIT_CONFIG_* variables, for agents that export only the
 * identity and token variables. It reads `$GH_TOKEN` from the environment and writes nothing.
 */
export function credentialHelperSnippet(): string {
  return [
    "# Requires GH_TOKEN in the environment. Writes nothing to disk.",
    `git -c '${HELPER_KEY}=' \\`,
    `    -c '${HELPER_KEY}=${CREDENTIAL_HELPER}' \\`,
    "    push origin HEAD",
  ].join("\n");
}

export function usageNotes(options: {
  readonly expiresAt: string;
  readonly source: CommitIdentity["source"];
  readonly warnings: readonly string[];
}): string[] {
  const notes = [
    "Export git_env (or equivalent) before git commit/push.",
    "Prefer HTTPS remotes with x-access-token: use https://github.com/<owner>/<repo>.git; the credential helper in git_env supplies x-access-token and $GH_TOKEN. git_env also rewrites git@github.com: remotes to HTTPS, so existing SSH clones work without changing their remote.",
    "Do not persist the token to disk; call refresh_git_session with session_id after expiry.",
    `The token expires at ${options.expiresAt}. To keep working after that, call refresh_git_session with this session_id and export the new git_env. Git saying "Authentication failed" usually means the token expired.`,
    'If GitHub refuses an action with 403 or "permission denied" while the token is still valid, the agent lacks access: commit your work locally, report exactly what was refused, and wait. Once an operator fixes access, refresh_git_session (or prepare_git_session for a different scope) picks it up.',
    "Commits pushed with git are not signed, so GitHub does not mark them Verified.",
    "The GIT_CONFIG_* entries need git 2.31 or later. If your environment already sets GIT_CONFIG_COUNT, merge the entries instead of overwriting.",
  ];
  if (options.source === "custom") {
    notes.push(CUSTOM_ATTRIBUTION_NOTE);
  }
  return [...notes, ...options.warnings];
}
