-- Google sign-in identities. Run once:
-- npx wrangler@3 d1 execute relay-auth-db --remote --file=migrations/004_oauth_accounts.sql
CREATE TABLE IF NOT EXISTS oauth_accounts (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);
