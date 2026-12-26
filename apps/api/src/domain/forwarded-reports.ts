import {
  type CreateReportInput,
  fail,
  newId,
  nowIso,
  ok,
  type ReportReceipt,
  type Result,
  type TicketStatus,
  toPublicStatus,
  unresolvedVariables,
} from "@inquiry-platform/core";
import type { ParsedInboundEmail } from "@inquiry-platform/mail-parser";
import { privateText } from "../privacy/crypto";
import type { ProjectFeatures } from "../project-features";
import { DeliveryError, type DeliveryJobs, type JobRow } from "./delivery-jobs";
import { pseudonymise, sha256Hex } from "./identity";
import type { ReplyService } from "./reply-service";
import { reportReceiptText } from "./report-service";
import { reportIdsFromReply, reportMailSubject } from "./report-threading";

/**
 * What this platform asks of the moderation platform, over a Service Binding.
 *
 * That platform owns a report from here on: its content, evidence, review and
 * decision. This one keeps the reporter's address and writes the mail, because
 * whatever is sent to a user is sent from here.
 */
export interface ModerationPlatform {
  submit(input: {
    project: string;
    externalId: string;
    reportId: string;
    targetType: string;
    targetId?: string;
    contextId?: string;
    reason: string;
    detail?: string;
    snapshot?: string;
    reporterRef?: string;
    authorRef?: string;
    contactable: boolean;
    priority: "low" | "normal" | "high";
    evidenceExpected?: boolean;
    reportedAt: string;
  }): Promise<PlatformResult<PlatformReceipt>>;
  receipt(input: { project: string; reportId: string }): Promise<PlatformResult<PlatformReceipt>>;
  replied(input: {
    project: string;
    reportId: string;
    eventId: string;
    occurredAt: string;
  }): Promise<PlatformResult<unknown>>;
  fetch(request: Request): Promise<Response>;
}
export type PlatformResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } };
interface PlatformReceipt {
  ticketNumber: string | null;
  status: "open" | "reviewing" | "actioned" | "closed";
}

export interface ForwardedReport {
  id: string;
  project_id: string;
  slug: string;
  name: string;
  external_report_id: string;
  reporter_email: string | null;
  ticket_number: string | null;
  created_at: string;
  delivered_at: string | null;
}

export interface ReporterMessage {
  id: string;
  direction: "inbound" | "outbound";
  body: string;
  automatic: boolean;
  createdAt: string;
}

const publicStatus: Record<PlatformReceipt["status"], TicketStatus> = {
  open: "NEW",
  reviewing: "TRIAGE",
  actioned: "RESOLVED",
  closed: "CLOSED",
};
const SELECT =
  "SELECT f.*,a.slug,a.name FROM forwarded_reports f JOIN apps a ON a.id=f.project_id WHERE";
const forwardJob = (id: string) => `report-forward-${id}`;
const receiptJob = (id: string) => `report-receipt-${id}`;
const lower = (address: string) => address.trim().toLowerCase();

/** `null` when it arrived, else why not. */
const refusal = (result: PlatformResult<unknown>) =>
  result.ok ? null : new DeliveryError(`MODERATION_${result.error.code}`);

/**
 * Reports on their way to the moderation platform, and the mail with the
 * people who made them.
 *
 * Everything sent on is a delivery job written together with what caused it,
 * so a report is accepted while the other platform is down and arrives once it
 * is back. Repeating a job is harmless: both sides know the report by its id.
 */
export class ForwardedReports {
  constructor(
    private readonly db: D1Database,
    private readonly jobs: DeliveryJobs,
    private readonly reply: ReplyService,
    private readonly features: ProjectFeatures,
    private readonly platform: ModerationPlatform | undefined,
    private readonly pepper: string | undefined,
  ) {}

  find(projectId: string, externalId: string): Promise<ForwardedReport | null> {
    return this.db
      .prepare(`${SELECT} f.project_id=? AND f.external_report_id=?`)
      .bind(projectId, externalId)
      .first<ForwardedReport>();
  }

  byId(id: string): Promise<ForwardedReport | null> {
    return this.db.prepare(`${SELECT} f.id=?`).bind(id).first<ForwardedReport>();
  }

  // ---- the report ----------------------------------------------------------

