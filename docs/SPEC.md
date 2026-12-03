# GitHub Access Broker (Executor App)

Version 2.0. Platform: Executor (Cloud, Self-host, Local). Primary consumers: AI coding agents
via MCP.

This is the stable contract. The original specification text is kept in substance; section 18
records how the open decisions were resolved, and section 20 lists project deltas from the
shared stack.

## 1. Purpose

Give an AI agent on a fresh environment (VM, container, worktree) a single, simple way to
obtain short-lived credentials to reach company Git repositories, a defined commit identity, and
no long-lived secrets in the agent process. Private keys and long-lived credentials never leave
Executor. This is a credentials and identity broker, not a full Git MCP server.

## 2. Problem landscape

GitHub has no clean per-agent identity primitive.

| Approach                                  | Strengths                                    | Weaknesses                                           |
| ----------------------------------------- | -------------------------------------------- | ---------------------------------------------------- |
| Human PAT / user OAuth                    | Simple                                       | Everything looks like a person                       |
| One GitHub App, installation tokens       | Short-lived, org-friendly, no seat per agent | One App is one bot identity; custom authors are weak |
| One GitHub App per agent                  | Distinct `[bot]` identities                  | Operational cost scales with agents                  |
| Machine user + many keys/PATs (agentsign) | Distinct Verified commits on one account     | Manual PATs, host setup, secrets near the agent      |
| Custom author on App token                | Soft labels in history                       | Not first-class, not verified                        |

Stance: optimise for org repos with short-lived App tokens and clear soft identity, make
guarantees explicit, and leave hard multi-identity and personal-repo modes as later extensions.

## 3. Goals (v1)

