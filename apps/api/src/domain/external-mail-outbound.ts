import {
  externalMailDeliveryEvent,
  externalMailDraftInput,
  externalMailIdentities,
  externalMailOperators,
  fail,
  nowIso,
  ok,
} from "@inquiry-platform/core";
import { rfcMessageId } from "@inquiry-platform/mail-parser/import";
import { UnconfiguredMailProvider } from "@inquiry-platform/notification/mail";
import { z } from "zod";
import { AuditRepository } from "../db/audit";
import { SupportRepository } from "../db/support";
import type { AdminCoreEnv } from "../env";
import { privateCipher } from "../privacy/crypto";
import { privateBucket } from "../privacy/files";
import {
  isProjectSender,
  projectMailResolver,
  projectSenderDomains,
  projectSupportAddresses,
} from "../project-mail";
import type { ProjectRegistry } from "../storage/database";
import { mailEvent } from "./external-mail-events";
import { attachmentAllowed } from "./external-mail-files";
import { outboundRecipientsAllowed } from "./external-mail-recipients";
import { notFound, validationFailure } from "./failures";
import { withReceiptNumber } from "./reply-service";
import { Scope } from "./scope";

type Draft = z.infer<typeof externalMailDraftInput>;
type Identity = z.infer<typeof externalMailIdentities>[string][number];
type StoredAttachment = { filename: string; contentType: string; key: string };
type Payload = Omit<Draft, "attachments"> & {
  identity: Identity;
  files: StoredAttachment[];
  providerFingerprint: string;
  references?: string[];
  inReplyTo?: string;
};
type Row = {
  project_id: string;
  id: string;
  revision: number;
  thread_id: string;
  parent_id: string | null;
  actor_id: string;
  payload: string;
  state: "draft" | "queued" | "sent" | "delivered" | "failed" | "bounced";
  attempts: number;
  first_attempt_at: string | null;
  transport_id: string | null;
  last_error: string | null;
  updated_at: string;
};

const MAX_RETRY_AGE = 23 * 60 * 60 * 1000;
const byId = "project_id=? AND id=?";
const normalize = (address: string) => address.trim().toLowerCase();
const ids = (raw?: string) => z.uuid().safeParse(raw).success;
const unique = (emails: string[]) => [...new Set(emails.map(normalize))];

function view(row: Row) {
  return {
    id: row.id,
    threadId: row.thread_id,
    revision: row.revision,
    state: row.state,
    attempts: row.attempts,
    failureCode: row.last_error,
    updatedAt: row.updated_at,
    canRetry:
      row.state === "failed" &&
      !row.transport_id &&
      (!row.first_attempt_at || Date.now() - Date.parse(row.first_attempt_at) < MAX_RETRY_AGE),
  };
}

export class ExternalMailOutbound {
  private readonly identities;
  private readonly operators;
  private readonly cipher;
  private readonly bucket;
  private readonly delivery;

  constructor(
    private readonly env: AdminCoreEnv,
    private readonly registry: ProjectRegistry,
    fetcher?: typeof fetch,
  ) {
    const identities = externalMailIdentities.safeParse(env.EXTERNAL_MAIL_IDENTITIES ?? {});
    this.identities = identities.success ? identities.data : {};
    const operators = externalMailOperators.safeParse(env.EXTERNAL_MAIL_OPERATORS ?? {});
    this.operators = operators.success ? operators.data : {};
    this.cipher = privateCipher(env);
    this.bucket =
      env.PRIVATE_FILES && this.cipher ? privateBucket(env.PRIVATE_FILES, this.cipher) : undefined;
    this.delivery = projectMailResolver(
      env.PROJECT_MAIL_PROVIDERS,
      env,
      new UnconfiguredMailProvider(),
      fetcher,
    );
  }

  private allowed(project: string, scope: Scope, actor: string) {
    return (
      this.bucket &&
      scope.has(project) &&
      Object.hasOwn(this.operators, project) &&
      this.operators[project]?.includes(actor)
    );
  }

