import type {
  ActorRef,
  IngestInboundEmailResult,
  Result,
  SupportThreadDetail,
  SupportThreadListPage,
} from "@inquiry-platform/core";
import {
  assignSupportAppInputSchema,
  createSupportMessageInputSchema,
  createSupportThreadInputSchema,
  fail,
  ingestInboundEmailInputSchema,
  listSupportThreadsInputSchema,
  newId,
  nowIso,
  ok,
  replySubject,
  replySupportInputSchema,
  setSupportStatusInputSchema,
} from "@inquiry-platform/core";
import type { AppRepository } from "../db/apps";
import type { AuditRepository } from "../db/audit";
import type { SupportRepository } from "../db/support";
import type { ProjectFeatures } from "../project-features";
import { mailEvent } from "./external-mail-events";
import { internalFailure, notFound, validationFailure } from "./failures";
import type { NotificationHook } from "./notification-service";
import { Scope } from "./scope";
import { findInboundReplyThread, keepingReferences } from "./ticket-threading";

/**
 * Support threads, messages and internal notes.
 *
 * This class **has no mail provider**. That is the point: an internal note is
 * written by `addInternalNote` here, and there is no code path from this file
 * to anything that sends. Replying lives in `ReplyService`, which is the only
 * thing holding a `MailProvider`. A boolean deciding whether a private note
 * gets emailed to a customer would be the worst bug this system could have, so
 * the two capabilities are not in the same object.
 */
export class SupportService {
  constructor(
    private readonly db: D1Database,
    private readonly support: SupportRepository,
    private readonly apps: AppRepository,
    private readonly audit: AuditRepository,
    /**
     * Told about a new ticket after — and only after — its batch committed.
     * Given an id and a kind; see `TicketCreatedRef`. Absent in environments
     * with nothing to notify.
     */
    private readonly notify?: NotificationHook,
    /**
     * Told about a conversation a person just opened, after it committed, so
     * they can be sent a receipt. A callback rather than a mail provider: this
     * class still has no way to send anything itself (see above).
     */
    private readonly opened?: (threadId: string) => void,
    private readonly features?: ProjectFeatures,
    /**
     * Whether `address` is one of this deployment's own (a support, no-reply
     * or report address, the project's included). Mail from one is a copy of
     * what we sent — a reply Cc'd to the support mailbox — never somebody
     * writing in.
     */
    private readonly ownSender?: (address: string, appId: string | undefined) => Promise<boolean>,
    private readonly numberedReceipt?: (appId: string | undefined) => boolean,
    private readonly externalMailEnabled?: (serviceId: string) => boolean,
  ) {}

  private async featureProject(appId: string | undefined) {
    return (
      appId ??
      (await this.db
        .prepare(
          "SELECT COALESCE((SELECT value FROM platform_settings WHERE key='default_service_id'),'unassigned') AS id",
        )
        .first<string>("id")) ??
      undefined
    );
  }

