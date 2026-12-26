import type {
  ActorRef,
  NotificationOutcome,
  NotificationOverview,
  NotificationSettings,
  Result,
  TicketNotificationCategory,
  TicketNotificationEvent,
} from "@inquiry-platform/core";
import { fail, notificationSettingsSchema, nowIso, ok } from "@inquiry-platform/core";
import type { BaseMail, MailProvider } from "@inquiry-platform/notification/mail";
import type { AuditRepository } from "../db/audit";
import type { NotificationRepository } from "../db/notifications";
import { internalFailure, validationFailure } from "./failures";
import { type NotificationHub, publishFailureNotice } from "./notification-hub";

/**
 * What a ticket-creating service hands the notifier: an id and a kind.
 *
 * Not the ticket, not the thread, not the input that made it. The notifier
 * reads the ticket *number* and the app's name back from the database itself
 * and that is the whole of what it learns.
 */
export interface TicketCreatedRef {
  ticketId: string;
  appId?: string;
  deliveryJobId?: string;
  category: TicketNotificationCategory;
  /** On by default. Inbound mail turns it off: the operator already has the
   * mail itself. Every other operator channel (Telegram, Discord) belongs to
   * the notification hub, reached through `hub`. */
  channels?: { email?: boolean };
  hub?: { fallbackTicketUrlTemplate: string; byMail?: boolean };
}

/**
 * Fire-and-forget, from a service's point of view.
 *
 * A service calls this after its batch committed and moves on. Whatever the
 * notifier does happens outside the caller's result, so a mail provider being
 * down can neither fail nor delay the ticket. In
 * production this is `ctx.waitUntil`; in tests it collects the promises so
 * they can be awaited.
 */
export type NotificationHook = ((ref: TicketCreatedRef) => void) & {
  statements?: (ref: TicketCreatedRef) => D1PreparedStatement[];
  /** A person wrote again on an existing conversation: tells the hub, if the
   * project uses it. Same pattern: the statements join the caller's batch,
   * the call runs the job after it committed. */
  reply?: (ref: ReplyReceivedRef) => void;
  replyStatements?: (ref: ReplyReceivedRef) => D1PreparedStatement[];
};

export interface ReplyReceivedRef {
  /** The support thread. The ticket is found from it. */
  threadId: string;
  /** The inbound message just filed. One notice per message. */
  messageId: string;
  appId: string;
  category: TicketNotificationCategory;
  hub?: { fallbackTicketUrlTemplate: string };
}

export interface NotificationConfig {
  /** Where the operator alert goes. A Secret. Unset means no mail channel. */
  notifyEmail?: string;
  /** `Name <address>` the alert is sent from. */
  from: string;
  /** URL template owned by the deployment's operator client. */
  ticketUrlTemplate: string;
  /** Resolve the project-specific operator recipient and sender. */
  resolve?: (appId: string | undefined) => Promise<NotificationMailConfig>;
  /** As `TicketHandoff.number`: `undefined` for a ticket of ours. */
  ticketNumber?: (appId: string, ticketId: string) => Promise<string | null | undefined>;
}

export interface NotificationMailConfig {
  mail?: MailProvider;
  notifyEmail?: string;
  from: string;
  /** The project's own console, when it has one; else the deployment's. */
  ticketUrlTemplate?: string;
  /** False when the project has turned announcement mail off. */
  emailEnabled?: boolean;
}

/** The configured operator-client link. No ticket content is added. */
export function ticketUrl(template: string, ticketNumber: string): string {
  return template.replaceAll("{ticketNumber}", encodeURIComponent(ticketNumber));
}

const categoryNoun: Record<TicketNotificationCategory, string> = {
  inquiry: "お問い合わせ",
  report: "通報",
};

/** One rule for every operator mail, so a mailbox can sort them: 【service・kind】what. */
const operatorSubject = (app: string, kind: string, what: string) => `【${app}・${kind}】${what}`;

/**
 * The operator mail, rendered from the event and nothing else.
 *
 * A pure function of {@link TicketNotificationEvent} so the test can prove
 * the property that matters: whatever the ticket says, the mail cannot say
 * it, because the mail was never given it.
 */
export function renderTicketNotificationMail(
  event: TicketNotificationEvent,
  config: Pick<NotificationConfig, "from" | "ticketUrlTemplate"> & { to: string },
): BaseMail {
  const noun = categoryNoun[event.category];
  const link = ticketUrl(config.ticketUrlTemplate, event.ticketNumber);
  return {
    to: config.to,
    from: config.from,
    subject: operatorSubject(event.app, noun, `#${event.ticketNumber}`),
    text: [
      `種別: ${noun}`,
      `対象アプリ: ${event.app}`,
      `Ticket ID: #${event.ticketNumber}`,
      `リンク: ${link}`,
    ].join("\n"),
    idempotencyKey: `ticket-notify-${event.ticketId}`,
  };
}

export class NotificationService {
  constructor(
    private readonly db: D1Database,
    private readonly repo: NotificationRepository,
    private readonly audit: AuditRepository,
    private readonly mail: MailProvider,
    private readonly config: NotificationConfig,
  ) {}

  // ---- Fan-out ----------------------------------------------------------

  /**
   * Notifies every channel about a ticket that already exists.
   *
   * Never throws and never returns a failure: the caller has already
   * committed, and there is nothing it could do with one. Each channel is
   * tried regardless of the others; the outcome is counts for the log.
   */
  async ticketCreated(ref: TicketCreatedRef): Promise<NotificationOutcome> {
    const outcome: NotificationOutcome = { email: "disabled" };
    let event: TicketNotificationEvent | null = null;
    try {
      event = await this.eventFor(ref);
    } catch (error) {
      internalFailure("notification.lookup", error);
      outcome.email = "failed";
    }
    if (!event) return outcome;
    if (ref.channels?.email !== false) outcome.email = await this.sendEmail(event);
    console.log(
      JSON.stringify({
        event: "notification.ticket_created",
        category: event.category,
        email: outcome.email,
      }),
    );
    return outcome;
  }

