-- otto/mamoru#525: the "down" alert of the operator link watch is edited, not repeated, when the outage lasts or ends.
-- Additive: the id of the ops-channel post that carries the alert of the current outage. NULL = none known, and the
-- Worker then posts as before. Apply before the Worker that writes it (the Worker tolerates the column missing):
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/NNNN_operator_link_watch_post_id.sql

ALTER TABLE operator_link_watch ADD COLUMN alert_post_id TEXT;
