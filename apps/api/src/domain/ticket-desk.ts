import {
  type ActorRef,
  createTicketSchema,
  decodeMailRecipientHeaders,
  fail,
  ok,
  type Result,
  type SlaState,
  type Ticket,
  type TicketDashboard,
  type TicketDetail,
  type TicketEvent,
  type TicketListInput,
  type TicketMessage,
  type TicketPage,
  type TicketRelation,
  type TicketStatus,
  type TicketType,
  ticketChangeSchema,
  ticketListSchema,
  ticketMergeSchema,
  ticketNoteSchema,
  ticketRelationSchema,
  ticketTypes,
} from "@inquiry-platform/core";
import type { ProjectFeatures } from "../project-features";
import type { ProjectRegistry } from "../storage/database";
import type {
  TicketDetail as PlatformDetail,
  TicketEvent as PlatformEvent,
  TicketSummary as PlatformSummary,
  TicketDesk as PlatformTickets,
  TicketKind,
  Result as TicketResult,
} from "../vendor/ticket-sdk";
import { internalFailure, notFound, validationFailure } from "./failures";
import { Scope } from "./scope";
import { categoryOf, type TicketHandoff } from "./ticket-handoff";
import type { TicketService } from "./ticket-service";

/**
 * The tickets every console works on, whichever platform holds them.
 *
 * Until a project is handed over (`ticket-handoff.ts`) this is
 * {@link TicketService}. After that its inquiries come from the ticket
 * platform, joined with what only this one has: the address, the messages and
 * the attachments. Callers see one shape either way.
 */

/** This platform's name in the ticket platform's binding (`caller`). */
export const CALLER = "inquiry-platform";
const PAGE = 100;
const TIMELINE = 50;

const statusOf: Record<string, TicketStatus> = {
  new: "NEW",
  triage: "TRIAGE",
  acknowledged: "ACKNOWLEDGED",
  in_progress: "IN_PROGRESS",
  waiting_requester: "WAITING_CUSTOMER",
  waiting_internal: "WAITING_INTERNAL",
  resolved: "RESOLVED",
  closed: "CLOSED",
  // The `simple` and `incident` workflows.
  open: "NEW",
  done: "CLOSED",
  detected: "NEW",
  investigating: "IN_PROGRESS",
};
const status = (state: unknown) => statusOf[String(state)] ?? "NEW";
const FINISHED: readonly string[] = ["RESOLVED", "CLOSED"];

const eventTypes: Record<string, TicketEvent["event_type"]> = {
  created: "TICKET_CREATED",
  state_changed: "STATUS_CHANGED",
  moved: "STATUS_CHANGED",
  acknowledged: "ACKNOWLEDGED",
  resolved: "RESOLVED",
  recovered: "RESOLVED",
  decided: "RESOLVED",
  closed: "CLOSED",
  reopened: "REOPENED",
  requester_replied: "MESSAGE_RECEIVED",
  responded: "MESSAGE_SENT",
  priority_changed: "PRIORITY_CHANGED",
  assignee_changed: "ASSIGNMENT_CHANGED",
  category_changed: "CATEGORY_CHANGED",
  next_action_changed: "NEXT_ACTION_CHANGED",
  relation_added: "RELATION_ADDED",
  merged: "MERGED",
};

const slaRank: Record<SlaState, number> = { BREACHED: 0, AT_RISK: 1, OK: 2 };
/** The order both platforms list in. */
const byUrgency = (a: Ticket, b: Ticket) =>
  a.priority.localeCompare(b.priority) ||
  slaRank[a.sla_state] - slaRank[b.sla_state] ||
  a.created_at.localeCompare(b.created_at) ||
  a.id.localeCompare(b.id);

const opaque = /^[A-Za-z0-9._:+-]{1,96}$/;
const operatorOf = (actor: ActorRef) => ({
  id: actor.id && opaque.test(actor.id) ? actor.id : actor.type,
});
/** An actor as this platform recorded it. The platform itself is nobody. */
const actorOf = (actor: string | null) =>
  actor === CALLER
    ? null
    : actor?.startsWith(`${CALLER}:`)
      ? actor.slice(CALLER.length + 1)
      : actor;

/** The other platform did not answer, or not with a ticket. */
class Unanswered extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
function given<T>(answer: TicketResult<T>): T {
  if (!answer.ok) throw new Unanswered(answer.error.code);
  return answer.value;
}

type External = { actorId: string; origin?: string; unread?: string };
interface Conversation {
  id: string;
  source: "email" | "web_form" | "internal";
  requester_email: string | null;
  mail_subject: string | null;
  mail_origin?: Ticket["mail_origin"];
  unread?: number;
}
/** Where a ticket is: `project` over there, or undefined for one of ours. */
interface Place {
  serviceId: string;
  project?: string;
  /** What the other platform finds it by. */
  ref: string;
}

