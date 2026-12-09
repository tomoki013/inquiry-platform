import { decodeMailRecipientHeaders } from "@inquiry-platform/core";
import { describe, expect, it } from "vitest";
import { admin, appActor, expectOk, FakeMailProvider, harness, seedApp } from "./harness";

/*
 * Every mail about one inquiry belongs to one conversation in the person's
 * mail client, and every one ends the same way.
 */

const mailActor = { type: "email", id: "mail-ingress" } as const;

async function formThread(h: Awaited<ReturnType<typeof harness>>) {
  return expectOk<{ id: string }>(
    (await h.support.createThread(
      {
        appSlug: "orbit",
        source: "web_form",
        requesterEmail: "someone@example.com",
        subject: "書き出しについて",
        bodyText: "SVGで保存できますか？",
      },
      appActor,
    )) as never,
  ).id;
}

const reply = (h: Awaited<ReturnType<typeof harness>>, threadId: string, bodyText: string) =>
  h.reply.send({ threadId, bodyText, idempotencyKey: crypto.randomUUID() }, admin);

describe("replies stay in one conversation", () => {
  it("sends each reply under its own Message-ID and answers the previous one", async () => {
    const h = await harness();
    h.mail.reportsMessageId = false;
    await seedApp(h, "orbit");
    const threadId = await formThread(h);
    expectOk((await reply(h, threadId, "一通目です")) as never);
    expectOk((await reply(h, threadId, "二通目です")) as never);
    const [first, second] = h.mail.sent;
    expect(first?.messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/);
    expect(second?.messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/);
    expect(second?.messageId).not.toBe(first?.messageId);
    expect(second?.inReplyTo).toBe(first?.messageId);
    expect(second?.references).toEqual([first?.messageId]);
    // Same subject, as a reply, so clients group them.
    expect(second?.subject).toBe(`Re: ${first?.subject}`);
  });

  it("files the person's answer to a reply under the same ticket", async () => {
    const h = await harness();
    h.mail.reportsMessageId = false;
    await seedApp(h, "orbit");
    const threadId = await formThread(h);
    expectOk((await reply(h, threadId, "回答です")) as never);
    const answered = expectOk<{ threadId: string; newThread: boolean }>(
      (await h.support.ingestInboundEmail(
        {
          from: "someone@example.com",
          subject: `Re: ${h.mail.sent[0]?.subject}`,
          bodyText: "ありがとうございます",
          messageId: "<answer@example.org>",
          inReplyTo: h.mail.sent[0]?.messageId,
        },
        mailActor,
      )) as never,
    );
    expect(answered).toMatchObject({ threadId, newThread: false });
    // And the next reply answers that mail.
    expectOk((await reply(h, threadId, "どういたしまして")) as never);
    expect(h.mail.sent[1]?.inReplyTo).toBe("<answer@example.org>");
  });

  it("prefers the Message-ID the provider reports, when it reports one", async () => {
    const h = await harness();
    await seedApp(h, "orbit");
    const threadId = await formThread(h);
    const original = h.mail.sendSupportReply.bind(h.mail);
    h.mail.sendSupportReply = async (mail) => {
      const result = await original(mail);
      return result.ok ? { ...result, providerMessageId: "<provider@mail.example>" } : result;
    };
    expectOk((await reply(h, threadId, "一通目")) as never);
    expectOk((await reply(h, threadId, "二通目")) as never);
    expect(h.mail.sent[1]?.inReplyTo).toBe("<provider@mail.example>");
  });
});

