import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  ActorRef,
  ExternalMailOperation,
  OperatorAppliedTemplate,
  OperatorProject,
  OperatorRef,
  OperatorReply,
  OperatorReplyPreview,
  OperatorReplyResult,
  OperatorReplyTemplate,
  OperatorShare,
  OperatorSharedExcerpts,
  OperatorShareSource,
  OperatorTemplateChange,
  OperatorTemplateInput,
  OperatorTicketChange,
  OperatorTicketDetail,
  OperatorTicketPage,
  OperatorTicketQuery,
  OperatorTicketSummary,
  ProjectOperatorApi,
  ProjectOperatorProps,
  ReplyTemplate,
  ReportStatus,
  Result,
  Ticket,
  TicketDetail,
  TicketStatus,
} from "@inquiry-platform/core";
import {
  fail,
  projectOperatorPropsSchema,
  ticketTransitions,
  toPublicType,
} from "@inquiry-platform/core";
import { z } from "zod";
import { AppRepository, type AppRow } from "./db/apps";
import { FileStore, serveFile } from "./db/files";
import { SupportRepository } from "./db/support";
import { ExternalMailDesk } from "./domain/external-mail-desk";
import { internalFailure, validationFailure } from "./domain/failures";
import { Scope } from "./domain/scope";
import type { AdminCoreEnv } from "./env";
import { inquiryShareContext, shareThread } from "./inquiry-share";
import { privateCipher } from "./privacy/crypto";
import { privateBucket } from "./privacy/files";
import { buildServices } from "./services";

/** What a binding works on: an app, or a service that has no app. */
type Project = Pick<AppRow, "id" | "slug" | "name">;

const forbidden = {
  ok: false as const,
  error: { code: "FORBIDDEN" as const, message: "Not allowed for this binding." },
};
/** One answer for "another project's" and "does not exist". */
const notFound = {
  ok: false as const,
  error: { code: "NOT_FOUND" as const, message: "見つかりません。" },
};

const operatorSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(96)
    // No "@": an operator id is opaque, and an address is not.
    .regex(/^[A-Za-z0-9._:+-]+$/),
});
const querySchema = z
  .object({
    status: z.string().optional(),
    query: z.string().trim().max(200).optional(),
    sources: z
      .array(z.enum(["email", "web_form", "internal", "report"]))
      .min(1)
      .max(4)
      .optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(100000).optional(),
  })
  .strict();
const changeSchema = z
  .object({
    revision: z.number().int().min(0),
    status: z.string().optional(),
    resolution: z.string().optional(),
    nextAction: z.string().max(4000).nullable().optional(),
    nextActionAt: z.string().nullable().optional(),
  })
  .strict();
const noteSchema = z.object({ body: z.string(), idempotencyKey: z.string() }).strict();
const replySchema = z
  .object({
    body: z.string(),
    idempotencyKey: z.string(),
    reopenIfResolved: z.boolean().optional(),
    templateId: z.string().min(1).max(200).optional(),
    // Only with the binding's `allowReplyOverrides`. Form and limits here;
    // which addresses are allowed is decided in `ReplyService`.
    to: z.array(z.string().trim().min(3).max(254)).min(1).max(5).optional(),
    cc: z.array(z.string().trim().min(3).max(254)).max(10).optional(),
    subject: z.string().trim().min(1).max(200).optional(),
    from: z
      .object({ address: z.string().trim().min(3).max(254), name: z.string().max(80).optional() })
      .strict()
      .optional(),
    signature: z.string().max(2000).optional(),
  })
  .strict();
