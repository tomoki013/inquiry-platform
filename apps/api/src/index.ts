import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  ActorRef,
  AdminCoreApi,
  AppDetail,
  AppliedTemplate,
  AppMailSettings,
  AppSummary,
  AuditEntry,
  ConsoleProfile,
  CreateReportResult,
  DashboardSummary,
  ExternalMailImportOperation,
  ExternalMailOutboundOperation,
  ExternalMailReviewActor,
  IngestInboundEmailResult,
  NotificationOverview,
  NotificationSettings,
  ReplyTemplate,
  ReportDetail,
  ReportListPage,
  Result,
  SupportDraft,
  SupportThreadDetail,
  SupportThreadListPage,
} from "@inquiry-platform/core";
import {
  ATTACHMENT_FILENAME_HEADER,
  externalMailConversationFilters,
  externalMailProject,
  fail,
  listAuditInputSchema,
  newId,
  nowIso,
  ok,
  statusForErrorCode,
  supportReplySubjectSchema,
  ticketDomainSchema,
} from "@inquiry-platform/core";
import { readInboundBytes } from "@inquiry-platform/mail-parser/journal";
import { dispositionFor, FileStore } from "./db/files";
import { ReportRepository } from "./db/reports";
import { SupportRepository } from "./db/support";
import { dispatchExternalMailEvents } from "./domain/external-mail-events";
import { ExternalMailImports } from "./domain/external-mail-imports";
import { ExternalMailOutbound } from "./domain/external-mail-outbound";
import { expireExternalMailBodies } from "./domain/external-mail-retention";
import { internalFailure, notFound, validationFailure } from "./domain/failures";
import { sha256Hex } from "./domain/identity";
import { expireReportEvidence } from "./domain/report-retention";
import { Scope } from "./domain/scope";
import type { AdminCoreEnv } from "./env";
import { putReportEvidence } from "./evidence";
import { json, readBounded } from "./http";
import { createInquiryShare, revokeInquiryShare, takeInquiryShare } from "./inquiry-share";
import { privateCipher } from "./privacy/crypto";
import { privateBucket } from "./privacy/files";
import { migratePrivateStorage } from "./privacy/maintenance";

import { buildServices } from "./services";
import { namespacedSupportKey } from "./storage/files";

/**
 * The platform API: every ticket, report, reply and audit row.
 *
 * Not on the internet. `workers_dev` is off and there is no route, so the only
 * ways to reach this Worker are the Service Bindings declared by the API gateway,
 * console, the mail Worker and the projects' own public APIs. That is what lets the D1 and R2 bindings
 * live here and nowhere else: a bug in an internet-facing route handler cannot
 * reach a database it was never given.
 *
 * Two surfaces:
 *
 * - **RPC**, the methods below, for everything structured. They return
 *   `Result` rather than throwing, because an exception does not survive the
 *   binding intact and a caller has to be able to branch on *why*.
 * - **`fetch()`**, for bytes. A ten-megabyte photo cannot be an RPC argument
 *   and must not be base64 in JSON.
 *
 * A binding may carry a scope in its `props` (`adminCorePropsSchema`): a
 * console that operates some of the deployment's services. Every method that
 * names a record checks it belongs to the scope and answers NOT_FOUND when it
 * does not; every list and count is filtered; deployment-wide settings are
 * read-only. A binding without a scope sees everything, as before.
 */
export default class AdminCore extends WorkerEntrypoint<AdminCoreEnv> implements AdminCoreApi {
  private cached?: ReturnType<typeof buildServices>;

  private get services() {
    this.cached ??= buildServices(this.env, (work) => this.ctx.waitUntil(work), this.scope());
    return this.cached;
  }

  private resolved?: Promise<Scope>;

  /** This binding's scope, from its props — once per invocation. */
  private scope(): Promise<Scope> {
    this.resolved ??= Scope.resolve(this.env.DB, (this.ctx as { props?: unknown }).props);
    return this.resolved;
  }

  /** Runs `work` only when `allowed`; otherwise the record does not exist. */
  private async within<T>(
    allowed: Promise<boolean>,
    what: string,
    work: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    try {
      if (!(await allowed)) return notFound(what);
    } catch (error) {
      return internalFailure("scope.check", error);
    }
    return work();
  }

  private ticketIn(ref: unknown) {
    return this.scope().then(
      async (s) =>
        typeof ref === "string" &&
        ((await s.ticket(this.services.db, ref)) || (s.limited && (await this.tickets.has(ref)))),
    );
  }
  private reportIn(id: unknown) {
    return this.scope().then((s) => typeof id === "string" && s.report(this.services.db, id));
  }
  /** To change one: those the moderation platform took over are only history here. */
  private reportHere(id: unknown) {
    return this.reportIn(id).then(
      async (found) =>
        found &&
        !(typeof id === "string" && (await this.services.forwarded.byId(id).catch(() => true))),
    );
  }
  private threadIn(id: unknown) {
    return this.scope().then((s) => typeof id === "string" && s.thread(this.services.db, id));
  }
  private appIn(id: unknown) {
    return this.scope().then((s) => typeof id === "string" && s.has(id));
  }
  /** A deployment-wide setting: changeable only without a scope. */
  private async unscoped<T>(work: () => Promise<Result<T>>): Promise<Result<T>> {
    if ((await this.scope()).limited) {
      return fail("FORBIDDEN", "この管理画面からは変更できない共通設定です。");
    }
    return work();
  }

