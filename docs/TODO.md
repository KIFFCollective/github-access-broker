# TODO

- [ ] **[Operator]** Give agents a scoped connection (docs/GITHUB_APP_SETUP.md section 8). The CLI connection on this machine is in Automatic mode, which bypasses the admin tools' approval.

- [ ] **[Operator]** Report the undefined-output 502 to Executor (docs/ISSUES.md).
- [ ] **[Operator]** Configure an app domain on the self-hosted Executor (`EXECUTOR_APP_UI_BASE_URL`, with wildcard DNS and TLS) so the admin page can be served. `appUi.location` currently reports `no_app_domain`. Then open the page and check it (not yet verified in a browser).
- [ ] **[Operator]** For agent-driven forks: give agents a connection to the user-linked GitHub app limited to `repos.createFork` and `pulls.create`, with approval, and use `<org>/*` in their `allowed_repositories` (docs/GITHUB_APP_SETUP.md section 9).
- [ ] **[Agent]** Later: a credential helper that refreshes automatically.
- [ ] **[Agent]** No agent identities exist now (`frontend-agent` and the temporary `refresh-smoke` were deleted). Create real ones with `upsert_agent_identity`.