describe("the closing line", () => {
  const closing = "以上、よろしくお願いいたします。";

  it("ends every reply above the signature, once", async () => {
    const h = await harness({ replyClosing: closing });
    await seedApp(h, "orbit");
    const threadId = await formThread(h);
    expectOk((await reply(h, threadId, "対応予定です。")) as never);
    expectOk((await reply(h, threadId, `対応しました。\n\n${closing}\n`)) as never);
    for (const mail of h.mail.sent) {
      const [content] = (mail.text ?? "").split(`\n\n${mail.signatureText}`);
      expect(content?.endsWith(closing)).toBe(true);
      expect(content?.split(closing)).toHaveLength(2);
    }
  });

  it("ends automatic receipts too, and a project can choose its own or none", async () => {
    const own = new FakeMailProvider();
    const h = await harness({
      replyClosing: closing,
      receipts: true,
      delivery: (appId) => (appId ? { mail: own, replyClosing: "" } : { mail: h.mail }),
    });
    await seedApp(h, "orbit");
    await formThread(h);
    await h.settled();
    expect(own.sent).toHaveLength(1);
    expect(own.sent[0]?.text).not.toContain(closing);
  });

  it("leaves it off receipts only when the project says receiptClosing: false", async () => {
    const own = new FakeMailProvider();
    const h = await harness({
      replyClosing: closing,
      receipts: true,
      delivery: (appId) => (appId ? { mail: own, receiptClosing: false } : { mail: h.mail }),
    });
    await seedApp(h, "orbit");
    const threadId = await formThread(h);
    await h.settled();
    expect(own.sent).toHaveLength(1);
    expect(own.sent[0]?.text).not.toContain(closing);
    expectOk((await reply(h, threadId, "対応予定です。")) as never);
    const [content] = (own.sent[1]?.text ?? "").split(`\n\n${own.sent[1]?.signatureText}`);
    expect(content?.endsWith(closing)).toBe(true);
  });
});

describe("turning the inquiry receipt off for a project", () => {
  it("sends nothing for that project and still answers others", async () => {
    const own = new FakeMailProvider();
    const shared = new FakeMailProvider();
    const off = await harness({
      receipts: true,
      mail: shared,
      delivery: (appId) => (appId ? { mail: own, inquiryReceipt: false } : { mail: shared }),
    });
    await seedApp(off, "orbit");
    await formThread(off);
    await off.settled();
    expect(own.sent).toHaveLength(0);
    expect(shared.sent).toHaveLength(0);
  });
});

describe("reply-all", () => {
  async function mailThread(h: Awaited<ReturnType<typeof harness>>) {
    return expectOk<{ threadId: string }>(
      (await h.support.ingestInboundEmail(
        {
          from: "taro@corp.example",
          to: "support@example.com",
          recipients: ["support@example.com", "boss@corp.example", "notification@example.com"],
          subject: "ログインできません",
          bodyText: "入れません",
          messageId: "<q1@corp.example>",
          appSlug: "orbit",
        },
        mailActor,
      )) as never,
    ).threadId;
  }

  it("copies everyone else on the person's mail, never us", async () => {
    const h = await harness();
    await seedApp(h, "orbit");
    const threadId = await mailThread(h);
    expectOk((await reply(h, threadId, "確認します")) as never);
    expect(h.mail.sent[0]?.to).toBe("taro@corp.example");
    expect(h.mail.sent[0]?.cc).toEqual(["boss@corp.example"]);
  });

  it("follows the conversation: a colleague who answers is copied next time", async () => {
    const h = await harness();
    await seedApp(h, "orbit");
    const threadId = await mailThread(h);
    expectOk((await reply(h, threadId, "確認します")) as never);
    expectOk(
      (await h.support.ingestInboundEmail(
        {
          from: "hanako@corp.example",
          recipients: ["support@example.com", "taro@corp.example", "boss@corp.example"],
          subject: "Re: ログインできません",
          bodyText: "代わりに返信します",
          messageId: "<q2@corp.example>",
          // What the fake provider reported as the sent Message-ID.
          inReplyTo: "<sent-1@test>",
          appSlug: "orbit",
        },
        mailActor,
      )) as never,
    );
    expectOk((await reply(h, threadId, "承知しました")) as never);
    expect(h.mail.sent[1]?.to).toBe("taro@corp.example");
    expect(h.mail.sent[1]?.cc).toEqual(["hanako@corp.example", "boss@corp.example"]);
  });

  it("sends a receipt to the person alone, and a form reply has nobody to copy", async () => {
    const h = await harness({ receipts: true });
    await seedApp(h, "orbit");
    await mailThread(h);
    await h.settled();
    expect(h.mail.sent[0]?.automatic).toBe(true);
    expect(h.mail.sent[0]?.cc).toBeUndefined();
    const form = await formThread(h);
    await h.settled();
    expectOk((await reply(h, form, "回答です")) as never);
    expect(h.mail.sent.at(-1)?.cc).toBeUndefined();
  });
});

