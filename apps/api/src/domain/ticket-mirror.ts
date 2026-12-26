import type { Result } from "@inquiry-platform/core";
import { z } from "zod";
import type { ProjectFeatures } from "../project-features";

/**
 * Copies tickets to the separate ticket platform while the ones here stay the
 * ones people work on. Nothing here changes a ticket, and nothing waits for
 * the other side: what could not be sent is still different next time.
 */

interface TicketProject {
  id: string;
  name: string;
  profiles: Record<string, { workflow: string; features: string[] }>;
}

/** The parts of the ticket platform's `Tickets` entrypoint used here. */
export interface TicketPlatform {
  describe(input: { project: string }): Promise<Answer<TicketProject>>;
  putProject(input: TicketProject): Promise<Answer<unknown>>;
  importV1(input: object): Promise<Answer<{ outcome: "imported" | "diverged" }>>;
}
/** Its `TicketsV1` entrypoint: the same questions `ProjectOperator` answers. */
export interface TicketPlatformV1 {
  listTickets(
    project: string,
    query: object,
  ): Promise<Answer<{ items: Compared[]; total: number }>>;
}
type Answer<T> = Result<T> | { ok: false; error: { code: string; message: string } };

interface Compared {
  number: string;
  status: string;
  priority: string;
  resolution: string | null;
  nextAction: string | null;
  slaState: string;
}

/**
 * Service id → the ticket platform's project. Only listed projects are copied.
 * With `switched`, people work on the project's inquiries over there
 * (`ticket-handoff.ts`); its reports are still copied.
 */
const projectsSchema = z.record(
  z.string(),
  z.object({
    project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    name: z.string().min(1),
    switched: z.boolean().optional(),
  }),
);
export type TicketProjects = z.infer<typeof projectsSchema>;
export const ticketProjects = (raw: unknown): TicketProjects =>
  raw === undefined ? {} : projectsSchema.parse(raw);

/** What has to be the same for a copy of ticket `t` to be up to date. */
export const FINGERPRINT =
  "t.revision||':'||t.updated_at||':'||(SELECT COUNT(*) FROM ticket_events e WHERE e.ticket_id=t.id)||':'||(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id=t.id AND m.visibility='INTERNAL')||':'||(SELECT COUNT(*) FROM ticket_relations r WHERE r.source_ticket_id=t.id)";

/** Each ticket is one call to the other platform, and a run may make only so many. */
const PER_RUN = 8;
/** One ticket may be the problem; this many are the other platform. */
const GIVE_UP = 3;
const FULL_PAGE = 100;

/** The other platform's kind, with the parts this project uses here. */
const profile = (
  used: { sla: boolean; assignment: boolean; classification: boolean; relations: boolean },
  own: "reopenOnReply" | "sourceDecides",
  live: boolean,
) => ({
  workflow: "standard",
  features: [
    "priority",
    "notes",
    "nextAction",
    // Read-only over there, until people work on them there.
    ...(live ? [] : ["copied"]),
    own,
    ...(["sla", "assignment", "classification", "relations"] as const).filter((name) => used[name]),
  ],
});

const worked = (copy: { workflow: string; features: string[] }) => ({
  ...copy,
  features: copy.features.filter((name) => name !== "copied"),
});

export const iso = (value: unknown) => {
  if (typeof value !== "string" || !value) return null;
  // SQLite's own clock writes "2026-01-01 00:00:00", in UTC.
  return new Date(
    /^\d{4}-\d\d-\d\d \d/.test(value) ? `${value.replace(" ", "T")}Z` : value,
  ).toISOString();
};
/** Some old actors were recorded by address. Those stay here. */
export const opaque = (value: unknown) =>
  typeof value === "string" && !value.includes("@") ? value : null;

type Row = Record<string, unknown> & { id: string; service_id: string; fingerprint: string };

const log = (event: string, data: object) =>
  console.log(JSON.stringify({ event: `ticket_mirror.${event}`, ...data }));