  private identitiesFor(project: string) {
    if (!Object.hasOwn(this.identities, project)) return [];
    const delivery = this.delivery(project);
    if (!delivery.mail.configured) return [];
    return (this.identities[project] ?? []).filter(
      (identity) =>
        normalize(delivery.supportEmail ?? "") === normalize(identity.address) ||
        isProjectSender(delivery, identity.address),
    );
  }

  /**
   * The identities with the Project's own sender settings applied: the display
   * name and signature saved from its console (`app_mail_settings`, the same ones
   * its replies use) replace the deployment's for the support address. A Project
   * with none saved keeps the deployment's.
   */
  private async sendersFor(project: string) {
    const identities = this.identitiesFor(project);
    if (!identities.length) return identities;
    const own = await this.env.DB.prepare(
      "SELECT from_name, signature_text FROM app_mail_settings WHERE app_id=?",
    )
      .bind(project)
      .first<{ from_name: string | null; signature_text: string | null }>();
    if (!own) return identities;
    const support = normalize(this.delivery(project).supportEmail ?? "");
    return identities.map((identity) =>
      normalize(identity.address) === support
        ? {
            ...identity,
            ...(own.from_name?.trim() ? { name: own.from_name.trim() } : {}),
            ...(own.signature_text?.trim() ? { signature: own.signature_text.trim() } : {}),
          }
        : identity,
    );
  }

  async listIdentities(project: string, scope: Scope, actor: string) {
    if (!this.allowed(project, scope, actor)) return notFound("Project");
    return ok(await this.sendersFor(project));
  }

  private row(project: string, id: string) {
    return this.env.DB.prepare(`SELECT * FROM external_mail_outbound WHERE ${byId}`)
      .bind(project, id)
      .first<Row>();
  }

  private async read(row: Row): Promise<Payload> {
    const object = await this.bucket?.get(row.payload);
    if (!object) throw new Error("PrivateMailSnapshotMissing");
    return object.json<Payload>();
  }

  private preview(payload: Payload) {
    const { files, providerFingerprint: _fingerprint, ...fields } = payload;
    return {
      ...fields,
      attachments: files.map(({ filename, contentType }) => ({ filename, contentType })),
    };
  }

  async list(project: string, scope: Scope, actor: string, threadId?: string) {
    if (!this.allowed(project, scope, actor)) return notFound("Project");
    const rows = await this.env.DB.prepare(
      `SELECT * FROM external_mail_outbound WHERE project_id=? AND (? IS NULL OR thread_id=?)
       AND (state<>'draft' OR actor_id=?) ORDER BY updated_at DESC LIMIT 50`,
    )
      .bind(project, threadId ?? null, threadId ?? null, actor)
      .all<Row>();
    return ok(
      await Promise.all(
        rows.results.map(async (row) => ({
          ...view(row),
          ...(row.actor_id === actor && row.state === "draft"
            ? { draft: this.preview(await this.read(row)) }
            : {}),
        })),
      ),
    );
  }

  private async fingerprint(project: string) {
    const routes = this.env.PROJECT_MAIL_PROVIDERS;
    if (!routes || typeof routes !== "object" || !Object.hasOwn(routes, project)) return undefined;
    const route = Reflect.get(routes, project) as { apiKeyBinding?: unknown } | undefined;
    if (typeof route?.apiKeyBinding !== "string" || !Object.hasOwn(this.env, route.apiKeyBinding))
      return undefined;
    const credential = Reflect.get(this.env, route.apiKeyBinding);
    return typeof credential === "string" && credential
      ? this.cipher?.index(`external-mail-provider:\0${project}\0${credential}`)
      : undefined;
  }

