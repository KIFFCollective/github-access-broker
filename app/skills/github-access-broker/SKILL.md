---
name: github-access-broker
description: "Get short-lived GitHub credentials and a commit identity for pushing to company GitHub repositories. Use before any git clone, fetch, commit, push or gh command against GitHub, on any fresh VM, container or worktree, and again when git reports 'Authentication failed'."
---

# GitHub Access Broker

This app gives you a short-lived GitHub App installation token and the commit identity to use
with it. The App's private key stays in Executor; you only ever hold the token. It works for
GitHub only.

## The short version

1. `prepare_git_session` once. Keep the `session_id` it returns.
2. Export every `git_env` entry. Use `https://github.com/<owner>/<repo>.git` remotes.
3. Work with normal git and `gh`.
4. When git says `Authentication failed` (the token expired, at most one hour), call
   `refresh_git_session` with your `session_id`, export the new `git_env`, and retry.
5. When GitHub refuses with `403` while the token is valid, you lack access. Commit locally,
   report what was refused, and wait. Do not look for another way in.

## Start a session

```js
const s = await tools["github-access-broker"].prepare_git_session({
  agent: "frontend-agent", // your configured agent name
  repositories: ["acme/web"], // optional; narrow the token to what you need
  // permissions: { contents: "write", pull_requests: "write" },  // optional
});
// keep s.session_id for later
```

If you do not know your agent name, call `list_agent_identities` or ask the person who set you
up. Defaults when `permissions` is omitted: `contents: write`, `pull_requests: write`,
`metadata: read`. Requests outside your agent's `allowed_repositories` are refused with
`repository_not_allowed`. An operator may allow a whole owner with an entry like `org/*`; then
always pass `repositories` so your token is narrowed to what you need.

## Apply the session

1. Export every entry in `git_env` into the shell you run git in. In sh/bash:
   `export NAME='value'` for each entry. Do not write them to a file, `.bashrc` or `.git/config`.
2. Use HTTPS remotes: `git clone https://github.com/acme/web.git`. The `GIT_CONFIG_*` entries in
   `git_env` install a credential helper for this environment only. It answers git with
   `x-access-token` and the token from `$GH_TOKEN`, so nothing is written to disk. `git_env` also
   sends `git@github.com:` remotes over HTTPS, so existing SSH clones work as they are.
3. Commit and push normally. `GIT_AUTHOR_*` and `GIT_COMMITTER_*` set the commit identity.
   `gh` reads `GH_TOKEN` automatically.
4. If you can only export the identity and token variables, use `credential_helper_snippet`
   for the push instead.

Requirements: git 2.31 or later for `GIT_CONFIG_*`. If `GIT_CONFIG_COUNT` is already set in
your environment, merge the entries rather than overwriting it.

If your shell does not keep exported variables between commands, apply `git_env` to each git
command. If the folder already uses the broker's credential helper
(`git config github-access-broker.agent` prints a name), just use git: in an agent session the
helper fetches and refreshes tokens itself. Its `status` command says which identity git would
use and why, and `status --check` also asks whether you may reach this repository. If git stops with a `github-access-broker:` message, report it; do not look for
another login.

## Keep working after expiry

Tokens last at most one hour (`expires_at`) and cannot be extended. Do not call
`prepare_git_session` again for the same work; refresh instead:

```js
const s2 = await tools["github-access-broker"].refresh_git_session({ session_id: s.session_id });
// export s2.git_env again, then retry the git command that failed
```

Refreshing reuses the session's agent, repositories and permissions, and re-checks your agent's
current settings. Refresh when:

- git reports `Authentication failed` or `401`, or `gh` says the token is invalid;
- `expires_at` is less than a few minutes away and you are about to push;
- an operator tells you your access was changed.

A session can be refreshed for 7 days. After `session_expired` or `unknown_session`, start a
new one with `prepare_git_session`. If you need a different repository or permission, start a
new session with the new scope rather than refreshing.

## When you are blocked

