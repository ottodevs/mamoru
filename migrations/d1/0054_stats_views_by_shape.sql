-- otto/mamoru#595: one stored Stats view per build shape. Beta and production share D1; with one row (stats_view, id = 1)
-- each cron overwrote the other's view, so a figure or field only one build publishes came and went every 10 minutes
-- (the Other breakdown, otto/mamoru#455). A build reads and writes only the row of its own shape. stats_view stays for
-- builds before this one. Additive only.
CREATE TABLE stats_views (
  shape TEXT PRIMARY KEY,
  view_json TEXT NOT NULL,
  built_ms INTEGER NOT NULL   -- when the view was built (ms since epoch)
);
