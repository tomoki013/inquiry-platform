import { nowIso } from "@inquiry-platform/core";
import { z } from "zod";
import { AuditRepository } from "../db/audit";
import type { AdminCoreEnv } from "../env";
import { privateCipher } from "../privacy/crypto";
import { privateBucket } from "../privacy/files";
import type { ProjectRegistry } from "../storage/database";

const policy = z.record(z.string(), z.number().int().min(30).max(3650));
/** Each is a call to the ticket platform. */
const ASKED = 5;
/** When ticket `t` was finished. One the ticket platform holds is only known there. */
const FINISHED_AT = `CASE WHEN EXISTS(SELECT 1 FROM ticket_links l WHERE l.ticket_id=t.id AND ?=1)
  THEN (SELECT l.finished_at FROM ticket_links l WHERE l.ticket_id=t.id)
  WHEN t.status IN ('RESOLVED','CLOSED') THEN COALESCE(t.closed_at,t.resolved_at) END`;
const redacted = "（保存期間終了）";
type Due = {
  id: string;
  thread_id: string;
  message_id: string;
  owns_thread: number;
  payload?: string;
};

/** Asks when old conversations were finished, the longest unasked first. */
async function askFinished(env: AdminCoreEnv, db: D1Database, project: string, prior: string) {
  const old = await db
    .prepare(
      `SELECT l.ticket_id,l.number FROM ticket_links l
       WHERE l.project_id=? AND l.number IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM ticket_messages m WHERE m.ticket_id=l.ticket_id AND m.created_at>?)
         AND (EXISTS(SELECT 1 FROM external_mail_imports e WHERE e.thread_id=l.ticket_id AND e.state='approved' AND e.body_redacted_at IS NULL)
           OR EXISTS(SELECT 1 FROM external_mail_outbound e WHERE e.thread_id=l.ticket_id AND e.transport_id IS NOT NULL AND e.body_redacted_at IS NULL))
       ORDER BY l.asked_at LIMIT ${ASKED}`,
    )
    .bind(project, prior)
    .all<{ ticket_id: string; number: string }>();
  for (const { ticket_id, number } of old.results) {
    const answer = await env.TICKET_PLATFORM?.get({ ref: number });
    if (!answer?.ok) continue;
    const { phase, mergedInto, closedAt, resolvedAt } = answer.value;
    await db
      .prepare("UPDATE ticket_links SET finished_at=?,asked_at=? WHERE ticket_id=?")
      .bind(phase === "done" && !mergedInto ? (closedAt ?? resolvedAt) : null, nowIso(), ticket_id)
      .run();
  }
}

/**
 * @param switched Services whose inquiries the ticket platform holds. Only it
 * can say when one of those was finished.
 */
