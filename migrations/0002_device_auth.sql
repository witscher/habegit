-- Device authorization (RFC 8628 style): agents request a code, the user approves it in the browser
-- (behind Cloudflare Access), the agent polls and receives a personal access token.
CREATE TABLE device_auth (
  id TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL UNIQUE,
  client_name TEXT NOT NULL,
  hostname TEXT,
  scope TEXT NOT NULL DEFAULT 'write' CHECK (scope IN ('read','write','admin')),
  requester_ip TEXT,
  requester_location TEXT,
  user_agent TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  approved_scope TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_poll_at INTEGER
);
CREATE INDEX device_auth_expires ON device_auth(expires_at);

-- where a token came from (manual, device login …), shown in the token list
ALTER TABLE tokens ADD COLUMN source TEXT;
