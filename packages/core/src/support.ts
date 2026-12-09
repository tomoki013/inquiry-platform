import { z } from "zod";

/**
 * Support conversations.
 *
 * A thread is a person and a subject; messages hang off it in both directions
 * plus a third that never leaves the building. `internal_note` shares the
 * message table rather than getting its own so that the timeline is one ordered
 * list — and the send path checks the direction rather than the caller
 * remembering which table to write to.
 */
export const supportSources = ["email", "web_form", "internal"] as const;
export type SupportSource = (typeof supportSources)[number];

export const supportStatuses = ["open", "pending_user", "resolved", "spam"] as const;
export type SupportStatus = (typeof supportStatuses)[number];

export const supportDirections = ["inbound", "outbound", "internal_note"] as const;
export type SupportDirection = (typeof supportDirections)[number];

/** Every status can reach every other one: a thread marked spam by mistake has
 * to be recoverable, and "resolved" is not a one-way door when somebody
 * replies. Reports are the opposite case, and are constrained. */
export function canTransitionSupport(from: SupportStatus, to: SupportStatus): boolean {
  return from !== to && supportStatuses.includes(to);
}

export const SUPPORT_BODY_LIMIT = 100_000;
export const SUPPORT_SUBJECT_LIMIT = 500;

const optionalText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((value) => {
      const trimmed = value.trim();
      return trimmed.length === 0 ? undefined : trimmed;
    })
    .optional();

const email = z.string().trim().email().max(320);

export const createSupportThreadInputSchema = z.object({
  appSlug: z.string().min(1).max(64).optional(),
  source: z.enum(supportSources),
  /** Absent when the sender did not ask for a reply — the app forms make that
   * the default for everything that is not a question. There is then nowhere
   * to write back to, which `sendReply` refuses, but the message is still one
   * somebody has to read. An empty string means the same thing and is folded
   * into `undefined` here, because the app sends the key either way. */
  requesterEmail: email.optional().or(z.literal("").transform(() => undefined)),
  /** Only ever a name the person typed themselves. Never derived from the
   * address — see `replyTemplateVariables` in `reply.ts`. */
  requesterName: optionalText(120),
  subject: z.string().trim().max(SUPPORT_SUBJECT_LIMIT).default("(件名なし)"),
  /** The first message. A thread with no message is not a thing anybody wants
   * to look at, so the two are created together. */
  bodyText: z.string().max(SUPPORT_BODY_LIMIT),
  providerMessageId: optionalText(998),
  inReplyTo: optionalText(998),
  sender: optionalText(320),
  recipient: optionalText(320),
  createdAt: z.iso.datetime().optional(),
});
export type CreateSupportThreadInput = z.infer<typeof createSupportThreadInputSchema>;

export const createSupportMessageInputSchema = z.object({
  threadId: z.string().min(1),
  direction: z.enum(supportDirections),
  bodyText: z.string().max(SUPPORT_BODY_LIMIT),
  providerMessageId: optionalText(998),
  inReplyTo: optionalText(998),
  sender: optionalText(320),
  recipient: optionalText(320),
  createdAt: z.iso.datetime().optional(),
});
export type CreateSupportMessageInput = z.infer<typeof createSupportMessageInputSchema>;

/**
 * What the mail Worker hands over: one already-parsed inbound message that may
 * or may not belong to a thread that exists.
 */
export const ingestInboundEmailInputSchema = z.object({
  from: email,
  to: optionalText(320),
  subject: z.string().max(SUPPORT_SUBJECT_LIMIT).default(""),
  /** Plain text only. HTML is flattened in the mail Worker, before it gets
   * here, so nothing downstream has to decide whether to trust it. */
  bodyText: z.string().max(SUPPORT_BODY_LIMIT),
  messageId: optionalText(998),
  inReplyTo: optionalText(998),
  /** `References`, newest last, as the header lists them. */
  references: z.array(z.string().max(998)).max(50).default([]),
  requesterName: optionalText(120),
  appSlug: z.string().min(1).max(64).optional(),
  receivedAt: z.iso.datetime().optional(),
  /** Every To and Cc address of the mail; a reply-all answers them too. */
  recipients: z.array(z.string().max(320)).max(50).default([]),
  toAddresses: z.array(z.email().max(254)).max(50).default([]),
  ccAddresses: z.array(z.email().max(254)).max(50).default([]),
  /** Machine-sent (auto-reply, bounce, list). Stored, never auto-answered. */
  automated: z.boolean().default(false),
});
export type IngestInboundEmailInput = z.infer<typeof ingestInboundEmailInputSchema>;

