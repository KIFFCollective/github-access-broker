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
 *   status [--check]       -> which identity git would use here; --check asks the broker too
 *   setup-hooks [--local]  -> install the hooks that add the `Agent:` commit trailer
 *   trailer <file>         -> used by the commit-msg hook
 *
 * It runs with plain Node (24 or later strips the TypeScript types), has no dependencies and no
 * relative imports. Keep git-hook.sh next to it, which setup-hooks installs.
 *
 * What it stores: the session ID, in a small file per agent, and for a few minutes which Orca bot
 * an Orca session belongs to. A session ID cannot be used without an Executor sign-in that
 * reaches the broker. The token is printed to git and never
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

/**
 * Runs one broker tool and returns its result, or throws an Error with the broker's message.
 * With `fields`, only those fields of the result leave Executor.
 */
export type RunTool = (
  tool: string,
  input: Record<string, unknown>,
  fields?: readonly string[],
) => unknown;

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

/** Output we could not read may still hold a token, so mask anything shaped like one. */
const redact = (text: string) =>
  text
    .trim()
    .slice(0, 300)
    .replace(/gh[a-z]_[A-Za-z0-9_]+/g, "[token]");

interface ExecuteOutput {
  readonly status?: string;
  readonly execution?: {
    readonly ok?: boolean;
    readonly value?: unknown;
    readonly error?: {
      readonly message?: string;
      readonly response?: { readonly message?: string };
    };
  };
  /** The CLI's own failure, such as NotSignedIn: the call never reached the broker. */
  readonly error?: { readonly code?: string; readonly status?: number; readonly message?: string };
}

/** Pull the result or the error message out of `executor execute` JSON output. */
export function readExecuteOutput(stdout: string, stderr = ""): unknown {
  let parsed: ExecuteOutput;
  try {
    parsed = JSON.parse(stdout) as ExecuteOutput;
  } catch {
    throw new Error(
      `Unexpected output from executor: ${redact(stdout || stderr) || "nothing"}\nCheck that the executor CLI is installed and \`executor whoami\` works.`,
    );
  }
  if (parsed.error) {
    const { code = "error", status, message = "no message" } = parsed.error;
    const next =
      status === 401
        ? "Sign in to Executor, then run git again."
        : "Check your sign-in and the broker host with `executor whoami`, then run git again.";
    throw new Error(`The executor CLI failed (${code}): ${message}\n${next}`);
  }
  if (parsed.status === "paused") {
    const url = /"approvalUrl":\s*"([^"]+)"/.exec(stdout)?.[1];
    throw new Error(
      `The broker call is waiting for approval${url ? ` (${url})` : ""}. The helper cannot resume it: ask an operator to let this call run without approval, then run git again.`,
    );
  }
  if (parsed.status !== "completed") {
    throw new Error(
      `The broker call did not complete (status: ${parsed.status ?? "unknown"}): ${redact(stdout)}`,
    );
  }
  const execution = parsed.execution;
  if (execution?.ok) return execution.value;
  throw new Error(
    execution?.error?.response?.message ?? execution?.error?.message ?? "Broker call failed.",
  );
}

export function executorRunner(config: HelperConfig): RunTool {
  return (tool, input, fields) => {
    // The program goes in on stdin, so no shell quoting is involved (the CLI is a .cmd on Windows).
    const call = `await tools[${JSON.stringify(config.slug)}][${JSON.stringify(tool)}](${JSON.stringify(input)})`;
    const program = fields
      ? `const result = ${call}; return { ${fields.map((field) => `${field}: result.${field}`).join(", ")} }`
      : `return ${call}`;
    const args = ["execute", "--file", "-", ...(config.host ? ["--host", config.host] : [])];
    // On Windows the CLI is a .cmd shim, which needs cmd.exe; the arguments are fixed strings.
    const [command, commandArgs] =
      process.platform === "win32"
        ? ["cmd.exe", ["/d", "/s", "/c", "executor", ...args]]
        : ["executor", args];
    const result = spawnSync(command, commandArgs, { input: program, encoding: "utf8" });
    if (result.error) throw new Error(`Could not run the executor CLI: ${result.error.message}`);
    return readExecuteOutput(result.stdout, result.stderr);
  };
}

