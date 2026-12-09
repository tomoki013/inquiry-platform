import {
  type ExternalMailImportSummary,
  type ExternalMailReviewActor,
  externalMailManualInput,
  externalMailOperators,
  externalMailReviewInput,
  fail,
  type IngestInboundEmailResult,
  newId,
  nowIso,
  ok,
  SUPPORT_BODY_LIMIT,
} from "@inquiry-platform/core";
import type { ParsedInboundEmail } from "@inquiry-platform/mail-parser";
import { verifyForwardedSender } from "@inquiry-platform/mail-parser/forward-auth";
import {
  type OriginalMail,
  parseEmlImport,
  parseForwardedImport,
  rfcMessageId,
} from "@inquiry-platform/mail-parser/import";
import { MAX_INBOUND_BYTES } from "@inquiry-platform/mail-parser/journal";
import { UnconfiguredMailProvider } from "@inquiry-platform/notification/mail";
import { z } from "zod";
import { AuditRepository } from "../db/audit";
import { FileStore } from "../db/files";
import { SupportRepository } from "../db/support";
import type { AdminCoreEnv } from "../env";
import { privateCipher, privateText } from "../privacy/crypto";
import { privateBucket } from "../privacy/files";
import { projectMailResolver } from "../project-mail";
import type { ProjectRegistry } from "../storage/database";
import { mailEvent } from "./external-mail-events";
import { attachmentAllowed } from "./external-mail-files";
import { notFound, validationFailure } from "./failures";
import { sha256Hex } from "./identity";
import type { Scope } from "./scope";
import { findInboundReplyThread } from "./ticket-threading";

export type DirectOperatorMailResult =
  | { kind: "held" }
  | { kind: "stored"; value: IngestInboundEmailResult };

type Source = ExternalMailImportSummary["source"];
type Row = {
  project_id: string;
  id: string;
  source: Source;
  state: ExternalMailImportSummary["state"];
  actor_id: string;
  digest: string;
  original_digest: string | null;
  created_at: string;
  expires_at: string;
  content_deleted_at: string | null;
  thread_id: string | null;
  message_id: string | null;
  body_redacted_at: string | null;
  owns_thread: number;
};
type Manual = z.infer<typeof externalMailManualInput>;
type Original = { candidates: OriginalMail[]; forwardedBy?: string; manual?: Manual };
type Review = z.infer<typeof externalMailReviewInput>;
const encoder = new TextEncoder();

const DAY = 86_400_000;
const rawKey = (project: string, id: string, digest: string) =>
  `projects/${project}/support/mail-imports/${id}/${digest}`;
const importedFiles = (project: string, thread: string, message: string) =>
  `projects/${project}/support/${thread}/${message}`;
const mailId = z.string().regex(/^[a-z0-9-]{26,80}$/i);

function summary(row: Row): ExternalMailImportSummary {
  return {
    id: row.id,
    source: row.source,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    threadId: row.thread_id ?? undefined,
    messageId: row.message_id ?? undefined,
  };
}

async function decode(source: Source, bytes: Uint8Array): Promise<Original> {
  if (source === "forwarded") {
    const forwarded = await parseForwardedImport(bytes);
    return { candidates: forwarded.candidates, forwardedBy: forwarded.forwardedBy?.address };
  }
  if (source === "eml" || source === "direct") return { candidates: [await parseEmlImport(bytes)] };
  const manual = externalMailManualInput.parse(JSON.parse(new TextDecoder().decode(bytes)));
  return {
    manual,
    candidates: [
      {
        from: { address: manual.from, name: manual.name },
        replyTo: [],
        to: manual.inbox ? [{ address: manual.inbox }] : [],
        cc: [],
        subject: manual.subject,
        bodyText: manual.bodyText,
        references: [],
        automated: false,
        attachments: (manual.attachments ?? []).map((part) => ({
          filename: part.filename,
          contentType: part.contentType,
          bytes: Uint8Array.from(atob(part.content), (character) => character.charCodeAt(0)),
        })),
      },
    ],
  };
}

export class ExternalMailImports {
  private readonly operators;
  private readonly cipher;
  private readonly bucket;
  private readonly resolveMail;

  constructor(
    private readonly env: AdminCoreEnv,
    private readonly registry: ProjectRegistry,
  ) {
    const operators = externalMailOperators.safeParse(env.EXTERNAL_MAIL_OPERATORS ?? {});
    this.operators = operators.success ? operators.data : {};
    this.cipher = privateCipher(env);
    this.bucket =
      env.PRIVATE_FILES && this.cipher ? privateBucket(env.PRIVATE_FILES, this.cipher) : undefined;
    this.resolveMail = projectMailResolver(
      env.PROJECT_MAIL_PROVIDERS,
      env,
      new UnconfiguredMailProvider(),
    );
  }

