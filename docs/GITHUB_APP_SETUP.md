# Set up the GitHub App

This guide creates a GitHub App on an organization, installs it on a sandbox repository, links
it to the broker in Executor, and creates the first agent identity. It takes about 15 minutes.

You need: owner rights on a GitHub organization (a free organization works), and edit rights on
the **GitHub Access Broker** app in Executor.

## 1. Pick an organization and a sandbox repository

The broker is designed for organization installations; personal accounts are unsupported in v1.

1. Use an existing organization, or create a free one at <https://github.com/organizations/plan>.
2. Create a repository for testing, for example `<org>/agent-passport-sandbox`. Tick
   **Add a README file** so it has a `main` branch to clone.

## 2. Create the GitHub App

1. Open `https://github.com/organizations/<org>/settings/apps/new`
   (Organization **Settings** > **Developer settings** > **GitHub Apps** > **New GitHub App**).
2. **GitHub App name**: choose it carefully. Its slug becomes the bot's name in commit history,
   for example `acme-agents` shows as `acme-agents[bot]`.
3. **Homepage URL**: any URL, for example your organization's GitHub page.
4. **Webhook**: untick **Active**. The broker does not use webhooks.
5. **Repository permissions** (these are the ceiling; the broker asks for less per token):
   - **Contents**: Read and write
   - **Pull requests**: Read and write
   - **Metadata**: Read-only (GitHub sets this automatically)
   - Optional: **Workflows**: Read and write, only if agents must edit `.github/workflows/`.
6. **Organization** and **Account permissions**: leave all at **No access**.
7. **Where can this GitHub App be installed?**: **Only on this account**.
8. Click **Create GitHub App**.

## 3. Note the App ID and generate a private key

1. On the App's **General** page, copy the **App ID** (a number). The **Client ID** (`Iv1...`)
   also works; use either.
2. Under **Private keys**, click **Generate a private key**. A `.pem` file downloads.

