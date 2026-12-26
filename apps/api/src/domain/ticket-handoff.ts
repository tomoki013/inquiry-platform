import type { ProjectRegistry } from "../storage/database";
import {
  createReliableIntake,
  type OutboxItem,
  type OutboxStore,
  type TicketIntake,
} from "../vendor/ticket-sdk";
import { FINGERPRINT, iso, type TicketMirror, ticketProjects } from "./ticket-mirror";

/**
 * Hands a project's inquiries over to the separate ticket platform, and from
 * then on opens a ticket there for every new one and tells it what happened.
 *
 * What is still to be sent is never written down separately: it is every
 * inquiry without a link and every message without a notice. So a message
 * stored by whichever path is sent, once, whether or not the other platform
 * was up at the time.
 */

/** Each one is a call to the other platform, and one Worker invocation, which
 * is as long as this object lives, may make only so many of all kinds. */
const CALLS = 15;
/** How long somebody waits for a ticket number before going on without it. */
const NUMBER_WAIT_MS = 5_000;
const TITLE_MAX = 500;
const SUMMARY_MAX = 4_000;

/** The tickets `t` that move. Reports are the moderation platform's, and mail
 * the operator started is worked in its own inbox, not as an inquiry. */
export const MOVES = "t.type<>'REPORT' AND COALESCE(t.category_id,'')<>'external-outbound'";

const log = (event: string, data: object) =>
  console.log(JSON.stringify({ event: `ticket_handoff.${event}`, ...data }));

