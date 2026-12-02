-- Logical agents. A logical agent is a name with commit-identity metadata; it is not a GitHub
-- user. In v1 every agent is tier 'app_bot': it acts as the linked GitHub App's bot.
CREATE TABLE agent_identities (
  name TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'app_bot' CHECK (tier = 'app_bot'),
  -- Executor account ID of the GitHub App account linked when the identity was saved.
  github_app_account_id TEXT NOT NULL,
  installation_id INTEGER,
  -- Cached from GitHub when the identity is saved: the App bot's login and numeric user ID.
  bot_login TEXT,
  bot_user_id INTEGER,
  -- Custom commit identity. NULL means "use the App bot identity".
  author_name TEXT,
  author_email TEXT,
  committer_name TEXT,
  committer_email TEXT,
  default_permissions TEXT, -- JSON object, NULL for the broker default
  allowed_repositories TEXT, -- JSON array of "owner/name", NULL for no restriction
  metadata TEXT NOT NULL DEFAULT '{}', -- JSON object
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One row per mint attempt. Token values are never stored.
CREATE TABLE mint_audit (
  id TEXT PRIMARY KEY NOT NULL,
  tool TEXT NOT NULL,
  agent_name TEXT,
  installation_id INTEGER,
  requested_repositories TEXT, -- JSON array as the caller sent it
  requested_permissions TEXT, -- JSON object as the caller sent it
  granted_repositories TEXT, -- JSON array GitHub returned
  granted_permissions TEXT, -- JSON object GitHub returned
  status TEXT NOT NULL CHECK (status IN ('pending', 'success', 'failure')),
  error_code TEXT,
  error_message TEXT,
  expires_at TEXT,
  caller_info TEXT, -- JSON object
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE INDEX mint_audit_by_time ON mint_audit (created_at);
CREATE INDEX mint_audit_by_agent ON mint_audit (agent_name, created_at);
