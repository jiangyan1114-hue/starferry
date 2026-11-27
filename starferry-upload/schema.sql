CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  account TEXT NOT NULL,
  pwd_hash TEXT NOT NULL,
  pwd_salt TEXT NOT NULL,
  created_at TEXT NOT NULL,
  daily_tokens INTEGER,         -- per-account daily token limit; NULL = default (see migrations/002)
  credit_tokens INTEGER NOT NULL DEFAULT 0,  -- redeemed balance, used after the daily free quota (migrations/005)
  unlimited_rpm INTEGER NOT NULL DEFAULT 0,  -- 1 = no per-key requests-per-minute limit
  is_admin INTEGER NOT NULL DEFAULT 0,       -- can create redemption codes
  balance_micros INTEGER NOT NULL DEFAULT 0  -- USD balance in micro-dollars; every call is charged from it (migrations/006)
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_micros INTEGER NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at);

CREATE TABLE IF NOT EXISTS redeem_codes (
  code TEXT PRIMARY KEY,
  tokens INTEGER NOT NULL DEFAULT 0,
  unlimited_rpm INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER NOT NULL DEFAULT 10,
  uses INTEGER NOT NULL DEFAULT 0,
  amount_micros INTEGER NOT NULL DEFAULT 0,  -- USD added per redemption
  note TEXT,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
);

CREATE TABLE IF NOT EXISTS redemptions (
  code TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (code, user_id)
);

-- Every identifier a user can sign in with (lowercased username, full phone, bare phone, email)
CREATE TABLE IF NOT EXISTS identifiers (
  ident TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
);


CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- One pending verification code per (scope, target). Only a hash of the code is stored.
CREATE TABLE IF NOT EXISTS codes (
  scope TEXT NOT NULL,
  target TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, target)
);

-- Every code actually sent, for per-IP and daily caps (SMS / WhatsApp cost money).
CREATE TABLE IF NOT EXISTS send_log (
  ts INTEGER NOT NULL,
  ip TEXT NOT NULL,
  channel TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_send_log_ts ON send_log(ts);
CREATE INDEX IF NOT EXISTS idx_send_log_ip ON send_log(ip, ts);


-- Third-party sign-in identities (Google). See lib/google.js and migrations/004.
CREATE TABLE IF NOT EXISTS oauth_accounts (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);

-- Relay API keys (sk-relay-...). Only a SHA-256 hash is stored; the full key is shown once at creation.
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);

-- One row per gateway / playground call. cost is micro-dollars (NULL = model has no price configured).
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  key_id INTEGER,
  source TEXT NOT NULL,
  model TEXT NOT NULL,      -- name the caller used / saw (a relay alias such as relay-chat)
  upstream TEXT,            -- real upstream model that served it (owner only); see migrations/001
  provider TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost INTEGER,
  status INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_usage_user_ts ON usage(user_id, ts);
CREATE INDEX IF NOT EXISTS idx_usage_key_ts ON usage(key_id, ts);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts);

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
