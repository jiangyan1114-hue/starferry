-- Passkeys (fingerprint / face sign-in). Run once:
-- npx wrangler@3 d1 execute relay-auth-db --remote --file=migrations/007_passkeys.sql
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,                 -- credential id (base64url)
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,            -- JWK JSON
  alg INTEGER NOT NULL,                -- -7 ES256 / -257 RS256
  sign_count INTEGER NOT NULL DEFAULT 0,
  name TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id);

-- One-time challenges for passkey registration / sign-in (valid 5 minutes).
CREATE TABLE IF NOT EXISTS passkey_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  purpose TEXT NOT NULL,               -- 'register' | 'login'
  user_id INTEGER,                     -- set when adding a passkey to a signed-in account
  username TEXT,                       -- set when signing up with a passkey
  expires_at INTEGER NOT NULL
);