Treat the `.pem` file as a secret. After step 5, delete it or move it into your password
manager. Never commit it (the repository's `.gitignore` already ignores `*.pem`).

## 4. Install the App on the sandbox repository

1. In the App's left sidebar, click **Install App**, then **Install** next to your organization.
2. Choose **Only select repositories** and pick the sandbox repository. Click **Install**.
3. You land on `https://github.com/organizations/<org>/settings/installations/<number>`.
   That number is the **installation ID**. Copy it.

## 5. Link the App to the broker in Executor

1. Open <https://executor.example.com>, go to **Apps** > **GitHub Access Broker** >
   **Accounts**.
2. Connect a new account for the **githubApp** requirement and fill in:
   - **appId**: the App ID (or Client ID) from step 3.
   - **privateKey**: open the `.pem` file in a text editor and paste its entire contents,
     including the `-----BEGIN RSA PRIVATE KEY-----` and `-----END RSA PRIVATE KEY-----` lines.
     If the field turns line breaks into spaces, that is fine; the broker handles it.
   - **defaultInstallationId** (optional): the installation ID from step 4.
3. Save. The account check signs a JWT with the key and reads the App from GitHub. It should
   show **Signed in as `<slug>[bot]`**. If it fails, re-check the App ID and that you pasted the
   whole key.

The connect form warns that the app can read the private key. That is expected: the broker must
read it to sign the App JWT. It never returns it from a tool.

## 6. Create the first agent identity

Run this from an Executor MCP client or the CLI. It asks for approval on every call.

```js
await tools["github-access-broker"].upsert_agent_identity({
  name: "frontend-agent",
  display_name: "Frontend agent",
  allowed_repositories: ["<org>/agent-passport-sandbox"],
});
```

With the CLI:

```sh
executor login --host https://executor.example.com
executor call 'tools["github-access-broker"].upsert_agent_identity' \
  --input '{"name":"frontend-agent","allowed_repositories":["<org>/agent-passport-sandbox"]}'
# then approve the printed request in the browser, or:
executor resume <requestId> --action accept
```

The result shows the cached `bot_login` and `bot_user_id`, and the installation ID the identity
will use.

## 7. Check it

1. Call `health_check`. It should return `"ok": true` and a `mint_checks` entry with
   `"can_mint": true` for your installation.
2. Run the end-to-end smoke test from this repository:

   ```sh
   node scripts/smoke-push.mjs --agent frontend-agent --repo <org>/agent-passport-sandbox
   ```

   It pushes a commit to a temporary branch, prints how GitHub attributed it (expect author and
   committer `<slug>[bot]`, `verified: false`), and deletes the branch.

## 8. Give agents a scoped connection

Admin tools (`upsert_agent_identity`, `delete_agent_identity`) declare approval on every call.
An Executor connection in **Automatic** approval mode skips those prompts, so an agent holding
such a connection could edit identities, including its own `allowed_repositories`. Keep the two
roles apart:

1. **Agent connection.** In Executor, open **Connections** > **New connection**, choose
   **Specific tools**, and pick only:
   `prepare_git_session`, `refresh_git_session`, `mint_installation_token`,
   `get_agent_identity`, `list_agent_identities`. Automatic approval is fine here: these tools
   cannot change what an agent is allowed to do.
2. **Admin connection.** Keep the admin tools, `health_check` and `list_mint_audit` on your own
   connection with browser approval (not Automatic), so every identity change is a human
   decision.

Give each agent runtime only the agent connection. If a machine needs both, use two separate
connections rather than one with Automatic approval.

## 9. Let agents fork and send pull requests upstream (optional)

GitHub only lets an App token fork a repository, or open a pull request on it, when the App is
installed on that repository's account too. For outside upstreams, the fork and the pull
request therefore need a GitHub user account; the broker still handles the commits. The skill
walks agents through it. To set it up:

1. Install the GitHub App on **All repositories** of the organization, so a new fork is covered
   as soon as it exists.
2. Give the agent an owner wildcard, for example `allowed_repositories: ["<org>/*"]`. It
   matches every repository of that owner, including future forks; agents should still pass
   `repositories` to narrow each token.
3. Either fork by hand in the GitHub web interface and give the agent the fork's name, or let
   the agent fork itself through a GitHub app connected with a user account (such as Executor's
   GitHub app). If you do that, give the agent a separate connection limited to
   `repos.createFork` and `pulls.create` (plus `repos.mergeUpstream` if you like), with
   approval required, because those calls act as that user. Forks and pull requests then show
   that user as their author; commits show the App's bot.

Without a user-connected tool, the agent pushes to the fork and hands you a compare link to open
the pull request.

## 10. The admin page

The app has a page in Executor (open the app and choose its page, or call
`tools.executor.appUi.location`). It lists agents and lets you create, edit, pause, resume
and delete them, shows the mint audit with filters, and runs the health check. It uses the same
tools as the CLI, so the same approvals apply, and it never shows a token.

## 11. Switch a machine over from personal credentials

Clones made with your own login do not need to be cloned again. Two ways to move them to the
broker; the `onboard-agent` skill walks an agent and an operator through either:

- **Per agent session.** The agent exports `git_env` from `prepare_git_session`. For that shell
  it overrides saved credentials (keychain, Git Credential Manager), `gh`'s login and the commit
  identity, and sends `git@github.com:` remotes over HTTPS. Your own shells are unchanged.
- **A projects folder, with the credential helper (section 12).** One setup for you and your
  agents in the same clones.

Neither way removes your personal credentials. An agent can still use them if it goes around
these paths. For a hard boundary, run agents as a separate OS user or in a container that has no
personal GitHub login.

## 12. One setup for a person and their agents

Inside one projects folder, agent sessions get the App bot's tokens and you keep your own login
and name. It needs Node 24+, git 2.41+ and an Executor CLI sign-in that can call the broker. Keep
a checkout of this repository: git runs the helper from it.

### Turn it on

```sh
node helper/git-credential-github-access-broker.ts setup --agent <name> > ~/.gitconfig-<name>
```

Add one include at the **end** of `~/.gitconfig`, after your own credential settings:

```ini
[includeIf "gitdir:~/projects/"]
    path = ~/.gitconfig-<name>
```

Keep the trailing slash: it covers every clone below the folder. A worktree counts by where its
repository's `.git` directory is, not where the worktree is.

`setup` finds your own credential helper (for example Git Credential Manager) in your current
config and lists it after the broker, so git falls through to it. It calls your helper through
`fallback`, which stops git from saving a bot token over your login. Use `--fallback <helper>`
to name it yourself. Run `setup` again if you change your helper.

The file also sends `git@github.com:` remotes over HTTPS, so that an agent never uses your SSH
key. This applies to you too in that folder: you sign in with your HTTPS credential helper. It
does not change `gh`, which keeps its own login.

### Who gets a bot token

| Order | Condition                     | Result                                                    |
| ----- | ----------------------------- | --------------------------------------------------------- |
| 1     | `mode` is `off`               | Your own credentials                                      |
| 2     | `BROKER_AGENT=<name>` is set  | A token for that identity                                 |
| 3     | An agent marker, or `mode on` | A token for the session's Orca bot, if it is mapped       |
| 4     | An agent marker, or `mode on` | A token for `github-access-broker.agent`                  |
| 5     | Otherwise                     | The helper says nothing and git asks your own helper next |

The default markers are `CLAUDECODE=1` (Claude Code), `ORCA_AGENT_SESSION_ID` (Orca agent
sessions) and `OPENCODE=1` (OpenCode). To use your own list, add one line per marker, as `NAME`
or `NAME=value`. The list replaces the defaults:

```sh
git config --global --add github-access-broker.marker CLAUDECODE=1
git config --global --add github-access-broker.marker MY_AGENT
```

In an agent session, if the broker call fails or no agent is named, git stops with the reason. It
does not go on to your login. Each identity has its own cached session, so changing
`BROKER_AGENT` never reuses another agent's session.

Detection is a convenience, not a security boundary (see above).

### One identity per Orca bot (optional)

Map Orca bot names to broker identities, next to the default agent in the same file:

```ini
[github-access-broker]
    agent = ringmaster
[github-access-broker "Pip"]
    agent = pip
[github-access-broker "Ringmaster"]
    agent = ringmaster
```

The names in quotes are the bot names from `orca bot list`, with the same capitals. Use letters,
digits, spaces, `_`, `.` and `-`; other names are ignored.

In an Orca session (`ORCA_AGENT_SESSION_ID`) the helper asks the `orca` CLI, read-only:

1. `orca bot chats --bot <name> --all`: is the session one of a mapped bot's chats?
2. If not, `orca orchestration worker-list` and `dispatch-show`: who dispatched this worker? It
   gets that bot's identity, up to four dispatches up.

The answer is cached for 10 minutes in the helper's state directory. A session of no mapped bot
gets the default agent. So does one Orca cannot be asked about, with a warning on stderr: the
commit then names the default bot, never you. Workers that run in a terminal instead of a chat are
not traced to their dispatcher, and only the newest 100 worker records are searched. Map every bot, the default one too,
so that the search stops at the nearest bot.
`H status` shows the result on its `orca bot` line. Without a mapping, Orca is never called.

### Override and check

With `H` standing for `node <checkout>/helper/git-credential-github-access-broker.ts`:

```sh
H mode              # show the mode: auto (default), on or off
H mode on           # this repository: always use the broker
H mode off --global # everywhere: never use the broker
H mode auto         # back to detection
H status            # which identity git would use here, and why (no secrets)
H status --check    # also ask the broker whether the agent may reach this repository
```

The mode is stored as `github-access-broker.mode`.

Plain `status` reads local settings only. `status --check` takes the repository from the current
branch's push remote and asks the broker for a token for it, which is discarded inside Executor
and never printed. It proves that the CLI is signed in, the broker answers, the agent is active
and allowed on the repository, and the App can grant the listed permissions. It does not check
branch rules. It exits 1 when it fails and adds one row to the mint audit.

### When git stops with an error

| Message starts with                        | What to do                                                          |
| ------------------------------------------ | ------------------------------------------------------------------- |
| `The executor CLI failed (NotSignedIn)`    | Run the `executor login --host ...` command the message gives       |
| `The executor CLI failed (<other code>)`   | Read the message; check the host and sign-in with `executor whoami` |
| `The broker call is waiting for approval`  | An operator must let the call run without approval                  |
| `Unexpected output from executor`          | Check that the `executor` CLI is installed and on `PATH`            |
| `[repository_not_allowed]` and other codes | The broker refused: see Troubleshooting below                       |

### Commit author

The helper only handles credentials. Who a commit is from is set by environment variables, so
give them to the agent runtime and leave your own shell alone. `setup` prints the values for your
App. The email is `<bot user id>+<app slug>[bot]@users.noreply.github.com`.

Claude Code: `~/.claude/settings.json` for every session, or a project's
`.claude/settings.local.json`:

```json
{
  "env": {
    "GIT_AUTHOR_NAME": "acme-agents[bot]",
    "GIT_AUTHOR_EMAIL": "999+acme-agents[bot]@users.noreply.github.com",
    "GIT_COMMITTER_NAME": "acme-agents[bot]",
    "GIT_COMMITTER_EMAIL": "999+acme-agents[bot]@users.noreply.github.com"
  }
}
```

Add `"BROKER_AGENT": "<name>"` there to give that runtime or project its own identity.

OpenCode has no config key for environment variables; a plugin sets them on each shell command.
Save this as `~/.config/opencode/plugins/bot-identity.js`:

```js
const env = {
  OPENCODE: "1", // OpenCode 2 sets no marker of its own outside Orca
  GIT_AUTHOR_NAME: "acme-agents[bot]",
  GIT_AUTHOR_EMAIL: "999+acme-agents[bot]@users.noreply.github.com",
  GIT_COMMITTER_NAME: "acme-agents[bot]",
  GIT_COMMITTER_EMAIL: "999+acme-agents[bot]@users.noreply.github.com",
};

export default {
  id: "bot-identity",
  async setup(ctx) {
    await ctx.shell.hook("create.before", (shell) => {
      Object.assign(shell.env, env);
    });
  },
};
```

**Bot author in one folder only.** Environment author variables apply everywhere. To limit the bot
author to a projects folder, put `[user] name` and `email` in a file such as
`~/.gitconfig-broker-identity` and include it from the runtime's environment instead. Claude Code,
in `settings.json`:

```json
{
  "env": {
    "GIT_CONFIG_COUNT": "1",
    "GIT_CONFIG_KEY_0": "includeIf.gitdir/i:C:/projects/.path",
    "GIT_CONFIG_VALUE_0": "C:/Users/you/.gitconfig-broker-identity"
  }
}
```

OpenCode: the same plugin, with the same keys as `env`:

```js
const env = {
  OPENCODE: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "includeIf.gitdir/i:C:/projects/.path",
  GIT_CONFIG_VALUE_0: "C:/Users/you/.gitconfig-broker-identity",
};
```

Add further entries (such as a subfolder that keeps your own name) as `_1`, `_2` and raise the
count in both runtimes. Restart OpenCode after saving the plugin. Checked with OpenCode 2.4.4:
shell commands get the variables, and also inherit `ORCA_AGENT_SESSION_ID` from the server.

### Commit trailer (optional)

Install it for one repository, or for every repository:

```sh
H setup-hooks --local   # this repository and its worktrees only
H setup-hooks           # every repository (global git config)
```

**Per repository.** `--local` writes the hooks to `.git/github-access-broker-hooks` and sets that
repository's `core.hooksPath`; nothing global changes and no tracked file is added. Afterwards each
hook runs the one git would have run before: the global `core.hooksPath` if you have one, else
`.git/hooks`. If the repository already sets `core.hooksPath` (husky does), add `--force`: that
path is recorded and still run. Undo with the command it prints. Husky sets the path again on
install, so rerun `setup-hooks --local --force` after that. Do not copy `git-hook.sh` by hand: its
placeholders must be filled in.

**Global.** Without `--local`, this writes hook scripts to the helper's state directory and sets the **global**
`core.hooksPath`. In an agent session the `commit-msg` hook adds `Agent: <name>` if the message
has no `Agent:` trailer. Other trailers, such as `Co-Authored-By:`, are left alone.

A global `core.hooksPath` would normally hide each repository's own hooks, so every installed
hook then runs the one git would have run: the repository's `core.hooksPath` if it has one, else
the global hooks path you had before (`setup-hooks --force` records it), else `.git/hooks`.
Arguments, input and exit status pass through. The exception is `push-to-checkout`, which is not
installed because its presence alone changes what git does.

**Git LFS.** `git lfs install` puts its hooks in `core.hooksPath`, which is now the broker's folder,
so it cannot install them, and without its `pre-push` hook a push succeeds but uploads no LFS
objects. The broker's `pre-push`, `post-checkout`, `post-commit` and `post-merge` hooks therefore
run `git lfs <hook>` themselves, after the repository's own hook, when the repository uses LFS (it
has a `lfs` folder in its git directory or `filter=lfs` in its top-level `.gitattributes`).
`pre-push` gets the same refs on stdin, and a failure in either hook fails the push. If git-lfs is
not on `PATH` in such a repository, `pre-push` refuses the push rather than leave the objects
behind. A repository hook that already calls `git lfs` (written by `git lfs install` before the
broker hooks) is left to do it alone. Use `git lfs install --skip-repo` from now on: it sets the
filters without trying to write hooks.