  private externalImports() {
    return new ExternalMailImports(this.env, this.services.registry);
  }

  private outboundMail() {
    return new ExternalMailOutbound(this.env, this.services.registry);
  }

  async externalMailConversations(
    project: string,
    actor: ExternalMailReviewActor,
    query: unknown,
    readId?: string,
  ): Promise<Result<unknown>> {
    if (!externalMailProject.safeParse(project).success) return notFound("Project");
    try {
      const scope = await this.scope();
      if (!(await this.externalImports().authorized(project, scope, actor)))
        return notFound("Project");
      if (readId !== undefined) {
        const db = await this.services.registry.forProject(project);
        const ticket = await db
          .prepare("SELECT id FROM tickets WHERE id=? AND service_id=? AND type<>'REPORT'")
          .bind(readId, project)
          .first();
        if (!ticket) return notFound("会話");
        await this.env.DB.prepare(
          `INSERT INTO external_mail_read_state(project_id,ticket_id,actor_id,last_read_at) VALUES(?,?,?,?)
           ON CONFLICT(project_id,ticket_id,actor_id) DO UPDATE SET last_read_at=MAX(last_read_at,excluded.last_read_at)`,
        )
          .bind(project, readId, actor.id, nowIso())
          .run();
        return ok(null);
      }
      const filters = externalMailConversationFilters.safeParse(query);
      if (!filters.success) return fail("VALIDATION_ERROR", "会話の絞り込み条件が不正です。");
      return await this.services.tickets.list(
        {
          ...(query && typeof query === "object" ? query : {}),
          service_id: project,
          domain: "inquiry",
        },
        Scope.service(project),
        { actorId: actor.id, ...filters.data },
      );
    } catch (error) {
      return internalFailure("mail_conversations.operator", error);
    }
  }

  async externalMailOutbound(
    project: string,
    actor: { id: string; canSend: boolean },
    operation: ExternalMailOutboundOperation,
  ): Promise<Result<unknown>> {
    if (!externalMailProject.safeParse(project).success) return notFound("Project");
    try {
      const scope = await this.scope();
      const outbound = this.outboundMail();
      switch (operation.kind) {
        case "identities":
          return actor.canSend
            ? await outbound.listIdentities(project, scope, actor.id)
            : notFound("Project");
        case "list":
          return actor.canSend
            ? await outbound.list(project, scope, actor.id, operation.threadId)
            : notFound("Project");
        case "draft":
          return actor.canSend
            ? await outbound.saveDraft(project, operation.input, scope, actor.id)
            : notFound("Project");
        case "send": {
          if (!actor.canSend) return notFound("Project");
          const result = await outbound.send(
            project,
            operation.id,
            operation.revision,
            scope,
            actor.id,
          );
          if (result.ok)
            this.ctx.waitUntil(
              outbound
                .drain()
                .catch(() => console.log(JSON.stringify({ event: "mail_outbound.drain_failed" }))),
            );
          return result;
        }
        case "retry":
          return actor.canSend
            ? await outbound.retry(project, operation.id, scope, actor.id)
            : notFound("Project");
      }
    } catch (error) {
      return internalFailure("mail_outbound.operator", error);
    }
  }

  async externalMailImport(
    project: string,
    actor: ExternalMailReviewActor,
    operation: ExternalMailImportOperation,
  ): Promise<Result<unknown>> {
    if (!externalMailProject.safeParse(project).success) return notFound("Project");
    try {
      const scope = await this.scope();
      const imports = this.externalImports();
      switch (operation.kind) {
        case "list":
          return await imports.list(project, scope, actor);
        case "detail":
          return await imports.detail(project, operation.id, scope, actor);
        case "manual":
          return await imports.manual(project, operation.input, scope, actor);
        case "upload":
          return await imports.upload(project, operation.id, operation.bytes, scope, actor);
        case "approve":
          return await imports.approve(project, operation.id, operation.input, scope, actor);
        case "relink":
          return await imports.relink(project, operation.id, operation.threadId, scope, actor);
        case "discard":
          return await imports.discard(project, operation.id, scope, actor);
      }
    } catch (error) {
      return internalFailure("mail_import.operator", error);
    }
  }

