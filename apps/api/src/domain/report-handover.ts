import { privateText } from "../privacy/crypto";
import type { ProjectFeatures } from "../project-features";
import type { ProjectRegistry } from "../storage/database";
import type { TicketAdmin } from "../vendor/ticket-sdk";
import type { PlatformResult } from "./forwarded-reports";
import type { TicketHandoff } from "./ticket-handoff";
import { FINGERPRINT, iso, opaque, type TicketMirror } from "./ticket-mirror";

/**
 * Hands the reports a project already had over to the moderation platform.
 *
 * One at a time: it is copied with its history, read back and compared, its
 * ticket gets the other platform as its source, and only then does this
 * platform stop working on it. What differs stays here, and says so. The old
 * rows are kept as they were left.
 */

interface PlatformEvent {
  type: string;
  from: string | null;
  to: string | null;
  actor: string | null;
  note: string | null;
  createdAt: string;
}
interface PlatformEvidence {
  contentType: string;
  filename: string | null;
  byteSize: number;
  sha256: string;
  createdAt: string;
  expiredAt: string | null;
}
interface PlatformReport {
  externalId: string;
  ticketNumber: string | null;
  targetType: string;
  targetId: string | null;
  contextId: string | null;
  reason: string;
  detail: string | null;
  snapshot: string | null;
  contactable: boolean;
  priority: string;
  status: string;
  resolution: string | null;
  resolutionNote: string | null;
  reportedAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  events: PlatformEvent[];
  evidence: PlatformEvidence[];
}

/** What the hand-over needs of the moderation platform, beyond taking new reports. */
export interface ReportImporter {
  importReport(input: object): Promise<PlatformResult<{ outcome: "imported" | "diverged" }>>;
  get(input: { project: string; reportId: string }): Promise<PlatformResult<PlatformReport>>;
}

interface OldReport {
  id: string;
  ticket_id: string;
  ticket_number: string;
  slug: string;
  external_report_id: string;
  context_external_id: string | null;
  content_type: string;
  content_external_id: string | null;
  reporter_ref_hash: string | null;
  author_ref_hash: string | null;
  reason_code: string;
  detail: string | null;
  snapshot_text: string | null;
  status: string;
  priority: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  resolution_code: string | null;
  resolution_note: string | null;
  support_thread_id: string | null;
  moderation_revision: number;
  reporter_email: string | null;
  /** Its ticket is over there as it is here. */
  copied: number;
}

/** Three calls to other platforms each, and a run may make only so many. */
const PER_RUN = 4;
/** The other platform's words, where they differ. */
const eventType: Record<string, string> = {
  attachment_added: "evidence_added",
  attachment_pending: "evidence_expected",
};

const log = (event: string, data: object) =>
  console.log(JSON.stringify({ event: `report_handover.${event}`, ...data }));

function given<T>(answer: PlatformResult<T>): T {
  if (!answer.ok) throw new Error(answer.error.code);
  return answer.value;
}

/** The names of what is not the same over there. Never the values. */
export function differences(mine: PlatformReport, theirs: PlatformReport): string[] {
  const { events, evidence, ...fields } = mine;
  const found = Object.keys(fields).filter(
    (name) => mine[name as keyof typeof fields] !== theirs[name as keyof typeof fields],
  );
  const rows = <T extends object>(list: T[], names: (keyof T)[]) =>
    JSON.stringify(list.map((row) => JSON.stringify(names.map((name) => row[name]))).sort());
  const event: (keyof PlatformEvent)[] = ["type", "from", "to", "actor", "note", "createdAt"];
  const file: (keyof PlatformEvidence)[] = [
    "contentType",
    "filename",
    "byteSize",
    "sha256",
    "createdAt",
    "expiredAt",
  ];
  if (rows(events, event) !== rows(theirs.events, event)) found.push("events");
  if (rows(evidence, file) !== rows(theirs.evidence, file)) found.push("evidence");
  return found;
}

export class ReportHandover {
  constructor(
    private readonly registry: ProjectRegistry,
    private readonly features: ProjectFeatures,
    private readonly handoff: TicketHandoff,
    private readonly moderation?: Partial<ReportImporter>,
    private readonly tickets?: Pick<TicketAdmin, "handOver">,
    private readonly url?: (serviceId: string, number: string) => Promise<string | null>,
  ) {}

