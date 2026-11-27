-- One-off for databases created before the upstream column existed (run once):
-- npx wrangler@3 d1 execute relay-auth-db --remote --file=migrations/001_usage_upstream.sql
ALTER TABLE usage ADD COLUMN upstream TEXT;
UPDATE usage SET upstream = model WHERE upstream IS NULL;
