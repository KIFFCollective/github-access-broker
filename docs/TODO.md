# TODO

- [ ] **[Operator]** Create the GitHub App, install it on a sandbox repo, and link it in Executor (docs/GITHUB_APP_SETUP.md steps 1 to 5).
- [ ] **[Operator]** Create the first identity with `upsert_agent_identity` and approve it (step 6).
- [ ] **[Agent]** Run `health_check` and `scripts/smoke-push.mjs` against the real installation; record results in roadmap M1.
- [ ] **[Agent]** Check whether Executor's account form keeps PEM line breaks; adjust the setup guide if needed.
- [ ] **[Operator]** Decide whether agents' Executor connections may use Automatic approval mode. It bypasses the upsert approval, and the CLI connection on this machine is in automatic mode.