  async saveDraft(project: string, input: unknown, scope: Scope, actor: string) {
    if (!this.allowed(project, scope, actor) || !this.bucket) return notFound("Project");
    const parsed = externalMailDraftInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const draft = parsed.data;
    const identities = await this.sendersFor(project);
    const identity = identities.find((item) => normalize(item.address) === normalize(draft.from));
    if (!identity) return fail("FORBIDDEN", "選択した送信元を使用できません。");
    const route = this.delivery(project);
    const replyTo = normalize(
      draft.replyTo ?? route.supportEmail ?? identity.replyTo ?? identity.address,
    );
    if (
      !identities.some((item) => normalize(item.address) === replyTo) &&
      normalize(route.supportEmail ?? "") !== replyTo
    )
      return fail("FORBIDDEN", "選択した Reply-To を使用できません。");

    const to = unique(draft.to);
    const cc = unique(draft.cc).filter((address) => !to.includes(address));
    const bcc = unique(draft.bcc).filter(
      (address) => !to.includes(address) && !cc.includes(address),
    );
    const support = normalize(route.supportEmail ?? "");
    // Only the Project's support identity is safe to copy automatically.
    // Other verified operator addresses can have their copies journaled as new mail.
    if (
      to.length &&
      route.replyCcSupport &&
      support &&
      normalize(identity.address) === support &&
      !cc.includes(support)
    ) {
      if (cc.length >= 25) return fail("VALIDATION_ERROR", "Cc の宛先は25件までです。");
      cc.push(support);
    }
    if (
      !this.recipientsAllowed(project, identity.address, {
        to: draft.to,
        cc,
        bcc: draft.bcc,
      })
    )
      return fail("VALIDATION_ERROR", "取り込み・送信用のアドレスを宛先にできません。");

    const existing = await this.row(project, draft.id);
    if (existing && existing.actor_id !== actor) return notFound("下書き");
    if ((existing?.revision ?? 0) !== draft.revision || (existing && existing.state !== "draft"))
      return fail("CONFLICT", "下書きの内容が更新されています。");
    if (
      !(await this.registry.entries()).some(
        (entry) => entry.project_id === project && entry.state === "active",
      )
    )
      return notFound("Project");

    const db = await this.registry.forProject(project);
    let inReplyTo: string | undefined;
    let references: string[] | undefined;
    const threadId = draft.threadId ?? draft.id;
    if (draft.threadId) {
      const support = new SupportRepository(db);
      const thread = await support.findThread(draft.threadId);
      if (!thread || thread.app_id !== project || thread.report_id) return notFound("会話");
      if (thread.status === "spam" || thread.status === "resolved")
        return fail("CONFLICT", "会話を再開してから返信してください。");
      if (draft.parentId) {
        const parent = await db
          .prepare(
            `SELECT provider_message_id FROM support_messages WHERE id=? AND thread_id=?
           AND direction <> 'internal_note' AND (direction='inbound' OR message_id_checked_at IS NOT NULL)`,
          )
          .bind(draft.parentId, draft.threadId)
          .first<string>("provider_message_id");
        const exists = await support.messageThreadId(draft.parentId);
        if (exists !== draft.threadId) return notFound("親メール");
        inReplyTo = rfcMessageId(parent ?? undefined);
        if (inReplyTo) {
          const ids = (await support.threadReferences(threadId)).references;
          const index = ids.indexOf(inReplyTo);
          references = index < 0 ? [inReplyTo] : ids.slice(0, index + 1);
        }
      } else {
        const ids = await support.threadReferences(threadId);
        inReplyTo = ids.inReplyTo;
        references = ids.references;
      }
    } else if (draft.parentId) {
      return notFound("親メール");
    }

    const { attachments, ...fields } = draft;
    const previous = existing ? await this.read(existing) : undefined;
    const parts = attachments?.map((part) => ({
      ...part,
      bytes: Uint8Array.from(atob(part.content), (character) => character.charCodeAt(0)),
    }));
    if (
      parts &&
      (parts.some((part) => !attachmentAllowed(part)) ||
        parts.reduce((total, part) => total + part.bytes.byteLength, 0) > 8 * 1024 * 1024)
    ) {
      return fail("VALIDATION_ERROR", "添付ファイルの形式またはサイズを確認してください。");
    }
    const prefix = `projects/${project}/support/outbound/${draft.id}/${crypto.randomUUID()}`;
    const files =
      parts?.map(({ filename, contentType }, index) => ({
        filename,
        contentType,
        key: `${prefix}/file-${index}`,
      })) ??
      previous?.files ??
      [];
    const providerFingerprint = await this.fingerprint(project);
    if (!providerFingerprint) return fail("STORAGE_ERROR", "送信元の鍵を検証できません。");
    const payload: Payload = {
      ...fields,
      providerFingerprint,
      from: identity.address,
      replyTo,
      to,
      cc,
      bcc,
      identity,
      inReplyTo,
      references,
      files,
    };
    const key = `${prefix}/snapshot`;
    const at = nowIso();
    await this.bucket.put(key, JSON.stringify(payload), { customMetadata: { createdAt: at } });
    if (parts)
      for (const [index, part] of parts.entries()) {
        const file = files[index];
        if (file)
          await this.bucket.put(file.key, part.bytes, { customMetadata: { createdAt: at } });
      }
    const changed = await this.env.DB.prepare(
      `INSERT INTO external_mail_outbound(project_id,id,revision,thread_id,parent_id,actor_id,payload,state,created_at,updated_at)
       VALUES(?,?,1,?,?,?,?,'draft',?,?) ON CONFLICT(project_id,id) DO UPDATE
       SET payload=excluded.payload,thread_id=excluded.thread_id,parent_id=excluded.parent_id,
           revision=external_mail_outbound.revision+1,updated_at=excluded.updated_at
       WHERE external_mail_outbound.state='draft' AND external_mail_outbound.actor_id=excluded.actor_id
          AND external_mail_outbound.revision=?`,
    )
      .bind(project, draft.id, threadId, draft.parentId ?? null, actor, key, at, at, draft.revision)
      .run();
    if (changed.meta.changes !== 1) {
      await this.bucket.delete([key, ...(parts ? files.map((file) => file.key) : [])]);
      return fail("CONFLICT", "下書きの内容が更新されています。");
    }
    if (existing)
      await this.bucket.delete([
        existing.payload,
        ...(parts ? (previous?.files ?? []).map((file) => file.key) : []),
      ]);
    return ok({
      id: draft.id,
      revision: draft.revision + 1,
      preview: this.preview(payload),
      threadId,
    });
  }

