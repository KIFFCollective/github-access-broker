/** The helper and hooks driven by real git, with a throwaway HOME and a fake `executor` CLI. */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const helper = fileURLToPath(
  new URL("../helper/git-credential-github-access-broker.ts", import.meta.url),
);
const request = "protocol=https\nhost=github.com\n\n";
const slow = { timeout: 90_000 };

// Answers like `executor execute`: a token named after the agent, or a failure if told to.
const FAKE_EXECUTOR = `
import { readFileSync } from "node:fs";
const program = readFileSync(0, "utf8");
const input = JSON.parse(program.slice(program.lastIndexOf("(") + 1, program.lastIndexOf(")")));
const agent = input.agent ?? input.session_id.slice(3);
const value = {
  session_id: "gs_" + agent,
  token: "ghs_" + agent,
  expires_at: "2099-01-01T00:00:00Z",
  identity: { author_name: "acme-agents[bot]", author_email: "bot@example.com" },
};
if (input.repositories) {
  // The access check must not bring the token back out of Executor.
  if (!program.endsWith("return { permissions: result.permissions }")) process.exit(1);
  delete value.token;
  value.permissions = { contents: "write" };
}
if (process.env.FAKE_NOT_SIGNED_IN) {
  const error = { code: "NotSignedIn", status: 401, message: "Run executor login" };
  process.stdout.write(JSON.stringify({ error }));
  process.exit(1);
}
const execution = process.env.FAKE_BROKER_DOWN
  ? { ok: false, error: { message: "broker is down" } }
  : { ok: true, value };
process.stdout.write(JSON.stringify({ status: "completed", execution }));
`;

