CREATE TABLE IF NOT EXISTS external_mail_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES services(id),
  kind TEXT NOT NULL CHECK(kind IN ('received','imported','review_required','reply_received','send_failed','bounced')),
  ticket_id TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS external_mail_event_queue ON external_mail_events(created_at) WHERE delivered_at IS NULL;
