import { z } from "zod";
import type { SupportSource } from "./support";

/**
 * Replying to a support thread through the Operator API.
 *
 * Three rules shape this file, and they are all about not losing or misdirecting
 * somebody's words:
 *
 * 1. **The browser never says who the mail goes to.** `sendSupportReply` takes a
 *    thread id and a body. Recipient, sender, subject and the threading headers
 *    are built in Admin Core from the thread — a tampered request cannot
 *    redirect a reply.
 * 2. **A draft outlives everything except a successful send.** Autosaved,
 *    restored on reopen, and deleted only after the provider has accepted the
 *    mail. A failed send keeps it.
 * 3. **An internal note is a different method, not a flag.** See
 *    `AdminCoreApi.addSupportMessage` and `sendSupportReply`: there is no
 *    parameter that turns one into the other, because a boolean that decides
 *    whether a private note gets emailed to a customer is one typo away from
 *    the worst bug this system could have.
 */

/** Classification only — not every category needs a template to exist. */
export const replyTemplateCategories = [
  "general",
  "acknowledgement",
  "investigating",
  "need_more_information",
  "known_issue",
  /** Working as intended, and said so. Distinct from `known_issue`, which
   * concedes a problem: answering "that is the current behaviour" as though it
   * were a known fault is a different thing to tell somebody. */
  "expected_behavior",
  "feature_request",
  "planned_update",
  "resolved",
  "update_completed",
  "purchase",
  "other",
] as const;
export type ReplyTemplateCategory = (typeof replyTemplateCategories)[number];

/**
 * The only substitutions a template may contain.
 *
 * Small on purpose. `userName` is filled **only** from a name the person typed
 * into the support form — never derived from the address, because
 * `alex123@example.com` is not evidence that anybody is called Alex, and
 * guessing it into a greeting is worse than having no greeting.
 */
export const replyTemplateVariables = ["appName", "userName", "supportUrl"] as const;
export type ReplyTemplateVariable = (typeof replyTemplateVariables)[number];

const VARIABLE_PATTERN = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;

/** Every `{{name}}` still standing in a body, in order of appearance. */
export function unresolvedVariables(body: string): string[] {
  const found: string[] = [];
  for (const match of body.matchAll(VARIABLE_PATTERN)) {
    const name = match[1];
    if (name && !found.includes(name)) found.push(name);
  }
  return found;
}

/** `{{userName|お客様}}`: the value, or the text after `|` when there is none. */
const FALLBACK_PATTERN = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\|([^{}\n]*)\}\}/g;

/**
 * Fills what it can and leaves the rest standing.
 *
 * Leaving `{{userName}}` visible is deliberate: `sendSupportReply` refuses a
 * body that still contains one, so an unknown name stops the mail instead of
 * shipping a literal `{{userName}}` to a customer. A template that has words
 * for the unknown case says so itself: `{{userName|お客様}}` never stands.
 */
export function renderTemplate(
  body: string,
  values: Partial<Record<ReplyTemplateVariable, string | undefined>>,
): string {
  const filled = (name: string): string | undefined => {
    const value = values[name as ReplyTemplateVariable];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  return body
    .replace(
      FALLBACK_PATTERN,
      (_whole, name: string, fallback: string) => filled(name) ?? fallback.trim(),
    )
    .replace(VARIABLE_PATTERN, (whole, name: string) => filled(name) ?? whole);
}

/**
 * `Re:` in front of a subject, unless it already starts with a reply prefix —
 * then it is answered as it stands, the way mail clients do. A prefix is never
 * rewritten or folded: `RE: Re: 件名` stays `RE: Re: 件名`, and `返信: 件名`
 * stays `返信: 件名`.
 *
 * Recognised: English and the localised prefixes (`AW:`, `SV:`, `返信:`,
 * `回复:` …), any case, half- or full-width letters and colon, with or without a
 * `[n]` / `(n)` counter. `Fwd:` is not one: a forward is a different message,
 * so its reply is `Re: Fwd: …`.
 */
const REPLY_PREFIX =
  /^[\s\u3000]*(?:[rRｒＲ][eEｅＥ]|aw|sv|antw|返信|回复|回覆|回信|답장)[\s\u3000]*(?:\[\d+\]|\(\d+\)|［\d+］|（\d+）)?[\s\u3000]*[:：]/i;

export function replySubject(subject: string): string {
  const trimmed = subject.trim();
  if (trimmed.length === 0) return "Re:";
  return REPLY_PREFIX.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

/** Used when a thread has no subject of its own and no template chose one. */
export const DEFAULT_REPLY_SUBJECT = "お問い合わせいただいた件について";

/**
 * The subject a reply actually goes out with, before an operator changes it.
 *
 * The rule is a mail client's: `Re:` and the subject of the conversation's
 * latest mail. `mailSubject` is that subject — whatever the person last sent,
 * or whatever we last sent (an operator's own subject included, since that is
 * what the person now sees). Echoing it is what keeps the answer in the
 * conversation they know, so a template does not get to override it.
 *
 * Before any mail has gone either way there is nothing to echo:
 *
 * - a mail inquiry echoes the subject the person wrote (`subject`);
 * - a form submission has no message of theirs to reply to, and its `subject`
 *   is a heading for the operator (`[category] requestId`, a form topic) that
 *   would read as `Re: [bug] 8f21c…` in their inbox. So it is chosen rather
 *   than echoed: the template's, when one was used, and a plain default
 *   otherwise. Once the receipt or the first reply has gone, that subject is
 *   `mailSubject` and the usual rule applies.
 */
export function replySubjectFor(
  thread: { subject: string; source: SupportSource; mailSubject?: string },
  templateSubject?: string,
): string {
  if (thread.mailSubject?.trim()) return replySubject(thread.mailSubject);
  if (thread.source === "email") return replySubject(thread.subject);
  const chosen = templateSubject?.trim();
  return chosen && chosen.length > 0 ? chosen : DEFAULT_REPLY_SUBJECT;
}

// ---- Templates ----------------------------------------------------------

export interface ReplyTemplate {
  id: string;
  /** Stable handle a seed can re-run against. Never changes. */
  key: string;
  name: string;
  category: ReplyTemplateCategory;
  /** `undefined` means the template is shared by every app. */
  appId?: string;
  appSlug?: string;
  /** Offered as the reply's subject, and used only when the thread has none of
   * its own — see `replySubjectFor`. Absent means the default is used. */
  subject?: string;
  body: string;
  /** Legacy setting kept for stored templates. Signatures now always apply at send time. */
  includeSignature: boolean;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export const TEMPLATE_BODY_LIMIT = 20_000;
const SUBJECT_LIMIT = 200;

export const createReplyTemplateInputSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/, "lowercase words joined by underscores"),
  name: z.string().trim().min(1).max(160),
  category: z.enum(replyTemplateCategories),
  appId: z.string().min(1).optional(),
  subject: z.string().trim().max(SUBJECT_LIMIT).optional(),
  body: z.string().min(1).max(TEMPLATE_BODY_LIMIT),
  includeSignature: z.boolean().default(true),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(9999).default(0),
});
export type CreateReplyTemplateInput = z.infer<typeof createReplyTemplateInputSchema>;

