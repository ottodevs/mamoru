-- otto/mamoru#512: the recovery file as guardian of the 7-day SocialRecoveryModule (Candide), not an owner. Additive only.
--
-- accounts.guardian: the recovery file's address on an account created with it. The Safe's setup enables the module and
-- adds this address as its one guardian (threshold 1), so the account's address commits to it like to its owners: every
-- reader that rebuilds the address (operator context, recovery kit, dashboard) needs it. NULL on every other account.
ALTER TABLE accounts ADD COLUMN guardian TEXT CHECK (guardian IS NULL OR length(guardian) = 42);