const none: ReadonlySet<string> = new Set();

export class TicketMirror {
  private readonly projects: TicketProjects;

  constructor(
    /** Written: `ticket_mirrors` only. */
    private readonly own: D1Database,
    /** Read: every project's tickets, opened. */
    private readonly db: D1Database,
    private readonly features: ProjectFeatures,
    projects: unknown,
    private readonly platform?: TicketPlatform,
    private readonly v1?: TicketPlatformV1,
    private readonly url?: (serviceId: string, number: string) => Promise<string | null>,
    /** Services whose inquiries are no longer copied, because they live there. */
    private readonly switched: () => Promise<ReadonlySet<string>> = async () => none,
  ) {
    this.projects = ticketProjects(projects);
  }

  get enabled() {
    return Boolean(this.platform) && Object.keys(this.projects).length > 0;
  }

  /** @returns whether nothing is left to send. */
  async run(): Promise<boolean> {
    if (!this.enabled) return false;
    const rows = await this.changed();
    const known = new Set<string>();
    let failures = 0;
    for (const row of rows) {
      const target = this.projects[row.service_id];
      if (!target) continue;
      if (!known.has(row.service_id)) {
        await this.register(row.service_id);
        known.add(row.service_id);
      }
      if (!(await this.send(row, target.project)) && ++failures === GIVE_UP) break;
    }
    if (rows.length > 0) log("sent", { tickets: rows.length });
    return failures === 0 && rows.length < PER_RUN;
  }

  /** Tickets that are not over there as they are here. */
  private async changed(): Promise<Row[]> {
    const switched = [...(await this.switched())];
    const { results } = await this.db
      .prepare(
        `SELECT * FROM (SELECT t.*,
          (SELECT source_id FROM ticket_sources WHERE ticket_id=t.id AND source_type='report' LIMIT 1) AS report_id,
          COALESCE((SELECT source_id FROM ticket_sources WHERE ticket_id=t.id AND source_type='support' AND source_id=t.id),(SELECT source_id FROM ticket_sources WHERE ticket_id=t.id AND source_type='support' LIMIT 1)) AS thread_id,
          (SELECT st.source FROM ticket_sources ts JOIN support_threads st ON st.id=ts.source_id WHERE ts.ticket_id=t.id AND ts.source_type='support' LIMIT 1) AS thread_source,
          ${FINGERPRINT} AS fingerprint
         FROM tickets t WHERE t.service_id IN (SELECT value FROM json_each(?)) AND COALESCE(t.category_id,'')<>'external-outbound'
          AND (t.type='REPORT' OR t.service_id NOT IN (SELECT value FROM json_each(?)))
          AND NOT EXISTS(SELECT 1 FROM ticket_links l WHERE l.ticket_id=t.id)) q
         WHERE NOT EXISTS(SELECT 1 FROM ticket_mirrors x WHERE x.ticket_id=q.id AND (x.outcome='diverged' OR (x.outcome<>'waiting' AND x.fingerprint=q.fingerprint)))
         ORDER BY (SELECT sent_at FROM ticket_mirrors x WHERE x.ticket_id=q.id), created_at, id LIMIT ${PER_RUN}`,
      )
      .bind(JSON.stringify(Object.keys(this.projects)), JSON.stringify(switched))
      .all<Row>();
    return results;
  }

