import type {
  ActorRef,
  AppliedTemplate,
  AppMailSettings,
  ReplyTemplate,
  Result,
  SupportDraft,
  SupportThreadDetail,
} from "@inquiry-platform/core";
import {
  applyTemplateInputSchema,
  createReplyTemplateInputSchema,
  fail,
  listReplyTemplatesInputSchema,
  mailRecipientAddresses,
  newId,
  nowIso,
  ok,
  renderTemplate,
  replySubjectFor,
  saveSupportDraftInputSchema,
  sendSupportReplyInputSchema,
  setAppMailSettingsInputSchema,
  type Ticket,
  unresolvedVariables,
  updateReplyTemplateInputSchema,
} from "@inquiry-platform/core";
import type { MailProvider } from "@inquiry-platform/notification/mail";
import type { AppRepository } from "../db/apps";
import type { AuditRepository } from "../db/audit";
import type { SupportRepository } from "../db/support";
import type { ProjectMailSettings, TemplateRepository } from "../db/templates";
import type { ProjectFeatures } from "../project-features";
import { isProjectSender, type ProjectMailDelivery } from "../project-mail";
import { internalFailure, notFound, validationFailure } from "./failures";
import { sha256Hex } from "./identity";
import type { SupportService } from "./support-service";
import { TicketService } from "./ticket-service";
import { keepingReferences, ticketNumbersFromReply } from "./ticket-threading";

/**
 * Web-form threads from the last day still owed a receipt: nobody has written
 * to them and no receipt was recorded. Mail threads are not retried — whether
 * one was machine-sent is known only while it is being ingested. `__PROJECT__`
 * is where aggregate storage adds its project join condition.
 */
export const INQUIRY_RECEIPT_RETRY_SQL = `SELECT t.id FROM support_threads t
  WHERE t.source='web_form' AND t.requester_email<>'' AND t.status='open' AND t.created_at>=?
  AND NOT EXISTS (SELECT 1 FROM support_messages x WHERE x.thread_id=t.id AND x.direction='outbound' __PROJECT__)
  AND NOT EXISTS (SELECT 1 FROM support_reply_sends x WHERE x.idempotency_key='inquiry-receipt-'||t.id __PROJECT__)
  AND NOT EXISTS (SELECT 1 FROM reports x WHERE x.support_thread_id=t.id __PROJECT__)
  ORDER BY t.created_at LIMIT 25`;

const COPY_ADDRESS = /^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/;

/** An operator's own To, Cc and subject for one reply. Shape and permission
 * are checked by the caller (`ProjectOperator`); what an address may be is
 * checked here, where the support addresses are known. */
export interface ReplyOverrides {
  to?: string[];
  cc?: string[];
  subject?: string;
  /** One of the project's listed senders (`isProjectSender`). */
  from?: { address: string; name?: string };
  signature?: string;
}