  async send(project: string, id: string, revision: number, scope: Scope, actor: string) {
    if (!ids(id) || !this.allowed(project, scope, actor)) return notFound("下書き");
    const row = await this.row(project, id);
    if (!row || row.actor_id !== actor) return notFound("下書き");
    if (row.revision !== revision) return fail("CONFLICT", "最新の下書きを確認してください。");
    if (row.state !== "draft") return ok(view(row));
    const payload = await this.read(row);
    if (!payload.to.length || !payload.subject.trim() || !payload.bodyText.trim())
      return fail("VALIDATION_ERROR", "送信には To、件名、本文が必要です。");
    if (!(await this.snapshotAllowed(project, payload)))
      return fail("CONFLICT", "送信元設定を再確認してください。");
    const at = nowIso();
    const updated = await this.env.DB.batch([
      this.env.DB.prepare(
        `UPDATE external_mail_outbound SET state='queued',updated_at=? WHERE ${byId}
         AND state='draft' AND revision=? AND actor_id=?`,
      ).bind(at, project, id, revision, actor),
      new AuditRepository(this.env.DB).statement(
        {
          actor: { type: "admin", id: actor },
          action: "mail_outbound.queued",
          targetType: "app",
          targetId: project,
          metadata: { sendId: id },
        },
        true,
      ),
    ]);
    if (updated[0]?.meta.changes !== 1) {
      const current = await this.row(project, id);
      return current && current.revision === revision && current.state !== "draft"
        ? ok(view(current))
        : fail("CONFLICT", "送信予約が更新されています。");
    }
    return ok(view({ ...row, state: "queued", updated_at: at }));
  }

