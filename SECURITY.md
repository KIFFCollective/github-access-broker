# Security policy

GitHub Access Broker holds a GitHub App private key and issues installation tokens, so we take
reports seriously.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub's
[private vulnerability reporting](https://github.com/KIFFCollective/github-access-broker/security/advisories/new)
for this repository. Include the affected version or commit, the steps to reproduce, and the
impact you expect.

We aim to acknowledge reports within a week and will keep you updated while we work on a fix.

## Scope

In scope: anything that lets a caller obtain a token beyond its agent's `allowed_repositories`
or permissions, read the App private key or App JWT, bypass the audit log, or act as another
agent identity.

Out of scope: the fact that the installation token is returned to the agent (that is the
design; see the README's limitations), and issues in Executor or GitHub themselves, which
should go to those projects.