  /**
   * One inbound email, already parsed and flattened to text by the mail Worker.
   *
   * Threading uses Message-ID, with a report ID + sender fallback. Re-delivery
   * of the same message is recognised and answered with the existing ids rather
   * than appending the message twice, because Cloudflare may retry an email
   * Worker and the customer wrote once.
   */
  async ingestInboundEmail(
    raw: unknown,
    actor: ActorRef,
  ): Promise<Result<IngestInboundEmailResult>> {
    const parsed = ingestInboundEmailInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;

    try {
      if (input.messageId) {
        const seen = await this.support.messageExists(input.messageId);
        if (seen) {
          return ok({
            threadId: seen.thread_id,
            messageId: seen.id,
            duplicate: true,
            newThread: false,
          });
        }
      }

      const at = input.receivedAt ?? nowIso();
      const appId = input.appSlug ? (await this.apps.findBySlug(input.appSlug))?.id : undefined;
      if (input.appSlug && !appId) return notFound("Project");
      // Our own mail coming back (a reply copied to the support address) is
      // already in its conversation as the message we sent. Filing it would
      // open a new inquiry from ourselves, or add our words as the person's.
      if (await this.ownSender?.(input.from, appId))
        return fail("FORBIDDEN", "このサービス自身のアドレスから届いたメールは取り込みません。");
      const header = await this.support.matchInboundHeaders(
        input.inReplyTo,
        input.references,
        input.from,
        appId,
      );
      const existingThreadId =
        header.threadId ??
        (header.ambiguous
          ? undefined
          : await findInboundReplyThread(this.db, { ...input, appId }, this.numberedReceipt));

      const threadId = existingThreadId ?? newId();
      const messageId = newId();
      const statements: D1PreparedStatement[] = [];
      const received = input.subject.trim();

      const existing = existingThreadId ? await this.support.findThread(existingThreadId) : null;
      if (existingThreadId && (!existing || (appId && existing.app_id !== appId))) {
        return notFound("問い合わせ");
      }
      const serviceId = existing?.service_id ?? (await this.featureProject(appId));
      const config = this.features?.(serviceId, existing?.report_id ? "report" : "inquiry");
      if (config?.enabled === false || config?.inbound === false)
        return fail("FORBIDDEN", "この受付先ではメールの取り込みを利用できません。");
      if (header.ambiguous)
        return fail("CONFLICT", "返信先の会話を確認してください。", { threading: "review" });
      if (!existingThreadId && config?.newFromEmail === false)
        return fail("FORBIDDEN", "メールからの新規問い合わせ受付は無効です。");

      const sent =
        existing && !existing.report_id && this.numberedReceipt?.(existing.app_id ?? undefined)
          ? await this.support.lastOutboundSubject(threadId)
          : null;
      const restored = sent?.subject;
      if (!existingThreadId) {
        statements.push(
          this.support.insertThreadStatement({
            id: threadId,
            appId,
            source: "email",
            requesterEmail: input.from,
            requesterName: input.requesterName,
            subject: input.subject.trim().length > 0 ? input.subject.trim() : "(件名なし)",
            at,
          }),
        );
      }

      if (existing && (existing.status === "resolved" || existing.status === "pending_user")) {
        statements.push(this.support.statusStatement(existing.id, "open"));
      }

      statements.push(
        this.support.insertMessageStatement({
          id: messageId,
          threadId,
          direction: "inbound",
          providerMessageId: input.messageId,
          inReplyTo: input.inReplyTo,
          sender: input.from,
          // All of To and Cc, not just our own address: a reply-all is
          // worked out from this message later.
          recipient: input.recipients.length ? input.recipients.join(", ") : input.to,
          toAddresses: input.toAddresses,
          ccAddresses: input.ccAddresses,
          bodyText: input.bodyText,
          at,
        }),
        this.support.touchThreadStatement(threadId, "inbound", at),
        ...this.support.mailSubjectStatements(
          messageId,
          threadId,
          restored ? replySubject(restored) : received,
          {
            conversation:
              restored ??
              (existing ? conversationSubject(received, existing.mail_subject) : undefined),
            // A newer operator reply can commit while this mail is being ingested.
            lastOutboundId: restored ? sent?.id : undefined,
          },
        ),
        this.audit.statement({
          actor,
          action: "support.received",
          targetType: "support_thread",
          targetId: threadId,
          // Never the address or the body. Whether it opened a thread, and how
          // long the message was, is all an audit trail needs.
          metadata: {
            newThread: !existingThreadId,
            source: "email",
            length: input.bodyText.length,
          },
        }),
      );

      if (!existingThreadId)
        statements.push(
          ...(this.notify?.statements?.({
            ticketId: threadId,
            appId: serviceId,
            category: "inquiry",
            channels: { email: false },
          }) ?? []),
        );
      // A person writing again. A project with external mail has its own
      // event for this; every other project tells the hub directly. An
      // auto-reply (out of office) is not news to anybody.
      const reply =
        existingThreadId && serviceId && !this.externalMailEnabled?.(serviceId) && !input.automated
          ? {
              threadId,
              messageId,
              appId: serviceId,
              category: existing?.report_id ? ("report" as const) : ("inquiry" as const),
            }
          : null;
      if (existingThreadId && serviceId && this.externalMailEnabled?.(serviceId))
        statements.push(mailEvent(this.db, serviceId, "reply_received", messageId, threadId));
      if (reply) statements.push(...(this.notify?.replyStatements?.(reply) ?? []));
      await this.db.batch(statements);
      if (reply) this.notify?.reply?.(reply);
      // The operator already receives the inbound email. Send only the
      // non-email channels configured for the project.
      if (!existingThreadId) {
        this.notify?.({
          ticketId: threadId,
          appId: serviceId,
          category: "inquiry",
          channels: { email: false },
        });
        if (
          !input.automated &&
          !input.inReplyTo &&
          !input.references.length &&
          config?.receipt !== false
        )
          this.opened?.(threadId);
      }
      return ok({ threadId, messageId, duplicate: false, newThread: !existingThreadId });
    } catch (error) {
      return internalFailure("support.ingestInboundEmail", error);
    }
  }

