-- Preserve authenticated Helius SWAP events even when the optional wallet curator has no ACTIVE entries.
CREATE TABLE IF NOT EXISTS coin_raw_webhook_events (
  signature TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  slot INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  raw_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coin_raw_webhook_block_time
  ON coin_raw_webhook_events(block_time DESC);
CREATE TABLE IF NOT EXISTS coin_raw_webhook_mints (
  signature TEXT NOT NULL,
  mint TEXT NOT NULL,
  PRIMARY KEY(signature, mint)
);
CREATE INDEX IF NOT EXISTS idx_coin_raw_webhook_mint_signature
  ON coin_raw_webhook_mints(mint, signature);
