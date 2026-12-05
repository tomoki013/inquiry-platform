import { describe, expect, it } from "vitest";
import { admin, appActor, expectOk, FakeMailProvider, harness, seedApp } from "./harness";

/*
 * Somebody who writes in is told, once, that their message arrived — by a mail
 * marked automatic, which neither stops the response clock nor answers a
 * machine. Everything that is not a person opening a conversation (an
 * operator's ticket, a reply on an existing thread, an auto-reply, a report)
 * gets no receipt from here.
 */

const mailActor = { type: "email", id: "mail-ingress" } as const;

async function setup() {
  const h = await harness({ receipts: true });
  await seedApp(h, "orbit");
  return h;
}

async function form(h: Awaited<ReturnType<typeof setup>>, overrides: Record<string, unknown> = {}) {
  const thread = expectOk<{ id: string }>(
    (await h.support.createThread(
      {
        appSlug: "orbit",
        source: "web_form",
        requesterEmail: "someone@example.com",
        subject: "書き出しについて",
        bodyText: "SVGで保存できますか？",
        providerMessageId: `form-${crypto.randomUUID()}`,
        ...overrides,
      },
      appActor,
    )) as never,
  );
  await h.settled();
  return thread.id;
}

async function ticketFor(h: Awaited<ReturnType<typeof setup>>, threadId: string) {
  return h.db
    .prepare(
      "SELECT t.ticket_number, t.first_response_at FROM tickets t JOIN ticket_sources s ON s.ticket_id=t.id WHERE s.source_type='support' AND s.source_id=?",
    )
    .bind(threadId)
    .first<{ ticket_number: string; first_response_at: string | null }>();
}