  /** A project's web support form, and anything else that starts a conversation
   * without an email round trip. */
  async createThread(
    raw: unknown,
    actor: ActorRef,
    beforeCreate?: (db: D1Database, id: string) => D1PreparedStatement,
  ): Promise<Result<SupportThreadDetail>> {
    const parsed = createSupportThreadInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;

    try {
      // The form's request id travels as `providerMessageId`. Now that the
      // submission is accepted only once this row exists, the sender's client
      // may retry a request whose response was lost — and one press must be
      // one ticket, with one notification.
      if (input.providerMessageId) {
        const seen = await this.support.messageExists(input.providerMessageId);
        if (seen) return await this.detail(seen.thread_id);
      }

      const appId = input.appSlug ? (await this.apps.findBySlug(input.appSlug))?.id : undefined;
      if (input.appSlug && !appId) return notFound("Project");
      const serviceId = await this.featureProject(appId);
      const config = this.features?.(serviceId, "inquiry");
      if (config?.enabled === false) return fail("FORBIDDEN", "問い合わせ受付は無効です。");
      const at = input.createdAt ?? nowIso();
      const threadId = newId();
      const messageId = newId();

      await this.db.batch([
        this.support.insertThreadStatement({
          id: threadId,
          appId,
          source: input.source,
          requesterEmail: input.requesterEmail,
          requesterName: input.requesterName,
          subject: input.subject.trim().length > 0 ? input.subject.trim() : "(件名なし)",
          at,
        }),
        this.support.insertMessageStatement({
          id: messageId,
          threadId,
          direction: "inbound",
          providerMessageId: input.providerMessageId,
          inReplyTo: input.inReplyTo,
          sender: input.sender ?? input.requesterEmail,
          recipient: input.recipient,
          bodyText: input.bodyText,
          at,
        }),
        this.support.touchThreadStatement(threadId, "inbound", at),
        this.audit.statement({
          actor,
          action: "support.received",
          targetType: "support_thread",
          targetId: threadId,
          metadata: { newThread: true, source: input.source, length: input.bodyText.length },
        }),
        ...(this.notify?.statements?.({
          ticketId: threadId,
          appId: serviceId,
          category: "inquiry",
        }) ?? []),
        ...(beforeCreate ? [beforeCreate(this.db, threadId)] : []),
      ]);

      this.notify?.({ ticketId: threadId, appId: serviceId, category: "inquiry" });
      // Only a person's own form. A thread an operator opens on someone's
      // behalf is not something to confirm receipt of.
      if (input.source === "web_form" && input.requesterEmail && config?.receipt !== false)
        this.opened?.(threadId);
      return await this.detail(threadId);
    } catch (error) {
      if (input.providerMessageId) {
        const seen = await this.support.messageExists(input.providerMessageId).catch(() => null);
        if (seen) {
          const existing = await this.support.findThread(seen.thread_id);
          const app = input.appSlug ? await this.apps.findBySlug(input.appSlug) : null;
          if (existing && existing.app_id === (app?.id ?? null)) return this.detail(seen.thread_id);
        }
      }
      return internalFailure("support.createThread", error);
    }
  }

  /** A message on an existing thread from a caller that is not the mail path —
   * used by the support form when a person writes again with the same
   * reference. Never sends anything. */
  async addMessage(raw: unknown, _actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    const parsed = createSupportMessageInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;

    try {
      if (!(await this.support.findThread(input.threadId))) return notFound("問い合わせ");
      const at = input.createdAt ?? nowIso();
      await this.db.batch([
        this.support.insertMessageStatement({
          id: newId(),
          threadId: input.threadId,
          direction: input.direction,
          providerMessageId: input.providerMessageId,
          inReplyTo: input.inReplyTo,
          sender: input.sender,
          recipient: input.recipient,
          bodyText: input.bodyText,
          at,
        }),
        this.support.touchThreadStatement(input.threadId, input.direction, at),
      ]);
      return await this.detail(input.threadId);
    } catch (error) {
      return internalFailure("support.addMessage", error);
    }
  }

