# TODO

- [ ] **[Operator]** Give agents a scoped connection (docs/GITHUB_APP_SETUP.md section 8). Connections in Automatic mode bypass the admin tools' approval.

- [ ] **[Agent]** Watch https://github.com/UsefulSoftwareCo/executor/issues/2625; drop `jsonSafe` only once a fixed framework is pinned.
- [ ] **[Operator]** Configure an app domain on a self-hosted Executor (`EXECUTOR_APP_UI_BASE_URL`, with wildcard DNS and TLS) so the admin page can be served. `appUi.location` currently reports `no_app_domain`. Then open the page and check it (not yet verified in a browser).
- [ ] **[Operator]** For agent-driven forks: give agents a connection to the user-linked GitHub app limited to `repos.createFork` and `pulls.create`, with approval, and use `<org>/*` in their `allowed_repositories` (docs/GITHUB_APP_SETUP.md section 9).
- [ ] **[Agent]** Later: a credential helper that refreshes automatically.
- [ ] **[Operator]** Create real agent identities (from the admin page or `upsert_agent_identity`).
