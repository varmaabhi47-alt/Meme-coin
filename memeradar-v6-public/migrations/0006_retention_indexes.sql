-- Global time indexes keep 30-day retention deletes bounded as the history tables grow.
CREATE INDEX IF NOT EXISTS idx_coin_evidence_observed
  ON coin_evidence_snapshots(observed_at);
CREATE INDEX IF NOT EXISTS idx_coin_market_observed
  ON coin_market_snapshots(observed_at);
CREATE INDEX IF NOT EXISTS idx_coin_launch_observed
  ON coin_launch_events(observed_at);
CREATE INDEX IF NOT EXISTS idx_coin_trade_block_time
  ON coin_trade_events(block_time);
