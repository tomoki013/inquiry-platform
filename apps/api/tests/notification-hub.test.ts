import { describe, expect, it, vi } from "vitest";
import { type HubEvent, hubNotice, publishTicketNotice } from "../src/domain/notification-hub";

const payload = {
  ticketId: "ticket-1",
  category: "inquiry",
  project: "prism",
  projectName: "Prism",
  ticketNumber: "TK-000123",
  ticketUrlTemplate: "https://operator.example.com/tickets/{ticketNumber}",
};
const hub = (...statuses: string[]) => ({
  publish: vi.fn(async (_project: string, _event: HubEvent) => ({
    status: statuses.shift() ?? "accepted",
  })),
});

describe("hub notices", () => {
  it("names the project in the title and lays the reference out as a card", async () => {
    const target = hub();
    await publishTicketNotice(target, payload);
    const url = "https://operator.example.com/tickets/TK-000123";
    expect(target.publish.mock.calls).toEqual([
      [
        "prism",
        {
          id: "ticket:ticket-1",
          kind: "contact.received",
          title: "【Prism】新しいお問い合わせ",
          body: `TK-000123\n${url}`,
          requiresAction: true,
          card: {
            title: "【Prism】新しいお問い合わせ",
            subtitle: "対応が必要です",
            sections: [
              {
                heading: "受付情報",
                rows: [
                  { label: "サービス", value: "Prism" },
                  { label: "受付番号", value: "TK-000123" },
                ],
                note: "内容は管理画面で確認できます。",
              },
            ],
            links: [{ label: "管理画面で開く", url }],
          },
        },
      ],
    ]);
  });

  it("still sends a job queued before notices named the project", async () => {
    const target = hub();
    const { projectName: _, ...old } = payload;
    await publishTicketNotice(target, { ...old, category: "report" });
    expect(target.publish.mock.calls[0]?.[1].title).toBe("【prism】新しい通報");
  });

  it("sends a test that cannot be taken for a ticket", async () => {
    const target = hub();
    await publishTicketNotice(target, { ...payload, ticketNumber: "TEST", event: "test" });
    expect(target.publish.mock.calls[0]?.[1]).toMatchObject({
      id: "test:ticket-1",
      kind: "notification.test",
      title: "【Prism】テスト通知",
      requiresAction: false,
      card: { sections: [{ note: "表示の確認用です。問い合わせは届いていません。" }] },
    });
  });

  it("falls back to text for a hub that refuses the card, and only then", async () => {
    const target = hub("invalid", "accepted");
    await publishTicketNotice(target, payload);
    expect(target.publish).toHaveBeenCalledTimes(2);
    expect(target.publish.mock.calls[1]?.[1]).not.toHaveProperty("card");

    const refused = hub("invalid", "invalid");
    await expect(publishTicketNotice(refused, payload)).rejects.toThrow("HUB_NOTIFICATION_FAILED");
    const conflicted = hub("conflict");
    await expect(publishTicketNotice(conflicted, payload)).rejects.toThrow("HUB_EVENT_CONFLICT");
    expect(conflicted.publish).toHaveBeenCalledTimes(1);
  });

  it("keeps within the hub's limits", () => {
    const notice = {
      id: "x",
      kind: "mail.received",
      headline: "新しいメール",
      projectName: "名".repeat(200),
      ticketNumber: null,
      url: null,
      requiresAction: false,
    };
    const short = hubNotice(notice);
    expect(short.title.length).toBeLessThanOrEqual(120);
    expect(short.card).toMatchObject({ links: [], sections: [{ rows: [{ label: "サービス" }] }] });
    expect(short.card).not.toHaveProperty("subtitle");
    // The link would be lost from a card, so the text goes alone.
    const long = `https://operator.example.com/${"a".repeat(500)}`;
    expect(hubNotice({ ...notice, url: long })).toMatchObject({ body: long });
    expect(hubNotice({ ...notice, url: long })).not.toHaveProperty("card");
  });
});
