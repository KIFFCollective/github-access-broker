#!/usr/bin/env node
/**
 * A git credential helper that gets GitHub tokens from GitHub Access Broker through the Executor
 * CLI, so git works in a folder with no exported variables and no expiry handling.
 *
 *   git credential get   -> refresh the cached session, or start one, and answer with the token
 *   setup --agent <name> -> print a .gitconfig fragment that turns the helper on for a folder
 *
 * It runs with plain Node (24 or later strips the TypeScript types), has no dependencies and no
 * relative imports, so it can be copied anywhere.
 *
 * What it stores: only the session ID, in a small file per agent. A session ID cannot be used
 * without an Executor sign-in that reaches the broker. The token is printed to git and never
 * written to disk. The tradeoff: every git command that talks to GitHub mints a fresh token (one
 * Executor call and one audit row). Simple and safe beats a token cache here.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONFIG_SECTION = "github-access-broker";
const DEFAULT_SLUG = "github-access-broker";

export interface HelperConfig {
  readonly agent: string;
  /** Executor app slug, `github-access-broker` unless the app was named differently. */
  readonly slug: string;
  /** Executor host for the CLI; the CLI's default sign-in when unset. */
  readonly host: string | undefined;
}

/** Runs one broker tool and returns its result, or throws an Error with the broker's message. */
export type RunTool = (tool: string, input: Record<string, unknown>) => unknown;

export interface SessionPackage {
  readonly session_id: string;
  readonly token: string;
  readonly expires_at: string;
  readonly identity: { readonly author_name: string; readonly author_email: string };
}

export interface SessionStore {
  read(agent: string): string | undefined;
  write(agent: string, sessionId: string): void;
}

// git's credential protocol ------------------------------------------------------------------

/** Parse git's `key=value` lines, ending at a blank line. */
export function parseCredentialRequest(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line === "") break;
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

export function isGitHubRequest(request: Record<string, string>): boolean {
  return request["protocol"] === "https" && request["host"] === "github.com";
}

export function formatCredential(token: string, expiresAt: string): string {
  const lines = ["username=x-access-token", `password=${token}`];
  const expiry = Date.parse(expiresAt);
  // git 2.41+ drops the credential after this time instead of reusing it.
  if (Number.isFinite(expiry)) lines.push(`password_expiry_utc=${Math.floor(expiry / 1000)}`);
  return `${lines.join("\n")}\n`;
}

// Getting a token ----------------------------------------------------------------------------

/** Session errors that mean "start a new session"; anything else is reported as is. */
const RESTART_SESSION = /\b(unknown_session|session_expired)\b/;

export function getSessionPackage(
  config: HelperConfig,
  run: RunTool,
  store: SessionStore,
): SessionPackage {
  const note = "git credential helper";
  const cached = store.read(config.agent);
  if (cached) {
    try {
      return run("refresh_git_session", {
        session_id: cached,
        caller_note: note,
      }) as SessionPackage;
    } catch (error) {
      if (!RESTART_SESSION.test(String((error as Error).message))) throw error;
    }
  }
  const fresh = run("prepare_git_session", {
    agent: config.agent,
    caller_note: note,
  }) as SessionPackage;
  store.write(config.agent, fresh.session_id);
  return fresh;
}

// Executor CLI -------------------------------------------------------------------------------

/** Pull the result or the error message out of `executor execute` JSON output. */
export function readExecuteOutput(stdout: string): unknown {
  let parsed: {
    status?: string;
    execution?: {
      ok?: boolean;
      value?: unknown;
      error?: { message?: string; response?: { message?: string } };
    };
  };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`Unexpected output from executor: ${stdout.slice(0, 300)}`);
  }
  if (parsed.status !== "completed") {
    throw new Error(
      `The broker call did not complete (status: ${parsed.status ?? "unknown"}). If it is waiting for approval, approve it and run git again.`,
    );
  }
  const execution = parsed.execution;
  if (execution?.ok) return execution.value;
  throw new Error(
    execution?.error?.response?.message ?? execution?.error?.message ?? "Broker call failed.",
  );
}

export function executorRunner(config: HelperConfig): RunTool {
  return (tool, input) => {
    // The program goes in on stdin, so no shell quoting is involved (the CLI is a .cmd on Windows).
    const program = `return await tools[${JSON.stringify(config.slug)}][${JSON.stringify(tool)}](${JSON.stringify(input)})`;
    const args = ["execute", "--file", "-", ...(config.host ? ["--host", config.host] : [])];
    // On Windows the CLI is a .cmd shim, which needs cmd.exe; the arguments are fixed strings.
    const [command, commandArgs] =
      process.platform === "win32"
        ? ["cmd.exe", ["/d", "/s", "/c", "executor", ...args]]
        : ["executor", args];
    const result = spawnSync(command, commandArgs, { input: program, encoding: "utf8" });
    if (result.error) throw new Error(`Could not run the executor CLI: ${result.error.message}`);
    return readExecuteOutput(result.stdout);
  };
}

// Config and state ---------------------------------------------------------------------------

