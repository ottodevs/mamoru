-- otto/mamoru#484: a correlative case number (SOP-NNN) for each support request of the help form. Additive only.
--
-- support_cases is the one counter. n is the case number; feedback_id is the help-form note that took it, NULL for a
-- case opened by hand. The app takes the next number with `INSERT INTO support_cases (feedback_id, created_at)
-- VALUES (?, ?) RETURNING n`: one statement, so two requests at once never get the same number (AUTOINCREMENT never
-- reuses one either).
--
-- To open a case by hand, take the next number from the same counter and use it as SOP-<n>, three digits or more:
--   INSERT INTO support_cases (feedback_id, created_at) VALUES (NULL, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) RETURNING n;
-- The last case used by hand before this table is SOP-022, so the first number the app hands out is SOP-023.
CREATE TABLE support_cases (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id TEXT UNIQUE,
  created_at TEXT NOT NULL
);

INSERT INTO support_cases (n, feedback_id, created_at) VALUES (22, NULL, '2026-12-04T00:00:00Z');