  private async enabled(project: string) {
    return (
      !!this.bucket &&
      (await this.registry.entries()).some(
        (entry) => entry.project_id === project && entry.state === "active",
      )
    );
  }

  async authorized(project: string, scope: Scope, actor: ExternalMailReviewActor) {
    return scope.has(project) && this.allowed(project, actor.id) && (await this.enabled(project));
  }

  private allowed(project: string, operator: string) {
    return (
      Object.hasOwn(this.operators, project) && this.operators[project]?.includes(operator) === true
    );
  }

  private row(project: string, id: string) {
    return this.env.DB.prepare("SELECT * FROM external_mail_imports WHERE project_id=? AND id=?")
      .bind(project, id)
      .first<Row>();
  }

  async list(project: string, scope: Scope, actor: ExternalMailReviewActor) {
    if (!(await this.authorized(project, scope, actor))) return notFound("Project");
    const rows = await this.env.DB.prepare(
      `SELECT * FROM external_mail_imports
       WHERE project_id=? AND (state='pending' OR (state='quarantined' AND ?=1))
         AND content_deleted_at IS NULL AND expires_at>?
       ORDER BY created_at DESC,id DESC LIMIT 100`,
    )
      .bind(project, actor.canQuarantine ? 1 : 0, nowIso())
      .all<Row>();
    return ok(rows.results.map(summary));
  }

  async detail(project: string, id: string, scope: Scope, actor: ExternalMailReviewActor) {
    if (!mailId.safeParse(id).success || !(await this.authorized(project, scope, actor)))
      return notFound("メール取り込み");
    const row = await this.row(project, id);
    if (!row || row.state === "discarded" || (row.state === "quarantined" && !actor.canQuarantine))
      return notFound("メール取り込み");
    const original = row.state === "quarantined" ? null : await this.read(row);
    return ok({
      ...summary(row),
      contentAvailable: original !== null,
      forwardedBy: original?.forwardedBy,
      receivedAt: original?.manual?.receivedAt,
      inbox: original?.manual?.inbox,
      organization: original?.manual?.organization,
      candidates:
        original?.candidates.map(({ attachments, ...message }) => ({
          ...message,
          attachments: attachments.map((part, index) => ({
            index,
            filename: part.filename?.replace(/\p{Cc}/gu, " ").slice(0, 150),
            contentType: part.contentType,
            size: part.bytes.byteLength,
            allowed: attachmentAllowed(part),
          })),
        })) ?? [],
    });
  }

  async manual(project: string, input: unknown, scope: Scope, actor: ExternalMailReviewActor) {
    if (!actor.canReview || !(await this.authorized(project, scope, actor)))
      return notFound("Project");
    const parsed = externalMailManualInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    return this.stage(
      project,
      parsed.data.idempotencyKey,
      "manual",
      "pending",
      encoder.encode(JSON.stringify(parsed.data)),
      actor.id,
    );
  }

  async upload(
    project: string,
    id: string,
    bytes: Uint8Array,
    scope: Scope,
    actor: ExternalMailReviewActor,
  ) {
    if (!actor.canReview || !(await this.authorized(project, scope, actor)))
      return notFound("Project");
    if (!z.uuid().safeParse(id).success)
      return fail("VALIDATION_ERROR", "アップロード ID が無効です。");
    return this.stage(project, id, "eml", "pending", bytes, actor.id);
  }

  async reviewDirectMail(projectSlug: string, bytes: Uint8Array) {
    const project = await this.env.DB.prepare(
      "SELECT id FROM apps WHERE slug=? AND archived_at IS NULL",
    )
      .bind(projectSlug)
      .first<{ id: string }>();
    if (!project || !Object.hasOwn(this.operators, project.id) || !(await this.enabled(project.id)))
      return notFound("Project");
    return this.stage(
      project.id,
      `direct-${await sha256Hex(bytes)}`,
      "direct",
      "pending",
      bytes,
      "mail-ingress",
    );
  }

