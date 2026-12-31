import type {
  ListSupportThreadsInput,
  SupportAttachmentMeta,
  SupportDirection,
  SupportDraft,
  SupportMessage,
  SupportSource,
  SupportStatus,
  SupportThreadDetail,
  SupportThreadListPage,
  SupportThreadSummary,
} from "@inquiry-platform/core";
import {
  decodeMailRecipientHeaders,
  encodeMailRecipientHeaders,
  mailRecipientAddresses,
  newId,
  nowIso,
} from "@inquiry-platform/core";
import { Scope, THREAD_SERVICE } from "../domain/scope";
import { privateText } from "../privacy/crypto";

interface ThreadRow {
  report_id: string | null;
  service_id: string;
  id: string;
  app_id: string | null;
  source: string;
  /**
   * Empty when the sender did not ask for a reply, which is what the app forms
   * default to for everything that is not a question.
   *
   * The column stays `NOT NULL`: making it nullable means rebuilding the table,
   * and SQLite cannot drop a parent table that `support_messages` still points
   * at without foreign keys off — not something to do to the live database for
   * a spelling. The empty string is the same absence the apps put on the wire
   * (`email: ""`, never a missing key), and `reply-service` already refuses to
   * send to it. Everything above this layer sees `undefined`.
   */
  requester_email: string;
  requester_name: string | null;
  subject: string;
  mail_subject: string | null;
  status: string;
  unread_count: number;
  created_at: string;
  updated_at: string;
  last_message_at: string;
  resolved_at: string | null;
  app_slug: string | null;
  app_name: string | null;
}

interface MessageRow {
  id: string;
  thread_id: string;
  direction: string;
  provider_message_id: string | null;
  in_reply_to: string | null;
  sender: string | null;
  recipient: string | null;
  body_text: string;
  created_at: string;
}

interface SupportAttachmentRow {
  id: string;
  message_id: string;
  r2_key: string;
  original_filename: string | null;
  content_type: string;
  byte_size: number;
  sha256: string;
  created_at: string;
}

const SELECT_THREAD = `
  SELECT t.*, ${THREAD_SERVICE} AS service_id, a.slug AS app_slug, a.name AS app_name,
    (SELECT r.id FROM reports r WHERE r.support_thread_id=t.id LIMIT 1) AS report_id
    FROM support_threads t LEFT JOIN apps a ON a.id = t.app_id`;

