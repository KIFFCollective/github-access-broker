#!/usr/bin/env node
/**
 * A git credential helper that gets GitHub tokens from GitHub Access Broker through the Executor
 * CLI. One setup serves a person and their agents in the same folders: agent sessions get the
 * broker's token, everyone else falls through to their own credential helper.
 *
 *   get                    -> in an agent session, answer with a token; otherwise say nothing
 *   fallback <helper> <op> -> run the person's own helper, keeping broker tokens out of it
 *   setup --agent <name>   -> print the .gitconfig fragment for a projects folder
 *   mode [on|off|auto]     -> show or set the manual override
 *   status                 -> which identity git would use here, and why
 *   setup-hooks            -> install the global hooks that add the `Agent:` commit trailer
 *   trailer <file>         -> used by the commit-msg hook
 *
 * It runs with plain Node (24 or later strips the TypeScript types), has no dependencies and no
 * relative imports. Keep git-hook.sh next to it, which setup-hooks installs.
 *
 * What it stores: only the session ID, in a small file per agent. A session ID cannot be used
 * without an Executor sign-in that reaches the broker. The token is printed to git and never
 * written to disk. The tradeoff: every git command that talks to GitHub mints a fresh token (one
 * Executor call and one audit row). Simple and safe beats a token cache here.
 *
 * Detection is a convenience, not a security boundary: an agent that unsets its markers, or reads
 * the person's credential store itself, can still use the person's login.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG_SECTION = "github-access-broker";
const DEFAULT_SLUG = "github-access-broker";
const HELPER_FILE = "git-credential-github-access-broker";

/**
 * Environment variables that mark an agent session, as `NAME` (set) or `NAME=value`. Setting
 * `github-access-broker.marker` (repeatable) replaces this list.
 */
export const DEFAULT_MARKERS = ["CLAUDECODE=1", "ORCA_AGENT_SESSION_ID", "OPENCODE=1"];

/** The broker's own rule for identity names; it also keeps one cache file per agent. */
const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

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

// git config ---------------------------------------------------------------------------------

function git(args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync("git", args, { encoding: "utf8", ...options });
}

export interface ConfigReader {
  get(key: string): string | undefined;
  getAll(key: string): string[];
}

const gitConfig: ConfigReader = {
  get(key) {
    const result = git(["config", "--get", key]);
    const value = result.status === 0 ? result.stdout.trim() : "";
    return value === "" ? undefined : value;
  },
  getAll(key) {
    const result = git(["config", "--get-all", key]);
    return result.status === 0 ? result.stdout.split("\n").filter(Boolean) : [];
  },
};

/**
 * The environment without per-shell git settings (such as an exported `git_env`), so that setup
 * commands see what is really in the person's config files.
 */
function plainEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const perShell = /^GIT_(CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)|DIR|WORK_TREE|COMMON_DIR)$/;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !perShell.test(name)));
}

// Who is asking? -----------------------------------------------------------------------------

export type Mode = "auto" | "on" | "off";

export interface Resolution {
  readonly mode: Mode;
  /** `broker`: answer with a token. `own`: fall through. `refuse`: stop git, see `why`. */
  readonly use: "broker" | "own" | "refuse";
  readonly why: string;
  readonly agent?: string;
}

function matchedMarker(env: NodeJS.ProcessEnv, markers: readonly string[]): string | undefined {
  return markers.find((marker) => {
    const [name = "", ...value] = marker.split("=");
    return value.length ? env[name] === value.join("=") : Boolean(env[name]);
  });
}

/**
 * Decide whose credentials git should get. `mode off` beats everything. Otherwise an explicit
 * BROKER_AGENT picks the identity; failing that, an agent marker (or `mode on`) picks the
 * configured default agent.
 */
export function resolveSession(
  env: NodeJS.ProcessEnv = process.env,
  config: ConfigReader = gitConfig,
): Resolution {
  const configured = config.get(`${CONFIG_SECTION}.mode`) ?? "auto";
  const mode: Mode = configured === "on" || configured === "off" ? configured : "auto";
  if (mode === "off") return { mode, use: "own", why: "mode is off" };

  const explicit = env["BROKER_AGENT"];
  const markers = config.getAll(`${CONFIG_SECTION}.marker`);
  const marker = matchedMarker(env, markers.length ? markers : DEFAULT_MARKERS);
  if (!explicit && !marker && mode !== "on") {
    return { mode, use: "own", why: "not an agent session (no agent marker matched)" };
  }

  const reason = explicit
    ? "BROKER_AGENT is set"
    : marker
      ? `agent marker ${marker} matched`
      : "mode is on";
  const agent = explicit || config.get(`${CONFIG_SECTION}.agent`);
  // Falling through here would hand the person's own login to an agent, so stop instead.
  if (!agent) {
    return {
      mode,
      use: "refuse",
      why: `${reason}, but no agent is named: set BROKER_AGENT or git config ${CONFIG_SECTION}.agent`,
    };
  }
  if (!AGENT_NAME.test(agent)) {
    return { mode, use: "refuse", why: `${reason}, but "${agent}" is not a valid agent name` };
  }
  return { mode, use: "broker", why: reason, agent };
}

