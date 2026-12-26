-- Reports of projects whose reports a separate moderation platform decides.
-- Here only what this platform owns of them: who to write to, and the mail.
CREATE TABLE forwarded_reports (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL,
 external_report_id TEXT NOT NULL,
 reporter_email TEXT,
 ticket_number TEXT,
 created_at TEXT NOT NULL,
 delivered_at TEXT,
 UNIQUE(project_id, external_report_id)
);
CREATE INDEX forwarded_reports_external ON forwarded_reports(external_report_id);

CREATE TABLE reporter_messages (
 id TEXT PRIMARY KEY,
 report_id TEXT NOT NULL REFERENCES forwarded_reports(id),
 direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
 body_text TEXT NOT NULL,
 is_automatic INTEGER NOT NULL DEFAULT 0,
 -- The Message-ID, once it is known, and the provider's own id until then.
 provider_message_id TEXT,
 transport_id TEXT,
 send_key TEXT,
 created_at TEXT NOT NULL,
 UNIQUE(report_id, send_key)
);
CREATE INDEX reporter_messages_report ON reporter_messages(report_id, created_at);
CREATE UNIQUE INDEX reporter_messages_provider ON reporter_messages(provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX reporter_messages_transport ON reporter_messages(transport_id) WHERE transport_id IS NOT NULL;

-- Three more kinds of delivery. SQLite cannot change a CHECK in place.
CREATE TABLE delivery_jobs_with_reports (
 id TEXT PRIMARY KEY, service_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('notification_email','notification_push','notification_discord','notification_hub','inbound_email','failure_alert','report_forward','report_receipt','report_reply')),
 state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','failed','completed')),
 payload TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0,
 generation INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
 lease_token TEXT, lease_until TEXT, last_error TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
);
INSERT INTO delivery_jobs_with_reports SELECT * FROM delivery_jobs;

CREATE TABLE delivery_progress_with_reports (
 job_id TEXT NOT NULL REFERENCES delivery_jobs_with_reports(id) ON DELETE CASCADE,
 target_id TEXT NOT NULL, PRIMARY KEY(job_id,target_id)
);
INSERT INTO delivery_progress_with_reports SELECT * FROM delivery_progress;

DROP TABLE delivery_progress;
DROP TABLE delivery_jobs;
ALTER TABLE delivery_jobs_with_reports RENAME TO delivery_jobs;
ALTER TABLE delivery_progress_with_reports RENAME TO delivery_progress;
CREATE INDEX delivery_jobs_due ON delivery_jobs(state,next_attempt_at,lease_until);
CREATE INDEX delivery_jobs_scope ON delivery_jobs(service_id,state,updated_at);
