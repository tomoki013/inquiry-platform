ALTER TABLE external_mail_imports ADD COLUMN body_redacted_at TEXT;
ALTER TABLE external_mail_imports ADD COLUMN owns_thread INTEGER NOT NULL DEFAULT 0;
ALTER TABLE external_mail_outbound ADD COLUMN body_redacted_at TEXT;
ALTER TABLE external_mail_outbound ADD COLUMN owns_thread INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS external_mail_imports_thread ON external_mail_imports(project_id,thread_id);
CREATE TABLE IF NOT EXISTS external_mail_file_deletions (
  r2_key TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
