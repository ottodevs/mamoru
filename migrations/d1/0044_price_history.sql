-- otto/mamoru#519: Mamoru's own daily price history, the one place the Portfolio's benchmarks ("vs. idle ETH", "vs. idle
-- BTC", "vs. mix") read a price. Additive only; the coordinator numbers it and applies it before the Worker that reads it.
--
-- price_daily: one row per asset and UTC day. A closed day's row ('llama:chart') is the asset's USD close of that day
-- (the price at 00:00 UTC of the next day); a live quote ('llama:current') sits on the UTC day of its own timestamp and
-- never replaces a close, only an older live quote (price_at). Every account reads these rows; no account ever fetches a
-- price of its own. Written only by apps/mamoru-app/src/api/prices/store.ts (DefiLlama coins API, free, no key). USDC
-- is not stored: it is 1.
CREATE TABLE price_daily (
  asset TEXT NOT NULL,            -- 'ETH', 'BTC', 'MON'
  day TEXT NOT NULL,              -- 'YYYY-MM-DD', UTC
  usd REAL NOT NULL CHECK (usd > 0),
  source TEXT NOT NULL CHECK (source IN ('llama:chart', 'llama:current')),
  price_at INTEGER NOT NULL,      -- unix s of the price point (the close's 00:00 point, or the quote's own timestamp)
  updated_at TEXT NOT NULL,
  PRIMARY KEY (asset, day)
) WITHOUT ROWID;

-- When each part of the store's refresh last succeeded: id 'chart', and 'quote:<asset>' per asset. The cron waits an
-- hour after a success, and retries at the next tick after a failure.
CREATE TABLE price_refresh (
  id TEXT PRIMARY KEY,
  ok_at TEXT NOT NULL
) WITHOUT ROWID;

-- Closed days a chart answer did not have: asked again only after retry_at (2 h, doubling, at most a week), so days
-- upstream never has cannot take the refresh's requests from the days it does have. Deleted when the day fills.
CREATE TABLE price_gap (
  day TEXT PRIMARY KEY,
  tries INTEGER NOT NULL,
  retry_at TEXT NOT NULL
) WITHOUT ROWID;