  /**
   * File a verified operator's own external-mail copy before the ordinary
   * inquiry path rejects it as a self-sent message. Uncertain copies are held
   * for review and never enter the receipt or new-inquiry notification path.
   */
  async ingestDirectOperatorCopy(
    projectSlug: string,
    bytes: Uint8Array,
    parsed: ParsedInboundEmail,
    envelopeTo: string,
  ): Promise<DirectOperatorMailResult | undefined> {
    const project = await this.env.DB.prepare(
      "SELECT id FROM apps WHERE slug=? AND archived_at IS NULL",
    )
      .bind(projectSlug)
      .first<{ id: string }>();
    if (!project || !Object.hasOwn(this.operators, project.id) || !(await this.enabled(project.id)))
      return;

    const route = this.resolveMail(project.id);
    const sender = parsed.from.trim().toLowerCase();
    const allowedSenders = (route.senderAddresses ?? []).map((address) => address.toLowerCase());
    if (!allowedSenders.includes(sender)) return;
    const systemAddresses = [
      this.env.SUPPORT_EMAIL,
      this.env.NOREPLY_EMAIL,
      this.env.REPORT_EMAIL,
      route.supportEmail,
    ].flatMap((address) => (address ? [address.toLowerCase()] : []));
    if (systemAddresses.includes(sender)) return { kind: "held" };

    const verified = this.authenticatedOperator(project.id, bytes, sender);
    const importId = await this.directImportId(project.id, parsed.messageId, bytes);
    if (!verified) {
      const saved = await this.stage(
        project.id,
        importId,
        "direct",
        "quarantined",
        bytes,
        "mail-ingress",
      );
      if (!saved.ok) throw new Error("DIRECT_MAIL_QUARANTINE_FAILED");
      return { kind: "held" };
    }

    const messageId = rfcMessageId(parsed.messageId);
    const inReplyTo = rfcMessageId(parsed.inReplyTo);
    const references = parsed.references.flatMap((value) => rfcMessageId(value) ?? []);
    const original: OriginalMail = {
      from: { address: sender, ...(parsed.fromName ? { name: parsed.fromName } : {}) },
      replyTo: [],
      to: parsed.toAddresses.map((address) => ({ address })),
      cc: parsed.ccAddresses.map((address) => ({ address })),
      subject: parsed.subject,
      sentAt: parsed.sentAt,
      bodyText: parsed.bodyText,
      messageId,
      inReplyTo,
      references,
      automated: parsed.automated,
      attachments: parsed.attachments,
    };
    const hold = async (state: "pending" | "quarantined" = "pending") => {
      const saved = await this.stage(project.id, importId, "direct", state, bytes, "mail-ingress");
      if (!saved.ok) throw new Error("DIRECT_MAIL_REVIEW_FAILED");
      return { kind: "held" } as const;
    };
    if (
      parsed.automated ||
      !messageId ||
      parsed.bodyText.length > SUPPORT_BODY_LIMIT ||
      parsed.toAddresses.length + parsed.ccAddresses.length === 0
    )
      return hold("quarantined");

    const digest = await this.originalDigest(project.id, original);
    if (!digest) return hold("quarantined");
    const priorImport = await this.row(project.id, importId);
    if (priorImport) {
      if (
        priorImport.state === "approved" &&
        priorImport.original_digest === digest &&
        priorImport.thread_id &&
        priorImport.message_id
      )
        return {
          kind: "stored",
          value: {
            threadId: priorImport.thread_id,
            messageId: priorImport.message_id,
            duplicate: true,
            newThread: priorImport.owns_thread === 1,
          },
        };
      return { kind: "held" };
    }
    const duplicate = await this.byOriginal(project.id, digest);
    if (duplicate) {
      if (duplicate.state === "approved" && duplicate.thread_id && duplicate.message_id)
        return {
          kind: "stored",
          value: {
            threadId: duplicate.thread_id,
            messageId: duplicate.message_id,
            duplicate: true,
            newThread: duplicate.owns_thread === 1,
          },
        };
      return { kind: "held" };
    }

    const db = await this.registry.forProject(project.id);
    const support = new SupportRepository(db);
    const seen = await support.messageExists(messageId);
    if (seen)
      return {
        kind: "stored",
        value: { threadId: seen.thread_id, messageId: seen.id, duplicate: true, newThread: false },
      };

    const recipients = this.externalRecipients(project.id, original, envelopeTo);
    if (!recipients.length) return hold("pending");
    const hasReferences = !!inReplyTo || references.length > 0;
    let threadId: string | undefined;
    if (hasReferences) {
      const matches = await Promise.all(
        recipients.map((recipient) =>
          support.matchInboundHeaders(inReplyTo, references, recipient, project.id, true),
        ),
      );
      const ids = new Set(matches.flatMap((match) => (match.threadId ? [match.threadId] : [])));
      if (matches.some((match) => match.ambiguous) || ids.size > 1 || ids.size === 0)
        return hold("pending");
      threadId = [...ids][0];
    } else {
      threadId =
        (await findInboundReplyThread(db, {
          from: recipients[0] ?? "",
          subject: parsed.subject,
          bodyText: parsed.bodyText,
          appId: project.id,
        })) ?? undefined;
    }
    const existingThread = threadId ? await support.findThread(threadId) : null;
    if (
      threadId &&
      (!existingThread || existingThread.app_id !== project.id || existingThread.report_id)
    )
      return hold("pending");
    const newThread = !existingThread;
    const at = parsed.sentAt ?? nowIso();
    const stableThreadId = existingThread?.id ?? importId;
    const stableMessageId = importId;
    const rawDigest = await sha256Hex(bytes);
    const key = rawKey(project.id, importId, rawDigest);
    const expires = new Date(Date.now() + 30 * DAY).toISOString();
    await this.bucket!.put(key, bytes, { customMetadata: { createdAt: nowIso() } });
    try {
      await db.batch([
        db
          .prepare(
            `INSERT INTO external_mail_imports
             (project_id,id,source,state,actor_id,digest,original_digest,created_at,expires_at,
              approved_at,reviewed_by,thread_id,message_id,references_json,owns_thread)
             VALUES(?,?,'direct','approved','mail-ingress',?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(project_id,id) DO UPDATE SET
               state=CASE WHEN external_mail_imports.state IN ('pending','approved')
                 AND external_mail_imports.original_digest=excluded.original_digest
                 THEN 'approved' ELSE NULL END,
               approved_at=excluded.approved_at,reviewed_by=excluded.reviewed_by,
               thread_id=excluded.thread_id,message_id=excluded.message_id,
               references_json=excluded.references_json,owns_thread=excluded.owns_thread`,
          )
          .bind(
            project.id,
            importId,
            rawDigest,
            digest,
            nowIso(),
            expires,
            nowIso(),
            "mail-ingress",
            stableThreadId,
            stableMessageId,
            privateText(db, JSON.stringify([...(inReplyTo ? [inReplyTo] : []), ...references])),
            newThread ? 1 : 0,
          ),
        ...(newThread
          ? [
              support.insertThreadStatement(
                {
                  id: stableThreadId,
                  appId: project.id,
                  source: "internal",
                  requesterEmail: recipients[0],
                  subject: parsed.subject.trim() || "(件名なし)",
                  at,
                },
                true,
              ),
            ]
          : []),
        support.insertMessageStatement(
          {
            id: stableMessageId,
            threadId: stableThreadId,
            direction: "outbound",
            providerMessageId: messageId,
            inReplyTo,
            sender,
            recipient: recipients.join(", "),
            toAddresses: parsed.toAddresses,
            ccAddresses: parsed.ccAddresses,
            bodyText: parsed.bodyText,
            at,
          },
          true,
        ),
        ...support.mailSubjectStatements(stableMessageId, stableThreadId, parsed.subject, {
          conversation: parsed.subject.trim() || "(件名なし)",
        }),
        support.touchThreadStatement(stableThreadId, "outbound", at),
        ...(newThread ? [support.statusStatement(stableThreadId, "pending_user")] : []),
        ...(newThread
          ? [
              db
                .prepare(
                  "UPDATE tickets SET category_id='external-outbound',status='WAITING_CUSTOMER',revision=revision+1 WHERE id=? AND EXISTS(SELECT 1 FROM ticket_categories WHERE id='external-outbound' AND is_active=1)",
                )
                .bind(stableThreadId),
            ]
          : []),
        new AuditRepository(db).statement({
          actor: { type: "email", id: "mail-ingress" },
          action: "mail_outbound.cc_copy_received",
          targetType: "support_thread",
          targetId: stableThreadId,
          metadata: { newThread, length: parsed.bodyText.length },
        }),
      ]);
      const saved = await this.row(project.id, importId);
      if (saved?.digest !== rawDigest) await this.bucket!.delete(key);
      if (saved?.state !== "approved" || !saved.thread_id || !saved.message_id)
        throw new Error("DIRECT_MAIL_COMMIT_UNAVAILABLE");
      return {
        kind: "stored",
        value: {
          threadId: saved.thread_id,
          messageId: saved.message_id,
          duplicate: saved.digest !== rawDigest,
          newThread: saved.owns_thread === 1,
        },
      };
    } catch (error) {
      const saved = await this.row(project.id, importId);
      if (saved?.state === "approved" && saved.thread_id && saved.message_id) {
        if (saved.digest !== rawDigest) await this.bucket!.delete(key);
        return {
          kind: "stored",
          value: {
            threadId: saved.thread_id,
            messageId: saved.message_id,
            duplicate: true,
            newThread: saved.owns_thread === 1,
          },
        };
      }
      await this.bucket!.delete(key);
      throw error;
    }
  }

