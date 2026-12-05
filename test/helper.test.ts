import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  cachedBotFinder,
  checkAccess,
  findOrcaBot,
  parseBotAgents,
  fileStore,
  formatCredential,
  getSessionPackage,
  githubRepository,
  isGitHubRequest,
  parseCredentialRequest,
  helperList,
  readConfig,
  readExecuteOutput,
  resolveSession,
  statusReport,
  type ConfigReader,
  type RunOrca,
  type RunTool,
  type SessionStore,
} from "../helper/git-credential-github-access-broker.js";

const config = { agent: "frontend-agent", slug: "github-access-broker", host: undefined };

function pkg(sessionId: string, token: string) {
  return {
    session_id: sessionId,
    token,
    expires_at: "2026-12-03T13:00:00Z",
    identity: {
      author_name: "acme-agents[bot]",
      author_email: "999+acme-agents[bot]@users.noreply.github.com",
    },
  };
}

function memoryStore(initial?: string): SessionStore & { value: string | undefined } {
  return {
    value: initial,
    read() {
      return this.value;
    },
    write(_agent, sessionId) {
      this.value = sessionId;
    },
  };
}

function fakeBroker(behaviour: Record<string, (input: Record<string, unknown>) => unknown>) {
  const calls: { tool: string; input: Record<string, unknown> }[] = [];
  const run: RunTool = (tool, input) => {
    calls.push({ tool, input });
    const handler = behaviour[tool];
    if (!handler) throw new Error(`unexpected tool ${tool}`);
    return handler(input);
  };
  return { run, calls };
}

describe("credential protocol", () => {
  it("parses git's request and answers only https://github.com", () => {
    const request = parseCredentialRequest(
      "protocol=https\nhost=github.com\npath=acme/web.git\n\nignored=1\n",
    );
    expect(request).toEqual({ protocol: "https", host: "github.com", path: "acme/web.git" });
    expect(isGitHubRequest(request)).toBe(true);
    expect(isGitHubRequest({ protocol: "https", host: "gitlab.com" })).toBe(false);
    expect(isGitHubRequest({ protocol: "http", host: "github.com" })).toBe(false);
  });

  it("formats the token with x-access-token and git's expiry field", () => {
    expect(formatCredential("ghs_T", "2026-12-03T13:00:00Z")).toBe(
      "username=x-access-token\npassword=ghs_T\npassword_expiry_utc=1796302800\n",
    );
  });
});

describe("getting a token", () => {
  it("starts a session the first time and remembers only its ID", () => {
    const store = memoryStore();
    const { run, calls } = fakeBroker({ prepare_git_session: () => pkg("gs_1", "ghs_A") });
    expect(getSessionPackage(config, run, store).token).toBe("ghs_A");
    expect(calls).toEqual([
      {
        tool: "prepare_git_session",
        input: { agent: "frontend-agent", caller_note: "git credential helper" },
      },
    ]);
    expect(store.value).toBe("gs_1");
  });

  it("refreshes the remembered session afterwards", () => {
    const store = memoryStore("gs_1");
    const { run, calls } = fakeBroker({ refresh_git_session: () => pkg("gs_1", "ghs_B") });
    expect(getSessionPackage(config, run, store).token).toBe("ghs_B");
    expect(calls.map((c) => c.tool)).toEqual(["refresh_git_session"]);
  });

  it("starts a new session when the old one is unknown or expired", () => {
    const store = memoryStore("gs_old");
    const { run, calls } = fakeBroker({
      refresh_git_session: () => {
        throw new Error("The app threw BrokerError (session_expired): [session_expired] too old");
      },
      prepare_git_session: () => pkg("gs_new", "ghs_C"),
    });
    expect(getSessionPackage(config, run, store).token).toBe("ghs_C");
    expect(calls.map((c) => c.tool)).toEqual(["refresh_git_session", "prepare_git_session"]);
    expect(store.value).toBe("gs_new");
  });

  it("reports other failures instead of starting over", () => {
    const store = memoryStore("gs_1");
    const { run } = fakeBroker({
      refresh_git_session: () => {
        throw new Error('[inactive_agent] Agent identity "frontend-agent" is inactive.');
      },
    });
    expect(() => getSessionPackage(config, run, store)).toThrow(/inactive_agent/);
  });
});