  async ticketReplyContext(id: string): Promise<Result<SupportThreadDetail>> {
    if (!(await this.ticketIn(id))) return notFound("Ticket");
    try {
      const ticket = await this.tickets.row(id);
      if (!ticket?.thread_id)
        return { ok: false, error: { code: "NOT_FOUND", message: "メール会話がありません。" } };
      const thread = await new SupportRepository(this.services.db).detail(ticket.thread_id, false);
      if (!thread)
        return { ok: false, error: { code: "NOT_FOUND", message: "メール会話がありません。" } };
      return {
        ok: true,
        value: {
          ...thread,
          status:
            ticket.status === "CLOSED" || ticket.status === "RESOLVED"
              ? "resolved"
              : ticket.status === "WAITING_CUSTOMER"
                ? "pending_user"
                : "open",
        },
      };
    } catch (error) {
      return internalFailure("ticket.replyContext", error);
    }
  }
  private get tickets() {
    return this.services.tickets;
  }
  async listTickets(input: unknown) {
    return this.tickets.list(input, await this.scope());
  }
  getTicket(id: string, offset = 0) {
    return this.within(this.ticketIn(id), "Ticket", () => this.tickets.detail(id, offset));
  }
  async ticketSource(kind: string, id: string) {
    const found = await this.tickets.source(kind, id);
    if (found.ok && !(await this.ticketIn(found.value.id)))
      return notFound<{ id: string }>("Ticket");
    return found;
  }
  createTicket(input: unknown, actor: ActorRef) {
    const service = (input as { service_id?: unknown } | null)?.service_id;
    return this.within(this.appIn(service), "サービス", () => this.tickets.create(input, actor));
  }
  changeTicket(input: unknown, actor: ActorRef) {
    const change = (input ?? {}) as { id?: unknown; service_id?: unknown };
    const allowed = Promise.all([
      this.ticketIn(change.id),
      change.service_id === undefined ? true : this.appIn(change.service_id),
    ]).then(([ticket, service]) => ticket && service);
    return this.within(allowed, "Ticket", () => this.tickets.change(input, actor));
  }
  acknowledgeTicket(id: string, actor: ActorRef) {
    return this.within(this.ticketIn(id), "Ticket", () => this.tickets.ack(id, actor));
  }
  addTicketNote(input: unknown, actor: ActorRef) {
    const id = (input as { id?: unknown } | null)?.id;
    return this.within(this.ticketIn(id), "Ticket", () => this.tickets.note(input, actor));
  }
  relateTickets(input: unknown, actor: ActorRef) {
    return this.within(this.bothTickets(input), "Ticket", () =>
      this.tickets.relation(input, actor),
    );
  }
  mergeTickets(input: unknown, actor: ActorRef) {
    return this.within(this.bothTickets(input), "Ticket", () => this.tickets.merge(input, actor));
  }
  private bothTickets(input: unknown) {
    const pair = (input ?? {}) as { id?: unknown; target_id?: unknown };
    return Promise.all([this.ticketIn(pair.id), this.ticketIn(pair.target_id)]).then(
      ([a, b]) => a && b,
    );
  }
  async ticketMasters() {
    return this.tickets.masters(await this.scope());
  }
  saveTicketMaster(input: unknown, actor: ActorRef) {
    return this.unscoped(() => this.tickets.saveMaster(input, actor));
  }
  async ticketDashboard(domain?: unknown) {
    if (this.env.ENABLE_DASHBOARD === "false") return fail("FORBIDDEN", "集計機能は無効です。");
    const parsed = ticketDomainSchema.optional().safeParse(domain);
    if (!parsed.success) return validationFailure(parsed.error);
    return this.tickets.dashboard(await this.scope(), parsed.data);
  }

  prepareReportDecision(input: unknown, actor: ActorRef) {
    return this.within(this.reportHere(reportIdOf(input)), "通報", () =>
      this.services.reports.prepareDecision(input, actor),
    );
  }
  completeReportDecision(input: unknown, actor: ActorRef) {
    return this.within(this.reportHere(reportIdOf(input)), "通報", () =>
      this.services.reports.completeDecision(input, actor),
    );
  }

  // ---- Reports ----------------------------------------------------------

  // Intake, for mail-ingress and the projects' public APIs; never a scoped console.
  createReport(input: unknown, actor: ActorRef): Promise<Result<CreateReportResult>> {
    return this.unscoped(() => this.services.reports.create(input, actor));
  }
  async listReports(input: unknown): Promise<Result<ReportListPage>> {
    return this.services.reports.list(input, await this.scope());
  }
  getReport(reportId: string): Promise<Result<ReportDetail>> {
    return this.within(this.reportIn(reportId), "通報", () =>
      this.services.reports.detail(reportId),
    );
  }
  changeReportStatus(input: unknown, actor: ActorRef): Promise<Result<ReportDetail>> {
    return this.within(this.reportHere(reportIdOf(input)), "通報", () =>
      this.services.reports.changeStatus(input, actor),
    );
  }
  addReportNote(input: unknown, actor: ActorRef): Promise<Result<ReportDetail>> {
    return this.within(this.reportHere(reportIdOf(input)), "通報", () =>
      this.services.reports.addNote(input, actor),
    );
  }
  updateReportResolution(input: unknown, actor: ActorRef): Promise<Result<ReportDetail>> {
    return this.within(this.reportHere(reportIdOf(input)), "通報", () =>
      this.services.reports.updateResolution(input, actor),
    );
  }

  // ---- Support ----------------------------------------------------------

