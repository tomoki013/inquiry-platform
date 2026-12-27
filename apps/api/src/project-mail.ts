import {
  type MailProvider,
  ResendMailProvider,
  UnconfiguredMailProvider,
} from "@inquiry-platform/notification/mail";
import { z } from "zod";

const configSchema = z.object({
  apiKeyBinding: z.union([
    z.literal("MAIL_API_KEY"),
    z.string().regex(/^MAIL_API_KEY_[A-Z0-9_]+$/),
  ]),
  defaultSignature: z.string().max(2000).default(""),
  supportEmail: z.email().optional(),
  supportUrl: z.url({ protocol: /^https$/ }).optional(),
  logo: z.object({ url: z.url({ protocol: /^https$/ }), alt: z.string().max(80) }).optional(),
  lookupMessageIds: z.boolean().default(false),
  signatureAccentColor: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .optional(),
  /** Key of one of this project's reply templates to write its report
   * receipts with, instead of the platform's generic wording. */
  reportReceiptTemplate: z
    .string()
    .regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/)
    .optional(),
  /** False: this project's inquiries get no automatic receipt. Superseded by
   * the project's mail settings (`app_mail_settings.inquiry_receipt`), which
   * win when set; kept for deployments configured with v0.10.0. */
  inquiryReceipt: z.boolean().default(true),
  /** Where the ticket number goes in the subject of a form's receipt:
   * `[TK-000123] お問い合わせを受け付けました: …` (`start`, the default) or
   * `お問い合わせを受け付けました: … [TK-000123]` (`end`). Either way a reply
   * naming it in its subject is filed under the ticket. */
  ticketNumberReceipt: z.boolean().default(false),
  inquiryReceiptNumberAt: z.enum(["start", "end"]).default("start"),
  /** Opt-in customer receipt containing only the original message body. */
  inquiryReceiptQuoteBody: z.boolean().default(false),
  /** Do not send a separate conversation when a sent parent is awaiting its real ID. */
  requireVerifiedReplyParent: z.boolean().default(false),
  /** Copy the receipt to the private notification recipient for email reply-all. */
  inquiryReceiptCopyToNotification: z.boolean().default(false),
  /** True: every reply and automatic receipt also goes to this project's own support
   * address (`supportEmail`) on Cc, so the conversation is kept in that
   * mailbox too. Mail-ingress receives that copy and never files it — mail
   * from this deployment's own addresses opens no inquiry and joins none. */
  replyCcSupport: z.union([z.boolean(), z.literal("inquiry")]).default(false),
  replyTicketNumberAt: z.enum(["start", "end"]).optional(),
  /** Where external mail (a new mail or a reply from the external-mail console)
   * carries its ticket number in the subject, as `[TK-000123]`. Unset: none. */
  outboundTicketNumberAt: z.enum(["start", "end"]).optional(),
  /** This project's closing line instead of the deployment's
   * (`Branding.replyClosing`); an empty string means none. */
  replyClosing: z.string().trim().max(200).optional(),
  /** False: automatic receipts end without the closing line; operator replies
   * keep it. */
  receiptClosing: z.boolean().default(true),
  /** Addresses an operator's reply may be sent from instead of `supportEmail`
   * (`OperatorReply.from`), and domains any of whose addresses may be. All of
   * them count as this deployment's own: mail from them opens no inquiry. */
  senderAddresses: z.array(z.email()).max(50).default([]),
  /** A Worker Secret holding more sender addresses (JSON array or comma separated),
   * for addresses that must not appear in a published deployment config, such as
   * an operator's personal mailbox. Merged into `senderAddresses`. */
  senderAddressesBinding: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
    .optional(),
  senderDomains: z
    .array(
      z
        .string()
        .regex(
          /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/,
        ),
    )
    .max(5)
    .default([]),
  /** The same for the receipt a new inquiry gets. Superseded, like
   * `inquiryReceipt`, by `app_mail_settings.inquiry_receipt_template`. */
  inquiryReceiptTemplate: z
    .string()
    .regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/)
    .optional(),
});

export interface ProjectMailDelivery {
  mail: MailProvider;
  defaultSignature?: string;
  supportEmail?: string;
  supportUrl?: string;
  reportReceiptTemplate?: string;
  inquiryReceiptTemplate?: string;
  inquiryReceipt?: boolean;
  inquiryReceiptQuoteBody?: boolean;
  ticketNumberReceipt?: boolean;
  inquiryReceiptNumberAt?: "start" | "end";
  requireVerifiedReplyParent?: boolean;
  inquiryReceiptCopyToNotification?: boolean;
  replyCcSupport?: boolean | "inquiry";
  replyTicketNumberAt?: "start" | "end";
  outboundTicketNumberAt?: "start" | "end";
  replyClosing?: string;
  receiptClosing?: boolean;
  senderAddresses?: string[];
  senderDomains?: string[];
}

/** Addresses from a named Worker Secret; unreadable or invalid entries are dropped. */
function secretAddresses(secrets: object, binding: string | undefined): string[] {
  if (!binding || !Object.hasOwn(secrets, binding)) return [];
  const value = (secrets as Record<string, unknown>)[binding];
  if (typeof value !== "string") return [];
  let list: unknown;
  try {
    list = value.trim().startsWith("[") ? JSON.parse(value) : value.split(",");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => z.email().safeParse(item).success)
    .slice(0, 50);
}

