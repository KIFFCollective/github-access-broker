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
- **Per folder, with the credential helper.** From a checkout of this repository, run
  `node helper/git-credential-github-access-broker.ts setup --agent <name> > ~/.gitconfig-<name>`
  and include the file for the agent's folder only:

  ```ini
  [includeIf "gitdir:~/agents/<name>/"]
      path = ~/.gitconfig-<name>
  ```

  Git in that folder then asks the broker for a token whenever it needs one (no exports, no
  expiry handling), commits as the App bot and uses HTTPS for SSH remotes. It needs Node 24+,
  git 2.41+ and an Executor CLI sign-in on the machine. The helper stores only the session ID
  (under `%LOCALAPPDATA%github-access-broker` or `~/.local/state/github-access-broker`), never
  the token; each git command that talks to GitHub mints a fresh token.

Neither way removes your personal credentials. An agent that runs git outside these paths can
still use them. For a hard boundary, run agents as a separate OS user or in a container that has
no personal GitHub login.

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
