-- otto/mamoru#519: Mamoru's own daily price history, the one place the Portfolio's benchmarks ("vs. idle ETH", "vs. idle
-- BTC", "vs. mix") read a price. Additive only; the coordinator numbers it and applies it before the Worker that reads it.
--
-- One row per asset and UTC day. `usd` is the asset's USD close of that day (the price at 00:00 UTC of the next day);
-- today's row is the latest price, rewritten by the app Worker's cron until the day ends. Every account reads these rows;
-- no account ever fetches a price of its own. Written only by apps/mamoru-app/src/api/prices/store.ts (DefiLlama coins
-- API, free, no key). USDC is not stored: it is 1.
CREATE TABLE price_daily (
  asset TEXT NOT NULL,            -- 'ETH', 'BTC'
  day TEXT NOT NULL,              -- 'YYYY-MM-DD', UTC
  usd REAL NOT NULL CHECK (usd > 0),
  source TEXT NOT NULL,           -- 'llama:chart' (a closed day) or 'llama:current' (today, latest)
  updated_at TEXT NOT NULL,
  PRIMARY KEY (asset, day)
) WITHOUT ROWID;