export class TicketDesk {
  constructor(
    private readonly registry: ProjectRegistry,
    /** Read only: every project of the scope. */
    private readonly db: D1Database,
    private readonly ours: TicketService,
    private readonly handoff: TicketHandoff,
    private readonly features: ProjectFeatures,
    private readonly platform?: PlatformTickets,
    private readonly scope: Scope | Promise<Scope> = Scope.all,
  ) {}

  // Settings and lookups that only this platform has.
  masters = (...input: Parameters<TicketService["masters"]>) => this.ours.masters(...input);
  saveMaster = (...input: Parameters<TicketService["saveMaster"]>) =>
    this.ours.saveMaster(...input);
  source = (...input: Parameters<TicketService["source"]>) => this.ours.source(...input);

  // ---- Finding one ---------------------------------------------------------

  private async place(ref: string): Promise<Place | null> {
    const [switched, scope] = [await this.handoff.switched(), await this.scope];
    if (switched.size === 0 || !this.platform) return { serviceId: "", ref };
    const link = await this.registry.raw
      .prepare(
        "SELECT ticket_id,project_id,number FROM ticket_links WHERE (ticket_id=? OR number=?) AND number IS NOT NULL",
      )
      .bind(ref, ref)
      .first<{ ticket_id: string; project_id: string; number: string }>();
    const project = link && switched.get(link.project_id);
    if (link && project)
      return scope.has(link.project_id)
        ? { serviceId: link.project_id, project, ref: link.number }
        : null;
    const row = await this.ours.row(ref);
    if (row) {
      const there = switched.get(row.service_id);
      const number = there && (await this.handoff.number(row.service_id, row.id));
      if (there && number) return { serviceId: row.service_id, project: there, ref: number };
      // Its number is on its way. What is here is no longer kept up to date.
      if (there && number === null) throw new Unanswered("NOT_OPENED_YET");
      return { serviceId: row.service_id, ref };
    }
    // Opened by another system: an incident, a report.
    const found = await this.platform.get({ ref });
    if (!found.ok) {
      if (["NOT_FOUND", "FORBIDDEN", "VALIDATION_ERROR"].includes(found.error.code)) return null;
      throw new Unanswered(found.error.code);
    }
    const owner = [...switched].find(([, slug]) => slug === found.value.project)?.[0];
    return owner && scope.has(owner) && this.shows(owner, found.value)
      ? { serviceId: owner, project: found.value.project, ref: found.value.id }
      : null;
  }

  /** Whether the ticket platform holds it, in a project of this caller. */
  async has(ref: string): Promise<boolean> {
    return Boolean((await this.place(ref))?.project);
  }

  /** The other platform also has copies of the reports that are still worked on here. */
  private shows(serviceId: string, ticket: PlatformSummary) {
    return ticket.kind !== "report"
      ? true
      : this.features.moderationPlatform(serviceId) && ticket.source.system !== CALLER;
  }

  private kinds(serviceId: string): TicketKind[] {
    return this.features.moderationPlatform(serviceId)
      ? ["inquiry", "incident", "report"]
      : ["inquiry", "incident"];
  }

  /** `null` for one that does not exist. Throws when nobody can tell right now. */
  async row(ref: string): Promise<Ticket | null> {
    const place = await this.place(ref);
    if (!place) return null;
    if (!place.project) return this.ours.row(ref);
    const detail = given(await (this.platform as PlatformTickets).get({ ref: place.ref }));
    return this.full(place.serviceId, detail);
  }

  /**
   * The ticket a reply on this conversation has to respect. `null`: one of
   * ours. `ticket: null`: the other platform cannot say, and a person should
   * not have to wait for their answer because of that.
   */
  async forReply(threadId: string): Promise<{ ticket: Ticket | null } | null> {
    if ((await this.handoff.switched()).size === 0) return null;
    const source = await this.ours.source("support", threadId);
    if (!source.ok) return null;
    try {
      const place = await this.place(source.value.id);
      if (!place?.project) return null;
      return { ticket: await this.row(source.value.id) };
    } catch (error) {
      internalFailure("ticket.forReply", error);
      return { ticket: null };
    }
  }

  // ---- Reading -------------------------------------------------------------