  private recipientsAllowed(
    project: string,
    from: string,
    recipients: Pick<Draft, "to" | "cc" | "bcc">,
  ) {
    const route = this.delivery(project);
    const raw = this.env.PROJECT_MAIL_PROVIDERS;
    const ownAddresses = [
      this.env.SUPPORT_EMAIL,
      this.env.NOREPLY_EMAIL,
      this.env.REPORT_EMAIL,
      route.supportEmail,
      ...(route.senderAddresses ?? []),
      ...projectSupportAddresses(raw, this.env),
      ...this.identitiesFor(project).map((identity) => identity.address),
    ].filter((address): address is string => Boolean(address));
    return outboundRecipientsAllowed({
      ...recipients,
      from,
      supportEmail: route.supportEmail,
      ownAddresses,
      ownDomains: [...(route.senderDomains ?? []), ...projectSenderDomains(raw)],
    });
  }

  private async snapshotAllowed(project: string, payload: Payload) {
    const identities = this.identitiesFor(project);
    const identity = identities.find((item) => normalize(item.address) === normalize(payload.from));
    // The draft keeps the name and signature it was saved with; a later edit of
    // the Project's sender settings does not void it. Everything else must match.
    const settled = (value: object) => {
      const { name: _name, signature: _signature, ...rest } = value as Record<string, unknown>;
      return JSON.stringify(rest);
    };
    return (
      identity &&
      settled(identity) === settled(payload.identity) &&
      payload.providerFingerprint === (await this.fingerprint(project)) &&
      this.recipientsAllowed(project, payload.from, payload) &&
      (identities.some((item) => normalize(item.address) === payload.replyTo) ||
        normalize(this.delivery(project).supportEmail ?? "") === payload.replyTo)
    );
  }

  async retry(project: string, id: string, scope: Scope, actor: string) {
    if (!ids(id) || !this.allowed(project, scope, actor)) return notFound("送信");
    const row = await this.row(project, id);
    if (!row) return notFound("送信");
    if (!view(row).canRetry) return fail("CONFLICT", "送信結果を確認してください。");
    const at = nowIso();
    const changed = await this.env.DB.batch([
      this.env.DB.prepare(
        `UPDATE external_mail_outbound SET state='queued',updated_at=? WHERE ${byId}
           AND state='failed' AND transport_id IS NULL AND (first_attempt_at IS NULL OR first_attempt_at>?)`,
      ).bind(at, project, id, new Date(Date.now() - MAX_RETRY_AGE).toISOString()),
      new AuditRepository(this.env.DB).statement(
        {
          actor: { type: "admin", id: actor },
          action: "mail_outbound.retry",
          targetType: "app",
          targetId: project,
          metadata: { sendId: id },
        },
        true,
      ),
    ]);
    return changed[0]?.meta.changes === 1
      ? ok(view({ ...row, state: "queued", updated_at: at }))
      : fail("CONFLICT", "送信予約が更新されています。");
  }