describe("executor output", () => {
  it("returns the value of a completed call", () => {
    const out = JSON.stringify({
      status: "completed",
      execution: { ok: true, value: { token: "x" } },
    });
    expect(readExecuteOutput(out)).toEqual({ token: "x" });
  });

  it("throws the broker's message for a failed call", () => {
    const out = JSON.stringify({
      status: "completed",
      execution: {
        ok: false,
        error: { response: { message: "[unknown_session] No git session" } },
      },
    });
    expect(() => readExecuteOutput(out)).toThrow(/unknown_session/);
  });

  it("explains a call that is waiting for approval", () => {
    const out = JSON.stringify({ status: "paused", pending: { approvalUrl: "https://x.test/a" } });
    expect(() => readExecuteOutput(out)).toThrow(/waiting for approval \(https:\/\/x\.test\/a\)/);
  });

  it("reports the CLI's own error and what to do, not an approval", () => {
    const out = JSON.stringify({
      error: { code: "NotSignedIn", status: 401, message: "Run executor login --host https://x" },
    });
    expect(() => readExecuteOutput(out)).toThrow(
      /NotSignedIn\): Run executor login --host https:\/\/x\nSign in/,
    );
    expect(() => readExecuteOutput(out)).not.toThrow(/approval/);
  });

  it("shows stderr when there is no output, and masks tokens in unreadable output", () => {
    expect(() => readExecuteOutput("", "executor: not found")).toThrow(/executor: not found/);
    expect(() => readExecuteOutput("warning ghs_SECRET")).toThrow(/warning \[token\]/);
  });
});

describe("access check", () => {
  it("reads owner/name from github.com remotes only", () => {
    for (const url of [
      "https://github.com/acme/web.git",
      "https://u:secret@github.com/acme/web",
      "git@github.com:acme/web.git",
      "ssh://git@github.com/acme/web.git",
    ]) {
      expect(githubRepository(url)).toBe("acme/web");
    }
    expect(githubRepository("https://gitlab.com/acme/web.git")).toBeUndefined();
    expect(githubRepository("https://github.com.evil.test/acme/web")).toBeUndefined();
  });

  it("asks for this repository only and takes no token back", () => {
    const calls: unknown[] = [];
    const line = checkAccess("ops-bot", "acme/web", (...call) => {
      calls.push(call);
      return { permissions: { contents: "write" } };
    });
    expect(line).toBe("broker reachable; agent ops-bot may reach acme/web (contents:write)");
    expect(calls).toEqual([
      [
        "mint_installation_token",
        {
          agent: "ops-bot",
          repositories: ["acme/web"],
          caller_note: "git credential helper check",
        },
        ["permissions"],
      ],
    ]);
  });
});

function configOf(values: Record<string, string | string[]>): ConfigReader {
  const all = (key: string) => [values[`github-access-broker.${key}`] ?? []].flat();
  return {
    get: (key) => all(key.replace("github-access-broker.", ""))[0],
    getAll: (key) => all(key.replace("github-access-broker.", "")),
  };
}

