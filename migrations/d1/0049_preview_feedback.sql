-- Preview feedback notes for the landing's gated /ops/preview (ottodevs/mamoru-landing#61, otto/mamoru-astro#66).
-- ALREADY APPLIED to D1 mamoru (remote) on 2026-12-07 from the landing's reference copy; every statement is
-- IF NOT EXISTS, so applying this file again is a no-op. Additive: a new table, nothing existing is touched.
-- Written only by the mamoru-lol Worker (/ops/feedback, session-gated).
--
-- rect_json     {x,y,w,h} in document coordinates (px) at capture time.
-- viewport_json {w,h,dpr,scrollY} at capture time.
-- author        the server session's address, never a client field.
-- status        open | resolved | ticketed; ticket_ref is a free-form reference (e.g. otto/mamoru-astro#70).
CREATE TABLE IF NOT EXISTS preview_feedback (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  author TEXT NOT NULL,
  alias TEXT NOT NULL,
  sha TEXT NOT NULL,
  path TEXT NOT NULL,
  selector TEXT NOT NULL,
  snippet TEXT NOT NULL,
  rect_json TEXT NOT NULL,
  viewport_json TEXT NOT NULL,
  category TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  ticket_ref TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS preview_feedback_by_page ON preview_feedback (alias, path, created_at);
CREATE INDEX IF NOT EXISTS preview_feedback_by_status ON preview_feedback (status, created_at);