const previewSchema = z.object({ templateId: z.string().min(1).max(200).optional() }).strict();
const templateInputSchema = z
  .object({
    key: z.string(),
    name: z.string(),
    subject: z.string().nullable().optional(),
    body: z.string(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().optional(),
  })
  .strict();
const templateChangeSchema = z
  .object({
    name: z.string().optional(),
    subject: z.string().nullable().optional(),
    body: z.string().optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().optional(),
  })
  .strict();
const listTemplatesSchema = z.object({ includeInactive: z.boolean().optional() }).strict();
const signatureSchema = z.string().max(2000);
const mailRef = z.string().min(1).max(128);
/** The shape of an external-mail call; each `input` is checked where it is used. */
const externalMailSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("conversations"),
    query: z.record(z.string(), z.string()).optional(),
  }),
  z.object({ kind: z.literal("markRead"), id: mailRef }),
  z.object({ kind: z.literal("imports") }),
  z.object({ kind: z.literal("importDetail"), id: mailRef }),
  z.object({ kind: z.literal("manualImport"), input: z.unknown() }),
  z.object({ kind: z.literal("uploadEml"), id: mailRef, bytes: z.instanceof(Uint8Array) }),
  z.object({ kind: z.literal("approve"), id: mailRef, input: z.unknown() }),
  z.object({ kind: z.literal("relink"), id: mailRef, threadId: mailRef }),
  z.object({ kind: z.literal("discard"), id: mailRef }),
  z.object({ kind: z.literal("identities") }),
  z.object({ kind: z.literal("outbound"), threadId: mailRef.optional() }),
  z.object({ kind: z.literal("saveDraft"), input: z.unknown() }),
  z.object({ kind: z.literal("send"), id: mailRef, revision: z.number().int().min(0) }),
  z.object({ kind: z.literal("retry"), id: mailRef }),
]);
const CLOSING: readonly string[] = ["RESOLVED", "CLOSED"];
/** A console's outcome, as the report records it. The ticket shows it back
 * through the report projection: CONTENT_REMOVED, NO_ACTION_REQUIRED or OTHER. */
const REPORT_RESOLUTION_CODES: Record<string, string> = {
  RESOLVED: "content_removed",
  CONTENT_REMOVED: "content_removed",
  NO_ACTION_REQUIRED: "no_action_required",
  SPAM: "spam",
  DUPLICATE: "duplicate",
  INVALID: "invalid",
  USER_WITHDREW: "user_withdrew",
  ACCOUNT_ACTIONED: "account_actioned",
  FIXED: "fixed",
  OTHER: "other",
};
/** From a reopened report's TRIAGE on to the state a console asked for. */
const REOPEN_STEPS: Partial<Record<TicketStatus, TicketStatus[]>> = {
  ACKNOWLEDGED: ["ACKNOWLEDGED"],
  IN_PROGRESS: ["ACKNOWLEDGED", "IN_PROGRESS"],
};

/**
 * A project's own console, working its own tickets.
 *
 * The platform's gateway (`apps/admin`) serves operators the deployment
 * trusts through Cloudflare Access; this entrypoint serves a project that
 * runs its own admin and has already decided who may use it. Which projects a
 * binding may operate is fixed in the binding (`props` in the project's
 * Worker config), so nothing has to be added to the gateway or its Access
 * application for a project to manage its tickets.
 *
 * Every rule stays in Core: the state machine, SLA, audit, reply guards and
 * templates are the same services the gateway uses. What this adds is scope —
 * a list is always filtered to the project, and a ticket of any other project
 * answers `NOT_FOUND` exactly as a missing one does.
 */
export class ProjectOperator extends WorkerEntrypoint<AdminCoreEnv> implements ProjectOperatorApi {
  private cached?: ReturnType<typeof buildServices>;

  private get services() {
    this.cached ??= buildServices(
      this.env,
      (work) => this.ctx.waitUntil(work),
      Scope.resolve(this.env.DB, { scope: { services: this.grant()?.projects ?? [] } }),
    );
    return this.cached;
  }

  private get tickets() {
    return this.services.tickets;
  }

  private grant(): ProjectOperatorProps | null {
    const parsed = projectOperatorPropsSchema.safeParse((this.ctx as { props?: unknown }).props);
    return parsed.success ? parsed.data : null;
  }

  /** The project, if this binding may operate it and the platform knows it. */
  private async scope(
    projectSlug: string,
  ): Promise<
    { ok: true; grant: ProjectOperatorProps; app: Project } | typeof forbidden | typeof notFound
  > {
    const grant = this.grant();
    if (!grant || typeof projectSlug !== "string" || !grant.projects.includes(projectSlug)) {
      return forbidden;
    }
    // A service with inquiries of its own need not be an app. `unassigned` is
    // no project: a binding names what it works on.
    const app =
      (await new AppRepository(this.services.db).findBySlug(projectSlug)) ??
      (await this.env.DB.prepare(
        "SELECT id, slug, name FROM services WHERE slug = ? AND id <> 'unassigned' AND is_active = 1",
      )
        .bind(projectSlug)
        .first<Project>());
    return app ? { ok: true, grant, app } : notFound;
  }

  /** The acting app and, when given, the person inside it — opaque, never an address. */
  private actor(grant: ProjectOperatorProps, raw: unknown): ActorRef | null {
    const operator = operatorSchema.safeParse(raw);
    return operator.success ? { type: "app", id: `${grant.caller}:${operator.data.id}` } : null;
  }