describe("the receipt for a new inquiry", () => {
  it("answers a web form once, automatic, with the ticket number", async () => {
    const h = await setup();
    const threadId = await form(h);
    const ticket = await ticketFor(h, threadId);
    expect(h.mail.sent).toHaveLength(1);
    const mail = h.mail.sent[0];
    expect(mail?.to).toBe("someone@example.com");
    expect(mail?.automatic).toBe(true);
    expect(mail?.subject).toBe(
      `[${ticket?.ticket_number}] お問い合わせを受け付けました: 書き出しについて`,
    );
    expect(mail?.text).toContain(`受付番号: ${ticket?.ticket_number}`);
    expect(mail?.text).toContain("お問い合わせを受け付けました。");

    // Shown as automatic, and the person still counts as unanswered.
    const message = await h.db
      .prepare(
        "SELECT is_automatic FROM ticket_messages WHERE direction='OUTBOUND' AND ticket_id=(SELECT ticket_id FROM ticket_sources WHERE source_type='support' AND source_id=?)",
      )
      .bind(threadId)
      .first<{ is_automatic: number }>();
    expect(message?.is_automatic).toBe(1);
    expect(ticket?.first_response_at).toBeNull();

    // A retry or a second trigger sends nothing more.
    await h.reply.sendInquiryReceipt(threadId);
    await h.reply.retryInquiryReceipts();
    expect(h.mail.sent).toHaveLength(1);
  });

  it("lets the first real reply start the response clock", async () => {
    const h = await setup();
    const threadId = await form(h);
    expectOk(
      (await h.reply.send(
        { threadId, bodyText: "SVGにも対応予定です。", idempotencyKey: "manual-1" },
        admin,
      )) as never,
    );
    expect((await ticketFor(h, threadId))?.first_response_at).not.toBeNull();
  });

  it("is retried by the cron when the first send failed", async () => {
    const h = await setup();
    h.mail.failNext = true;
    await form(h);
    expect(h.mail.sent).toHaveLength(0);
    await h.reply.retryInquiryReceipts();
    expect(h.mail.sent).toHaveLength(1);
    expect(h.mail.sent[0]?.text).toContain("受付番号:");
    // Already answered by a person: the retry leaves it alone.
    h.mail.failNext = true;
    const other = await form(h, { requesterEmail: "other@example.com" });
    expectOk(
      (await h.reply.send(
        { threadId: other, bodyText: "回答です", idempotencyKey: "manual-2" },
        admin,
      )) as never,
    );
    await h.reply.retryInquiryReceipts();
    expect(h.mail.sent.filter((m) => m.to === "other@example.com")).toHaveLength(1);
  });

  it("is not sent for an operator's ticket, a form without an address, or our own address", async () => {
    const h = await setup();
    await form(h, { source: "internal" });
    await form(h, { requesterEmail: "" });
    await form(h, { requesterEmail: "Support@Example.com" });
    expect(h.mail.sent).toHaveLength(0);
  });

  it("answers a person's new mail in its own thread, and never a machine or a follow-up", async () => {
    const h = await setup();
    expectOk(
      (await h.support.ingestInboundEmail(
        {
          from: "taro@example.com",
          to: "support@example.com",
          subject: "ログインできません",
          bodyText: "パスワードを変えたら入れなくなりました",
          messageId: "<m1@example.com>",
          appSlug: "orbit",
        },
        mailActor,
      )) as never,
    );
    await h.settled();
    expect(h.mail.sent).toHaveLength(1);
    expect(h.mail.sent[0]?.subject).toBe("Re: ログインできません");
    expect(h.mail.sent[0]?.inReplyTo).toBe("<m1@example.com>");

    // A follow-up on the same conversation.
    expectOk(
      (await h.support.ingestInboundEmail(
        {
          from: "taro@example.com",
          subject: "Re: ログインできません",
          bodyText: "追記です",
          messageId: "<m2@example.com>",
          inReplyTo: "<m1@example.com>",
          appSlug: "orbit",
        },
        mailActor,
      )) as never,
    );
    // An out-of-office reply that opens a new thread.
    expectOk(
      (await h.support.ingestInboundEmail(
        {
          from: "away@example.com",
          subject: "不在通知",
          bodyText: "休暇中です",
          messageId: "<m3@example.com>",
          appSlug: "orbit",
          automated: true,
        },
        mailActor,
      )) as never,
    );
    await h.settled();
    expect(h.mail.sent).toHaveLength(1);
  });

  it("uses an operator's template, most specific first, and falls back when it cannot", async () => {
    const h = await setup();
    const appId = (
      await h.db.prepare("SELECT id FROM apps WHERE slug='orbit'").first<{
        id: string;
      }>()
    )?.id;
    const template = (key: string, body: string, forApp?: string) =>
      h.reply.createTemplate(
        {
          key,
          name: key,
          category: "acknowledgement",
          ...(forApp ? { appId: forApp } : {}),
          body,
          includeSignature: true,
          isActive: true,
          sortOrder: 0,
        },
        admin,
      );
    expectOk((await template("inquiry_receipt", "共通の受付です。番号 {{ticketNumber}}")) as never);
    await form(h);
    expect(h.mail.sent.at(-1)?.text).toMatch(/^共通の受付です。番号 TK-\d+/);

    expectOk((await template("inquiry_receipt_orbit", "{{appName}}の受付です。", appId)) as never);
    await form(h);
    expect(h.mail.sent.at(-1)?.text).toMatch(/^orbitの受付です。/);

    // A placeholder nobody can fill: the generic wording, not a broken mail.
    const broken = await h.db
      .prepare("UPDATE reply_templates SET body='{{answer}}' WHERE key='inquiry_receipt_orbit'")
      .run();
    expect(broken.success).toBe(true);
    await form(h);
    expect(h.mail.sent.at(-1)?.text).toMatch(/^共通の受付です。/);
  });
});