  async ingestInboundEmail(
    input: unknown,
    actor: ActorRef,
  ): Promise<Result<IngestInboundEmailResult>> {
    return this.unscoped(async () => {
      await this.services.reply.refreshMessageIds();
      return this.services.support.ingestInboundEmail(input, actor);
    });
  }
  createSupportThread(input: unknown, actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    return this.unscoped(() => this.services.support.createThread(input, actor));
  }
  addSupportMessage(input: unknown, actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    return this.unscoped(() => this.services.support.addMessage(input, actor));
  }
  async listSupportThreads(input: unknown): Promise<Result<SupportThreadListPage>> {
    return this.services.support.list(input, await this.scope());
  }
  getSupportThread(threadId: string): Promise<Result<SupportThreadDetail>> {
    return this.within(this.threadIn(threadId), "問い合わせ", () =>
      this.services.support.detail(threadId),
    );
  }
  setSupportStatus(input: unknown, actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    return this.within(this.threadIn(threadIdOf(input)), "問い合わせ", () =>
      this.services.support.setStatus(input, actor),
    );
  }
  assignSupportApp(input: unknown, actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    const appId = (input as { appId?: unknown } | null)?.appId;
    const allowed = Promise.all([
      this.threadIn(threadIdOf(input)),
      // Unlinking files the thread under the default service, which may be
      // outside the scope too.
      this.scope().then((s) => !s.limited || (typeof appId === "string" && s.has(appId))),
    ]).then(([thread, app]) => thread && app);
    return this.within(allowed, "問い合わせ", () => this.services.support.assignApp(input, actor));
  }
  /** Routed to the service that has no mail provider. See `SupportService`. */
  addInternalNote(input: unknown, actor: ActorRef): Promise<Result<SupportThreadDetail>> {
    return this.within(this.threadIn(threadIdOf(input)), "問い合わせ", () =>
      this.services.support.addInternalNote(input, actor),
    );
  }
  previewInquiryReply(threadId: string, templateId?: string) {
    return this.within(this.threadIn(threadId), "問い合わせ", () =>
      this.services.reply.previewInquiryReply(threadId, templateId),
    );
  }
  sendSupportReply(
    input: unknown,
    actor: ActorRef,
    subject?: unknown,
  ): Promise<Result<SupportThreadDetail>> {
    const threadId = threadIdOf(input);
    if (typeof threadId !== "string") return Promise.resolve(notFound("問い合わせ"));
    return this.within(this.threadIn(threadId), "問い合わせ", async () => {
      if (subject === undefined) return this.services.reply.send(input, actor);
      const parsed = supportReplySubjectSchema.safeParse(subject);
      if (!parsed.success) return validationFailure(parsed.error);
      const thread = await this.services.support.threadForReply(threadId);
      if (!thread || thread.report_id) return notFound("問い合わせ");
      return this.services.reply.send(input, actor, { overrides: { subject: parsed.data } });
    });
  }
  replyToReporter(reportId: string, input: unknown, actor: ActorRef) {
    return this.within(this.reportHere(reportId), "通報", () =>
      this.services.reports.replyToReporter(reportId, input, actor),
    );
  }
  mailProviderConfigured(): Promise<boolean> {
    return Promise.resolve(this.services.reply.mailConfigured);
  }

  // ---- Drafts and templates ---------------------------------------------