describe("provider-confirmed reply parents", () => {
  it("waits for the receipt ID and then replies to the real provider ID", async () => {
    const h = await harness({ receipts: true });
    await seedApp(h, "orbit");
    const id = await formThread(h);
    await h.settled();
    const transportId = "d56f4e72-18ce-4c0f-8e24-0b1a9a7dd234";
    await h.db
      .prepare(
        "UPDATE support_messages SET provider_message_id='<temporary@example.com>', transport_id=?, message_id_checked_at=NULL WHERE thread_id=? AND direction='outbound'",
      )
      .bind(transportId, id)
      .run();
    const { ReplyService } = await import("../src/domain/reply-service");
    const { SupportRepository } = await import("../src/db/support");
    const { AppRepository } = await import("../src/db/apps");
    const { AuditRepository } = await import("../src/db/audit");
    const { TemplateRepository } = await import("../src/db/templates");
    const { recordMailReceipt } = await import("../src/mail-receipts");
    const service = new ReplyService(
      h.db,
      new SupportRepository(h.db),
      h.support,
      new TemplateRepository(h.db),
      new AppRepository(h.db),
      new AuditRepository(h.db),
      h.mail,
      {
        supportEmail: "support@example.com",
        fromName: "Example",
        defaultSupportUrl: "https://example.com",
        defaultSignature: "Example",
        legacySignatures: [],
        delivery: () => ({ mail: h.mail, requireVerifiedReplyParent: true }),
      },
    );
    const waiting = await service.send(
      { threadId: id, bodyText: "回答", idempotencyKey: "wait-parent" },
      admin,
    );
    expect(waiting.ok).toBe(false);
    expect(h.mail.sent).toHaveLength(1);
    const received = await recordMailReceipt(
      h.db,
      "orbit",
      new Request("https://internal", {
        method: "POST",
        body: JSON.stringify({ transportId, messageId: "<actual@provider.example>" }),
      }),
    );
    expect(received.status).toBe(200);
    const sent = await service.send(
      { threadId: id, bodyText: "回答", idempotencyKey: "real-parent" },
      admin,
    );
    expect(sent.ok).toBe(true);
    expect(h.mail.sent[1]?.inReplyTo).toBe("<actual@provider.example>");
    expect(h.mail.sent[1]?.references).toContain("<actual@provider.example>");
    expect(h.mail.sent[1]?.references).not.toContain("<temporary@example.com>");
    expect(h.mail.sent[1]?.subject).toBe(`Re: ${h.mail.sent[0]?.subject}`);
    const replay = await recordMailReceipt(
      h.db,
      "orbit",
      new Request("https://internal", {
        method: "POST",
        body: JSON.stringify({ transportId, messageId: "<other@provider.example>" }),
      }),
    );
    expect(replay.status).toBe(409);
  });
});

it("pins a project's sender instead of falling back to the shared address", async () => {
  const { FakeMailProvider } = await import("./harness");
  const mail = new FakeMailProvider();
  const h = await harness({
    mail,
    delivery: () => ({ mail, supportEmail: "contact@orbit.example" }),
  });
  await seedApp(h, "orbit");
  const threadId = await formThread(h);
  expectOk((await reply(h, threadId, "Answer")) as never);
  expect(mail.sent[0]?.from).toContain("<contact@orbit.example>");
  expect(mail.sent[0]?.replyTo).toBe("contact@orbit.example");
});

