-- Engine log cursor (otto/mamoru#599). The engine read the whole stats window of pool logs every run (about 18,000
-- blocks, 30 times an hour). It now keeps, per pool, the events of the window it has read and the block after the last
-- one read, and asks the provider only for the blocks since. `last_hash` is the hash of block `next_block - 1` as it was
-- read: if that block no longer has it (a reorg), the cursor is dropped and the whole window is read again.
-- Additive table; numbered by the coordinator at merge, applied before the Worker that writes it. Without the table the
-- Worker's cursor reads fail and the sync keeps reading the full window (a failed cursor read is not a failed sync).
CREATE TABLE engine_log_cursor (
  chain_id INTEGER NOT NULL,
  pool_address TEXT NOT NULL,
  from_block INTEGER NOT NULL,
  next_block INTEGER NOT NULL,
  last_hash TEXT NOT NULL,
  events_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chain_id, pool_address)
);
