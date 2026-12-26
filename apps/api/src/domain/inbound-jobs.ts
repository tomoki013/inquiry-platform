import { MAX_ATTACHMENT_BYTES, ok } from "@inquiry-platform/core";
import { type ParsedInboundEmail, parseInboundEmail } from "@inquiry-platform/mail-parser";
import {
  INBOUND_PREFIX,
  persistInboundMail,
  readInboundBytes,
} from "@inquiry-platform/mail-parser/journal";
import { FileStore } from "../db/files";
import { SupportRepository } from "../db/support";
import type { AdminCoreEnv } from "../env";
import { json } from "../http";
import type { ProjectFeatures } from "../project-features";
import { DeliveryError, type DeliveryJobs, type JobRow } from "./delivery-jobs";
import type { DirectOperatorMailResult } from "./external-mail-imports";
import { sha256Hex } from "./identity";
import type { SupportService } from "./support-service";

const PREFIX = INBOUND_PREFIX;
const RETENTION = 30 * 86400_000;
export class InboundJobs {
  constructor(
    private readonly env: AdminCoreEnv,
    private readonly jobs: DeliveryJobs,
    private readonly support: SupportService,
    private readonly repo: SupportRepository,
    private readonly attachmentDb?: (messageId: string) => Promise<D1Database | null>,
    private readonly attachmentKey?: (
      messageId: string,
      threadId: string,
      attachmentId: string,
    ) => Promise<string>,
    private readonly features?: ProjectFeatures,
    private readonly reviewMail?: (projectSlug: string, bytes: Uint8Array) => Promise<boolean>,
    private readonly directOperatorMail?: (
      projectSlug: string,
      bytes: Uint8Array,
      parsed: ParsedInboundEmail,
      envelopeTo: string,
    ) => Promise<DirectOperatorMailResult | undefined>,
    /** Takes a reporter's answer about a report the moderation platform decides. */
    private readonly reporterMail?: (
      mail: ParsedInboundEmail,
      options: { messageId: string; project?: string },
    ) => Promise<boolean>,
  ) {}
  private async service(projectSlug: string): Promise<string> {
    if (projectSlug) {
      const app = await this.env.DB.prepare("SELECT id FROM apps WHERE slug=?")
        .bind(projectSlug)
        .first<{ id: string }>();
      if (!app) throw new DeliveryError("PROJECT_UNAVAILABLE");
      return app.id;
    }
    return (
      (
        await this.env.DB.prepare(
          "SELECT value FROM platform_settings WHERE key='default_service_id'",
        ).first<{ value: string }>()
      )?.value ?? "unassigned"
    );
  }
  async store(request: Request): Promise<Response> {
    const bucket = this.env.PRIVATE_FILES;
    if (!bucket) return json({ error: "MAIL_QUEUE_UNAVAILABLE" }, 503);
    const projectSlug = request.headers.get("X-Mail-Project") ?? "";
    const to = request.headers.get("X-Mail-To") ?? "";
    if (projectSlug && !/^[a-z0-9-]{1,64}$/.test(projectSlug))
      return json({ error: "VALIDATION_ERROR" }, 400);
    if (to.length > 254 || !to) return json({ error: "VALIDATION_ERROR" }, 400);
    if (!request.body) return json({ error: "VALIDATION_ERROR" }, 400);
    let bytes: Uint8Array;
    try {
      bytes = await readInboundBytes(request.body);
    } catch (error) {
      if (error instanceof RangeError) return json({ error: "TOO_LARGE" }, 413);
      throw error;
    }
    const { id, key } = await persistInboundMail(bucket, bytes, to, projectSlug);
    const serviceId = await this.service(projectSlug);
    const existing = await this.env.DB.prepare("SELECT state FROM delivery_jobs WHERE id=?")
      .bind(id)
      .first<{ state: string }>();
    if (existing?.state === "completed") {
      await bucket.delete(key);
      return json({ jobId: id }, 202);
    }
    await this.jobs.statement(id, serviceId, "inbound_email", { key, to, projectSlug }).run();
    return json({ jobId: id }, 202);
  }
  async process(row: JobRow): Promise<() => Promise<void>> {
    const bucket = this.env.PRIVATE_FILES;
    if (!bucket) throw new DeliveryError("MAIL_STORAGE_UNAVAILABLE");
    const payload = JSON.parse(row.payload) as { key: string; to: string; projectSlug: string };
    const object = await bucket.get(payload.key);
    if (!object) throw new DeliveryError("RAW_MAIL_MISSING");
    if (Date.now() - Date.parse(object.customMetadata?.createdAt ?? "") > RETENTION)
      throw new DeliveryError("MAIL_EXPIRED");
    const raw = await object.arrayBuffer();
    let parsed: Awaited<ReturnType<typeof parseInboundEmail>>;
    try {
      parsed = await parseInboundEmail(raw);
    } catch {
      throw new DeliveryError("MAIL_PARSE_FAILED");
    }
    if (!parsed.from) throw new DeliveryError("MAIL_SENDER_MISSING");
    const direct = payload.projectSlug
      ? await this.directOperatorMail?.(
          payload.projectSlug,
          new Uint8Array(raw),
          parsed,
          payload.to,
        )
      : undefined;
    if (direct?.kind === "held") return () => bucket.delete(payload.key);
    if (
      !direct &&
      (await this.reporterMail?.(parsed, {
        messageId: parsed.messageId ?? row.id,
        ...(payload.projectSlug ? { project: payload.projectSlug } : {}),
      }))
    )
      return () => bucket.delete(payload.key);
    const result =
      direct?.kind === "stored"
        ? ok(direct.value)
        : await this.support.ingestInboundEmail(
            {
              from: parsed.from,
              to: payload.to,
              subject: parsed.subject,
              bodyText: parsed.bodyText,
              messageId: parsed.messageId ?? row.id,
              inReplyTo: parsed.inReplyTo,
              references: parsed.references,
              requesterName: parsed.fromName,
              automated: parsed.automated,
              recipients: parsed.recipients,
              toAddresses: parsed.toAddresses,
              ccAddresses: parsed.ccAddresses,
              ...(payload.projectSlug ? { appSlug: payload.projectSlug } : {}),
            },
            { type: "email", id: "mail-ingress" },
          );
    if (!result.ok) {
      if (result.error.code === "FORBIDDEN") return () => bucket.delete(payload.key);
      if (
        result.error.code === "CONFLICT" &&
        result.error.fields?.threading &&
        payload.projectSlug
      ) {
        if (await this.reviewMail?.(payload.projectSlug, new Uint8Array(raw)))
          return () => bucket.delete(payload.key);
        throw new DeliveryError("MAIL_THREAD_REVIEW_REQUIRED");
      }
      throw new DeliveryError("MAIL_INGEST_FAILED");
    }
    const attachmentDb = this.attachmentDb
      ? await this.attachmentDb(result.value.messageId)
      : this.env.DB;
    if (!attachmentDb) throw new DeliveryError("PROJECT_UNAVAILABLE");
    const repo = this.attachmentDb ? new SupportRepository(attachmentDb) : this.repo;
    const thread = await repo.findThread(result.value.threadId);
    if (
      thread &&
      this.features?.(thread.service_id, thread.report_id ? "report" : "inquiry").attachments ===
        false
    )
      return () => bucket.delete(payload.key);
    const files = new FileStore(bucket);
    for (const [index, attachment] of parsed.attachments.entries()) {
      if (!attachment.bytes.byteLength || attachment.bytes.byteLength > MAX_ATTACHMENT_BYTES)
        continue;
      const id = await sha256Hex(new TextEncoder().encode(`${result.value.messageId}:${index}`));
      if (
        await attachmentDb.prepare("SELECT 1 FROM support_attachments WHERE id=?").bind(id).first()
      )
        continue;
      const key = this.attachmentKey
        ? await this.attachmentKey(result.value.messageId, result.value.threadId, id)
        : FileStore.supportKey(result.value.threadId, result.value.messageId, id);
      const stored = await files.put(key, attachment.bytes, attachment.contentType);
      await repo
        .attachmentStatement({
          id,
          messageId: result.value.messageId,
          r2Key: key,
          contentType: attachment.contentType,
          originalFilename: attachment.filename,
          byteSize: stored.byteSize,
          sha256: stored.sha256,
        })
        .run();
    }
    return () => bucket.delete(payload.key);
  }
  async reconcile(): Promise<void> {
    const bucket = this.env.PRIVATE_FILES;
    if (!bucket) return;
    const cursor = (
      await this.env.DB.prepare(
        "SELECT value FROM platform_settings WHERE key='inbound_reconcile_cursor'",
      ).first<{ value: string }>()
    )?.value;
    const page = await bucket.list({
      prefix: PREFIX,
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    for (const item of page.objects) {
      const object = await bucket.head(item.key);
      const meta = object?.customMetadata;
      if (!meta?.to || !meta.createdAt) continue;
      const id = item.key.slice(PREFIX.length);
      const row = await this.env.DB.prepare("SELECT state FROM delivery_jobs WHERE id=?")
        .bind(id)
        .first<{ state: string }>();
      if (row?.state === "completed") {
        await bucket.delete(item.key);
        continue;
      }
      const expired = Date.now() - Date.parse(meta.createdAt) > RETENTION;
      let serviceId: string | undefined;
      if (!row) {
        try {
          serviceId = await this.service(meta.projectSlug ?? "");
        } catch (error) {
          if (!(error instanceof DeliveryError)) throw error;
          // A removed project must neither block other originals nor keep its
          // own raw mail forever. Expired records use the default service.
          if (!expired) {
            console.log(JSON.stringify({ event: "mail.orphan_project_unavailable" }));
            continue;
          }
          serviceId = await this.service("");
        }
      }
      if (!row && serviceId)
        await this.jobs
          .statement(id, serviceId, "inbound_email", {
            key: item.key,
            to: meta.to,
            projectSlug: meta.projectSlug ?? "",
          })
          .run();
      if (expired) {
        await this.env.DB.prepare(
          "UPDATE delivery_jobs SET state='failed',last_error='MAIL_EXPIRED',payload='{}',lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=? AND state<>'completed'",
        )
          .bind(new Date().toISOString(), id)
          .run();
        await bucket.delete(item.key);
      }
    }
    // Written only when it moves: every tick would otherwise be a D1 write.
    const next = page.truncated ? page.cursor : "";
    if (next !== (cursor ?? ""))
      await this.env.DB.prepare(
        "INSERT INTO platform_settings(key,value) VALUES('inbound_reconcile_cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
        .bind(next)
        .run();
  }
}
