CREATE TABLE IF NOT EXISTS external_mail_outbound (
  project_id TEXT NOT NULL REFERENCES services(id),
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  thread_id TEXT NOT NULL,
  parent_id TEXT,
  actor_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('draft','queued','sent','delivered','failed','bounced')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  first_attempt_at TEXT,
  transport_id TEXT,
  last_error TEXT,
  PRIMARY KEY (project_id,id),
  UNIQUE (project_id,transport_id)
);
CREATE INDEX IF NOT EXISTS external_mail_outbound_queue ON external_mail_outbound(state,lease_until,updated_at);
CREATE INDEX IF NOT EXISTS external_mail_outbound_thread ON external_mail_outbound(project_id,thread_id,updated_at);
CREATE TABLE IF NOT EXISTS external_mail_delivery_events (
  project_id TEXT NOT NULL,
  send_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_digest TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id,event_id),
  FOREIGN KEY (project_id,send_id) REFERENCES external_mail_outbound(project_id,id)
);
CREATE TABLE IF NOT EXISTS external_mail_delivered (
  project_id TEXT NOT NULL,
  send_id TEXT NOT NULL,
  account_digest TEXT NOT NULL,
  PRIMARY KEY (project_id,send_id,account_digest),
  FOREIGN KEY (project_id,send_id) REFERENCES external_mail_outbound(project_id,id)
);
CREATE TABLE IF NOT EXISTS external_mail_suppression (
  project_id TEXT NOT NULL REFERENCES services(id),
  account_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id,account_digest)
);

INSERT OR IGNORE INTO ticket_categories (id,type,name,slug,is_active) VALUES
 ('external-general','INQUIRY','一般問い合わせ','external-general',1),
 ('external-support','INQUIRY','サポート','external-support',1),
 ('external-bug','INQUIRY','不具合報告','external-bug',1),
 ('external-sales','INQUIRY','営業・勧誘','external-sales',1),
 ('external-partnership','INQUIRY','提携・協業','external-partnership',1),
 ('external-pr','INQUIRY','広告・PR','external-pr',1),
 ('external-affiliate','INQUIRY','アフィリエイト','external-affiliate',1),
 ('external-vendor','INQUIRY','取引先連絡','external-vendor',1),
 ('external-outbound','INQUIRY','運営発信','external-outbound',1),
 ('external-spam','INQUIRY','スパム','external-spam',1),
 ('external-other','INQUIRY','その他','external-other',1);