  /** A ticket of this project, by id or number, or `null` for anything else. */
  private async ticket(app: Project, ref: string): Promise<Ticket | null> {
    if (typeof ref !== "string" || ref.length === 0 || ref.length > 200) return null;
    const row = await this.tickets.row(ref);
    return row && row.service_id === app.id ? row : null;
  }

  private async detail(id: string, offset = 0): Promise<Result<OperatorTicketDetail>> {
    const detail = await this.tickets.detail(id, offset);
    if (!detail.ok) return detail;
    return { ok: true, value: await this.view(detail.value) };
  }

  private async view(detail: TicketDetail): Promise<OperatorTicketDetail> {
    const grant = this.grant();
    const assignees = grant ? await this.assignees(grant, [detail.ticket]) : new Map();
    const result = toDetail(
      detail,
      await this.receiptId(detail.ticket),
      assignees.get(detail.ticket.id) ?? null,
      (actorId) => (grant ? ownOperator(grant, actorId) : null),
      detail.ticket.report_id ? await this.signedReports(detail.ticket.service_id) : false,
    );
    const kind = detail.ticket.report_id ? "report" : "inquiry";
    const features = this.services.features(detail.ticket.service_id, kind);
    return {
      ...result,
      canReply:
        features.enabled &&
        features.reply &&
        (result.canReply || (kind === "report" && Boolean(detail.ticket.requester_email))),
    };
  }

  /** Whether the project decides its reports through a signed moderation
   * adapter, which a console's status change must never stand in for. */
  private async signedReports(serviceId: string): Promise<boolean> {
    const app = await new AppRepository(this.services.db).findById(serviceId);
    return !app || this.services.moderation.requiresSignedDecision(app.slug);
  }

