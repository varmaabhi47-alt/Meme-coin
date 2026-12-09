CREATE TABLE IF NOT EXISTS coin_provider_state (
  provider TEXT PRIMARY KEY,
  cooldown_until TEXT,
  last_status TEXT NOT NULL,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coin_provider_state_cooldown
  ON coin_provider_state(cooldown_until);