  async recordEvent(project: string, input: unknown) {
    const parsed = externalMailDeliveryEvent.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    if (!this.cipher) return notFound("送信");
    const event = parsed.data;
    const eventDigest = await this.cipher.index(
      `external-mail-event:\0${project}\0${JSON.stringify(event)}`,
    );
    const existing = await this.env.DB.prepare(
      "SELECT event_digest FROM external_mail_delivery_events WHERE project_id=? AND event_id=?",
    )
      .bind(project, event.eventId)
      .first<string>("event_digest");
    if (existing)
      return existing === eventDigest ? ok(null) : fail("CONFLICT", "配送イベントが競合しました。");
    const row = await this.env.DB.prepare(
      "SELECT * FROM external_mail_outbound WHERE project_id=? AND transport_id=?",
    )
      .bind(project, event.transportId)
      .first<Row>();
    if (!row) return notFound("送信");
    if (!row.payload) return ok(null);
    const payload = await this.read(row);
    const accounts = [...payload.to, ...payload.cc, ...payload.bcc];
    const appliesTo = unique(event.recipients).filter((address) => accounts.includes(address));
    const digest = (address: string) =>
      this.cipher?.index(`mail-suppression:\0${project}\0${address}`);
    const affected = await Promise.all(appliesTo.map(digest));
    const suppresses = ["bounced", "complained", "suppressed"].includes(event.type);
    const at = new Date(event.at).toISOString();
    const db = await this.registry.forProject(project);
    const previous = event.messageId
      ? await db
          .prepare(
            "SELECT provider_message_id,message_id_checked_at FROM support_messages WHERE id=? AND transport_id=?",
          )
          .bind(row.id, event.transportId)
          .first<{ provider_message_id: string | null; message_id_checked_at: string | null }>()
      : null;
    // The Message-ID we put on a send is a placeholder: the transport replaces
    // the header and the send's answer does not say with what, so only the
    // delivery events carry the ID that recipients see and reply to. Taking it
    // in place of ours is no conflict.
    const ownMessageId = Boolean(previous?.provider_message_id?.startsWith(`<${row.id}@`));
    if (
      event.messageId &&
      (!previous ||
        (previous.message_id_checked_at &&
          !ownMessageId &&
          previous.provider_message_id !== event.messageId))
    )
      return fail("CONFLICT", "配送イベントの Message-ID が一致しません。");
    await db.batch([
      db
        .prepare(
          `INSERT INTO external_mail_delivery_events(project_id,send_id,event_id,event_digest,type,created_at) VALUES(?,?,?,?,?,?)
          ON CONFLICT(project_id,event_id) DO UPDATE SET event_digest=CASE WHEN event_digest=excluded.event_digest THEN event_digest ELSE NULL END`,
        )
        .bind(project, row.id, event.eventId, eventDigest, event.type, at),
      ...(event.messageId
        ? [
            db
              .prepare(
                "UPDATE support_messages SET provider_message_id=?,message_id_checked_at=COALESCE(message_id_checked_at,?) WHERE id=? AND (message_id_checked_at IS NULL OR provider_message_id=? OR provider_message_id=?)",
              )
              .bind(
                event.messageId,
                at,
                row.id,
                event.messageId,
                ownMessageId ? previous?.provider_message_id : null,
              ),
          ]
        : []),
      ...(event.type === "delivered"
        ? affected.map((address) =>
            db
              .prepare(
                "INSERT OR IGNORE INTO external_mail_delivered(project_id,send_id,account_digest) VALUES(?,?,?)",
              )
              .bind(project, row.id, address),
          )
        : []),
      ...(suppresses
        ? affected.map((address) =>
            db
              .prepare(
                "INSERT OR IGNORE INTO external_mail_suppression(project_id,account_digest,created_at) VALUES(?,?,?)",
              )
              .bind(project, address, at),
          )
        : []),
      db
        .prepare(
          `UPDATE external_mail_outbound SET
         state=CASE
           WHEN ? IN ('bounced','suppressed') THEN 'bounced'
           WHEN state IN ('bounced','delivered') THEN state
           WHEN ?='failed' THEN 'failed'
           WHEN ?='delivered' AND (SELECT COUNT(1) FROM external_mail_delivered d WHERE d.project_id=? AND d.send_id=?)=? THEN 'delivered'
           ELSE state END,
         last_error=CASE WHEN ? IN ('bounced','suppressed','failed','complained') THEN ? ELSE last_error END,
         updated_at=MAX(updated_at,?) WHERE ${byId}`,
        )
        .bind(
          event.type,
          event.type,
          event.type,
          project,
          row.id,
          accounts.length,
          event.type,
          event.type.toUpperCase(),
          at,
          project,
          row.id,
        ),
      ...(event.type === "bounced"
        ? [mailEvent(db, project, "bounced", event.eventId, row.thread_id)]
        : event.type === "failed"
          ? [mailEvent(db, project, "send_failed", event.eventId, row.thread_id)]
          : []),
    ]);
    return ok(null);
  }