  /**
   * Adds what this platform's tickets need, and leaves the rest of the project alone.
   * `live`: people work on the inquiries over there from now on. `reports`:
   * so do they on its reports, because none is a copy any more.
   */
  async register(serviceId: string, live = false, reports = false): Promise<void> {
    const target = this.projects[serviceId];
    if (!target || !this.platform) return;
    const found = await this.platform.describe({ project: target.project });
    if (!found.ok && found.error.code !== "NOT_FOUND") throw new Error(found.error.code);
    const profiles = found.ok ? found.value.profiles : {};
    const inquiry = this.features(serviceId, "inquiry");
    const report = this.features(serviceId, "report");
    const wanted: TicketProject["profiles"] = {
      ...(inquiry.enabled && !profiles.inquiry
        ? { inquiry: profile(inquiry, "reopenOnReply", live) }
        : {}),
      ...(live && profiles.inquiry?.features.includes("copied")
        ? { inquiry: worked(profiles.inquiry) }
        : {}),
      // Reports have no response goals here, whatever the setting says.
      ...(report.enabled && !profiles.report
        ? { report: profile({ ...report, sla: false }, "sourceDecides", reports) }
        : {}),
      ...(reports && profiles.report?.features.includes("copied")
        ? { report: worked(profiles.report) }
        : {}),
    };
    if (found.ok && Object.keys(wanted).length === 0) return;
    const saved = await this.platform.putProject({
      id: target.project,
      name: found.ok ? found.value.name : target.name,
      profiles: { ...profiles, ...wanted },
    });
    if (!saved.ok) throw new Error(saved.error.code);
  }

  /** False when it has to be tried again. */
  private async send(row: Row, project: string): Promise<boolean> {
    const [events, notes, relations, report] = await Promise.all([
      this.db
        .prepare(
          "SELECT id,event_type,actor_id,created_at FROM (SELECT * FROM ticket_events WHERE ticket_id=? ORDER BY created_at DESC,id DESC LIMIT 1000) ORDER BY created_at,id",
        )
        .bind(row.id)
        .all<{ id: string; event_type: string; actor_id: string | null; created_at: string }>(),
      this.db
        .prepare(
          "SELECT id,sender,body,created_at FROM ticket_messages WHERE ticket_id=? AND visibility='INTERNAL' ORDER BY created_at DESC,id DESC LIMIT 1000",
        )
        .bind(row.id)
        .all<{ id: string; sender: string | null; body: string; created_at: string }>(),
      this.db
        .prepare(
          `SELECT r.target_ticket_id,r.relation_type,r.created_at,(SELECT outcome FROM ticket_mirrors x WHERE x.ticket_id=r.target_ticket_id AND x.outcome<>'refused') AS there
           FROM ticket_relations r JOIN tickets t ON t.id=r.target_ticket_id
           WHERE r.source_ticket_id=? AND t.service_id=? LIMIT 200`,
        )
        .bind(row.id, row.service_id)
        .all<{
          target_ticket_id: string;
          relation_type: string;
          created_at: string;
          there: string | null;
        }>(),
      row.report_id
        ? this.db
            .prepare("SELECT external_report_id FROM reports WHERE id=?")
            .bind(row.report_id)
            .first<{ external_report_id: string }>()
        : null,
    ]);
    const number = String(row.ticket_number);
    const text = (key: string) => (row[key] ?? null) as string | null;
    let outcome: "imported" | "diverged" | "waiting" | "refused";
    let sent = true;
    try {
      const answer = await (this.platform as TicketPlatform).importV1({
        project,
        ref: String(row.report_id ?? row.thread_id ?? row.id),
        channel: row.report_id ? "report" : (row.thread_source ?? "internal"),
        receiptId: report?.external_report_id ?? null,
        url: (await this.url?.(row.service_id, number)) ?? null,
        ticket: {
          id: row.id,
          ticket_number: number,
          type: row.type,
          status: row.status,
          resolution: row.resolution,
          priority: row.priority,
          impact: row.impact,
          urgency: row.urgency,
          priority_override: text("priority_override"),
          service_id: row.service_id,
          component_id: text("component_id"),
          category_id: text("category_id"),
          assignment_group_id: text("assignment_group_id"),
          assignee_id: opaque(row.assignee_id),
          subject: row.subject,
          summary: text("summary"),
          next_action: text("next_action"),
          next_action_at: iso(row.next_action_at),
          created_at: iso(row.created_at),
          updated_at: iso(row.updated_at),
          acknowledged_at: iso(row.acknowledged_at),
          first_response_at: iso(row.first_response_at),
          resolved_at: iso(row.resolved_at),
          closed_at: iso(row.closed_at),
          merged_into: text("merged_into"),
          revision: row.revision,
          sla_ack_minutes: row.sla_ack_minutes ?? null,
          sla_response_minutes: row.sla_response_minutes ?? null,
          sla_resolution_minutes: row.sla_resolution_minutes ?? null,
        },
        events: events.results.map((event) => ({
          id: event.id,
          event_type: event.event_type,
          actor_id: opaque(event.actor_id),
          created_at: iso(event.created_at),
        })),
        notes: notes.results.map((note) => ({
          id: note.id,
          sender: opaque(note.sender),
          body: note.body,
          created_at: iso(note.created_at),
        })),
        relations: relations.results.map((relation) => ({
          target_ticket_id: relation.target_ticket_id,
          relation_type: relation.relation_type,
          created_at: iso(relation.created_at),
        })),
      });
      if (answer.ok)
        // A relation to a ticket that is not there yet was dropped: send this one again.
        outcome =
          answer.value.outcome === "imported" && relations.results.some(({ there }) => !there)
            ? "waiting"
            : answer.value.outcome;
      else if (["VALIDATION_ERROR", "CONFLICT"].includes(answer.error.code)) outcome = "refused";
      else throw new Error(answer.error.code);
    } catch (error) {
      log("failed", { ticket: number, error: error instanceof Error ? error.message : "unknown" });
      // Recorded as tried, so that the tickets after it get their turn.
      outcome = "waiting";
      sent = false;
    }
    if (outcome === "refused" || outcome === "diverged") log(outcome, { ticket: number, project });
    await this.own
      .prepare(
        "INSERT INTO ticket_mirrors(ticket_id,project_id,fingerprint,outcome,sent_at) VALUES(?,?,?,?,?) ON CONFLICT(ticket_id) DO UPDATE SET project_id=excluded.project_id,fingerprint=excluded.fingerprint,outcome=excluded.outcome,sent_at=excluded.sent_at",
      )
      .bind(row.id, row.service_id, row.fingerprint, outcome, new Date().toISOString())
      .run();
    return sent;
  }