  async receive(projectSlug: string, bytes: Uint8Array, operator: string, quarantine: boolean) {
    const project = await this.env.DB.prepare(
      "SELECT id FROM apps WHERE slug=? AND archived_at IS NULL",
    )
      .bind(projectSlug)
      .first<{ id: string }>();
    if (!project || !this.allowed(project.id, operator) || !(await this.enabled(project.id)))
      return notFound("Project");
    const hour = Math.floor(Date.now() / 3_600_000);
    const rate = await this.env.DB.prepare(
      `INSERT INTO external_mail_rate(project_id,operator_id,hour,count) VALUES(?,?,?,1)
       ON CONFLICT(project_id,operator_id,hour)
       DO UPDATE SET count=external_mail_rate.count+1 WHERE external_mail_rate.count<15`,
    )
      .bind(project.id, operator, hour)
      .run();
    if (rate.meta.changes !== 1) return fail("FORBIDDEN", "取り込み上限に達しました。");
    const id = `fwd-${await sha256Hex(bytes)}`;
    return this.stage(
      project.id,
      id,
      "forwarded",
      quarantine ? "quarantined" : "pending",
      bytes,
      operator,
    );
  }

  private async stage(
    project: string,
    id: string,
    source: Source,
    state: "pending" | "quarantined",
    bytes: Uint8Array,
    actor: string,
  ) {
    if (!this.bucket || !this.cipher) return fail("STORAGE_ERROR", "保存先を利用できません。");
    if (!bytes.length || bytes.length > MAX_INBOUND_BYTES)
      return fail("VALIDATION_ERROR", "メールサイズが上限を超えています。");
    const digest = await sha256Hex(bytes);
    const existing = await this.row(project, id);
    if (existing)
      return existing.digest === digest && existing.source === source
        ? ok(summary(existing))
        : fail("CONFLICT", "取り込み ID が重複しています。");
    let originalDigest: string | undefined;
    if (state === "pending") {
      let original: Original;
      try {
        original = await decode(source, bytes);
      } catch {
        if (source !== "forwarded") return fail("VALIDATION_ERROR", "メールを解析できません。");
        original = { candidates: [] };
        state = "quarantined";
      }
      if (original.candidates.some((item) => item.bodyText.length > SUPPORT_BODY_LIMIT))
        return fail("VALIDATION_ERROR", "メール本文が長すぎます。");
      if (original.candidates.length === 1) {
        const item = original.candidates[0];
        if (item) originalDigest = await this.originalDigest(project, item);
      }
    }
    if (originalDigest) {
      const duplicate = await this.byOriginal(project, originalDigest);
      if (duplicate) return ok(summary(duplicate));
    }
    const created = nowIso();
    const expires = new Date(Date.now() + (state === "quarantined" ? 7 : 30) * DAY).toISOString();
    await this.bucket.put(rawKey(project, id, digest), bytes, {
      customMetadata: { createdAt: created },
    });
    try {
      await this.env.DB.batch([
        this.env.DB.prepare(
          `INSERT INTO external_mail_imports
           (project_id,id,source,state,actor_id,digest,original_digest,created_at,expires_at)
           VALUES(?,?,?,?,?,?,?,?,?)`,
        ).bind(project, id, source, state, actor, digest, originalDigest ?? null, created, expires),
        this.env.DB.prepare(
          "INSERT OR IGNORE INTO external_mail_events(id,project_id,kind,created_at) VALUES(?,?,?,?)",
        ).bind(`${project}:review_required:${id}`, project, "review_required", created),
        new AuditRepository(this.env.DB).statement({
          actor: {
            type: source === "forwarded" || source === "direct" ? "email" : "admin",
            id: actor,
          },
          action: `mail_import.${state}`,
          targetType: "app",
          targetId: project,
          metadata: { importId: id, source },
        }),
      ]);
    } catch (error) {
      const concurrent = await this.row(project, id);
      const duplicate = originalDigest ? await this.byOriginal(project, originalDigest) : null;
      if (concurrent?.digest !== digest) await this.bucket.delete(rawKey(project, id, digest));
      if (concurrent?.digest === digest && concurrent.source === source)
        return ok(summary(concurrent));
      if (duplicate) return ok(summary(duplicate));
      if (concurrent) return fail("CONFLICT", "取り込み ID が重複しています。");
      throw error;
    }
    return ok({
      id,
      source,
      state,
      createdAt: created,
      expiresAt: expires,
    } satisfies ExternalMailImportSummary);
  }