  async drain() {
    const at = nowIso();
    const { results } = await this.env.DB.prepare(
      "SELECT * FROM external_mail_outbound WHERE state='queued' AND (lease_until IS NULL OR lease_until<=?) ORDER BY updated_at LIMIT 10",
    )
      .bind(at)
      .all<Row>();
    for (const row of results) {
      try {
        await this.deliver(row);
      } catch {
        console.log(JSON.stringify({ event: "mail_outbound.state_unavailable", id: row.id }));
      }
    }
  }

  private async deliver(row: Row) {
    const project = row.project_id;
    const at = nowIso();
    const token = crypto.randomUUID();
    const lease = new Date(Date.now() + 180_000).toISOString();
    const claim = await this.env.DB.prepare(
      `UPDATE external_mail_outbound
       SET lease_token=?,lease_until=?,attempts=attempts+1,first_attempt_at=COALESCE(first_attempt_at,?)
       WHERE ${byId} AND state='queued' AND (lease_until IS NULL OR lease_until<=?)`,
    )
      .bind(token, lease, at, project, row.id, at)
      .run();
    if (claim.meta.changes !== 1) return;
    const error = async (code: string) => {
      const db = this.env.DB;
      await db.batch([
        db
          .prepare(
            `UPDATE external_mail_outbound SET state='failed',last_error=?,lease_token=NULL,lease_until=NULL,updated_at=? WHERE ${byId} AND lease_token=?`,
          )
          .bind(code, nowIso(), project, row.id, token),
        db
          .prepare(
            `INSERT OR IGNORE INTO external_mail_events(id,project_id,kind,created_at)
           SELECT ?,?,?,? WHERE changes()>0`,
          )
          .bind(`${project}:send_failed:${row.id}`, project, "send_failed", nowIso()),
      ]);
    };
    if (row.first_attempt_at && Date.now() - Date.parse(row.first_attempt_at) >= MAX_RETRY_AGE)
      return error("ACCEPTANCE_UNKNOWN");
    const payload = await this.read(row);
    if (
      !this.allowed(project, Scope.all, row.actor_id) ||
      !(await this.snapshotAllowed(project, payload))
    )
      return error("SENDER_DISABLED");
    const db = await this.registry.forProject(project);
    const support = new SupportRepository(db);
    const thread = payload.threadId ? await support.findThread(payload.threadId) : null;
    if (payload.threadId && (!thread || thread.status === "spam" || thread.status === "resolved"))
      return error("CONVERSATION_UNAVAILABLE");
    if (!this.cipher) return error("STORAGE_UNAVAILABLE");
    const accounts = await Promise.all(
      [...payload.to, ...payload.cc, ...payload.bcc].map((address) =>
        this.cipher?.index(`mail-suppression:\0${project}\0${address}`),
      ),
    );
    const suppressed = await this.env.DB.prepare(
      `SELECT 1 FROM external_mail_suppression WHERE project_id=? AND account_digest IN (${accounts.map(() => "?").join(",")}) LIMIT 1`,
    )
      .bind(project, ...accounts)
      .first();
    if (suppressed) return error("RECIPIENT_SUPPRESSED");
    const to = payload.to[0];
    if (!to) return error("RECIPIENT_MISSING");
    // The ticket number, when the Project asks for it in the subject. A new mail's
    // ticket does not exist until it is sent, so its number is reserved now; the
    // support-thread trigger's INSERT OR IGNORE then keeps the same number, and a
    // retry of this send finds it again.
    const numberAt = this.delivery(project).outboundTicketNumberAt;
    let subject = payload.subject;
    if (numberAt) {
      await this.env.DB.prepare("INSERT OR IGNORE INTO ticket_numbers(ticket_id) VALUES(?)")
        .bind(row.thread_id)
        .run();
      const reserved = await this.env.DB.prepare(
        // An inquiry the ticket platform holds has its number from there.
        "SELECT COALESCE((SELECT number FROM ticket_links l WHERE l.ticket_id=n.ticket_id),'TK-' || printf('%06d',seq)) AS number FROM ticket_numbers n WHERE ticket_id=?",
      )
        .bind(row.thread_id)
        .first<{ number: string }>();
      subject = withReceiptNumber(payload.subject, reserved?.number, numberAt);
    }
    const signature = payload.includeSignature ? payload.identity.signature : "";
    const text = signature ? `${payload.bodyText.trimEnd()}\n\n${signature}` : payload.bodyText;
    const messageIdDomain = payload.identity.address.split("@")[1]?.toLowerCase() || "localhost";
    const messageId = `<${row.id}@${messageIdDomain}>`;
    const attachments = [];
    for (const file of payload.files) {
      const object = await this.bucket?.get(file.key);
      if (!object) return error("ATTACHMENT_MISSING");
      const bytes = new Uint8Array(await object.arrayBuffer());
      let binary = "";
      for (let at = 0; at < bytes.length; at += 8192)
        binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
      attachments.push({ filename: file.filename, content: btoa(binary) });
    }
    const result = await this.delivery(project).mail.sendSupportReply({
      from: payload.identity.name
        ? `${payload.identity.name} <${payload.identity.address}>`
        : payload.identity.address,
      to,
      alsoTo: payload.to.slice(1),
      cc: payload.cc,
      bcc: payload.bcc,
      externalDeliveryId: row.id,
      attachments,
      replyTo: payload.replyTo,
      subject,
      text,
      signatureText: signature,
      idempotencyKey: `external-mail/${project}/${row.id}`,
      messageId,
      inReplyTo: payload.inReplyTo,
      references: payload.references,
    });
    if (!result.ok)
      return error(result.code === "REJECTED" ? "PROVIDER_REJECTED" : "ACCEPTANCE_UNKNOWN");
    if (!result.transportId || !z.uuid().safeParse(result.transportId).success)
      return error("ACCEPTANCE_UNKNOWN");

    const deliveredAt = nowIso();
    await db.batch([
      // A stale claimant cannot write a second timeline message. Its primary key is the delivery ID.
      db
        .prepare(
          `UPDATE external_mail_outbound SET state=CASE WHEN lease_token=? AND state='queued' THEN 'sent' ELSE NULL END,
           transport_id=?,last_error=NULL,lease_token=NULL,lease_until=NULL,updated_at=?,owns_thread=? WHERE ${byId}`,
        )
        .bind(token, result.transportId, deliveredAt, thread ? 0 : 1, project, row.id),
      ...(!thread
        ? [
            support.insertThreadStatement({
              id: row.thread_id,
              appId: project,
              source: "internal",
              requesterEmail: to,
              subject: payload.subject,
              at: deliveredAt,
            }),
            db
              .prepare(
                "UPDATE tickets SET category_id='external-outbound',status='WAITING_CUSTOMER',revision=revision+1 WHERE id=? AND EXISTS(SELECT 1 FROM ticket_categories WHERE id='external-outbound' AND is_active=1)",
              )
              .bind(row.thread_id),
            support.statusStatement(row.thread_id, "pending_user"),
          ]
        : []),
      support.insertMessageStatement({
        id: row.id,
        threadId: row.thread_id,
        direction: "outbound",
        transportId: result.transportId,
        providerMessageId: rfcMessageId(result.providerMessageId) ?? messageId,
        inReplyTo: payload.inReplyTo,
        sender: payload.from,
        recipient: [...payload.to, ...payload.cc].join(", "),
        toAddresses: payload.to,
        ccAddresses: payload.cc,
        bodyText: text,
        at: deliveredAt,
      }),
      db
        .prepare("UPDATE support_messages SET message_id_checked_at=? WHERE id=?")
        .bind(deliveredAt, row.id),
      ...support.mailSubjectStatements(row.id, row.thread_id, subject, {
        conversation: payload.subject,
      }),
      support.touchThreadStatement(row.thread_id, "outbound", deliveredAt),
      new AuditRepository(db).statement({
        actor: { type: "admin", id: row.actor_id },
        action: "mail_outbound.sent",
        targetType: "support_thread",
        targetId: row.thread_id,
        metadata: { sendId: row.id },
      }),
    ]);
  }
}