describe("an operator's own To, Cc and subject (overrides)", () => {
  async function mailThread(h: Awaited<ReturnType<typeof harness>>) {
    return expectOk<{ threadId: string }>(
      (await h.support.ingestInboundEmail(
        {
          from: "taro@corp.example",
          to: "support@example.com",
          recipients: ["support@example.com", "boss@corp.example"],
          subject: "ログインできません",
          bodyText: "入れません",
          messageId: "<q1@corp.example>",
          appSlug: "orbit",
        },
        mailActor,
      )) as never,
    ).threadId;
  }
  const send = (
    h: Awaited<ReturnType<typeof harness>>,
    threadId: string,
    overrides: { to?: string[]; cc?: string[]; subject?: string },
  ) =>
    h.reply.send({ threadId, bodyText: "確認します", idempotencyKey: crypto.randomUUID() }, admin, {
      overrides,
    });

  it("previews what a plain reply gets, and a plain reply gets exactly that", async () => {
    const h = await harness();
    await seedApp(h, "orbit");
    const threadId = await mailThread(h);
    const preview = expectOk<{
      from: string;
      to: string[];
      cc: string[];
      self: { address: string | null; outcome: string };
      subject: string;
    }>((await h.reply.previewThread(threadId)) as never);
    expect(preview).toMatchObject({
      to: ["taro@corp.example"],
      cc: ["boss@corp.example"],
      subject: "Re: ログインできません",
    });
    expectOk((await reply(h, threadId, "確認します")) as never);
    const sent = h.mail.sent[0];
    expect(sent?.from).toBe(preview.from);
    expect([sent?.to]).toEqual(preview.to);
    expect(sent?.cc).toEqual(preview.cc);
    expect(sent?.subject).toBe(preview.subject);
  });

  it("sends to the operator's To and Cc, records them, and audits only counts", async () => {
    const h = await harness();
    await seedApp(h, "orbit");
    const threadId = await mailThread(h);
    expectOk(
      (await send(h, threadId, {
        to: ["Taro@corp.example", "hanako@corp.example", "taro@corp.example"],
        cc: ["hanako@corp.example", "kaito@corp.example"],
        subject: "ログインの件（追加のご案内）",
      })) as never,
    );
    const sent = h.mail.sent[0];
    expect(sent?.to).toBe("Taro@corp.example");
    expect(sent?.alsoTo).toEqual(["hanako@corp.example"]);
    // Already on the To: not copied again. Reply-all's boss is replaced.
    expect(sent?.cc).toEqual(["kaito@corp.example"]);
    expect(sent?.subject).toBe("ログインの件（追加のご案内）");
    // The thread stays threaded however the subject reads.
    expect(sent?.inReplyTo).toBe("<q1@corp.example>");
    const message = await h.db
      .prepare("SELECT recipient FROM support_messages WHERE thread_id=? AND direction='outbound'")
      .bind(threadId)
      .first<{ recipient: string }>();
    expect(decodeMailRecipientHeaders(message?.recipient)).toEqual({
      recipient: "Taro@corp.example, hanako@corp.example, kaito@corp.example",
      to: ["Taro@corp.example", "hanako@corp.example"],
      cc: ["kaito@corp.example"],
    });
    const audit = await h.db
      .prepare("SELECT metadata_json AS metadata FROM audit_logs WHERE action='support.reply_sent'")
      .first<{ metadata: string }>();
    expect(JSON.parse(audit?.metadata ?? "{}")).toMatchObject({
      overridden: "to,cc,subject",
      to: 2,
      cc: 1,
    });
    expect(audit?.metadata).not.toContain("@");
    // The operator's subject is now the conversation's, as in a mail client.
    expectOk((await reply(h, threadId, "続きです")) as never);
    expect(h.mail.sent[1]?.subject).toBe("Re: ログインの件（追加のご案内）");
    expect(h.mail.sent[1]?.cc).toEqual(["boss@corp.example"]);
  });

  it("sends no reply-all Cc for an empty list", async () => {
    const h = await harness();
    await seedApp(h, "orbit");
    const threadId = await mailThread(h);
    expectOk((await send(h, threadId, { cc: [] })) as never);
    expect(h.mail.sent[0]?.cc).toBeUndefined();
  });

  it("refuses a malformed address, our own address, a blank or two-line subject", async () => {
    const h = await harness();
    await seedApp(h, "orbit");
    const threadId = await mailThread(h);
    for (const overrides of [
      { to: ["not-an-address"] },
      { to: ["Taro <taro@corp.example>"] },
      { to: ["support@example.com"] },
      { cc: ["SUPPORT@example.com"] },
      { to: [] },
      { subject: "  " },
      { subject: "件名\nBcc: x@attacker.example" },
    ]) {
      expect(await send(h, threadId, overrides)).toMatchObject({
        ok: false,
        error: { code: "VALIDATION_ERROR" },
      });
    }
    expect(h.mail.sent).toHaveLength(0);
  });

  it("keeps the ticket number a form's subject carries, and files the answer by it", async () => {
    const h = await harness({ receipts: true });
    h.mail.reportsMessageId = false;
    await seedApp(h, "orbit");
    const threadId = await formThread(h);
    await h.settled();
    const number = h.mail.sent[0]?.subject.match(/TK-\d+/)?.[0];
    expect(number).toBeTruthy();
    expectOk((await send(h, threadId, { subject: "書き出しの件" })) as never);
    expect(h.mail.sent[1]?.subject).toBe(`書き出しの件 [${number}]`);
    // Named already, it is not added twice.
    expectOk((await send(h, threadId, { subject: `${number} 書き出しの件` })) as never);
    expect(h.mail.sent[2]?.subject).toBe(`${number} 書き出しの件`);
    // A colleague the operator wrote to answers without headers.
    expectOk((await send(h, threadId, { to: ["colleague@example.org"] })) as never);
    const answered = expectOk<{ threadId: string; newThread: boolean }>(
      (await h.support.ingestInboundEmail(
        {
          from: "colleague@example.org",
          subject: `Re: ${h.mail.sent[1]?.subject}`,
          bodyText: "確認しました",
          messageId: "<colleague@example.org>",
          appSlug: "orbit",
        },
        mailActor,
      )) as never,
    );
    expect(answered).toMatchObject({ threadId, newThread: false });
  });

  it("answers the person's latest subject, keeping a ticket number they dropped", async () => {
    const h = await harness({ receipts: true });
    h.mail.reportsMessageId = false;
    await seedApp(h, "orbit");
    const threadId = await formThread(h);
    await h.settled();
    const receipt = h.mail.sent[0]?.subject ?? "";
    const number = receipt.match(/TK-\d+/)?.[0];
    expect(number).toBeTruthy();
    // The first reply to a form answers its receipt.
    expectOk((await reply(h, threadId, "一通目です")) as never);
    expect(h.mail.sent[1]?.subject).toBe(`Re: ${receipt}`);
    // Their client changed the subject and lost the number.
    expectOk(
      (await h.support.ingestInboundEmail(
        {
          from: "someone@example.com",
          subject: "RE: Re: 書き出しの続き",
          bodyText: "もう一つ",
          messageId: "<again@example.com>",
          inReplyTo: h.mail.sent[1]?.messageId,
          appSlug: "orbit",
        },
        mailActor,
      )) as never,
    );
    expectOk((await reply(h, threadId, "二通目です")) as never);
    // Their prefixes are kept as they wrote them; none is added.
    expect(h.mail.sent[2]?.subject).toBe(`RE: Re: 書き出しの続き [${number}]`);
    const subjects = await h.db
      .prepare(
        "SELECT direction, subject FROM ticket_messages WHERE ticket_id=(SELECT ticket_id FROM ticket_sources WHERE source_type='support' AND source_id=?) ORDER BY created_at, rowid",
      )
      .bind(threadId)
      .all<{ direction: string; subject: string | null }>();
    expect(subjects.results.map((row) => row.subject)).toEqual([
      null,
      receipt,
      `Re: ${receipt}`,
      "RE: Re: 書き出しの続き",
      `RE: Re: 書き出しの続き [${number}]`,
    ]);
  });

  it("is ignored for automatic mail", async () => {
    const h = await harness();
    await seedApp(h, "orbit");
    const threadId = await mailThread(h);
    expectOk(
      (await h.reply.send(
        { threadId, bodyText: "受付しました", idempotencyKey: crypto.randomUUID() },
        { type: "system", id: "inquiry-receipt" },
        { automatic: true, overrides: { to: ["x@example.org"], subject: "別件" } },
      )) as never,
    );
    expect(h.mail.sent[0]?.to).toBe("taro@corp.example");
    expect(h.mail.sent[0]?.subject).toBe("Re: ログインできません");
  });
});