  /** Per ticket, the console operator who last moved it to ACKNOWLEDGED. */
  private async assignees(
    grant: ProjectOperatorProps,
    tickets: Ticket[],
  ): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const ids: string[] = [];
    for (const { id, acknowledged_by } of tickets) {
      const who = ownOperator(grant, acknowledged_by);
      if (acknowledged_by === undefined) ids.push(id);
      else if (who) found.set(id, who);
    }
    if (ids.length === 0) return found;
    const { results } = await this.services.db
      .prepare(
        `SELECT ticket_id, actor_id FROM ticket_events
        WHERE event_type = 'ACKNOWLEDGED' AND ticket_id IN (${ids.map(() => "?").join(",")})
        ORDER BY created_at, id`,
      )
      .bind(...ids)
      .all<{ ticket_id: string; actor_id: string | null }>();
    for (const row of results) {
      const who = ownOperator(grant, row.actor_id);
      if (who) found.set(row.ticket_id, who);
    }
    return found;
  }

  /** The reference shown to the requester. */
  private async receiptId(ticket: Ticket): Promise<string | null> {
    if (ticket.report_id) {
      const row = await this.services.db
        .prepare("SELECT external_report_id FROM reports WHERE id = ?")
        .bind(ticket.report_id)
        .first<{ external_report_id: string }>();
      return row?.external_report_id ?? null;
    }
    if (this.services.delivery(ticket.service_id).ticketNumberReceipt) {
      return ticket.ticket_number;
    }
    return ticket.thread_id;
  }

  async project(projectSlug: string): Promise<Result<OperatorProject>> {
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      return { ok: true, value: await this.projectView(scoped.app) };
    } catch (error) {
      return internalFailure("operator.project", error);
    }
  }

  async listTickets(
    projectSlug: string,
    raw: OperatorTicketQuery = {},
  ): Promise<Result<OperatorTicketPage>> {
    const parsed = querySchema.safeParse(raw ?? {});
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const { status, ...rest } = parsed.data;
      const page = await this.tickets.list({
        ...rest,
        // Always this project, whatever the caller would like to see.
        service_id: scoped.app.id,
        ...(status === "open" ? { queue: "OPEN" } : status ? { status } : {}),
      });
      if (!page.ok) return page;
      const assignees = await this.assignees(scoped.grant, page.value.items);
      return {
        ok: true,
        value: {
          items: page.value.items.map((ticket) =>
            toSummary(ticket, assignees.get(ticket.id) ?? null),
          ),
          total: page.value.total,
        },
      };
    } catch (error) {
      return internalFailure("operator.listTickets", error);
    }
  }

  async getTicket(
    projectSlug: string,
    ref: string,
    offset = 0,
  ): Promise<Result<OperatorTicketDetail>> {
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const ticket = await this.ticket(scoped.app, ref);
      if (!ticket) return notFound;
      const at = Number.isInteger(offset) && offset >= 0 ? offset : 0;
      return await this.detail(ticket.id, at);
    } catch (error) {
      return internalFailure("operator.getTicket", error);
    }
  }

  /**
   * One file a mail came with, as `timeline` lists it. Bytes do not fit the
   * other answers' shape, so this one is a `Response`: 404 for anything that
   * is not this ticket's.
   */
  async attachment(projectSlug: string, ref: string, attachmentId: string): Promise<Response> {
    const missing = () => Response.json({ error: "NOT_FOUND" }, { status: 404 });
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok || typeof attachmentId !== "string") return missing();
      const ticket = await this.ticket(scoped.app, ref);
      if (!ticket?.thread_id || !this.env.PRIVATE_FILES) return missing();
      const db = await this.services.registry.forProject(scoped.app.id);
      const found = await new SupportRepository(db).findThreadAttachment(
        ticket.thread_id,
        attachmentId,
      );
      if (!found) return missing();
      return await serveFile(
        new FileStore(privateBucket(this.env.PRIVATE_FILES, privateCipher(this.env))),
        found.r2_key,
        found.content_type,
        found.original_filename,
      );
    } catch (error) {
      internalFailure("operator.attachment", error);
      return Response.json({ error: "INTERNAL_ERROR" }, { status: 500 });
    }
  }

  async changeTicket(
    projectSlug: string,
    ticketId: string,
    raw: OperatorTicketChange,
    operator: OperatorRef,
  ): Promise<Result<OperatorTicketDetail>> {
    const parsed = changeSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const actor = this.actor(scoped.grant, operator);
      if (!actor) return forbidden;
      const ticket = await this.ticket(scoped.app, ticketId);
      if (!ticket) return notFound;
      const change = parsed.data;
      if (
        ticket.report_id &&
        (change.resolution !== undefined ||
          (change.status !== undefined &&
            change.status !== ticket.status &&
            (CLOSING.includes(change.status) || CLOSING.includes(ticket.status))))
      ) {
        return await this.decideReport(ticket, ticket.report_id, change, actor);
      }
      // Rebuilt field by field: no project, owner or priority override
      // reaches Core from here, only what a project console decides.
      const result = await this.tickets.change(
        {
          id: ticket.id,
          revision: change.revision,
          ...(change.status !== undefined ? { status: change.status } : {}),
          ...(change.resolution !== undefined ? { resolution: change.resolution } : {}),
          ...(change.nextAction !== undefined ? { next_action: change.nextAction } : {}),
          ...(change.nextActionAt !== undefined ? { next_action_at: change.nextActionAt } : {}),
        },
        actor,
      );
      return result.ok ? { ok: true, value: await this.view(result.value) } : result;
    } catch (error) {
      return internalFailure("operator.changeTicket", error);
    }
  }

  /**
   * A console resolving, closing or reopening a report ticket. The ticket of a
   * report only mirrors the report, so the decision is made on the report
   * through `ReportService` — its state machine, audit and signed-moderation
   * refusal — and the ticket follows by projection. A console keeps working in
   * ticket terms: 解決 is `actioned` with the chosen outcome, クローズ is
   * `closed`, and reopening goes back to review and on to 対応中.
   */
  private async decideReport(
    ticket: Ticket,
    reportId: string,
    change: z.infer<typeof changeSchema>,
    actor: ActorRef,
  ): Promise<Result<OperatorTicketDetail>> {
    if (change.nextAction !== undefined || change.nextActionAt !== undefined)
      return fail("VALIDATION_ERROR", "通報の判定と次のアクションは別々に変更してください。");
    if (ticket.revision !== change.revision)
      return fail("CONFLICT", "別の操作が反映されました。再読み込みしてください。");
    const target = (change.status ?? ticket.status) as TicketStatus;
    if (target !== ticket.status && !ticketTransitions[ticket.status].includes(target))
      return fail("INVALID_STATUS_TRANSITION", "この状態には遷移できません。");
    const reports = this.services.reports;
    const current = await reports.detail(reportId);
    if (!current.ok) return current;
    let status = current.value.status;
    const move = async (to: ReportStatus, note?: string) => {
      const moved = await reports.changeStatus({ reportId, to, ...(note ? { note } : {}) }, actor);
      if (moved.ok) status = moved.value.status;
      return moved;
    };

    if (CLOSING.includes(target)) {
      const code = change.resolution ? REPORT_RESOLUTION_CODES[change.resolution] : undefined;
      if (change.resolution && !code) return fail("VALIDATION_ERROR", "処理結果を選んでください。");
      if (!code && !(target === "CLOSED" && status === "actioned"))
        return fail("VALIDATION_ERROR", "処理結果を選んでください。");
      if (code) {
        const recorded = await reports.updateResolution({ reportId, resolutionCode: code }, actor);
        if (!recorded.ok) return recorded;
      }
      const path: ReportStatus[] =
        target === "RESOLVED"
          ? status === "open"
            ? ["reviewing", "actioned"]
            : status === "reviewing"
              ? ["actioned"]
              : []
          : status === "closed"
            ? []
            : ["closed"];
      if (target === "RESOLVED" && status === "closed")
        return fail("INVALID_STATUS_TRANSITION", "この状態には遷移できません。");
      for (const to of path) {
        const moved = await move(to);
        if (!moved.ok) return moved;
      }
    } else {
      // Reopening: a report goes back to review (an `actioned` one is closed
      // first, the only way out of it), and the ticket on to the state asked.
      if (status === "actioned") {
        const closed = await move("closed");
        if (!closed.ok) return closed;
      }
      if (status === "closed") {
        const reviewing = await move("reviewing", "コンソールから対応を再開しました。");
        if (!reviewing.ok) return reviewing;
      }
      for (const step of REOPEN_STEPS[target] ?? []) {
        const row = await this.tickets.row(ticket.id);
        if (!row) return notFound;
        if (row.status === target) break;
        const moved = await this.tickets.change(
          { id: ticket.id, revision: row.revision, status: step },
          actor,
        );
        if (!moved.ok) return moved;
      }
    }
    return await this.detail(ticket.id);
  }

  async addNote(
    projectSlug: string,
    ticketId: string,
    raw: { body: string; idempotencyKey: string },
    operator: OperatorRef,
  ): Promise<Result<OperatorTicketDetail>> {
    const parsed = noteSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const actor = this.actor(scoped.grant, operator);
      if (!actor) return forbidden;
      const ticket = await this.ticket(scoped.app, ticketId);
      if (!ticket) return notFound;
      const result = await this.tickets.note({ id: ticket.id, ...parsed.data }, actor);
      return result.ok ? { ok: true, value: await this.view(result.value) } : result;
    } catch (error) {
      return internalFailure("operator.addNote", error);
    }
  }

  async previewReply(
    projectSlug: string,
    ticketId: string,
    raw: { templateId?: string } = {},
  ): Promise<Result<OperatorReplyPreview>> {
    const parsed = previewSchema.safeParse(raw ?? {});
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const ticket = await this.ticket(scoped.app, ticketId);
      if (!ticket) return notFound;
      const templateId = parsed.data.templateId;
      if (templateId && !(await this.ownTemplate(scoped.app, templateId))) return notFound;
      let envelope: Awaited<ReturnType<typeof this.services.reply.preview>>;
      if (ticket.report_id) {
        envelope = await this.services.reports.previewToReporter(ticket.report_id, templateId);
      } else {
        if (!ticket.thread_id || !ticket.requester_email) {
          return {
            ok: false,
            error: { code: "CONFLICT", message: "返信先のメール会話がありません。" },
          };
        }
        envelope = await this.services.reply.previewThread(ticket.thread_id, templateId);
      }
      if (!envelope.ok) return envelope;
      return {
        ok: true,
        value: { ...envelope.value, overridesAllowed: scoped.grant.allowReplyOverrides === true },
      };
    } catch (error) {
      return internalFailure("operator.previewReply", error);
    }
  }

  async reply(
    projectSlug: string,
    ticketId: string,
    raw: OperatorReply,
    operator: OperatorRef,
  ): Promise<Result<OperatorReplyResult>> {
    const parsed = replySchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const actor = this.actor(scoped.grant, operator);
      if (!actor) return forbidden;
      const { to, cc, subject, from, signature } = parsed.data;
      const overriding =
        to !== undefined ||
        cc !== undefined ||
        subject !== undefined ||
        from !== undefined ||
        signature !== undefined;
      // A binding that was not given it cannot choose where a reply goes.
      if (overriding && scoped.grant.allowReplyOverrides !== true) return forbidden;
      const ticket = await this.ticket(scoped.app, ticketId);
      if (!ticket) return notFound;
      const templateId = parsed.data.templateId;
      if (templateId && !(await this.ownTemplate(scoped.app, templateId))) return notFound;
      const options = {
        ...(overriding
          ? {
              overrides: {
                ...(to !== undefined ? { to } : {}),
                ...(cc !== undefined ? { cc } : {}),
                ...(subject !== undefined ? { subject } : {}),
                ...(from !== undefined ? { from } : {}),
                ...(signature !== undefined ? { signature } : {}),
              },
            }
          : {}),
      };
      if (ticket.report_id) {
        const sent = await this.services.reports.replyToReporter(
          ticket.report_id,
          {
            bodyText: parsed.data.body,
            idempotencyKey: parsed.data.idempotencyKey,
            ...(templateId ? { templateId } : {}),
          },
          actor,
          options,
        );
        return sent.ok ? this.detail(ticket.id) : sent;
      }
      if (!ticket.thread_id || !ticket.requester_email) {
        return {
          ok: false,
          error: { code: "CONFLICT", message: "返信先のメール会話がありません。" },
        };
      }
      const sent = await this.services.reply.send(
        {
          threadId: ticket.thread_id,
          bodyText: parsed.data.body,
          idempotencyKey: parsed.data.idempotencyKey,
          reopenIfResolved: parsed.data.reopenIfResolved ?? false,
          ...(templateId ? { templateId } : {}),
        },
        actor,
        options,
      );
      if (!sent.ok) return sent;
      return await this.detail(ticket.id);
    } catch (error) {
      return internalFailure("operator.reply", error);
    }
  }

  /** What a console may prepare a share from: the ticket's last mails, no notes. */
  async shareSource(projectSlug: string, ref: string): Promise<Result<OperatorShareSource>> {
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const ticket = await this.ticket(scoped.app, ref);
      if (!ticket) return notFound;
      const source = await inquiryShareContext(this.services, ticket.id);
      return source.ok ? { ok: true, value: { messages: source.value.messages } } : source;
    } catch (error) {
      return internalFailure("operator.shareSource", error);
    }
  }

  /** Seals reviewed excerpts behind a one-time code. The person's next replaces it. */
  async createShare(
    projectSlug: string,
    ref: string,
    share: unknown,
    operator: OperatorRef,
  ): Promise<Result<OperatorShare>> {
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const actor = this.actor(scoped.grant, operator);
      if (!actor?.id) return forbidden;
      const ticket = await this.ticket(scoped.app, ref);
      if (!ticket?.thread_id) return notFound;
      return await shareThread(this.env, this.services, ticket.thread_id, share, {
        type: actor.type,
        id: actor.id,
      });
    } catch (error) {
      return internalFailure("operator.createShare", error);
    }
  }

  /**
   * External mail of this project. `operator.id` is the bare id listed in
   * `EXTERNAL_MAIL_OPERATORS`; anybody else finds no such project.
   */
  async externalMail(
    projectSlug: string,
    raw: ExternalMailOperation,
    operator: OperatorRef,
  ): Promise<Result<unknown>> {
    const parsed = externalMailSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const person = operatorSchema.safeParse(operator);
    if (!person.success) return forbidden;
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const project = scoped.app.id;
      const { id } = person.data;
      const reviewer = { id, canReview: true, canQuarantine: true };
      const sender = { id, canSend: true };
      const desk = new ExternalMailDesk(this.env, this.services, Scope.service(project), (work) =>
        this.ctx.waitUntil(work),
      );
      const op = parsed.data;
      switch (op.kind) {
        case "conversations":
          return await desk.conversations(project, reviewer, op.query ?? {});
        case "markRead":
          return await desk.conversations(project, reviewer, {}, op.id);
        case "imports":
          return await desk.imports(project, reviewer, { kind: "list" });
        case "importDetail":
          return await desk.imports(project, reviewer, { kind: "detail", id: op.id });
        case "manualImport":
          return await desk.imports(project, reviewer, { kind: "manual", input: op.input });
        case "uploadEml":
          return await desk.imports(project, reviewer, {
            kind: "upload",
            id: op.id,
            bytes: op.bytes,
          });
        case "approve":
        case "relink":
        case "discard":
          return await desk.imports(project, reviewer, op);
        case "identities":
          return await desk.outbound(project, sender, { kind: "identities" });
        case "outbound":
          return await desk.outbound(project, sender, { kind: "list", threadId: op.threadId });
        case "saveDraft":
          return await desk.outbound(project, sender, { kind: "draft", input: op.input });
        case "send":
        case "retry":
          return await desk.outbound(project, sender, op);
      }
    } catch (error) {
      return internalFailure("operator.externalMail", error);
    }
  }

  async listDeliveryJobs(projectSlug: string) {
    const scoped = await this.scope(projectSlug);
    if (!scoped.ok) return scoped;
    return this.services.jobs.list(Scope.service(scoped.app.id));
  }
  async retryDeliveryJob(projectSlug: string, jobId: string, operator: OperatorRef) {
    const scoped = await this.scope(projectSlug);
    if (!scoped.ok) return scoped;
    const actor = this.actor(scoped.grant, operator);
    if (!actor) return forbidden;
    const result = await this.services.jobs.retry(jobId, Scope.service(scoped.app.id), actor);
    if (result.ok) this.ctx.waitUntil(this.services.jobs.run(jobId));
    return result;
  }

  async setSignature(
    projectSlug: string,
    signature: string,
    operator: OperatorRef,
  ): Promise<Result<OperatorProject>> {
    const parsed = signatureSchema.safeParse(signature);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const actor = this.actor(scoped.grant, operator);
      if (!actor) return forbidden;
      const saved = await this.services.reply.setSettings(
        { appId: scoped.app.id, signatureText: parsed.data.trim() },
        actor,
      );
      if (!saved.ok) return saved;
      return { ok: true, value: await this.projectView(scoped.app) };
    } catch (error) {
      return internalFailure("operator.setSignature", error);
    }
  }

  /** The project's sender display name and signature, saved together. Used by
   * replies and by external mail. An empty name uses the deployment's. */
  async setSender(
    projectSlug: string,
    sender: { fromName: string; signature: string },
    operator: OperatorRef,
  ): Promise<Result<OperatorProject>> {
    const parsed = z.object({ fromName: z.string(), signature: signatureSchema }).safeParse(sender);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const actor = this.actor(scoped.grant, operator);
      if (!actor) return forbidden;
      const saved = await this.services.reply.setSettings(
        {
          appId: scoped.app.id,
          signatureText: parsed.data.signature.trim(),
          fromName: parsed.data.fromName,
        },
        actor,
      );
      if (!saved.ok) return saved;
      return { ok: true, value: await this.projectView(scoped.app) };
    } catch (error) {
      return internalFailure("operator.setSender", error);
    }
  }

  async listTemplates(
    projectSlug: string,
    raw: { includeInactive?: boolean } = {},
  ): Promise<Result<OperatorReplyTemplate[]>> {
    const parsed = listTemplatesSchema.safeParse(raw ?? {});
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const listed = await this.services.reply.listTemplates({
        forAppId: scoped.app.id,
        includeInactive: parsed.data.includeInactive ?? false,
      });
      if (!listed.ok) return listed;
      // `forAppId` also returns the deployment's shared templates; a project
      // console neither sees nor edits those.
      return {
        ok: true,
        value: listed.value.filter((row) => row.appId === scoped.app.id).map(toTemplate),
      };
    } catch (error) {
      return internalFailure("operator.listTemplates", error);
    }
  }

  async createTemplate(
    projectSlug: string,
    raw: OperatorTemplateInput,
    operator: OperatorRef,
  ): Promise<Result<OperatorReplyTemplate>> {
    const parsed = templateInputSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const actor = this.actor(scoped.grant, operator);
      if (!actor) return forbidden;
      const { subject, ...rest } = parsed.data;
      const created = await this.services.reply.createTemplate(
        {
          ...rest,
          ...(subject ? { subject } : {}),
          category: "general",
          // Always this project's: a console cannot write a shared template.
          appId: scoped.app.id,
        },
        actor,
      );
      return created.ok ? { ok: true, value: toTemplate(created.value) } : created;
    } catch (error) {
      return internalFailure("operator.createTemplate", error);
    }
  }

  async updateTemplate(
    projectSlug: string,
    templateId: string,
    raw: OperatorTemplateChange,
    operator: OperatorRef,
  ): Promise<Result<OperatorReplyTemplate>> {
    const parsed = templateChangeSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const actor = this.actor(scoped.grant, operator);
      if (!actor) return forbidden;
      if (!(await this.ownTemplate(scoped.app, templateId))) return notFound;
      const updated = await this.services.reply.updateTemplate(templateId, parsed.data, actor);
      return updated.ok ? { ok: true, value: toTemplate(updated.value) } : updated;
    } catch (error) {
      return internalFailure("operator.updateTemplate", error);
    }
  }

  async applyTemplate(
    projectSlug: string,
    ticketRef: string,
    templateId: string,
  ): Promise<Result<OperatorAppliedTemplate>> {
    try {
      const scoped = await this.scope(projectSlug);
      if (!scoped.ok) return scoped;
      const ticket = await this.ticket(scoped.app, ticketRef);
      if (!ticket || !(await this.ownTemplate(scoped.app, templateId))) return notFound;
      if (!ticket.thread_id) {
        return {
          ok: false,
          error: { code: "CONFLICT", message: "返信先のメール会話がありません。" },
        };
      }
      const applied = await this.services.reply.applyTemplate({
        threadId: ticket.thread_id,
        templateId,
      });
      if (!applied.ok) return applied;
      return {
        ok: true,
        value: {
          body: applied.value.bodyText,
          unresolved: applied.value.unresolved,
          subject: applied.value.subject,
        },
      };
    } catch (error) {
      return internalFailure("operator.applyTemplate", error);
    }
  }

  /** A template of this project, or `null` for a shared one, another
   * project's, or none. */
  private async ownTemplate(app: Project, templateId: unknown): Promise<ReplyTemplate | null> {
    if (typeof templateId !== "string" || templateId.length === 0 || templateId.length > 200) {
      return null;
    }
    const found = await this.services.reply.getTemplate(templateId);
    return found.ok && found.value.appId === app.id ? found.value : null;
  }

  private async projectView(app: Project): Promise<OperatorProject> {
    const settings = await this.services.reply.listSettings();
    const own = settings.ok ? settings.value.find((row) => row.appId === app.id) : undefined;
    return {
      id: app.id,
      slug: app.slug,
      name: app.name,
      mailConfigured: this.services.reply.mailConfiguredForApp(app.id),
      signature: own?.signatureText ?? "",
      fromName: own?.fromName ?? "",
    };
  }
}

