// Copied unchanged from the ticket platform's packages/sdk/src/index.ts.
// That repository is private, so CI cannot install it. Copy it again; do not edit it here.
/**
 * The contract between a source system and the ticket platform.
 *
 * Zero dependencies: this is what an inquiry, report or monitoring system
 * installs. The platform validates every field again on its side.
 */

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INVALID_STATUS_TRANSITION"
  | "INTERNAL_ERROR";

/** Every call resolves; a failure is data. */
export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: ErrorCode; message: string } };

export const ticketKinds = ["inquiry", "report", "incident"] as const;
export type TicketKind = (typeof ticketKinds)[number];

export const workflowNames = ["standard", "simple", "incident"] as const;
export type WorkflowName = (typeof workflowNames)[number];

/** What every state of every workflow boils down to. */
export const phases = ["open", "active", "waiting", "done"] as const;
export type Phase = (typeof phases)[number];

export const levels = ["high", "medium", "low"] as const;
export type Level = (typeof levels)[number];
export const priorities = ["P1", "P2", "P3", "P4"] as const;
export type Priority = (typeof priorities)[number];
export type SlaState = "ok" | "at_risk" | "breached";

export const resolutions = [
  "resolved",
  "no_action_required",
  "spam",
  "duplicate",
  "invalid",
  "user_withdrew",
  "content_removed",
  "account_actioned",
  "fixed",
  "recovered",
  "other",
] as const;
export type Resolution = (typeof resolutions)[number];

export const channels = ["email", "web_form", "internal", "report", "monitor"] as const;
export type Channel = (typeof channels)[number];

/** Optional management features. A project turns on only what it uses. */
export const features = [
  "priority",
  "sla",
  "assignment",
  "classification",
  "relations",
  "notes",
  "nextAction",
  /** Only the source system may resolve, close or reopen (moderation reports). */
  "sourceDecides",
  /** A reply from the requester reopens a finished ticket. */
  "reopenOnReply",
  /** A recovered incident resolves itself. */
  "autoResolve",
  /** Still worked on in the source system, which copies it here: read-only. */
  "copied",
] as const;
export type Feature = (typeof features)[number];

export interface SlaGoal {
  ack: number | null;
  response: number | null;
  resolution: number | null;
}

export interface Profile {
  workflow: WorkflowName;
  features: Feature[];
  /** Minutes per priority. Omitted priorities use the platform's defaults. */
  sla?: Partial<Record<Priority, SlaGoal>>;
}

export interface Project {
  id: string;
  name: string;
  /** A kind without a profile is not ticketed for this project. */
  profiles: Partial<Record<TicketKind, Profile>>;
}

/** `ref` is the caller's own id of the inquiry, report or incident. */
export interface OpenTicket {
  project: string;
  kind: TicketKind;
  ref: string;
  title: string;
  summary?: string | null;
  /** Where the original lives, in the source system's own console. */
  url?: string | null;
  channel?: Channel;
  category?: string | null;
  impact?: Level;
  urgency?: Level;
  /** When it really happened. Pass it always: a late delivery stays truthful. */
  occurredAt?: string;
  /**
   * What caused this one: a ticket the same caller opened, in any project it
   * may use. An unknown one is ignored; the ticket matters more.
   */
  parent?: { project: string; kind: TicketKind; ref: string };
}

export interface OpenedTicket {
  id: string;
  number: string;
  /** False when this `ref` already had its ticket. */
  created: boolean;
}

interface NoticeBase {
  project: string;
  kind: TicketKind;
  ref: string;
  /** Unique per ticket; sending it again changes nothing. */
  eventId: string;
  occurredAt?: string;
}
/** What happened on the source's side, in the only terms a ticket needs. */
export type Notice = NoticeBase &
  (
    | { type: "requester_replied" }
    | { type: "responded" }
    | { type: "recovered" }
    /** The source moves the ticket to any unfinished state (review started, reopened). */
    | { type: "moved"; state: string }
    /** The source finished it: a moderation decision, a withdrawn inquiry. */
    | { type: "decided"; resolution: Resolution; close?: boolean }
    /** The original was deleted: free text on the ticket goes too. */
    | { type: "erased" }
  );