  getSupportDraft(threadId: string): Promise<Result<SupportDraft | null>> {
    return this.within(this.threadIn(threadId), "問い合わせ", () =>
      this.services.reply.getDraft(threadId),
    );
  }
  createInquiryShare(threadId: string, input: unknown, actorId: string) {
    return this.within(this.threadIn(threadId), "問い合わせ", async () => {
      const thread = await this.services.support.threadForReply(threadId);
      if (!thread || thread.report_id) return notFound("問い合わせ");
      if (!this.services.features.sharing().includes(thread.service_id))
        return notFound("問い合わせ");
      try {
        return await createInquiryShare(this.env, actorId, input, thread);
      } catch (error) {
        return internalFailure("inquiryShare.create", error);
      }
    });
  }
  async inquiryShareServices() {
    const scope = await this.scope();
    return this.services.features.sharing().filter((id) => scope.has(id));
  }
  inquiryShareContext(ticketId: string) {
    return this.within(this.ticketIn(ticketId), "問い合わせ", async () => {
      const ticket = await this.tickets.row(ticketId);
      if (
        !ticket?.thread_id ||
        ticket.report_id ||
        ticket.merged_into ||
        !this.services.features.sharing().includes(ticket.service_id)
      )
        return notFound("問い合わせ");
      const detail = await this.services.support.detail(ticket.thread_id);
      if (!detail.ok) return detail;
      if (detail.value.reportId || detail.value.id !== ticket.thread_id)
        return notFound("問い合わせ");
      return ok({
        threadId: detail.value.id,
        messages: detail.value.messages
          .filter((m) => m.direction !== "internal_note")
          .slice(-12)
          .map((m) => ({
            id: m.id,
            speaker: m.direction === "inbound" ? ("customer" as const) : ("support" as const),
            text: m.bodyText,
          })),
      });
    });
  }
  async takeInquiryShare(token: string, actorId: string) {
    try {
      return await takeInquiryShare(
        this.env,
        actorId,
        token,
        await this.scope(),
        this.services.features.sharing(),
      );
    } catch (error) {
      return internalFailure("inquiryShare.take", error);
    }
  }
  async revokeInquiryShare(actorId: string) {
    try {
      return await revokeInquiryShare(this.env, actorId);
    } catch (error) {
      return internalFailure("inquiryShare.revoke", error);
    }
  }
  createInquiryReplyDraft(threadId: string, bodyText: unknown, actor: ActorRef) {
    return this.within(this.threadIn(threadId), "問い合わせ", () =>
      this.services.reply.saveDraft({ threadId, bodyText }, actor),
    );
  }
  createReportReplyDraft(reportId: string, bodyText: unknown, actor: ActorRef) {
    return this.within(this.reportHere(reportId), "通報", () =>
      this.services.reports.createReplyDraft(reportId, bodyText, actor),
    );
  }
  async getReportConversation(reportId: string): Promise<Result<SupportThreadDetail | null>> {
    const report = await this.getReport(reportId);
    if (!report.ok) return report;
    const threadId = report.value.supportThreadId;
    if (!threadId) return ok(null);
    const thread = await this.getSupportThread(threadId);
    return thread.ok && thread.value.reportId !== reportId ? notFound("通報の会話") : thread;
  }
  saveSupportDraft(input: unknown): Promise<Result<SupportDraft>> {
    return this.within(this.threadIn(threadIdOf(input)), "問い合わせ", () =>
      this.services.reply.saveDraft(input),
    );
  }
  deleteSupportDraft(threadId: string): Promise<Result<null>> {
    return this.within(this.threadIn(threadId), "問い合わせ", () =>
      this.services.reply.deleteDraft(threadId),
    );
  }
  async listReplyTemplates(input: unknown): Promise<Result<ReplyTemplate[]>> {
    const scope = await this.scope();
    const listed = await this.services.reply.listTemplates(input);
    if (!listed.ok || !scope.limited) return listed;
    return ok(listed.value.filter((t) => t.appId === undefined || scope.has(t.appId)));
  }
  getReplyTemplate(templateId: string): Promise<Result<ReplyTemplate>> {
    return this.within(this.templateIn(templateId, false), "定型文", () =>
      this.services.reply.getTemplate(templateId),
    );
  }
  createReplyTemplate(input: unknown, actor: ActorRef): Promise<Result<ReplyTemplate>> {
    const appId = (input as { appId?: unknown } | null)?.appId;
    return this.within(this.ownApp(appId), "アプリ", () =>
      this.services.reply.createTemplate(input, actor),
    );
  }
  updateReplyTemplate(
    templateId: string,
    input: unknown,
    actor: ActorRef,
  ): Promise<Result<ReplyTemplate>> {
    const appId = (input as { appId?: unknown } | null)?.appId;
    const allowed = Promise.all([
      this.templateIn(templateId, true),
      appId === undefined ? true : this.ownApp(appId),
    ]).then(([template, app]) => template && app);
    return this.within(allowed, "定型文", () =>
      this.services.reply.updateTemplate(templateId, input, actor),
    );
  }
  deactivateReplyTemplate(templateId: string, actor: ActorRef): Promise<Result<ReplyTemplate>> {
    return this.within(this.templateIn(templateId, true), "定型文", () =>
      this.services.reply.deactivateTemplate(templateId, actor),
    );
  }
  applyReplyTemplate(input: unknown): Promise<Result<AppliedTemplate>> {
    const templateId = (input as { templateId?: unknown } | null)?.templateId;
    const allowed = Promise.all([
      this.threadIn(threadIdOf(input)),
      typeof templateId === "string" ? this.templateIn(templateId, false) : false,
    ]).then(([thread, template]) => thread && template);
    return this.within(allowed, "問い合わせ", () => this.services.reply.applyTemplate(input));
  }
  async listAppMailSettings(): Promise<Result<AppMailSettings[]>> {
    const scope = await this.scope();
    const listed = await this.services.reply.listSettings();
    if (!listed.ok || !scope.limited) return listed;
    return ok(listed.value.filter((row) => row.appId === undefined || scope.has(row.appId)));
  }
  setAppMailSettings(input: unknown, actor: ActorRef): Promise<Result<AppMailSettings>> {
    const appId = (input as { appId?: unknown } | null)?.appId;
    return this.within(this.ownApp(appId), "アプリ", () =>
      this.services.reply.setSettings(input, actor),
    );
  }
  private templateIn(templateId: string, write: boolean) {
    return this.scope().then((s) => s.template(this.services.db, templateId, write));
  }
  /** An app of this scope; `null`/absent (deployment-wide) only without one. */
  private ownApp(appId: unknown) {
    return this.scope().then((s) =>
      appId === null || appId === undefined
        ? !s.limited
        : typeof appId === "string" && s.has(appId),
    );
  }

  // ---- Apps -------------------------------------------------------------

  async listApps(input: unknown): Promise<Result<AppSummary[]>> {
    const scope = await this.scope();
    const listed = await this.services.apps.list(input);
    if (!listed.ok) return listed;
    return ok(await this.counted(listed.value.filter((app) => scope.has(app.id))));
  }
  getApp(appId: string): Promise<Result<AppDetail>> {
    return this.within(this.appIn(appId), "アプリ", async () => {
      const app = await this.services.apps.detail(appId);
      return app.ok ? ok((await this.counted([app.value]))[0] ?? app.value) : app;
    });
  }
  /** With the inquiries the ticket platform holds counted there. */
  private async counted<T extends AppSummary>(apps: T[]): Promise<T[]> {
    try {
      const there = await this.tickets.unfinished(apps.map((app) => app.id));
      return apps.map((app) => ({ ...app, openSupport: there.get(app.id) ?? app.openSupport }));
    } catch (error) {
      // The rest of the page does not depend on this number.
      internalFailure("apps.count", error);
      return apps;
    }
  }