function toTemplate(template: ReplyTemplate): OperatorReplyTemplate {
  return {
    id: template.id,
    key: template.key,
    name: template.name,
    subject: template.subject ?? null,
    body: template.body,
    isActive: template.isActive,
    sortOrder: template.sortOrder,
    updatedAt: template.updatedAt,
  };
}

/** An actor recorded as `<caller>:<operator id>` by this binding, as the
 * project knows it; anything recorded by someone else stays hidden. */
function ownOperator(
  grant: ProjectOperatorProps,
  actorId: string | null | undefined,
): string | null {
  const prefix = `${grant.caller}:`;
  return actorId?.startsWith(prefix) ? actorId.slice(prefix.length) || null : null;
}

function toSummary(ticket: Ticket, assignee: string | null): OperatorTicketSummary {
  return {
    id: ticket.id,
    number: ticket.ticket_number,
    status: ticket.status,
    type: toPublicType(ticket.type),
    source: ticket.operator_source ?? (ticket.report_id ? "report" : "internal"),
    resolution: ticket.resolution,
    priority: ticket.priority,
    subject: ticket.subject,
    mailSubject: ticket.mail_subject ?? null,
    requesterEmail: ticket.requester_email,
    slaState: ticket.sla_state,
    nextAction: ticket.next_action,
    nextActionAt: ticket.next_action_at,
    assignee,
    createdAt: ticket.created_at,
    updatedAt: ticket.updated_at,
    ...(ticket.url ? { url: ticket.url } : {}),
  };
}

