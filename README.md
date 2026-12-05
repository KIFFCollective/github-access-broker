# GitHub Access Broker

> **Status: beta.** Tested on Executor `2.0.0-beta.79` with `apps@0.0.1-beta.148`. Commits are
> attributed to a shared GitHub App bot; this project does not provide distinct GitHub users or
> Verified commits. Not affiliated with or endorsed by GitHub.

An [Executor](https://executor.sh/) app that gives an AI agent on a fresh VM, container or
worktree one simple way to get:

- a short-lived (at most one hour) GitHub App installation token for company repositories,
- a defined commit identity, and
- no long-lived secrets in the agent process.

Agents call it over MCP. The GitHub App private key stays in Executor's account storage and
never appears in tool results. This is a credentials and identity broker, not a git server: once
an agent has a session, it uses ordinary git, `gh` or GitHub tools.

The full contract is in [docs/SPEC.md](docs/SPEC.md). Setting up the GitHub App is in
[docs/GITHUB_APP_SETUP.md](docs/GITHUB_APP_SETUP.md).

## Tools

| Tool                      | Kind     | Approval            | Purpose                                                  |
| ------------------------- | -------- | ------------------- | -------------------------------------------------------- |
| `prepare_git_session`     | mutation | none (configurable) | Main entrypoint: token, identity, `git_env`, usage notes |
| `refresh_git_session`     | mutation | none (configurable) | New token for an existing session after expiry           |
| `mint_installation_token` | mutation | none (configurable) | Bare token, optional agent metadata                      |
| `get_agent_identity`      | query    | none                | Read one identity                                        |
| `list_agent_identities`   | query    | none                | List identities                                          |
| `upsert_agent_identity`   | mutation | always              | Create or update an identity (admin)                     |
| `delete_agent_identity`   | mutation | always              | Delete an identity and its sessions (admin)              |
| `health_check`            | query    | none                | Prove the App can authenticate and mint                  |
| `list_mint_audit`         | query    | none                | Read the mint audit log (admin)                          |

Every mint attempt is audited (agent, requested and granted scope, outcome, expiry, caller
note). Token values are never stored.

GitHub caps installation tokens at one hour and cannot extend them. `prepare_git_session` also
returns a `session_id`; `refresh_git_session` takes it and mints a fresh token for the same
scope, re-checking the agent each time. Sessions hold scope only, never tokens, and can be
refreshed for 7 days.

It works only with GitHub (the name is deliberate), and it is a GitHub **App** broker: every
agent acts as the App's bot.

## Git credential helper

`helper/git-credential-github-access-broker.ts` lets plain git use the broker. One include for a
projects folder serves a person and their agents in the same clones: agent sessions get a bot
token whenever git needs one, and everyone else falls through to their own login. It also has a
manual override (`mode`), a `status` command (`--check` also asks the broker whether the agent may
reach the current repository) and an optional hook, per repository or global, that adds the
`Agent:` commit trailer. Orca bots can each have their own identity. See "Switch a machine over" in [docs/GITHUB_APP_SETUP.md](docs/GITHUB_APP_SETUP.md).

## Skills

- `github-access-broker`: day-to-day use by agents (sessions, refresh, what to do when blocked,
  forks).
- `onboard-agent`: an agent and an operator set up a new identity together, with the operator
  approving, then wire up the machine.

## Attribution and limitations

Read these before relying on the broker. They are part of the contract.

**Attribution.** When `as_bot_identity` is true (the default), author and committer are the
GitHub App's bot (`<slug>[bot]`, `<id>+<slug>[bot]@users.noreply.github.com`), so GitHub shows
the App's bot for the commit. Multiple logical agents sharing that App are not distinct GitHub
users. Commits made with `git commit` and pushed over HTTPS are not signed, so GitHub does not
mark them Verified; this app does not provide SSH/GPG "Verified" commits in the agentsign sense
and does not ship `allowed_signers` enforcement. Custom author/committer values are soft labels
only and carry no platform verification.

**Limitations.**

- **Org-first.** Designed for GitHub App installations on organizations. Personal-account
  repositories may fail or behave poorly and are unsupported in v1.
- **Shared bot face.** The default mode shares one App bot identity across logical agents. The
  agent name travels in tool output and an optional, unenforced `Agent:` commit trailer.
- **No PAT minting.** Machine-user and fine-grained PAT flows are out of scope.
- **No host takeover.** Unlike agentsign, this does not refuse human git on the machine.
  Nothing is installed unless you set it up: the agent applies `git_env`, or you include the
  credential helper for a folder, and only `setup-hooks` without `--local` changes global git
  config.
- **Agent detection is not a security boundary.** The helper reads environment variables to
  tell an agent from a person. An agent that unsets them, or reads your credential store, can
  use your login.
- **Token visibility.** The installation token is returned to the agent so git can use it. The
  App key is what is protected, not the token.
- **Signing.** Commit signing is not provided in v1.
- **One App per Executor app.** An Executor app has one GitHub App account slot. To broker a
  second GitHub App, copy the Executor app and link the other App there.

## Develop

Requires Node 26 (or 24) and pnpm 12.

```sh
pnpm install
pnpm check       # format, lint, type check and tests
pnpm typecheck   # tsc over app/, test/ (strict, NodeNext like Executor's build)
pnpm test        # unit tests; GitHub is mocked, SQLite is node:sqlite
```

Layout:

```
app/                 the deployable Executor app (uploaded as-is; node_modules is skipped)
  index.ts           defineApp: requirements and router
  icons.ts           the app icon (light and dark SVG)
  schemas.ts         output schemas shared by tools and the admin page
  ui/                the admin page (React): agents, audit, health
  provider.ts        the GitHub App account (App ID, raw private key, default installation)
  tools.ts           thin tool wrappers with schemas, annotations and approvals
  services/          all business logic: JWT, GitHub API, scoping, identities, audit, session
  migrations/        SQLite schema, applied on deploy (never edit an applied file)
  skills/            SKILL.md shipped to agents
test/                unit tests
helper/              git credential helper and global git hook (plain Node and sh)
scripts/             deploy and the manual end-to-end smoke test
docs/                SPEC, DECISIONS, TODO, REFERENCES, ISSUES, roadmap, setup guide
```

## Deploy

Create an app in your Executor (an empty app named `GitHub Access Broker`, so its slug is
`github-access-broker`), then copy `executor.example.json` to `executor.json` and fill in your
host and the app's ID. `executor.json` is ignored by git. Sign in once, then deploy:

```sh
npm i -g executor@beta
cp executor.example.json executor.json   # then edit it
executor apps login --host https://executor.example.com
pnpm run deploy      # runs pnpm check, then executor apps deploy --files ./app
```

`app/package.json` pins `apps` to the exact version `executor apps framework` reports for the
host. Update it (and the root dev dependency) when the host upgrades.

## End-to-end smoke test

After linking the GitHub App and creating an identity (see the setup guide):

```sh
executor login --host https://executor.example.com
node scripts/smoke-push.mjs --agent frontend-agent --repo <org>/<sandbox-repo>
```

It clones into a temporary folder with an empty `HOME`, commits, pushes a branch, prints how
GitHub attributed the commit, and deletes the branch.

## Security

Please report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## License

AGPL-3.0. See [LICENSE.md](LICENSE.md).