  /** One of theirs in the shape every console here knows. */
  private ticket(
    serviceId: string,
    name: string,
    from: PlatformSummary,
    talk?: Conversation,
  ): Ticket {
    const type = (from.category ?? "").toUpperCase() as TicketType;
    return {
      id: from.kind === "inquiry" && from.source.system === CALLER ? from.source.ref : from.id,
      ticket_number: from.number,
      type:
        from.kind === "report"
          ? "REPORT"
          : from.kind === "incident"
            ? "INCIDENT"
            : ticketTypes.includes(type)
              ? type
              : "INQUIRY",
      status: status(from.state),
      // An incident that ended by itself was resolved, in the words here.
      resolution:
        from.resolution === "recovered"
          ? "RESOLVED"
          : ((from.resolution?.toUpperCase() as Ticket["resolution"]) ?? null),
      priority: from.priority,
      impact: from.impact.toUpperCase() as Ticket["impact"],
      urgency: from.urgency.toUpperCase() as Ticket["urgency"],
      priority_override: null,
      service_id: serviceId,
      service_name: name,
      component_id: null,
      category_id: null,
      assignment_group_id: null,
      assignee_id: from.assignee,
      subject: from.title,
      summary: null,
      requester_id: null,
      requester_email: talk?.requester_email ?? null,
      created_at: from.occurredAt,
      updated_at: from.updatedAt,
      acknowledged_at: null,
      first_response_at: null,
      resolved_at: null,
      closed_at: null,
      next_action: from.nextAction,
      next_action_at: from.nextActionAt,
      revision: 0,
      merged_into: from.mergedInto,
      sla_ack_minutes: null,
      sla_response_minutes: null,
      sla_resolution_minutes: null,
      sla_state: from.slaState.toUpperCase() as SlaState,
      report_id: null,
      thread_id: talk?.id ?? null,
      operator_source: talk?.source ?? (from.kind === "report" ? "report" : "internal"),
      mail_subject: talk?.mail_subject ?? null,
      acknowledged_by: actorOf(from.acknowledgedBy),
      // An inquiry is worked right here; the rest has a console of its own.
      url: talk ? null : from.url,
      ...(talk?.mail_origin ? { mail_origin: talk.mail_origin } : {}),
      ...(talk?.unread === undefined ? {} : { unread: talk.unread }),
    };
  }

  private async full(serviceId: string, from: PlatformDetail): Promise<Ticket> {
    const [ticket] = await this.joined(serviceId, [from]);
    return {
      ...(ticket as Ticket),
      summary: from.summary,
      acknowledged_at: from.acknowledgedAt,
      first_response_at: from.respondedAt,
      resolved_at: from.resolvedAt,
      closed_at: from.closedAt,
      revision: from.revision,
      sla_ack_minutes: from.sla.ack,
      sla_response_minutes: from.sla.response,
      sla_resolution_minutes: from.sla.resolution,
    };
  }

  /** With the conversations, which only this platform has. */
  private async joined(
    serviceId: string,
    tickets: PlatformSummary[],
    external?: External,
  ): Promise<Ticket[]> {
    const refs = tickets.flatMap((ticket) =>
      ticket.kind === "inquiry" && ticket.source.system === CALLER ? [ticket.source.ref] : [],
    );
    const db = await this.registry.forProject(serviceId);
    const [service, talks] = await Promise.all([
      this.registry.raw
        .prepare("SELECT name FROM services WHERE id=?")
        .bind(serviceId)
        .first<string>("name"),
      refs.length === 0
        ? []
        : db
            .prepare(
              `SELECT th.id,th.source,NULLIF(th.requester_email,'') AS requester_email,
                COALESCE(th.mail_subject,CASE WHEN th.source='email' THEN th.subject END) AS mail_subject${
                  external
                    ? `,COALESCE((SELECT i.source FROM external_mail_imports i WHERE i.project_id=?1 AND i.thread_id=th.id AND i.state='approved' ORDER BY i.owns_thread DESC,i.approved_at LIMIT 1),
                        CASE th.source WHEN 'email' THEN 'direct' WHEN 'web_form' THEN 'web_form' ELSE 'operator' END) AS mail_origin,
                      EXISTS(SELECT 1 FROM ticket_messages m WHERE m.ticket_id=th.id AND m.direction='INBOUND' AND m.visibility='PUBLIC'
                        AND m.created_at>COALESCE((SELECT last_read_at FROM external_mail_read_state r WHERE r.project_id=?1 AND r.ticket_id=th.id AND r.actor_id=?3),'')) AS unread`
                    : ""
                }
               FROM support_threads th WHERE ?1 IS NOT NULL AND th.id IN (SELECT value FROM json_each(?2))`,
            )
            .bind(serviceId, JSON.stringify(refs), ...(external ? [external.actorId] : []))
            .all<Conversation>()
            .then(({ results }) => results),
    ]);
    const known = new Map(talks.map((talk) => [talk.id, talk]));
    return tickets.map((ticket) =>
      this.ticket(
        serviceId,
        service ?? "",
        ticket,
        ticket.kind === "inquiry" && ticket.source.system === CALLER
          ? known.get(ticket.source.ref)
          : undefined,
      ),
    );
  }

