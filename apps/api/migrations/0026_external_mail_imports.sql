CREATE TABLE IF NOT EXISTS external_mail_imports (
  project_id TEXT NOT NULL REFERENCES services(id),
  id TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('manual','eml','forwarded','direct')),
  state TEXT NOT NULL CHECK(state IN ('pending','quarantined','approved','discarded')),
  actor_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  original_digest TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  content_deleted_at TEXT,
  approved_at TEXT,
  reviewed_by TEXT,
  thread_id TEXT,
  message_id TEXT,
  references_json TEXT,
  PRIMARY KEY (project_id,id)
);
CREATE INDEX IF NOT EXISTS external_mail_imports_queue ON external_mail_imports(project_id,state,created_at,id);
CREATE INDEX IF NOT EXISTS external_mail_imports_expiry ON external_mail_imports(expires_at) WHERE content_deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS external_mail_imports_original ON external_mail_imports(project_id,original_digest)
WHERE state IN ('pending','approved') AND original_digest IS NOT NULL;
CREATE INDEX IF NOT EXISTS external_mail_imports_message ON external_mail_imports(message_id,thread_id);
CREATE TABLE IF NOT EXISTS external_mail_rate (
  project_id TEXT NOT NULL REFERENCES services(id),
  operator_id TEXT NOT NULL,
  hour INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (project_id,operator_id,hour)
);