  /**
   * A note only the operator sees.
   *
   * Its own method, on the class that has no mail provider. Direction
   * `internal_note` keeps it in the same timeline as the conversation, and the
   * thread's `last_message_at` is deliberately not moved — writing a note to
   * yourself is not activity on the customer's side.
   */
  async addInternalNote(raw: unknown, actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    const parsed = replySupportInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;

    try {
      if (!(await this.support.findThread(input.threadId))) return notFound("問い合わせ");
      const at = nowIso();
      await this.db.batch([
        this.support.insertMessageStatement({
          id: newId(),
          threadId: input.threadId,
          direction: "internal_note",
          sender: actor.id,
          bodyText: input.bodyText,
          at,
        }),
        this.support.touchThreadStatement(input.threadId, "internal_note", at),
        this.audit.statement({
          actor,
          action: "support.internal_note_added",
          targetType: "support_thread",
          targetId: input.threadId,
          metadata: { length: input.bodyText.length },
        }),
      ]);
      return await this.detail(input.threadId);
    } catch (error) {
      return internalFailure("support.addInternalNote", error);
    }
  }

  async list(raw: unknown, scope: Scope = Scope.all): Promise<Result<SupportThreadListPage>> {
    const parsed = listSupportThreadsInputSchema.safeParse(raw ?? {});
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      return ok(await this.support.list(parsed.data, scope));
    } catch (error) {
      return internalFailure("support.list", error);
    }
  }

  async detail(threadId: string): Promise<Result<SupportThreadDetail>> {
    try {
      const found = await this.support.detail(threadId);
      return found ? ok(found) : notFound("問い合わせ");
    } catch (error) {
      return internalFailure("support.detail", error);
    }
  }

  async setStatus(raw: unknown, actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    const parsed = setSupportStatusInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;

    try {
      const thread = await this.support.findThread(input.threadId);
      if (!thread) return notFound("問い合わせ");
      if (thread.status === input.status) return await this.detail(input.threadId);

      await this.db.batch([
        this.support.statusStatement(input.threadId, input.status),
        this.audit.statement({
          actor,
          action: "support.status_changed",
          targetType: "support_thread",
          targetId: input.threadId,
          metadata: { from: thread.status, to: input.status },
        }),
      ]);
      return await this.detail(input.threadId);
    } catch (error) {
      return internalFailure("support.setStatus", error);
    }
  }

  async assignApp(raw: unknown, actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    const parsed = assignSupportAppInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;

    try {
      const thread = await this.support.findThread(input.threadId);
      if (!thread) return notFound("問い合わせ");
      if (input.appId && !(await this.apps.findById(input.appId))) return notFound("アプリ");
      const storage = await this.db
        .prepare(
          "SELECT 1 FROM project_storage WHERE project_id IN (COALESCE(?,(SELECT value FROM platform_settings WHERE key='default_service_id'),'unassigned'),?)",
        )
        .bind(thread.app_id, input.appId ?? null)
        .first();
      if (storage && (thread.app_id ?? undefined) !== input.appId)
        return {
          ok: false,
          error: { code: "CONFLICT", message: "Project を跨ぐ移管は専用の移行手順が必要です。" },
        };

      await this.db.batch([
        this.support.assignAppStatement(input.threadId, input.appId),
        this.audit.statement({
          actor,
          action: "support.app_assigned",
          targetType: "support_thread",
          targetId: input.threadId,
          metadata: { appId: input.appId ?? "none" },
        }),
      ]);
      return await this.detail(input.threadId);
    } catch (error) {
      return internalFailure("support.assignApp", error);
    }
  }

  /** Used by the reply path to refuse a send into a thread that should not get
   * one. Exported here so `ReplyService` does not need the repository. */
  async threadForReply(threadId: string) {
    return await this.support.findThread(threadId);
  }

  async countOpen(): Promise<number> {
    return await this.support.countOpen();
  }

  async hasAnyThread(): Promise<boolean> {
    return (await this.support.countAll()) > 0;
  }
}

/**
 * The conversation's subject after the person's mail `received` arrives: theirs,
 * as a mail client would answer it. A reference the conversation carried
 * (ticket number, receipt or report ID) and their client dropped is put back at
 * the end — it is what files a later reply that also lost its headers. An
 * empty subject leaves the conversation's as it was.
 */
export function conversationSubject(
  received: string,
  previous: string | null | undefined,
): string | undefined {
  return received ? keepingReferences(received, previous) : undefined;
}
