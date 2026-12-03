import type {
  ActorRef,
  NotificationOutcome,
  NotificationOverview,
  NotificationSettings,
  PushDeviceSummary,
  PushPayload,
  Result,
  TicketNotificationCategory,
  TicketNotificationEvent,
} from "@inquiry-platform/core";
import {
  fail,
  newId,
  notificationSettingsSchema,
  nowIso,
  ok,
  registerPushSubscriptionInputSchema,
  revokePushSubscriptionInputSchema,
} from "@inquiry-platform/core";
import type { BaseMail, MailProvider } from "@inquiry-platform/notification/mail";
import type {
  PushDeliveryResult,
  PushSubscriptionTarget,
  VapidSigner,
} from "@inquiry-platform/notification/push";
import type { AuditRepository } from "../db/audit";
import type { DeliverableSubscription, NotificationRepository } from "../db/notifications";
import { internalFailure, notFound, validationFailure } from "./failures";
import { postDiscordNotification } from "./notification-discord";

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
  /** Both on by default. Inbound mail turns email off: the operator already
   * has the mail itself. */
  channels?: { email?: boolean; push?: boolean; discord?: boolean };
}

/**
 * Fire-and-forget, from a service's point of view.
 *
 * A service calls this after its batch committed and moves on. Whatever the
 * notifier does happens outside the caller's result, so a mail provider being
 * down or a push service being slow can neither fail nor delay the ticket. In
 * production this is `ctx.waitUntil`; in tests it collects the promises so
 * they can be awaited.
 */
export type NotificationHook = ((ref: TicketCreatedRef) => void) & {
  statements?: (ref: TicketCreatedRef) => D1PreparedStatement[];
};

export interface NotificationConfig {
  /** Where the operator alert goes. A Secret. Unset means no mail channel. */
  notifyEmail?: string;
  /** `Name <address>` the alert is sent from. */
  from: string;
  /** URL template owned by the deployment's operator client. */
  ticketUrlTemplate: string;
  /** Resolve the project-specific operator recipient and sender. */
  resolve?: (appId: string | undefined) => Promise<NotificationMailConfig>;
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

export interface PushTransport {
  vapid?: VapidSigner;
  send(target: PushSubscriptionTarget, payload: string): Promise<PushDeliveryResult>;
}

const PURGE_AFTER_DAYS = 30;

/** The configured operator-client link. No ticket content is added. */
export function ticketUrl(template: string, ticketNumber: string): string {
  return template.replaceAll("{ticketNumber}", encodeURIComponent(ticketNumber));
}

const categoryNoun: Record<TicketNotificationCategory, string> = {
  inquiry: "お問い合わせ",
  report: "通報",
};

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
    subject: `${noun} #${event.ticketNumber}`,
    text: [
      `種別: ${noun}`,
      `対象アプリ: ${event.app}`,
      `Ticket ID: #${event.ticketNumber}`,
      `リンク: ${link}`,
    ].join("\n"),
    idempotencyKey: `ticket-notify-${event.ticketId}`,
  };
}

export function renderPushPayload(
  event: TicketNotificationEvent,
  ticketUrlTemplate: string,
): PushPayload {
  const noun = categoryNoun[event.category];
  return {
    type: "support.ticket.created",
    ticketNumber: event.ticketNumber,
    category: event.category,
    app: event.app,
    title: `${noun} #${event.ticketNumber}`,
    url: ticketUrl(ticketUrlTemplate, event.ticketNumber),
  };
}

export class NotificationService {
  constructor(
    private readonly db: D1Database,
    private readonly repo: NotificationRepository,
    private readonly audit: AuditRepository,
    private readonly mail: MailProvider,
    private readonly push: PushTransport,
    private readonly config: NotificationConfig,
  ) {}

  get pushConfigured(): boolean {
    return Boolean(this.push.vapid);
  }

  // ---- Fan-out ----------------------------------------------------------

