-- otto/mamoru#464. Additive only; the coordinator numbers and applies it before the Worker that writes it.
--
-- When the operator stopped reading a Safe because its owner left that chain (engine settings exit the chain, sessions
-- revoked by a confirmed Stop; operator snapshot `left`): the time of that Stop. Stats treats a read older than it, of
-- under a cent, as final (the Safe left with nothing), not as stale. NULL: not left, or an operator older than the field.
ALTER TABLE account_snapshot_latest ADD COLUMN left_at TEXT;
