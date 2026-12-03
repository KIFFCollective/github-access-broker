// End-to-end smoke test (manual, never run in CI). Proves SPEC success criterion 3: one
// prepare_git_session call is enough for a clean environment to commit and push over HTTPS.
//
// Usage: node scripts/smoke-push.mjs --agent frontend-agent --repo acme/sandbox [--keep]
//
// It calls the deployed tool through the Executor CLI (sign in first with
// `executor login --host <host>`), clones the repository into a temporary folder with an empty
// HOME and no system git config, commits on a new branch, pushes, reads the commit back from
// GitHub, then deletes the branch unless --keep is passed. The token is never printed.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    agent: { type: "string" },
    repo: { type: "string" },
    keep: { type: "boolean", default: false },
  },
});
if (!values.agent || !values.repo) {
  console.error("Usage: node scripts/smoke-push.mjs --agent <name> --repo <owner/name> [--keep]");
  process.exit(2);
}

const config = JSON.parse(readFileSync(new URL("../executor.json", import.meta.url), "utf8"));
const input = {
  agent: values.agent,
  repositories: [values.repo],
  caller_note: "scripts/smoke-push.mjs",
};
const code = `return await tools[${JSON.stringify(config.slug)}].prepare_git_session(${JSON.stringify(input)})`;

console.log(`Calling prepare_git_session for ${values.agent} on ${values.repo} ...`);
// The program goes in on stdin: on Windows the CLI is a .cmd shim that needs a shell, and a
// shell would split a --code argument.
const raw = execFileSync("executor", ["execute", "--host", config.host, "--file", "-"], {
  input: code,
  encoding: "utf8",
  shell: process.platform === "win32",
});
const session = findSession(JSON.parse(raw));
if (!session) {
  console.error("No session in the Executor response (it may be waiting for approval):");
  console.error(raw.replaceAll(/ghs_[A-Za-z0-9_]+/g, "ghs_[redacted]"));
  process.exit(1);
}
console.log(
  `Token expires ${session.expires_at}; repositories: ${session.repositories.join(", ")}`,
);
console.log(`Commit identity: ${session.identity.author_name} <${session.identity.author_email}>`);

// A clean environment: empty HOME, no system config, nothing but git_env.
const home = mkdtempSync(join(tmpdir(), "broker-smoke-home-"));
const work = mkdtempSync(join(tmpdir(), "broker-smoke-repo-"));
const env = {
  PATH: process.env.PATH,
  SYSTEMROOT: process.env.SYSTEMROOT,
  HOME: home,
  USERPROFILE: home,
  GIT_CONFIG_NOSYSTEM: "1",
  ...session.git_env,
};
const git = (...args) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();

const branch = `agent-passport-smoke-${Date.now()}`;
git("clone", "--depth", "1", `https://github.com/${values.repo}.git`, ".");
git("checkout", "-b", branch);
writeFileSync(join(work, "agent-passport-smoke.txt"), `Smoke test ${new Date().toISOString()}\n`);
git("add", "agent-passport-smoke.txt");
git("commit", "-m", "GitHub Access Broker smoke test", "-m", session.identity.suggested_trailer);
const sha = git("rev-parse", "HEAD");
git("push", "origin", branch);
console.log(`Pushed ${sha} to ${values.repo}@${branch}`);

const response = await fetch(`https://api.github.com/repos/${values.repo}/commits/${sha}`, {
  headers: {
    authorization: `Bearer ${session.token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  },
});
const commit = await response.json();
console.log("GitHub attribution:", {
  author: commit.author?.login ?? null,
  committer: commit.committer?.login ?? null,
  verified: commit.commit?.verification?.verified ?? null,
  verification_reason: commit.commit?.verification?.reason ?? null,
});

if (!values.keep) {
  git("push", "origin", "--delete", branch);
  console.log(`Deleted ${branch}.`);
}

/** The tool result may be nested inside the CLI's envelope; find the object with git_env. */
function findSession(value) {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  if ("git_env" in value && "token" in value) {
    return value;
  }
  for (const child of Object.values(value)) {
    const found = findSession(child);
    if (found) {
      return found;
    }
  }
  return undefined;
}
