/**
 * The MCP tool surface (docs/SPEC.md section 8). Each tool validates its input with an Executor
 * schema and hands off to services/broker.ts; no business logic lives here.
 *
 * Effects: queries only read (identities, audit, GitHub checks). Mutations write audit rows or
 * identities. `annotations` repeats this for MCP clients; it is advisory and does not configure
 * approvals, which are declared explicitly with `approval`.
 */

import {
  array,
  boolean,
  json,
  mutation,
  number,
  object,
  query,
  record,
  string,
  type MutationContext,
  type QueryContext,
} from "apps";
import { always, never } from "apps/operations/approval";
import { icons } from "./icons.js";
import { githubApp, toAppCredentials } from "./provider.js";
import {
  deleteAgentIdentity,
  getAgentIdentity,
  healthCheck,
  listAgentIdentities,
  mintInstallationToken,
  prepareGitSession,
  refreshGitSession,
  upsertAgentIdentity,
} from "./services/broker.js";
import { listAudit } from "./services/audit.js";
import { BrokerError } from "./services/errors.js";
import type { Runtime } from "./services/github.js";

export const requirements = { app: { accounts: { githubApp } }, icons };

type Query = QueryContext<typeof requirements>;
type Mutation = MutationContext<typeof requirements>;

/**
 * Approval for minting tools. `never()` lets agents mint without a human prompt; change it to
 * `always()` in sensitive organizations so every mint waits for approval.
 */
const MINT_APPROVAL = never();

function runtime(ctx: Query | Mutation): Runtime {
  return {
    fetch: (input, init) => ctx.fetch(input, init),
    signal: ctx.signal,
    now: () => Date.now(),
  };
}

function credentials(ctx: Query | Mutation) {
  return toAppCredentials(ctx.app.accounts.githubApp);
}

// Shared schemas -------------------------------------------------------------------------------

const permissionsSchema = record(string());

const installationSchema = object({
  id: number(),
  account: string(),
  account_type: string(),
  repository_selection: string(),
  suspended: boolean(),
});

const identitySchema = object({
  name: string(),
  display_name: string(),
  tier: string(),
  github_app_account_id: string(),
  installation_id: number().optional(),
  bot_login: string().optional(),
  bot_user_id: number().optional(),
  author_name: string().optional(),
  author_email: string().optional(),
  committer_name: string().optional(),
  committer_email: string().optional(),
  default_permissions: permissionsSchema.optional(),
  allowed_repositories: array(string()).optional(),
  metadata: json(),
  active: boolean(),
  created_at: string(),
  updated_at: string(),
});

const mintInputFields = {
  repositories: array(string()).optional(),
  permissions: permissionsSchema.optional(),
  installation_id: number().optional(),
  caller_note: string().optional(),
};

const sessionOutputSchema = object({
  session_id: string(),
  token: string(),
  expires_at: string(),
  permissions: permissionsSchema,
  repositories: array(string()),
  repository_selection: string(),
  installation: installationSchema,
  identity: object({
    agent: string(),
    display_name: string(),
    tier: string(),
    author_name: string(),
    author_email: string(),
    committer_name: string(),
    committer_email: string(),
    bot_login: string(),
    identity_source: string(),
    suggested_trailer: string(),
    attribution_note: string(),
  }),
  git_env: record(string()),
  credential_helper_snippet: string(),
  usage_notes: array(string()),
});

// Tools ----------------------------------------------------------------------------------------

