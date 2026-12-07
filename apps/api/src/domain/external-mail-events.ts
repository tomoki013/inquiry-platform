import { nowIso } from "@inquiry-platform/core";
import type { AdminCoreEnv } from "../env";
import { sharedNotificationPublisher } from "../notification-gateway";
import type { ProjectRegistry } from "../storage/database";
import { sha256Hex } from "./identity";

type EventKind =
  | "received"
  | "imported"
  | "review_required"
  | "reply_received"
  | "send_failed"
  | "bounced";

const titles: Record<EventKind, string> = {
  received: "新規メール受信",
  imported: "外部メール取り込み",
  review_required: "取り込み内容の確認",
  reply_received: "新規返信",
  send_failed: "メール送信失敗",
  bounced: "メールのバウンス",
};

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
  if (env.EXTERNAL_MAIL_OPERATORS === undefined) return;
  const hub = sharedNotificationPublisher(env) ?? env.NOTIFICATION_HUB;
  await env.DB.prepare("DELETE FROM external_mail_events WHERE created_at<?")
    .bind(new Date(Date.now() - 90 * 86_400_000).toISOString())
    .run();
  if (!hub) return;
  const events = await env.DB.prepare(
    `SELECT e.id,e.project_id,e.kind,e.ticket_id,s.name AS project_name,s.slug AS project_slug
     FROM external_mail_events e JOIN services s ON s.id=e.project_id
     WHERE e.delivered_at IS NULL ORDER BY e.created_at LIMIT 20`,
  ).all<{
    id: string;
    project_id: string;
    kind: EventKind;
    ticket_id: string | null;
    project_name: string;
    project_slug: string;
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
    const rawLink =
      ticket && template?.includes("{ticketNumber}")
        ? template.replaceAll("{ticketNumber}", encodeURIComponent(ticket))
        : env.EXTERNAL_MAIL_REVIEW_URLS?.[event.project_id];
    const link = rawLink ? URL.parse(rawLink) : null;
    const url =
      link?.protocol === "https:" && !link.username && !link.password && link.href.length <= 1000
        ? link.href
        : null;
    const id = `external-mail:${await sha256Hex(new TextEncoder().encode(event.id))}`;
    const response = await hub.publish(event.project_slug, {
      id,
      kind: `mail.${event.kind}`,
      title: titles[event.kind],
      body: [ticket, event.project_name, url].filter(Boolean).join("\n"),
      requiresAction: ["review_required", "reply_received", "send_failed", "bounced"].includes(
        event.kind,
      ),
    });
    if (response.status === "accepted" || response.status === "ignored")
      await env.DB.prepare(
        "UPDATE external_mail_events SET delivered_at=? WHERE id=? AND delivered_at IS NULL",
      )
        .bind(nowIso(), event.id)
        .run();
  }
}
