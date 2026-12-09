CREATE TABLE IF NOT EXISTS coin_discovery_events (
  mint TEXT PRIMARY KEY,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  source TEXT NOT NULL,
  profile_json TEXT NOT NULL,
  last_report_at TEXT,
  last_verdict TEXT,
  last_evidence_json TEXT,
  telegram_last_sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_coin_discovery_last_seen ON coin_discovery_events(last_seen_at DESC);
CREATE TABLE IF NOT EXISTS coin_evidence_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mint TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  verdict TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  source_status_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coin_evidence_mint_observed ON coin_evidence_snapshots(mint, observed_at DESC);
