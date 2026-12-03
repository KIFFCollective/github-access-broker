# TODO

- [ ] **[Operator]** Rename the app in Executor (**Settings** > **Rename**) to `GitHub Access Broker`, so its slug becomes `github-access-broker`. The code, skill, docs and `executor.json` already use the new slug; until the rename, call it as `tools["git-identity-broker"]`.
- [ ] **[Operator]** Give agents a scoped connection (docs/GITHUB_APP_SETUP.md section 8). The CLI connection on this machine is in Automatic mode, which bypasses the admin tools' approval.

- [ ] **[Operator]** Report the undefined-output 502 to Executor (docs/ISSUES.md).
- [ ] **[Operator]** Fork workflow: say where your upstreams live (orgs you control, or third parties). Decides whether fork support is possible with an App token.
- [ ] **[Agent]** Later: an app page (UI) for identities and audit.
- [ ] **[Agent]** Later: a credential helper that refreshes automatically.
- [ ] **[Agent]** No agent identities exist now (`frontend-agent` and the temporary `refresh-smoke` were deleted). Create real ones with `upsert_agent_identity`.
