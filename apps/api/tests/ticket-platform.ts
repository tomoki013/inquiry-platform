import type {
  Project,
  Result,
  TicketAdmin,
  TicketDesk,
  TicketDetail,
  TicketEvent,
  TicketIntake,
  TicketKind,
  WorkflowName,
} from "../src/vendor/ticket-sdk";

export type TicketApi = TicketIntake & TicketDesk & TicketAdmin;

/**
 * The ticket platform, in memory: as much of what `vendor/ticket-sdk.ts`
 * promises as these tests lean on. `down` is an outage.
 */
export interface FakePlatform {
  state: { down: boolean; calls: string[] };
  /** Everything it was ever told, to look for what must not be there. */
  told: unknown[];
  as(caller: string): TicketApi;
}

const flows: Record<WorkflowName, Record<string, string[]>> = {
  standard: {
    new: ["triage", "acknowledged", "in_progress", "resolved"],
    triage: ["acknowledged", "in_progress", "resolved"],
    acknowledged: ["in_progress", "resolved"],
    in_progress: ["waiting_requester", "waiting_internal", "resolved"],
    waiting_requester: ["in_progress", "resolved"],
    waiting_internal: ["in_progress", "resolved"],
    resolved: ["closed", "in_progress"],
    closed: ["in_progress"],
  },
  incident: {
    detected: ["investigating", "resolved"],
    investigating: ["resolved"],
    resolved: ["closed", "investigating"],
    closed: ["investigating"],
  },
  simple: {},
};
const v1States: Record<string, string> = { WAITING_CUSTOMER: "waiting_requester" };
const phaseOf = (state: string): TicketDetail["phase"] =>
  ["resolved", "closed"].includes(state)
    ? "done"
    : state.startsWith("waiting")
      ? "waiting"
      : ["new", "triage", "detected"].includes(state)
        ? "open"
        : "active";

type Stored = TicketDetail & { events: TicketEvent[] };
const ok = <T>(value: T): Result<T> => ({ ok: true, value: structuredClone(value) });
const no = (code: string): Result<never> =>
  ({ ok: false, error: { code, message: code } }) as Result<never>;

