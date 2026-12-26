import { describe, expect, it } from "vitest";
import { DeliveryJobs } from "../src/domain/delivery-jobs";
import { admin, appActor, expectOk, FakeMailProvider, harness, seedApp } from "./harness";

/*
 * What these tests pin, in order of how much it would cost to get wrong:
 *
 *   1. The operator mail never carries what the ticket says. Not the message,
 *      not the reporter's comment, not a name, not an address. It carries a
 *      ticket number and a link.
 *   2. Notifying is not part of creating. A mail provider that refuses: the
 *      ticket exists and the caller hears `ok`.
 *   3. Settings belong to the signed-in operator.
 *
 * Telegram and Discord are the notification hub's; see notification-hub.test.ts.
 */

const requester = {
  email: "kaori.private@example.com",
  name: "佐藤 香織",
  body: "アプリを開くとクラッシュします。口座番号は 1234-5678 です。",
};

async function inquiry(h: Awaited<ReturnType<typeof harness>>, requestId = crypto.randomUUID()) {
  const thread = expectOk<{ id: string }>(
    (await h.support.createThread(
      {
        appSlug: "orbit",
        source: "web_form",
        requesterEmail: requester.email,
        requesterName: requester.name,
        subject: `[bug] ${requestId}`,
        bodyText: requester.body,
        providerMessageId: `form-${requestId}`,
      },
      appActor,
    )) as never,
  );
  await h.settled();
  const ticket = await h.db
    .prepare("SELECT ticket_number FROM tickets WHERE id = ?")
    .bind(thread.id)
    .first<{ ticket_number: string }>();
  return { threadId: thread.id, ticketNumber: ticket?.ticket_number ?? "" };
}

const secrets = [requester.email, requester.name, "クラッシュ", "1234-5678", "kaori", "香織"];

describe("ticket notifications carry a reference, never content", () => {
  it("mails a ticket number and a link for a new inquiry", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    await seedApp(h);

    const { ticketNumber } = await inquiry(h);
    expect(ticketNumber).toMatch(/^TK-\d{6}$/);

    expect(h.mail.sent).toHaveLength(1);
    const mail = h.mail.sent[0] as NonNullable<(typeof h.mail.sent)[0]>;
    expect(mail.to).toBe("operator@example.com");
    expect(mail.from).toBe("Example Support <notification@example.com>");
    expect(mail.subject).toBe(`【orbit・お問い合わせ】#${ticketNumber}`);
    expect(mail.text).toContain(`Ticket ID: #${ticketNumber}`);
    expect(mail.text).toContain(`https://operator.example.com/tickets/${ticketNumber}`);
    expect(mail.text).toContain("対象アプリ: orbit");
    expect(mail.text).toContain("種別: お問い合わせ");
    expect(mail.text).toContain(`リンク: https://operator.example.com/tickets/${ticketNumber}`);
    expect(mail.text).not.toContain("受付日時");
    expect(mail.text).not.toContain("管理画面");
    expect(mail.replyTo).toBeUndefined();
    for (const secret of secrets) expect(mail.text).not.toContain(secret);
    expect(mail.subject).not.toContain(requester.name);
  });

  it("uses the ticket project's notification recipient and no-reply sender", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    const appId = await seedApp(h, "orbit");
    await h.db
      .prepare(
        `INSERT INTO app_mail_settings
          (app_id, signature_text, support_email, from_name, noreply_email, notification_email, updated_at)
         VALUES (?, '', NULL, ?, ?, ?, ?)`,
      )
      .bind(
        appId,
        "Orbit Support",
        "noreply@orbit.example",
        "orbit-ops@example.com",
        new Date().toISOString(),
      )
      .run();

    await inquiry(h);

    const mail = h.mail.sent.at(-1);
    expect(mail?.to).toBe("orbit-ops@example.com");
    expect(mail?.from).toBe("Orbit Support <noreply@orbit.example>");
  });

  it("does not mail for a project that turned announcement mail off", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    const appId = await seedApp(h, "orbit");
    await seedApp(h, "prism");
    await h.db
      .prepare(
        `INSERT INTO app_mail_settings (app_id, signature_text, notification_email, notify_by_email, updated_at)
         VALUES (?, '', ?, 0, ?)`,
      )
      .bind(appId, "orbit-ops@example.com", new Date().toISOString())
      .run();

    await inquiry(h);
    expect(h.mail.sent).toHaveLength(0);

    // Another project keeps the deployment's behaviour.
    await h.support.createThread(
      {
        appSlug: "prism",
        source: "web_form",
        requesterEmail: "someone@example.com",
        subject: "prism",
        bodyText: "本文",
      },
      { type: "app", id: "test-app" },
    );
    await h.settled();
    expect(h.mail.sent).toHaveLength(1);
    expect(h.mail.sent[0]?.to).toBe("operator@example.com");
  });

  it("links to the project's own console when it has one", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    const appId = await seedApp(h, "orbit");
    await h.db
      .prepare(
        `INSERT INTO app_mail_settings (app_id, signature_text, ticket_url_template, updated_at)
         VALUES (?, '', ?, ?)`,
      )
      .bind(
        appId,
        "https://admin.orbit.example/#/inquiries/{ticketNumber}",
        new Date().toISOString(),
      )
      .run();

    const { ticketNumber } = await inquiry(h);

    const link = `https://admin.orbit.example/#/inquiries/${ticketNumber}`;
    expect(h.mail.sent.at(-1)?.text).toContain(`リンク: ${link}`);
    expect(h.mail.sent.at(-1)?.text).not.toContain("operator.example.com");
  });

  it("says 通報 for a report and leaves the reason, the comment and the reporter out", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    await seedApp(h);

    const created = expectOk<{ reportId: string }>(
      (await h.reports.create(
        {
          appSlug: "orbit",
          externalReportId: crypto.randomUUID(),
          contentType: "wish",
          contentExternalId: "content-1",
          reporterRefHash: "reporter-raw-id",
          reasonCode: "harassment",
          reporterEmail: "reporter.secret@example.com",
          detail: "この人にしつこく連絡されています",
          snapshotText: "通報された本文そのもの",
          priority: "high",
        },
        appActor,
      )) as never,
    );
    await h.settled();

    // The receipt to the reporter is a different mail; the operator alert is
    // the one addressed to the operator.
    const alert = h.mail.sent.find((mail) => mail.to === "operator@example.com");
    expect(alert).toBeDefined();
    expect(alert?.subject).toMatch(/^【orbit・通報】#TK-\d{6}$/);
    expect(alert?.text).toContain("種別: 通報");
    for (const secret of [
      "harassment",
      "しつこく",
      "通報された本文",
      "reporter.secret",
      "reporter-raw-id",
      "content-1",
      created.reportId,
    ]) {
      expect(alert?.text).not.toContain(secret);
    }
  });

  it("does not mail when the ticket came in as mail", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    expectOk(
      (await h.support.ingestInboundEmail(
        {
          from: "someone@example.com",
          to: "support@example.com",
          subject: "質問",
          bodyText: "本文",
          messageId: "<m1@example.com>",
        },
        { type: "email", id: "mail-ingress" },
      )) as never,
    );
    await h.settled();
    expect(h.mail.sent).toHaveLength(0);
  });
});

