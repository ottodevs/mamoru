-- otto/mamoru#525: the "down" alert of the operator link watch is edited, not repeated, when the outage lasts or ends.
-- Additive: the id of the ops-channel post that carries the alert, and the outage it belongs to (its down_since). The
-- id is used only for that outage: a reminder or a "recovered" of another outage never edits it. NULL = none known,
-- and the Worker then posts as before. Apply before the Worker that writes it (the Worker tolerates the columns missing):
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/0047_operator_link_watch_post_id.sql

ALTER TABLE operator_link_watch ADD COLUMN alert_post_id TEXT;
ALTER TABLE operator_link_watch ADD COLUMN alert_post_outage TEXT;