  private byOriginal(project: string, digest: string) {
    return this.env.DB.prepare(
      "SELECT * FROM external_mail_imports WHERE project_id=? AND original_digest=? AND state IN ('pending','approved')",
    )
      .bind(project, digest)
      .first<Row>();
  }

  private async originalDigest(project: string, item: OriginalMail) {
    if (!this.cipher || !item.from || (!item.messageId && !item.sentAt)) return undefined;
    const attachmentHashes = await Promise.all(
      item.attachments.map((part) => sha256Hex(part.bytes)),
    );
    return this.cipher.index(
      JSON.stringify([
        "mail-original",
        project,
        item.from.address.toLowerCase(),
        item.messageId,
        item.sentAt,
        item.subject,
        item.bodyText,
        attachmentHashes,
      ]),
    );
  }

  private async directImportId(project: string, messageId: string | undefined, bytes: Uint8Array) {
    const identity = rfcMessageId(messageId) ?? (await sha256Hex(bytes));
    return `direct-${await sha256Hex(new TextEncoder().encode(`${project}\0${identity}`))}`;
  }

  private externalRecipients(project: string, original: OriginalMail, envelopeTo: string) {
    const route = this.resolveMail(project);
    const excluded = new Set(
      [
        envelopeTo,
        this.env.SUPPORT_EMAIL,
        this.env.NOREPLY_EMAIL,
        this.env.REPORT_EMAIL,
        route.supportEmail,
        ...(route.senderAddresses ?? []),
      ]
        .filter(Boolean)
        .map((address) => address!.trim().toLowerCase()),
    );
    const ownDomains = new Set((route.senderDomains ?? []).map((domain) => domain.toLowerCase()));
    return [
      ...new Set(
        [...original.to, ...original.cc]
          .map((recipient) => recipient.address.trim().toLowerCase())
          .filter(
            (address) =>
              address && !excluded.has(address) && !ownDomains.has(address.split("@")[1] ?? ""),
          ),
      ),
    ].slice(0, 50);
  }