  /**
   * Asks both sides the same question, and says where the answers differ.
   * `here` is this platform's list in the words `ProjectOperator` uses.
   */
  async compare(
    here: (serviceId: string, query: object) => Promise<{ items: Compared[]; total: number }>,
  ): Promise<void> {
    if (!this.enabled || !this.v1) return;
    const switched = await this.switched();
    for (const [serviceId, { project }] of Object.entries(this.projects)) {
      const differing: string[] = [];
      let total = 0;
      for (const sources of [
        ...(switched.has(serviceId) ? [] : [["email", "web_form", "internal"]]),
        ["report"],
      ]) {
        const all = async (
          list: (query: object) => Promise<{ items: Compared[]; total: number }>,
        ) => {
          const found = new Map<string, string>();
          for (let offset = 0; ; offset += FULL_PAGE) {
            const page = await list({ sources, limit: FULL_PAGE, offset });
            // Tickets opened over there, such as incidents, are not copies.
            for (const { number, status, priority, resolution, nextAction, slaState } of page.items)
              if (Number(number.slice(3)) <= 1_000_000)
                found.set(
                  number,
                  JSON.stringify([status, priority, resolution, nextAction, slaState]),
                );
            if (page.items.length < FULL_PAGE) return found;
          }
        };
        const v1 = this.v1;
        const [mine, theirs] = await Promise.all([
          all((query) => here(serviceId, query)),
          all(async (query) => {
            const answer = await v1.listTickets(project, query);
            if (!answer.ok) throw new Error(answer.error.code);
            return answer.value;
          }),
        ]);
        total += mine.size;
        for (const number of new Set([...mine.keys(), ...theirs.keys()]))
          if (mine.get(number) !== theirs.get(number)) differing.push(number);
      }
      log("compared", {
        project,
        total,
        differing: differing.length,
        numbers: differing.slice(0, 20),
      });
    }
  }
}
