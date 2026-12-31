import type { ModerationPlatform } from "./domain/forwarded-reports";
import type { NotificationHub } from "./domain/notification-hub";
import type { ReportImporter } from "./domain/report-handover";
import type { TicketPlatform, TicketPlatformV1 } from "./domain/ticket-mirror";
import type { HeldContacts } from "./held-contacts";
import type { TicketAdmin, TicketDesk, TicketIntake } from "./vendor/ticket-sdk";

/**
 * Everything the platform API Worker is given.
 *
 * Only this Worker has `DB` and `PRIVATE_FILES`. The API gateway deliberately has
 * neither: if the internet-facing Worker cannot reach the database, a bug in a
 * route handler cannot reach it either.
 */
export interface AdminCoreEnv {
  EXTERNAL_MAIL_OPERATORS?: unknown;
  EXTERNAL_MAIL_IDENTITIES?: unknown;
  EXTERNAL_MAIL_REVIEW_URLS?: Record<string, string>;
  EXTERNAL_MAIL_RETENTION_DAYS?: unknown;

  DB: D1Database;
  PII_ENCRYPTION_KEYS?: string;
  PII_HASH_KEY?: string;
  PII_REQUIRED?: string;
  /**
   * Projects that act on reports through a moderation adapter: project slug →
   * the name of the Service Binding implementing it. The binding itself is
   * declared in `services` under that name. See `domain/moderation.ts`.
   */
  SIGNED_MODERATION?: Record<string, string>;
  PRIVATE_FILES?: R2Bucket;

  SUPPORT_EMAIL: string;
  SUPPORT_FROM_NAME: string;
  NOREPLY_EMAIL: string;
  REPORT_EMAIL: string;
  DEFAULT_SUPPORT_URL: string;

  /** Resend, or whatever provider replaces it. Absent means replies are
   * disabled and everything else still works. */
  MAIL_API_KEY?: string;
  /** Project id → dedicated Secret binding, signature and optional logo.
   * Configured routes refuse mail when their own Secret is missing. */
  PROJECT_MAIL_PROVIDERS?: unknown;
  DEFAULT_MAIL_PROJECT_ID?: string;
  /** Immutable service ID → inquiry and report features. Values live in deployment config. */
  PROJECT_FEATURES?: unknown;
  ENABLE_DASHBOARD?: string;

  /**
   * Legacy operator-client origin. Used only as a fallback when
   * `OPERATOR_TICKET_URL_TEMPLATE` is not configured.
   */
  ADMIN_ORIGIN: string;
  /**
   * Absolute URL template owned by the deployment's operator client. The
   * literal `{ticketNumber}` is replaced with the encoded Ticket number.
   */
  OPERATOR_TICKET_URL_TEMPLATE?: string;
  /**
   * The operator's own address, for the "a ticket arrived" mail. A Secret,
   * like `SUPPORT_FORWARD_EMAIL` on the mail Worker. Unset means no mail
   * channel; the ticket still exists and the hub is still told.
   */
  NOTIFICATION_EMAIL?: string;
  /**
   * The notification hub (tomokichi-notification `EventPublisher`). Operator
   * notifications other than the mail — Telegram, Discord — are its job; Core
   * only publishes sanitized ticket events to it.
   */
  NOTIFICATION_HUB?: NotificationHub;
  /**
   * The moderation platform. Takes the reports of every project whose
   * `PROJECT_FEATURES` say `moderationPlatform`; without the binding those
   * wait here. Granted `import` and `read` as well, it also takes over the
   * reports such a project already had (`domain/report-handover.ts`).
   */
  MODERATION?: ModerationPlatform & Partial<ReportImporter>;
  /**
   * The separate ticket platform (`Tickets` and `TicketsV1`), and which
   * projects' tickets are copied there: service id → `{ project, name }`.
   * Without any of these nothing is copied. With `switched: true` the
   * project's inquiries are worked on there (`domain/ticket-handoff.ts`), and
   * the binding also needs `intake` and `operate`. Its `caller` is
   * `inquiry-platform`.
   */
  TICKET_PLATFORM?: TicketPlatform & TicketIntake & TicketDesk & Pick<TicketAdmin, "handOver">;
  TICKET_PLATFORM_V1?: TicketPlatformV1;
  TICKET_PROJECTS?: unknown;
  /** Counts of what waits, for the deployment's own monitor. See `domain/metrics.ts`. */
  METRICS?: AnalyticsEngineDataset;
  /**
   * Holds contacts while the database cannot take them (`held-contacts.ts`).
   * Unset means such a contact is refused, and the form has to say so.
   */
  HELD_CONTACTS?: DurableObjectNamespace<HeldContacts>;
  /**
   * Keyed hash for pseudonymising the reporting apps' user ids. A plain SHA-256
   * of a UUID is reversible by anybody holding the same UUID list, which the
   * app backend does — the pepper is what makes the stored value useless
   * outside this database.
   */
  HASH_PEPPER?: string;
  /**
   * What this deployment calls itself — console name, fallback signature,
   * mail logo. A JSON object in `vars`, read by `parseBranding`, which falls
   * back to neutral defaults. See `packages/core/src/branding.ts`.
   */
  BRANDING?: unknown;
}