  private async read(row: Row) {
    const bytes = await this.readBytes(row);
    return bytes ? decode(row.source, bytes) : null;
  }

  private async readBytes(row: Row) {
    if (!this.bucket || row.content_deleted_at || row.expires_at <= nowIso()) return null;
    const object = await this.bucket.get(rawKey(row.project_id, row.id, row.digest));
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }

  private authenticatedOperator(project: string, bytes: Uint8Array | null, address: string) {
    if (!bytes) return false;
    const normalized = address.trim().toLowerCase();
    const allowed = (this.resolveMail(project).senderAddresses ?? []).some(
      (candidate) => candidate.toLowerCase() === normalized,
    );
    return allowed && verifyForwardedSender(bytes, normalized).decision === "authenticated";
  }

  async approve(
    project: string,
    id: string,
    input: unknown,
    scope: Scope,
    actor: ExternalMailReviewActor,
  ) {
    if (
      !actor.canReview ||
      !mailId.safeParse(id).success ||
      !(await this.authorized(project, scope, actor))
    )
      return notFound("メール取り込み");
    const parsed = externalMailReviewInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const row = await this.row(project, id);
    if (!row || (row.state === "quarantined" && !actor.canQuarantine))
      return notFound("メール取り込み");
    if (row.state === "approved") return ok(summary(row));
    const original = row.state === "pending" ? await this.read(row) : null;
    const message = original?.candidates[parsed.data.candidate];
    if (!original || !message) return fail("CONFLICT", "承認できるメール原本がありません。");
    const direction =
      row.source === "direct" &&
      message.from &&
      this.authenticatedOperator(project, await this.readBytes(row), message.from.address)
        ? "outbound"
        : "inbound";
    if (
      direction === "outbound" &&
      !this.externalRecipients(project, message, "").includes(parsed.data.replyTo.toLowerCase())
    )
      return fail("VALIDATION_ERROR", "運営者自身や基盤アドレスには取り込めません。");
    const forbidden = [original.forwardedBy, original.manual?.inbox].flatMap((entry) =>
      entry ? [entry.toLowerCase()] : [],
    );
    if (forbidden.includes(parsed.data.replyTo.toLowerCase()))
      return fail("VALIDATION_ERROR", "取り込み元アドレスには返信できません。");
    return this.commitReview(row, original, message, parsed.data, actor.id, direction);
  }

