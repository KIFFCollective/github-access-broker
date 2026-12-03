-- A git session remembers the scope prepare_git_session minted for, so refresh_git_session can
-- mint a fresh token for the same scope without the agent repeating its arguments. No token is
-- stored. Each refresh re-checks the identity, its allowed repositories and the installation.
CREATE TABLE git_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  agent_name TEXT NOT NULL,
  requested_repositories TEXT, -- JSON array as first requested, NULL for the identity default
  requested_permissions TEXT, -- JSON object as first requested, NULL for the identity default
  installation_id INTEGER, -- override as first requested, NULL for the identity default
  as_bot_identity INTEGER NOT NULL CHECK (as_bot_identity IN (0, 1)),
  created_at INTEGER NOT NULL,
  last_refreshed_at INTEGER NOT NULL,
  refresh_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX git_sessions_by_agent ON git_sessions (agent_name);