  getAppFeatures(appId: string) {
    return this.getApp(appId).then((app) => {
      if (!app.ok) return app;
      const expose = (kind: "inquiry" | "report") => {
        const { turnstile, receiptSignature, replySignature, ...features } = this.services.features(
          appId,
          kind,
        );
        return {
          ...features,
          receiptSignature: features.signature && receiptSignature !== false,
          replySignature: features.signature && replySignature !== false,
          turnstile: Boolean(turnstile),
          mailConfigured: this.services.reply.mailConfiguredForApp(appId),
        };
      };
      return { ok: true, value: { inquiry: expose("inquiry"), report: expose("report") } } as const;
    });
  }
  /** A new app would fall outside every scope, so only an unscoped console adds one. */
  createApp(input: unknown, actor: ActorRef): Promise<Result<AppDetail>> {
    return this.unscoped(() => this.services.apps.create(input, actor));
  }
  updateApp(appId: string, input: unknown, actor: ActorRef): Promise<Result<AppDetail>> {
    return this.within(this.appIn(appId), "アプリ", () =>
      this.services.apps.update(appId, input, actor),
    );
  }
  archiveApp(appId: string, actor: ActorRef): Promise<Result<AppDetail>> {
    return this.within(this.appIn(appId), "アプリ", () =>
      this.services.apps.setArchived(appId, true, actor),
    );
  }
  restoreApp(appId: string, actor: ActorRef): Promise<Result<AppDetail>> {
    return this.within(this.appIn(appId), "アプリ", () =>
      this.services.apps.setArchived(appId, false, actor),
    );
  }
  addAppLink(input: unknown, actor: ActorRef): Promise<Result<AppDetail>> {
    const appId = (input as { appId?: unknown } | null)?.appId;
    return this.within(this.appIn(appId), "アプリ", () => this.services.apps.addLink(input, actor));
  }
  removeAppLink(linkId: string, actor: ActorRef): Promise<Result<AppDetail>> {
    return this.within(
      this.scope().then((s) => s.link(this.services.db, linkId)),
      "リンク",
      () => this.services.apps.removeLink(linkId, actor),
    );
  }

  // ---- Notifications ----------------------------------------------------

  notificationOverview(actor: ActorRef): Promise<Result<NotificationOverview>> {
    return this.services.notifications.overview(actor);
  }
  saveNotificationSettings(input: unknown, actor: ActorRef): Promise<Result<NotificationSettings>> {
    return this.services.notifications.saveSettings(input, actor);
  }

  // ---- Cross-cutting ----------------------------------------------------

  async consoleProfile(): Promise<ConsoleProfile> {
    const { branding } = this.services;
    return {
      consoleName: branding.consoleName,
      consoleShortName: branding.consoleShortName,
      replyFromAddress: this.env.SUPPORT_EMAIL,
      defaultSignature: branding.defaultSignature,
      replyClosing: branding.replyClosing || undefined,
      defaultProjectId: branding.defaultProjectId,
    };
  }