  private async commitReview(
    row: Row,
    original: Original,
    message: OriginalMail,
    input: Review,
    actor: string,
    direction: "inbound" | "outbound" = "inbound",
  ) {
    const project = row.project_id;
    const db = await this.registry.forProject(project);
    const support = new SupportRepository(db);
    const requested = input.threadId ? await support.findThread(input.threadId) : null;
    if (input.threadId && (!requested || requested.report_id || requested.app_id !== project))
      return notFound("会話");
    if (requested && requested.requester_email.toLowerCase() !== input.replyTo.toLowerCase())
      return fail("CONFLICT", "既存会話の宛先と確認済みの返信先が一致しません。");
    const categoryId = direction === "outbound" ? "external-outbound" : input.categoryId;
    const category = categoryId
      ? await db
          .prepare("SELECT id FROM ticket_categories WHERE id=? AND type='INQUIRY' AND is_active=1")
          .bind(categoryId)
          .first()
      : null;
    if (input.categoryId && !category) return notFound("分類");
    if (message.messageId && (await support.messageExists(message.messageId)))
      return fail("CONFLICT", "同じ Message-ID のメールがすでにあります。");

    const threadId = requested?.id ?? newId();
    const messageId = newId();
    const at = nowIso();
    const subject = input.subject || "(件名なし)";
    const digest = await this.originalDigest(project, message);
    const attachments = [...new Set(input.attachments)].map((index) => message.attachments[index]);
    if (
      attachments.some((part) => !part || !attachmentAllowed(part)) ||
      attachments.reduce((size, part) => size + (part?.bytes.byteLength ?? 0), 0) > 8 * 1024 * 1024
    )
      return fail("VALIDATION_ERROR", "選択した添付ファイルを取り込めません。");

    const writes: D1PreparedStatement[] = [];
    const keys: string[] = [];
    if (!this.bucket) return fail("STORAGE_ERROR", "保存先を利用できません。");
    try {
      const files = new FileStore(this.bucket);
      for (const part of attachments) {
        if (!part) continue;
        const id = newId();
        const key = `${importedFiles(project, threadId, messageId)}/${id}`;
        const stored = await files.put(key, part.bytes, part.contentType);
        keys.push(key);
        writes.push(
          support.attachmentStatement({
            id,
            messageId,
            r2Key: key,
            contentType: part.contentType,
            originalFilename: part.filename?.slice(0, 150),
            byteSize: stored.byteSize,
            sha256: stored.sha256,
          }),
        );
      }
      await db.batch([
        // The NOT NULL state makes a stale transition abort the entire D1 batch.
        db
          .prepare(
            `UPDATE external_mail_imports SET state=CASE WHEN state='pending' AND expires_at>? THEN 'approved' ELSE NULL END,
             thread_id=?,message_id=?,reviewed_by=?,approved_at=?,original_digest=?,references_json=?,owns_thread=?
           WHERE project_id=? AND id=?`,
          )
          .bind(
            at,
            threadId,
            messageId,
            actor,
            at,
            digest ?? null,
            privateText(db, JSON.stringify(message.references)),
            requested ? 0 : 1,
            project,
            row.id,
          ),
        ...(!requested
          ? [
              support.insertThreadStatement({
                id: threadId,
                appId: project,
                source: "internal",
                requesterEmail: input.replyTo,
                requesterName: input.senderName ?? message.from?.name,
                subject,
                at,
              }),
            ]
          : []),
        support.insertMessageStatement({
          id: messageId,
          threadId,
          direction,
          providerMessageId: message.messageId,
          inReplyTo: message.inReplyTo,
          sender: message.from?.address,
          recipient:
            direction === "outbound"
              ? this.externalRecipients(project, message, "").join(", ")
              : undefined,
          toAddresses: message.to.map(({ address }) => address),
          ccAddresses: message.cc.map(({ address }) => address),
          bodyText: message.bodyText,
          at,
        }),
        ...support.mailSubjectStatements(messageId, threadId, subject, { conversation: subject }),
        support.touchThreadStatement(threadId, direction, at),
        ...(original.manual?.note
          ? [
              support.insertMessageStatement({
                id: newId(),
                threadId,
                direction: "internal_note",
                bodyText: original.manual.note,
                at,
              }),
            ]
          : []),
        ...(category
          ? [
              db
                .prepare(
                  `UPDATE tickets SET category_id=?,revision=revision+1 WHERE id=(
           SELECT ticket_id FROM ticket_sources WHERE source_type='support' AND source_id=?)`,
                )
                .bind(categoryId, threadId),
            ]
          : []),
        ...writes,
        ...(direction === "inbound" ? [mailEvent(db, project, "imported", row.id, threadId)] : []),
        new AuditRepository(db).statement({
          actor: { type: "admin", id: actor },
          action: "mail_import.approved",
          targetType: "support_thread",
          targetId: threadId,
          metadata: { importId: row.id, messageId, source: row.source, direction },
        }),
      ]);
      return ok(summary({ ...row, state: "approved", thread_id: threadId, message_id: messageId }));
    } catch (error) {
      // If D1 acknowledged a commit before the response was lost, leave its objects in place.
      const saved = await this.row(project, row.id);
      if (keys.length && saved?.message_id !== messageId) await this.bucket.delete(keys);
      if (saved?.state === "approved") return ok(summary(saved));
      if (
        saved?.state === "discarded" ||
        (digest && (await this.byOriginal(project, digest))?.id !== row.id)
      )
        return fail("CONFLICT", "メールはすでに処理されています。");
      throw error;
    }
  }

