import { nowIso } from "@inquiry-platform/core";
import type { AdminCoreEnv } from "../env";
import type { ProjectRegistry } from "../storage/database";
import { sha256Hex } from "./identity";
import { hubNotice, publishNotice } from "./notification-hub";

type EventKind =
  | "received"
  | "imported"
  | "review_required"
  | "reply_received"
  | "send_failed"
  | "bounced";

const notices: Record<EventKind, { icon?: string; headline: string }> = {
  received: { headline: "新しいメール" },
  imported: { headline: "外部メールを取り込みました" },
  review_required: { headline: "取り込むメールの確認待ち" },
  reply_received: { headline: "メールに返信が届きました" },
  send_failed: { icon: "⚠️", headline: "メールを送信できませんでした" },
  bounced: { icon: "⚠️", headline: "メールが相手に届きませんでした" },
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

export async function dispatchExternalMailEvents(
  env: AdminCoreEnv,
  registry: ProjectRegistry,
  /** As `TicketHandoff.number`: `undefined` for a ticket of ours. */
  numberOf?: (projectId: string, ticketId: string) => Promise<string | null | undefined>,
) {
  if (env.EXTERNAL_MAIL_OPERATORS === undefined) return;
  const hub = env.NOTIFICATION_HUB;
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
    const held = event.ticket_id ? await numberOf?.(event.project_id, event.ticket_id) : undefined;
    const ticket =
      held !== undefined
        ? held
        : event.ticket_id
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
      (ticket || held === null) && template?.includes("{ticketNumber}")
        ? template.replaceAll("{ticketNumber}", encodeURIComponent(ticket ?? event.ticket_id ?? ""))
        : env.EXTERNAL_MAIL_REVIEW_URLS?.[event.project_id];
    const link = rawLink ? URL.parse(rawLink) : null;
    const url =
      link?.protocol === "https:" && !link.username && !link.password && link.href.length <= 1000
        ? link.href
        : null;
    const id = `external-mail:${await sha256Hex(new TextEncoder().encode(event.id))}`;
    const response = await publishNotice(
      hub,
      event.project_slug,
      hubNotice({
        ...notices[event.kind],
        id,
        kind: `mail.${event.kind}`,
        projectName: event.project_name || event.project_slug,
        ticketNumber: ticket,
        url,
        requiresAction: ["review_required", "reply_received", "send_failed", "bounced"].includes(
          event.kind,
        ),
      }),
    );
    if (response.status === "accepted" || response.status === "ignored")
      await env.DB.prepare(
        "UPDATE external_mail_events SET delivered_at=? WHERE id=? AND delivered_at IS NULL",
      )
        .bind(nowIso(), event.id)
        .run();
  }
}