  /** The first `wanted` tickets of one project, or all of them. */
  private async collect(
    serviceId: string,
    project: string,
    query: object,
    wanted: number,
    external?: External,
  ): Promise<{ items: Ticket[]; total: number }> {
    const found: PlatformSummary[] = [];
    for (;;) {
      const page = given(
        await (this.platform as PlatformTickets).list({
          ...query,
          project,
          limit: Math.min(PAGE, wanted - found.length),
          offset: found.length,
        }),
      );
      found.push(...page.items);
      if (found.length >= wanted || page.items.length < PAGE)
        return {
          items: await this.joined(
            serviceId,
            found.filter((ticket) => this.shows(serviceId, ticket)),
            external,
          ),
          total: page.total,
        };
    }
  }

  async list(raw: unknown, scope: Scope = Scope.all, external?: External) {
    const parsed = ticketListSchema.safeParse(raw ?? {});
    if (!parsed.success) return validationFailure<TicketPage>(parsed.error);
    const input = parsed.data;
    try {
      const switched = [...(await this.handoff.switched())].filter(
        ([id]) => scope.has(id) && (!input.service_id || input.service_id === id),
      );
      if (switched.length === 0) return await this.ours.list(raw, scope, external);
      // Whatever the other platform cannot be asked is asked of its whole answer.
      const { query, sources, ...rest } = input;
      const reports =
        input.domain !== "inquiry" && switched.some(([id]) => this.kinds(id).includes("report"));
      const whole = Boolean(
        query ||
          external?.origin ||
          external?.unread ||
          reports ||
          sources ||
          rest.type ||
          rest.component_id ||
          rest.category_id ||
          rest.created_from ||
          rest.created_to ||
          rest.next ||
          (rest.queue && rest.queue !== "OPEN"),
      );
      const enough = input.offset + input.limit;
      const wanted = whole ? Number.POSITIVE_INFINITY : enough;
      const states = Object.keys(statusOf).filter((name) => statusOf[name] === input.status);
      const there = await Promise.all(
        switched
          .filter(() => input.domain !== "report" || reports)
          .map(async ([id, project]) => {
            const kinds = external
              ? (["inquiry"] as const)
              : this.kinds(id).filter(
                  (kind) => !input.domain || (kind === "report") === (input.domain === "report"),
                );
            if (kinds.length === 0) return { items: [], total: 0 };
            const asked = {
              kinds: [...kinds],
              ...(input.queue || input.next ? { phase: "unfinished" } : {}),
              ...(input.status ? { states } : {}),
              ...(input.priority ? { priority: input.priority } : {}),
              ...(input.sla ? { sla: input.sla.toLowerCase() } : {}),
              ...(input.assignee_id
                ? { assignee: input.assignee_id === "unassigned" ? null : input.assignee_id }
                : {}),
            };
            const all = await this.collect(id, project, asked, wanted, external);
            if (query) {
              // Merged tickets are only listed when they are searched for.
              const named = await this.collect(id, project, { ...asked, text: query }, wanted);
              const seen = new Set(all.items.map((ticket) => ticket.id));
              all.items.push(...named.items.filter((ticket) => !seen.has(ticket.id)));
            }
            if (!whole) return all;
            const bodies = query ? await this.bodies(id, all.items) : undefined;
            const items = all.items.filter(
              (ticket) => matches(ticket, input, external) && (!query || bodies?.(ticket, query)),
            );
            return { items, total: items.length };
          }),
      );
      const here: Ticket[] = [];
      let total = there.reduce((sum, part) => sum + part.total, 0);
      const kept = switched.map(([id]) => id);
      for (let offset = 0; ; offset += PAGE) {
        const page = await this.ours.list(
          { ...input, limit: Math.min(PAGE, enough - offset), offset },
          scope,
          external,
          kept,
        );
        if (!page.ok) return page;
        here.push(...page.value.items);
        if (offset === 0) total += page.value.total;
        if (here.length >= Math.min(enough, page.value.total) || page.value.items.length === 0)
          break;
      }
      const items = [...here, ...there.flatMap((part) => part.items)].sort(byUrgency);
      return ok({ items: items.slice(input.offset, enough), total });
    } catch (error) {
      return this.failed<TicketPage>("ticket.list", error);
    }
  }