export async function ticketPlatform(): Promise<FakePlatform> {
  const tickets: Stored[] = [];
  const projects = new Map<string, Project>();
  const state = { down: false, calls: [] as string[] };
  const told: unknown[] = [];
  let last = 1_000_000;

  const record = (ticket: Stored, type: string, actor: string, more: Partial<TicketEvent> = {}) => {
    const at = more.occurredAt ?? new Date().toISOString();
    ticket.events.unshift({
      id: crypto.randomUUID(),
      type,
      actor,
      state: null,
      data: {},
      body: null,
      createdAt: at,
      ...more,
      occurredAt: at,
    });
    ticket.revision++;
    ticket.updatedAt = new Date().toISOString();
  };
  const enter = (ticket: Stored, to: string, at: string, resolution?: Stored["resolution"]) => {
    ticket.state = to;
    ticket.phase = phaseOf(to);
    ticket.resolution = ticket.phase === "done" ? (resolution ?? ticket.resolution) : null;
    ticket.resolvedAt = ticket.phase === "done" ? (ticket.resolvedAt ?? at) : null;
    ticket.closedAt = to === "closed" ? at : null;
    if (ticket.phase !== "open") ticket.acknowledgedAt ??= at;
  };
  const view = (ticket: Stored, offset = 0): TicketDetail => {
    const { events, ...rest } = ticket;
    return {
      ...rest,
      allowedStates: flows[ticket.workflow][ticket.state] ?? [],
      timeline: events.slice(offset, offset + 50),
      timelineTotal: events.length,
    };
  };
  const blank = (
    project: string,
    kind: TicketKind,
    source: Stored["source"],
    at: string,
  ): Stored => {
    const workflow = projects.get(project)?.profiles[kind]?.workflow ?? "standard";
    return {
      id: crypto.randomUUID(),
      number: "",
      project,
      kind,
      category: null,
      workflow,
      state: Object.keys(flows[workflow])[0] as string,
      phase: "open",
      resolution: null,
      priority: "P3",
      impact: "medium",
      urgency: "medium",
      title: "",
      url: null,
      source,
      assignee: null,
      acknowledgedBy: null,
      nextAction: null,
      nextActionAt: null,
      slaState: "ok",
      backfilled: false,
      mergedInto: null,
      occurredAt: at,
      createdAt: at,
      updatedAt: at,
      revision: 0,
      summary: null,
      acknowledgedAt: null,
      respondedAt: null,
      recoveredAt: null,
      resolvedAt: null,
      closedAt: null,
      sla: { ack: 480, response: 1440, resolution: 4320 },
      allowedStates: [],
      features: [],
      timeline: [],
      timelineTotal: 0,
      relations: [],
      events: [],
    };
  };
  const bySource = (caller: string, input: { project: string; kind: string; ref: string }) =>
    tickets.find(
      (ticket) =>
        ticket.source.system === caller &&
        ticket.project === input.project &&
        ticket.kind === input.kind &&
        ticket.source.ref === input.ref,
    );
  const byRef = (ref: string) => tickets.find(({ id, number }) => ref === id || ref === number);
  const matching = (raw: Parameters<TicketDesk["list"]>[0]) => {
    const text = raw.text?.toLowerCase();
    return tickets
      .filter(
        (t) =>
          (!raw.project || t.project === raw.project) &&
          (!raw.kinds || raw.kinds.includes(t.kind)) &&
          (!raw.phase ||
            (raw.phase === "unfinished" ? t.phase !== "done" : t.phase === raw.phase)) &&
          (!raw.states || raw.states.includes(t.state)) &&
          (!raw.channels || raw.channels.includes(t.source.channel)) &&
          (!raw.priority || t.priority === raw.priority) &&
          (raw.assignee === undefined || t.assignee === raw.assignee) &&
          (!raw.sla || t.slaState === raw.sla) &&
          (text ? `${t.number}\n${t.title}`.toLowerCase().includes(text) : !t.mergedInto),
      )
      .sort(
        (a, b) =>
          a.priority.localeCompare(b.priority) ||
          a.occurredAt.localeCompare(b.occurredAt) ||
          a.id.localeCompare(b.id),
      );
  };
  /** Changing one: it exists, is not a copy, and nobody else was faster. */
  const change = (ref: string, revision: number | undefined, work: (ticket: Stored) => unknown) => {
    const ticket = byRef(ref);
    if (!ticket) return no("NOT_FOUND");
    if (projects.get(ticket.project)?.profiles[ticket.kind]?.features.includes("copied"))
      return no("CONFLICT");
    if (revision !== undefined && revision !== ticket.revision) return no("CONFLICT");
    const refused = work(ticket);
    return typeof refused === "string" ? no(refused) : ok(view(ticket));
  };

  const as = (caller: string): TicketApi => {
    const api: TicketApi = {
      open: async (input) => {
        const known = bySource(caller, input);
        if (known) return ok({ id: known.id, number: known.number, created: false });
        if (!projects.get(input.project)?.profiles[input.kind]) return no("NOT_FOUND");
        const at = input.occurredAt ?? new Date().toISOString();
        const ticket = blank(
          input.project,
          input.kind,
          { system: caller, ref: input.ref, channel: input.channel ?? "internal" },
          at,
        );
        Object.assign(ticket, {
          number: `TK-${++last}`,
          title: input.title,
          summary: input.summary ?? null,
          category: input.category ?? null,
          url: input.url ?? null,
        });
        record(ticket, "created", caller, { state: ticket.state, occurredAt: at });
        tickets.push(ticket);
        return ok({ id: ticket.id, number: ticket.number, created: true });
      },
      notify: async (input) => {
        const source = bySource(caller, input);
        if (!source) return no("NOT_FOUND");
        const ticket = (source.mergedInto && byRef(source.mergedInto)) || source;
        const id = `${source.id}:${input.eventId}`;
        if (ticket.events.some((event) => event.id === id))
          return ok({ id: ticket.id, applied: false });
        const at = input.occurredAt ?? new Date().toISOString();
        if (
          input.type === "requester_replied" &&
          (ticket.phase === "done" || ticket.state === "waiting_requester")
        ) {
          const data = { from: ticket.state, to: "in_progress" };
          enter(ticket, "in_progress", at);
          record(ticket, input.type, caller, { id, occurredAt: at, state: "in_progress", data });
        } else record(ticket, input.type, caller, { id, occurredAt: at });
        if (input.type === "responded") ticket.respondedAt ??= at;
        if (input.type === "erased") Object.assign(source, { title: "(削除済み)", summary: null });
        return ok({ id: ticket.id, applied: true });
      },
      projects: async () => ok([...projects.values()]),
      describe: async ({ project }) => {
        const value = projects.get(project);
        return value ? ok({ ...value, workflows: {} }) : no("NOT_FOUND");
      },
      list: async (raw) => {
        const found = matching(raw);
        const offset = raw.offset ?? 0;
        return ok({
          items: found.slice(offset, offset + (raw.limit ?? 50)),
          total: found.length,
        });
      },
      get: async ({ ref, offset }) => {
        const ticket = byRef(ref);
        return ticket ? ok(view(ticket, offset)) : no("NOT_FOUND");
      },
      counts: async (raw) => {
        const found = matching({ ...raw, phase: "unfinished" });
        return ok({
          unfinished: found.length,
          unacknowledged: found.filter(({ phase }) => phase === "open").length,
          urgent: 0,
          waiting: 0,
          slaRisk: 0,
          overdue: 0,
        });
      },
      update: async ({ id, revision, operator, state: to, resolution, ...fields }) =>
        change(id, revision, (ticket) => {
          const actor = `${caller}:${operator.id}`;
          const at = new Date().toISOString();
          if (to) {
            if (!flows[ticket.workflow][ticket.state]?.includes(to))
              return "INVALID_STATUS_TRANSITION";
            if (to === "resolved" && !resolution) return "VALIDATION_ERROR";
            const from = ticket.state;
            enter(ticket, to, at, resolution);
            if (to === "acknowledged") ticket.acknowledgedBy = actor;
            record(
              ticket,
              to === "acknowledged" || to === "resolved" ? to : "state_changed",
              actor,
              {
                state: to,
                data: { from, to },
              },
            );
          }
          for (const [field, value] of Object.entries(fields)) {
            if (ticket[field as "title"] === value) continue;
            Object.assign(ticket, { [field]: value });
            record(ticket, "details_changed", actor, { data: { field } });
          }
          return ticket;
        }),
      note: async ({ id, body, idempotencyKey, operator }) =>
        change(id, undefined, (ticket) => {
          const event = `${ticket.id}:note:${idempotencyKey}`;
          if (!ticket.events.some((known) => known.id === event))
            record(ticket, "note", `${caller}:${operator.id}`, { id: event, body });
        }),
      relate: async ({ id, targetId, type, operator }) =>
        change(id, undefined, (ticket) => {
          const target = byRef(targetId);
          if (!target) return "NOT_FOUND";
          const { number, project } = target;
          ticket.relations.push({ type, ticketId: target.id, number, project });
          record(ticket, "relation_added", `${caller}:${operator.id}`);
          return ticket;
        }),
      merge: async ({ id, revision, targetId, targetRevision, operator }) => {
        const target = byRef(targetId);
        if (!target) return no("NOT_FOUND");
        if (target.revision !== targetRevision) return no("CONFLICT");
        const merged = change(id, revision, (ticket) => {
          enter(ticket, "closed", new Date().toISOString(), "duplicate");
          ticket.mergedInto = target.id;
          record(ticket, "merged", `${caller}:${operator.id}`, { data: { into: target.number } });
        });
        if (!merged.ok) return merged;
        record(target, "merged", `${caller}:${operator.id}`);
        return ok(view(target));
      },
      importV1: async (input) => {
        const v1 = input.ticket as Record<string, string | null>;
        const kind = v1.type === "REPORT" ? "report" : "inquiry";
        const source = { system: caller, ref: input.ref, channel: input.channel };
        const known = bySource(caller, { project: input.project, kind, ref: input.ref });
        const ticket = known ?? blank(input.project, kind, source, String(v1.created_at));
        const status = String(v1.status);
        Object.assign(ticket, {
          number: v1.ticket_number,
          title: v1.subject,
          state: v1States[status] ?? status.toLowerCase(),
          phase: phaseOf(v1States[status] ?? status.toLowerCase()),
          resolution: v1.resolution?.toLowerCase() ?? null,
          resolvedAt: v1.resolved_at,
          closedAt: v1.closed_at,
          events: [
            ...input.notes.map((note) => ({
              id: `${ticket.id}:v1:${note.id}`,
              type: "note",
              actor: note.sender ?? null,
              state: null,
              data: {},
              body: note.body,
              occurredAt: note.created_at,
              createdAt: note.created_at,
            })),
            ...input.events.map((event) => ({
              id: `${ticket.id}:v1:${event.id}`,
              type: `v1:${event.event_type}`,
              actor: event.actor_id ?? null,
              state: null,
              data: {},
              body: null,
              occurredAt: event.created_at,
              createdAt: event.created_at,
            })),
          ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)),
        });
        if (!known) tickets.push(ticket);
        return ok({ id: ticket.id, outcome: "imported" });
      },
      handOver: async ({ project, kind, ref, to, url }) => {
        const ticket =
          bySource(caller, { project, kind, ref }) ?? bySource(to, { project, kind, ref });
        if (!ticket) return no("NOT_FOUND");
        Object.assign(ticket, { url: url ?? null, source: { ...ticket.source, system: to } });
        return ok({ id: ticket.id, number: ticket.number });
      },
      putProject: async (project) => {
        projects.set(project.id, project);
        return ok(project);
      },
    };
    return new Proxy(api, {
      get: (target, name: keyof TicketApi) => {
        const method = target[name] as ((input: unknown) => Promise<unknown>) | undefined;
        if (typeof method !== "function") return method;
        return async (input: unknown) => {
          state.calls.push(name);
          if (state.down) throw new Error("down");
          told.push(input);
          return method(input);
        };
      },
    });
  };
  return { state, told, as };
}
