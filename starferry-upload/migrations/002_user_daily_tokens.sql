-- Per-account daily token limit (NULL = use USER_DAILY_TOKENS / default). Run once:
-- npx wrangler@3 d1 execute relay-auth-db --remote --file=migrations/002_user_daily_tokens.sql
-- Set one account:  UPDATE users SET daily_tokens = 20000000 WHERE username = '<用户名>';
ALTER TABLE users ADD COLUMN daily_tokens INTEGER;