describe("copying every reply to the project's support address (replyCcSupport)", () => {
  const SUPPORT = "contact@orbit.example";
  async function copying(on = true) {
    const mail = new FakeMailProvider();
    const h = await harness({
      mail,
      delivery: (appId) => (appId ? { mail, supportEmail: SUPPORT, replyCcSupport: on } : { mail }),
    });
    await seedApp(h, "orbit");
    return h;
  }
  async function mailThread(h: Awaited<ReturnType<typeof harness>>) {
    return expectOk<{ threadId: string }>(
      (await h.support.ingestInboundEmail(
        {
          from: "taro@corp.example",
          to: SUPPORT,
          recipients: [SUPPORT, "boss@corp.example"],
          subject: "ログインできません",
          bodyText: "入れません",
          messageId: "<q1@corp.example>",
          appSlug: "orbit",
        },
        mailActor,
      )) as never,
    ).threadId;
  }

  it("puts the support address on the Cc of every reply, and shows it first", async () => {
    const h = await copying();
    const threadId = await mailThread(h);
    const preview = expectOk<{ cc: string[] }>((await h.reply.previewThread(threadId)) as never);
    expect(preview.cc).toEqual(["boss@corp.example", SUPPORT]);
    expectOk((await reply(h, threadId, "一通目")) as never);
    expectOk((await reply(h, threadId, "二通目")) as never);
    for (const sent of h.mail.sent) {
      expect(sent.cc).toEqual(["boss@corp.example", SUPPORT]);
      expect(sent.to).toBe("taro@corp.example");
    }
  });

  it("keeps it when the operator chooses the Cc, and accepts it handed back", async () => {
    const h = await copying();
    const threadId = await mailThread(h);
    for (const cc of [[], ["boss@corp.example", SUPPORT]]) {
      expectOk(
        (await h.reply.send(
          { threadId, bodyText: "確認します", idempotencyKey: crypto.randomUUID() },
          admin,
          { overrides: { cc } },
        )) as never,
      );
    }
    expect(h.mail.sent.map((sent) => sent.cc)).toEqual([[SUPPORT], ["boss@corp.example", SUPPORT]]);
  });

  it("copies the automatic receipt too, and the copy opens nothing", async () => {
    const mail = new FakeMailProvider();
    const h = await harness({
      mail,
      receipts: true,
      delivery: (appId) =>
        appId ? { mail, supportEmail: SUPPORT, replyCcSupport: true } : { mail },
    });
    await seedApp(h, "orbit");
    await formThread(h);
    await h.settled();
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.to).toBe("someone@example.com");
    expect(mail.sent[0]?.cc).toEqual([SUPPORT]);
    const copy = await h.support.ingestInboundEmail(
      {
        from: SUPPORT,
        to: SUPPORT,
        recipients: ["someone@example.com", SUPPORT],
        subject: mail.sent[0]?.subject ?? "",
        bodyText: "受け付けました",
        messageId: "<receipt-copy@mail.example>",
        appSlug: "orbit",
      },
      mailActor,
    );
    expect(copy).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    await h.settled();
    expect(mail.sent).toHaveLength(1);
  });

  it("copies nothing when the project has not asked for it", async () => {
    const h = await copying(false);
    const threadId = await mailThread(h);
    expectOk((await reply(h, threadId, "確認します")) as never);
    expect(h.mail.sent[0]?.cc).toEqual(["boss@corp.example"]);
  });

  it("never files the copy that comes back: no new inquiry, nothing added", async () => {
    const h = await copying();
    const threadId = await mailThread(h);
    expectOk((await reply(h, threadId, "確認します")) as never);
    const sent = h.mail.sent[0];
    const before = await h.db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM support_threads) AS threads, (SELECT COUNT(*) FROM support_messages) AS messages",
      )
      .first<{ threads: number; messages: number }>();
    // The copy, as mail-ingress hands it over — and the same with headers lost
    // and a fresh subject, which would otherwise look like a new mail inquiry.
    for (const copy of [
      { messageId: "<copy-1@mail.example>", inReplyTo: sent?.inReplyTo, subject: sent?.subject },
      { messageId: "<copy-2@mail.example>", subject: "まったく新しい件名" },
    ]) {
      const result = await h.support.ingestInboundEmail(
        {
          from: SUPPORT.toUpperCase(),
          to: SUPPORT,
          recipients: ["taro@corp.example", SUPPORT],
          bodyText: "確認します",
          appSlug: "orbit",
          ...copy,
        },
        mailActor,
      );
      expect(result).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    }
    const after = await h.db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM support_threads) AS threads, (SELECT COUNT(*) FROM support_messages) AS messages",
      )
      .first<{ threads: number; messages: number }>();
    expect(after).toEqual(before);
  });
});