describe("notification failure is not ticket failure", () => {
  it("alerts only with a kind, project and console link", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    const appId = await seedApp(h);
    expect(
      await h.notifications.failureAlert({
        id: "private-job-id",
        service_id: appId,
        kind: "inbound_email",
        generation: 0,
      }),
    ).toBe(true);
    const mail = h.mail.sent.at(-1)!;
    expect(mail.text.split("\n")).toEqual([
      "種別: inbound_email",
      "対象アプリ: orbit",
      "リンク: https://operator.example.com",
    ]);
    expect(mail.subject).toBe("【orbit・障害】処理の失敗");
    expect(mail.text).not.toContain("private-job-id");
    for (const secret of secrets) expect(mail.text).not.toContain(secret);
  });
  it("creates the ticket when the mail provider refuses", async () => {
    const mail = new FakeMailProvider();
    mail.failNext = true;
    const h = await harness({ mail, notifyEmail: "operator@example.com" });
    await seedApp(h);

    const { threadId } = await inquiry(h);
    expect(
      await h.db.prepare("SELECT id FROM tickets WHERE id = ?").bind(threadId).first(),
    ).not.toBeNull();
    expect(h.mail.sent).toHaveLength(0);
  });

  it("works with no mail channel at all", async () => {
    const h = await harness();
    await seedApp(h);
    await inquiry(h);
    expect(h.mail.sent).toHaveLength(0);
  });

  it("records one ticket and one notification for a retried form submission", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    await seedApp(h);
    const requestId = crypto.randomUUID();
    const first = await inquiry(h, requestId);
    const second = await inquiry(h, requestId);
    expect(second.threadId).toBe(first.threadId);
    expect(h.mail.sent).toHaveLength(1);
  });
});

describe("settings", () => {
  it("honours the mail toggle", async () => {
    const h = await harness({ notifyEmail: "operator@example.com" });
    await seedApp(h);
    expectOk((await h.notifications.saveSettings({ emailEnabled: false }, admin)) as never);
    await inquiry(h);
    expect(h.mail.sent).toHaveLength(0);
  });

  it("accepts the former push toggles from an older console and drops them", async () => {
    const h = await harness();
    const saved = expectOk<Record<string, unknown>>(
      (await h.notifications.saveSettings(
        { inquiryPush: true, reportPush: false, emailEnabled: true },
        admin,
      )) as never,
    );
    expect(saved).toEqual({ emailEnabled: true });
    const overview = expectOk<Record<string, unknown>>(
      (await h.notifications.overview(admin)) as never,
    );
    expect(overview).toEqual({ emailConfigured: false, settings: { emailEnabled: true } });

    const bad = await h.notifications.saveSettings({ emailEnabled: "yes" }, admin);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe("VALIDATION_ERROR");
  });

  it("refuses anything that is not a signed-in operator", async () => {
    const h = await harness();
    for (const result of [
      await h.notifications.overview(appActor),
      await h.notifications.saveSettings({ emailEnabled: true }, appActor),
    ]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("FORBIDDEN");
    }
  });

  it("writes an audit row naming the operator", async () => {
    const h = await harness();
    expectOk((await h.notifications.saveSettings({ emailEnabled: false }, admin)) as never);
    const rows = await h.db
      .prepare("SELECT action FROM audit_logs WHERE actor_id = ?")
      .bind(admin.id)
      .all<{ action: string }>();
    expect(rows.results.map((r) => r.action)).toEqual(["notification.settings_updated"]);
  });
});