A repository that sets its own `core.hooksPath`, as husky does, overrides the global one: its
hooks run as before but no trailer is added. To add it there too, set the path from the agent
runtime's environment, which beats repository config (or use `setup-hooks --local --force`
there). For Claude Code, add to the `env` above
(use the directory `setup-hooks` printed):

```json
{
  "GIT_CONFIG_COUNT": "1",
  "GIT_CONFIG_KEY_0": "core.hooksPath",
  "GIT_CONFIG_VALUE_0": "<hooks directory>"
}
```

Do not combine this with exporting `git_env`, which uses the same `GIT_CONFIG_*` variables.

Undo with `git config --global --unset core.hooksPath` (and set your previous path again if you
had one). The installed hooks are copies, so run `setup-hooks` again (no `--force` needed for
the same folder) after moving the checkout or updating it to a version that changes
`helper/git-hook.sh`: it rewrites every hook in the folder.

### Moving from an earlier setup

Earlier setup files gave everyone in the folder the bot's token and name. Run `setup` again to
get the new file. If something that is not detected as an agent relied on the old behaviour, set
`H mode on` in that repository or add a marker for it.

## Remove an agent

To pause an agent, set `active: false` with `upsert_agent_identity`; it can be re-enabled
later. To remove it for good, call `delete_agent_identity` (or use the admin page) (asks for approval). This deletes
the identity and its git sessions; the audit log is kept. Tokens already minted keep working
until they expire, at most one hour.

## Troubleshooting

| Error code                  | Usual cause                                                     |
| --------------------------- | --------------------------------------------------------------- |
| `github_auth_failed`        | App ID does not match the key, or the key was deleted on GitHub |
| `clock_skew`                | The Executor host's clock is off; fix NTP                       |
| `installation_not_found`    | Wrong installation ID, or the App was uninstalled               |
| `insufficient_permissions`  | Requested a permission or repository the installation lacks     |
| `repository_owner_mismatch` | Repository belongs to a different account than the installation |
| `repository_not_allowed`    | Repository is not in the agent's `allowed_repositories`         |
| `account_mismatch`          | The linked App account changed; save the identity again         |
| `session_expired`           | Session older than 7 days; call `prepare_git_session` again     |
| `unknown_session`           | Wrong `session_id`, or the agent was deleted                    |

If the organization has rulesets or branch protection on `main`, push to a branch and open a
pull request, or add the App to the bypass list.
