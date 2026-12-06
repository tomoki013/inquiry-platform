import { z } from "zod";
import { SUPPORT_BODY_LIMIT, SUPPORT_SUBJECT_LIMIT } from "./support";

const headerText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((value) => !/\p{Cc}/u.test(value));
const mailbox = z
  .email()
  .max(254)
  .refine((value) => !/\p{Cc}/u.test(value));
const recordId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9]+[a-z0-9_-]*$/i);
export const externalMailProject = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/);
const operatorId = z.string().min(1).max(255);
export const externalMailOperators = z.record(externalMailProject, z.array(operatorId).min(1));

const attachmentsInput = z
  .array(
    z
      .object({
        filename: headerText(150).refine((value) => value.length > 0 && !/[/\\]/.test(value)),
        contentType: z.enum(["application/pdf", "image/png", "image/jpeg", "text/plain"]),
        content: z.base64().max(4 * 1024 * 1024),
      })
      .strict(),
  )
  .max(10)
  .optional();

export const externalMailManualInput = z
  .object({
    idempotencyKey: z.uuid(),
    from: mailbox,
    name: headerText(120).optional(),
    organization: headerText(120).optional(),
    inbox: mailbox.optional(),
    receivedAt: z.iso.datetime({ offset: true }).optional(),
    subject: headerText(SUPPORT_SUBJECT_LIMIT),
    bodyText: z.string().min(1).max(SUPPORT_BODY_LIMIT),
    note: z.string().trim().max(SUPPORT_BODY_LIMIT).optional(),
    attachments: attachmentsInput,
  })
  .strict();

export const externalMailReviewInput = z
  .object({
    candidate: z.number().int().min(0).max(9),
    replyTo: mailbox,
    senderName: headerText(120).optional(),
    subject: headerText(SUPPORT_SUBJECT_LIMIT),
    threadId: recordId.optional(),
    categoryId: recordId.optional(),
    attachments: z.array(z.number().int().min(0).max(63)).max(10).default([]),
  })
  .strict();

export interface ExternalMailImportSummary {
  id: string;
  source: "manual" | "eml" | "forwarded" | "direct";
  state: "pending" | "quarantined" | "approved" | "discarded";
  createdAt: string;
  expiresAt: string;
  threadId?: string;
  messageId?: string;
}

export interface ExternalMailReviewActor {
  id: string;
  /** The role on the verified Gateway session. */
  canReview: boolean;
  canQuarantine: boolean;
}

export type ExternalMailImportOperation =
  | { kind: "list" }
  | { kind: "detail"; id: string }
  | { kind: "manual"; input: unknown }
  | { kind: "upload"; id: string; bytes: Uint8Array }
  | { kind: "approve"; id: string; input: unknown }
  | { kind: "discard"; id: string }
  | { kind: "relink"; id: string; threadId: string };

const identity = z
  .object({
    address: mailbox,
    name: headerText(80).refine((value) => !/[<>"\\]/.test(value)),
    replyTo: mailbox.optional(),
    signature: z.string().max(4000).default(""),
    verified: z.literal(true),
  })
  .strict();
export const externalMailIdentities = z.record(externalMailProject, z.array(identity).max(25));

export const externalMailDraftInput = z
  .object({
    id: z.uuid(),
    revision: z.number().int().min(0),
    threadId: recordId.optional(),
    parentId: recordId.optional(),
    from: mailbox,
    replyTo: mailbox.optional(),
    to: z.array(mailbox).max(25).default([]),
    cc: z.array(mailbox).max(25).default([]),
    bcc: z.array(mailbox).max(25).default([]),
    subject: headerText(SUPPORT_SUBJECT_LIMIT),
    bodyText: z.string().max(SUPPORT_BODY_LIMIT),
    includeSignature: z.boolean().default(true),
    attachments: attachmentsInput,
  })
  .strict();

export type ExternalMailOutboundOperation =
  | { kind: "identities" }
  | { kind: "list"; threadId?: string }
  | { kind: "draft"; input: unknown }
  | { kind: "send"; id: string; revision: number }
  | { kind: "retry"; id: string };

export const externalMailDeliveryEvent = z
  .object({
    eventId: recordId,
    type: z.enum([
      "sent",
      "delivered",
      "delivery_delayed",
      "failed",
      "bounced",
      "complained",
      "suppressed",
    ]),
    at: z.iso.datetime({ offset: true }),
    transportId: z.uuid(),
    messageId: z
      .string()
      .max(998)
      .regex(/^<[^<>@\s]+@[^<>@\s]+>$/)
      .optional(),
    recipients: z.array(mailbox).max(75).default([]),
  })
  .strict();

export const externalMailConversationFilters = z.object({
  origin: z.enum(["manual", "forwarded", "eml", "direct", "operator", "web_form"]).optional(),
  unread: z.enum(["true", "false"]).optional(),
});