  async listActivity(input: unknown): Promise<Result<AuditEntry[]>> {
    const parsed = listAuditInputSchema.safeParse(input ?? {});
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      return ok(await this.services.audit.list(parsed.data, await this.scope()));
    } catch (error) {
      return internalFailure("audit.list", error);
    }
  }

  async getDashboard(): Promise<Result<DashboardSummary>> {
    if (this.env.ENABLE_DASHBOARD === "false") return fail("FORBIDDEN", "集計機能は無効です。");
    const scope = await this.scope();
    const summary = await this.services.dashboard.summary(scope);
    if (!summary.ok) return summary;
    const apps = await this.services.apps.list({});
    if (!apps.ok) return apps;
    const own = apps.value.filter((app) => scope.has(app.id));
    const total = (list: AppSummary[]) => list.reduce((sum, app) => sum + app.openSupport, 0);
    const openSupport = summary.value.openSupport - total(own) + total(await this.counted(own));
    return ok({ ...summary.value, openSupport });
  }

  /**
   * Bytes in and bytes out.
   *
   * Reachable only over a Service Binding — see the class comment. There is no
   * authentication check here for the same reason there is no lock on the
   * inside of a safe: nothing outside the account can address this Worker at
   * all, and adding a shared secret between two Workers in one account would be
   * a second thing to rotate for no additional guarantee.
   */
  async listDeliveryJobs() {
    return this.services.jobs.list(await this.scope());
  }
  async retryDeliveryJob(id: string, actor: ActorRef) {
    const result = await this.services.jobs.retry(id, await this.scope(), actor);
    if (result.ok) this.ctx.waitUntil(this.services.jobs.run(id));
    return result;
  }

  /** Copies changed tickets every run, and once an hour checks that both sides agree. */
  private async mirrorTickets(): Promise<void> {
    const { mirror, tickets, handoff, reportHandover } = this.services;
    await handoff.flush();
    const copied = await mirror.run();
    await handoff.advance(mirror);
    if (copied) await reportHandover.run(mirror);
    // Comparing while tickets are still on their way would only report those.
    if (!copied || new Date().getUTCMinutes() >= 5) return;
    await mirror.compare(async (service_id, query) => {
      const page = await tickets.list({ ...query, service_id });
      if (!page.ok) throw new Error(page.error.code);
      return {
        total: page.value.total,
        items: page.value.items.map((ticket) => ({
          number: ticket.ticket_number,
          status: ticket.status,
          priority: ticket.priority,
          resolution: ticket.resolution,
          nextAction: ticket.next_action,
          slaState: ticket.sla_state,
        })),
      };
    });
  }

  async scheduled(): Promise<void> {
    await this.env.DB.prepare("DELETE FROM inquiry_mcp_shares WHERE expires_at<=?")
      .bind(Date.now())
      .run()
      .catch(() => console.log(JSON.stringify({ event: "inquiry_share.cleanup_failed" })));
    await this.env.DB.prepare(
      "UPDATE intake_verifications SET token_hash=NULL WHERE token_hash IS NOT NULL AND expires_at<=?",
    )
      .bind(Date.now())
      .run()
      .catch(() => console.log(JSON.stringify({ event: "intake.verification_cleanup_failed" })));
    await this.services.inbound
      .reconcile()
      .catch(() => console.log(JSON.stringify({ event: "delivery.reconcile_failed" })));
    await this.services.jobs
      .drain()
      .catch(() => console.log(JSON.stringify({ event: "delivery.drain_failed" })));
    await this.services.jobs
      .purge()
      .catch(() => console.log(JSON.stringify({ event: "delivery.purge_failed" })));
    await this.services.reports.retryReceipts();
    await this.services.reply
      .retryInquiryReceipts()
      .catch(() => console.log(JSON.stringify({ event: "inquiry_receipt.retry_failed" })));
    // A run may make 50 requests on Cloudflare's free plan, and each look at the mail
    // provider is one. It forgets old mail, so asking about it again never helps.
    await this.services.reply.refreshMessageIds(
      undefined,
      new Date(Date.now() - 3 * 86_400_000).toISOString(),
    );
    if (this.env.EXTERNAL_MAIL_OPERATORS !== undefined) {
      await this.externalImports()
        .expire()
        .catch(() => console.log(JSON.stringify({ event: "mail_import.expiry_failed" })));
    }
    if (this.env.EXTERNAL_MAIL_IDENTITIES !== undefined) {
      await this.outboundMail()
        .drain()
        .catch(() => console.log(JSON.stringify({ event: "mail_outbound.drain_failed" })));
    }
    await dispatchExternalMailEvents(this.env, this.services.registry, (project, ticket) =>
      this.services.handoff.number(project, ticket),
    ).catch(() => console.log(JSON.stringify({ event: "mail_events.dispatch_failed" })));
    if (this.env.EXTERNAL_MAIL_RETENTION_DAYS !== undefined) {
      await expireExternalMailBodies(
        this.env,
        this.services.registry,
        await this.services.handoff.switched().catch(() => new Map()),
      ).catch(() => console.log(JSON.stringify({ event: "mail_retention.expiry_failed" })));
    }
    await expireReportEvidence(this.env);
    // Last: it can take a while, and nobody is waiting for it.
    await this.mirrorTickets().catch((error) =>
      console.log(
        JSON.stringify({
          event: "ticket_mirror.failed",
          error: error instanceof Error ? error.message : "unknown",
        }),
      ),
    );
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const forwarded = /^\/internal\/mail-ingress\/import\/([a-z0-9-]{1,64})$/.exec(
      url.pathname,
    )?.[1];
    if (forwarded && request.method === "PUT") {
      if ((await this.scope()).limited) return json({ error: "NOT_FOUND" }, 404);
      const operator = request.headers.get("X-Mail-Operator");
      const decision = request.headers.get("X-Mail-Authentication");
      if (!request.body || !operator || !["authenticated", "quarantine"].includes(decision ?? ""))
        return json({ error: "VALIDATION_ERROR" }, 400);
      try {
        const bytes = await readInboundBytes(request.body);
        const result = await this.externalImports().receive(
          forwarded,
          bytes,
          operator,
          decision === "quarantine",
        );
        return result.ok
          ? json(result.value, 202)
          : json({ error: result.error.code }, statusForErrorCode[result.error.code]);
      } catch (error) {
        return error instanceof RangeError
          ? json({ error: "TOO_LARGE" }, 413)
          : json({ error: "MAIL_QUEUE_UNAVAILABLE" }, 503);
      }
    }
    if (url.pathname === "/internal/privacy/backfill" && request.method === "POST") {
      if ((await this.scope()).limited) return json({ error: "FORBIDDEN" }, 403);
      const input = (await request.json()) as { project?: unknown };
      if (typeof input.project !== "string") return json({ error: "INVALID_PROJECT" }, 400);
      return json(await migratePrivateStorage(this.env, input.project), 200);
    }
    if (!this.env.PRIVATE_FILES) return json({ error: "NOT_FOUND" }, 404);
    const files = new FileStore(privateBucket(this.env.PRIVATE_FILES, privateCipher(this.env)));
    const ref = /\/internal\/reports\/([^/]+)/.exec(url.pathname)?.[1];
    const message = /\/internal\/support\/messages\/([^/]+)/.exec(url.pathname)?.[1];
    const ownerDb = ref
      ? await this.services.registry.forRecord(
          "report",
          decodeURIComponent(ref),
          await this.scope(),
        )
      : message
        ? await this.services.registry.forRecord(
            "message",
            decodeURIComponent(message),
            await this.scope(),
          )
        : null;
    const reports = new ReportRepository(ownerDb ?? this.services.db);
    const support = new SupportRepository(ownerDb ?? this.services.db);

    // Uploads come from intake and mail-ingress; a scoped console only reads.
    if (request.method !== "GET" && (await this.scope()).limited) {
      return json({ error: "NOT_FOUND" }, 404);
    }

    const reportUpload = /^\/internal\/reports\/([^/]+)\/attachments$/.exec(url.pathname);
    if (reportUpload && request.method === "PUT") {
      return await putReportEvidence(
        this.env,
        decodeURIComponent(reportUpload[1] as string),
        request,
      );
    }

    const reportDownload = /^\/internal\/reports\/([^/]+)\/attachments\/([^/]+)$/.exec(
      url.pathname,
    );
    if (reportDownload && request.method === "GET") {
      const scope = await this.scope();
      if (
        !(await scope.report(this.services.db, decodeURIComponent(reportDownload[1] as string)))
      ) {
        return json({ error: "NOT_FOUND" }, 404);
      }
      const attachment = await reports.findAttachment(
        decodeURIComponent(reportDownload[1] as string),
        decodeURIComponent(reportDownload[2] as string),
      );
      if (!attachment) return json({ error: "NOT_FOUND" }, 404);
      if (Date.now() >= Date.parse(attachment.created_at) + 30 * 86400_000) {
        return json({ error: "EXPIRED" }, 410);
      }
      return await stream(
        files,
        attachment.r2_key,
        attachment.content_type,
        attachment.original_filename,
      );
    }

    if (url.pathname === "/internal/mail-ingress/raw" && request.method === "PUT") {
      try {
        const response = await this.services.inbound.store(request);
        if (response.ok) this.ctx.waitUntil(this.services.jobs.drain());
        return response;
      } catch {
        return json({ error: "MAIL_QUEUE_UNAVAILABLE" }, 503);
      }
    }

    const supportUpload = /^\/internal\/support\/messages\/([^/]+)\/attachments$/.exec(
      url.pathname,
    );
    if (supportUpload && request.method === "PUT") {
      const messageId = decodeURIComponent(supportUpload[1] as string);
      const threadId = await support.messageThreadId(messageId);
      if (!threadId) return json({ error: "NOT_FOUND" }, 404);
      const body = await readBounded(request);
      if (!body) return json({ error: "TOO_LARGE" }, 413);

      const attachmentId = newId();
      const key = await namespacedSupportKey(
        this.services.registry,
        messageId,
        threadId,
        attachmentId,
      );
      const contentType = request.headers.get("Content-Type") ?? "application/octet-stream";
      const filename = request.headers.get(ATTACHMENT_FILENAME_HEADER) ?? undefined;
      const stored = await files.put(key, body, contentType);

      if (!ownerDb) return json({ error: "NOT_FOUND" }, 404);
      await ownerDb.batch([
        support.attachmentStatement({
          id: attachmentId,
          messageId,
          r2Key: key,
          contentType,
          originalFilename: filename,
          byteSize: stored.byteSize,
          sha256: stored.sha256,
        }),
      ]);
      return json({ attachmentId, sha256: stored.sha256, byteSize: stored.byteSize }, 201);
    }

    const supportDownload = /^\/internal\/support\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(
      url.pathname,
    );
    if (supportDownload && request.method === "GET") {
      const scope = await this.scope();
      if (
        !(await scope.message(this.services.db, decodeURIComponent(supportDownload[1] as string)))
      ) {
        return json({ error: "NOT_FOUND" }, 404);
      }
      const attachment = await support.findAttachment(
        decodeURIComponent(supportDownload[1] as string),
        decodeURIComponent(supportDownload[2] as string),
      );
      if (!attachment) return json({ error: "NOT_FOUND" }, 404);
      return await stream(
        files,
        attachment.r2_key,
        attachment.content_type,
        attachment.original_filename,
      );
    }

    if (url.pathname === "/internal/health") {
      return json({ ok: true, service: "inquiry-platform-api" }, 200);
    }
    return json({ error: "NOT_FOUND" }, 404);
  }
}

function reportIdOf(input: unknown): unknown {
  return (input as { reportId?: unknown } | null)?.reportId;
}

function threadIdOf(input: unknown): unknown {
  return (input as { threadId?: unknown } | null)?.threadId;
}

async function stream(
  files: FileStore,
  key: string,
  contentType: string,
  filename: string | null,
): Promise<Response> {
  const object = await files.get(key);
  if (!object) return json({ error: "NOT_FOUND" }, 404);
  const { contentType: served, disposition } = dispositionFor(contentType, filename ?? undefined);
  return new Response(object.body, {
    headers: {
      "Content-Type": served,
      "Content-Disposition": disposition,
      // Belt and braces on top of the type allowlist: even a file served
      // inline cannot be sniffed into something executable.
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

export { HeldContacts } from "./held-contacts";
export { InquiryOperations } from "./inquiry-operations";
export { HeldIntake, Intake } from "./intake";
export { ProjectOperator } from "./project-operator";
export { ReporterMail } from "./reporter-mail";
export { AdminCore, sha256Hex };