describe("whose credentials", () => {
  const config = configOf({ "github-access-broker.agent": "ops-bot" });

  it("leaves a person alone", () => {
    expect(resolveSession({}, config).use).toBe("own");
    expect(resolveSession({ CLAUDECODE: "0" }, config).use).toBe("own");
    expect(resolveSession({}, configOf({})).use).toBe("own");
  });

  it.each([
    [{ CLAUDECODE: "1" }, "CLAUDECODE=1"],
    [{ ORCA_AGENT_SESSION_ID: "abc" }, "ORCA_AGENT_SESSION_ID"],
    [{ OPENCODE: "1" }, "OPENCODE=1"],
  ])("gives the default agent to %o", (env, marker) => {
    expect(resolveSession(env, config)).toEqual({
      mode: "auto",
      use: "broker",
      agent: "ops-bot",
      why: `agent marker ${marker} matched`,
    });
  });

  it("lets BROKER_AGENT pick the identity, with or without a marker", () => {
    expect(resolveSession({ BROKER_AGENT: "docs-agent" }, config).agent).toBe("docs-agent");
    expect(resolveSession({ BROKER_AGENT: "docs-agent", CLAUDECODE: "1" }, config).agent).toBe(
      "docs-agent",
    );
  });

  it("replaces the default markers with the configured ones", () => {
    const custom = configOf({
      "github-access-broker.agent": "ops-bot",
      "github-access-broker.marker": ["MY_AGENT"],
    });
    expect(resolveSession({ MY_AGENT: "x" }, custom).use).toBe("broker");
    expect(resolveSession({ CLAUDECODE: "1" }, custom).use).toBe("own");
  });

  it("follows the mode override", () => {
    const on = configOf({
      "github-access-broker.agent": "ops-bot",
      "github-access-broker.mode": "on",
    });
    const off = configOf({ "github-access-broker.mode": "off" });
    expect(resolveSession({}, on).use).toBe("broker");
    expect(resolveSession({ CLAUDECODE: "1", BROKER_AGENT: "docs-agent" }, off).use).toBe("own");
  });

  it("refuses, rather than falling through, when an agent has no usable name", () => {
    expect(resolveSession({ CLAUDECODE: "1" }, configOf({})).use).toBe("refuse");
    expect(resolveSession({ BROKER_AGENT: "Ops Bot" }, config).use).toBe("refuse");
  });
});

describe("config and state", () => {
  it("reads the slug and host from git config", () => {
    expect(readConfig("ops-bot", configOf({}))).toEqual({
      agent: "ops-bot",
      slug: "github-access-broker",
      host: undefined,
    });
  });

  it("stores the session ID per agent and never the token", () => {
    const dir = mkdtempSync(join(tmpdir(), "broker-state-"));
    const store = fileStore(dir);
    expect(store.read("frontend-agent")).toBeUndefined();
    store.write("frontend-agent", "gs_1");
    expect(fileStore(dir).read("frontend-agent")).toBe("gs_1");
  });

  it("never reuses another agent's session when BROKER_AGENT changes", () => {
    const store = fileStore(mkdtempSync(join(tmpdir(), "broker-state-")));
    const { run, calls } = fakeBroker({
      prepare_git_session: ({ agent }) => pkg(`gs_${String(agent)}`, `ghs_${String(agent)}`),
      refresh_git_session: ({ session_id }) =>
        pkg(String(session_id), `ghs_${String(session_id).slice(3)}`),
    });
    for (const agent of ["agent-a", "agent-b", "agent-a", "agent-b"]) {
      expect(getSessionPackage({ ...config, agent }, run, store).token).toBe(`ghs_${agent}`);
    }
    expect(calls.map((c) => c.input["session_id"] ?? c.input["agent"])).toEqual([
      "agent-a",
      "agent-b",
      "gs_agent-a",
      "gs_agent-b",
    ]);
    // Names that could be mangled into the same file are refused outright.
    expect(() => store.read("agent_a")).toThrow(/Invalid agent name/);
  });
});

describe("the person's helpers and status", () => {
  it("lists the helpers git would use, honouring resets", () => {
    const output = [
      "credential.helper\nmanager",
      "credential.https://dev.azure.com.helper\nother",
      "credential.https://github.com.helper\n",
      "credential.https://github.com.helper\n!gh auth git-credential",
      "",
    ].join("\0");
    expect(helperList(output)).toEqual(["!gh auth git-credential"]);
  });

  it("says which credentials git would use without echoing shell helpers", () => {
    const helpers = [
      '!node "/x/git-credential-github-access-broker.ts"',
      `!node "/x/git-credential-github-access-broker.ts" fallback '!echo password=SECRET'`,
    ];
    const report = statusReport(
      { mode: "auto", use: "own", why: "not an agent session" },
      helpers,
      false,
      "A <a@example.com>",
    );
    expect(report).toContain("github.com credentials: your own credentials (a shell command)");
    expect(report).not.toContain("SECRET");
    expect(statusReport({ mode: "auto", use: "own", why: "" }, ["manager"], false, "")).toContain(
      "not set up for this directory",
    );
  });
});

