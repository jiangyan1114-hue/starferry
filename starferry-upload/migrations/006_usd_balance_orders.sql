-- USD balance (micro-dollars), dollar-valued redemption codes, and top-up orders. Run once:
-- npx wrangler@3 d1 execute relay-auth-db --remote --file=migrations/006_usd_balance_orders.sql
ALTER TABLE users ADD COLUMN balance_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE redeem_codes ADD COLUMN amount_micros INTEGER NOT NULL DEFAULT 0;
-- Codes made before this change added tokens; value them at the input price ($0.30 / 1M tokens).
UPDATE redeem_codes SET amount_micros = tokens * 3 / 10 WHERE amount_micros = 0 AND tokens > 0;
UPDATE users SET balance_micros = credit_tokens * 3 / 10 WHERE credit_tokens > 0;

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