  /**
   * Notifies every channel about a ticket that already exists.
   *
   * Never throws and never returns a failure: the caller has already
   * committed, and there is nothing it could do with one. Each channel is
   * tried regardless of the others; the outcome is counts for the log.
   */
  async ticketCreated(ref: TicketCreatedRef): Promise<NotificationOutcome> {
    const outcome: NotificationOutcome = {
      email: "disabled",
      push: { attempted: 0, delivered: 0, revoked: 0, failed: 0 },
    };
    let event: TicketNotificationEvent | null = null;
    try {
      event = await this.eventFor(ref);
    } catch (error) {
      internalFailure("notification.lookup", error);
      outcome.email = "failed";
      outcome.push.failed = 1;
    }
    if (!event) return outcome;

    const channels = { email: true, push: true, ...ref.channels };
    const [email, push] = await Promise.all([
      channels.email ? this.sendEmail(event) : Promise.resolve("disabled" as const),
      channels.push ? this.sendPush(event, ref.deliveryJobId) : Promise.resolve(outcome.push),
    ]);
    outcome.email = email;
    outcome.push = push;
    console.log(
      JSON.stringify({
        event: "notification.ticket_created",
        category: event.category,
        email: outcome.email,
        ...outcome.push,
      }),
    );
    return outcome;
  }