describe("a project's receipt settings", () => {
  async function settings(
    h: Awaited<ReturnType<typeof setup>>,
    slug: string | null,
    values: { receipt?: boolean; template?: string },
  ) {
    await h.db
      .prepare(
        `INSERT INTO app_mail_settings (app_id, signature_text, updated_at, inquiry_receipt, inquiry_receipt_template)
         VALUES (${slug ? "(SELECT id FROM apps WHERE slug=?)" : "NULL"}, '', '2026-10-18T00:00:00.000Z', ?, ?)`,
      )
      .bind(
        ...(slug ? [slug] : []),
        values.receipt === undefined ? null : values.receipt ? 1 : 0,
        values.template ?? null,
      )
      .run();
  }

  it("turns the receipt off for one project, and back on over a deployment-wide off", async () => {
    const h = await setup();
    await settings(h, "orbit", { receipt: false });
    await form(h);
    expect(h.mail.sent).toHaveLength(0);

    const other = await setup();
    await settings(other, null, { receipt: false });
    await settings(other, "orbit", { receipt: true });
    await form(other);
    expect(other.mail.sent).toHaveLength(1);
  });

  it("decides before a mail route's older switch does", async () => {
    const mail = new FakeMailProvider();
    const h = await harness({
      receipts: true,
      mail,
      delivery: () => ({ mail, inquiryReceipt: false }),
    });
    await seedApp(h, "orbit");
    await form(h as never);
    expect(mail.sent).toHaveLength(0);

    await settings(h as never, "orbit", { receipt: true });
    await form(h as never);
    expect(mail.sent).toHaveLength(1);
  });

  it("writes it in the project's own words: its template, subject, name fallback and receipt ID", async () => {
    const h = await setup();
    const appId = (
      await h.db.prepare("SELECT id FROM apps WHERE slug='orbit'").first<{ id: string }>()
    )?.id;
    expectOk(
      (await h.reply.createTemplate(
        {
          key: "orbit_auto_ack",
          name: "受付",
          category: "acknowledgement",
          appId,
          subject: "【{{appName}}】お問い合わせを受け付けました",
          body: "{{userName|お客様}} 様\n\n受付ID: {{receiptId}}",
          includeSignature: true,
          isActive: true,
          sortOrder: 0,
        },
        admin,
      )) as never,
    );
    await settings(h, "orbit", { template: "orbit_auto_ack" });

    const anonymous = await form(h);
    const mail = h.mail.sent.at(-1);
    expect(mail?.subject).toBe("【orbit】お問い合わせを受け付けました");
    expect(mail?.text).toMatch(new RegExp(`^お客様 様\\n\\n受付ID: ${anonymous}`));

    await form(h, { requesterName: "山田" });
    expect(h.mail.sent.at(-1)?.text).toMatch(/^山田 様/);
  });
});

