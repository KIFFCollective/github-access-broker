import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  fileStore,
  formatCredential,
  getSessionPackage,
  isGitHubRequest,
  parseCredentialRequest,
  readConfig,
  readExecuteOutput,
  setupFragment,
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
    expect(() => readExecuteOutput(JSON.stringify({ status: "paused" }))).toThrow(/approve/);
  });
});

describe("config and state", () => {
  it("reads the agent, slug and host from git config", () => {
    const values: Record<string, string> = { "github-access-broker.agent": "ops-bot" };
    expect(readConfig((key) => values[key])).toEqual({
      agent: "ops-bot",
      slug: "github-access-broker",
      host: undefined,
    });
    expect(readConfig(() => undefined)).toBeUndefined();
  });

  it("stores the session ID per agent and never the token", () => {
    const dir = mkdtempSync(join(tmpdir(), "broker-state-"));
    const store = fileStore(dir);
    expect(store.read("frontend-agent")).toBeUndefined();
    store.write("frontend-agent", "gs_1");
    expect(fileStore(dir).read("frontend-agent")).toBe("gs_1");
  });
});

describe("setup fragment with real git", () => {
  it("replaces a personal helper for github.com, rewrites SSH and sets the bot identity", () => {
    const home = mkdtempSync(join(tmpdir(), "broker-setup-"));
    const fakeHelper = join(home, "fake helper.mjs");
    writeFileSync(
      fakeHelper,
      'process.stdout.write("username=x-access-token\\npassword=ghs_FROM_BROKER\\n");\n',
    );
    const fragment = setupFragment({
      agent: "frontend-agent",
      helperPath: fakeHelper,
      authorName: "acme-agents[bot]",
      authorEmail: "999+acme-agents[bot]@users.noreply.github.com",
    }); // the fake helper path has a space in it
    // A personal helper configured first, as a keychain or Git Credential Manager would be.
    writeFileSync(
      join(home, ".gitconfig"),
      `[credential]\n\thelper = "!f() { echo username=me; echo password=PERSONAL; }; f"\n${fragment}`,
    );
    const env = {
      PATH: process.env["PATH"],
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (args: string[], input?: string) =>
      execFileSync("git", args, { env, encoding: "utf8", ...(input ? { input } : {}) }).trim();

    expect(git(["credential", "fill"], "protocol=https\nhost=github.com\n\n")).toContain(
      "password=ghs_FROM_BROKER",
    );
    expect(git(["ls-remote", "--get-url", "git@github.com:acme/web.git"])).toBe(
      "https://github.com/acme/web.git",
    );
    expect(git(["config", "user.name"])).toBe("acme-agents[bot]");
    expect(git(["config", "github-access-broker.agent"])).toBe("frontend-agent");
  });
});