export async function expireExternalMailBodies(
  env: AdminCoreEnv,
  registry: ProjectRegistry,
  switched: ReadonlyMap<string, string> = new Map(),
) {
  const parsed = policy.safeParse(env.EXTERNAL_MAIL_RETENTION_DAYS);
  const cipher = privateCipher(env);
  if (!parsed.success || !env.PRIVATE_FILES || !cipher) return;
  const bucket = privateBucket(env.PRIVATE_FILES, cipher);
  for (const [project, days] of Object.entries(parsed.data)) {
    if (
      !(await registry.entries()).some(
        (entry) => entry.project_id === project && entry.state === "active",
      )
    )
      continue;
    const db = await registry.forProject(project);
    const prior = new Date(Date.now() - days * 86_400_000).toISOString();
    const held = switched.has(project) ? 1 : 0;
    if (held) await askFinished(env, db, project, prior);
    for (const source of ["external_mail_imports", "external_mail_outbound"] as const) {
      const approved = source === "external_mail_imports";
      const rows = await db
        .prepare(
          `SELECT e.id,e.thread_id,e.${approved ? "message_id" : "id"} AS message_id,
                CASE WHEN x.ticket_id=e.thread_id THEN e.owns_thread ELSE 0 END AS owns_thread
                ${approved ? "" : ",e.payload"}
         FROM ${source} e
         JOIN ticket_sources x ON x.source_id=e.thread_id AND x.source_type='support'
         JOIN tickets t ON t.id=x.ticket_id
         WHERE e.project_id=? AND e.body_redacted_at IS NULL
           AND ${approved ? "e.state='approved'" : "e.state IN ('sent','delivered','bounced','failed') AND e.transport_id IS NOT NULL"}
           AND t.merged_into IS NULL AND ${FINISHED_AT} <= ?
           AND NOT EXISTS (
             SELECT 1 FROM external_mail_outbound o WHERE o.project_id=e.project_id
               AND o.thread_id=e.thread_id AND (o.state='draft' OR o.state='queued')
           )
         LIMIT 25`,
        )
        .bind(project, held, prior)
        .all<Due>();
      for (const row of rows.results) {
        const target = row.owns_thread ? row.thread_id : row.message_id;
        const column = row.owns_thread ? "thread_id" : "id";
        const messages = `SELECT id FROM support_messages WHERE ${column}=?`;
        let extraFiles: string[] = [];
        if (row.payload) {
          const raw = await bucket.get(row.payload);
          if (raw) {
            const payload = await raw.json<{ files?: Array<{ key: string }> }>();
            extraFiles = [row.payload, ...(payload.files ?? []).map((file) => file.key)];
          }
        }
        const files = await db
          .prepare(`SELECT r2_key FROM support_attachments WHERE message_id IN (${messages})`)
          .bind(target)
          .all<{ r2_key: string }>();
        const at = nowIso();
        await db.batch([
          db
            .prepare(
              `UPDATE ${source} SET body_redacted_at=?,${approved ? "references_json=NULL" : "payload=''"},
               owns_thread=CASE WHEN EXISTS (
                 SELECT 1 FROM ticket_sources x JOIN tickets t ON t.id=x.ticket_id
                 WHERE x.source_type='support' AND x.source_id=? AND t.merged_into IS NULL
                   AND ${FINISHED_AT}<=?
                   AND (?=0 OR t.id=?)
               ) AND NOT EXISTS (
                 SELECT 1 FROM external_mail_outbound o WHERE o.project_id=? AND o.thread_id=? AND o.state IN ('draft','queued')
               ) THEN owns_thread ELSE NULL END
               WHERE project_id=? AND id=?`,
            )
            .bind(
              at,
              row.thread_id,
              held,
              prior,
              row.owns_thread,
              row.thread_id,
              project,
              row.thread_id,
              project,
              row.id,
            ),
          db
            .prepare(`DELETE FROM support_attachments WHERE message_id IN (${messages})`)
            .bind(target),
          db
            .prepare(
              `UPDATE ticket_messages SET subject=NULL,body=?,sender=NULL,recipient=NULL
             WHERE legacy_message_id IN (${messages})`,
            )
            .bind(redacted, target),
          db
            .prepare(
              `UPDATE support_messages SET body_text=?,sender=NULL,recipient=NULL,
             provider_message_id=NULL,in_reply_to=NULL WHERE ${column}=?`,
            )
            .bind(redacted, target),
          ...(row.owns_thread
            ? [
                db
                  .prepare(
                    "UPDATE support_threads SET requester_email='',requester_name=NULL,subject=?,mail_subject=NULL WHERE id=?",
                  )
                  .bind(redacted, row.thread_id),
                db
                  .prepare(
                    `UPDATE tickets SET subject=?,summary=NULL,requester_email=NULL,requester_id=NULL WHERE id IN
                 (SELECT ticket_id FROM ticket_sources WHERE source_type='support' AND source_id=?)`,
                  )
                  .bind(redacted, row.thread_id),
                // The ticket platform has the subject too.
                db
                  .prepare("UPDATE ticket_links SET erased=1 WHERE ticket_id=? AND ?=1")
                  .bind(row.thread_id, held),
                db.prepare("DELETE FROM support_drafts WHERE thread_id=?").bind(row.thread_id),
              ]
            : []),
          ...[...files.results.map((file) => file.r2_key), ...extraFiles].map((key) =>
            db
              .prepare(
                "INSERT OR IGNORE INTO external_mail_file_deletions(r2_key,created_at) VALUES(?,?)",
              )
              .bind(key, at),
          ),
          new AuditRepository(db).statement({
            actor: { type: "system", id: "mail-retention" },
            action: "mail_content.expired",
            targetType: "support_thread",
            targetId: row.thread_id,
            metadata: { source: approved ? "import" : "outbound" },
          }),
        ]);
      }
    }
  }
  const files = await env.DB.prepare(
    "SELECT r2_key FROM external_mail_file_deletions ORDER BY created_at LIMIT 100",
  ).all<{ r2_key: string }>();
  for (const file of files.results) {
    await bucket.delete(file.r2_key);
    await env.DB.prepare("DELETE FROM external_mail_file_deletions WHERE r2_key=?")
      .bind(file.r2_key)
      .run();
  }
}