const SENDER_NAME = /^[^\r\n<>"]{1,80}$/;

/** What a reply goes out with, before any override. */
export interface ReplyEnvelope {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
}

/** The thread fields an envelope is worked out from. `id` is null for a
 * report whose conversation has not been opened yet. */
export interface EnvelopeThread {
  id: string | null;
  app_id: string | null;
  source: string;
  subject: string;
  mail_subject: string | null;
  requester_email: string;
  report_id?: string | null;
}

const lower = (address: string) => address.trim().toLowerCase();

/** The generic receipt's subject, the number where the project's route puts it. */
function receiptSubject(
  subject: string,
  number: string | undefined,
  at: "start" | "end" | undefined,
): string {
  return withReceiptNumber(`お問い合わせを受け付けました: ${subject}`, number, at);
}

export function withReceiptNumber(
  subject: string,
  number: string | undefined,
  at: "start" | "end" | undefined,
): string {
  if (!number || ticketNumbersFromReply(subject, "").includes(number)) return subject;
  return at === "end" ? `${subject} [${number}]` : `[${number}] ${subject}`;
}

export interface ReplyAddresses {
  supportEmail: string;
  fromName: string;
  defaultSupportUrl: string;
  /** The deployment's fallback signature, used when no `app_mail_settings`
   * row applies. Empty means none. */
  defaultSignature: string;
  /** Older signatures to strip from drafts; see `Branding.legacySignatures`. */
  legacySignatures: readonly string[];
  /** See `Branding.replyClosing`. */
  replyClosing?: string;
  /** This deployment's other addresses (no-reply, report), never copied on a reply. */
  ownAddresses?: readonly string[];
  /** Project-scoped overrides from the platform's mail settings repository. */
  resolve?: (appId: string | undefined) => Promise<ProjectMailSettings>;
  delivery?: (appId: string | undefined) => ProjectMailDelivery;
  features?: ProjectFeatures;
  /** For projects whose tickets another platform holds. Each answers
   * `null`/`undefined` for a ticket of ours. */
  tickets?: {
    forReply(threadId: string): Promise<{ ticket: Ticket | null } | null>;
    number(appId: string | null, threadId: string): Promise<string | null | undefined>;
    change(raw: unknown, actor: ActorRef): Promise<Result<unknown>>;
    /** Something was sent on a conversation of this project. */
    sent(appId: string | null): void;
  };
}

/**
 * Writing back to somebody who wrote in.
 *
 * The only class in Admin Core that holds a {@link MailProvider}. Everything
 * about *where* a reply goes is derived here from the thread — the browser
 * sends a thread id and a body and nothing else, so a tampered request cannot
 * redirect a reply to another address or forge a sender.
 *
 * The ordering in `send` is the whole safety story:
 *
 *   idempotency check → validate → **provider** → record + delete draft
 *
 * The draft is deleted last and only on success, so a provider that times out
 * leaves the operator's text exactly where they left it.
 */
export class ReplyService {
  constructor(
    private readonly db: D1Database,
    private readonly support: SupportRepository,
    private readonly supportService: SupportService,
    private readonly templates: TemplateRepository,
    private readonly apps: AppRepository,
    private readonly audit: AuditRepository,
    private readonly mail: MailProvider,
    private readonly addresses: ReplyAddresses,
  ) {}

  get mailConfigured(): boolean {
    return this.mail.configured;
  }

  mailConfiguredForApp(appId: string): boolean {
    return (this.addresses.delivery?.(appId)?.mail ?? this.mail).configured;
  }

  private featuresFor(thread: { service_id: string; report_id: string | null }) {
    return this.addresses.features?.(thread.service_id, thread.report_id ? "report" : "inquiry");
  }

  private async addressesFor(appId: string | undefined, isReport = false) {
    const override = (await this.addresses.resolve?.(appId)) ?? {};
    const delivery = this.addresses.delivery?.(appId);
    return {
      supportEmail: delivery?.supportEmail ?? override.supportEmail ?? this.addresses.supportEmail,
      fromName: override.fromName ?? this.addresses.fromName,
      defaultSignature: delivery?.defaultSignature ?? this.addresses.defaultSignature,
      defaultSupportUrl: delivery?.supportUrl ?? this.addresses.defaultSupportUrl,
      replyClosing: (delivery?.replyClosing ?? this.addresses.replyClosing ?? "").trim(),
      receiptClosing: delivery?.receiptClosing !== false,
      mail: delivery?.mail ?? this.mail,
      /** Copy every operator reply to `supportEmail` (`replyCcSupport`). */
      ccSupport:
        delivery?.replyCcSupport === true || (!isReport && delivery?.replyCcSupport === "inquiry"),
    };
  }

  // ---- drafts ------------------------------------------------------------

  async getDraft(threadId: string): Promise<Result<SupportDraft | null>> {
    try {
      const thread = await this.support.findThread(threadId);
      if (!thread) return notFound("問い合わせ");
      if (this.featuresFor(thread)?.drafts === false)
        return fail("FORBIDDEN", "下書きは無効です。");
      const draft = await this.support.draft(threadId);
      return ok(
        draft
          ? { ...draft, bodyText: await this.withoutSignature(threadId, draft.bodyText) }
          : null,
      );
    } catch (error) {
      return internalFailure("reply.getDraft", error);
    }
  }

  /**
   * Autosaved from the composer.
   *
   * Deliberately **not** audited on every keystroke-debounced write: a log line
   * per few hundred milliseconds of typing would bury the entries that matter
   * and would be a running record of somebody composing. The send is audited;
   * the drafting is not.
   */
  async saveDraft(
    raw: unknown,
    createBy?: ActorRef,
    reportId?: string,
  ): Promise<Result<SupportDraft>> {
    const parsed = saveSupportDraftInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const thread = await this.support.findThread(parsed.data.threadId);
      if (!thread) return notFound("問い合わせ");
      if (this.featuresFor(thread)?.drafts === false)
        return fail("FORBIDDEN", "下書きは無効です。");
      if (createBy) {
        if ((thread.report_id ?? undefined) !== reportId) return notFound("会話");
        const features = this.featuresFor(thread);
        if (features?.enabled === false || features?.reply === false)
          return fail("FORBIDDEN", "返信は無効です。");
        if (!thread.requester_email) return fail("CONFLICT", "返信先が登録されていません。");
        const body = await this.withoutSignature(thread.id, parsed.data.bodyText);
        if (!body.trim()) return fail("VALIDATION_ERROR", "返信本文を入力してください。");
        const saved = await this.support.saveDraft(
          thread.id,
          body,
          this.audit.statement(
            {
              actor: createBy,
              action: "reply.draft_created",
              targetType: reportId ? "report" : "support_thread",
              targetId: reportId ?? thread.id,
            },
            true,
          ),
        );
        return saved ? ok(saved) : fail("CONFLICT", "既存の下書きを管理画面で確認してください。");
      }
      return ok(
        await this.support.saveDraft(
          parsed.data.threadId,
          await this.withoutSignature(parsed.data.threadId, parsed.data.bodyText),
        ),
      );
    } catch (error) {
      return internalFailure("reply.saveDraft", error);
    }
  }

  async deleteDraft(threadId: string): Promise<Result<null>> {
    try {
      const thread = await this.support.findThread(threadId);
      if (thread && this.featuresFor(thread)?.drafts === false)
        return fail("FORBIDDEN", "下書きは無効です。");
      await this.db.batch([this.support.deleteDraftStatement(threadId)]);
      return ok(null);
    } catch (error) {
      return internalFailure("reply.deleteDraft", error);
    }
  }

  // ---- templates ---------------------------------------------------------

  async listTemplates(raw: unknown): Promise<Result<ReplyTemplate[]>> {
    const parsed = listReplyTemplatesInputSchema.safeParse(raw ?? {});
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      return ok(await this.templates.list(parsed.data));
    } catch (error) {
      return internalFailure("reply.listTemplates", error);
    }
  }

  async getTemplate(templateId: string): Promise<Result<ReplyTemplate>> {
    try {
      const found = await this.templates.find(templateId);
      return found ? ok(found) : notFound("定型文");
    } catch (error) {
      return internalFailure("reply.getTemplate", error);
    }
  }

  async createTemplate(raw: unknown, actor: ActorRef): Promise<Result<ReplyTemplate>> {
    const parsed = createReplyTemplateInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      if (await this.templates.findByKey(parsed.data.key)) {
        return fail("CONFLICT", `key "${parsed.data.key}" はすでに使われています。`);
      }
      const id = await this.templates.insert(parsed.data);
      await this.db.batch([
        this.audit.statement({
          actor,
          action: "reply_template.created",
          targetType: "system",
          targetId: id,
          metadata: { key: parsed.data.key, category: parsed.data.category },
        }),
      ]);
      return await this.getTemplate(id);
    } catch (error) {
      return internalFailure("reply.createTemplate", error);
    }
  }

  async updateTemplate(
    templateId: string,
    raw: unknown,
    actor: ActorRef,
  ): Promise<Result<ReplyTemplate>> {
    const parsed = updateReplyTemplateInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const existing = await this.templates.find(templateId);
      if (!existing) return notFound("定型文");
      await this.templates.update(templateId, parsed.data);
      await this.db.batch([
        this.audit.statement({
          actor,
          action: "reply_template.updated",
          targetType: "system",
          targetId: templateId,
          metadata: { key: existing.key, fields: Object.keys(parsed.data).sort().join(",") },
        }),
      ]);
      return await this.getTemplate(templateId);
    } catch (error) {
      return internalFailure("reply.updateTemplate", error);
    }
  }

  async deactivateTemplate(templateId: string, actor: ActorRef): Promise<Result<ReplyTemplate>> {
    try {
      const existing = await this.templates.find(templateId);
      if (!existing) return notFound("定型文");
      await this.templates.deactivate(templateId);
      await this.db.batch([
        this.audit.statement({
          actor,
          action: "reply_template.deactivated",
          targetType: "system",
          targetId: templateId,
          metadata: { key: existing.key },
        }),
      ]);
      return await this.getTemplate(templateId);
    } catch (error) {
      return internalFailure("reply.deactivateTemplate", error);
    }
  }

  /**
   * A project's own report receipt, when its mail route names a template for
   * it: the template must be active and belong to that project, and render
   * with nothing left to fill (`{{reportId}}` is the receipt ID). Anything
   * else answers `null`, and the caller sends the generic receipt — a receipt
   * is never withheld over its wording.
   */
  async projectReportReceipt(
    threadId: string,
    reportId: string,
  ): Promise<{ body: string; subject?: string } | null> {
    const thread = await this.support.findThread(threadId);
    return thread?.app_id
      ? this.reportReceipt(thread.app_id, reportId, thread.requester_name ?? undefined)
      : null;
  }

  async reportReceipt(
    appId: string,
    reportId: string,
    userName?: string,
  ): Promise<{ body: string; subject?: string } | null> {
    const key = this.addresses.delivery?.(appId)?.reportReceiptTemplate;
    if (!key) return null;
    const template = await this.templates.findByKey(key);
    if (!template?.isActive || template.appId !== appId) return null;
    const app = await this.apps.findById(appId);
    const values = {
      appName: app?.name ?? undefined,
      userName,
      supportUrl: app?.support_url ?? (await this.addressesFor(appId)).defaultSupportUrl,
    };
    const render = (text: string) =>
      renderTemplate(text, values).replace(/\{\{\s*reportId\s*\}\}/g, reportId);
    const body = render(template.body);
    if (unresolvedVariables(body).length > 0 || !body.trim()) return null;
    const subject = template.subject ? render(template.subject) : undefined;
    return { body, ...(subject && unresolvedVariables(subject).length === 0 ? { subject } : {}) };
  }

  /**
   * The receipt a person gets when they open a conversation: by the web form,
   * or by a new mail that is not machine-sent (`SupportService` decides that
   * and only calls in for those).
   *
   * Sent at most once per thread (the idempotency key), never after a person
   * has already been answered, never for a report (it has its own receipt),
   * and never to one of this deployment's own addresses. Failing to send is
   * logged and retried by the cron for web-form threads; it never fails the
   * inquiry itself.
   */
  async sendInquiryReceipt(threadId: string): Promise<void> {
    try {
      const thread = await this.support.findThread(threadId);
      if (!thread?.requester_email || thread.status !== "open") return;
      const features = this.featuresFor(thread);
      if (features?.receipt === false || features?.enabled === false) return;
      const settings = (await this.addresses.resolve?.(thread.app_id ?? undefined)) ?? {};
      const route = this.addresses.delivery?.(thread.app_id ?? undefined);
      // The project's own setting first; the route's is the older place for it.
      if ((settings.inquiryReceipt ?? route?.inquiryReceipt) === false) return;
      if (thread.source !== "web_form" && thread.source !== "email") return;
      const addresses = await this.addressesFor(thread.app_id ?? undefined);
      const own = [addresses.supportEmail, this.addresses.supportEmail].map((a) =>
        a.trim().toLowerCase(),
      );
      if (own.includes(thread.requester_email.trim().toLowerCase())) return;
      const answered = await this.db
        .prepare(
          `SELECT 1 FROM support_messages WHERE thread_id=? AND direction='outbound'
           UNION ALL SELECT 1 FROM reports WHERE support_thread_id=? LIMIT 1`,
        )
        .bind(threadId, threadId)
        .first();
      if (answered) return;
      const number = await this.ticketNumber(thread.app_id, threadId);
      if (route?.ticketNumberReceipt && !number) {
        throw new Error("inquiry_receipt_ticket_number_missing");
      }
      const receiptId = route?.ticketNumberReceipt && number ? number : threadId;
      const numberLine = number ? `受付番号: ${number}` : "";
      const projectReceipt =
        features?.templates === false
          ? null
          : await this.inquiryReceiptTemplate(
              thread,
              number,
              settings.inquiryReceiptTemplate ?? route?.inquiryReceiptTemplate,
              receiptId,
            );
      const body =
        projectReceipt?.body ??
        [
          "お問い合わせを受け付けました。ご連絡いただきありがとうございます。",
          numberLine,
          "内容を確認のうえ、あらためてご連絡いたします。内容によってはお返事までにお時間をいただく場合がありますので、ご了承ください。",
          "追加でお伝えいただきたいことがあれば、このメールにそのままご返信ください。",
          "※このメールは受付時に自動で送信しています。",
        ]
          .filter(Boolean)
          .join("\n\n");
      const original = route?.inquiryReceiptQuoteBody
        ? await this.db
            .prepare(
              "SELECT body_text FROM support_messages WHERE thread_id=? AND direction='inbound' ORDER BY created_at, rowid LIMIT 1",
            )
            .bind(threadId)
            .first<{ body_text: string }>()
        : null;
      const sent = await this.send(
        { threadId, bodyText: body, idempotencyKey: `inquiry-receipt-${threadId}` },
        { type: "system", id: "inquiry-receipt" },
        {
          preserveDraft: true,
          automatic: true,
          countsAsResponse: false,
          quotedBody: original?.body_text,
          receiptCopy: route?.inquiryReceiptCopyToNotification
            ? settings.notificationEmail
            : undefined,
          // A form has no mail to answer; the receipt's subject becomes the
          // conversation's, and the number in it keeps replies threaded. A
          // project's template may name its own subject (replies then thread
          // by Message-ID and a quoted `受付ID:` line).
          ...(route?.ticketNumberReceipt
            ? {
                subject: withReceiptNumber(
                  (thread.source === "email"
                    ? this.replySubjectOf(thread)
                    : projectReceipt?.subject) ??
                    receiptSubject(thread.subject, undefined, undefined),
                  number,
                  route?.inquiryReceiptNumberAt,
                ),
              }
            : thread.source === "web_form" || route?.inquiryReceiptCopyToNotification
              ? {
                  subject:
                    projectReceipt?.subject ??
                    receiptSubject(thread.subject, number, route?.inquiryReceiptNumberAt),
                }
              : {}),
        },
      );
      if (!sent.ok) internalFailure("reply.sendInquiryReceipt", new Error(sent.error.code));
    } catch (error) {
      internalFailure("reply.sendInquiryReceipt", error);
    }
  }

  /**
   * Everybody on the person's latest mail besides them and us: its sender (a
   * colleague may have answered for them) and every To/Cc address. Our own
   * addresses — the deployment's and any at the sending domain — never are.
   */
  private async replyAllCc(threadId: string, requester: string, from: string): Promise<string[]> {
    const latest = await this.db
      .prepare(
        "SELECT m.sender, m.recipient, EXISTS(SELECT 1 FROM external_mail_imports i WHERE i.message_id=m.id AND i.thread_id=m.thread_id) AS imported FROM support_messages m WHERE m.thread_id=? AND m.direction='inbound' ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1",
      )
      .bind(threadId)
      .first<{ sender: string | null; recipient: string | null; imported: number }>();
    if (!latest || latest.imported) return [];
    const own = new Set(
      [from, this.addresses.supportEmail, ...(this.addresses.ownAddresses ?? [])].map((a) =>
        a.trim().toLowerCase(),
      ),
    );
    const ownDomains = new Set([...own].map((a) => a.split("@")[1]).filter(Boolean));
    const person = requester.trim().toLowerCase();
    const found = [latest.sender ?? "", ...mailRecipientAddresses(latest.recipient)]
      .map((a) => a.trim().toLowerCase())
      .filter(
        (a) =>
          /^[^\s@<>,]+@[^\s@<>,]+$/.test(a) &&
          a !== person &&
          !own.has(a) &&
          !ownDomains.has(a.split("@")[1] ?? ""),
      );
    return [...new Set(found)].slice(0, 10);
  }

  async retryInquiryReceipts(): Promise<void> {
    const { results } = await this.db
      .prepare(INQUIRY_RECEIPT_RETRY_SQL.replaceAll("__PROJECT__", ""))
      .bind(new Date(Date.now() - 86_400_000).toISOString())
      .all<{ id: string }>();
    for (const row of results) await this.sendInquiryReceipt(row.id);
  }

  /**
   * An operator-written receipt, most specific first: the project's mail route
   * (`inquiryReceiptTemplate`), then a template keyed `inquiry_receipt_<project>`,
   * then the shared `inquiry_receipt`. Each must be active, belong to this
   * project or to none, and render completely; otherwise the next one is tried
   * and finally the generic wording is used.
   */
  /**
   * The project's own receipt wording: the first usable template of `key`
   * (the project's setting), `inquiry_receipt_<slug>`, `inquiry_receipt`.
   * Besides the usual variables it fills `{{ticketNumber}}` and
   * `{{receiptId}}` (the reference shown to the requester). Its subject, when it has one, is used for
   * a form's receipt. Null when no template renders completely.
   */
  private async inquiryReceiptTemplate(
    thread: { id: string; app_id: string | null; requester_name: string | null },
    ticketNumber: string | undefined,
    key: string | undefined,
    receiptId: string,
  ): Promise<{ body: string; subject?: string } | null> {
    const appId = thread.app_id ?? undefined;
    const app = appId ? await this.apps.findById(appId) : null;
    const keys = [
      key,
      app ? `inquiry_receipt_${app.slug.replace(/-/g, "_")}` : undefined,
      "inquiry_receipt",
    ].filter((k): k is string => Boolean(k));
    const values = {
      appName: app?.name ?? undefined,
      userName: thread.requester_name ?? undefined,
      supportUrl: app?.support_url ?? (await this.addressesFor(appId)).defaultSupportUrl,
    };
    const fill = (text: string) =>
      renderTemplate(text, values)
        .replace(/\{\{\s*ticketNumber\s*\}\}/g, ticketNumber ?? "{{ticketNumber}}")
        .replace(/\{\{\s*receiptId\s*\}\}/g, receiptId);
    for (const candidate of new Set(keys)) {
      const template = await this.templates.findByKey(candidate);
      if (!template?.isActive || (template.appId && template.appId !== appId)) continue;
      const body = fill(template.body);
      if (!body.trim() || unresolvedVariables(body).length > 0) continue;
      const subject = template.subject ? fill(template.subject).trim() : "";
      return subject && unresolvedVariables(subject).length === 0 ? { body, subject } : { body };
    }
    return null;
  }

  /** Render only the editable body. Every outgoing mail gets its signature at send time. */
  async applyTemplate(raw: unknown): Promise<Result<AppliedTemplate>> {
    const parsed = applyTemplateInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);

    try {
      const thread = await this.support.findThread(parsed.data.threadId);
      if (!thread) return notFound("問い合わせ");
      if (this.featuresFor(thread)?.templates === false)
        return fail("FORBIDDEN", "定型文は無効です。");
      const template = await this.templates.find(parsed.data.templateId);
      if (!template || (template.appId && template.appId !== thread.app_id))
        return notFound("定型文");

      const app = thread.app_id ? await this.apps.findById(thread.app_id) : null;
      const rendered = renderTemplate(template.body, {
        appName: app?.name ?? undefined,
        // Only a name the person typed. Never guessed from the address.
        userName: thread.requester_name ?? undefined,
        supportUrl:
          app?.support_url ??
          (await this.addressesFor(thread.app_id ?? undefined)).defaultSupportUrl,
      });

      const body = await this.withoutSignature(thread.id, rendered);

      return ok({
        bodyText: body,
        unresolved: unresolvedVariables(body),
        subject: replySubjectFor(
          {
            subject: thread.subject,
            source: thread.source as never,
            mailSubject: thread.mail_subject ?? undefined,
          },
          template.subject,
        ),
      });
    } catch (error) {
      return internalFailure("reply.applyTemplate", error);
    }
  }

  /** Mail about a report that has no conversation here: who it is from, and the
   * body as a project's report mail always ends — reference, closing, signature. */
  async letter(
    appId: string,
    text: string,
    options: { automatic: boolean; reference: string },
  ): Promise<{
    sender: Awaited<ReturnType<ReplyService["addressesFor"]>>;
    text: string;
    signature: string;
  }> {
    const sender = await this.addressesFor(appId, true);
    const features = this.addresses.features?.(appId, "report");
    const signed =
      features?.signature !== false &&
      (options.automatic ? features?.receiptSignature : features?.replySignature) !== false;
    const signature = signed
      ? (await this.templates.signature(appId))?.trim() || sender.defaultSignature.trim()
      : "";
    const body = (await this.unsigned(appId, text)).trimEnd();
    const closing =
      signed && (!options.automatic || sender.receiptClosing) ? sender.replyClosing : "";
    const parts = [body];
    if (!body.includes(options.reference)) parts.push(options.reference);
    if (closing && !body.endsWith(closing)) parts.push(closing);
    return { sender, text: [...parts, signature].join("\n\n"), signature };
  }

  // ---- signatures --------------------------------------------------------

  async listSettings(): Promise<Result<AppMailSettings[]>> {
    try {
      return ok(await this.templates.listSettings());
    } catch (error) {
      return internalFailure("reply.listSettings", error);
    }
  }

  async setSettings(raw: unknown, actor: ActorRef): Promise<Result<AppMailSettings>> {
    const parsed = setAppMailSettingsInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      if (parsed.data.appId && !(await this.apps.findById(parsed.data.appId))) {
        return notFound("アプリ");
      }
      const saved = await this.templates.setSettings(
        parsed.data.appId,
        parsed.data.signatureText,
        parsed.data.fromName,
      );
      await this.db.batch([
        this.audit.statement({
          actor,
          action: "mail_settings.updated",
          targetType: parsed.data.appId ? "app" : "system",
          targetId: parsed.data.appId ?? "default",
          metadata: {
            length: parsed.data.signatureText.length,
            ...(parsed.data.fromName !== undefined ? { fromName: true } : {}),
          },
        }),
      ]);
      return ok(saved);
    } catch (error) {
      return internalFailure("reply.setSettings", error);
    }
  }

  private async withoutSignature(threadId: string, text: string): Promise<string> {
    const thread = await this.support.findThread(threadId);
    return this.unsigned(thread?.app_id ?? undefined, text);
  }

  private async unsigned(appId: string | undefined, text: string): Promise<string> {
    const configured = await this.templates.signature(appId);
    let body = text;
    for (const signature of [
      configured,
      (await this.addressesFor(appId)).defaultSignature,
      this.addresses.defaultSignature,
      ...this.addresses.legacySignatures,
    ]) {
      if (!signature?.trim()) continue;
      const ending = `\n\n${signature.trim()}`;
      while (body.trimEnd().endsWith(ending)) body = body.trimEnd().slice(0, -ending.length);
    }
    return body;
  }

  /** @param _since Only mail sent after this; see `buildServices`, which looks across projects. */
  async refreshMessageIds(threadId?: string, _since?: string): Promise<void> {
    const { results } = await this.db
      .prepare(`SELECT m.id, m.transport_id, t.app_id FROM support_messages m
      JOIN support_threads t ON t.id=m.thread_id
      WHERE (m.provider_message_id IS NULL OR m.message_id_checked_at IS NULL) AND m.transport_id IS NOT NULL
      ${threadId ? "AND m.thread_id = ?" : ""} ORDER BY m.message_id_checked_at ASC, m.created_at DESC LIMIT 50`)
      .bind(...(threadId ? [threadId] : []))
      .all<{ id: string; transport_id: string; app_id: string | null }>();
    for (const row of results) {
      const mail = this.addresses.delivery?.(row.app_id ?? undefined)?.mail ?? this.mail;
      if (!mail.resolveMessageId) continue;
      const messageId = await mail.resolveMessageId(row.transport_id);
      if (messageId)
        await this.db
          .prepare(
            "UPDATE support_messages SET provider_message_id = ?, message_id_checked_at = ? WHERE id = ?",
          )
          .bind(messageId, nowIso(), row.id)
          .run();
    }
  }

  async previewInquiryReply(threadId: string, templateId?: string) {
    const thread = await this.support.findThread(threadId);
    if (!thread?.requester_email || thread.report_id) return notFound("問い合わせ");
    const features = this.featuresFor(thread);
    const envelope = await this.preview(thread, templateId);
    if (!envelope.ok) return envelope;
    return ok({
      ...envelope.value,
      reply: features?.enabled !== false && features?.reply !== false,
      drafts: features?.drafts !== false,
      templates: features?.templates !== false,
      signature: features?.signature !== false && features?.replySignature !== false,
      mailConfigured:
        this.addresses.delivery?.(thread.app_id ?? undefined)?.mail.configured ??
        this.mail.configured,
    });
  }

  private async ticketNumber(appId: string | null, threadId: string): Promise<string | undefined> {
    const number = await this.addresses.tickets?.number(appId, threadId);
    if (number !== undefined) return number ?? undefined;
    const ticket = await this.db
      .prepare(
        "SELECT t.ticket_number FROM tickets t JOIN ticket_sources s ON s.ticket_id=t.id WHERE s.source_type='support' AND s.source_id=? LIMIT 1",
      )
      .bind(threadId)
      .first<{ ticket_number: string }>();
    return ticket?.ticket_number;
  }

  private async numberedReplySubject(thread: EnvelopeThread, subject: string): Promise<string> {
    const at = this.addresses.delivery?.(thread.app_id ?? undefined)?.replyTicketNumberAt;
    return at && thread.id && !thread.report_id
      ? withReceiptNumber(subject, await this.ticketNumber(thread.app_id, thread.id), at)
      : subject;
  }

  /** The subject a reply to this thread gets, before any override. */
  private replySubjectOf(thread: EnvelopeThread, templateSubject?: string): string {
    return replySubjectFor(
      {
        subject: thread.subject,
        source: thread.source as never,
        mailSubject: thread.mail_subject ?? undefined,
      },
      templateSubject,
    );
  }

  /**
   * The From, To, Cc and subject a reply to `thread` would go out with now,
   * without overrides — what an operator's console shows above the composer.
   * Read-only: nothing is recorded, and the Message-ID lookup `send` does is
   * not repeated.
   */
  async preview(thread: EnvelopeThread, templateId?: string): Promise<Result<ReplyEnvelope>> {
    try {
      const template = templateId ? await this.templates.find(templateId) : undefined;
      if (templateId && (!template || (template.appId && template.appId !== thread.app_id)))
        return notFound("定型文");
      const addresses = await this.addressesFor(
        thread.app_id ?? undefined,
        Boolean(thread.report_id),
      );
      const to = [thread.requester_email];
      const cc = thread.id
        ? await this.replyAllCc(thread.id, thread.requester_email, addresses.supportEmail)
        : [];
      if (addresses.ccSupport) cc.push(addresses.supportEmail);
      return ok({
        from: `${addresses.fromName} <${addresses.supportEmail}>`,
        to,
        cc,
        subject: await this.numberedReplySubject(
          thread,
          this.replySubjectOf(thread, template?.subject),
        ),
      });
    } catch (error) {
      return internalFailure("reply.preview", error);
    }
  }

  async previewThread(threadId: string, templateId?: string): Promise<Result<ReplyEnvelope>> {
    const thread = await this.support.findThread(threadId);
    if (!thread?.requester_email) return notFound("問い合わせ");
    return this.preview(thread, templateId);
  }

  /**
   * An operator's To and Cc, checked: well-formed, deduplicated, and never
   * one of this deployment's own addresses (a reply to ourselves would loop
   * through mail-ingress). Cc drops anybody already on the To.
   */
  private checkedOverrides(
    overrides: ReplyOverrides,
    supportEmail: string,
    ccSupport = false,
  ): Result<{ to?: string[]; cc?: string[] }> {
    const own = new Set(
      [supportEmail, this.addresses.supportEmail, ...(this.addresses.ownAddresses ?? [])].map(
        lower,
      ),
    );
    const clean = (list: string[] | undefined, copied?: string): Result<string[] | undefined> => {
      if (!list) return ok(undefined);
      const seen = new Map<string, string>();
      for (const raw of list) {
        const address = raw.trim();
        if (!COPY_ADDRESS.test(address) || address.length > 254)
          return fail("VALIDATION_ERROR", "メールアドレスの形式が正しくありません。");
        // The support copy the preview showed, handed back as it stood: it is
        // added again at send, so it is dropped here instead of refused.
        if (copied && lower(address) === lower(copied)) continue;
        if (own.has(lower(address)))
          return fail("VALIDATION_ERROR", "サポート用のアドレスは宛先にできません。");
        if (!seen.has(lower(address))) seen.set(lower(address), address);
      }
      return ok([...seen.values()]);
    };
    const to = clean(overrides.to);
    if (!to.ok) return to;
    if (to.value && to.value.length === 0)
      return fail("VALIDATION_ERROR", "宛先を1件以上指定してください。");
    const cc = clean(overrides.cc, ccSupport ? supportEmail : undefined);
    if (!cc.ok) return cc;
    return ok({
      ...(to.value ? { to: to.value } : {}),
      ...(cc.value ? { cc: cc.value } : {}),
    });
  }

  // ---- sending -----------------------------------------------------------

  async send(
    raw: unknown,
    actor: ActorRef,
    options: {
      preserveDraft?: boolean;
      initialMessage?: boolean;
      /** Sent without an operator; see `SupportReplyMail.automatic`. */
      automatic?: boolean;
      /** The subject, decided by the caller. Only system mail sets it. */
      subject?: string;
      /** False for mail that tells somebody nothing but that their message
       * arrived: it must not stop the response clock. */
      countsAsResponse?: boolean;
      /** Internal receipt-only fields, never accepted from a reply request. */
      quotedBody?: string;
      receiptCopy?: string;
      /** An operator's own To, Cc and subject (`ReplyOverrides`). Only a
       * caller that checked the operator may set them passes these. */
      overrides?: ReplyOverrides;
    } = {},
  ): Promise<Result<SupportThreadDetail>> {
    const parsed = sendSupportReplyInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;

    try {
      // Before anything with a side effect. A double-clicked button and a
      // retried fetch both land here with the same key, and the second one is
      // answered with the thread as it stands.
      const already = await this.support.findSend(input.idempotencyKey);
      if (already) {
        if (already.thread_id !== input.threadId) {
          return fail("CONFLICT", "この送信キーは別の問い合わせで使われています。");
        }
        return await this.supportService.detail(input.threadId);
      }

      const thread = await this.support.findThread(input.threadId);
      if (!thread) return notFound("問い合わせ");
      const features = this.featuresFor(thread);
      if (
        features?.enabled === false ||
        (options.automatic ? features?.receipt : features?.reply) === false
      )
        return fail("FORBIDDEN", "このメール機能は無効です。");
      if (input.templateId && features?.templates === false)
        return fail("FORBIDDEN", "定型文は無効です。");

      const held =
        thread.report_id || options.automatic
          ? null
          : await this.addresses.tickets?.forReply(input.threadId);
      if (held) {
        // That ticket says whether this is over, whoever is writing. The
        // conversation's own status is only what was last known here.
        thread.status = "open";
        if (held.ticket?.merged_into)
          return fail("CONFLICT", "統合先のTicketから返信してください。");
        if (held.ticket && ["CLOSED", "RESOLVED"].includes(held.ticket.status)) {
          if (!input.reopenIfResolved)
            return fail("CONFLICT", "Ticketを再開してから返信してください。");
          const { id, revision } = held.ticket;
          const reopened = await this.addresses.tickets?.change(
            { id, revision, status: "IN_PROGRESS" },
            actor,
          );
          if (reopened && !reopened.ok) return reopened;
        }
      } else if (actor.type === "admin" && !thread.report_id) {
        const tickets = new TicketService(this.db);
        const source = await tickets.source("support", input.threadId);
        if (!source.ok) return source;
        {
          const ticket = await tickets.row(source.value.id);
          if (!ticket) return notFound("Ticket");
          if (ticket?.merged_into) return fail("CONFLICT", "統合先のTicketから返信してください。");
          if (ticket && ["CLOSED", "RESOLVED"].includes(ticket.status)) {
            if (!input.reopenIfResolved)
              return fail("CONFLICT", "Ticketを再開してから返信してください。");
            const reopened = await tickets.change(
              { id: ticket.id, revision: ticket.revision, status: "IN_PROGRESS" },
              actor,
            );
            if (!reopened.ok) return reopened;
          }
        }
      }
      if (thread.status === "spam") {
        return fail(
          "CONFLICT",
          "迷惑メールに分類された問い合わせには返信できません。先に分類を解除してください。",
        );
      }
      if (!thread.report_id && thread.status === "resolved" && !input.reopenIfResolved) {
        return fail("CONFLICT", "この問い合わせは解決済みです。再開してから返信してください。");
      }
      if (!thread.requester_email) return fail("VALIDATION_ERROR", "返信先が登録されていません。");

      // A literal `{{userName}}` reaching a customer is worse than a refused
      // send, so it is refused.
      const unresolved = unresolvedVariables(input.bodyText);
      if (unresolved.length > 0) {
        return fail(
          "VALIDATION_ERROR",
          `未置換の項目が残っています: ${unresolved.map((name) => `{{${name}}}`).join(", ")}`,
        );
      }

      const addresses = await this.addressesFor(
        thread.app_id ?? undefined,
        Boolean(thread.report_id),
      );
      const overrides = options.overrides && !options.automatic ? options.overrides : {};
      const checked = this.checkedOverrides(overrides, addresses.supportEmail, addresses.ccSupport);
      if (!checked.ok) return checked;
      const overriddenSubject = overrides.subject?.trim();
      if (
        overrides.subject !== undefined &&
        (!overriddenSubject || /[\r\n]/.test(overriddenSubject))
      )
        return fail("VALIDATION_ERROR", "件名を1行で入力してください。");
      const mail = addresses.mail;
      if (!mail.configured) {
        return fail("MAIL_ERROR", "メール送信機能が設定されていません。");
      }

      await this.refreshMessageIds(input.threadId);
      const { references, inReplyTo } = await this.support.threadReferences(input.threadId);
      if (
        !options.automatic &&
        this.addresses.delivery?.(thread.app_id ?? undefined)?.requireVerifiedReplyParent &&
        !inReplyTo
      ) {
        const sentParent = await this.db
          .prepare(
            "SELECT 1 FROM support_messages WHERE thread_id=? AND direction='outbound' LIMIT 1",
          )
          .bind(input.threadId)
          .first();
        if (sentParent)
          return fail(
            "CONFLICT",
            "受付メールの送信情報を確認中です。しばらくしてから返信してください。",
          );
      }
      // Another of the project's own addresses, when the operator chose one.
      // Never a customer's, never another project's: the deployment lists them.
      let fromAddress = addresses.supportEmail;
      let fromName = addresses.fromName;
      if (overrides.from) {
        const wanted = overrides.from.address.trim();
        if (
          !COPY_ADDRESS.test(wanted) ||
          !isProjectSender(this.addresses.delivery?.(thread.app_id ?? undefined), wanted)
        )
          return fail("FORBIDDEN", "この差出人アドレスは使えません。");
        const name = overrides.from.name?.trim();
        if (name !== undefined && !SENDER_NAME.test(name))
          return fail("VALIDATION_ERROR", "差出人の表示名を1行80文字以内で入力してください。");
        fromAddress = wanted;
        fromName = name || addresses.fromName;
      }
      const from = `${fromName} <${fromAddress}>`;
      // The subject is resolved here, from the thread and — for a thread that
      // has no subject of its own — the template the operator inserted. The
      // request carried that template's id and never its text, so a tampered
      // one still cannot choose what a reply says it is about.
      const template = input.templateId ? await this.templates.find(input.templateId) : undefined;
      if (template?.appId && template.appId !== thread.app_id) return notFound("定型文");
      const platformSubject = options.subject
        ? options.subject
        : options.initialMessage
          ? thread.subject
          : this.replySubjectOf(thread, template?.subject);
      // An operator's subject is sent as written, keeping the references the
      // platform's carried (ticket number, receipt or report ID): they are what
      // file a reply that lost its headers (`ticket-threading.ts`).
      const chosenSubject = overriddenSubject
        ? !thread.report_id &&
          this.addresses.delivery?.(thread.app_id ?? undefined).ticketNumberReceipt
          ? overriddenSubject
          : keepingReferences(overriddenSubject, platformSubject)
        : platformSubject;
      const subject = options.automatic
        ? chosenSubject
        : await this.numberedReplySubject(thread, chosenSubject);

      const includeSignature =
        features?.signature !== false &&
        (options.automatic ? features?.receiptSignature : features?.replySignature) !== false;
      const chosenSignature = overrides.signature?.trim();
      if (overrides.signature !== undefined && !chosenSignature)
        return fail("VALIDATION_ERROR", "署名を入力してください。");
      const signature = includeSignature
        ? chosenSignature ||
          (await this.templates.signature(thread.app_id ?? undefined))?.trim() ||
          addresses.defaultSignature.trim()
        : "";
      const body = await this.withoutSignature(input.threadId, input.bodyText);
      if (!body.trim()) return fail("VALIDATION_ERROR", "返信本文を入力してください。");
      const linkedReport = await this.db
        .prepare("SELECT external_report_id FROM reports WHERE support_thread_id=? LIMIT 1")
        .bind(input.threadId)
        .first<{ external_report_id: string }>();
      const receiptLine = linkedReport ? `受付ID: ${linkedReport.external_report_id}` : undefined;
      const reportFooter = receiptLine && !body.includes(receiptLine) ? `\n\n${receiptLine}` : "";
      // The closing goes last, above the signature, once.
      const quote =
        options.automatic && options.quotedBody
          ? `\n\nお問い合わせ内容\n\n${options.quotedBody}`
          : "";
      const content = `${body}${reportFooter}${quote}`.trimEnd();
      const closing =
        includeSignature && (!options.automatic || addresses.receiptClosing)
          ? addresses.replyClosing
          : "";
      const text = `${content}${closing && !content.endsWith(closing) ? `\n\n${closing}` : ""}\n\n${signature}`;
      const existingAttempt = await this.db
        .prepare(
          "SELECT thread_id,provider_key FROM support_reply_attempts WHERE idempotency_key=?",
        )
        .bind(input.idempotencyKey)
        .first<{ thread_id: string; provider_key: string }>();
      if (existingAttempt && existingAttempt.thread_id !== input.threadId)
        return fail("CONFLICT", "この送信キーは別の問い合わせで使われています。");
      const partitioned = await this.db
        .prepare(
          "SELECT 1 FROM project_storage WHERE project_id=COALESCE(?,(SELECT value FROM platform_settings WHERE key='default_service_id'),'unassigned') AND state='active'",
        )
        .bind(thread.app_id)
        .first();
      const proposedKey = partitioned
        ? `reply-${await sha256Hex(new TextEncoder().encode(`${thread.app_id ?? "unassigned"}:${input.threadId}:${input.idempotencyKey}`))}`
        : input.idempotencyKey;
      await this.db
        .prepare(
          "INSERT OR IGNORE INTO support_reply_attempts(idempotency_key,thread_id,provider_key,created_at) VALUES(?,?,?,?)",
        )
        .bind(input.idempotencyKey, input.threadId, proposedKey, nowIso())
        .run();
      const attempt = await this.db
        .prepare(
          "SELECT thread_id,provider_key FROM support_reply_attempts WHERE idempotency_key=?",
        )
        .bind(input.idempotencyKey)
        .first<{ thread_id: string; provider_key: string }>();
      if (!attempt || attempt.thread_id !== input.threadId)
        return fail("CONFLICT", "送信キーの競合を検出しました。");
      // Reply-all: whoever else the person's latest mail was from or to.
      // Worked out here from stored mail, never from the request, so a
      // tampered request still cannot add an address. Receipts may explicitly
      // copy the deployment-owned private operator address.
      // An operator with `allowReplyOverrides` may name the To and Cc
      // themselves (`checkedOverrides`); everybody else gets the ones above.
      const to = checked.value.to ?? [thread.requester_email];
      const recipients = [
        ...to,
        addresses.supportEmail,
        this.addresses.supportEmail,
        fromAddress,
      ].map(lower);
      const copy = options.receiptCopy?.trim();
      const receiptCc =
        copy && COPY_ADDRESS.test(copy) && !recipients.includes(copy.toLowerCase()) ? [copy] : [];
      const cc = (
        options.automatic
          ? receiptCc
          : (checked.value.cc ??
            (await this.replyAllCc(input.threadId, thread.requester_email, addresses.supportEmail)))
      ).filter((address) => !recipients.includes(lower(address)));
      // The project's own mailbox keeps the conversation (`replyCcSupport`).
      // Mail-ingress receives this copy and files none of it: see
      // `SupportService.ingestInboundEmail`.
      // Automatic receipts too: the mailbox holds every mail of the conversation.
      if (addresses.ccSupport) cc.push(addresses.supportEmail);
      const overridden = [
        ...(checked.value.to ? ["to"] : []),
        ...(checked.value.cc ? ["cc"] : []),
        ...(overriddenSubject ? ["subject"] : []),
        ...(fromAddress !== addresses.supportEmail ? ["from"] : []),
        ...(chosenSignature ? ["signature"] : []),
      ];
      // Ours, so it is known whether or not the provider reports its own.
      const domain = fromAddress.split("@")[1]?.trim() || "localhost";
      const ownMessageId = `<${newId()}@${domain}>`;
      const sent = await mail.sendSupportReply({
        to: to[0] ?? thread.requester_email,
        ...(to.length > 1 ? { alsoTo: to.slice(1) } : {}),
        from,
        replyTo: fromAddress,
        subject,
        text,
        signatureText: signature,
        inReplyTo,
        references,
        idempotencyKey: attempt.provider_key,
        messageId: ownMessageId,
        ...(cc.length ? { cc } : {}),
        ...(options.automatic ? { automatic: true } : {}),
      });

      if (!sent.ok) {
        console.error(
          JSON.stringify({
            event: "support.reply_failed",
            threadId: input.threadId,
            code: sent.code,
            provider: mail.name,
            // The provider's own summary of what went wrong. Every adapter
            // builds this out of a status code or an error name, never out of
            // a response body — so it says why a send failed without quoting
            // the message that failed to send. Without it, a TRANSPORT_ERROR
            // is indistinguishable from any other and has to be reproduced
            // with a tail to be diagnosed at all.
            detail: sent.detail,
          }),
        );
        // The draft is untouched. Whatever they wrote is still there.
        return fail(
          "MAIL_ERROR",
          "返信を送信できませんでした。下書きは保存されています。時間をおいて再度お試しください。",
        );
      }

      const at = nowIso();
      const messageId = newId();
      const statements: D1PreparedStatement[] = [
        this.support.insertMessageStatement({
          id: messageId,
          threadId: input.threadId,
          direction: "outbound",
          providerMessageId:
            sent.providerMessageId ?? (sent.transportId ? undefined : ownMessageId),
          transportId: sent.transportId,
          inReplyTo,
          sender: fromAddress,
          // As sent, overrides included: a reply from any of them that lost
          // its headers is still filed here (`findTicketReplyThread`).
          recipient: [...to, ...cc].join(", "),
          toAddresses: to,
          ccAddresses: cc,
          // The finished text, stored as sent. Never re-rendered from a
          // template later: editing a template must not change what somebody
          // was actually told.
          bodyText: text,
          at,
        }),
        ...(sent.providerMessageId
          ? [
              this.db
                .prepare("UPDATE support_messages SET message_id_checked_at=? WHERE id=?")
                .bind(at, messageId),
            ]
          : []),
        // What the person now sees in their inbox, an operator's own subject
        // included: the timeline shows it, and the next reply is `Re:` this
        // (`replySubjectFor`).
        ...this.support.mailSubjectStatements(messageId, input.threadId, subject, {
          conversation: subject,
        }),
        this.support.touchThreadStatement(input.threadId, "outbound", at),
        this.support.recordSendStatement(input.idempotencyKey, input.threadId, messageId),
        ...(options.preserveDraft ? [] : [this.support.deleteDraftStatement(input.threadId)]),
        // The projection triggers copy the send into the ticket; these run
        // after them in the same batch. Done here rather than in the triggers
        // because every project's storage carries its own copy of those.
        ...(options.automatic
          ? [
              this.db
                .prepare("UPDATE ticket_messages SET is_automatic=1 WHERE legacy_message_id=?")
                .bind(messageId),
            ]
          : []),
        ...(options.countsAsResponse === false
          ? [
              this.db
                .prepare(
                  "UPDATE tickets SET first_response_at=NULL WHERE id=(SELECT ticket_id FROM ticket_sources WHERE source_type='support' AND source_id=?) AND first_response_at=(SELECT created_at FROM ticket_messages WHERE legacy_message_id=?)",
                )
                .bind(input.threadId, messageId),
            ]
          : []),
        this.audit.statement({
          actor,
          action: "support.reply_sent",
          targetType: "support_thread",
          targetId: input.threadId,
          metadata: {
            length: input.bodyText.length,
            threaded: Boolean(inReplyTo),
            // Counts, not addresses: the audit log is read more widely than
            // the conversation it describes.
            ...(cc.length ? { cc: cc.length } : {}),
            // Which parts the operator chose, and how many To; never what.
            ...(overridden.length ? { overridden: overridden.join(","), to: to.length } : {}),
          },
        }),
      ];

      // Replying does not resolve a thread on its own — that is the operator's
      // call. Reopening one they explicitly chose to reopen is, though, and it
      // is recorded as its own status change rather than happening silently.
      if (thread.status === "resolved") {
        statements.push(
          this.support.statusStatement(input.threadId, "open"),
          this.audit.statement({
            actor,
            action: "support.status_changed",
            targetType: "support_thread",
            targetId: input.threadId,
            metadata: { from: "resolved", to: "open", reason: "reply" },
          }),
        );
      }

      await this.db.batch(statements);
      if (!options.automatic) this.addresses.tickets?.sent(thread.app_id);
      return await this.supportService.detail(input.threadId);
    } catch (error) {
      return internalFailure("reply.send", error);
    }
  }
}