export const setSupportStatusInputSchema = z.object({
  threadId: z.string().min(1),
  status: z.enum(supportStatuses),
});
export type SetSupportStatusInput = z.infer<typeof setSupportStatusInputSchema>;

export const assignSupportAppInputSchema = z.object({
  threadId: z.string().min(1),
  /** `null` unlinks the thread from every app. */
  appId: z.string().min(1).nullable(),
});
export type AssignSupportAppInput = z.infer<typeof assignSupportAppInputSchema>;

export const replySupportInputSchema = z.object({
  threadId: z.string().min(1),
  bodyText: z.string().trim().min(1).max(SUPPORT_BODY_LIMIT),
});
export type ReplySupportInput = z.infer<typeof replySupportInputSchema>;

export const listSupportThreadsInputSchema = z
  .object({
    appId: z.string().min(1).optional(),
    status: z.enum(supportStatuses).optional(),
    query: z.string().trim().max(200).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).max(100000).default(0),
  })
  .default({ limit: 50, offset: 0 });
export type ListSupportThreadsInput = z.infer<typeof listSupportThreadsInputSchema>;

export interface SupportThreadSummary {
  reportId?: string;
  mailSubject?: string;
  id: string;
  appId?: string;
  appSlug?: string;
  appName?: string;
  source: SupportSource;
  /** Absent when there is nobody to write back to. */
  requesterEmail?: string;
  requesterName?: string;
  subject: string;
  status: SupportStatus;
  unreadCount: number;
  lastMessageAt: string;
  updatedAt: string;
  createdAt: string;
}

export interface SupportMessage {
  id: string;
  threadId: string;
  direction: SupportDirection;
  sender?: string;
  recipient?: string;
  to?: string[];
  cc?: string[];
  bodyText: string;
  createdAt: string;
  attachments: SupportAttachmentMeta[];
}

const mailRecipientsPrefix = "mail-recipients:v1:";

export function encodeMailRecipientHeaders(
  recipient: string | null | undefined,
  to?: readonly string[],
  cc?: readonly string[],
): string | null {
  if (!to?.length && !cc?.length) return recipient ?? null;
  return `${mailRecipientsPrefix}${JSON.stringify({ to: to ?? [], cc: cc ?? [] })}`;
}

export function decodeMailRecipientHeaders(value: string | null | undefined): {
  recipient: string | null;
  to?: string[];
  cc?: string[];
} {
  if (!value?.startsWith(mailRecipientsPrefix)) return { recipient: value ?? null };
  try {
    const parsed: unknown = JSON.parse(value.slice(mailRecipientsPrefix.length));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(Reflect.get(parsed, "to")) ||
      !Array.isArray(Reflect.get(parsed, "cc")) ||
      !Reflect.get(parsed, "to").every((address: unknown) => typeof address === "string") ||
      !Reflect.get(parsed, "cc").every((address: unknown) => typeof address === "string")
    )
      return { recipient: value };
    const to = Reflect.get(parsed, "to") as string[];
    const cc = Reflect.get(parsed, "cc") as string[];
    return { recipient: [...to, ...cc].join(", "), to, cc };
  } catch {
    return { recipient: value };
  }
}

export function mailRecipientAddresses(value: string | null | undefined): string[] {
  const decoded = decodeMailRecipientHeaders(value);
  if (decoded.to || decoded.cc) return [...(decoded.to ?? []), ...(decoded.cc ?? [])];
  return (decoded.recipient ?? "").split(",").filter(Boolean);
}

export interface SupportAttachmentMeta {
  id: string;
  messageId: string;
  originalFilename?: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  createdAt: string;
}

export interface SupportThreadDetail extends SupportThreadSummary {
  resolvedAt?: string;
  messages: SupportMessage[];
}

export interface SupportThreadListPage {
  items: SupportThreadSummary[];
  total: number;
}

export interface IngestInboundEmailResult {
  threadId: string;
  messageId: string;
  /** True when the same `Message-ID` had already been stored — the mail
   * platform retried, and this is not a second message. */
  duplicate: boolean;
  newThread: boolean;
}
