-- Opaque confirmation intents for Telegram management. The raw token is not stored.
-- Existing watch, observation, alert and query rows are not rewritten.
-- execution_deadline is set once, at claim, to the database clock plus 15 minutes.
-- A later write or provider admission may proceed only while that claimed intent is
-- still strictly before the deadline at database execution time. The exact deadline rejects.
-- management_clock stays empty in production so statements use SQLite UTC now.
-- Tests may store one internal row. No RPC writes that clock.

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
  execution_deadline TEXT,
  finished_at TEXT,
  outcome TEXT
);

CREATE INDEX IF NOT EXISTS telegram_management_intents_pending
  ON telegram_management_intents (status, expires_at);

CREATE TABLE IF NOT EXISTS management_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  now TEXT NOT NULL
);