  /** Whether a word is in what a ticket says, or in what was written on it. */
  private async bodies(serviceId: string, tickets: Ticket[]) {
    const db = await this.registry.forProject(serviceId);
    const { results } = await db
      .prepare(
        "SELECT ticket_id,body FROM ticket_messages WHERE ticket_id IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify(tickets.map((ticket) => ticket.id)))
      .all<{ ticket_id: string; body: string }>();
    const written = new Map<string, string[]>();
    for (const { ticket_id, body } of results)
      written.set(ticket_id, [...(written.get(ticket_id) ?? []), body]);
    return (ticket: Ticket, query: string) => {
      const needle = query.toLocaleLowerCase();
      return [
        ticket.ticket_number,
        ticket.subject,
        ticket.requester_email,
        ...(written.get(ticket.id) ?? []),
      ].some((text) => text?.toLocaleLowerCase().includes(needle));
    };
  }

  async detail(ref: string, offset = 0): Promise<Result<TicketDetail>> {
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000)
      return fail("VALIDATION_ERROR", "履歴ページが不正です。");
    try {
      const place = await this.place(ref);
      if (!place) return notFound("Ticket");
      if (!place.project) return await this.ours.detail(ref, offset);
      const platform = this.platform as PlatformTickets;
      return ok(await this.view(place, given(await platform.get({ ref: place.ref })), offset));
    } catch (error) {
      return this.failed("ticket.detail", error);
    }
  }