  async relink(
    project: string,
    id: string,
    threadId: string,
    scope: Scope,
    actor: ExternalMailReviewActor,
  ) {
    if (
      !actor.canReview ||
      !mailId.safeParse(id).success ||
      !mailId.safeParse(threadId).success ||
      !(await this.authorized(project, scope, actor))
    )
      return notFound("メール取り込み");
    const row = await this.row(project, id);
    if (row?.state !== "approved" || !row.thread_id || !row.message_id || row.body_redacted_at)
      return notFound("メール取り込み");
    if (threadId === row.thread_id) return ok(summary(row));
    const db = await this.registry.forProject(project);
    const support = new SupportRepository(db);
    const [current, target] = await Promise.all([
      support.findThread(row.thread_id),
      support.findThread(threadId),
    ]);
    if (!current || !target || target.app_id !== project || target.report_id)
      return notFound("会話");
    if (
      !target.requester_email ||
      target.requester_email.toLowerCase() !== current.requester_email.toLowerCase()
    )
      return fail("CONFLICT", "確認済みの返信先が同じ会話を指定してください。");
    const at = nowIso();
    try {
      await db.batch([
        db
          .prepare(
            `UPDATE external_mail_imports SET thread_id=?,reviewed_by=?,
             owns_thread=CASE WHEN thread_id=? AND state='approved' AND body_redacted_at IS NULL THEN 0 ELSE NULL END
           WHERE project_id=? AND id=?`,
          )
          .bind(threadId, actor.id, row.thread_id, project, id),
        db
          .prepare("UPDATE support_messages SET thread_id=? WHERE id=? AND thread_id=?")
          .bind(threadId, row.message_id, row.thread_id),
        db
          .prepare(
            `UPDATE ticket_messages SET ticket_id=(SELECT ticket_id FROM ticket_sources WHERE source_type='support' AND source_id=?)
           WHERE legacy_message_id=?`,
          )
          .bind(threadId, row.message_id),
        support.touchThreadStatement(threadId, "inbound", at),
        new AuditRepository(db).statement({
          actor: { type: "admin", id: actor.id },
          action: "mail_import.relinked",
          targetType: "support_thread",
          targetId: threadId,
          metadata: { originalThreadId: row.thread_id, importId: id },
        }),
      ]);
    } catch (error) {
      const updated = await this.row(project, id);
      if (updated?.thread_id !== row.thread_id)
        return fail("CONFLICT", "メールの紐づけが更新されています。");
      throw error;
    }
    return ok(summary({ ...row, thread_id: threadId }));
  }

  async discard(project: string, id: string, scope: Scope, actor: ExternalMailReviewActor) {
    if (
      !actor.canReview ||
      !mailId.safeParse(id).success ||
      !(await this.authorized(project, scope, actor))
    )
      return notFound("メール取り込み");
    const row = await this.row(project, id);
    if (!row || (row.state === "quarantined" && !actor.canQuarantine))
      return notFound("メール取り込み");
    const updated = await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE external_mail_imports SET state='discarded',expires_at=?,reviewed_by=? WHERE project_id=? AND id=? AND state IN ('pending','quarantined')",
      ).bind(nowIso(), actor.id, project, id),
      new AuditRepository(this.env.DB).statement(
        {
          actor: { type: "admin", id: actor.id },
          action: "mail_import.discarded",
          targetType: "app",
          targetId: project,
          metadata: { importId: id },
        },
        true,
      ),
    ]);
    return updated[0]?.meta.changes === 1
      ? ok(null)
      : fail("CONFLICT", "メールはすでに処理されています。");
  }

  async expire() {
    if (!this.bucket) return;
    const at = nowIso();
    const rows = await this.env.DB.prepare(
      "SELECT * FROM external_mail_imports WHERE content_deleted_at IS NULL AND expires_at<=? LIMIT 100",
    )
      .bind(at)
      .all<Row>();
    for (const row of rows.results) {
      await this.bucket.delete(rawKey(row.project_id, row.id, row.digest));
      await this.env.DB.prepare(
        "UPDATE external_mail_imports SET content_deleted_at=?,state=CASE WHEN state='pending' OR state='quarantined' THEN 'discarded' ELSE state END WHERE project_id=? AND id=? AND content_deleted_at IS NULL",
      )
        .bind(at, row.project_id, row.id)
        .run();
    }
    await this.env.DB.prepare("DELETE FROM external_mail_rate WHERE hour<?")
      .bind(Math.floor(Date.now() / 3_600_000) - 24)
      .run();
  }
}