| What you see                                                       | Meaning                                 | Do this                                                             |
| ------------------------------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------- |
| git `Authentication failed`, HTTP `401`                            | Token expired                           | `refresh_git_session`, export, retry                                |
| HTTP `403`, `Permission denied`, `Resource not accessible`         | Token valid, access missing             | Commit locally, report exactly what was refused, wait, then refresh |
| `[repository_not_allowed]`                                         | Repo is outside your allowed list       | Report it; an operator must add the repo                            |
| `[insufficient_permissions]`                                       | The App was not granted that permission | Report it; an operator must change the App's permissions            |
| `[inactive_agent]`, `[unknown_agent]`                              | Your agent was paused or removed        | Stop and report                                                     |
| `[installation_suspended]`, `[github_auth_failed]`, `[clock_skew]` | Broker or App problem                   | Report it with the full message                                     |

When you report, include the repository, the command or API call, and the error text, so an
operator can fix access in one go. Never try to work around a refusal (for example with a
personal token, a different remote or another tool's credentials).

## Attribution: what you get and what you do not

When `as_bot_identity` is true (the default), your author and committer are the GitHub App's
bot identity, so GitHub attributes your commits to the App's `[bot]` account.

- Every logical agent that shares this App shares that bot face. Your agent name is not a
  separate GitHub user.
- Commits made with `git commit` and pushed over HTTPS are not signed. GitHub will not mark them
  Verified. This app does not provide SSH or GPG signing and does not enforce `allowed_signers`.
- If you pass `as_bot_identity: false` and your agent has custom author values, those values are
  unverified text labels only. Do not describe them as verified or as a GitHub user.

To show which logical agent made a change, add the `identity.suggested_trailer` line to your
commit message (for example `Agent: frontend-agent`) and put the agent name in branch names or
PR titles. This trailer is a convention only. GitHub does not check it and it gives no
cryptographic proof.

## Fork a repository, then send a pull request back

Use this when the change belongs in a repository outside your organization (the "upstream"):
fork it into the organization, work in the fork, and open a pull request back.

This app's token can only reach repositories where the GitHub App is installed, so it can
neither create the fork nor open the pull request on the upstream. Those two steps need a
GitHub **user** account. The commits in between still come from this app.

1. **Create the fork in the organization.** Either:
   - use a GitHub tool connected with a user account, if you have one. In Executor's GitHub
     app that is `tools.github.api.repos.createFork` with
     `{ path: { owner, repo }, body: { organization: "<org>" } }` (or
     `tools.github.mcp.fork_repository`). It acts as that person and may ask them to approve;
     or
   - ask a person to fork it in the GitHub web interface into the organization, and wait for
     them to give you the fork's name.

   Forking takes a few seconds. If the next step fails with `installation_not_found` or a 404
   right away, wait and try again.

2. **Get push access to the fork** with `prepare_git_session({ agent, repositories:
   ["<org>/<fork>"] })`. This needs the GitHub App installed on all of the organization's
   repositories and the fork covered by your `allowed_repositories` (for example `<org>/*`).
   A `[repository_not_allowed]` error means an operator has to add it.
3. **Work in the fork.** Clone `https://github.com/<org>/<fork>.git`, create a branch, commit,
   and push the branch to the fork. To bring the fork up to date with the upstream first,
   call GitHub's `POST /repos/<org>/<fork>/merge-upstream` with `{ "branch": "<base>" }`
   (`gh api -X POST repos/<org>/<fork>/merge-upstream -f branch=<base>`); it needs only access
   to the fork.
4. **Open the pull request on the upstream.** Either:
   - use the user-connected GitHub tool: `tools.github.api.pulls.create` with
     `{ path: { owner: "<upstream-owner>", repo: "<upstream-repo>" }, body: { title, body,
     head: "<org>:<branch>", base: "<base>" } }`; or
   - give the person this link to open it themselves:
     `https://github.com/<upstream-owner>/<upstream-repo>/compare/<base>...<org>:<branch>?expand=1`.

Be accurate about who did what: the fork and the pull request belong to the user account that
created them; the commits are attributed to the App's bot. Put your agent name in the pull
request description.

## Limits

- Organization installations only. Personal-account repositories are unsupported.
- Inside the organization, work in branches rather than forks. For outside repositories, see
  "Fork a repository, then send a pull request back".
- The token is meant for you to use. Keep it out of logs, commit messages and files.
- This app does not clone, commit or open pull requests; use git, `gh` or a GitHub tool for that.