export const updateReplyTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  category: z.enum(replyTemplateCategories).optional(),
  /** `null` moves the template back to the shared scope. */
  appId: z.string().min(1).nullable().optional(),
  /** `null` clears it, which puts the default back. */
  subject: z.string().trim().max(SUBJECT_LIMIT).nullable().optional(),
  body: z.string().min(1).max(TEMPLATE_BODY_LIMIT).optional(),
  includeSignature: z.boolean().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
});
export type UpdateReplyTemplateInput = z.infer<typeof updateReplyTemplateInputSchema>;

export const listReplyTemplatesInputSchema = z
  .object({
    /** Narrows to this app's templates plus the shared ones — what the
     * composer shows while a thread is open. */
    forAppId: z.string().min(1).optional(),
    includeInactive: z.boolean().default(false),
  })
  .default({ includeInactive: false });
export type ListReplyTemplatesInput = z.infer<typeof listReplyTemplatesInputSchema>;

export const applyTemplateInputSchema = z.object({
  threadId: z.string().min(1),
  templateId: z.string().min(1),
});
export type ApplyTemplateInput = z.infer<typeof applyTemplateInputSchema>;

export interface AppliedTemplate {
  /** Variables filled. The signature is added separately at send time. */
  bodyText: string;
  /** Still standing after rendering. A non-empty list blocks sending. */
  unresolved: string[];
  /** What the reply's subject becomes if this template is the one sent. Already
   * resolved against the thread, so the composer can show it rather than
   * guessing at the rule. */
  subject: string;
}

// ---- Drafts -------------------------------------------------------------

export interface SupportDraft {
  threadId: string;
  bodyText: string;
  updatedAt: string;
}

export const saveSupportDraftInputSchema = z.object({
  threadId: z.string().min(1),
  bodyText: z.string().max(TEMPLATE_BODY_LIMIT),
});
export type SaveSupportDraftInput = z.infer<typeof saveSupportDraftInputSchema>;

// ---- Sending ------------------------------------------------------------

export const supportReplySubjectSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\r\n]+$/);

export const sendSupportReplyInputSchema = z.object({
  threadId: z.string().min(1),
  bodyText: z.string().trim().min(1).max(TEMPLATE_BODY_LIMIT),
  /** Minted by the browser once per composed reply and reused across retries.
   * Backend-enforced: a double-clicked button, or a retried fetch, produces one
   * mail. */
  idempotencyKey: z.string().trim().min(8).max(200),
  /** Required to reply into a thread somebody had marked resolved — the UI asks
   * first, and sending reopens it. */
  reopenIfResolved: z.boolean().default(false),
  /** The template the operator inserted, if any. An **id**, never a subject:
   * Admin Core looks the subject up itself, so the rule about what a browser
   * may decide — a body and nothing else — still holds. */
  templateId: z.string().min(1).optional(),
});
export type SendSupportReplyInput = z.infer<typeof sendSupportReplyInputSchema>;

// ---- Signatures ---------------------------------------------------------

export interface AppMailSettings {
  /** `undefined` is the deployment-wide default, used by any app with none of its
   * own and by threads not linked to an app. */
  appId?: string;
  signatureText: string;
  /** The project's own sender display name; `undefined` uses the deployment's. */
  fromName?: string;
  updatedAt: string;
}

export const setAppMailSettingsInputSchema = z.object({
  appId: z.string().min(1).nullable(),
  signatureText: z.string().max(2000),
  /** One line, at most 80 characters. Empty clears it (the deployment's name is
   * used); absent leaves the stored name as it is. */
  fromName: z
    .string()
    .trim()
    .max(80)
    .regex(/^[^\r\n<>"]*$/)
    .optional(),
});
export type SetAppMailSettingsInput = z.infer<typeof setAppMailSettingsInputSchema>;
