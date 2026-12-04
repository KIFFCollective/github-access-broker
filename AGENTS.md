# Working agreement for coding agents

Project: GitHub Access Broker (repo folder `agent-passport`), built as an Executor app. Read
`docs/SPEC.md` first, then `docs/roadmap/v1.md`. Check `docs/TODO.md` for open items flagged
**[Agent]** or **[Operator]**.

## Where things live

- `docs/SPEC.md`: the stable contract. Section 18 holds resolved decisions; section 20 the
  deltas from the shared stack.
- `docs/DECISIONS.md`, `docs/TODO.md`, `docs/REFERENCES.md`, `docs/ISSUES.md`.
- `app/`: the deployable Executor app. `app/services/` holds all business logic;
  `app/tools.ts` only wraps it.
- `test/`: unit tests. `scripts/`: deploy and manual smoke scripts.

## Session rules

- Before writing code, restate the plan in under 10 lines.
- Read the Executor docs (https://executor.sh/docs) and the pinned framework types in
  `node_modules/apps/types/` before using a framework feature. The host may run an older
  framework than the docs describe; the pinned types win.
- Run `pnpm check`, `pnpm typecheck` and `pnpm test` before deploying.
- Run `pnpm check` to type-check, lint and test in one command, instead of running each tool separately.

## Style

- Simple and readable beats clever. Small functions, clear names, comments that explain why.
- App imports use explicit `.js` extensions (Executor builds with NodeNext).
- When simplicity and correctness conflict, flag the tradeoff in a comment and in your reply.

## Safety

- Never commit credentials. Never log or return the App private key, the App JWT or tokens
  beyond the tool result that is meant to carry the token.
- Never claim Tier B behaviour (distinct GitHub users, Verified commits) in code or docs.
- Never edit an applied migration; add a new numbered file.

## End of session

Update `docs/DECISIONS.md`, tick `docs/roadmap/v1.md`, update `docs/TODO.md`, and summarise what
is done, blocked and next.
