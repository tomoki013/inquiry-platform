import { z } from "zod";
import { DeliveryError } from "./delivery-jobs";
import { ticketUrl } from "./notification-service";

const ticketNotice = z.strictObject({
  ticketId: z.string().regex(/^[a-zA-Z0-9._:-]{1,100}$/),
  project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  /** Absent on jobs queued before the notice named its project. */
  projectName: z.string().optional(),
  category: z.enum(["inquiry", "report"]),
  /** Null while the ticket platform has not given one yet. */
  ticketNumber: z
    .string()
    .regex(/^[a-zA-Z0-9-]{1,40}$/)
    .nullable(),
  ticketUrlTemplate: z.string(),
  /** The person wrote by mail. Absent or 0: through a form. */
  byMail: z.union([z.literal(0), z.literal(1)]).optional(),
  /** Absent: the ticket was created. `reply`: the person wrote again.
   * `test`: an operator checks the delivery; there is no ticket. */
  event: z.enum(["reply", "test"]).optional(),
  messageId: z
    .string()
    .regex(/^[a-zA-Z0-9._:-]{1,100}$/)
    .optional(),
});

/** The same notice laid out as a table and a button, for channels that draw one. */
export interface HubCard {
  title: string;
  subtitle?: string;
  sections: { heading: string; rows: { label: string; value?: string }[]; note?: string }[];
  links: { label: string; url: string }[];
}

export interface HubEvent {
  id: string;
  kind: string;
  title: string;
  body: string;
  requiresAction: boolean;
  card?: HubCard;
}

export interface NotificationHub {
  publish(project: string, event: HubEvent): Promise<{ status: string }>;
}

/** The longest link a hub card takes. */
const CARD_URL_MAX = 500;

const clip = (text: string, max: number) => {
  const characters = Array.from(text);
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : text;
};

/**
 * One operator notice, as plain text and as a card.
 *
 * It takes a number, a kind, a project name and a link, and nothing else: the
 * card must not become a way for a subject, a body or a name to get out.
 */
export function hubNotice(notice: {
  id: string;
  kind: string;
  /** Only for a failure. Everything else is told by its words. */
  icon?: string;
  headline: string;
  note?: string;
  projectName: string;
  ticketNumber: string | null;
  url: string | null;
  requiresAction: boolean;
}): HubEvent {
  const { id, kind, ticketNumber, url, requiresAction } = notice;
  const app = clip(notice.projectName.trim(), 40);
  const title = `${notice.icon ?? ""}【${app}】${notice.headline}`;
  const event = {
    id,
    kind,
    title,
    body: [ticketNumber, url].filter(Boolean).join("\n"),
    requiresAction,
  };
  // A card replaces the text, so one that cannot carry the link is not sent.
  if (url && url.length > CARD_URL_MAX) return event;
  return {
    ...event,
    card: {
      title,
      ...(requiresAction ? { subtitle: "対応が必要です" } : {}),
      sections: [
        {
          heading: "受付情報",
          rows: [
            { label: "サービス", value: app },
            ...(ticketNumber ? [{ label: "受付番号", value: ticketNumber }] : []),
          ],
          note: notice.note ?? "内容は管理画面で確認できます。",
        },
      ],
      links: url ? [{ label: "管理画面で開く", url }] : [],
    },
  };
}

/** Publishes a notice. A hub that predates cards refuses one, so it gets the text alone. */
export async function publishNotice(hub: NotificationHub, project: string, event: HubEvent) {
  const response = await hub.publish(project, event);
  if (response.status !== "invalid" || !event.card) return response;
  const { card: _, ...text } = event;
  return hub.publish(project, text);
}

/** A delivery job failed. Its kind and the console, never what it carried. */
export async function publishFailureNotice(
  hub: NotificationHub,
  job: { id: string; generation: number; kind: string },
  project: { slug: string; name: string; consoleUrl: string },
): Promise<boolean> {
  const url = URL.parse(project.consoleUrl);
  const response = await publishNotice(
    hub,
    project.slug,
    hubNotice({
      id: `delivery-failed:${job.id}:${job.generation}`,
      kind: "delivery.failed",
      icon: "⚠️",
      headline: "処理に失敗しました",
      note: `失敗した処理: ${job.kind}`,
      projectName: project.name || project.slug,
      ticketNumber: null,
      url: url?.protocol === "https:" ? url.href : null,
      requiresAction: true,
    }),
  );
  return ["accepted", "ignored"].includes(response.status);
}

export async function publishTicketNotice(hub: NotificationHub, payload: unknown): Promise<void> {
  const parsed = ticketNotice.safeParse(payload);
  if (!parsed.success) throw new DeliveryError("HUB_INVALID_NOTICE");
  const { project, ticketId, category, ticketNumber, ticketUrlTemplate, event, messageId, byMail } =
    parsed.data;
  const projectName = parsed.data.projectName?.trim() || project;
  if (event === "reply" && !messageId) throw new DeliveryError("HUB_INVALID_NOTICE");
  const link = URL.parse(ticketUrl(ticketUrlTemplate, ticketNumber ?? ticketId));
  const url =
    link?.protocol === "https:" && !link.username && !link.password && link.href.length <= 1000
      ? link.href
      : null;
  const inquiry = category === "inquiry";
  const common = { projectName, ticketNumber, url, requiresAction: true };
  // A reply uses the kind the external-mail events already publish, so one
  // hub route covers both.
  const response = await publishNotice(
    hub,
    project,
    hubNotice(
      event === "test"
        ? {
            ...common,
            id: `test:${ticketId}`,
            kind: "notification.test",
            headline: "テスト通知",
            note: "表示の確認用です。問い合わせは届いていません。",
            requiresAction: false,
          }
        : event === "reply"
          ? {
              ...common,
              id: `ticket:${ticketId}:reply:${messageId}`,
              kind: "mail.reply_received",
              headline: inquiry ? "お問い合わせに返信が届きました" : "通報に返信が届きました",
            }
          : {
              ...common,
              id: `ticket:${ticketId}`,
              // Its own kind, so a mailbox that already gets the mail itself
              // need not be told about it again.
              kind: !inquiry
                ? "report.received"
                : byMail
                  ? "contact.received_by_mail"
                  : "contact.received",
              headline: inquiry ? "新しいお問い合わせ" : "新しい通報",
            },
    ),
  );
  switch (response.status) {
    case "accepted":
    case "ignored":
      return;
    case "conflict":
      throw new DeliveryError("HUB_EVENT_CONFLICT");
    default:
      throw new DeliveryError("HUB_NOTIFICATION_FAILED");
  }
}
