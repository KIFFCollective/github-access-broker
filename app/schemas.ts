/**
 * Output schemas shared by the tools and the admin page. This file imports only schema builders
 * from "apps", so the browser bundle can use it.
 */

import { array, boolean, json, number, object, record, string } from "apps";

export const permissionsSchema = record(string());

export const installationSchema = object({
  id: number(),
  account: string(),
  account_type: string(),
  repository_selection: string(),
  suspended: boolean(),
});

export const identitySchema = object({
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

export const sessionOutputSchema = object({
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

export const healthSchema = object({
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
});

export const upsertOutputSchema = object({
  identity: identitySchema,
  created: boolean(),
  warnings: array(string()),
});

export const deleteOutputSchema = object({ deleted: string(), sessions_deleted: number() });

export const identityListSchema = object({ identities: array(identitySchema) });

export const auditListSchema = object({ entries: array(json()) });
