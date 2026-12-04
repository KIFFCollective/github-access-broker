import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { AgentIdentity } from "../app/services/identities.js";
import {
  botNoreplyEmail,
  commitIdentity,
  gitEnv,
  suggestedTrailer,
} from "../app/services/session.js";

const bot = { login: "acme-agents[bot]", userId: 999 };

function identity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    name: "frontend-agent",
    displayName: "Frontend agent",
    tier: "app_bot",
    githubAppAccountId: "acct_1",
    installationId: 42,
    botLogin: bot.login,
    botUserId: bot.userId,
    authorName: undefined,
    authorEmail: undefined,
    committerName: undefined,
    committerEmail: undefined,
    defaultPermissions: undefined,
    allowedRepositories: undefined,
    metadata: {},
    active: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe("commit identity", () => {
  it("uses GitHub's bot noreply form", () => {
    expect(botNoreplyEmail(bot)).toBe("999+acme-agents[bot]@users.noreply.github.com");
  });

  it("uses the bot identity by default, even when custom values exist", () => {
    const result = commitIdentity(identity({ authorName: "Frontend" }), bot, true);
    expect(result).toEqual({
      authorName: "acme-agents[bot]",
      authorEmail: "999+acme-agents[bot]@users.noreply.github.com",
      committerName: "acme-agents[bot]",
      committerEmail: "999+acme-agents[bot]@users.noreply.github.com",
      source: "app_bot",
    });
  });

  it("uses custom values only when as_bot_identity is false", () => {
    const result = commitIdentity(
      identity({ authorName: "Frontend", authorEmail: "fe@bots.example" }),
      bot,
      false,
    );
    expect(result).toMatchObject({
      authorName: "Frontend",
      committerName: "Frontend",
      committerEmail: "fe@bots.example",
      source: "custom",
    });
  });

  it("falls back to the bot when as_bot_identity is false but nothing custom is set", () => {
    expect(commitIdentity(identity(), bot, false).source).toBe("app_bot");
  });

  it("suggests the documented trailer", () => {
    expect(suggestedTrailer(identity())).toBe("Agent: frontend-agent");
    expect(suggestedTrailer(identity({ metadata: { trailer_email: "fe@bots.example" } }))).toBe(
      "Agent: frontend-agent <fe@bots.example>",
    );
  });
});

describe("git_env credential helper", () => {
  it("makes git answer credential requests for github.com from $GH_TOKEN, writing no config", () => {
    const env = gitEnv("ghs_TESTTOKEN", commitIdentity(identity(), bot, true));
    const home = mkdtempSync(join(tmpdir(), "broker-git-"));
    const output = execFileSync("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\npath=acme/web.git\n\n",
      env: {
        PATH: process.env["PATH"],
        HOME: home,
        USERPROFILE: home,
        GIT_CONFIG_NOSYSTEM: "1",
        ...env,
      },
      encoding: "utf8",
    });
    expect(output).toContain("username=x-access-token");
    expect(output).toContain("password=ghs_TESTTOKEN");
  });

  it("sends SSH remotes over HTTPS in this environment only", () => {
    const env = gitEnv("ghs_TESTTOKEN", commitIdentity(identity(), bot, true));
    const home = mkdtempSync(join(tmpdir(), "broker-git-"));
    const run = (url: string) =>
      execFileSync("git", ["ls-remote", "--get-url", url], {
        env: {
          PATH: process.env["PATH"],
          HOME: home,
          USERPROFILE: home,
          GIT_CONFIG_NOSYSTEM: "1",
          ...env,
        },
        encoding: "utf8",
      }).trim();
    expect(run("git@github.com:acme/web.git")).toBe("https://github.com/acme/web.git");
    expect(run("ssh://git@github.com/acme/web.git")).toBe("https://github.com/acme/web.git");
    expect(run("git@gitlab.com:acme/web.git")).toBe("git@gitlab.com:acme/web.git");
    expect(env["GIT_CONFIG_COUNT"]).toBe("4");
  });

  it("carries the identity and token variables", () => {
    const env = gitEnv("ghs_TESTTOKEN", commitIdentity(identity(), bot, true));
    expect(env).toMatchObject({
      GIT_AUTHOR_NAME: "acme-agents[bot]",
      GIT_COMMITTER_EMAIL: "999+acme-agents[bot]@users.noreply.github.com",
      GH_TOKEN: "ghs_TESTTOKEN",
      GITHUB_TOKEN: "ghs_TESTTOKEN",
    });
    // The token itself never appears in the helper config, only the variable name.
    expect(env["GIT_CONFIG_VALUE_1"]).not.toContain("ghs_");
  });
});
