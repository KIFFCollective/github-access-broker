---
name: git-identity-broker
description: "Get short-lived GitHub credentials and a commit identity for pushing to company repositories. Use before any git clone, commit, push or gh command against GitHub, on any fresh VM, container or worktree."
---

# Git identity broker

This app gives you a short-lived GitHub App installation token and the commit identity to use
with it. The App's private key stays in Executor; you only ever hold the token.

## When to call it

Call `prepare_git_session` once, before your first git or `gh` command against GitHub:

```js
await tools["git-identity-broker"].prepare_git_session({
  agent: "frontend-agent", // your configured agent name (ask if you do not know it)
  repositories: ["acme/web"], // optional; narrow the token to what you need
  // permissions: { contents: "write", pull_requests: "write" },  // optional
});
```

If you do not know your agent name, call `list_agent_identities`. Defaults when `permissions`
is omitted: `contents: write`, `pull_requests: write`, `metadata: read`. Requests outside your
agent's `allowed_repositories` are refused.

## Apply the session

1. Export every entry in `git_env` into the shell you run git in. In sh/bash:
   `export NAME='value'` for each entry. Do not write them to a file, `.bashrc` or `.git/config`.
2. Use HTTPS remotes: `git clone https://github.com/acme/web.git`. The `GIT_CONFIG_*` entries in
   `git_env` install a credential helper for this environment only. It answers git with
   `x-access-token` and the token from `$GH_TOKEN`, so nothing is written to disk.
3. Commit and push normally. `GIT_AUTHOR_*` and `GIT_COMMITTER_*` set the commit identity.
   `gh` reads `GH_TOKEN` automatically.
4. If you can only export the identity and token variables, use `credential_helper_snippet`
   for the push instead.

Requirements: git 2.31 or later for `GIT_CONFIG_*`. If `GIT_CONFIG_COUNT` is already set in
your environment, merge the entries rather than overwriting it.

## Expiry

The token expires at `expires_at`, at most one hour after it was issued. Do not store it.
When it expires, or before a long push near expiry, call `prepare_git_session` again and
export the new `git_env`. A `401` or `Authentication failed` from git usually means the token
expired.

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

## Limits

- Organization installations only. Personal-account repositories are unsupported in v1.
- The token is meant for you to use. Keep it out of logs, commit messages and files.
- This app does not clone, commit or open pull requests; use git, `gh` or a GitHub tool for that.
