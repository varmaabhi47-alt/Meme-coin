-- Query indexes for fair scheduling and bounded dashboard/history reads.
CREATE INDEX IF NOT EXISTS idx_coin_discovery_due
  ON coin_discovery_events(last_report_at ASC, first_seen_at ASC, mint ASC);

CREATE INDEX IF NOT EXISTS idx_coin_market_mint_id
  ON coin_market_snapshots(mint, id DESC);

CREATE INDEX IF NOT EXISTS idx_coin_trade_mint_block
  ON coin_trade_events(mint, block_time DESC);