  private async numberOf(appId: string, ticketId: string, number: string): Promise<string> {
    const given = await this.config.ticketNumber?.(appId, ticketId);
    // Every console also finds a ticket by its id.
    return given === undefined ? number : (given ?? ticketId);
  }

  private async eventFor(ref: TicketCreatedRef): Promise<TicketNotificationEvent | null> {
    const row = await this.db
      .prepare(
        `SELECT t.ticket_number, t.service_id AS app_id, s.name AS app FROM tickets t
         JOIN services s ON s.id = t.service_id WHERE t.id = ?`,
      )
      .bind(ref.ticketId)
      .first<{ ticket_number: string; app_id: string; app: string }>();
    if (!row) return null;
    return {
      type: "support.ticket.created",
      ticketId: ref.ticketId,
      ticketNumber:
        ref.category === "report"
          ? row.ticket_number
          : await this.numberOf(row.app_id, ref.ticketId, row.ticket_number),
      category: ref.category,
      app: row.app,
      appId: row.app_id,
    };
  }

  private async resolved(event: TicketNotificationEvent): Promise<NotificationMailConfig> {
    return (
      (await this.config.resolve?.(event.appId)) ?? {
        notifyEmail: this.config.notifyEmail,
        from: this.config.from,
      }
    );
  }

  private async sendEmail(event: TicketNotificationEvent): Promise<NotificationOutcome["email"]> {
    try {
      const resolved = await this.resolved(event);
      const mail = resolved.mail ?? this.mail;
      if (resolved.emailEnabled === false) return "disabled";
      if (!resolved.notifyEmail || !mail.configured) return "unconfigured";
      if (!(await this.repo.emailWanted())) return "disabled";
      const result = await mail.sendAdminNotification(
        renderTicketNotificationMail(event, {
          to: resolved.notifyEmail,
          from: resolved.from,
          ticketUrlTemplate: resolved.ticketUrlTemplate ?? this.config.ticketUrlTemplate,
        }),
      );
      if (!result.ok) {
        console.log(JSON.stringify({ event: "notification.email_failed", code: result.code }));
        return "failed";
      }
      return "sent";
    } catch (error) {
      internalFailure("notification.email", error);
      return "failed";
    }
  }

  async emailExpected(appId: string): Promise<boolean> {
    const config = await this.resolved({ appId } as TicketNotificationEvent);
    return (
      config.emailEnabled !== false &&
      Boolean(config.notifyEmail) &&
      (await this.repo.emailWanted())
    );
  }
  /** By mail, or through `hub` for a project whose operator mail the hub sends. */
  async failureAlert(
    job: { id: string; service_id: string; kind: string; generation: number },
    hub?: NotificationHub,
  ): Promise<boolean> {
    const event = { appId: job.service_id } as TicketNotificationEvent;
    const config = await this.resolved(event);
    const project = await this.db
      .prepare("SELECT slug,name FROM services WHERE id=?")
      .bind(job.service_id)
      .first<{ slug: string; name: string }>();
    const link = new URL(
      (config.ticketUrlTemplate ?? this.config.ticketUrlTemplate).replaceAll("{ticketNumber}", ""),
    ).origin;
    if (hub)
      return project ? publishFailureNotice(hub, job, { ...project, consoleUrl: link }) : true;
    if (config.emailEnabled === false || !config.notifyEmail) return true;
    const mail = config.mail ?? this.mail;
    if (!mail.configured) return false;
    const result = await mail.sendAdminNotification({
      to: config.notifyEmail,
      from: config.from,
      subject: operatorSubject(project?.name ?? "Support", "障害", "処理の失敗"),
      text: [
        `種別: ${job.kind}`,
        `対象アプリ: ${project?.name ?? "Support"}`,
        `リンク: ${link}`,
      ].join("\n"),
      idempotencyKey: `delivery-alert-${job.id}-${job.generation}`,
    });
    return result.ok;
  }

  // ---- Settings -----------------------------------------------------

  private ownerOf(actor: ActorRef): string | null {
    return actor.type === "admin" && actor.id ? actor.id : null;
  }

  async overview(actor: ActorRef): Promise<Result<NotificationOverview>> {
    const owner = this.ownerOf(actor);
    if (!owner) return fail("FORBIDDEN", "運営アカウントでサインインしてください。");
    try {
      return ok({
        emailConfigured: Boolean(this.config.notifyEmail) && this.mail.configured,
        settings: await this.repo.settings(owner),
      });
    } catch (error) {
      return internalFailure("notification.overview", error);
    }
  }

  async saveSettings(raw: unknown, actor: ActorRef): Promise<Result<NotificationSettings>> {
    const owner = this.ownerOf(actor);
    if (!owner) return fail("FORBIDDEN", "運営アカウントでサインインしてください。");
    const parsed = notificationSettingsSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      await this.db.batch([
        this.repo.saveSettingsStatement(owner, parsed.data, nowIso()),
        this.audit.statement({
          actor,
          action: "notification.settings_updated",
          targetType: "system",
          targetId: owner,
          metadata: { ...parsed.data },
        }),
      ]);
      return ok(await this.repo.settings(owner));
    } catch (error) {
      return internalFailure("notification.saveSettings", error);
    }
  }
}