- Mint GitHub App installation tokens on demand (at most one hour).
- Keep App private keys only inside Executor.
- Map logical agent names to commit identity metadata (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`, an env
  block, a helper snippet).
- Narrow tokens by repository and permission where GitHub allows.
- Expose a small, typed MCP tool surface usable from a fresh environment with no host prep.
- Audit token issuance.
- Document exactly what attribution and verification the caller gets.

## 4. Non-goals (v1)

Full git operations; PAT creation; N distinct Verified identities; personal-account repositories
as a guaranteed path; a signing oracle or `allowed_signers` CI product; hiding the token from the
agent that is meant to use it; GitLab and Bitbucket.

## 5. Identity model

A **logical agent** is a named identity in this app (for example `frontend-agent`). It is not
automatically a distinct GitHub user.

**Tier A, shared App bot (v1, required).** One GitHub App installed on the organization; many
logical agents share it. Commits using the bot identity show as the App's `[bot]`. The agent name
is carried in returned metadata, an optional trailer and naming practices. Guarantee: access as
the App, soft attribution to the bot. Not guaranteed: a distinct Verified face per agent.

**Tier B, strong per-agent principal.** Out of scope for v1. v1 code and docs must not claim it.

**AgentIdentity record.** `name` (unique slug), `display_name`, `tier` (always `app_bot`),
`github_app_account_id`, `installation_id`, `bot_login`, `bot_user_id`, `author_name`,
`author_email`, `committer_name`, `committer_email`, `default_permissions`,
`allowed_repositories`, `metadata`, `active`. Stored in `agent_identities`
(`app/migrations/0001_init.sql`).

Attribution rule: prefer author and committer equal to the App bot. Custom display names are
weak, unverified text.

## 6. Credential model

Executor stores the App private key, App ID or Client ID and an optional default installation
ID in an app-scoped account (`app/provider.ts`). The agent receives the installation token
(`ghs_...`), its expiry, the granted permissions and repositories, an identity block, `git_env`
and a credential helper snippet that reads the token from the environment. The agent never
receives the private key, the JWT, or any management credential.

**Scoping rules (implemented in `app/services/scope.ts`).**

- Repositories are `owner/name`. The owner must be the installation's account, because GitHub's
  API takes bare names and would otherwise match a same-named repository silently.
- `allowed_repositories` is **enforced** (decision 2026-12-02): a request outside it fails
  closed; with no request, the token is limited to the list. With no list, a request passes to
  GitHub as is, and no request means every repository the installation can see (with a warning).
- Permissions: request, else the identity's `default_permissions`, else the broker default.

## 7. Functional requirements

### 7.1 `prepare_git_session` (preferred entrypoint)

Input: `agent` (required), `repositories`, `permissions`, `installation_id`, `as_bot_identity`
(default true), `caller_note` (audit only).

Output: `token`, `expires_at`, `permissions`, `repositories`, `repository_selection`,
`installation`, `identity` (agent, display name, tier, author and committer, `bot_login`,
`identity_source`, `suggested_trailer`, `attribution_note`), `git_env`,
`credential_helper_snippet`, `usage_notes`.

Flow: resolve identity, load the App account, build the JWT, read the installation, check scope,
`POST /app/installations/{id}/access_tokens`, assemble the response. Fails closed on a missing or
inactive agent, missing installation, scope violation or GitHub error. Never logs raw tokens.

`git_env` contains the spec's six variables plus `GIT_TERMINAL_PROMPT=0` and
`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` entries that install an env-only
credential helper. Exporting `git_env` alone is enough to push over HTTPS.

### 7.1a `refresh_git_session`

Tokens last at most one hour and GitHub cannot extend them. `prepare_git_session` returns a
`session_id`; `refresh_git_session({ session_id })` mints a fresh token for the session's stored
agent, repositories, permissions and identity choice, re-checking the agent, and returns the same
package. Sessions store scope only, never tokens, and can be refreshed for 7 days.

### 7.2 `mint_installation_token`

The same primitive without the session package. `agent` is optional; when given, its scope rules
apply and its identity metadata is returned.

### 7.3 Identity tools

`get_agent_identity`, `list_agent_identities`, `upsert_agent_identity` (admin; approval on every
call), `delete_agent_identity` (admin; approval on every call; removes the identity and its
sessions, keeps audit rows), `health_check` (proves minting with a throwaway, immediately revoked `metadata: read`
token; returns no token). Addition: `list_mint_audit` (admin read of the audit log).

### 7.4 Trailer convention (non-enforced)

`Agent: frontend-agent <frontend-agent@bots.example>`. The email part is added only when the
identity's `metadata.trailer_email` is set. This app does not verify trailers. Callers who need
cryptographic binding must not pretend trailers provide it.

## 8. Tool surface

| Tool                      | Kind     | Approval                            | Annotations               |
| ------------------------- | -------- | ----------------------------------- | ------------------------- |
| `prepare_git_session`     | mutation | `MINT_APPROVAL` (default `never()`) | not read-only, open world |
| `refresh_git_session`     | mutation | `MINT_APPROVAL`                     | not read-only, open world |
| `mint_installation_token` | mutation | `MINT_APPROVAL`                     | not read-only, open world |
| `get_agent_identity`      | query    | none                                | read-only                 |
| `list_agent_identities`   | query    | none                                | read-only                 |
| `upsert_agent_identity`   | mutation | `always()`                          | idempotent, open world    |
| `delete_agent_identity`   | mutation | `always()`                          | destructive               |
| `health_check`            | query    | none                                | read-only, open world     |
| `list_mint_audit`         | query    | none                                | read-only                 |

## 9. Non-functional requirements

Security: keys only in Executor account storage; short-lived, narrowed tokens; audit every mint
attempt (agent, repositories, permissions, outcome, time, caller note) without token values;
approvals available on mint and upsert. Reliability: clear errors for clock skew, wrong
installation, insufficient permissions and unknown agents; idempotent upserts by name.
Usability: one `prepare_git_session` call is enough to commit and push over HTTPS from a clean
VM, with no host init or git shims. Honesty: responses and SKILL.md state Tier A limits plainly.

## 10. Attribution guarantees (normative)

When `as_bot_identity` is true and author and committer match the App bot: GitHub should show the
App's bot as the commit identity in the usual way. Multiple logical agents sharing that App are
not distinct GitHub users. This app does not guarantee SSH/GPG Verified commits and does not ship
`allowed_signers` enforcement. Commits created with `git commit` and pushed are unsigned, so
GitHub does not mark them Verified.

When custom author or committer values are used: they are soft labels only, with no platform
verification.

## 11. Explicit limitations

Org-first (personal-account repositories unsupported in v1). Shared bot face. No PAT minting.
No host takeover (the agent must apply `git_env` or the snippet). Token visibility (the token is
returned so git can use it; the App key is what is protected). No commit signing in v1.

## 12. Data model

`agent_identities` as in section 5. `mint_audit`: `id`, `tool`, `agent_name`,
`installation_id`, requested and granted repositories and permissions, `status`
(`pending`, `success`, `failure`), `error_code`, `error_message`, `expires_at`, `caller_info`,
`created_at`, `finished_at`. No token column. Rows are written reserve-call-publish: a pending
row first, GitHub called outside any transaction, then a conditional update.

## 13. Executor implementation notes

TypeScript app via `defineApp`, framework pinned to the host's `executor apps framework`
version. App-scoped provider account with `plain` App ID, `raw` private key and optional `plain`
default installation ID. JWT (RS256) built with WebCrypto inside the app; GitHub's PKCS#1 key is
wrapped into PKCS#8 by hand because app code runs in a Worker. GitHub API version header
`2022-11-28`. SKILL.md ships in `app/skills/github-access-broker/`.

## 14. Example agent flow

Fresh VM; agent calls `prepare_git_session({ agent: "frontend-agent", repositories:
["acme/web"] })`, exports `git_env`, uses git and GitHub tools to fetch, commit, push and open a
PR. History shows the App bot. After about an hour, it calls `prepare_git_session` again.

## 15. Success criteria (v1)

1. A scoped, expiring token and identity in one tool call.
2. The App private key never appears in tool results or agent-visible logs.
3. A cooperative agent can push to an allowed org repo over HTTPS without host init or global
   gitconfig (`scripts/smoke-push.mjs`).
4. README and SKILL.md state Tier A attribution and org-first scope without contradiction.
5. Mint attempts are auditable without storing tokens.
6. `health_check` detects broken App or installation configuration.

## 16. Future work

Sealed push proxy so the agent never holds `ghs_`; Tier B (one App per agent, or brokered
machine-user signing); a signing service; a personal-repo strategy; a policy engine beyond
`allowed_repositories`; other hosts.

## 17. Relationship to agentsign

agentsign gives distinct Verified agents on one machine user with host credential helpers and CI
`allowed_signers`. This app gives org App tokens to ephemeral environments with the key held in
Executor. Do not re-implement agentsign here; strong per-agent identity is Tier B or
agentsign-style verification alongside, never undeclared behaviour of this app.

## 18. Resolved decisions

| Decision                             | Resolution                                                                                                                                                                                               |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default permissions                  | `contents: write`, `pull_requests: write`, `metadata: read`, enough for the section 14 flow including a PR                                                                                               |
| Who may call `upsert_agent_identity` | Any caller with access to the app, but every call requires approval (`always()`). A connection in **Automatic** approval mode bypasses the prompt, so restrict app access or connection modes for agents |
| Cache `bot_user_id`                  | Yes: fetched at upsert from `GET /users/<slug>[bot]` and cached on the identity; re-fetched and cached by `prepare_git_session` if missing                                                               |
| Credential helper flavour            | Env-only `GIT_CONFIG_*` entries in `git_env`, plus a one-shot `git -c` snippet; both read `$GH_TOKEN` and write nothing                                                                                  |
| `allowed_repositories`               | Enforced, not advisory                                                                                                                                                                                   |
| Multiple Apps                        | One App per Executor app (one account slot). Copy the Executor app for another App                                                                                                                       |
| Mint approvals                       | `MINT_APPROVAL` constant in `app/tools.ts`; change to `always()` for human-gated orgs                                                                                                                    |

## 19. Handoff checklist

Read sections 2 and 5 before writing tools. Keep the surface small. Wire real JWT to installation
token and test on an org installation. Keep SKILL.md honest. Do not scope-creep into signing,
PATs or personal-repo magic.

## 20. Project deltas from the maintainers' usual stack

This is an Executor app, not a Void app on Cloudflare. Kept: pnpm, Vite+ (`vp check`,
`vp test`), TypeScript 7 strict, the config files, the docs system, the one-service-layer
principle and status-transition concurrency. Dropped: Void, Svelte, D1/Drizzle (Executor's app
SQLite instead), zod (Executor schemas validate tool input), Cloudflare deploy. App imports use
`.js` extensions because Executor builds with NodeNext resolution.