  async discordTicketCreated(ref: TicketCreatedRef, webhook: string): Promise<boolean> {
    const event = await this.eventFor(ref);
    if (!event) return true;
    const { ticketUrlTemplate = this.config.ticketUrlTemplate } = await this.resolved(event);
    const notice = renderPushPayload(event, ticketUrlTemplate);
    return postDiscordNotification(webhook, notice);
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
      ticketNumber: row.ticket_number,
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
  async failureAlert(job: {
    id: string;
    service_id: string;
    kind: string;
    generation: number;
  }): Promise<boolean> {
    const event = { appId: job.service_id } as TicketNotificationEvent;
    const config = await this.resolved(event);
    if (config.emailEnabled === false || !config.notifyEmail) return true;
    const mail = config.mail ?? this.mail;
    if (!mail.configured) return false;
    const project = await this.db
      .prepare("SELECT name FROM services WHERE id=?")
      .bind(job.service_id)
      .first<{ name: string }>();
    const link = new URL(
      (config.ticketUrlTemplate ?? this.config.ticketUrlTemplate).replaceAll("{ticketNumber}", ""),
    ).origin;
    const result = await mail.sendAdminNotification({
      to: config.notifyEmail,
      from: config.from,
      subject: "処理の失敗",
      text: [
        `種別: ${job.kind}`,
        `対象アプリ: ${project?.name ?? "Support"}`,
        `リンク: ${link}`,
      ].join("\n"),
      idempotencyKey: `delivery-alert-${job.id}-${job.generation}`,
    });
    return result.ok;
  }

  private async sendPush(
    event: TicketNotificationEvent,
    jobId?: string,
  ): Promise<NotificationOutcome["push"]> {
    const counts = { attempted: 0, delivered: 0, revoked: 0, failed: 0 };
    if (!this.push.vapid) return counts;
    let targets: DeliverableSubscription[];
    try {
      targets = (await this.repo.deliverable()).filter((row) =>
        event.category === "inquiry" ? row.inquiry_push === 1 : row.report_push === 1,
      );
    } catch (error) {
      internalFailure("notification.push_lookup", error);
      counts.failed = 1;
      return counts;
    }
    let template = this.config.ticketUrlTemplate;
    try {
      template = (await this.resolved(event)).ticketUrlTemplate ?? template;
    } catch (error) {
      internalFailure("notification.push_link", error);
      counts.failed = 1;
      return counts;
    }
    const payload = JSON.stringify(renderPushPayload(event, template));
    const at = nowIso();
    await Promise.all(
      targets.map(async (row) => {
        if (
          jobId &&
          (await this.db
            .prepare("SELECT 1 FROM delivery_progress WHERE job_id=? AND target_id=?")
            .bind(jobId, row.id)
            .first())
        )
          return;
        counts.attempted += 1;
        let result: PushDeliveryResult;
        try {
          result = await this.push.send(
            { endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth },
            payload,
          );
        } catch {
          result = { ok: false, gone: false, reason: "transport" };
        }
        try {
          if (jobId && (result.ok || result.gone))
            await this.db
              .prepare("INSERT OR IGNORE INTO delivery_progress VALUES(?,?)")
              .bind(jobId, row.id)
              .run();
          if (result.ok) {
            counts.delivered += 1;
            await this.repo.markUsed(row.id, at);
          } else if (result.gone) {
            counts.revoked += 1;
            await this.db.batch([
              this.repo.revokeStatement(row.id, at),
              this.audit.statement({
                actor: { type: "system", id: "push-delivery" },
                action: "push.revoked",
                targetType: "system",
                targetId: row.admin_user_id,
                metadata: { subscriptionId: row.id, status: result.status ?? 0 },
              }),
            ]);
          } else {
            counts.failed += 1;
          }
        } catch (error) {
          counts.failed += 1;
          internalFailure("notification.push_record", error);
        }
      }),
    );
    return counts;
  }

  /** Cron: drop subscriptions revoked long enough ago that nobody will
   * re-register them. */
  async purgeRevoked(): Promise<void> {
    const before = new Date(Date.now() - PURGE_AFTER_DAYS * 86_400_000).toISOString();
    try {
      await this.repo.purgeRevoked(before);
    } catch (error) {
      internalFailure("notification.purge", error);
    }
  }

  // ---- Settings and devices ---------------------------------------------

  private ownerOf(actor: ActorRef): string | null {
    return actor.type === "admin" && actor.id ? actor.id : null;
  }

  async overview(actor: ActorRef): Promise<Result<NotificationOverview>> {
    const owner = this.ownerOf(actor);
    if (!owner) return fail("FORBIDDEN", "運営アカウントでサインインしてください。");
    try {
      return ok({
        pushPublicKey: this.push.vapid?.publicKey,
        emailConfigured: Boolean(this.config.notifyEmail) && this.mail.configured,
        settings: await this.repo.settings(owner),
        devices: await this.repo.devices(owner),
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

  async register(raw: unknown, actor: ActorRef): Promise<Result<PushDeviceSummary>> {
    const owner = this.ownerOf(actor);
    if (!owner) return fail("FORBIDDEN", "運営アカウントでサインインしてください。");
    if (!this.push.vapid) return fail("CONFLICT", "この環境ではPush通知を利用できません。");
    const parsed = registerPushSubscriptionInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;
    try {
      // The endpoint identifies a device. Somebody else's device cannot be
      // claimed by presenting its endpoint — that is refused, not reassigned.
      const existing = await this.repo.findByEndpoint(input.endpoint);
      if (existing && existing.admin_user_id !== owner) {
        return fail("CONFLICT", "この端末は別のアカウントで登録されています。");
      }
      const id = existing?.id ?? newId();
      const at = nowIso();
      await this.db.batch([
        this.repo.upsertStatement({
          id,
          adminUserId: owner,
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          userAgent: input.userAgent,
          deviceName: input.deviceName,
          at,
        }),
        this.audit.statement({
          actor,
          action: existing ? "push.resubscribed" : "push.subscribed",
          targetType: "system",
          targetId: owner,
          // The id, never the endpoint: `assertSafeAuditMetadata` refuses it.
          metadata: { subscriptionId: id },
        }),
      ]);
      const device = (await this.repo.devices(owner)).find((row) => row.id === id);
      return device ? ok(device) : notFound("端末");
    } catch (error) {
      return internalFailure("notification.register", error);
    }
  }

  async revoke(raw: unknown, actor: ActorRef): Promise<Result<null>> {
    const owner = this.ownerOf(actor);
    if (!owner) return fail("FORBIDDEN", "運営アカウントでサインインしてください。");
    const parsed = revokePushSubscriptionInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const row =
        "id" in parsed.data
          ? await this.repo.findOwned(parsed.data.id, owner)
          : await this.repo.findByEndpoint(parsed.data.endpoint);
      // A device that is not the caller's is "not found", whichever way it was
      // named — the answer must not say whether the endpoint exists.
      if (!row || row.admin_user_id !== owner) return notFound("端末");
      if (row.revoked_at) return ok(null);
      await this.db.batch([
        this.repo.revokeStatement(row.id, nowIso()),
        this.audit.statement({
          actor,
          action: "push.unsubscribed",
          targetType: "system",
          targetId: owner,
          metadata: { subscriptionId: row.id },
        }),
      ]);
      return ok(null);
    } catch (error) {
      return internalFailure("notification.revoke", error);
    }
  }
}