// git config ---------------------------------------------------------------------------------

function git(args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync("git", args, { encoding: "utf8", ...options });
}

export interface ConfigReader {
  get(key: string): string | undefined;
  getAll(key: string): string[];
  /** Orca bot name to broker identity, from `[github-access-broker "<bot>"] agent`. */
  botAgents?(): Map<string, string>;
}

/** From `git config --null --get-regexp` output. Later entries win, as they do in git. */
export function parseBotAgents(configOutput: string): Map<string, string> {
  const bots = new Map<string, string>();
  for (const entry of configOutput.split("\0")) {
    const [key = "", value = ""] = entry.split("\n");
    const bot = key.slice(CONFIG_SECTION.length + 1, -".agent".length);
    if (bot && value) bots.set(bot, value);
  }
  return bots;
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
  botAgents() {
    const pattern = `^${CONFIG_SECTION}\\..+\\.agent$`;
    return parseBotAgents(git(["config", "--null", "--get-regexp", pattern]).stdout);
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

// Which Orca bot? ----------------------------------------------------------------------------

/** Runs one read-only `orca` command with `--json` and returns its `result`. */
export type RunOrca = (args: readonly string[]) => unknown;

/** Bot names reach a command line (cmd.exe on Windows), so nothing a shell would interpret. */
const BOT_NAME = /^[\p{L}\p{N}_][\p{L}\p{N} _.-]*$/u;

/** How far up a chain of workers to look for the bot that started it. */
const MAX_DISPATCH_DEPTH = 4;

const BOT_CACHE_MS = 10 * 60 * 1000;

export function orcaRunner(env: NodeJS.ProcessEnv = process.env): RunOrca {
  // Without the caller's identity, Orca lists the workers of every Run, not only the caller's own.
  const { ORCA_AGENT_SESSION_ID: _session, ORCA_TERMINAL_HANDLE: _terminal, ...rest } = env;
  return (args) => {
    const full = [...args, "--json"];
    const cli = env["ORCA_CLI_COMMAND"];
    const [command, commandArgs] = cli?.toLowerCase().endsWith(".exe")
      ? [cli, full]
      : process.platform === "win32"
        ? ["cmd.exe", ["/d", "/s", "/c", "orca", ...full]]
        : [cli || "orca", full];
    const result = spawnSync(command, commandArgs, {
      // Not the repository: Windows would run an `orca` program found in the current directory.
      cwd: homedir(),
      env: rest,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw new Error(`could not run the orca CLI: ${result.error.message}`);
    let output: { ok?: boolean; result?: unknown; error?: { message?: string } };
    try {
      output = JSON.parse(result.stdout) as typeof output;
    } catch {
      throw new Error("the orca CLI gave no readable output");
    }
    if (!output.ok) throw new Error(output.error?.message ?? "the orca command failed");
    return output.result;
  };
}

function botChats(bot: string, run: RunOrca): Set<string> {
  try {
    const { chats } = run(["bot", "chats", "--bot", bot, "--all"]) as { chats: { id: string }[] };
    return new Set(chats.map((chat) => chat.id));
  } catch (error) {
    // A mapping for a bot this machine does not have is not a failure.
    if (/no bot named/i.test((error as Error).message)) return new Set();
    throw error;
  }
}

/** The session that dispatched this one, if it is an orchestration worker. */
function dispatcher(sessionId: string, run: RunOrca): string | undefined {
  const { workers } = run(["orchestration", "worker-list", "--full", "--limit", "100"]) as {
    workers: { taskId?: string; resource?: { endpointIncarnation?: string } | null }[];
  };
  const task = workers.find(
    (worker) => worker.resource?.endpointIncarnation === `structured:${sessionId}`,
  )?.taskId;
  if (!task) return undefined;
  const { dispatch } = run(["orchestration", "dispatch-show", "--task", task]) as {
    dispatch?: { assignee_orca_session_id?: string; creator_orca_session_id?: string };
  };
  return dispatch?.assignee_orca_session_id === sessionId
    ? dispatch.creator_orca_session_id
    : undefined;
}

/**
 * The bot this Orca session belongs to: one of the bot's own chats, or a worker started (directly
 * or through other workers) from one. Orca puts no bot name in the environment, so we ask it.
 */
export function findOrcaBot(
  sessionId: string,
  bots: readonly string[],
  run: RunOrca,
): string | undefined {
  const chats = new Map(
    bots.filter((bot) => BOT_NAME.test(bot)).map((bot) => [bot, botChats(bot, run)]),
  );
  let id: string | undefined = sessionId;
  for (let depth = 0; id && depth <= MAX_DISPATCH_DEPTH; depth++) {
    for (const [bot, ids] of chats) if (ids.has(id)) return bot;
    id = dispatcher(id, run);
  }
  return undefined;
}

export interface BotLookup {
  readonly bot?: string;
  /** Why Orca could not be asked. The default agent is used then. */
  readonly problem?: string;
}

export type FindBot = (sessionId: string, bots: readonly string[]) => BotLookup;

/** `findOrcaBot`, remembering the answer briefly: git may ask several times in one command. */
export function cachedBotFinder(directory: string, run: RunOrca, now = Date.now): FindBot {
  return (sessionId, bots) => {
    // The ID names a file, so take only what an Orca ID looks like.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) return { problem: "odd Orca session ID" };
    const file = join(directory, "bots", `${sessionId}.json`);
    const asked = JSON.stringify([...bots].sort());
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as {
        asked?: string;
        bot?: string;
        at?: number;
      };
      if (saved.asked === asked && now() - (saved.at ?? 0) < BOT_CACHE_MS) {
        return saved.bot ? { bot: saved.bot } : {};
      }
    } catch {
      // No usable cache; ask Orca.
    }
    let bot: string | undefined;
    try {
      bot = findOrcaBot(sessionId, bots, run);
    } catch (error) {
      return { problem: (error as Error).message };
    }
    try {
      mkdirSync(join(directory, "bots"), { recursive: true, mode: 0o700 });
      writeFileSync(file, `${JSON.stringify({ asked, bot, at: now() })}\n`, { mode: 0o600 });
    } catch {
      // The cache only saves time.
    }
    return bot ? { bot } : {};
  };
}

// Who is asking? -----------------------------------------------------------------------------

export type Mode = "auto" | "on" | "off";

export interface Resolution {
  readonly mode: Mode;
  /** `broker`: answer with a token. `own`: fall through. `refuse`: stop git, see `why`. */
  readonly use: "broker" | "own" | "refuse";
  readonly why: string;
  readonly agent?: string;
  /** How the Orca bot mapping went, when one is configured and this is an Orca session. */
  readonly orcaBot?: string;
  /** Set when the bot could not be looked up, so the default agent stands in. */
  readonly warning?: string;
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
 * identity mapped to the session's Orca bot, else the configured default agent.
 *
 * Tradeoff: when Orca cannot be asked, a mapped bot gets the default agent. The token and trailer
 * are then the bot team's, never the person's, but name the wrong bot; a warning says so.
 */
export function resolveSession(
  env: NodeJS.ProcessEnv = process.env,
  config: ConfigReader = gitConfig,
  findBot: FindBot = cachedBotFinder(stateDirectory(env), orcaRunner(env)),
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
  const bots = config.botAgents?.() ?? new Map<string, string>();
  const sessionId = env["ORCA_AGENT_SESSION_ID"];
  const found = !explicit && sessionId && bots.size ? findBot(sessionId, [...bots.keys()]) : null;
  const mapped = found?.bot ? bots.get(found.bot) : undefined;
  const agent = explicit || mapped || config.get(`${CONFIG_SECTION}.agent`);
  const lookup = found && {
    orcaBot: mapped
      ? `${found.bot} (agent ${mapped})`
      : found.problem
        ? `lookup failed, using the default agent: ${found.problem}`
        : "not a mapped bot's session, using the default agent",
    ...(found.problem
      ? { warning: `could not find this session's Orca bot (${found.problem})` }
      : {}),
  };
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
  return { mode, use: "broker", why: reason, agent, ...lookup };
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
  if (session.warning) say(`${session.warning}; using agent ${session.agent}`);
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
    ...(session.orcaBot ? [`orca bot: ${session.orcaBot}`] : []),
    `session cached: ${session.agent ? (cached ? "yes" : "no") : "n/a"}`,
    `github.com credentials: ${credentials}`,
    `commit author: ${author ?? "not set"}`,
  ].join("\n")}\n`;
}

/** `owner/name` of a github.com remote URL. The URL itself may hold a secret, so never print it. */
export function githubRepository(url: string): string | undefined {
  const match =
    /^(?:https:\/\/(?:[^/@]*@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(
      url.trim(),
    );
  return match?.[1];
}

/** The repository `git push` would go to from here. */
function currentRepository(): string | undefined {
  const read = (args: string[]) => git(args).stdout.trim();
  const branch = read(["branch", "--show-current"]);
  const remote =
    (branch && gitConfig.get(`branch.${branch}.pushRemote`)) ||
    gitConfig.get("remote.pushDefault") ||
    (branch && gitConfig.get(`branch.${branch}.remote`)) ||
    "origin";
  return githubRepository(read(["remote", "get-url", "--push", remote]));
}

/**
 * Ask the broker for a token for just this repository. It applies the same rules as a real push
 * (agent active, repository allowed, App installed), and the token never leaves Executor. It
 * costs one audit row.
 */
export function checkAccess(agent: string, repository: string, run: RunTool): string {
  const input = { agent, repositories: [repository], caller_note: "git credential helper check" };
  const granted = run("mint_installation_token", input, ["permissions"]) as {
    permissions: Record<string, string>;
  };
  const permissions = Object.entries(granted.permissions)
    .map(([name, level]) => `${name}:${level}`)
    .join(", ");
  return `broker reachable; agent ${agent} may reach ${repository} (${permissions})`;
}

function check(session: Resolution): number {
  // A person can check too: it then tests the agent configured for this directory.
  const agent = session.agent ?? gitConfig.get(`${CONFIG_SECTION}.agent`);
  const repository = currentRepository();
  try {
    if (session.use === "refuse") throw new Error(session.why);
    if (!agent) throw new Error(`no agent is named: set git config ${CONFIG_SECTION}.agent`);
    if (!repository) throw new Error("no github.com push remote in this directory");
    const result = checkAccess(agent, repository, executorRunner(readConfig(agent)));
    process.stdout.write(`check: ${result}\n`);
    return 0;
  } catch (error) {
    const target = agent && repository ? ` (agent ${agent}, ${repository})` : "";
    process.stdout.write(`check: failed${target}: ${(error as Error).message}\n`);
    return 1;
  }
}

function status(args: readonly string[]): number {
  const session = resolveSession();
  const cached = session.agent
    ? session.use === "broker" && fileStore(stateDirectory()).read(session.agent) !== undefined
    : false;
  const ident = git(["var", "GIT_AUTHOR_IDENT"]);
  const author = ident.status === 0 ? ident.stdout.replace(/ \d+ [+-]\d{4}\s*$/, "") : undefined;
  process.stdout.write(statusReport(session, readHelpers(), cached, author));
  return args.includes("--check") ? check(session) : 0;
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

/** Write git-hook.sh under every hook name. `scope` tells it what to run after itself. */
function writeHooks(directory: string, scope: "global" | "local"): void {
  const script = readFileSync(join(thisFile(), "..", "git-hook.sh"), "utf8")
    .replace(/\r\n/g, "\n")
    .replace("'@HELPER@'", () => shellQuote(thisFile().replace(/\\/g, "/")))
    .replace("'@SCOPE@'", () => shellQuote(scope));
  mkdirSync(directory, { recursive: true });
  for (const name of HOOK_NAMES) {
    writeFileSync(join(directory, name), script);
    chmodSync(join(directory, name), 0o755);
  }
}

function isBrokerHooks(directory: string): boolean {
  try {
    return readFileSync(join(directory, "commit-msg"), "utf8").includes("GitHub Access Broker's");
  } catch {
    return false;
  }
}

function setupHooks(args: readonly string[]): number {
  const local = args.includes("--local");
  const scope = local ? "local" : "global";
  const options = local ? { env: plainEnvironment() } : { cwd: homedir(), env: plainEnvironment() };
  const read = (args: string[]) => git(args, options).stdout.trim();

  let directory = resolve(argValue(args, "--dir") ?? join(stateDirectory(), "hooks"));
  let top = homedir();
  if (local) {
    if (args.includes("--dir")) {
      say("--local keeps its hooks inside the repository; leave out --dir.");
      return 2;
    }
    const common = read(["rev-parse", "--git-common-dir"]);
    if (!common) {
      say("setup-hooks --local must run inside a repository.");
      return 1;
    }
    directory = resolve(common, "github-access-broker-hooks");
    // git reads a relative hooks path from the top of the working tree.
    top = read(["rev-parse", "--show-toplevel"]) || process.cwd();
  }
  directory = directory.replace(/\\/g, "/");

  const current = read(["config", `--${scope}`, "--path", "--get", "core.hooksPath"]);
  const replacing = current !== "" && resolve(top, current) !== resolve(directory);
  if (replacing && !args.includes("--force")) {
    const flags = local ? "--local --force" : "--force";
    say(
      `core.hooksPath is already ${current}. Run setup-hooks ${flags} to replace it; its hooks will still be run.`,
    );
    return 1;
  }
  writeHooks(directory, scope);

  const previousKey = `${CONFIG_SECTION}.${local ? "localPreviousHooksPath" : "previousHooksPath"}`;
  const set = (key: string, value: string) =>
    git(["config", `--${scope}`, key, value], options).status === 0;
  // A fresh local install must not chain a path recorded by an earlier one.
  if (local && current === "") git(["config", "--local", "--unset-all", previousKey], options);
  // Chaining another copy of our own hooks would loop.
  const keep = replacing && !isBrokerHooks(resolve(top, current));
  if ((keep && !set(previousKey, current)) || !set("core.hooksPath", directory)) {
    say(`could not write the ${scope} git config.`);
    return 1;
  }
  const previous = local ? read(["config", "--local", "--get", previousKey]) : "";
  const undo = previous
    ? `git config --local core.hooksPath ${shellQuote(previous)}`
    : `git config --${scope} --unset core.hooksPath`;
  process.stdout.write(
    `Installed hooks in ${directory} and set the ${local ? "repository's" : "global"} core.hooksPath.\nUndo with: ${undo}\n`,
  );
  return 0;
}

/** Add `Agent: <identity>` to an agent session's commit message, unless it already has one. */
function trailer(file: string | undefined): number {
  if (!file) return 2;
  const session = resolveSession();
  if (session.use !== "broker") return 0;
  if (session.warning) say(`${session.warning}; using agent ${session.agent}`);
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
  if (command === "status") return status(rest);
  if (command === "setup-hooks") return setupHooks(rest);
  if (command === "trailer") return trailer(rest[0]);
  process.stderr.write(
    "Usage: git-credential-github-access-broker get | setup --agent <name> | mode [on|off|auto] [--global] | status [--check] | setup-hooks [--local | --dir <dir>] [--force]\n",
  );
  return 2;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