/** Ringmaster's chat dispatched a worker, which dispatched another. */
function fakeOrca() {
  const calls: string[] = [];
  const chats: Record<string, string[]> = { Ringmaster: ["home-r"], Pip: ["home-p"] };
  const dispatchedBy: Record<string, string> = { worker: "home-r", helper: "worker" };
  const run: RunOrca = (args) => {
    calls.push(args.join(" "));
    const value = args[args.length - 1] ?? "";
    if (args[1] === "chats") {
      const found = chats[args[3] ?? ""];
      if (!found) throw new Error(`No bot named ${args[3]}`);
      return { chats: found.map((id) => ({ id })) };
    }
    if (args[1] === "worker-list") {
      return {
        workers: Object.keys(dispatchedBy).map((id) => ({
          taskId: id,
          resource: { endpointIncarnation: `structured:${id}` },
        })),
      };
    }
    return {
      dispatch: {
        assignee_orca_session_id: value,
        creator_orca_session_id: dispatchedBy[value],
      },
    };
  };
  return { run, calls };
}

describe("one identity per Orca bot", () => {
  const bots = ["Ringmaster", "Pip", "Gone"];

  it("finds a bot's own chats and the workers they dispatched", () => {
    const { run } = fakeOrca();
    expect(findOrcaBot("home-p", bots, run)).toBe("Pip");
    expect(findOrcaBot("worker", bots, run)).toBe("Ringmaster");
    expect(findOrcaBot("helper", bots, run)).toBe("Ringmaster");
    expect(findOrcaBot("someone", bots, run)).toBeUndefined();
  });

  it("never puts a bot name a shell could interpret on a command line", () => {
    const { run, calls } = fakeOrca();
    findOrcaBot("home-p", ["Pip & calc", "--all", "Pip"], run);
    expect(calls).toEqual(["bot chats --bot Pip --all"]);
  });

  it("remembers the answer briefly, but not a failure", () => {
    const directory = mkdtempSync(join(tmpdir(), "bots-"));
    const { run, calls } = fakeOrca();
    let time = 0;
    let down = true;
    const find = cachedBotFinder(
      directory,
      (args) => {
        if (down) throw new Error("Orca is not running");
        return run(args);
      },
      () => time,
    );
    expect(find("home-p", ["Pip"])).toEqual({ problem: "Orca is not running" });
    down = false;
    expect(find("home-p", ["Pip"])).toEqual({ bot: "Pip" });
    expect(find("home-p", ["Pip"])).toEqual({ bot: "Pip" });
    expect(calls).toHaveLength(1);
    time = 11 * 60 * 1000;
    find("home-p", ["Pip"]);
    expect(calls).toHaveLength(2);
    expect(find("../x", ["Pip"]).problem).toBeDefined();
  });

  it("picks the mapped identity, falling back to the default agent", () => {
    const mapping = parseBotAgents(
      "github-access-broker.Pip.agent\nold\0github-access-broker.Pip.agent\npip\0",
    );
    expect(mapping).toEqual(new Map([["Pip", "pip"]]));
    const config: ConfigReader = {
      get: (key) => (key.endsWith(".agent") ? "ringmaster" : undefined),
      getAll: () => [],
      botAgents: () => mapping,
    };
    const env = { ORCA_AGENT_SESSION_ID: "s1" };
    const pip = resolveSession(env, config, () => ({ bot: "Pip" }));
    expect(pip.agent).toBe("pip");
    expect(statusReport(pip, [], false, undefined)).toContain("orca bot: Pip (agent pip)");
    expect(resolveSession(env, config, () => ({})).agent).toBe("ringmaster");
    const failed = resolveSession(env, config, () => ({ problem: "no Orca" }));
    expect(failed).toMatchObject({
      agent: "ringmaster",
      warning: expect.stringContaining("no Orca"),
    });

    const never = () => {
      throw new Error("Orca must not be asked");
    };
    expect(resolveSession({ ...env, BROKER_AGENT: "docs" }, config, never).agent).toBe("docs");
    expect(resolveSession({}, config, never).use).toBe("own");
    expect(resolveSession({ CLAUDECODE: "1" }, config, never).agent).toBe("ringmaster");
  });
});