  /** One timeline out of two: their events, and the messages here. */
  private async view(place: Place, first: PlatformDetail, offset = 0): Promise<TicketDetail> {
    const ticket = await this.full(place.serviceId, first);
    const db = await this.registry.forProject(place.serviceId);
    const enough = offset + TIMELINE;
    const events = [...first.timeline];
    while (events.length < Math.min(enough, first.timelineTotal)) {
      const more = given(
        await (this.platform as PlatformTickets).get({ ref: first.id, offset: events.length }),
      ).timeline;
      if (more.length === 0) break;
      events.push(...more);
    }
    const [stored, count] = await db.batch([
      db
        .prepare(
          "SELECT * FROM ticket_messages WHERE ticket_id=? AND visibility='PUBLIC' ORDER BY created_at DESC,id DESC LIMIT ?",
        )
        .bind(ticket.id, enough),
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM ticket_messages WHERE ticket_id=? AND visibility='PUBLIC'",
        )
        .bind(ticket.id),
    ]);
    const messages = (stored?.results ?? []) as unknown as TicketMessage[];
    const timeline = [
      ...events.map((event) => ({ at: event.occurredAt, event, message: undefined })),
      ...messages.map((message) => ({ at: message.created_at, event: undefined, message })),
    ]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(offset, enough);
    const shown = timeline.flatMap(({ message }) => message?.legacy_message_id ?? []);
    const copied = timeline.flatMap(({ event }) => copiedEvent(event) ?? []);
    const [files, details] = await Promise.all([
      shown.length === 0
        ? []
        : db
            .prepare(
              "SELECT id,message_id,original_filename FROM support_attachments WHERE message_id IN (SELECT value FROM json_each(?))",
            )
            .bind(JSON.stringify(shown))
            .all<{ id: string; message_id: string; original_filename: string | null }>()
            .then(({ results }) => results),
      copied.length === 0
        ? []
        : db
            .prepare(
              "SELECT id,metadata FROM ticket_events WHERE id IN (SELECT value FROM json_each(?))",
            )
            .bind(JSON.stringify(copied))
            .all<{ id: string; metadata: string }>()
            .then(({ results }) => results),
    ]);
    const metadata = new Map(details.map((row) => [row.id, row.metadata]));
    const total = (count?.results[0] as { n: number } | undefined)?.n ?? 0;
    return {
      ticket,
      timeline: timeline.map(({ event, message }) => {
        if (event) return timelineEvent(ticket.id, event, metadata);
        const stored = message as TicketMessage;
        const headers = decodeMailRecipientHeaders(stored.recipient);
        return {
          kind: "message" as const,
          value: {
            ...stored,
            recipient: headers.recipient,
            to: headers.to,
            cc: headers.cc,
            attachments: files
              .filter((file) => file.message_id === stored.legacy_message_id)
              .map((file) => ({ id: file.id, originalFilename: file.original_filename })),
          },
        };
      }),
      totalTimeline: first.timelineTotal + total,
      relations: first.relations.map((relation) => ({
        id: `${first.id}:${relation.ticketId}:${relation.type}`,
        source_ticket_id: ticket.id,
        target_ticket_id: relation.ticketId,
        relation_type: relation.type.toUpperCase() as TicketRelation["relation_type"],
        ticket_number: relation.number,
      })),
    };
  }

  async dashboard(
    scope: Scope = Scope.all,
    domain?: TicketListInput["domain"],
  ): Promise<Result<TicketDashboard>> {
    try {
      const switched = [...(await this.handoff.switched())].filter(([id]) => scope.has(id));
      if (switched.length === 0) return await this.ours.dashboard(scope, domain);
      const here = await this.ours.dashboard(
        scope,
        domain,
        switched.map(([id]) => id),
      );
      if (!here.ok) return here;
      const there = (
        await Promise.all(
          switched.map(async ([id, project]) => {
            const kinds = this.kinds(id).filter(
              (kind) => !domain || (kind === "report") === (domain === "report"),
            );
            return kinds.length === 0
              ? []
              : (
                  await this.collect(
                    id,
                    project,
                    { kinds, phase: "unfinished" },
                    Number.POSITIVE_INFINITY,
                  )
                ).items;
          }),
        )
      ).flat();
      const now = new Date().toISOString();
      const stale = new Date(Date.now() - 3 * 86_400_000).toISOString();
      const overdue = (t: Ticket) => t.next_action_at !== null && t.next_action_at < now;
      const waiting = (t: Ticket) => ["WAITING_CUSTOMER", "WAITING_INTERNAL"].includes(t.status);
      const count = (test: (t: Ticket) => boolean) => there.filter(test).length;
      const top = (ours: Ticket[], theirs: Ticket[]) =>
        [...ours, ...theirs].sort(byUrgency).slice(0, 10);
      return ok({
        open: here.value.open + there.length,
        unacknowledged: here.value.unacknowledged + count(untouched),
        urgent: here.value.urgent + count((t) => ["P1", "P2"].includes(t.priority)),
        slaRisk: here.value.slaRisk + count((t) => t.sla_state !== "OK"),
        overdue: here.value.overdue + count(overdue),
        waitingCustomer: here.value.waitingCustomer + count((t) => t.status === "WAITING_CUSTOMER"),
        priorityQueue: top(here.value.priorityQueue, there),
        needsAttention: top(
          here.value.needsAttention,
          there.filter(
            (t) =>
              t.sla_state !== "OK" ||
              overdue(t) ||
              t.assignee_id === null ||
              (waiting(t) && t.updated_at < stale),
          ),
        ),
      });
    } catch (error) {
      return this.failed("ticket.dashboard", error);
    }
  }

  /** Unfinished inquiries per handed-over service; the rest is counted here. */
  async unfinished(services: string[]): Promise<Map<string, number>> {
    const switched = [...(await this.handoff.switched())].filter(([id]) => services.includes(id));
    return new Map(
      await Promise.all(
        switched.map(async ([id, project]) => {
          const counts = await (this.platform as PlatformTickets).counts({
            project,
            kinds: ["inquiry"],
          });
          return [id, given(counts).unfinished] as const;
        }),
      ),
    );
  }

  // ---- Working -------------------------------------------------------------

  async create(raw: unknown, actor: ActorRef): Promise<Result<TicketDetail>> {
    const made = await this.ours.create(raw, actor);
    const service = createTicketSchema.safeParse(raw).data?.service_id;
    if (!made.ok || !service || !(await this.handoff.switched()).has(service)) return made;
    // It is stored, so it gets its ticket now or on a later run.
    return (await this.handoff.number(service, made.value.ticket.id).catch(() => null))
      ? this.detail(made.value.ticket.id)
      : made;
  }

  async change(raw: unknown, actor: ActorRef): Promise<Result<TicketDetail>> {
    const parsed = ticketChangeSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;
    return this.working(
      "ticket.change",
      input.id,
      () => this.ours.change(raw, actor),
      async (place) => {
        const platform = this.platform as PlatformTickets;
        const now = given(await platform.get({ ref: place.ref }));
        // The other platform has no such masters. What was set before is in its history.
        if (
          input.component_id ||
          input.category_id ||
          input.assignment_group_id ||
          (input.service_id && input.service_id !== place.serviceId)
        )
          return fail(
            "CONFLICT",
            "このプロジェクトでは、対象サービス・コンポーネント・分類・担当グループを変更できません。",
          );
        if (input.resolution === null)
          return fail("VALIDATION_ERROR", "処理結果を選んでください。");
        if (input.type === "REPORT" || (input.type && now.kind !== "inquiry"))
          return fail("CONFLICT", "問い合わせと通報のドメインは変更できません。");
        let state: string | undefined;
        if (input.status && input.status !== status(now.state)) {
          state = now.allowedStates.find((name) => status(name) === input.status);
          if (!state) return fail("INVALID_STATUS_TRANSITION", "この状態には遷移できません。");
        }
        const type = input.type && categoryOf(input.type);
        const saved = await platform.update({
          id: now.id,
          revision: input.revision,
          ...(state ? { state } : {}),
          ...(input.resolution
            ? {
                resolution: input.resolution.toLowerCase() as PlatformDetail["resolution"] & string,
              }
            : {}),
          ...(input.subject === undefined ? {} : { title: input.subject }),
          ...(input.summary === undefined ? {} : { summary: input.summary }),
          ...(type === undefined || type === now.category ? {} : { category: type }),
          ...(input.impact ? { impact: level(input.impact) } : {}),
          ...(input.urgency ? { urgency: level(input.urgency) } : {}),
          ...(input.priority ? { priority: input.priority } : {}),
          ...(input.override_reason ? { priorityReason: input.override_reason } : {}),
          ...(input.assignee_id === undefined ? {} : { assignee: input.assignee_id }),
          ...(input.next_action === undefined ? {} : { nextAction: input.next_action }),
          ...(input.next_action_at === undefined ? {} : { nextActionAt: input.next_action_at }),
          operator: operatorOf(actor),
        });
        return saved.ok ? ok(await this.view(place, saved.value)) : refused(saved.error);
      },
    );
  }

  async ack(id: string, actor: ActorRef): Promise<Result<TicketDetail>> {
    return this.working(
      "ticket.ack",
      id,
      () => this.ours.ack(id, actor),
      async () => {
        const row = await this.row(id);
        if (!row) return notFound("Ticket");
        if (row.acknowledged_at) return this.detail(id);
        if (!untouched(row))
          return fail("INVALID_STATUS_TRANSITION", "新規・分類中のTicketをACKできます。");
        return this.change({ id, revision: row.revision, status: "ACKNOWLEDGED" }, actor);
      },
    );
  }

  async note(raw: unknown, actor: ActorRef): Promise<Result<TicketDetail>> {
    const parsed = ticketNoteSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const { id, body, idempotencyKey } = parsed.data;
    return this.working(
      "ticket.note",
      id,
      () => this.ours.note(raw, actor),
      async (place) => {
        const saved = await (this.platform as PlatformTickets).note({
          id: place.ref,
          body,
          idempotencyKey,
          operator: operatorOf(actor),
        });
        return saved.ok ? ok(await this.view(place, saved.value)) : refused(saved.error);
      },
    );
  }

  async relation(raw: unknown, actor: ActorRef): Promise<Result<TicketDetail>> {
    const parsed = ticketRelationSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const { id, target_id, relation_type } = parsed.data;
    return this.working(
      "ticket.relation",
      id,
      () => this.ours.relation(raw, actor),
      async (place) => {
        const target = await this.place(target_id);
        if (!target) return notFound("Ticket");
        if (target.project !== place.project)
          return fail("CONFLICT", "異なるProject・ドメインの案件は関連付けできません。");
        const saved = await (this.platform as PlatformTickets).relate({
          id: place.ref,
          targetId: target.ref,
          type: relation_type.toLowerCase() as "related",
          operator: operatorOf(actor),
        });
        return saved.ok ? ok(await this.view(place, saved.value)) : refused(saved.error);
      },
    );
  }

  async merge(raw: unknown, actor: ActorRef): Promise<Result<TicketDetail>> {
    const parsed = ticketMergeSchema.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed.error);
    const input = parsed.data;
    return this.working(
      "ticket.merge",
      input.id,
      () => this.ours.merge(raw, actor),
      async (place) => {
        const target = await this.place(input.target_id);
        if (!target) return notFound("Ticket");
        const [a, b] = await Promise.all([this.row(input.id), this.row(input.target_id)]);
        if (!a || !b) return notFound("Ticket");
        if (target.project !== place.project || !a.thread_id || !b.thread_id)
          return fail("CONFLICT", "問い合わせの統合は同じProject内で行ってください。");
        if (FINISHED.includes(b.status))
          return fail("CONFLICT", "統合先は未完了の別Ticketを指定してください。");
        if ((a.requester_email ?? "").toLowerCase() !== (b.requester_email ?? "").toLowerCase())
          return fail("CONFLICT", "異なる依頼者のTicketは統合せず、関連付けを使ってください。");
        const saved = await (this.platform as PlatformTickets).merge({
          id: place.ref,
          revision: input.revision,
          targetId: target.ref,
          targetRevision: input.target_revision,
          operator: operatorOf(actor),
        });
        if (!saved.ok) return refused(saved.error);
        // Later messages of the merged conversation belong to the one that took it over.
        const db = await this.registry.forProject(place.serviceId);
        await db.batch([
          db.prepare("UPDATE tickets SET merged_into=? WHERE id=?").bind(b.id, a.id),
          db
            .prepare(
              "UPDATE ticket_sources SET ticket_id=? WHERE source_type='support' AND ticket_id=?",
            )
            .bind(b.id, a.id),
        ]);
        return this.detail(a.id);
      },
    );
  }

  private async working(
    what: string,
    ref: string,
    ours: () => Promise<Result<TicketDetail>>,
    theirs: (place: Place) => Promise<Result<TicketDetail>>,
  ): Promise<Result<TicketDetail>> {
    try {
      const place = await this.place(ref);
      if (!place) return notFound("Ticket");
      return place.project ? await theirs(place) : await ours();
    } catch (error) {
      return this.failed(what, error);
    }
  }

  private failed<T>(what: string, error: unknown): Result<T> {
    const failure = internalFailure<T>(what, error);
    return error instanceof Unanswered
      ? error.code === "NOT_FOUND"
        ? notFound("Ticket")
        : fail(
            "INTERNAL_ERROR",
            "チケット基盤から応答がありません。しばらくしてからもう一度お試しください。",
          )
      : failure;
  }
}