/** The other platform's category for one of ours. An inquiry has none. */
export const categoryOf = (type: string) => (type === "INQUIRY" ? null : type.toLowerCase());

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class TicketHandoff {
  private known?: Promise<Map<string, string>>;
  private readonly running = new Map<string, Promise<boolean>>();
  private readonly projects: ReturnType<typeof ticketProjects>;
  private budget = CALLS;

  constructor(
    private readonly registry: ProjectRegistry,
    projects: unknown,
    private readonly platform?: TicketIntake,
    private readonly url?: (serviceId: string, ref: string) => Promise<string | null>,
  ) {
    this.projects = ticketProjects(projects);
  }

  /** Service id → the other platform's project, for those handed over. */
  switched(): Promise<Map<string, string>> {
    this.known ??= this.load().catch((error) => {
      this.known = undefined;
      throw error;
    });
    return this.known;
  }

  private async load() {
    const wanted = Object.entries(this.projects).filter(([, { switched }]) => switched);
    if (wanted.length === 0 || !this.platform) return new Map<string, string>();
    const { results } = await this.registry.raw
      .prepare("SELECT project_id FROM ticket_switches")
      .all<{ project_id: string }>();
    const done = new Set(results.map((row) => row.project_id));
    return new Map(
      wanted.filter(([id]) => done.has(id)).map(([id, { project }]) => [id, project] as const),
    );
  }

  /** Moves every project whose setting says so, as soon as nothing differs. */
  async advance(mirror: TicketMirror): Promise<void> {
    if (!this.platform) return;
    const { results } = await this.registry.raw
      .prepare("SELECT project_id,opened_at FROM ticket_switches")
      .all<{ project_id: string; opened_at: string | null }>();
    const rows = new Map(results.map((row) => [row.project_id, row]));
    for (const [serviceId, { project, switched }] of Object.entries(this.projects)) {
      if (!switched || rows.get(serviceId)?.opened_at) continue;
      if (!rows.has(serviceId) && !(await this.take(serviceId, project))) continue;
      await mirror.register(serviceId, true);
      await this.registry.raw
        .prepare("UPDATE ticket_switches SET opened_at=? WHERE project_id=?")
        .bind(new Date().toISOString(), serviceId)
        .run();
      this.known = undefined;
      log("switched", { project });
    }
  }

  /** In one transaction: nothing can change between the last look and the switch. */
  private async take(serviceId: string, project: string): Promise<boolean> {
    const db = await this.registry.forProject(serviceId);
    const at = new Date().toISOString();
    const behind = `FROM tickets t WHERE t.service_id=? AND ${MOVES} AND NOT EXISTS(SELECT 1 FROM ticket_mirrors x WHERE x.ticket_id=t.id AND x.outcome='imported' AND x.fingerprint=${FINGERPRINT})`;
    const now = "EXISTS(SELECT 1 FROM ticket_switches WHERE project_id=? AND switched_at=?)";
    const [moved] = await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO ticket_switches(project_id,switched_at) SELECT ?,? WHERE NOT EXISTS(SELECT 1 ${behind})`,
        )
        .bind(serviceId, at, serviceId),
      db
        .prepare(
          `INSERT OR IGNORE INTO ticket_links(ticket_id,project_id,number,linked_at) SELECT t.id,t.service_id,t.ticket_number,? FROM tickets t WHERE t.service_id=? AND ${MOVES} AND ${now}`,
        )
        .bind(at, serviceId, serviceId, at),
      // The copies already say what these did.
      db
        .prepare(
          `INSERT OR IGNORE INTO ticket_notices(message_id,told_at) SELECT m.id,? FROM ticket_messages m JOIN ticket_links l ON l.ticket_id=m.ticket_id WHERE l.project_id=? AND ${now}`,
        )
        .bind(at, serviceId, serviceId, at),
    ]);
    if (moved?.meta.changes) return true;
    const waiting = await db.prepare(`SELECT COUNT(*) AS n ${behind}`).bind(serviceId).first("n");
    log("waiting", { project, tickets: waiting });
    return false;
  }

  /**
   * An inquiry's number: `undefined` when its ticket is one of ours, `null`
   * when the other platform has not given one yet. Asks for it if need be.
   */
  async number(serviceId: string, ticketId: string): Promise<string | null | undefined> {
    if (!(await this.switched()).has(serviceId)) return undefined;
    const find = () =>
      this.registry.raw
        .prepare("SELECT number FROM ticket_links WHERE ticket_id=?")
        .bind(ticketId)
        .first<{ number: string | null }>();
    const link = await find();
    if (link) return link.number;
    const db = await this.registry.forProject(serviceId);
    const moves = await db
      .prepare(`SELECT 1 FROM tickets t WHERE t.id=? AND ${MOVES}`)
      .bind(ticketId)
      .first();
    if (!moves) return undefined;
    await Promise.race([this.flush(serviceId), sleep(NUMBER_WAIT_MS)]);
    return (await find())?.number ?? null;
  }

  /** @returns whether nothing is left to send. Never throws. */
  async flush(serviceId?: string): Promise<boolean> {
    try {
      const switched = await this.switched();
      let clean = true;
      for (const [id, project] of switched) {
        if (serviceId !== undefined && id !== serviceId) continue;
        // Two at once would only send the same things twice.
        let work = this.running.get(id);
        if (!work) {
          work = this.send(id, project).finally(() => this.running.delete(id));
          this.running.set(id, work);
        }
        clean = (await work) && clean;
      }
      return clean;
    } catch (error) {
      log("failed", { error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  }

  private async send(serviceId: string, project: string): Promise<boolean> {
    const platform = this.platform as TicketIntake;
    const db = await this.registry.forProject(serviceId);
    const numbers = new Map<string, string>();
    const at = () => new Date().toISOString();
    const id = (item: string) => item.slice(item.indexOf(":") + 1);
    const store: OutboxStore = {
      add: async () => {
        throw new Error("What is to be sent follows from what is stored.");
      },
      pending: async (limit) => {
        const items = await this.pending(db, serviceId, project, Math.min(limit, this.budget));
        this.budget -= items.length;
        return items;
      },
      remove: async (item) => {
        const key = id(item);
        if (item.startsWith("open:"))
          await db.batch([
            db
              .prepare(
                "INSERT OR IGNORE INTO ticket_links(ticket_id,project_id,number,linked_at) VALUES(?,?,?,?)",
              )
              .bind(key, serviceId, numbers.get(key), at()),
            // Mail that names the number is filed by it.
            db.prepare("UPDATE tickets SET ticket_number=? WHERE id=?").bind(numbers.get(key), key),
            // The one that opened it.
            db
              .prepare(
                "INSERT OR IGNORE INTO ticket_notices(message_id,told_at) SELECT id,? FROM ticket_messages WHERE ticket_id=? AND direction='INBOUND' AND visibility='PUBLIC' ORDER BY created_at,rowid LIMIT 1",
              )
              .bind(at(), key),
          ]);
        else if (item.startsWith("erase:"))
          await db.prepare("UPDATE ticket_links SET erased=2 WHERE ticket_id=?").bind(key).run();
        else
          await db
            .prepare("INSERT OR IGNORE INTO ticket_notices(message_id,told_at) VALUES(?,?)")
            .bind(key, at())
            .run();
      },
      reject: async (item, reason) => {
        const key = id(item);
        const why = reason.slice(0, 200);
        log("rejected", { project, item, reason: why });
        if (item.startsWith("open:"))
          await db
            .prepare(
              "INSERT OR IGNORE INTO ticket_links(ticket_id,project_id,rejected,linked_at) VALUES(?,?,?,?)",
            )
            .bind(key, serviceId, why, at())
            .run();
        else if (item.startsWith("erase:"))
          await db
            .prepare("UPDATE ticket_links SET erased=2,rejected=? WHERE ticket_id=?")
            .bind(why, key)
            .run();
        else
          await db
            .prepare(
              "INSERT OR IGNORE INTO ticket_notices(message_id,rejected,told_at) VALUES(?,?,?)",
            )
            .bind(key, why, at())
            .run();
      },
    };
    const intake: TicketIntake = {
      open: async (input) => {
        const answer = await platform.open(input);
        if (answer.ok) numbers.set(input.ref, answer.value.number);
        return answer;
      },
      notify: (input) => platform.notify(input),
    };
    const report = await createReliableIntake(intake, store).flush();
    if (report.stopped) log("stopped", { project });
    return !report.stopped && this.budget > 0;
  }

  /** New inquiries first: a message can only be told about once its ticket is there. */
  private async pending(
    db: D1Database,
    serviceId: string,
    project: string,
    limit: number,
  ): Promise<OutboxItem[]> {
    if (limit <= 0) return [];
    const opens = await db
      .prepare(
        `SELECT t.id,t.type,t.subject,t.summary,t.created_at,(SELECT th.source FROM support_threads th WHERE th.id=t.id) AS source
         FROM tickets t WHERE t.service_id=? AND ${MOVES} AND NOT EXISTS(SELECT 1 FROM ticket_links l WHERE l.ticket_id=t.id)
         ORDER BY t.created_at,t.id LIMIT ?`,
      )
      .bind(serviceId, limit)
      .all<{
        id: string;
        type: string;
        subject: string;
        summary: string | null;
        created_at: string;
        source: "email" | "web_form" | "internal" | null;
      }>();
    if (opens.results.length > 0)
      return Promise.all(
        opens.results.map(async (row) => ({
          id: `open:${row.id}`,
          call: "open" as const,
          input: {
            project,
            kind: "inquiry" as const,
            ref: row.id,
            title: row.subject.trim().slice(0, TITLE_MAX) || "(件名なし)",
            summary: row.summary?.slice(0, SUMMARY_MAX) ?? null,
            channel: row.source ?? "internal",
            category: categoryOf(row.type),
            // The number is not known yet, and every console also takes the id.
            url: (await this.url?.(serviceId, row.id)) ?? null,
            occurredAt: iso(row.created_at) ?? undefined,
          },
        })),
      );
    const { results } = await db
      .prepare(
        `SELECT * FROM (
          SELECT 'message:'||m.id AS item,l.ticket_id,m.direction AS what,m.created_at FROM ticket_messages m JOIN ticket_links l ON l.ticket_id=m.ticket_id
            WHERE l.project_id=? AND l.number IS NOT NULL AND m.visibility='PUBLIC' AND m.is_automatic=0 AND NOT EXISTS(SELECT 1 FROM tickets t WHERE t.id=l.ticket_id AND t.type='REPORT')
              AND NOT EXISTS(SELECT 1 FROM ticket_notices n WHERE n.message_id=m.id)
          UNION ALL SELECT 'erase:'||l.ticket_id,l.ticket_id,'ERASED',NULL FROM ticket_links l WHERE l.project_id=? AND l.number IS NOT NULL AND l.erased=1 AND NOT EXISTS(SELECT 1 FROM tickets t WHERE t.id=l.ticket_id AND t.type='REPORT'))
         ORDER BY created_at,item LIMIT ?`,
      )
      .bind(serviceId, serviceId, limit)
      .all<{ item: string; ticket_id: string; what: string; created_at: string | null }>();
    const type = { INBOUND: "requester_replied", OUTBOUND: "responded", ERASED: "erased" } as const;
    return results.map((row) => ({
      id: row.item,
      call: "notify" as const,
      input: {
        project,
        kind: "inquiry" as const,
        ref: row.ticket_id,
        eventId: row.item,
        type: type[row.what as keyof typeof type],
        ...(row.created_at ? { occurredAt: iso(row.created_at) ?? undefined } : {}),
      },
    }));
  }
}