/** Whether a project may send a reply from `address`. */
export function isProjectSender(
  delivery: ProjectMailDelivery | undefined,
  address: string,
): boolean {
  const wanted = address.trim().toLowerCase();
  const domain = wanted.split("@")[1];
  return Boolean(
    delivery &&
      (delivery.senderAddresses?.some((allowed) => allowed.toLowerCase() === wanted) ||
        (domain && delivery.senderDomains?.includes(domain))),
  );
}

/** Deployment-owned routing by immutable project id. Credentials live only in
 * Worker Secrets; neither the database nor an RPC request can choose a binding.
 * An explicit route never falls back to another project's credential or logo. */
export function projectMailResolver(
  raw: unknown,
  secrets: object,
  fallback: MailProvider,
  fetcher?: typeof fetch,
  /** The same shared key, for routes that say it may read mail records. */
  fallbackWithLookup: MailProvider = fallback,
): (appId: string | undefined) => ProjectMailDelivery {
  const routes =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const cache = new Map<string, ProjectMailDelivery>();
  return (appId) => {
    if (!appId || !Object.hasOwn(routes, appId)) return { mail: fallback };
    const existing = cache.get(appId);
    if (existing) return existing;
    const parsed = configSchema.safeParse(routes[appId]);
    const key =
      parsed.success && Object.hasOwn(secrets, parsed.data.apiKeyBinding)
        ? (secrets as Record<string, unknown>)[parsed.data.apiKeyBinding]
        : undefined;
    const delivery: ProjectMailDelivery = {
      mail:
        parsed.success && parsed.data.apiKeyBinding === "MAIL_API_KEY"
          ? parsed.data.lookupMessageIds
            ? fallbackWithLookup
            : fallback
          : parsed.success && typeof key === "string" && key.trim()
            ? new ResendMailProvider(
                key,
                fetcher,
                parsed.data.logo,
                parsed.data.lookupMessageIds,
                parsed.data.signatureAccentColor,
              )
            : new UnconfiguredMailProvider(),
      // Missing or invalid routes have no deployment branding fallback.
      defaultSignature:
        parsed.success && parsed.data.apiKeyBinding === "MAIL_API_KEY"
          ? parsed.data.defaultSignature || undefined
          : parsed.success
            ? parsed.data.defaultSignature
            : "",
      supportEmail: parsed.success ? parsed.data.supportEmail : undefined,
      supportUrl: parsed.success ? parsed.data.supportUrl : undefined,
      reportReceiptTemplate: parsed.success ? parsed.data.reportReceiptTemplate : undefined,
      inquiryReceiptTemplate: parsed.success ? parsed.data.inquiryReceiptTemplate : undefined,
      // An unreadable route sends no receipt rather than one in the wrong voice.
      inquiryReceipt: parsed.success ? parsed.data.inquiryReceipt : false,
      inquiryReceiptQuoteBody: parsed.success && parsed.data.inquiryReceiptQuoteBody,
      ticketNumberReceipt: parsed.success && parsed.data.ticketNumberReceipt,
      inquiryReceiptNumberAt: parsed.success ? parsed.data.inquiryReceiptNumberAt : "start",
      requireVerifiedReplyParent: parsed.success && parsed.data.requireVerifiedReplyParent,
      inquiryReceiptCopyToNotification:
        parsed.success && parsed.data.inquiryReceiptCopyToNotification,
      replyCcSupport: parsed.success && parsed.data.replyCcSupport,
      replyTicketNumberAt: parsed.success ? parsed.data.replyTicketNumberAt : undefined,
      outboundTicketNumberAt: parsed.success ? parsed.data.outboundTicketNumberAt : undefined,
      replyClosing: parsed.success ? parsed.data.replyClosing : undefined,
      receiptClosing: parsed.success ? parsed.data.receiptClosing : true,
      senderAddresses: parsed.success
        ? [
            ...parsed.data.senderAddresses,
            ...secretAddresses(secrets, parsed.data.senderAddressesBinding),
          ]
        : [],
      senderDomains: parsed.success ? parsed.data.senderDomains : [],
    };
    cache.set(appId, delivery);
    return delivery;
  };
}

/** Every support address a project route names: this deployment's own, never a customer's. */
export function projectSupportAddresses(raw: unknown, secrets: object = {}): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  // Read leniently: a route too broken to send with still names our address.
  return Object.values(raw as Record<string, unknown>).flatMap((route) => {
    if (!route || typeof route !== "object") return [];
    const { supportEmail, senderAddresses, senderAddressesBinding } = route as {
      supportEmail?: unknown;
      senderAddresses?: unknown;
      senderAddressesBinding?: unknown;
    };
    return [
      supportEmail,
      ...(Array.isArray(senderAddresses) ? senderAddresses : []),
      ...secretAddresses(
        secrets,
        typeof senderAddressesBinding === "string" ? senderAddressesBinding : undefined,
      ),
    ].flatMap((address) =>
      typeof address === "string" && address.includes("@") ? [address.trim()] : [],
    );
  });
}

/** Every sender domain a project route names: any address there is our own. */
export function projectSenderDomains(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.values(raw as Record<string, unknown>).flatMap((route) => {
    const domains =
      route && typeof route === "object"
        ? (route as { senderDomains?: unknown }).senderDomains
        : undefined;
    return Array.isArray(domains)
      ? domains.filter(
          (domain): domain is string => typeof domain === "string" && domain.includes("."),
        )
      : [];
  });
}
