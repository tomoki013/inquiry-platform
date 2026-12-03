CREATE TABLE delivery_jobs_with_discord (
 id TEXT PRIMARY KEY, service_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('notification_email','notification_push','notification_discord','inbound_email','failure_alert')),
 state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','failed','completed')),
 payload TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0,
 generation INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
 lease_token TEXT, lease_until TEXT, last_error TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
);
INSERT INTO delivery_jobs_with_discord SELECT * FROM delivery_jobs;

CREATE TABLE delivery_progress_with_discord (
 job_id TEXT NOT NULL REFERENCES delivery_jobs_with_discord(id) ON DELETE CASCADE,
 target_id TEXT NOT NULL, PRIMARY KEY(job_id,target_id)
);
INSERT INTO delivery_progress_with_discord SELECT * FROM delivery_progress;

DROP TABLE delivery_progress;
DROP TABLE delivery_jobs;
ALTER TABLE delivery_jobs_with_discord RENAME TO delivery_jobs;
ALTER TABLE delivery_progress_with_discord RENAME TO delivery_progress;
CREATE INDEX delivery_jobs_due ON delivery_jobs(state,next_attempt_at,lease_until);
CREATE INDEX delivery_jobs_scope ON delivery_jobs(service_id,state,updated_at);
