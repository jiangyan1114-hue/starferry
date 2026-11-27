-- Redemption codes + per-account balance / no-rate-limit / admin flags. Run once:
-- npx wrangler@3 d1 execute relay-auth-db --remote --file=migrations/005_redeem_codes.sql
-- Make an account admin:  UPDATE users SET is_admin = 1 WHERE username = '<你的用户名>';
ALTER TABLE users ADD COLUMN credit_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN unlimited_rpm INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS redeem_codes (
  code TEXT PRIMARY KEY,
  tokens INTEGER NOT NULL DEFAULT 0,
  unlimited_rpm INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER NOT NULL DEFAULT 10,
  uses INTEGER NOT NULL DEFAULT 0,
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