/** An opaque, stable id of the console's choosing — never an address. */
export interface Operator {
  id: string;
}

export interface TicketSummary {
  id: string;
  /** Human-facing, `TK-1000001`. */
  number: string;
  project: string;
  kind: TicketKind;
  category: string | null;
  workflow: WorkflowName;
  state: string;
  phase: Phase;
  resolution: Resolution | null;
  priority: Priority;
  impact: Level;
  urgency: Level;
  title: string;
  url: string | null;
  source: { system: string; ref: string; channel: Channel };
  assignee: string | null;
  /** Who last acknowledged it, as events name them (`<caller>:<operator>`). */
  acknowledgedBy: string | null;
  nextAction: string | null;
  nextActionAt: string | null;
  slaState: SlaState;
  /** The ticket was recorded clearly later than it happened. */
  backfilled: boolean;
  mergedInto: string | null;
  occurredAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface TicketEvent {
  id: string;
  type: string;
  actor: string | null;
  /** The state entered, for events that moved the ticket. */
  state: string | null;
  data: Record<string, unknown>;
  /** The text of a `note`. */
  body: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface TicketDetail extends TicketSummary {
  revision: number;
  summary: string | null;
  acknowledgedAt: string | null;
  respondedAt: string | null;
  recoveredAt: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  /** The goals this ticket was given with its priority, in minutes. */
  sla: SlaGoal;
  allowedStates: string[];
  features: Feature[];
  /** Newest first, 50 per page. */
  timeline: TicketEvent[];
  timelineTotal: number;
  /** `type` is what the other ticket is to this one. */
  relations: Array<{ type: string; ticketId: string; number: string; project: string }>;
}

export interface TicketQuery {
  project?: string;
  kinds?: TicketKind[];
  /** `unfinished` is every phase but `done`. */
  phase?: Phase | "unfinished";
  states?: string[];
  channels?: Channel[];
  priority?: Priority;
  category?: string;
  assignee?: string | null;
  sla?: SlaState;
  /** Ticket number, title or source ref. Also finds merged tickets. */
  text?: string;
  limit?: number;
  offset?: number;
}

export interface TicketUpdate {
  id: string;
  revision: number;
  state?: string;
  resolution?: Resolution;
  title?: string;
  summary?: string | null;
  category?: string | null;
  impact?: Level;
  urgency?: Level;
  /** Anything but the impact × urgency result needs `priorityReason`. */
  priority?: Priority;
  priorityReason?: string;
  assignee?: string | null;
  nextAction?: string | null;
  nextActionAt?: string | null;
}

export interface TicketCounts {
  unfinished: number;
  unacknowledged: number;
  urgent: number;
  waiting: number;
  slaRisk: number;
  overdue: number;
}

export interface WorkflowState {
  name: string;
  phase: Phase;
  next: string[];
}

export interface ProjectDescription extends Project {
  workflows: Partial<Record<WorkflowName, WorkflowState[]>>;
}

/** What a source system needs: make the ticket, then say what happened. */
export interface TicketIntake {
  open(input: OpenTicket): Promise<Result<OpenedTicket>>;
  notify(input: Notice): Promise<Result<{ id: string; applied: boolean }>>;
}

/** What a console needs. */
export interface TicketDesk {
  /** Every project the caller may see. */
  projects(input: Record<string, never>): Promise<Result<Project[]>>;
  describe(input: { project: string }): Promise<Result<ProjectDescription>>;
  list(input: TicketQuery): Promise<Result<{ items: TicketSummary[]; total: number }>>;
  /** `ref` is a ticket id or number. */
  get(input: { ref: string; offset?: number }): Promise<Result<TicketDetail>>;
  counts(input: { project?: string; kinds?: TicketKind[] }): Promise<Result<TicketCounts>>;
  /** An incident takes the incidents it caused (`child` relations) along. */
  update(input: TicketUpdate & { operator: Operator }): Promise<Result<TicketDetail>>;
  note(input: {
    id: string;
    body: string;
    idempotencyKey: string;
    operator: Operator;
  }): Promise<Result<TicketDetail>>;
  /** `type` is what the target is to `id`. The two may be in different projects. */
  relate(input: {
    id: string;
    targetId: string;
    type: "related" | "duplicate" | "parent" | "child";
    operator: Operator;
  }): Promise<Result<TicketDetail>>;
  merge(input: {
    id: string;
    revision: number;
    targetId: string;
    targetRevision: number;
    operator: Operator;
  }): Promise<Result<TicketDetail>>;
}

/** One v1 ticket with its rows as v1 stores them, decrypted. Notes only:
 * correspondence and the requester's address stay with the inquiry system. */
export interface V1Import {
  project: string;
  /** The id later `open`/`notify` calls will use for the same inquiry or report. */
  ref: string;
  channel: Channel;
  /** What v1 showed as `receiptId`, when it differs from `ref`. */
  receiptId?: string | null;
  /** The source system's own console page, as in `OpenTicket`. */
  url?: string | null;
  ticket: Record<string, unknown>;
  events: Array<{ id: string; event_type: string; actor_id?: string | null; created_at: string }>;
  notes: Array<{ id: string; sender?: string | null; body: string; created_at: string }>;
  relations?: Array<{ target_ticket_id: string; relation_type: string; created_at: string }>;
}

export interface TicketAdmin {
  /** Repeatable until the ticket is first changed here, then `diverged`. */
  importV1(input: V1Import): Promise<Result<{ id: string; outcome: "imported" | "diverged" }>>;
  /**
   * Makes the caller `to` the source of an imported ticket of this caller: its
   * `open` and `notify` with the same `ref` mean this ticket from then on.
   */
  handOver(input: {
    project: string;
    kind: TicketKind;
    ref: string;
    to: string;
    url?: string | null;
  }): Promise<Result<{ id: string; number: string }>>;
  putProject(input: Project): Promise<Result<Project>>;
}

export type TicketApi = TicketIntake & TicketDesk & TicketAdmin;

/**
 * The same API over HTTPS, for a caller outside Cloudflare. A network failure
 * throws; {@link createReliableIntake} turns that into a queued delivery.
 */
export function createHttpClient(
  origin: string,
  key: string,
  transport: typeof fetch = fetch,
): TicketApi {
  const call =
    (method: string) =>
    async (input: unknown): Promise<Result<never>> => {
      const response = await transport(new URL(`/v2/${method}`, origin), {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return (await response.json()) as Result<never>;
    };
  return {
    open: call("open"),
    notify: call("notify"),
    projects: call("projects"),
    describe: call("describe"),
    list: call("list"),
    get: call("get"),
    counts: call("counts"),
    update: call("update"),
    note: call("note"),
    relate: call("relate"),
    merge: call("merge"),
    importV1: call("importV1"),
    handOver: call("handOver"),
    putProject: call("putProject"),
  };
}

// ---------------------------------------------------------------------------
// Reliable delivery: a ticket platform outage must not lose a ticket.
// ---------------------------------------------------------------------------

export type OutboxItem =
  | { id: string; call: "open"; input: OpenTicket }
  | { id: string; call: "notify"; input: Notice };

/** Storage of the caller's own, so it survives while the platform is down. */
export interface OutboxStore {
  add(item: OutboxItem): Promise<void>;
  /** Oldest first. */
  pending(limit: number): Promise<OutboxItem[]>;
  remove(id: string): Promise<void>;
  /** Kept for a person to look at; never returned by `pending` again. */
  reject(id: string, reason: string): Promise<void>;
}

export type Delivery<T> = Result<T> | { ok: false; queued: true };

export interface FlushReport {
  delivered: number;
  rejected: number;
  /** The platform could not take it now; the rest waits for the next flush. */
  stopped: boolean;
}

export interface ReliableIntake {
  open(input: OpenTicket): Promise<Delivery<OpenedTicket>>;
  notify(input: Notice): Promise<Delivery<{ id: string; applied: boolean }>>;
  /** Call from a schedule (Cron) of the caller's. */
  flush(): Promise<FlushReport>;
}

/**
 * Writes each call to the caller's outbox before sending it, and sends in
 * order. The caller's own request never fails because of the platform: it gets
 * either the platform's answer or `{ queued: true }`. Sending twice is safe,
 * since `open` is keyed by `ref` and `notify` by `eventId`.
 */
export function createReliableIntake(intake: TicketIntake, store: OutboxStore): ReliableIntake {
  async function attempt(item: OutboxItem): Promise<Result<unknown> | null> {
    try {
      const result =
        item.call === "open" ? await intake.open(item.input) : await intake.notify(item.input);
      // A wrong key or binding is repaired by a person, not by dropping tickets.
      if (!result.ok && ["INTERNAL_ERROR", "UNAUTHORIZED", "FORBIDDEN"].includes(result.error.code))
        return null;
      return typeof result?.ok === "boolean" ? result : null;
    } catch {
      return null;
    }
  }

  async function run(report: FlushReport, wanted?: string): Promise<Result<unknown> | null> {
    let answer: Result<unknown> | null = null;
    for (;;) {
      const items = await store.pending(50);
      if (items.length === 0) return answer;
      for (const item of items) {
        const result = await attempt(item);
        if (!result) {
          report.stopped = true;
          return answer;
        }
        if (result.ok) {
          await store.remove(item.id);
          report.delivered++;
        } else {
          await store.reject(item.id, `${result.error.code}: ${result.error.message}`);
          report.rejected++;
        }
        if (item.id === wanted) answer = result;
      }
    }
  }

  async function send(item: OutboxItem): Promise<Delivery<never>> {
    await store.add(item);
    try {
      const answer = await run({ delivered: 0, rejected: 0, stopped: false }, item.id);
      return (answer as Result<never> | null) ?? { ok: false, queued: true };
    } catch {
      // The outbox has it; the next flush delivers it.
      return { ok: false, queued: true };
    }
  }

  // Stamped here, so a delivery hours later still tells the real time.
  const stamp = <T extends { occurredAt?: string }>(input: T): T => ({
    ...input,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
  });

  return {
    open: (input) => send({ id: crypto.randomUUID(), call: "open", input: stamp(input) }),
    notify: (input) => send({ id: crypto.randomUUID(), call: "notify", input: stamp(input) }),
    async flush() {
      const report: FlushReport = { delivered: 0, rejected: 0, stopped: false };
      await run(report);
      return report;
    },
  };
}

/** The table {@link createD1Outbox} uses. Add it to the caller's migrations. */
export const outboxTableSql = `CREATE TABLE IF NOT EXISTS ticket_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  item TEXT NOT NULL,
  rejected TEXT
)`;

interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      run(): Promise<unknown>;
      all<T>(): Promise<{ results: T[] }>;
    };
  };
}

/** An outbox in the caller's own D1 database. */
export function createD1Outbox(db: D1Like): OutboxStore {
  return {
    async add(item) {
      await db
        .prepare("INSERT INTO ticket_outbox(id,item) VALUES(?,?)")
        .bind(item.id, JSON.stringify(item))
        .run();
    },
    async pending(limit) {
      const { results } = await db
        .prepare("SELECT item FROM ticket_outbox WHERE rejected IS NULL ORDER BY seq LIMIT ?")
        .bind(limit)
        .all<{ item: string }>();
      return results.map((row) => JSON.parse(row.item) as OutboxItem);
    },
    async remove(id) {
      await db.prepare("DELETE FROM ticket_outbox WHERE id=?").bind(id).run();
    },
    async reject(id, reason) {
      await db
        .prepare("UPDATE ticket_outbox SET rejected=? WHERE id=?")
        .bind(reason.slice(0, 500), id)
        .run();
    },
  };
}
