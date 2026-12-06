import { nowIso } from "@inquiry-platform/core";
import type { AdminCoreEnv } from "../env";
import type { ProjectRegistry } from "../storage/database";

type EventKind =
  | "received"
  | "imported"
  | "review_required"
  | "reply_received"
  | "send_failed"
  | "bounced";

export function mailEvent(
  db: D1Database,
  project: string,
  kind: EventKind,
  id: string,
  threadId?: string,
) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO external_mail_events(id,project_id,kind,ticket_id,created_at)
     VALUES(?,?,?,(SELECT ticket_id FROM ticket_sources WHERE source_type='support' AND source_id=?),?)`,
    )
    .bind(`${project}:${kind}:${id}`, project, kind, threadId ?? null, nowIso());
}

export async function dispatchExternalMailEvents(env: AdminCoreEnv, registry: ProjectRegistry) {
  if (env.EXTERNAL_MAIL_OPERATORS === undefined && !env.EXTERNAL_MAIL_EVENT_SINK) return;
  await env.DB.prepare("DELETE FROM external_mail_events WHERE created_at<?")
    .bind(new Date(Date.now() - 90 * 86_400_000).toISOString())
    .run();
  if (!env.EXTERNAL_MAIL_EVENT_SINK) return;
  const events = await env.DB.prepare(
    `SELECT e.id,e.project_id,e.kind,e.ticket_id,s.name AS project_name
     FROM external_mail_events e JOIN services s ON s.id=e.project_id
     WHERE e.delivered_at IS NULL ORDER BY e.created_at LIMIT 20`,
  ).all<{
    id: string;
    project_id: string;
    kind: EventKind;
    ticket_id: string | null;
    project_name: string;
  }>();
  for (const event of events.results) {
    const db = await registry.forProject(event.project_id);
    const ticket = event.ticket_id
      ? await db
          .prepare("SELECT ticket_number FROM tickets WHERE id=?")
          .bind(event.ticket_id)
          .first<string>("ticket_number")
      : null;
    const settings = await env.DB.prepare(
      "SELECT ticket_url_template FROM app_mail_settings WHERE app_id=?",
    )
      .bind(event.project_id)
      .first<{ ticket_url_template: string | null }>();
    const template = settings?.ticket_url_template ?? env.OPERATOR_TICKET_URL_TEMPLATE;
    const link =
      ticket && template?.includes("{ticketNumber}")
        ? template.replaceAll("{ticketNumber}", encodeURIComponent(ticket))
        : undefined;
    const response = await env.EXTERNAL_MAIL_EVENT_SINK.fetch("https://internal/events/mail", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": event.id },
      body: JSON.stringify({
        kind: event.kind,
        projectName: event.project_name,
        ticketNumber: ticket,
        ...(link ? { link } : {}),
      }),
    });
    if (response.ok)
      await env.DB.prepare(
        "UPDATE external_mail_events SET delivered_at=? WHERE id=? AND delivered_at IS NULL",
      )
        .bind(nowIso(), event.id)
        .run();
  }
}