  /** Stores it here first, then hands it over. The same report again changes nothing. */
  async accept(
    project: { id: string; slug: string },
    input: CreateReportInput,
    alongside?: (db: D1Database, id: string) => D1PreparedStatement,
  ): Promise<ReportReceipt> {
    const id = newId();
    const createdAt = input.reportedAt ?? nowIso();
    const [reporterRef, authorRef] = await Promise.all(
      [input.reporterRefHash, input.authorRefHash].map((ref) =>
        ref ? pseudonymise(ref, this.pepper) : undefined,
      ),
    );
    const config = this.features(project.id, "report");
    try {
      await this.db.batch([
        this.db
          .prepare(
            "INSERT INTO forwarded_reports(id,project_id,external_report_id,reporter_email,created_at) VALUES(?,?,?,?,?)",
          )
          .bind(
            id,
            project.id,
            input.externalReportId,
            privateText(this.db, input.reporterEmail ?? null),
            createdAt,
          ),
        this.jobs.statement(forwardJob(id), project.id, "report_forward", {
          project: project.slug,
          externalId: input.externalReportId,
          reportId: id,
          targetType: input.contentType,
          targetId: input.contentExternalId,
          contextId: input.contextExternalId,
          reason: input.reasonCode,
          detail: input.detail,
          snapshot: input.snapshotText,
          reporterRef,
          authorRef,
          contactable: Boolean(input.reporterEmail),
          priority: input.priority,
          evidenceExpected: input.evidenceExpected,
          reportedAt: createdAt,
        }),
        ...(input.reporterEmail && config.receipt
          ? [this.jobs.statement(receiptJob(id), project.id, "report_receipt", { reportId: id })]
          : []),
        ...(alongside ? [alongside(this.db, id)] : []),
      ]);
    } catch (error) {
      // Two at once: the other one was stored, and this is the same report.
      const existing = await this.find(project.id, input.externalReportId).catch(() => null);
      if (!existing) throw error;
      return this.receipt(existing);
    }
    await this.jobs.run(forwardJob(id));
    const stored = await this.byId(id);
    return {
      reportId: id,
      ticketNumber: stored?.ticket_number ?? null,
      status: "OPEN",
      duplicate: false,
    };
  }

  /** The answer to a report that was sent before. */
  async receipt(report: ForwardedReport): Promise<ReportReceipt> {
    await this.jobs.run(forwardJob(report.id));
    const now = await this.platform
      ?.receipt({ project: report.slug, reportId: report.id })
      .catch(() => undefined);
    return {
      reportId: report.id,
      ticketNumber: (now?.ok && now.value.ticketNumber) || report.ticket_number,
      status: toPublicStatus(now?.ok ? publicStatus[now.value.status] : "NEW"),
      duplicate: true,
    };
  }

  /** Sends the receipt now rather than at the next scheduled run. */
  async sendReceipt(reportId: string): Promise<void> {
    await this.jobs.run(receiptJob(reportId));
  }

  /** Evidence is not kept here, not even on the way: the caller keeps it until it is taken. */
  async putEvidence(
    report: ForwardedReport,
    body: BodyInit | null,
    headers: { contentType: string; filename?: string; createdAt?: string },
  ): Promise<Response> {
    if (!this.features(report.project_id, "report").attachments)
      return Response.json({ error: "FORBIDDEN" }, { status: 403 });
    const unavailable = () => Response.json({ error: "UNAVAILABLE" }, { status: 503 });
    if (!report.delivered_at) await this.jobs.run(forwardJob(report.id));
    if (!this.platform || !(await this.byId(report.id))?.delivered_at) return unavailable();
    let response: Response;
    try {
      response = await this.platform.fetch(
        new Request(
          `https://moderation/projects/${report.slug}/reports/${encodeURIComponent(report.id)}/evidence`,
          {
            method: "PUT",
            body,
            headers: {
              "Content-Type": headers.contentType,
              ...(headers.filename ? { "X-Filename": encodeURIComponent(headers.filename) } : {}),
              ...(headers.createdAt ? { "X-Evidence-Created-At": headers.createdAt } : {}),
            },
          },
        ),
      );
    } catch {
      return unavailable();
    }
    if (!response.ok) return new Response(response.body, response);
    const { evidenceId, sha256, byteSize } = await response.json<{
      evidenceId: string;
      sha256: string;
      byteSize: number;
    }>();
    return Response.json(
      { attachmentId: evidenceId, sha256, byteSize },
      { status: response.status },
    );
  }

