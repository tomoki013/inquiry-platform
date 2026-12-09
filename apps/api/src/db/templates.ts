import type {
  AppMailSettings,
  CreateReplyTemplateInput,
  ListReplyTemplatesInput,
  ReplyTemplate,
  ReplyTemplateCategory,
  UpdateReplyTemplateInput,
} from "@inquiry-platform/core";
import { newId, nowIso } from "@inquiry-platform/core";

interface TemplateRow {
  id: string;
  key: string;
  name: string;
  category: string;
  app_id: string | null;
  subject: string | null;
  body: string;
  include_signature: number;
  is_active: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  app_slug: string | null;
}

/** Internal only. Notification recipients must never be returned to a browser. */
export interface ProjectMailSettings {
  supportEmail?: string;
  fromName?: string;
  noreplyEmail?: string;
  notificationEmail?: string;
  /** The project's operator-console link, `{ticketNumber}` substituted. */
  ticketUrlTemplate?: string;
  /** False when the project's new tickets are not announced by mail. */
  notifyByEmail?: boolean;
  /** Whether a new inquiry gets an automatic receipt. Unset: the route decides. */
  inquiryReceipt?: boolean;
  /** Key of the template the receipt is written with, tried first. */
  inquiryReceiptTemplate?: string;
}

function toTemplate(row: TemplateRow): ReplyTemplate {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    category: row.category as ReplyTemplateCategory,
    appId: row.app_id ?? undefined,
    appSlug: row.app_slug ?? undefined,
    subject: row.subject ?? undefined,
    body: row.body,
    includeSignature: row.include_signature === 1,
    isActive: row.is_active === 1,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT_TEMPLATE = `
  SELECT t.*, a.slug AS app_slug
    FROM reply_templates t LEFT JOIN apps a ON a.id = t.app_id`;

export class TemplateRepository {
  constructor(private readonly db: D1Database) {}

  async find(id: string): Promise<ReplyTemplate | null> {
    const row = await this.db
      .prepare(`${SELECT_TEMPLATE} WHERE t.id = ?`)
      .bind(id)
      .first<TemplateRow>();
    return row ? toTemplate(row) : null;
  }

  async findByKey(key: string): Promise<ReplyTemplate | null> {
    const row = await this.db
      .prepare(`${SELECT_TEMPLATE} WHERE t.key = ?`)
      .bind(key)
      .first<TemplateRow>();
    return row ? toTemplate(row) : null;
  }

  /**
   * What the composer offers while a thread is open: this app's templates and
   * the shared ones, app-specific first because the more specific answer is
   * usually the right one. Inactive templates are absent unless asked for.
   */
  async list(input: ListReplyTemplatesInput): Promise<ReplyTemplate[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (input.forAppId) {
      where.push("(t.app_id = ? OR t.app_id IS NULL)");
      values.push(input.forAppId);
    }
    if (!input.includeInactive) where.push("t.is_active = 1");
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const { results } = await this.db
      .prepare(
        `${SELECT_TEMPLATE} ${clause}
          ORDER BY t.app_id IS NULL, t.sort_order, t.name COLLATE NOCASE`,
      )
      .bind(...values)
      .all<TemplateRow>();
    return results.map(toTemplate);
  }

  async insert(input: CreateReplyTemplateInput): Promise<string> {
    const id = newId();
    const at = nowIso();
    await this.db
      .prepare(
        `INSERT INTO reply_templates
           (id, key, name, category, app_id, subject, body, include_signature,
            is_active, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.key,
        input.name,
        input.category,
        input.appId ?? null,
        input.subject ?? null,
        input.body,
        input.includeSignature ? 1 : 0,
        input.isActive ? 1 : 0,
        input.sortOrder,
        at,
        at,
      )
      .run();
    return id;
  }

  async update(id: string, input: UpdateReplyTemplateInput): Promise<void> {
    const columnFor: Record<string, string> = {
      name: "name",
      category: "category",
      appId: "app_id",
      subject: "subject",
      body: "body",
      includeSignature: "include_signature",
      isActive: "is_active",
      sortOrder: "sort_order",
    };
    const assignments: string[] = [];
    const values: unknown[] = [];
    for (const [key, column] of Object.entries(columnFor)) {
      if (!(key in input)) continue;
      const raw = (input as Record<string, unknown>)[key];
      assignments.push(`${column} = ?`);
      values.push(typeof raw === "boolean" ? (raw ? 1 : 0) : (raw ?? null));
    }
    if (assignments.length === 0) return;
    assignments.push("updated_at = ?");
    values.push(nowIso(), id);
    await this.db
      .prepare(`UPDATE reply_templates SET ${assignments.join(", ")} WHERE id = ?`)
      .bind(...values)
      .run();
  }

  /**
   * Deactivation, never deletion. A template that was used to write a reply
   * three months ago has nothing to do with that reply any more — the finished
   * text was stored on the message — but the operator's list of what exists is
   * still history worth keeping.
   */
  async deactivate(id: string): Promise<void> {
    await this.db
      .prepare("UPDATE reply_templates SET is_active = 0, updated_at = ? WHERE id = ?")
      .bind(nowIso(), id)
      .run();
  }

  // ---- signatures --------------------------------------------------------

  async signature(appId: string | undefined): Promise<string | undefined> {
    if (appId) {
      const own = await this.db
        .prepare("SELECT signature_text FROM app_mail_settings WHERE app_id = ?")
        .bind(appId)
        .first<{ signature_text: string }>();
      if (own) return own.signature_text;
    }
    const fallback = await this.db
      .prepare("SELECT signature_text FROM app_mail_settings WHERE app_id IS NULL")
      .first<{ signature_text: string }>();
    return fallback?.signature_text;
  }

  /**
   * Resolve a project's mail overrides, falling back field-by-field to the
   * deployment-wide row. The caller supplies the deployment env values for
   * fields that are absent from both rows.
   */
  async mailSettings(appId: string | undefined): Promise<ProjectMailSettings> {
    const rows = await this.db
      .prepare(
        `SELECT app_id, support_email, from_name, noreply_email, notification_email,
                ticket_url_template, notify_by_email, inquiry_receipt, inquiry_receipt_template
           FROM app_mail_settings
          WHERE app_id IS NULL OR app_id = ?
          ORDER BY app_id IS NULL`,
      )
      .bind(appId ?? "")
      .all<{
        app_id: string | null;
        support_email: string | null;
        from_name: string | null;
        noreply_email: string | null;
        notification_email: string | null;
        ticket_url_template: string | null;
        notify_by_email: number | null;
        inquiry_receipt: number | null;
        inquiry_receipt_template: string | null;
      }>();

    const resolved: ProjectMailSettings = {};
    for (const row of rows.results) {
      if (!resolved.supportEmail && row.support_email) resolved.supportEmail = row.support_email;
      if (!resolved.fromName && row.from_name) resolved.fromName = row.from_name;
      if (!resolved.noreplyEmail && row.noreply_email) resolved.noreplyEmail = row.noreply_email;
      if (!resolved.notificationEmail && row.notification_email)
        resolved.notificationEmail = row.notification_email;
      if (!resolved.ticketUrlTemplate && row.ticket_url_template)
        resolved.ticketUrlTemplate = row.ticket_url_template;
      if (resolved.notifyByEmail === undefined && row.notify_by_email !== null)
        resolved.notifyByEmail = row.notify_by_email === 1;
      if (resolved.inquiryReceipt === undefined && row.inquiry_receipt !== null)
        resolved.inquiryReceipt = row.inquiry_receipt === 1;
      if (!resolved.inquiryReceiptTemplate && row.inquiry_receipt_template)
        resolved.inquiryReceiptTemplate = row.inquiry_receipt_template;
    }
    return resolved;
  }

  async listSettings(): Promise<AppMailSettings[]> {
    const { results } = await this.db
      .prepare(
        "SELECT app_id, signature_text, from_name, updated_at FROM app_mail_settings ORDER BY app_id IS NULL DESC",
      )
      .all<{
        app_id: string | null;
        signature_text: string;
        from_name: string | null;
        updated_at: string;
      }>();
    return results.map((row) => ({
      appId: row.app_id ?? undefined,
      signatureText: row.signature_text,
      ...(row.from_name ? { fromName: row.from_name } : {}),
      updatedAt: row.updated_at,
    }));
  }

  /** `fromName`: a string sets it ("" clears it); `undefined` leaves it alone. */
  async setSettings(
    appId: string | null,
    signatureText: string,
    fromName?: string,
  ): Promise<AppMailSettings> {
    const at = nowIso();
    const name = fromName === undefined ? undefined : fromName.trim() || null;
    // No `ON CONFLICT` target here: the uniqueness is an expression index over
    // `COALESCE(app_id, '')`, which SQLite cannot name as a conflict target, so
    // the update-then-insert is written out.
    const updated = await this.db
      .prepare(
        `UPDATE app_mail_settings SET signature_text = ?, updated_at = ?,
                from_name = CASE WHEN ? = 1 THEN ? ELSE from_name END
          WHERE COALESCE(app_id, '') = COALESCE(?, '')`,
      )
      .bind(signatureText, at, name === undefined ? 0 : 1, name ?? null, appId)
      .run();
    if ((updated.meta.changes ?? 0) === 0) {
      await this.db
        .prepare(
          "INSERT INTO app_mail_settings (app_id, signature_text, from_name, updated_at) VALUES (?, ?, ?, ?)",
        )
        .bind(appId, signatureText, name ?? null, at)
        .run();
    }
    const stored = await this.db
      .prepare(
        "SELECT from_name FROM app_mail_settings WHERE COALESCE(app_id, '') = COALESCE(?, '')",
      )
      .bind(appId)
      .first<{ from_name: string | null }>();
    return {
      appId: appId ?? undefined,
      signatureText,
      ...(stored?.from_name ? { fromName: stored.from_name } : {}),
      updatedAt: at,
    };
  }
}