function script(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

const slashes = (path: string) => path.replace(/\\/g, "/");

/** A person with their own credential helper, a projects folder and one repository in it. */
function machine() {
  const home = mkdtempSync(join(tmpdir(), "broker home-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "fake.mjs"), FAKE_EXECUTOR);
  writeFileSync(join(bin, "executor.cmd"), '@node "%~dp0fake.mjs" %*\r\n');
  script(join(bin, "executor"), 'exec node "$(dirname "$0")/fake.mjs" "$@"');

  // The person's helper answers PERSONAL and logs everything it is asked to do.
  const log = join(home, "personal.log");
  const personal = join(home, "personal helper.sh");
  script(
    personal,
    `echo "$1" >> "${slashes(log)}"; cat >> "${slashes(log)}"
if [ "$1" = get ]; then echo username=me; echo password=PERSONAL; fi`,
  );

  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${delimiter}${process.env["PATH"]}`,
    SystemRoot: process.env["SystemRoot"],
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GITHUB_ACCESS_BROKER_STATE: join(home, "state"),
  };
  const repo = join(home, "projects", "web");
  mkdirSync(repo, { recursive: true });

  const run = (
    command: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {},
  ) =>
    spawnSync(command, args, {
      cwd: options.cwd ?? repo,
      env: { ...env, ...options.env },
      input: options.input ?? "",
      encoding: "utf8",
    });
  const git = (args: string[], options?: Parameters<typeof run>[2]) => run("git", args, options);
  const cli = (args: string[], options?: Parameters<typeof run>[2]) =>
    run(process.execPath, [helper, ...args], options);

  const gitconfig = join(home, ".gitconfig");
  writeFileSync(
    gitconfig,
    `[user]\n\tname = A Person\n\temail = person@example.com\n[credential]\n\thelper = "!sh '${slashes(personal)}'"\n`,
  );
  const setup = cli(["setup", "--agent", "ops-bot"], { cwd: home });
  expect(setup.status, setup.stderr).toBe(0);
  writeFileSync(join(home, "broker.gitconfig"), setup.stdout);
  writeFileSync(
    gitconfig,
    `${readFileSync(gitconfig, "utf8")}[includeIf "gitdir:${slashes(home)}/projects/"]\n\tpath = ~/broker.gitconfig\n`,
  );
  expect(git(["init", "-q"]).status).toBe(0);

  const readLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return { home, repo, git, cli, readLog, setup };
}

const agentEnv = { CLAUDECODE: "1" };

describe("one setup for a person and their agents", () => {
  it("answers agents with a bot token and lets the person fall through", slow, () => {
    const { git, cli, setup } = machine();
    const fill = (env: NodeJS.ProcessEnv) =>
      git(["credential", "fill"], { env, input: request }).stdout;

    expect(setup.stderr).toContain('"GIT_AUTHOR_NAME": "acme-agents[bot]"');
    expect(fill({})).toContain("password=PERSONAL");
    expect(fill(agentEnv)).toContain("password=ghs_ops-bot");
    expect(fill({ BROKER_AGENT: "docs-agent" })).toContain("password=ghs_docs-agent");
    expect(fill(agentEnv)).toContain("password=ghs_ops-bot");
    // The person keeps their own name, in the same folder.
    expect(git(["config", "user.name"]).stdout.trim()).toBe("A Person");

    const report = cli(["status"], { env: agentEnv }).stdout;
    expect(report).toContain("reason: agent marker CLAUDECODE=1 matched");
    expect(report).toContain("session cached: yes");
    expect(report).toContain("broker token for agent ops-bot");
    expect(report).not.toMatch(/ghs_|gs_/);
    expect(cli(["status"]).stdout).toContain("your own credentials (a shell command)");

    expect(cli(["mode", "off"]).status).toBe(0);
    expect(fill(agentEnv)).toContain("password=PERSONAL");
    expect(cli(["mode", "on"]).status).toBe(0);
    expect(fill({})).toContain("password=ghs_ops-bot");
  });

  it("stops git instead of giving an agent the person's login", slow, () => {
    const { git, readLog } = machine();
    const result = git(["credential", "fill"], {
      env: { ...agentEnv, FAKE_BROKER_DOWN: "1" },
      input: request,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("broker is down");
    expect(result.stdout).not.toContain("PERSONAL");
    expect(readLog()).toBe("");
  });

  it("checks access to the current repository on request, without tokens", slow, () => {
    const { git, cli } = machine();
    const check = (env: NodeJS.ProcessEnv = {}) =>
      cli(["status", "--check"], { env: { ...agentEnv, ...env } });

    expect(check().stdout).toContain("check: failed: no github.com push remote");
    git(["remote", "add", "origin", "git@github.com:acme/web.git"]);
    const passed = check();
    expect(passed.status, passed.stdout).toBe(0);
    expect(passed.stdout).toContain("agent ops-bot may reach acme/web (contents:write)");
    expect(passed.stdout).not.toMatch(/ghs_|gs_/);

    const refused = check({ FAKE_BROKER_DOWN: "1" });
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain("check: failed (agent ops-bot, acme/web): broker is down");
    expect(check({ FAKE_NOT_SIGNED_IN: "1" }).stdout).toContain("Run executor login");
    const fill = git(["credential", "fill"], {
      env: { ...agentEnv, FAKE_NOT_SIGNED_IN: "1" },
      input: request,
    });
    expect(fill.stderr).toContain("The executor CLI failed (NotSignedIn): Run executor login");
  });

  it("never lets the person's helper store or erase a bot token", slow, () => {
    const { git, readLog } = machine();
    const credential = (password: string) =>
      `${request.trim()}\nusername=u\npassword=${password}\n\n`;
    git(["credential", "approve"], { input: credential("ghs_ops-bot") });
    git(["credential", "reject"], { input: credential("ghs_ops-bot") });
    expect(readLog()).toBe("");
    git(["credential", "approve"], { input: credential("PERSONAL") });
    expect(readLog()).toMatch(/^store\n[\s\S]*password=PERSONAL/);
  });
});

describe("global hooks", () => {
  it("adds the trailer in agent sessions only and still runs the repository's hooks", slow, () => {
    const { repo, git, cli } = machine();
    const installed = cli(["setup-hooks"]);
    expect(installed.status, installed.stderr).toBe(0);

    script(
      join(repo, ".git", "hooks", "commit-msg"),
      'grep -q . "$1" && echo "Repo-Hook: ran" >> "$1"',
    );
    script(join(repo, ".git", "hooks", "pre-commit"), "echo ran >> ../pre-commit.log");
    const commit = (message: string, env: NodeJS.ProcessEnv = {}) => {
      const result = git(["commit", "-q", "--allow-empty", "-m", message], { env });
      expect(result.status, result.stderr).toBe(0);
      return git(["log", "-1", "--format=%B"]).stdout;
    };

    const mine = commit("by hand");
    expect(mine).toContain("Repo-Hook: ran");
    expect(mine).not.toContain("Agent:");

    const model = "Co-Authored-By: A Model <model@example.com>";
    const theirs = commit(`by an agent\n\n${model}`, agentEnv);
    expect(theirs).toContain(`${model}\nAgent: ops-bot`);
    expect(theirs).toContain("Repo-Hook: ran");
    expect(commit("kept\n\nAgent: someone-else", agentEnv)).not.toContain("Agent: ops-bot");
    expect(readFileSync(join(repo, "..", "pre-commit.log"), "utf8")).toBe("ran\nran\nran\n");

    // An empty message still aborts the commit.
    expect(git(["commit", "--allow-empty", "-m", ""], { env: agentEnv }).status).not.toBe(0);

    // A husky-style local core.hooksPath, with the override agent runtimes can set.
    mkdirSync(join(repo, ".husky"));
    script(join(repo, ".husky", "commit-msg"), 'echo "Husky-Hook: ran" >> "$1"');
    git(["config", "core.hooksPath", ".husky"]);
    const override = {
      ...agentEnv,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: git(["config", "--global", "core.hooksPath"]).stdout.trim(),
    };
    const husky = commit("with husky", override);
    expect(husky).toContain("Agent: ops-bot");
    expect(husky).toContain("Husky-Hook: ran");
    expect(husky).not.toContain("Repo-Hook");
  });

  it("does not replace an existing global hooks path unless forced, then chains it", slow, () => {
    const { home, git, cli } = machine();
    const old = join(home, "old-hooks");
    mkdirSync(old);
    script(join(old, "commit-msg"), 'echo "Old-Hook: ran" >> "$1"');
    git(["config", "--global", "core.hooksPath", slashes(old)]);

    expect(cli(["setup-hooks"]).status).toBe(1);
    expect(cli(["setup-hooks", "--force"]).status).toBe(0);
    expect(cli(["setup-hooks"]).status).toBe(0); // Running it again keeps the chain.
    git(["commit", "-q", "--allow-empty", "-m", "chained"]);
    expect(git(["log", "-1", "--format=%B"]).stdout).toContain("Old-Hook: ran");
  });
});

describe("Git LFS through the global hooks", () => {
  /** A repository with a bare remote, and a stub git-lfs that logs its calls and their stdin. */
  function lfsMachine() {
    const m = machine();
    const log = join(m.home, "lfs.log");
    script(
      join(m.home, "bin", "git-lfs"),
      `{ echo "lfs $*"; cat; } >> "${slashes(log)}"; exit \${FAKE_LFS_EXIT:-0}`,
    );
    expect(m.cli(["setup-hooks"]).status).toBe(0);
    const remote = join(m.home, "remote.git");
    expect(m.git(["init", "-q", "--bare", remote]).status).toBe(0);
    m.git(["remote", "add", "origin", slashes(remote)]);
    const readLfs = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
    const commit = (message: string) =>
      expect(m.git(["commit", "-q", "--allow-empty", "-m", message]).status).toBe(0);
    const push = (env: NodeJS.ProcessEnv = {}) =>
      m.git(["push", "-q", "origin", "HEAD:refs/heads/main"], { env });
    return { ...m, readLfs, commit, push };
  }

  it("runs git-lfs's hooks with the pushed refs, after the repository's own", slow, () => {
    const { repo, git, readLfs, commit, push } = lfsMachine();
    writeFileSync(join(repo, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    script(join(repo, ".git", "hooks", "pre-push"), 'cat > ../repo-pre-push.log; echo "repo $*"');
    git(["add", ".gitattributes"]);
    commit("track");
    expect(readLfs()).toBe("lfs post-commit\n");

    const pushed = push();
    expect(pushed.status, pushed.stderr).toBe(0);
    const head = git(["rev-parse", "HEAD"]).stdout.trim();
    const refs = `HEAD ${head} refs/heads/main ${"0".repeat(40)}\n`;
    expect(readLfs()).toMatch(new RegExp(`lfs pre-push origin .*remote\\.git\n${refs}$`));
    expect(readFileSync(join(repo, "..", "repo-pre-push.log"), "utf8")).toBe(refs);

    // A failing git-lfs fails the push, and so does a failing repository hook before it.
    commit("two");
    expect(push({ FAKE_LFS_EXIT: "1" }).status).not.toBe(0);
    script(join(repo, ".git", "hooks", "pre-push"), "exit 3");
    const before = readLfs();
    expect(push().status).not.toBe(0);
    expect(readLfs()).toBe(before);
  });

  it("leaves repositories without LFS alone, and does not run git-lfs twice", slow, () => {
    const { repo, readLfs, commit, push } = lfsMachine();
    commit("plain");
    expect(push().status).toBe(0);
    expect(readLfs()).toBe("");

    // A hook from `git lfs install` already calls it; the lfs folder marks an LFS repository.
    mkdirSync(join(repo, ".git", "lfs"));
    script(join(repo, ".git", "hooks", "pre-push"), 'git lfs pre-push "$@"');
    commit("again");
    expect(push().status).toBe(0);
    expect(readLfs().match(/lfs pre-push/g)).toHaveLength(1);
  });
});

describe("a new repository", () => {
  it("runs the hooks during git init without errors", slow, () => {
    const { home, git, cli } = machine();
    expect(cli(["setup-hooks"]).status).toBe(0);
    const created = git(["init", "-q", join(home, "projects", "fresh")], { env: agentEnv });
    expect(created.status, created.stderr).toBe(0);
    expect(created.stderr).not.toContain("not a git repository");
  });
});

describe("Orca bot mapping with real git", () => {
  // Answers `orca bot chats`: session "pip-chat" is Pip's.
  const FAKE_ORCA = `
const chats = process.argv.includes("Pip") ? [{ id: "pip-chat" }] : [];
const result = process.argv.includes("chats") ? { chats } : { workers: [] };
process.stdout.write(JSON.stringify({ ok: true, result }));
`;

  it("gives a mapped bot's session its own identity", slow, () => {
    const { home, git, cli } = machine();
    const bin = join(home, "bin");
    writeFileSync(join(bin, "orca.mjs"), FAKE_ORCA);
    writeFileSync(join(bin, "orca.cmd"), '@node "%~dp0orca.mjs" %*\r\n');
    script(join(bin, "orca"), 'exec node "$(dirname "$0")/orca.mjs" "$@"');
    git(["config", "--global", "github-access-broker.Pip.agent", "pip"]);

    const fill = (id: string) =>
      git(["credential", "fill"], { env: { ORCA_AGENT_SESSION_ID: id }, input: request }).stdout;
    expect(fill("pip-chat")).toContain("password=ghs_pip");
    expect(fill("another-chat")).toContain("password=ghs_ops-bot");
    const status = cli(["status"], { env: { ORCA_AGENT_SESSION_ID: "pip-chat" } }).stdout;
    expect(status).toContain("orca bot: Pip (agent pip)");
  });
});

describe("per-repository hooks", () => {
  type Machine = ReturnType<typeof machine>;
  const commit = ({ git }: Machine, env: NodeJS.ProcessEnv = agentEnv) => {
    const result = git(["commit", "-q", "--allow-empty", "-m", "work"], { env });
    expect(result.status, result.stderr).toBe(0);
    return git(["log", "-1", "--format=%B"]).stdout;
  };
  const count = (text: string, part: string) => text.split(part).length - 1;

  it("adds the trailer in this repository only and keeps its hooks", slow, () => {
    const box = machine();
    const { repo, git, cli } = box;
    script(join(repo, ".git", "hooks", "commit-msg"), 'echo "Repo-Hook: ran" >> "$1"');

    const installed = cli(["setup-hooks", "--local"]);
    expect(installed.status, installed.stderr).toBe(0);
    expect(installed.stdout).toContain("git config --local --unset core.hooksPath");
    expect(git(["config", "--global", "core.hooksPath"]).stdout).toBe("");
    expect(cli(["setup-hooks", "--local"]).status).toBe(0);

    const message = commit(box);
    expect(message).toContain("Agent: ops-bot");
    expect(count(message, "Repo-Hook: ran")).toBe(1);
    expect(commit(box, {})).not.toContain("Agent:");
  });

  it("replaces a husky path only with --force, then chains it", slow, () => {
    const box = machine();
    const { repo, git, cli } = box;
    mkdirSync(join(repo, ".husky"));
    script(join(repo, ".husky", "commit-msg"), 'echo "Husky-Hook: ran" >> "$1"');
    git(["config", "core.hooksPath", ".husky"]);

    expect(cli(["setup-hooks", "--local"]).status).toBe(1);
    const forced = cli(["setup-hooks", "--local", "--force"]);
    expect(forced.stdout).toContain("git config --local core.hooksPath '.husky'");
    expect(cli(["setup-hooks", "--local"]).status).toBe(0);
    const message = commit(box);
    expect(message).toContain("Agent: ops-bot");
    expect(count(message, "Husky-Hook: ran")).toBe(1);
  });

  it("does not loop with the global hooks installed as well", slow, () => {
    const box = machine();
    const { home, repo, git, cli } = box;
    const old = join(home, "old-hooks");
    mkdirSync(old);
    script(join(old, "commit-msg"), 'echo "Old-Hook: ran" >> "$1"');
    git(["config", "--global", "core.hooksPath", slashes(old)]);
    expect(cli(["setup-hooks", "--force"]).status).toBe(0);
    expect(cli(["setup-hooks", "--local"]).status).toBe(0);
    script(join(repo, ".git", "hooks", "commit-msg"), 'echo "Repo-Hook: ran" >> "$1"');

    // git runs the local hooks, or the global ones when a runtime overrides core.hooksPath.
    const override = {
      ...agentEnv,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: git(["config", "--global", "core.hooksPath"]).stdout.trim(),
    };
    for (const env of [agentEnv, override]) {
      const message = commit(box, env);
      expect(count(message, "Agent: ops-bot")).toBe(1);
      expect(count(message, "Old-Hook: ran")).toBe(1);
      expect(message).not.toContain("Repo-Hook");
    }
  });
});