function gitConfig(key: string): string | undefined {
  const result = spawnSync("git", ["config", "--get", key], { encoding: "utf8" });
  const value = result.status === 0 ? result.stdout.trim() : "";
  return value === "" ? undefined : value;
}

export function readConfig(
  get: (key: string) => string | undefined = gitConfig,
): HelperConfig | undefined {
  const agent = get(`${CONFIG_SECTION}.agent`);
  if (!agent) return undefined;
  return {
    agent,
    slug: get(`${CONFIG_SECTION}.slug`) ?? DEFAULT_SLUG,
    host: get(`${CONFIG_SECTION}.host`),
  };
}

export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (env["GITHUB_ACCESS_BROKER_STATE"]) return env["GITHUB_ACCESS_BROKER_STATE"];
  if (process.platform === "win32" && env["LOCALAPPDATA"]) {
    return join(env["LOCALAPPDATA"], "github-access-broker");
  }
  return join(env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "github-access-broker");
}

export function fileStore(directory: string): SessionStore {
  const path = (agent: string) => join(directory, `${agent.replace(/[^a-z0-9-]/g, "_")}.json`);
  return {
    read(agent) {
      try {
        const data = JSON.parse(readFileSync(path(agent), "utf8")) as { session_id?: unknown };
        return typeof data.session_id === "string" ? data.session_id : undefined;
      } catch {
        return undefined;
      }
    },
    write(agent, sessionId) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(path(agent), `${JSON.stringify({ session_id: sessionId })}\n`, { mode: 0o600 });
    },
  };
}

// setup ----------------------------------------------------------------------------------------

/**
 * The .gitconfig fragment for one agent. The empty helper line drops helpers configured earlier
 * (a keychain or Git Credential Manager holding a personal login) for github.com in this scope.
 */
export function setupFragment(options: {
  readonly agent: string;
  readonly helperPath: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly slug?: string;
  readonly host?: string;
}): string {
  const helper = `!node "${options.helperPath.replace(/\\/g, "/")}"`;
  const lines = [
    "# GitHub Access Broker: git in this scope uses the agent's short-lived App tokens.",
    `[${CONFIG_SECTION}]`,
    `\tagent = ${options.agent}`,
    ...(options.slug && options.slug !== DEFAULT_SLUG ? [`\tslug = ${options.slug}`] : []),
    ...(options.host ? [`\thost = ${options.host}`] : []),
    '[credential "https://github.com"]',
    "\thelper =",
    // \" is a literal quote inside a git config value, so paths with spaces work.
    `\thelper = ${helper.replace(/"/g, '\\"')}`,
    '[url "https://github.com/"]',
    "\tinsteadOf = git@github.com:",
    "\tinsteadOf = ssh://git@github.com/",
    "[user]",
    `\tname = ${options.authorName}`,
    `\temail = ${options.authorEmail}`,
  ];
  return `${lines.join("\n")}\n`;
}

function argValue(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

// main -------------------------------------------------------------------------------------------

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function credentialGet(): number {
  const request = parseCredentialRequest(readStdin());
  if (!isGitHubRequest(request)) return 0;
  const config = readConfig();
  if (!config) {
    process.stderr.write(
      `github-access-broker: no agent configured. Set ${CONFIG_SECTION}.agent (see the setup command).\n`,
    );
    return 0;
  }
  try {
    const session = getSessionPackage(config, executorRunner(config), fileStore(stateDirectory()));
    process.stdout.write(formatCredential(session.token, session.expires_at));
    return 0;
  } catch (error) {
    process.stderr.write(`github-access-broker: ${(error as Error).message}\n`);
    return 1;
  }
}

function setup(args: readonly string[]): number {
  const agent = argValue(args, "--agent");
  if (!agent) {
    process.stderr.write(
      "Usage: setup --agent <name> [--host <executor-origin>] [--slug <app-slug>]\n",
    );
    return 2;
  }
  const config: HelperConfig = {
    agent,
    slug: argValue(args, "--slug") ?? DEFAULT_SLUG,
    host: argValue(args, "--host"),
  };
  try {
    // Start the session now: it proves the agent and sign-in work and gives the bot identity.
    const session = getSessionPackage(config, executorRunner(config), fileStore(stateDirectory()));
    process.stdout.write(
      setupFragment({
        agent,
        helperPath: new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
        authorName: session.identity.author_name,
        authorEmail: session.identity.author_email,
        slug: config.slug,
        ...(config.host ? { host: config.host } : {}),
      }),
    );
    return 0;
  } catch (error) {
    process.stderr.write(`github-access-broker: ${(error as Error).message}\n`);
    return 1;
  }
}

export function main(args: readonly string[]): number {
  const [command] = args;
  if (command === "get") return credentialGet();
  if (command === "store" || command === "erase") return 0; // Nothing is stored, so nothing to forget.
  if (command === "setup") return setup(args.slice(1));
  process.stderr.write("Usage: git-credential-github-access-broker get | setup --agent <name>\n");
  return 2;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
