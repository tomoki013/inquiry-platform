-- Projects whose inquiry tickets the separate ticket platform now owns.
-- Their old ticket rows stay as they were left and are no longer read as the truth.
CREATE TABLE ticket_switches (
 project_id TEXT PRIMARY KEY,
 -- Every ticket was over there as it was here, at this moment.
 switched_at TEXT NOT NULL,
 -- People can work on them over there.
 opened_at TEXT
);

-- An inquiry's ticket over there. One without a row has not been opened yet.
CREATE TABLE ticket_links (
 ticket_id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL,
 number TEXT,
 -- Why it was refused. A person has to look; delete the row to try again.
 rejected TEXT,
 -- The conversation was deleted, and the other side has yet to hear of it.
 erased INTEGER NOT NULL DEFAULT 0,
 -- When it was finished over there, as last asked: mail is kept until some time after.
 finished_at TEXT,
 asked_at TEXT,
 linked_at TEXT NOT NULL,
 CHECK(number IS NOT NULL OR rejected IS NOT NULL)
);
CREATE INDEX ticket_links_project ON ticket_links(project_id);
CREATE INDEX ticket_links_number ON ticket_links(number);

-- Messages the other platform has been told about, or never needs to be.
CREATE TABLE ticket_notices (
 message_id TEXT PRIMARY KEY,
 rejected TEXT,
 told_at TEXT NOT NULL
);
