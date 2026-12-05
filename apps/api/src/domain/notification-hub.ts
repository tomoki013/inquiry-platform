import { z } from "zod";
import { DeliveryError } from "./delivery-jobs";
import { ticketUrl } from "./notification-service";

const ticketNotice = z.strictObject({
  ticketId: z.string().regex(/^[a-zA-Z0-9._:-]{1,100}$/),
  project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  category: z.enum(["inquiry", "report"]),
  ticketNumber: z.string().regex(/^[a-zA-Z0-9-]{1,40}$/),
  ticketUrlTemplate: z.string(),
});

export interface NotificationHub {
  publish(
    project: string,
    event: { id: string; kind: string; title: string; body: string; requiresAction: boolean },
  ): Promise<{ status: string }>;
}

export async function publishTicketNotice(hub: NotificationHub, payload: unknown): Promise<void> {
  const parsed = ticketNotice.safeParse(payload);
  if (!parsed.success) throw new DeliveryError("HUB_INVALID_NOTICE");
  const { project, ticketId, category, ticketNumber, ticketUrlTemplate } = parsed.data;
  const link = URL.parse(ticketUrl(ticketUrlTemplate, ticketNumber));
  const url =
    link?.protocol === "https:" && !link.username && !link.password && link.href.length <= 1000
      ? link.href
      : null;
  const inquiry = category === "inquiry";
  const response = await hub.publish(project, {
    id: `ticket:${ticketId}`,
    kind: inquiry ? "contact.received" : "report.received",
    title: inquiry ? "新しいお問い合わせ" : "新しい通報",
    body: [ticketNumber, url].filter(Boolean).join("\n"),
    requiresAction: true,
  });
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
