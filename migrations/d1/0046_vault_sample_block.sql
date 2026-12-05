-- otto/mamoru#518: the block a vault sample was read at. The snapshot reads every vault at one block fixed when it
-- starts and stamps readAt when it ends, and Base makes several blocks a second, so a flow mined between the two has
-- a time at or before t_s but happened after the read: ordering flows against samples by second miscounts it and the
-- interval comes out not counted. Flows are ordered against a sample by block when both are known, by time otherwise
-- (rows written before this column stay NULL).
ALTER TABLE yield_ledger_vault_samples ADD COLUMN block INTEGER;