  /** Moves what is left of every project whose setting and tickets say so. */
  async run(mirror: Pick<TicketMirror, "register">): Promise<void> {
    if (!this.moderation?.importReport || !this.moderation.get || !this.tickets) return;
    const switched = await this.handoff.switched();
    const open = [...switched].filter(([id]) => this.features.moderationPlatform(id));
    if (open.length === 0) return;
    const { results } = await this.registry.raw
      .prepare("SELECT project_id FROM ticket_switches WHERE reports_at IS NULL")
      .all<{ project_id: string }>();
    const left = new Set(results.map((row) => row.project_id));
    let budget = PER_RUN;
    for (const [serviceId, project] of open) {
      if (!left.has(serviceId) || budget <= 0) continue;
      const db = await this.registry.forProject(serviceId);
      const reports = await this.waiting(db, serviceId, budget);
      budget -= reports.length;
      for (const report of reports) {
        const log_ = { project, report: report.id };
        try {
          const held = await this.move(db, serviceId, project, report);
          log(held ? "held" : "moved", held ? { ...log_, reason: held } : log_);
        } catch (error) {
          log("failed", { ...log_, error: error instanceof Error ? error.message : "unknown" });
        }
      }
      if ((await this.waiting(db, serviceId, 1)).length > 0) continue;
      // Nothing of its reports is a copy any more, so people may work on the tickets there.
      await mirror.register(serviceId, false, true);
      await this.registry.raw
        .prepare("UPDATE ticket_switches SET reports_at=? WHERE project_id=?")
        .bind(new Date().toISOString(), serviceId)
        .run();
      log("finished", { project });
    }
  }

  private async waiting(db: D1Database, serviceId: string, limit: number): Promise<OldReport[]> {
    const { results } = await db
      .prepare(
        `SELECT r.*,t.id AS ticket_id,t.ticket_number,a.slug,
          (SELECT NULLIF(th.requester_email,'') FROM support_threads th WHERE th.id=r.support_thread_id) AS reporter_email,
          EXISTS(SELECT 1 FROM ticket_mirrors x WHERE x.ticket_id=t.id AND x.outcome='imported' AND x.fingerprint=${FINGERPRINT}) AS copied
         FROM reports r JOIN apps a ON a.id=r.app_id
          JOIN ticket_sources s ON s.source_type='report' AND s.source_id=r.id JOIN tickets t ON t.id=s.ticket_id
         WHERE r.app_id=? AND NOT EXISTS(SELECT 1 FROM ticket_links l WHERE l.ticket_id=t.id)
         ORDER BY r.created_at,r.id LIMIT ?`,
      )
      .bind(serviceId, limit)
      .all<OldReport>();
    return results;
  }

  /** @returns why it has to stay for now, if it has to. */
  private async move(
    db: D1Database,
    serviceId: string,
    project: string,
    row: OldReport,
  ): Promise<string | null> {
    if (!row.copied) return "TICKET_NOT_COPIED";
    const [{ results: events }, { results: files }, { results: decisions }] = await Promise.all([
      db
        .prepare("SELECT * FROM report_events WHERE report_id=? ORDER BY created_at,rowid")
        .bind(row.id)
        .all<Record<string, string | null> & { id: string; event_type: string }>(),
      db
        .prepare("SELECT * FROM report_attachments WHERE report_id=? ORDER BY created_at,id")
        .bind(row.id)
        .all<{
          content_type: string;
          original_filename: string | null;
          byte_size: number;
          sha256: string;
          created_at: string;
          expired_at: string | null;
        }>(),
      db
        .prepare("SELECT id,decision,completed_at FROM report_operations WHERE report_id=?")
        .bind(row.id)
        .all<{ id: string; decision: string; completed_at: string | null }>(),
    ]);
    // The bytes are not taken along, so the report goes once they have expired.
    if (files.some((file) => !file.expired_at)) return "EVIDENCE_KEPT";
    const evidence = files.map((file) => ({
      contentType: file.content_type,
      filename: file.original_filename,
      byteSize: file.byte_size,
      sha256: file.sha256,
      createdAt: iso(file.created_at) as string,
      expiredAt: iso(file.expired_at),
    }));
    const mine: PlatformReport = {
      externalId: row.external_report_id,
      ticketNumber: row.ticket_number,
      targetType: row.content_type,
      targetId: row.content_external_id,
      contextId: row.context_external_id,
      reason: row.reason_code,
      detail: row.detail,
      snapshot: row.snapshot_text,
      contactable: Boolean(row.reporter_email),
      priority: row.priority,
      status: row.status,
      resolution: row.resolution_code,
      resolutionNote: row.resolution_note,
      reportedAt: iso(row.created_at) as string,
      updatedAt: iso(row.updated_at) as string,
      resolvedAt: iso(row.resolved_at),
      events: events.map((event) => ({
        type: eventType[event.event_type] ?? event.event_type,
        from: event.from_status ?? null,
        to: event.to_status ?? null,
        actor: opaque(event.actor_id),
        note: event.note ?? null,
        createdAt: iso(event.created_at) as string,
      })),
      evidence,
    };
    const there = this.moderation as ReportImporter;
    const about = { project, reportId: row.id };
    const { outcome } = given(
      await there.importReport({
        ...mine,
        ...about,
        reporterRef: row.reporter_ref_hash,
        authorRef: row.author_ref_hash,
        decisionRevision: row.moderation_revision,
        events: mine.events.map((event, index) => ({ ...event, id: events[index]?.id })),
        decisions: decisions.map(({ id, decision, completed_at }) => ({
          id,
          decision,
          completedAt: iso(completed_at),
        })),
      }),
    );
    if (outcome !== "imported") return "CHANGED_THERE";
    const differing = differences(mine, given(await there.get(about)));
    if (differing.length > 0) return `DIFFERS:${differing.join(",")}`;
    const messages = await this.mail(db, row);
    const handed = await (this.tickets as Pick<TicketAdmin, "handOver">).handOver({
      project,
      kind: "report",
      ref: row.id,
      to: "moderation",
      url: (await this.url?.(serviceId, row.ticket_number)) ?? null,
    });
    if (!handed.ok) throw new Error(handed.error.code);
    return (await this.leave(db, serviceId, row, events.length, messages)) ? null : "CHANGED_HERE";
  }

