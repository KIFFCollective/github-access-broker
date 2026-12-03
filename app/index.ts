/**
 * GitHub Access Broker: an Executor app that gives AI agents short-lived GitHub App
 * installation tokens and a defined commit identity. The App private key stays in Executor.
 *
 * Skills in skills/ are discovered automatically because `skills` is not set here.
 */

import { defineApp, router } from "apps";
import {
  delete_agent_identity,
  get_agent_identity,
  health_check,
  list_agent_identities,
  list_mint_audit,
  mint_installation_token,
  prepare_git_session,
  refresh_git_session,
  requirements,
  upsert_agent_identity,
} from "./tools.js";

export default defineApp(requirements, {
  tools: router(
    {
      prepare_git_session,
      refresh_git_session,
      mint_installation_token,
      get_agent_identity,
      list_agent_identities,
      upsert_agent_identity,
      delete_agent_identity,
      health_check,
      list_mint_audit,
    },
    {
      title: "GitHub Access Broker",
      description:
        "Short-lived GitHub App tokens and commit identity for AI agents. Call prepare_git_session first, then refresh_git_session with its session_id when the token expires.",
    },
  ),
});
