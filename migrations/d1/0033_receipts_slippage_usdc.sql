-- The realized swap slippage per account and day, in raw USDC, signed (otto/mamoru#441: added to the Portfolio's Costs
-- row next to gas_paid_usdc). Additive only; the coordinator applies it before the Worker that writes it.
-- The operator takes each engine swap's quoted output (the quote the swap was built with) and what its receipt paid the
-- Safe, prices the difference at the quote's own rate, and serves the day's sum on its receipts. NULL = no swap with
-- the figure that day (days before it, ops read before it): counted as 0, never as "not measured".
ALTER TABLE yield_ledger_account_receipts ADD COLUMN slippage_usdc INTEGER;