  private async mail(db: D1Database, row: OldReport) {
    if (!row.support_thread_id) return [];
    const { results } = await db
      .prepare(
        `SELECT m.id,m.direction,m.body_text,m.provider_message_id,m.transport_id,m.created_at,
          COALESCE((SELECT c.is_automatic FROM ticket_messages c WHERE c.id=m.id OR c.legacy_message_id=m.id LIMIT 1),0) AS is_automatic
         FROM support_messages m WHERE m.thread_id=? AND m.direction IN ('inbound','outbound') ORDER BY m.created_at,m.rowid`,
      )
      .bind(row.support_thread_id)
      .all<{
        id: string;
        direction: string;
        body_text: string;
        provider_message_id: string | null;
        transport_id: string | null;
        created_at: string;
        is_automatic: number;
      }>();
    return results;
  }

  /** In one transaction, and only if nobody worked on it here in the meantime. */
  private async leave(
    db: D1Database,
    serviceId: string,
    row: OldReport,
    events: number,
    messages: Awaited<ReturnType<ReportHandover["mail"]>>,
  ): Promise<boolean> {
    const at = new Date().toISOString();
    const now = "EXISTS(SELECT 1 FROM ticket_links WHERE ticket_id=? AND linked_at=?)";
    const [left] = await db.batch([
      db
        .prepare(
          `INSERT INTO ticket_links(ticket_id,project_id,number,linked_at) SELECT ?,?,?,? FROM reports r WHERE r.id=? AND r.updated_at=?
            AND (SELECT COUNT(*) FROM report_events e WHERE e.report_id=r.id)=?
            AND (SELECT COUNT(*) FROM support_messages m WHERE m.thread_id=r.support_thread_id AND m.direction IN ('inbound','outbound'))=?`,
        )
        .bind(
          row.ticket_id,
          serviceId,
          row.ticket_number,
          at,
          row.id,
          row.updated_at,
          events,
          messages.length,
        ),
      // From here on its mail is a reporter's, like that of every newer report.
      db
        .prepare(
          `INSERT INTO forwarded_reports(id,project_id,external_report_id,reporter_email,ticket_number,created_at,delivered_at) SELECT ?,?,?,?,?,?,? WHERE ${now}`,
        )
        .bind(
          row.id,
          serviceId,
          row.external_report_id,
          privateText(db, row.reporter_email),
          row.ticket_number,
          row.created_at,
          at,
          row.ticket_id,
          at,
        ),
      ...messages.map((message) =>
        db
          .prepare(
            `INSERT INTO reporter_messages(id,report_id,direction,body_text,is_automatic,provider_message_id,transport_id,created_at) SELECT ?,?,?,?,?,?,?,? WHERE ${now}`,
          )
          .bind(
            message.id,
            row.id,
            message.direction,
            privateText(db, message.body_text),
            message.is_automatic,
            message.provider_message_id,
            message.transport_id,
            message.created_at,
            row.ticket_id,
            at,
          ),
      ),
      // The other platform never needs to hear of these as an inquiry's.
      db
        .prepare(
          `INSERT OR IGNORE INTO ticket_notices(message_id,told_at) SELECT id,? FROM ticket_messages WHERE ticket_id=? AND ${now}`,
        )
        .bind(at, row.ticket_id, row.ticket_id, at),
    ]);
    return Boolean(left?.meta.changes);
  }
}
