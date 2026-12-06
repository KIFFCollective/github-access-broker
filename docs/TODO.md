# TODO

- [ ] **[Operator]** Give agents a scoped connection (docs/GITHUB_APP_SETUP.md section 8). Connections in Automatic mode bypass the admin tools' approval.

- [ ] **[Agent]** Watch https://github.com/UsefulSoftwareCo/executor/issues/2625; drop `jsonSafe` only once a fixed framework is pinned.
- [ ] **[Operator]** Configure an app domain on a self-hosted Executor (`EXECUTOR_APP_UI_BASE_URL`, with wildcard DNS and TLS) so the admin page can be served. `appUi.location` currently reports `no_app_domain`. Then open the page and check it (not yet verified in a browser).
- [ ] **[Operator]** For agent-driven forks: give agents a connection to the user-linked GitHub app limited to `repos.createFork` and `pulls.create`, with approval, and use `<org>/*` in their `allowed_repositories` (docs/GITHUB_APP_SETUP.md section 9).
- [ ] **[Operator]** Create real agent identities (from the admin page or `upsert_agent_identity`).
- [ ] **[Operator]** Switch the machine to the new helper: update the live checkout, re-run `setup`, add the projects folder include and the runtime author settings, and optionally `setup-hooks` (docs/GITHUB_APP_SETUP.md section 12).
- [ ] **[Operator]** Check the setup on the real machine with Git Credential Manager and OpenCode (tests use a stand-in helper).
- [ ] **[Operator]** Per-bot identities: add the bot mapping to `~/.gitconfig-broker`, update the live checkout, rerun `setup-hooks` if installed, add the OpenCode plugin (docs/GITHUB_APP_SETUP.md section 12), then check `status` from a Pip chat.
- [ ] **[Operator]** After the Git LFS hook fix is merged: pull the live checkout (`X:/X/KIFF/agent-passport`), then run `node X:/X/KIFF/agent-passport/helper/git-credential-github-access-broker.ts setup-hooks` to rewrite the global hooks folder. LFS objects pushed by agents before this are missing on the server; push them again with `git lfs push --all origin` from an affected clone.
