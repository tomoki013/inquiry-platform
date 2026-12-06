CREATE TABLE IF NOT EXISTS external_mail_read_state (
  project_id TEXT NOT NULL REFERENCES services(id),
  ticket_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  last_read_at TEXT NOT NULL,
  PRIMARY KEY (project_id,ticket_id,actor_id)
);
