-- Opaque confirmation intents for Telegram management. The raw token is not stored.
-- Existing watch, observation, alert and query rows are not rewritten.

CREATE TABLE IF NOT EXISTS telegram_management_intents (
  token_digest TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  argument_digest TEXT NOT NULL,
  payload TEXT NOT NULL,
  store_id TEXT NOT NULL,
  expected_product_id TEXT,
  expected_revision INTEGER,
  expected_consent_epoch INTEGER,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  finished_at TEXT,
  outcome TEXT
);

CREATE INDEX IF NOT EXISTS telegram_management_intents_pending
  ON telegram_management_intents (status, expires_at);
