# Decisions

One line per non-obvious choice, newest at the bottom.

- 2026-12-02: Framework first pinned to `apps@0.0.1-beta.122` (host `2.0.0-beta.41`). Superseded below.
- 2026-12-02: `allowed_repositories` is enforced, not advisory (maintainer decision).
- 2026-12-02: Repository owner must equal the installation account. GitHub's token API takes bare repo names, so `other/web` could otherwise match `acme/web`.
- 2026-12-02: One GitHub App per Executor app. Executor account slots are fixed per app and a tool cannot choose an account per call; `.many()` is documented for user scope only.
- 2026-12-02: The GitHub App account is app-scoped (`app.accounts`), linked by app editors. Agents never link or see it.
- 2026-12-02: Private key field is `raw()`; app code must read it to sign. App ID and default installation are `plain()`.
- 2026-12-02: JWT signed with WebCrypto, PKCS#1 wrapped to PKCS#8 by hand. App code runs in a Worker, so `node:crypto` is not relied on. No JWT library added.
- 2026-12-02: `git_env` adds env-only `GIT_CONFIG_*` credential helper entries beyond the spec's six variables, so exporting `git_env` alone makes `git push` work with no file written. Needs git 2.31+.
- 2026-12-02: Default permissions `contents: write`, `pull_requests: write`, `metadata: read`.
- 2026-12-02: `bot_user_id` fetched unauthenticated from `GET /users/<slug>[bot]` (an App JWT is not accepted there) and cached on the identity.
- 2026-12-02: `health_check` proves minting by minting a `metadata: read` token and revoking it at once. Simpler than inferring from installation metadata, and it tests the exact path agents use.
- 2026-12-02: Audit `success` boolean from the spec became `status` (`pending`/`success`/`failure`) for reserve-call-publish.
- 2026-12-02: Audit IDs are `crypto.randomUUID()` (v4). The stack prefers v7, but no package is added; rows are ordered by `created_at`.
- 2026-12-02: No caller identity API exists in the framework, so audit `caller_info` holds the linked account ID and an optional `caller_note` input. Executor's Activity log records the real caller per call.
- 2026-12-02: Added `list_mint_audit` (read-only) so the audit is readable without database access. Not in the spec's tool table.
- 2026-12-02: Mint approval is a code constant (`MINT_APPROVAL`, default `never()`). Approval rules receive only the tool input, so a runtime setting cannot drive them.
- 2026-12-02: Personal-account installations get a warning, not a refusal, matching "may fail or behave poorly; unsupported".
- 2026-12-02: Tooling follows the maintainers' usual web stack (pnpm, Vite+, TypeScript 7) without its Cloudflare parts. Tests use `node:sqlite` with the real migrations as a stand-in for `ctx.sql`.
- 2026-12-02: App imports use `.js` extensions (Executor builds with NodeNext), unlike the stack's `.ts` rule.
- 2026-12-02: Host upgraded to Executor `2.0.0-beta.79`; framework pin raised to `apps@0.0.1-beta.148`. Added the account form `guide` and field titles/descriptions (setup help does not change the provider identity; no account was linked yet).
- 2026-12-03: Every public broker result passes through `jsonSafe` (drops `undefined` keys). Executor beta.79 fails a tool call with an opaque 502 when output holds `undefined`, even for optional schema fields. A test guards all outputs.
- 2026-12-03: `scripts/smoke-push.mjs` sends the program to `executor execute --file -` on stdin; on Windows the CLI is a `.cmd` shim that needs a shell, which split `--code`.
- 2026-12-03: Renamed to **GitHub Access Broker** (`github-access-broker`): GitHub only, App tokens only. Executor derives the slug from the app name, so they cannot differ. The repo folder stays `agent-passport`.
- 2026-12-03: Expiry is handled by `refresh_git_session`, not "call prepare again" (confusing for agents) and not "extend" (GitHub cannot extend a token). It takes the `session_id` from `prepare_git_session`.
- 2026-12-03: Sessions (`git_sessions`, migration 0002) store scope only, never tokens. Refresh re-runs the full mint path, so deactivation and `allowed_repositories` changes apply on the next refresh. Refreshable for 7 days from creation, long enough to wait out an operator's weekend.
- 2026-12-03: `delete_agent_identity` (approval always) removes the identity and its sessions, keeps audit rows, and cannot revoke tokens already minted (the broker never holds them). Deactivation remains the reversible option.
- 2026-12-03: App icon is a shield with a git branch, declared as light and dark SVG data URIs on the requirements (`icons`).
- 2026-12-03: Fork support is on hold. GitHub's fork API needs the App installed on the source account too, so an App token cannot fork an outside upstream or open a PR back to it. Waiting on the maintainer's answer about where upstreams live.
- 2026-12-03: `allowed_repositories` accepts `owner/*`, which matches every repository of that owner, including ones created later (new forks). The owner must still be the installation's account. With a wildcard and no requested repositories, the token is not narrowed (the existing warning says so); requests never contain wildcards.
- 2026-12-03: Fork flow uses a user-linked GitHub tool (or a person) for the fork and the upstream pull request, and the broker for commits. GitHub requires the App on the source account to fork or open a PR there, so the broker cannot do those steps. The skill describes this generically and says who authored what.
- 2026-12-03: Admin page (`app/ui/`, React, Tailwind) calls the existing tools only. No UI-only operations, so the page adds nothing an agent's connection could reach. Shared output schemas moved to `app/schemas.ts` so the browser imports no server code.
- 2026-12-03: `git_env` adds `url.https://github.com/.insteadOf` for `git@github.com:` and `ssh://git@github.com/`, so existing SSH clones push with the broker token without changing their remote. `GIT_CONFIG_COUNT` is now 4.
- 2026-12-03: Credential helper (`helper/`, one TypeScript file run by Node's type stripping, no dependencies) calls the broker through `executor execute`, stores only the session ID and mints on every `get`. Simplicity and the no-token-on-disk rule win over caching; the cost is one Executor call and one audit row per git network command. It returns `password_expiry_utc` and is enabled per folder with `includeIf`.
- 2026-12-03: Added the `onboard-agent` skill: the agent drafts and verifies, the operator decides and approves. It tells the agent to get explicit consent when its connection's approvals are automatic.
