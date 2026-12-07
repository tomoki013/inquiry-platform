import type { NotificationSettings } from "@inquiry-platform/core";
import { defaultNotificationSettings } from "@inquiry-platform/core";

interface SettingsRow {
  admin_user_id: string;
  email_enabled: number;
}

/**
 * The operator's notification settings: whether the "new ticket" mail goes.
 * Telegram and Discord are configured in the notification hub, not here.
 */
export class NotificationRepository {
  constructor(private readonly db: D1Database) {}

  async settings(adminUserId: string): Promise<NotificationSettings> {
    const row = await this.db
      .prepare("SELECT * FROM admin_notification_settings WHERE admin_user_id = ?")
      .bind(adminUserId)
      .first<SettingsRow>();
    return row ? { emailEnabled: row.email_enabled === 1 } : { ...defaultNotificationSettings };
  }

  saveSettingsStatement(
    adminUserId: string,
    settings: NotificationSettings,
    at: string,
  ): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO admin_notification_settings (admin_user_id, email_enabled, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(admin_user_id) DO UPDATE SET
           email_enabled = excluded.email_enabled,
           updated_at = excluded.updated_at`,
      )
      .bind(adminUserId, settings.emailEnabled ? 1 : 0, at);
  }

  /**
   * Whether the operator mail should go.
   *
   * With nobody having saved settings it goes; once anybody has, it goes if
   * at least one operator still wants it. There is one address and one
   * operator today, so this is exactly the toggle on the screen.
   */
  async emailWanted(): Promise<boolean> {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS total, SUM(email_enabled) AS enabled FROM admin_notification_settings",
      )
      .first<{ total: number; enabled: number | null }>();
    return !row || row.total === 0 || (row.enabled ?? 0) > 0;
  }
}
