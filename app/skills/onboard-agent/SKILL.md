---
name: onboard-agent
description: "Set up a new agent identity in GitHub Access Broker together with a human operator who approves it, then wire a machine or agent runtime to use it. Use when someone asks to onboard an agent, give an agent GitHub access, create or change an agent identity, or switch a machine from personal GitHub credentials to the broker."
---

# Onboard an agent

This is a two-person job. **You (the agent)** gather the facts, draft the identity and check the
result. **The operator (a human)** decides what the agent may reach and approves the change.
Identity changes need that approval: never create or widen an identity on your own judgement.

Tool paths below use `tools["github-access-broker"]`. If the app has a different slug in this
Executor, use that.

## 0. Find out how approvals reach the operator

Look at which broker tools you can call:

- **You cannot see `upsert_agent_identity`.** Your connection is scoped to agent tools, which is
  the recommended setup. Draft the identity (steps 1 and 2) and hand it to the operator to create
  from the broker's admin page or their own admin connection.
- **You can see it, and calls pause for approval.** Your call waits until the operator approves
  it in Executor (the approval link, or `executor resume <requestId> --action accept` on the CLI).
  Tell them a request is waiting and what it contains.
- **You can see it, and calls go through without a prompt.** Your connection is in Automatic
  approval mode, so Executor will not ask the operator. Get an explicit "yes, create it" in the
  conversation before calling, and suggest the operator move admin tools to a separate connection
  (setup guide, "Give agents a scoped connection").

## 1. Gather the facts

Ask the operator for anything you cannot read yourself. Check what exists first:

```js
const b = tools["github-access-broker"];
await b.list_agent_identities({}); // avoid reusing a name
await b.health_check({}); // installations, and the account repositories must belong to
```

| Field                    | What to choose                                                                                                                                                                           | Default to suggest                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `name`                   | Lowercase letters, digits and hyphens, naming the agent's role: `docs-agent`, `release-bot`. One identity per agent or role, not per person.                                             | none, ask                                                    |
| `display_name`           | Human-readable label                                                                                                                                                                     | the name                                                     |
| `allowed_repositories`   | `owner/name` entries. The owner must be the installation's account (from `health_check`). Use `owner/*` only when the agent needs every repository, or must push to forks created later. | the repositories the operator names                          |
| `default_permissions`    | Only what the work needs. Add `workflows: write` only to edit `.github/workflows/`. Avoid `administration`.                                                                              | leave unset: contents and pull requests write, metadata read |
| `metadata.trailer_email` | Optional address for the `Agent:` commit trailer                                                                                                                                         | unset                                                        |

Be honest about attribution while you gather: every agent on this broker commits as the same
GitHub App bot. The name is a label in the audit log and an optional commit trailer, not a
separate GitHub user, and commits are not Verified.

## 2. Propose it and get a yes

Show the operator exactly what will be saved, for example:

> I'd like to create **docs-agent** ("Docs agent"):
>
> - repositories: `acme/docs`, `acme/website`
> - permissions: default (contents and pull requests write, metadata read)
> - commits will show as `acme-agents[bot]`
>
> OK to create it?

Change it until they agree. Never add repositories or permissions they did not ask for.

## 3. Create it

```js
await tools["github-access-broker"].upsert_agent_identity({
  name: "docs-agent",
  display_name: "Docs agent",
  allowed_repositories: ["acme/docs", "acme/website"],
});
```

If your connection cannot call it, give the operator this call (or the same values for the admin
page's **New agent** form) and wait for them to say it is done. Read the result: `warnings`
explain anything the broker filled in or noticed, such as which installation it picked.

## 4. Check it works

Mint the narrowest possible token, without pushing anything:

```js
const s = await tools["github-access-broker"].prepare_git_session({
  agent: "docs-agent",
  repositories: ["acme/docs"],
  permissions: { contents: "read" },
  caller_note: "onboarding check",
});
// s.identity.bot_login and s.repositories should match what was agreed.
```

If it fails, the error code says why (`repository_not_allowed`, `insufficient_permissions`,
`installation_not_found` and so on); fix the identity with the operator rather than working
around it. Do not show the token.

## 5. Wire up where the agent runs

Pick one with the operator:

- **Agent runtimes that call tools (recommended for agents).** Add a line to the repository's
  `AGENTS.md` or `CLAUDE.md`: "Before any git or gh command against GitHub, use the
  github-access-broker skill as agent `docs-agent`." The agent then exports `git_env` from
  `prepare_git_session`. `git_env` overrides saved personal credentials and the commit identity,
  and sends `git@github.com:` remotes over HTTPS, for that shell only. If the runtime starts a new
  shell for every command, the agent must apply `git_env` to each git command.
- **A projects folder on a person's machine (the credential helper).** One setup serves the
  person and their agents in the same clones: agent sessions get the bot's token, the person keeps
  their own login and name. The operator runs, from a checkout of the broker's repository:

  ```sh
  node helper/git-credential-github-access-broker.ts setup --agent docs-agent > ~/.gitconfig-docs-agent
  ```

  and adds one include at the end of `~/.gitconfig`:

  ```ini
  [includeIf "gitdir:~/projects/"]
      path = ~/.gitconfig-docs-agent
  ```

  Then:

  - **Author.** The helper does not set it. Put the `GIT_AUTHOR_*` and `GIT_COMMITTER_*` values
    that `setup` prints into the agent runtime's settings (Claude Code `settings.json` `env`, or
    an OpenCode plugin), never into the person's shell.
  - **Identity per runtime (optional).** `BROKER_AGENT=<name>` in a runtime's environment picks
    another identity. Without it, detected agent sessions use the one from `setup`.
  - **Trailer (optional).** `... setup-hooks --local` installs a hook in one
    repository that adds `Agent: <name>` in agent sessions and still runs that repository's own
    hooks. Without `--local` it changes global git config, so ask the operator first.
  - **Check.** Run `... status` in a clone, once in an agent session and once in the person's own
    terminal.

  It needs Node 24+, git 2.41+ and an Executor CLI sign-in that can call the broker. Section 12 of
  the setup guide has the exact snippets, the markers and the limits. Tell the operator that
  detection is a convenience, not a security boundary.

Either way, the agent's Executor connection should reach only `prepare_git_session`,
`refresh_git_session`, `mint_installation_token`, `get_agent_identity` and
`list_agent_identities`.

## 6. Hand over

Tell the operator what was set up, in a few lines: the identity and its scope, how the machine
or runtime is wired, and how to undo it. Then point the onboarded agent at the
`github-access-broker` skill for day-to-day use.

## Later changes

- **Widen or narrow access:** repeat steps 2 and 3 with the new values. Omitted fields keep their
  stored values; an empty list or object clears one.
- **Pause:** `upsert_agent_identity({ name, active: false })`. Reversible.
- **Remove:** `delete_agent_identity({ agent })` (approval required). Its sessions stop
  refreshing at once; tokens already issued expire within an hour.
