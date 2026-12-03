# TODO

- [ ] **[Operator]** Decide whether agents' Executor connections may use Automatic approval mode. It bypasses the upsert approval, and the CLI connection on this machine is in automatic mode.
- [ ] **[Operator]** The App is installed on **all** KIFFCollective repositories. Consider limiting the installation to the repositories agents need; `allowed_repositories` is the broker-side limit.
- [ ] **[Operator]** `frontend-agent` is a smoke-test identity limited to KIFFCollective/testbed. Keep, rename or deactivate it (`upsert_agent_identity` with `active: false`).
- [ ] **[Operator]** Report the undefined-output 502 to Executor (docs/ISSUES.md).