export function readConfig(agent: string, config: ConfigReader = gitConfig): HelperConfig {
  return {
    agent,
    slug: config.get(`${CONFIG_SECTION}.slug`) ?? DEFAULT_SLUG,
    host: config.get(`${CONFIG_SECTION}.host`),
  };
}

// State --------------------------------------------------------------------------------------

export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (env["GITHUB_ACCESS_BROKER_STATE"]) return env["GITHUB_ACCESS_BROKER_STATE"];
  if (process.platform === "win32" && env["LOCALAPPDATA"]) {
    return join(env["LOCALAPPDATA"], "github-access-broker");
  }
  return join(env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "github-access-broker");
}

export function fileStore(directory: string): SessionStore {
  const path = (agent: string) => {
    // Refuse rather than rewrite odd names: two agents must never share a file.
    if (!AGENT_NAME.test(agent)) throw new Error(`Invalid agent name: ${agent}`);
    return join(directory, `${agent}.json`);
  };
  return {
    read(agent) {
      const file = path(agent);
      try {
        const data = JSON.parse(readFileSync(file, "utf8")) as { session_id?: unknown };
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

// The person's own helper ----------------------------------------------------------------------

/**
 * The github.com credential helpers in effect, from `git config --null --get-regexp` output.
 * An empty value resets the list, as it does in git.
 */
export function helperList(configOutput: string): string[] {
  let helpers: string[] = [];
  for (const entry of configOutput.split("\0")) {
    const at = entry.indexOf("\n");
    const key = at < 0 ? entry : entry.slice(0, at);
    if (!/^credential\.(https:\/\/github\.com\/?\.)?helper$/.test(key)) continue;
    const value = at < 0 ? "" : entry.slice(at + 1);
    helpers = value === "" ? [] : [...helpers, value];
  }
  return helpers;
}

function readHelpers(options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string[] {
  return helperList(git(["config", "--null", "--get-regexp", "^credential\\."], options).stdout);
}

/** Helpers the person already uses, read outside any repository so no folder include applies. */
function personalHelpers(): string[] {
  return readHelpers({ cwd: homedir(), env: plainEnvironment() }).filter(
    (helper) => !helper.includes(HELPER_FILE),
  );
}

const shellQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The shell command git would run for a `credential.helper` value. */
function helperCommand(helper: string): string {
  if (helper.startsWith("!")) return helper.slice(1);
  return /^([/\\]|[A-Za-z]:)/.test(helper) ? helper : `git credential-${helper}`;
}

/**
 * Pass a request on to the person's helper. Git offers every successful credential to every
 * helper to store, so without this a bot token would be saved over the person's own login.
 */
function fallback(helper: string, operation: string): number {
  const input = readStdin();
  const isAppToken = parseCredentialRequest(input)["password"]?.startsWith("ghs_");
  if (operation !== "get" && isAppToken) return 0;
  const command = helperCommand(helper);
  const result = spawnSync("sh", ["-c", `${command} "$@"`, command, operation], {
    input,
    stdio: ["pipe", "inherit", "inherit"],
  });
  return result.status ?? 1;
}

// setup ----------------------------------------------------------------------------------------

/**
 * The .gitconfig fragment for a projects folder. The empty helper line drops the helpers
 * configured earlier, so that the broker is asked first; they are then listed again after it.
 * It sets no user.name or user.email: people commit as themselves, and agent runtimes set
 * GIT_AUTHOR_* and GIT_COMMITTER_*.
 */
export function setupFragment(options: {
  readonly agent: string;
  readonly helperPath: string;
  readonly fallbacks?: readonly string[];
  readonly slug?: string;
  readonly host?: string;
}): string {
  const script = `!node "${options.helperPath.replace(/\\/g, "/")}"`;
  const helpers = [
    script,
    ...(options.fallbacks ?? []).map((helper) => `${script} fallback ${shellQuote(helper)}`),
  ];
  // Quote the whole value (it may hold # or ;) and escape what git unescapes, so paths work.
  const quoted = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const lines = [
    "# GitHub Access Broker: agent sessions in this scope use short-lived App tokens;",
    "# everyone else falls through to their own credential helper.",
    `[${CONFIG_SECTION}]`,
    `\tagent = ${options.agent}`,
    ...(options.slug && options.slug !== DEFAULT_SLUG ? [`\tslug = ${options.slug}`] : []),
    ...(options.host ? [`\thost = ${options.host}`] : []),
    '[credential "https://github.com"]',
    "\thelper =",
    ...helpers.map((helper) => `\thelper = ${quoted(helper)}`),
    '[url "https://github.com/"]',
    "\tinsteadOf = git@github.com:",
    "\tinsteadOf = ssh://git@github.com/",
  ];
  return `${lines.join("\n")}\n`;
}

/** Settings that make an agent runtime commit as the bot. Printed by setup. */
export function identitySnippet(name: string, email: string): string {
  const env = {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
  return JSON.stringify({ env }, null, 2);
}

function argValue(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

// Commands ---------------------------------------------------------------------------------------

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

const say = (message: string) => process.stderr.write(`github-access-broker: ${message}\n`);

const thisFile = () => fileURLToPath(import.meta.url);

/**
 * Tell git to stop. A helper that only fails is skipped, and the next one would give an agent
 * the person's own login.
 */
function refuse(message: string): number {
  say(message);
  process.stdout.write("quit=1\n");
  return 1;
}

function credentialGet(): number {
  const request = parseCredentialRequest(readStdin());
  if (!isGitHubRequest(request)) return 0;
  const session = resolveSession();
  if (session.use === "own") return 0;
  if (session.use === "refuse" || !session.agent) return refuse(session.why);
  try {
    const config = readConfig(session.agent);
    const result = getSessionPackage(config, executorRunner(config), fileStore(stateDirectory()));
    process.stdout.write(formatCredential(result.token, result.expires_at));
    return 0;
  } catch (error) {
    return refuse((error as Error).message);
  }
}

function setup(args: readonly string[]): number {
  const agent = argValue(args, "--agent");
  if (!agent) {
    process.stderr.write(
      "Usage: setup --agent <name> [--host <executor-origin>] [--slug <app-slug>] [--fallback <helper>]\n",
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
    const explicit = argValue(args, "--fallback");
    const fallbacks = explicit ? [explicit] : personalHelpers();
    process.stdout.write(
      setupFragment({
        agent,
        helperPath: thisFile(),
        fallbacks,
        slug: config.slug,
        ...(config.host ? { host: config.host } : {}),
      }),
    );
    if (!fallbacks.length) {
      say(
        "found no credential helper of your own, so outside agent sessions git will prompt. Name one with --fallback <helper>.",
      );
    }
    const { author_name, author_email } = session.identity;
    process.stderr.write(
      [
        "",
        "Save the output as a file and include it at the END of ~/.gitconfig:",
        '  [includeIf "gitdir:<projects folder>/"]',
        `      path = ~/.gitconfig-${agent}`,
        "",
        "Give agent runtimes (not your own shell) the bot identity, e.g. Claude Code settings.json:",
        identitySnippet(author_name, author_email),
        "",
      ].join("\n"),
    );
    return 0;
  } catch (error) {
    say((error as Error).message);
    return 1;
  }
}

function mode(args: readonly string[]): number {
  const [value] = args.filter((arg) => arg !== "--global");
  const key = `${CONFIG_SECTION}.mode`;
  if (value === undefined) {
    process.stdout.write(`${resolveSession().mode}\n`);
    return 0;
  }
  if (value !== "on" && value !== "off" && value !== "auto") {
    process.stderr.write("Usage: mode [on|off|auto] [--global]\n");
    return 2;
  }
  const scope = args.includes("--global") ? "--global" : "--local";
  const result = git(["config", scope, key, value]);
  if (result.status !== 0) {
    say(`could not set the mode (use --global outside a repository). ${result.stderr.trim()}`);
    return 1;
  }
  process.stdout.write(`mode set to ${value} (${scope.slice(2)})\n`);
  return 0;
}

/** A helper's name for `status`. Shell helpers are not echoed: they may hold a secret. */
function describeHelper(helper: string): string {
  if (helper.startsWith("!")) return "a shell command";
  return basename(helper.split(" ")[0] ?? helper);
}

export function statusReport(
  session: Resolution,
  helpers: readonly string[],
  cached: boolean,
  author: string | undefined,
): string {
  // The broker only counts when git asks it first.
  const active = Boolean(helpers[0]?.includes(HELPER_FILE));
  const own = helpers
    .filter((helper) => !helper.includes(HELPER_FILE) || helper.includes(" fallback "))
    .map((helper) => {
      const wrapped = / fallback '(.*)'$/.exec(helper)?.[1];
      return describeHelper(wrapped ?? helper);
    });
  const yours = `your own credentials (${own.join(", ") || "no helper configured, git will prompt"})`;
  const credentials = !active
    ? `${yours}; the broker helper is not set up for this directory`
    : session.use === "broker"
      ? `broker token for agent ${session.agent}`
      : session.use === "refuse"
        ? "none: git would stop with an error"
        : yours;
  return `${[
    `mode: ${session.mode}`,
    `reason: ${session.why}`,
    `agent: ${session.agent ?? "none"}`,
    `session cached: ${session.agent ? (cached ? "yes" : "no") : "n/a"}`,
    `github.com credentials: ${credentials}`,
    `commit author: ${author ?? "not set"}`,
  ].join("\n")}\n`;
}

function status(): number {
  const session = resolveSession();
  const cached = session.agent
    ? session.use === "broker" && fileStore(stateDirectory()).read(session.agent) !== undefined
    : false;
  const ident = git(["var", "GIT_AUTHOR_IDENT"]);
  const author = ident.status === 0 ? ident.stdout.replace(/ \d+ [+-]\d{4}\s*$/, "") : undefined;
  process.stdout.write(statusReport(session, readHelpers(), cached, author));
  return 0;
}

// Hooks ------------------------------------------------------------------------------------------

/**
 * Every hook git looks up in core.hooksPath, so none of a repository's own hooks is skipped.
 * push-to-checkout is left out: its mere presence replaces git's own checkout on push.
 * fsmonitor-watchman is configured by path, not looked up here.
 */
export const HOOK_NAMES = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "post-index-change",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
];

function setupHooks(args: readonly string[]): number {
  const directory = resolve(argValue(args, "--dir") ?? join(stateDirectory(), "hooks")).replace(
    /\\/g,
    "/",
  );
  const options = { cwd: homedir(), env: plainEnvironment() };
  const current = git(["config", "--path", "--get", "core.hooksPath"], options).stdout.trim();
  const replacing = current !== "" && resolve(current) !== resolve(directory);
  if (replacing && !args.includes("--force")) {
    say(
      `core.hooksPath is already ${current}. Run setup-hooks --force to replace it; its hooks will still be run.`,
    );
    return 1;
  }
  const script = readFileSync(join(thisFile(), "..", "git-hook.sh"), "utf8")
    .replace(/\r\n/g, "\n")
    .replace("'@HELPER@'", () => shellQuote(thisFile().replace(/\\/g, "/")));
  mkdirSync(directory, { recursive: true });
  for (const name of HOOK_NAMES) {
    writeFileSync(join(directory, name), script);
    chmodSync(join(directory, name), 0o755);
  }
  const set = (key: string, value: string) =>
    git(["config", "--global", key, value], options).status === 0;
  if (
    (replacing && !set(`${CONFIG_SECTION}.previousHooksPath`, current)) ||
    !set("core.hooksPath", directory)
  ) {
    say("could not write the global git config.");
    return 1;
  }
  process.stdout.write(
    `Installed hooks in ${directory} and set the global core.hooksPath.\nUndo with: git config --global --unset core.hooksPath\n`,
  );
  return 0;
}

/** Add `Agent: <identity>` to an agent session's commit message, unless it already has one. */
function trailer(file: string | undefined): number {
  if (!file) return 2;
  const session = resolveSession();
  if (session.use !== "broker") return 0;
  // Leave an empty message empty, so that git still aborts the commit.
  const [message = ""] = readFileSync(file, "utf8").split(/^.*-{8,} >8 -{8,}.*$/m);
  const stripped = spawnSync("git", ["stripspace", "--strip-comments"], {
    input: message,
    encoding: "utf8",
  });
  if (stripped.status === 0 && stripped.stdout.trim() === "") return 0;
  const result = git([
    "interpret-trailers",
    "--in-place",
    "--no-divider",
    "--if-exists",
    "doNothing",
    "--trailer",
    `Agent: ${session.agent}`,
    file,
  ]);
  return result.status ?? 1;
}

export function main(args: readonly string[]): number {
  const [command, ...rest] = args;
  if (command === "get") return credentialGet();
  if (command === "store" || command === "erase") return 0; // Nothing is stored, so nothing to forget.
  if (command === "fallback" && rest[0] && rest[1]) return fallback(rest[0], rest[1]);
  if (command === "setup") return setup(rest);
  if (command === "mode") return mode(rest);
  if (command === "status") return status();
  if (command === "setup-hooks") return setupHooks(rest);
  if (command === "trailer") return trailer(rest[0]);
  process.stderr.write(
    "Usage: git-credential-github-access-broker get | setup --agent <name> | mode [on|off|auto] [--global] | status | setup-hooks [--dir <dir>] [--force]\n",
  );
  return 2;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