const level = (value: string) => value.toLowerCase() as "high" | "medium" | "low";
const refused = (error: { code: string; message: string }): Result<never> =>
  ["VALIDATION_ERROR", "NOT_FOUND", "CONFLICT", "INVALID_STATUS_TRANSITION"].includes(error.code)
    ? fail(error.code as "CONFLICT", error.message)
    : error.code === "FORBIDDEN"
      ? fail("FORBIDDEN", error.message)
      : fail("INTERNAL_ERROR", "処理中に問題が発生しました。");

const untouched = (ticket: Ticket) => ["NEW", "TRIAGE"].includes(ticket.status);

/** The filters of a list that the other platform was not asked. */
function matches(ticket: Ticket, input: TicketListInput, external?: External): boolean {
  const now = new Date().toISOString();
  const { next, queue } = input;
  const due = ticket.next_action_at;
  return (
    (!input.sources || input.sources.includes(ticket.operator_source ?? "internal")) &&
    (!input.type || ticket.type === input.type) &&
    !input.component_id &&
    !input.category_id &&
    (!input.created_from || ticket.created_at >= input.created_from) &&
    (!input.created_to || ticket.created_at <= input.created_to) &&
    (queue !== "UNACKNOWLEDGED" || untouched(ticket)) &&
    (queue !== "URGENT" || ["P1", "P2"].includes(ticket.priority)) &&
    (queue !== "SLA_RISK" || ticket.sla_state !== "OK") &&
    (!next ||
      (due !== null &&
        (next === "OVERDUE"
          ? due < now
          : next === "TODAY"
            ? due.slice(0, 10) === now.slice(0, 10)
            : due >= now))) &&
    (!external?.origin || ticket.mail_origin === external.origin) &&
    (!external?.unread || Boolean(ticket.unread) === (external.unread === "true"))
  );
}

