CREATE TABLE IF NOT EXISTS coin_trade_events (
  mint TEXT NOT NULL,
  signature TEXT NOT NULL,
  wallet TEXT NOT NULL,
  side TEXT NOT NULL,
  token_amount REAL NOT NULL,
  sol_amount REAL NOT NULL,
  slot INTEGER,
  block_time INTEGER,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY(mint,signature,wallet)
);
CREATE INDEX IF NOT EXISTS idx_coin_trade_mint_slot ON coin_trade_events(mint,slot DESC);
CREATE INDEX IF NOT EXISTS idx_coin_trade_wallet_mint ON coin_trade_events(wallet,mint,block_time DESC);
CREATE TABLE IF NOT EXISTS coin_market_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mint TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  pair_address TEXT NOT NULL,
  liquidity_usd REAL,
  volume_5m_usd REAL,
  volume_1h_usd REAL,
  price_usd REAL,
  slot INTEGER
);
CREATE INDEX IF NOT EXISTS idx_coin_market_mint_observed ON coin_market_snapshots(mint,observed_at DESC);