export const prepare_git_session = mutation(
  {
    title: "Prepare a git session",
    description: [
      "Main entrypoint. Mint a short-lived (at most 1 hour) GitHub App installation token for a logical agent and return everything needed to commit and push over HTTPS: token, expiry, commit identity, a git_env block to export, and usage notes.",
      'Inputs: agent (required, a configured agent name); repositories (optional, \'owner/name\' list; narrows the token and must be within the agent\'s allowed_repositories); permissions (optional, e.g. {"contents":"write"}; default contents:write, pull_requests:write, metadata:read); installation_id (optional override); as_bot_identity (default true: author/committer are the App bot); caller_note (optional free text recorded in the audit log).',
      "Export every git_env entry, then use normal git and gh commands against https://github.com/<owner>/<repo>.git. Never write the token to disk. Keep session_id: when the token expires (git reports 'Authentication failed') or an operator fixes access, call refresh_git_session with it for a fresh token and git_env.",
      "Attribution: commits are attributed to the GitHub App's [bot] account. The agent name is not a separate GitHub user, and git-pushed commits are not Verified.",
    ].join(" "),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    approval: MINT_APPROVAL,
    input: object({
      agent: string({ minLength: 1 }),
      ...mintInputFields,
      as_bot_identity: boolean().default(true),
    }),
    output: sessionOutputSchema,
  },
  async (ctx: Mutation, input) =>
    prepareGitSession(credentials(ctx), runtime(ctx), ctx.sql, {
      agent: input.agent,
      repositories: input.repositories,
      permissions: input.permissions,
      installationId: input.installation_id,
      callerNote: input.caller_note,
      asBotIdentity: input.as_bot_identity,
    }),
);

export const refresh_git_session = mutation(
  {
    title: "Refresh a git session",
    description: [
      "Get a fresh token for an existing git session when the previous one expired (tokens last at most 1 hour and cannot be extended) or after an operator changed the agent's access.",
      "Pass the session_id returned by prepare_git_session. The same agent, repositories, permissions and identity choice are used again, and the agent's current settings are re-checked. Returns the same package as prepare_git_session; export the new git_env and carry on.",
      "Sessions can be refreshed for 7 days after prepare_git_session; after that, call prepare_git_session again.",
    ].join(" "),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    approval: MINT_APPROVAL,
    input: object({
      session_id: string({ minLength: 1 }),
      caller_note: string().optional(),
    }),
    output: sessionOutputSchema,
  },
  async (ctx: Mutation, input) =>
    refreshGitSession(credentials(ctx), runtime(ctx), ctx.sql, {
      sessionId: input.session_id,
      callerNote: input.caller_note,
    }),
);

export const mint_installation_token = mutation(
  {
    title: "Mint an installation token",
    description:
      "Low-level: mint a short-lived GitHub App installation token without the session package. agent is optional; when given, the agent's allowed_repositories, default permissions and installation apply and its identity metadata is returned. Same scoping inputs as prepare_git_session. Prefer prepare_git_session for committing and pushing.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    approval: MINT_APPROVAL,
    input: object({
      agent: string({ minLength: 1 }).optional(),
      ...mintInputFields,
    }),
    output: object({
      token: string(),
      expires_at: string(),
      permissions: permissionsSchema,
      repositories: array(string()),
      repository_selection: string(),
      installation: installationSchema,
      identity: identitySchema.optional(),
      warnings: array(string()),
    }),
  },
  async (ctx: Mutation, input) =>
    mintInstallationToken(credentials(ctx), runtime(ctx), ctx.sql, {
      agent: input.agent,
      repositories: input.repositories,
      permissions: input.permissions,
      installationId: input.installation_id,
      callerNote: input.caller_note,
    }),
);

export const get_agent_identity = query(
  {
    title: "Get an agent identity",
    description: "Read one logical agent identity by name. Contains no secrets.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    input: object({ agent: string({ minLength: 1 }) }),
    output: identitySchema,
  },
  async (ctx: Query, input) => getAgentIdentity(ctx.sql, input.agent),
);

export const list_agent_identities = query(
  {
    title: "List agent identities",
    description:
      "List every configured logical agent identity, active or not. Contains no secrets.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    input: object({}),
    output: object({ identities: array(identitySchema) }),
  },
  async (ctx: Query) => listAgentIdentities(ctx.sql),
);

