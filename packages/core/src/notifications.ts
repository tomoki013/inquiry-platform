import { z } from "zod";

/**
 * Notifications about new tickets.
 *
 * The rule this file exists to hold: **a notification carries a reference,
 * never content.** {@link TicketNotificationEvent} is everything the operator
 * mail is ever told about a ticket — a number, a kind, an app and an
 * internal project reference used only for delivery configuration.
 * There is no field for a subject, a body, a name, an address or a timestamp,
 * and adding one is the change this design forbids. The person follows the
 * configured link into their own operator client, behind Access.
 */
export const ticketNotificationCategories = ["inquiry", "report"] as const;
export type TicketNotificationCategory = (typeof ticketNotificationCategories)[number];

export interface TicketNotificationEvent {
  type: "support.ticket.created";
  /** The ticket's UUID. Only used to look things up; never shown. */
  ticketId: string;
  /** `TK-000123` — what the notification shows and the link resolves. */
  ticketNumber: string;
  category: TicketNotificationCategory;
  /** The Project's display name for the notification line. */
  app: string;
  /** Project/service id used only to resolve project-scoped delivery config. */
  appId?: string;
}

// ---- Settings -----------------------------------------------------------

/** Unknown keys (the former push toggles) are dropped, so older clients keep working. */
export const notificationSettingsSchema = z.object({
  emailEnabled: z.boolean(),
});
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;

export const defaultNotificationSettings: NotificationSettings = {
  emailEnabled: true,
};

export interface NotificationOverview {
  emailConfigured: boolean;
  settings: NotificationSettings;
}

/** How a notification fan-out went. Counts only. */
export interface NotificationOutcome {
  email: "sent" | "failed" | "disabled" | "unconfigured";
}