function toDetail(
  detail: TicketDetail,
  receiptId: string | null,
  assignee: string | null,
  by: (actorId: string | null) => string | null,
  signedReports: boolean,
): OperatorTicketDetail {
  const { ticket } = detail;
  return {
    ...toSummary(ticket, assignee),
    receiptId,
    revision: ticket.revision,
    acknowledgedAt: ticket.acknowledged_at,
    resolvedAt: ticket.resolved_at,
    closedAt: ticket.closed_at,
    // A report's outcome is decided through the report (see `decideReport`),
    // which a signed-moderation project can only do with a signed decision.
    allowedStatuses: [...(ticketTransitions[ticket.status] ?? [])].filter(
      (status) =>
        !ticket.report_id ||
        !signedReports ||
        (!CLOSING.includes(status) && !CLOSING.includes(ticket.status)),
    ),
    canReply: ticket.thread_id !== null && ticket.requester_email !== null,
    timeline: detail.timeline.map((item) =>
      item.kind === "message"
        ? {
            kind: "message" as const,
            id: item.value.id,
            direction:
              item.value.visibility === "INTERNAL"
                ? ("note" as const)
                : item.value.direction === "INBOUND"
                  ? ("inbound" as const)
                  : ("outbound" as const),
            sender: item.value.sender,
            recipient: item.value.visibility === "INTERNAL" ? null : item.value.recipient,
            subject: item.value.visibility === "INTERNAL" ? null : (item.value.subject ?? null),
            body: item.value.body,
            attachments: (item.value.attachments ?? []).map(({ id, originalFilename }) => ({
              id,
              filename: originalFilename,
            })),
            createdAt: item.value.created_at,
          }
        : {
            kind: "event" as const,
            id: item.value.id,
            type: item.value.event_type,
            by: by(item.value.actor_id),
            createdAt: item.value.created_at,
          },
    ),
    totalTimeline: detail.totalTimeline,
  };
}
