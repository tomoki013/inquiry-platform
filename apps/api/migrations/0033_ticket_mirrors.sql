-- What the separate ticket platform was last told about each ticket.
-- The tickets themselves stay where they are; this only says what is still to be sent.
CREATE TABLE ticket_mirrors (
 ticket_id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL,
 fingerprint TEXT NOT NULL,
 outcome TEXT NOT NULL CHECK(outcome IN ('imported','diverged','waiting','refused')),
 sent_at TEXT NOT NULL
);
CREATE INDEX ticket_mirrors_project ON ticket_mirrors(project_id, outcome);