function toSummary(row: ThreadRow): SupportThreadSummary {
  return {
    id: row.id,
    reportId: row.report_id ?? undefined,
    appId: row.app_id ?? undefined,
    appSlug: row.app_slug ?? undefined,
    appName: row.app_name ?? undefined,
    source: row.source as SupportSource,
    requesterEmail: row.requester_email.length > 0 ? row.requester_email : undefined,
    requesterName: row.requester_name ?? undefined,
    subject: row.subject,
    mailSubject: row.mail_subject ?? undefined,
    status: row.status as SupportStatus,
    unreadCount: row.unread_count,
    lastMessageAt: row.last_message_at,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
}

export class SupportRepository {
  constructor(private readonly db: D1Database) {}

  async findThread(id: string): Promise<ThreadRow | null> {
    return await this.db
      .prepare(
        `${SELECT_THREAD} WHERE t.id = ? AND NOT EXISTS (SELECT 1 FROM support_thread_redirects x WHERE x.source_thread_id=t.id)`,
      )
      .bind(id)
      .first<ThreadRow>();
  }

  /** Match a parent's actual participants and reject conflicting thread references. */
  async matchInboundHeaders(
    inReplyTo: string | undefined,
    references: readonly string[],
    sender: string,
    appId?: string,
    requireParticipant = false,
  ): Promise<{ threadId?: string; ambiguous: boolean }> {
    const ids = [
      ...new Set(
        [inReplyTo, ...references].filter(
          (id): id is string => !!id && /^<[^<>@\s]+@[^<>@\s]+>$/.test(id),
        ),
      ),
    ];
    if (!ids.length) return { ambiguous: false };
    const from = sender.trim().toLowerCase();
    const rows = await this.db
      .prepare(
        `SELECT t.id,m.direction,t.requester_email,m.sender,m.recipient,
       (EXISTS(SELECT 1 FROM external_mail_imports i WHERE i.project_id=t.app_id AND i.thread_id=t.id)
        OR EXISTS(SELECT 1 FROM external_mail_outbound o WHERE o.project_id=t.app_id AND o.thread_id=t.id AND o.state<>'draft')) AS external
       FROM support_messages m JOIN support_threads t ON t.id=m.thread_id
       WHERE m.provider_message_id IN (${ids.map(() => "?").join(",")})
         AND (? IS NULL OR t.app_id=?) AND m.direction IN ('inbound','outbound')
       LIMIT 100`,
      )
      .bind(...ids, appId ?? null, appId ?? null)
      .all<{
        id: string;
        direction: string;
        requester_email: string;
        sender: string | null;
        recipient: string | null;
        external: number;
      }>();
    if (rows.results.length === 100) return { ambiguous: true };
    const threads = new Set(rows.results.map((row) => row.id));
    const matches = rows.results.some((row) =>
      [
        row.requester_email,
        ...(row.direction === "inbound" ? [row.sender] : []),
        ...mailRecipientAddresses(row.recipient),
      ].some((address) => address?.trim().toLowerCase() === from),
    );
    const managed = rows.results.some((row) => row.external === 1);
    if (threads.size > 1 || ((managed || requireParticipant) && !matches))
      return { ambiguous: true };
    return threads.size === 1
      ? { threadId: rows.results[0]?.id, ambiguous: false }
      : { ambiguous: false };
  }

  async messageExists(
    providerMessageId: string,
  ): Promise<{ id: string; thread_id: string } | null> {
    return await this.db
      .prepare("SELECT id, thread_id FROM support_messages WHERE provider_message_id = ? LIMIT 1")
      .bind(providerMessageId)
      .first<{ id: string; thread_id: string }>();
  }

  insertThreadStatement(
    values: {
      id: string;
      appId?: string;
      source: SupportSource;
      requesterEmail?: string;
      requesterName?: string;
      subject: string;
      at: string;
    },
    ifMissing = false,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT ${ifMissing ? "OR IGNORE " : ""}INTO support_threads
           (id, app_id, source, requester_email, requester_name, subject, status,
            unread_count, created_at, updated_at, last_message_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', 0, ?, ?, ?)`,
      )
      .bind(
        values.id,
        values.appId ?? null,
        values.source,
        privateText(this.db, values.requesterEmail ?? ""),
        privateText(this.db, values.requesterName ?? null),
        privateText(this.db, values.subject),
        values.at,
        values.at,
        values.at,
      );
  }

  insertMessageStatement(
    values: {
      id: string;
      threadId: string;
      direction: SupportDirection;
      providerMessageId?: string;
      transportId?: string;
      inReplyTo?: string;
      sender?: string;
      recipient?: string;
      toAddresses?: readonly string[];
      ccAddresses?: readonly string[];
      bodyText: string;
      at: string;
    },
    ifMissing = false,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT ${ifMissing ? "OR IGNORE " : ""}INTO support_messages
           (id, thread_id, direction, provider_message_id, in_reply_to,
            sender, recipient, body_text, created_at, transport_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        values.id,
        values.threadId,
        values.direction,
        values.providerMessageId ?? null,
        values.inReplyTo ?? null,
        privateText(this.db, values.sender ?? null),
        privateText(
          this.db,
          encodeMailRecipientHeaders(values.recipient, values.toAddresses, values.ccAddresses),
        ),
        privateText(this.db, values.bodyText),
        values.at,
        values.transportId ?? null,
      );
  }

  /**
   * The subject a mail went out or came in with, for the timeline, and — when
   * given — the conversation's subject the next reply answers
   * (`support_threads.mail_subject`). Runs after `insertMessageStatement`: the
   * projection trigger copies no subject into `ticket_messages`. Empty values
   * write nothing, so a mail without a subject keeps the conversation's.
   */
  mailSubjectStatements(
    messageId: string,
    threadId: string,
    subject: string | undefined,
    options: { conversation?: string; lastOutboundId?: string } = {},
  ): D1PreparedStatement[] {
    return [
      ...(subject
        ? [
            this.db
              .prepare("UPDATE ticket_messages SET subject = ? WHERE legacy_message_id = ?")
              .bind(privateText(this.db, subject), messageId),
          ]
        : []),
      ...(options.conversation
        ? [
            this.db
              .prepare(
                "UPDATE support_threads SET mail_subject = ? WHERE id = ?" +
                  (options.lastOutboundId
                    ? " AND ? = (SELECT id FROM support_messages WHERE thread_id = ? AND direction = 'outbound' ORDER BY rowid DESC LIMIT 1)"
                    : ""),
              )
              .bind(
                privateText(this.db, options.conversation),
                threadId,
                ...(options.lastOutboundId ? [options.lastOutboundId, threadId] : []),
              ),
          ]
        : []),
    ];
  }

  lastOutboundSubject(threadId: string): Promise<{ id: string; subject: string | null } | null> {
    return this.db
      .prepare(
        "SELECT m.id, tm.subject FROM support_messages m LEFT JOIN ticket_messages tm ON tm.legacy_message_id=m.id WHERE m.thread_id=? AND m.direction='outbound' ORDER BY m.rowid DESC LIMIT 1",
      )
      .bind(threadId)
      .first<{ id: string; subject: string | null }>();
  }

  /**
   * Moves the thread's clock forward after a message lands.
   *
   * Only an inbound message raises `unread_count` — our own reply and an
   * internal note must not make a thread look like it is waiting on us. A reply
   * clears it, because writing back is what "I have read this" means here.
   */
  touchThreadStatement(
    threadId: string,
    direction: SupportDirection,
    at: string,
  ): D1PreparedStatement {
    if (direction === "inbound") {
      return this.db
        .prepare(
          `UPDATE support_threads
              SET last_message_at = ?, updated_at = ?, unread_count = unread_count + 1
            WHERE id = ?`,
        )
        .bind(at, at, threadId);
    }
    if (direction === "outbound") {
      return this.db
        .prepare(
          `UPDATE support_threads
              SET last_message_at = ?, updated_at = ?, unread_count = 0
            WHERE id = ?`,
        )
        .bind(at, at, threadId);
    }
    return this.db
      .prepare("UPDATE support_threads SET updated_at = ? WHERE id = ?")
      .bind(at, threadId);
  }

  statusStatement(threadId: string, status: SupportStatus): D1PreparedStatement {
    const at = nowIso();
    return this.db
      .prepare(
        `UPDATE support_threads
            SET status = ?, updated_at = ?, resolved_at = ?,
                unread_count = CASE WHEN ? IN ('resolved','spam') THEN 0 ELSE unread_count END
          WHERE id = ?`,
      )
      .bind(status, at, status === "resolved" ? at : null, status, threadId);
  }

  assignAppStatement(threadId: string, appId: string | null): D1PreparedStatement {
    return this.db
      .prepare("UPDATE support_threads SET app_id = ?, updated_at = ? WHERE id = ?")
      .bind(appId, nowIso(), threadId);
  }

  async list(
    input: ListSupportThreadsInput,
    scope: Scope = Scope.all,
  ): Promise<SupportThreadListPage> {
    const where: string[] = [
      "NOT EXISTS (SELECT 1 FROM support_thread_redirects x WHERE x.source_thread_id=t.id)",
      "NOT EXISTS (SELECT 1 FROM reports r WHERE r.support_thread_id=t.id)",
      "NOT EXISTS (SELECT 1 FROM ticket_sources ts JOIN tickets tk ON tk.id=ts.ticket_id WHERE ts.source_type='support' AND ts.source_id=t.id AND tk.category_id='external-outbound')",
    ];
    const values: unknown[] = [];
    const scoped = scope.where(THREAD_SERVICE);
    if (scoped) {
      where.push(scoped.sql);
      values.push(...scoped.values);
    }
    if (input.appId) {
      where.push("t.app_id = ?");
      values.push(input.appId);
    }
    if (input.status) {
      where.push("t.status = ?");
      values.push(input.status);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    if (input.query) {
      const rows = await this.db
        .prepare(`${SELECT_THREAD} ${clause} ORDER BY t.last_message_at DESC`)
        .bind(...values)
        .all<ThreadRow>();
      const matches = rows.results.filter(
        (row) => row.requester_email === input.query || row.id === input.query,
      );
      return {
        items: matches.slice(input.offset, input.offset + input.limit).map(toSummary),
        total: matches.length,
      };
    }

    const batched = await this.db.batch<ThreadRow | { total: number }>([
      this.db
        .prepare(`${SELECT_THREAD} ${clause} ORDER BY t.last_message_at DESC LIMIT ? OFFSET ?`)
        .bind(...values, input.limit, input.offset),
      this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM support_threads t
             LEFT JOIN apps a ON a.id = t.app_id ${clause}`,
        )
        .bind(...values),
    ]);

    return {
      items: ((batched[0]?.results ?? []) as ThreadRow[]).map(toSummary),
      total: ((batched[1]?.results ?? []) as { total: number }[])[0]?.total ?? 0,
    };
  }

  async detail(threadId: string, includeMessages = true): Promise<SupportThreadDetail | null> {
    const redirect = await this.db
      .prepare("SELECT target_thread_id FROM support_thread_redirects WHERE source_thread_id=?")
      .bind(threadId)
      .first<{ target_thread_id: string }>();
    if (redirect) threadId = redirect.target_thread_id;
    const row = await this.findThread(threadId);
    if (!row) return null;

    if (!includeMessages)
      return { ...toSummary(row), resolvedAt: row.resolved_at ?? undefined, messages: [] };

    const { results: messages } = await this.db
      .prepare("SELECT * FROM support_messages WHERE thread_id = ? ORDER BY created_at, rowid")
      .bind(threadId)
      .all<MessageRow>();

    const { results: attachments } = await this.db
      .prepare(
        `SELECT * FROM support_attachments
          WHERE message_id IN (SELECT id FROM support_messages WHERE thread_id = ?)
          ORDER BY created_at`,
      )
      .bind(threadId)
      .all<SupportAttachmentRow>();

    const byMessage = new Map<string, SupportAttachmentMeta[]>();
    for (const attachment of attachments) {
      const list = byMessage.get(attachment.message_id) ?? [];
      list.push({
        id: attachment.id,
        messageId: attachment.message_id,
        originalFilename: attachment.original_filename ?? undefined,
        contentType: attachment.content_type,
        byteSize: attachment.byte_size,
        sha256: attachment.sha256,
        createdAt: attachment.created_at,
      });
      byMessage.set(attachment.message_id, list);
    }

    return {
      ...toSummary(row),
      resolvedAt: row.resolved_at ?? undefined,
      messages: messages.map((message): SupportMessage => {
        const headers = decodeMailRecipientHeaders(message.recipient);
        return {
          id: message.id,
          threadId: message.thread_id,
          direction: message.direction as SupportDirection,
          sender: message.sender ?? undefined,
          recipient: headers.recipient ?? undefined,
          to: headers.to,
          cc: headers.cc,
          bodyText: message.body_text,
          createdAt: message.created_at,
          attachments: byMessage.get(message.id) ?? [],
        };
      }),
    };
  }

  /** The `Message-ID`s a reply should thread onto: what the customer sent, and
   * what we have already sent them, oldest first. A reply answers the latest of
   * them, whichever side sent it, so a second reply in a row follows our first
   * one rather than the customer's older mail. */
  async threadReferences(threadId: string): Promise<{ references: string[]; inReplyTo?: string }> {
    const { results } = await this.db
      .prepare(
        `SELECT m.provider_message_id,m.direction,m.transport_id,m.message_id_checked_at,i.references_json
          FROM support_messages m LEFT JOIN external_mail_imports i ON i.message_id=m.id AND i.thread_id=m.thread_id
          WHERE m.thread_id = ? AND m.provider_message_id IS NOT NULL
            AND m.direction IN ('inbound','outbound') ORDER BY m.created_at,m.rowid`,
      )
      .bind(threadId)
      .all<{
        provider_message_id: string;
        direction: string;
        transport_id: string | null;
        message_id_checked_at: string | null;
        references_json: string | null;
      }>();

    const valid = results.filter(
      (row) =>
        /^<[^<>\s]+@[^<>\s]+>$/.test(row.provider_message_id) &&
        (row.direction === "inbound" || !row.transport_id || row.message_id_checked_at !== null),
    );
    const references = [
      ...new Set(
        valid.flatMap((row) => {
          let parents: string[] = [];
          try {
            const raw = JSON.parse(row.references_json ?? "[]") as unknown;
            if (Array.isArray(raw))
              parents = raw.filter(
                (id): id is string =>
                  typeof id === "string" && id.length <= 998 && /^<[^<>@\s]+@[^<>@\s]+>$/.test(id),
              );
          } catch {
            // Older rows and unavailable original metadata still have their own Message-ID.
          }
          return [...parents, row.provider_message_id];
        }),
      ),
    ].slice(-50);
    return { references, inReplyTo: references[references.length - 1] };
  }

  async countOpen(scope: Scope = Scope.all): Promise<number> {
    const scoped = scope.where(THREAD_SERVICE);
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS total FROM support_threads t WHERE t.status IN ('open','pending_user') AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.support_thread_id=t.id) AND NOT EXISTS (SELECT 1 FROM ticket_sources ts JOIN tickets tk ON tk.id=ts.ticket_id WHERE ts.source_type='support' AND ts.source_id=t.id AND tk.category_id='external-outbound') AND t.id NOT IN (SELECT source_thread_id FROM support_thread_redirects)${scoped ? ` AND ${scoped.sql}` : ""}`,
      )
      .bind(...(scoped?.values ?? []))
      .first<{ total: number }>();
    return row?.total ?? 0;
  }

  async countAll(scope: Scope = Scope.all): Promise<number> {
    const scoped = scope.where(THREAD_SERVICE);
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS total FROM support_threads t WHERE NOT EXISTS (SELECT 1 FROM reports r WHERE r.support_thread_id=t.id) AND NOT EXISTS (SELECT 1 FROM ticket_sources ts JOIN tickets tk ON tk.id=ts.ticket_id WHERE ts.source_type='support' AND ts.source_id=t.id AND tk.category_id='external-outbound') AND t.id NOT IN (SELECT source_thread_id FROM support_thread_redirects)${scoped ? ` AND ${scoped.sql}` : ""}`,
      )
      .bind(...(scoped?.values ?? []))
      .first<{ total: number }>();
    return row?.total ?? 0;
  }

  // ---- attachments -------------------------------------------------------

  attachmentStatement(values: {
    id: string;
    messageId: string;
    r2Key: string;
    contentType: string;
    originalFilename?: string;
    byteSize: number;
    sha256: string;
  }): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO support_attachments
           (id, message_id, r2_key, original_filename, content_type, byte_size, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        values.id,
        values.messageId,
        values.r2Key,
        privateText(this.db, values.originalFilename ?? null),
        values.contentType,
        values.byteSize,
        values.sha256,
        nowIso(),
      );
  }

  async findAttachment(
    messageId: string,
    attachmentId: string,
  ): Promise<SupportAttachmentRow | null> {
    return await this.db
      .prepare("SELECT * FROM support_attachments WHERE id = ? AND message_id = ?")
      .bind(attachmentId, messageId)
      .first<SupportAttachmentRow>();
  }

  /** By the conversation it came in with, whichever of its messages carried it. */
  async findThreadAttachment(
    threadId: string,
    attachmentId: string,
  ): Promise<SupportAttachmentRow | null> {
    return await this.db
      .prepare(
        "SELECT * FROM support_attachments WHERE id = ? AND message_id IN (SELECT id FROM support_messages WHERE thread_id = ?)",
      )
      .bind(attachmentId, threadId)
      .first<SupportAttachmentRow>();
  }

  async messageThreadId(messageId: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT thread_id FROM support_messages WHERE id = ?")
      .bind(messageId)
      .first<{ thread_id: string }>();
    return row?.thread_id ?? null;
  }

  // ---- drafts ------------------------------------------------------------

  async draft(threadId: string): Promise<SupportDraft | null> {
    const row = await this.db
      .prepare("SELECT thread_id, body_text, updated_at FROM support_drafts WHERE thread_id = ?")
      .bind(threadId)
      .first<{ thread_id: string; body_text: string; updated_at: string }>();
    return row
      ? { threadId: row.thread_id, bodyText: row.body_text, updatedAt: row.updated_at }
      : null;
  }

  /** One row per thread — the primary key is `thread_id`, so an upsert is the
   * only shape this can take and a second draft cannot appear. */
  async saveDraft(threadId: string, bodyText: string): Promise<SupportDraft>;
  async saveDraft(
    threadId: string,
    bodyText: string,
    audit: D1PreparedStatement,
  ): Promise<SupportDraft | null>;
  async saveDraft(
    threadId: string,
    bodyText: string,
    audit?: D1PreparedStatement,
  ): Promise<SupportDraft | null> {
    const at = nowIso();
    const statement = this.db
      .prepare(
        `INSERT INTO support_drafts (thread_id, body_text, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_id) ${audit ? "DO NOTHING" : "DO UPDATE SET body_text = excluded.body_text, updated_at = excluded.updated_at"}`,
      )
      .bind(threadId, privateText(this.db, bodyText), at, at);
    if (audit) {
      const [saved] = await this.db.batch([statement, audit]);
      if (!saved?.meta.changes) return null;
    } else {
      await statement.run();
    }
    return { threadId, bodyText, updatedAt: at };
  }

  deleteDraftStatement(threadId: string): D1PreparedStatement {
    return this.db.prepare("DELETE FROM support_drafts WHERE thread_id = ?").bind(threadId);
  }

  // ---- send idempotency --------------------------------------------------

  async findSend(
    idempotencyKey: string,
  ): Promise<{ thread_id: string; message_id: string } | null> {
    return await this.db
      .prepare("SELECT thread_id, message_id FROM support_reply_sends WHERE idempotency_key = ?")
      .bind(idempotencyKey)
      .first<{ thread_id: string; message_id: string }>();
  }

  recordSendStatement(
    idempotencyKey: string,
    threadId: string,
    messageId: string,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO support_reply_sends (idempotency_key, thread_id, message_id, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(idempotencyKey, threadId, messageId, nowIso());
  }

  newId(): string {
    return newId();
  }
}
