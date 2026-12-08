CREATE TABLE IF NOT EXISTS coin_launch_events (
  signature TEXT NOT NULL,
  mint TEXT NOT NULL,
  event_type TEXT NOT NULL,
  source TEXT,
  slot INTEGER,
  observed_at TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  PRIMARY KEY(signature,mint,event_type)
);
CREATE INDEX IF NOT EXISTS idx_coin_launch_mint_observed ON coin_launch_events(mint,observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_coin_launch_observed ON coin_launch_events(observed_at DESC);