describe("where a form receipt's subject puts the ticket number", () => {
  it("shows the support copy and sends an edited subject with the same ticket number", async () => {
    const mail = new FakeMailProvider();
    const h = await harness({
      receipts: true,
      mail,
      delivery: () => ({
        mail,
        replyCcSupport: "inquiry",
        ticketNumberReceipt: true,
        inquiryReceiptNumberAt: "end",
        replyTicketNumberAt: "end",
      }),
    });
    await seedApp(h, "orbit");
    const threadId = await form(h, { appSlug: undefined });
    const ticket = await ticketFor(h, threadId);
    const tag = `[${ticket?.ticket_number}]`;
    expect(mail.sent[0]?.cc).toEqual(["support@example.com"]);
    expect(mail.sent[0]?.subject.endsWith(tag)).toBe(true);
    expect(await h.reply.previewInquiryReply(threadId)).toMatchObject({
      ok: true,
      value: { cc: ["support@example.com"], subject: expect.stringContaining(tag) },
    });

    expectOk(
      await h.reply.send(
        { threadId, bodyText: "確認しました。", idempotencyKey: "edited-subject" },
        admin,
        { overrides: { subject: "確認結果のご案内" } },
      ),
    );
    expect(mail.sent[1]).toMatchObject({
      cc: ["support@example.com"],
      subject: `確認結果のご案内 ${tag}`,
    });
  });

  it("puts it last for a project that asks, and files a headerless answer by it", async () => {
    const mail = new FakeMailProvider();
    mail.reportsMessageId = false;
    const h = await harness({
      receipts: true,
      mail,
      delivery: () => ({ mail, inquiryReceiptNumberAt: "end" }),
    });
    await seedApp(h, "orbit");
    const threadId = await form(h);
    const ticket = await ticketFor(h, threadId);
    expect(mail.sent[0]?.subject).toBe(
      `お問い合わせを受け付けました: 書き出しについて [${ticket?.ticket_number}]`,
    );
    const answered = expectOk<{ threadId: string; newThread: boolean }>(
      (await h.support.ingestInboundEmail(
        {
          from: "someone@example.com",
          to: "support@example.com",
          subject: `Re: ${mail.sent[0]?.subject}`,
          bodyText: "追加で質問です",
          messageId: "<no-headers@example.com>",
          references: [],
          appSlug: "orbit",
          automated: false,
        },
        mailActor,
      )) as never,
    );
    expect(answered).toMatchObject({ threadId, newThread: false });
  });

  it("uses the ticket number for a custom receipt and keeps an existing mail reply prefix", async () => {
    const mail = new FakeMailProvider();
    const h = await harness({
      receipts: true,
      mail,
      delivery: () => ({
        mail,
        ticketNumberReceipt: true,
        inquiryReceiptNumberAt: "end",
        inquiryReceiptTemplate: "orbit_auto_ack",
      }),
    });
    const appId = await seedApp(h, "orbit");
    expectOk(
      (await h.reply.createTemplate(
        {
          key: "orbit_auto_ack",
          name: "受付",
          category: "acknowledgement",
          appId,
          subject: "お問い合わせ受付",
          body: "受付ID: {{receiptId}}",
          includeSignature: true,
          isActive: true,
          sortOrder: 0,
        },
        admin,
      )) as never,
    );

    const formId = await form(h);
    const formNumber = (await ticketFor(h, formId))?.ticket_number;
    expect(mail.sent[0]?.subject).toBe(`お問い合わせ受付 [${formNumber}]`);
    expect(mail.sent[0]?.text).toContain(`受付ID: ${formNumber}`);

    const inbound = {
      from: "someone@example.com",
      to: "support@example.com",
      subject: "Re: 相談",
      bodyText: "お問い合わせの内容",
      messageId: "<fresh@example.com>",
      references: [],
      appSlug: "orbit",
      automated: false,
    };
    const { threadId } = expectOk<{ threadId: string }>(
      (await h.support.ingestInboundEmail(inbound, mailActor)) as never,
    );
    await h.settled();
    const number = (await ticketFor(h, threadId))?.ticket_number;
    expect(mail.sent[1]?.subject).toBe(`Re: 相談 [${number}]`);
    expect(mail.sent[1]?.text).toContain(`受付ID: ${number}`);

    const reply = await h.support.ingestInboundEmail(
      {
        ...inbound,
        subject: `追加で質問です [${formNumber}]`,
        bodyText: `> 受付ID: ${number}`,
        messageId: "<reply-without-headers@example.com>",
      },
      mailActor,
    );
    expect(reply).toMatchObject({ ok: true, value: { threadId, newThread: false } });
    expect(mail.sent).toHaveLength(2);
    if (!reply.ok) throw new Error("Missing received reply");
    expect(
      await h.db
        .prepare("SELECT subject FROM ticket_messages WHERE id=?")
        .bind(reply.value.messageId)
        .first("subject"),
    ).toBe(`Re: 相談 [${number}]`);

    const operatorSubject = "運営が変更した件名";
    expectOk(
      await h.reply.send(
        { threadId, bodyText: "ご案内です", idempotencyKey: "edited-subject" },
        admin,
        { overrides: { subject: operatorSubject } },
      ),
    );
    expect(mail.sent[2]?.subject).toBe(operatorSubject);
    const noSubject = await h.support.ingestInboundEmail(
      {
        ...inbound,
        subject: "",
        bodyText: `> 受付ID: ${number}`,
        messageId: "<blank-subject@example.com>",
      },
      mailActor,
    );
    if (!noSubject.ok) throw new Error("Missing received reply");
    expect(noSubject.value.threadId).toBe(threadId);
    expect(
      await h.db
        .prepare("SELECT subject FROM ticket_messages WHERE id=?")
        .bind(noSubject.value.messageId)
        .first("subject"),
    ).toBe(`Re: ${operatorSubject}`);
    expectOk(
      await h.reply.send(
        { threadId, bodyText: "続報です", idempotencyKey: "another-reply" },
        admin,
      ),
    );
    expect(mail.sent[3]?.subject).toBe(`Re: ${operatorSubject}`);
  });

  it("keeps it first by default", async () => {
    const mail = new FakeMailProvider();
    const h = await harness({ receipts: true, mail, delivery: () => ({ mail }) });
    await seedApp(h, "orbit");
    const threadId = await form(h);
    const ticket = await ticketFor(h, threadId);
    expect(mail.sent[0]?.subject).toBe(
      `[${ticket?.ticket_number}] お問い合わせを受け付けました: 書き出しについて`,
    );
  });
});