/** Our own id of an event that came with the copy. Its details stayed here. */
const copiedEvent = (event?: PlatformEvent) => event?.id.split(":v1:")[1];

function timelineEvent(
  ticketId: string,
  event: PlatformEvent,
  metadata: Map<string, string>,
): TicketDetail["timeline"][number] {
  const actor = actorOf(event.actor);
  if (event.type === "note")
    return {
      kind: "message",
      value: {
        id: event.id,
        ticket_id: ticketId,
        direction: "OUTBOUND",
        visibility: "INTERNAL",
        sender: actor,
        recipient: null,
        subject: null,
        body: event.body ?? "",
        created_at: event.occurredAt,
        legacy_message_id: null,
        attachments: [],
      },
    };
  const { from, to, ...data } = event.data;
  const moved = event.state !== null && from !== undefined;
  return {
    kind: "event",
    value: {
      id: event.id,
      ticket_id: ticketId,
      event_type: event.type.startsWith("v1:")
        ? (event.type.slice(3) as TicketEvent["event_type"])
        : event.type === "decided" && event.state === "closed"
          ? "CLOSED"
          : (eventTypes[event.type] ?? "DETAILS_CHANGED"),
      actor_id: actor,
      metadata:
        metadata.get(copiedEvent(event) ?? "") ??
        JSON.stringify(
          moved ? { ...data, previousStatus: status(from), newStatus: status(to) } : event.data,
        ),
      created_at: event.occurredAt,
    },
  };
}