export const upsert_agent_identity = mutation(
  {
    title: "Create or update an agent identity",
    description: [
      "Admin: create or update a logical agent identity by name (idempotent). Requires approval on every call.",
      "Omitted fields keep their stored values; an empty string, empty list, empty object or installation_id 0 clears a field.",
      "The identity is bound to the currently linked GitHub App account. The App bot's login and user ID are looked up and cached; the installation is checked and filled in automatically when the App has exactly one.",
      "allowed_repositories ('owner/name') is enforced on every mint. Custom author/committer values apply only when callers pass as_bot_identity: false and are unverified labels.",
      "metadata.trailer_email, when set, is added to the suggested 'Agent:' commit trailer.",
    ].join(" "),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    approval: always(),
    input: object({
      name: string({ minLength: 1 }),
      display_name: string().optional(),
      installation_id: number().optional(),
      author_name: string().optional(),
      author_email: string().optional(),
      committer_name: string().optional(),
      committer_email: string().optional(),
      default_permissions: permissionsSchema.optional(),
      allowed_repositories: array(string()).optional(),
      metadata: record(json()).optional(),
      active: boolean().optional(),
    }),
    output: object({ identity: identitySchema, created: boolean(), warnings: array(string()) }),
  },
  async (ctx: Mutation, input) =>
    upsertAgentIdentity(credentials(ctx), runtime(ctx), ctx.sql, {
      name: input.name,
      displayName: input.display_name,
      installationId: input.installation_id,
      authorName: input.author_name,
      authorEmail: input.author_email,
      committerName: input.committer_name,
      committerEmail: input.committer_email,
      defaultPermissions: input.default_permissions,
      allowedRepositories: input.allowed_repositories,
      metadata: input.metadata,
      active: input.active,
    }),
);

export const delete_agent_identity = mutation(
  {
    title: "Delete an agent identity",
    description:
      "Admin: permanently delete a logical agent identity and its git sessions. Requires approval on every call. Tokens already minted keep working until they expire (at most 1 hour). Audit rows are kept. To pause an agent instead, set active: false with upsert_agent_identity.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    approval: always(),
    input: object({ agent: string({ minLength: 1 }) }),
    output: object({ deleted: string(), sessions_deleted: number() }),
  },
  async (ctx: Mutation, input) => deleteAgentIdentity(ctx.sql, input.agent),
);

export const health_check = query(
  {
    title: "Health check",
    description:
      "Check that the linked GitHub App authenticates, list its installations, and prove it can mint for every installation that active identities use (each check mints a metadata:read token and revokes it immediately; no token is returned). Also reports identities that need to be saved again.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    input: object({}),
    output: object({
      ok: boolean(),
      app: object({
        id: number(),
        slug: string(),
        name: string(),
        owner: string().optional(),
        bot_login: string(),
      }).optional(),
      installations: array(installationSchema),
      mint_checks: array(
        object({ installation_id: number(), can_mint: boolean(), problem: string().optional() }),
      ),
      identities: array(object({ name: string(), active: boolean(), issues: array(string()) })),
      problems: array(string()),
    }),
  },
  async (ctx: Query) => healthCheck(credentials(ctx), runtime(ctx), ctx.sql),
);

export const list_mint_audit = query(
  {
    title: "List mint audit",
    description:
      "Admin: read recent mint attempts (newest first) with agent, requested and granted scope, outcome and expiry. Token values are never stored.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    input: object({
      agent: string().optional(),
      status: string().optional(),
      limit: number().default(50),
    }),
    output: object({ entries: array(json()) }),
  },
  async (ctx: Query, input) => {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200) {
      throw new BrokerError("invalid_input", "limit must be a whole number from 1 to 200.");
    }
    const entries = listAudit(ctx.sql, {
      agent: input.agent,
      status: input.status,
      limit: input.limit,
    });
    return { entries: JSON.parse(JSON.stringify(entries)) };
  },
);