describe("opt-in receipt email workflow", () => {
  it("quotes only the original body, copies the operator and threads both reply-all senders", async () => {
    const mail = new FakeMailProvider();
    mail.reportsMessageId = false;
    const h = await harness({
      receipts: true,
      mail,
      delivery: () => ({
        mail,
        inquiryReceiptQuoteBody: true,
        inquiryReceiptCopyToNotification: true,
      }),
    });
    const appId = await seedApp(h, "orbit");
    await h.db
      .prepare(
        "INSERT INTO app_mail_settings(app_id,signature_text,notification_email,notify_by_email,updated_at) VALUES(?,'','operator@example.net',0,'2026-01-01')",
      )
      .bind(appId)
      .run();
    const original = "本文だけです。\n{{unmodified_customer_text}}";
    const threadId = await form(h, { bodyText: original, requesterName: "Private Name" });
    const receipt = mail.sent[0];
    expect(receipt?.text).toContain(`お問い合わせ内容\n\n${original}`);
    expect(receipt?.text).not.toContain("Private Name");
    expect(receipt?.cc).toEqual(["operator@example.net"]);
    expect(receipt?.replyTo).toBe("support@example.com");
    expect(receipt?.messageId).toBeTruthy();
    for (const [index, from] of ["someone@example.com", "operator@example.net"].entries()) {
      const result = expectOk<{ threadId: string; newThread: boolean }>(
        (await h.support.ingestInboundEmail(
          {
            from,
            to: "support@example.com",
            recipients: ["support@example.com", "someone@example.com", "operator@example.net"],
            subject: `Re: ${receipt?.subject}`,
            bodyText: "続きです",
            messageId: `<followup-${index}@example.net>`,
            inReplyTo: receipt?.messageId,
            references: [receipt?.messageId],
            appSlug: "orbit",
            automated: false,
          },
          mailActor,
        )) as never,
      );
      expect(result.threadId).toBe(threadId);
      expect(result.newThread).toBe(false);
    }
    const withoutHeaders = expectOk<{ threadId: string; newThread: boolean }>(
      (await h.support.ingestInboundEmail(
        {
          from: "operator@example.net",
          to: "support@example.com",
          recipients: ["support@example.com"],
          subject: `Re: ${receipt?.subject}`,
          bodyText: "ヘッダーなしの回答",
          messageId: "<operator-no-headers@example.net>",
          references: [],
          appSlug: "orbit",
          automated: false,
        },
        mailActor,
      )) as never,
    );
    expect(withoutHeaders.threadId).toBe(threadId);
    expect(withoutHeaders.newThread).toBe(false);
    await h.settled();
    expect(mail.sent).toHaveLength(1);
  });

  it("keeps quotes and operator copies disabled by default", async () => {
    const h = await setup();
    await form(h);
    expect(h.mail.sent[0]?.text).not.toContain("SVGで保存できますか？");
    expect(h.mail.sent[0]?.cc).toBeUndefined();
  });
});