  // ---- the mail --------------------------------------------------------------

  /** The same key is one mail, however often it is asked for. */
  async send(
    report: ForwardedReport,
    input: { key: string; body: string; automatic?: boolean; subject?: string },
  ): Promise<Result<null>> {
    const sent = await this.db
      .prepare("SELECT 1 FROM reporter_messages WHERE report_id=? AND send_key=?")
      .bind(report.id, input.key)
      .first();
    if (sent) return ok(null);
    const features = this.features(report.project_id, "report");
    if (!features.enabled || !(input.automatic ? features.receipt : features.reply))
      return fail("FORBIDDEN", "このメール機能は無効です。");
    if (!report.reporter_email) return fail("CONFLICT", "通報者の連絡先がありません。");
    if (!input.body.trim()) return fail("VALIDATION_ERROR", "本文を入力してください。");
    if (unresolvedVariables(input.body).length)
      return fail("VALIDATION_ERROR", "未置換の項目が残っています。");

    const { sender, ...letter } = await this.reply.letter(report.project_id, input.body, {
      automatic: input.automatic === true,
      reference: `受付ID: ${report.external_report_id}`,
    });
    if (!sender.mail.configured) return fail("MAIL_ERROR", "メール送信機能が設定されていません。");
    const { results: earlier } = await this.db
      .prepare(
        "SELECT provider_message_id AS id FROM reporter_messages WHERE report_id=? AND provider_message_id LIKE '<%' ORDER BY created_at,rowid",
      )
      .bind(report.id)
      .all<{ id: string }>();
    const references = earlier.map((row) => row.id);
    const subject = input.subject ?? reportMailSubject(report.name, report.external_report_id);
    const messageId = `<${newId()}@${sender.supportEmail.split("@")[1]?.trim() || "localhost"}>`;
    const result = await sender.mail.sendSupportReply({
      to: report.reporter_email,
      from: `${sender.fromName} <${sender.supportEmail}>`,
      replyTo: sender.supportEmail,
      subject: input.automatic ? subject : `Re: ${subject}`,
      text: letter.text,
      signatureText: letter.signature,
      ...(references.length ? { references, inReplyTo: references[references.length - 1] } : {}),
      idempotencyKey: `reporter-${await sha256Hex(new TextEncoder().encode(`${report.id}:${input.key}`))}`,
      messageId,
      ...(sender.ccSupport ? { cc: [sender.supportEmail] } : {}),
      ...(input.automatic ? { automatic: true } : {}),
    });
    if (!result.ok) return fail("MAIL_ERROR", "メールを送信できませんでした。");
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO reporter_messages(id,report_id,direction,body_text,is_automatic,provider_message_id,transport_id,send_key,created_at)
         VALUES(?,?,'outbound',?,?,?,?,?,?)`,
      )
      .bind(
        newId(),
        report.id,
        privateText(this.db, letter.text),
        input.automatic ? 1 : 0,
        result.providerMessageId ?? (result.transportId ? null : messageId),
        result.transportId ?? null,
        input.key,
        nowIso(),
      )
      .run();
    return ok(null);
  }

  async conversation(report: ForwardedReport): Promise<ReporterMessage[]> {
    const { results } = await this.db
      .prepare(
        "SELECT id,direction,body_text,is_automatic,created_at FROM reporter_messages WHERE report_id=? ORDER BY created_at,rowid",
      )
      .bind(report.id)
      .all<{
        id: string;
        direction: ReporterMessage["direction"];
        body_text: string;
        is_automatic: number;
        created_at: string;
      }>();
    return results.map((row) => ({
      id: row.id,
      direction: row.direction,
      body: row.body_text,
      automatic: row.is_automatic === 1,
      createdAt: row.created_at,
    }));
  }

  /** The Message-ID a mail really went out with, from the provider's webhook. */
  async confirm(projectId: string, transportId: string, messageId: string): Promise<boolean> {
    const updated = await this.db
      .prepare(
        `UPDATE reporter_messages SET provider_message_id=? WHERE transport_id=? AND (provider_message_id IS NULL OR provider_message_id=?)
         AND report_id IN (SELECT id FROM forwarded_reports WHERE project_id=?)`,
      )
      .bind(messageId, transportId, messageId, projectId)
      .run();
    return updated.meta.changes > 0;
  }

  /** False when the mail is not from a reporter about one of these reports. */
  async receive(
    mail: ParsedInboundEmail,
    options: { messageId: string; project?: string },
  ): Promise<boolean> {
    const report = await this.answered(mail, options.project);
    if (!report || !mail.from) return false;
    const seen = await this.db
      .prepare("SELECT id FROM reporter_messages WHERE provider_message_id=?")
      .bind(options.messageId)
      .first<{ id: string }>();
    const id = seen?.id ?? newId();
    const at = nowIso();
    if (!seen)
      await this.db.batch([
        this.db
          .prepare(
            "INSERT INTO reporter_messages(id,report_id,direction,body_text,is_automatic,provider_message_id,created_at) VALUES(?,?,'inbound',?,?,?,?)",
          )
          .bind(
            id,
            report.id,
            privateText(this.db, mail.bodyText || "(本文なし)"),
            mail.automated ? 1 : 0,
            options.messageId,
            at,
          ),
        // An auto-reply is kept, and is news to nobody.
        ...(mail.automated
          ? []
          : [
              this.jobs.statement(`report-reply-${id}`, report.project_id, "report_reply", {
                project: report.slug,
                reportId: report.id,
                eventId: id,
                occurredAt: at,
              }),
            ]),
      ]);
    // What came with it is evidence. The raw mail stays until all of it is taken.
    if (this.features(report.project_id, "report").attachments)
      for (const file of mail.attachments) {
        if (!file.bytes.byteLength) continue;
        const response = await this.putEvidence(report, new Uint8Array(file.bytes), {
          contentType: file.contentType,
          filename: file.filename,
        });
        // Too large or too old will not change; anything else is tried again.
        if (!response.ok && ![410, 413].includes(response.status))
          throw new DeliveryError("MODERATION_EVIDENCE_REFUSED");
      }
    await this.jobs.run(`report-reply-${id}`);
    return true;
  }

  private async answered(
    mail: ParsedInboundEmail,
    project: string | undefined,
  ): Promise<ForwardedReport | null> {
    const headers = [
      ...new Set([mail.inReplyTo, ...mail.references].filter((id): id is string => !!id)),
    ].slice(0, 50);
    const named = reportIdsFromReply(mail.subject, mail.bodyText).ids;
    const marks = (values: unknown[]) => values.map(() => "?").join(",");
    const { results } = await this.db
      .prepare(
        `${SELECT} (f.id IN (SELECT report_id FROM reporter_messages WHERE provider_message_id IN (${marks(headers)}))
          OR (${named.length === 1 ? "lower(f.external_report_id)=?" : "0"})) LIMIT 64`,
      )
      .bind(...headers, ...(named.length === 1 ? named : []))
      .all<ForwardedReport>();
    // Only whoever made the report can answer about it, and only unmistakably.
    const own = results.filter(
      (row) =>
        row.reporter_email &&
        mail.from &&
        lower(row.reporter_email) === lower(mail.from) &&
        (!project || row.slug === project),
    );
    return own.length === 1 ? (own[0] ?? null) : null;
  }

  // ---- jobs ------------------------------------------------------------------

  async perform(row: JobRow): Promise<void> {
    const payload = JSON.parse(row.payload);
    if (row.kind === "report_receipt") {
      const report = await this.byId(payload.reportId);
      if (!report) return;
      const own = await this.reply.reportReceipt(report.project_id, report.external_report_id);
      const sent = await this.send(report, {
        key: "receipt",
        body: own?.body ?? reportReceiptText(report.external_report_id),
        automatic: true,
        ...(own?.subject ? { subject: own.subject } : {}),
      });
      // Switched off since: there is nothing left to send.
      if (!sent.ok && sent.error.code !== "FORBIDDEN") throw new DeliveryError(sent.error.code);
      return;
    }
    if (!this.platform) throw new DeliveryError("MODERATION_BINDING_UNAVAILABLE");
    if (row.kind === "report_reply") {
      const refused = refusal(await this.platform.replied(payload));
      if (refused) throw refused;
      return;
    }
    const result = await this.platform.submit(payload);
    if (!result.ok) throw refusal(result);
    await this.db
      .prepare("UPDATE forwarded_reports SET delivered_at=?,ticket_number=? WHERE id=?")
      .bind(nowIso(), result.value.ticketNumber, payload.reportId)
      .run();
  }
}
