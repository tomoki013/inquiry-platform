import { verifyForwardedSender } from "@inquiry-platform/mail-parser/forward-auth";
import { parseEmlImport, parseForwardedImport } from "@inquiry-platform/mail-parser/import";
import { describe, expect, it } from "vitest";

const bytes = (value: string) => new TextEncoder().encode(value.replaceAll("\n", "\r\n"));
const original = `From: Partner <sales@partner.example.com>
Reply-To: team@partner.example.com
To: operator@inbox.example.com
Cc: collaborator@partner.example.com
Subject: Partnership
Date: Wed, 2 Dec 2026 14:00:00 +0900
Message-ID: <partner-1@partner.example.com>
In-Reply-To: <partner-0@partner.example.com>
References: <partner-0@partner.example.com>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary=original

--original
Content-Type: text/html; charset=utf-8

<p>Proposal</p><script>tracking()</script><img src="https://example.com/pixel">
--original
Content-Type: text/plain; name="details.txt"
Content-Disposition: attachment; filename="details.txt"
Content-Transfer-Encoding: base64

RGV0YWlscw==
--original--`;

const outer = `From: Operator <operator@inbox.example.com>
To: import-token@example.com
Message-ID: <forward@inbox.example.com>
`;

describe("external mail originals", () => {
  it.each([
    ["Forwarded message", "From", "To", "Subject"],
    ["転送メッセージ", "差出人", "宛先", "件名"],
  ])("extracts inline forwarding in %s", async (separator, from, to, subject) => {
    const mail = await parseForwardedImport(
      bytes(`${outer}
---------- ${separator} ----------
${from}: Partner <sales@partner.example.com>
${to}: operator@inbox.example.com
${subject}: Partnership

Message body`),
    );
    expect(mail).toMatchObject({
      forwardedBy: { address: "operator@inbox.example.com" },
      format: "inline",
      candidates: [{ from: { address: "sales@partner.example.com" }, bodyText: "Message body" }],
    });
    expect(mail.candidates[0]?.messageId).toBeUndefined();
  });

  it.each(["message/rfc822", "application/octet-stream"])(
    "prefers an attached %s",
    async (type) => {
      const mail = await parseForwardedImport(
        bytes(`${outer}MIME-Version: 1.0
Content-Type: multipart/mixed; boundary=forward

--forward
Content-Type: text/plain

Operator comment
--forward
Content-Type: ${type}; name=original.eml
Content-Disposition: attachment; filename=original.eml

${original}
--forward--`),
      );
      expect(mail.format).toBe("attached");
      expect(mail.forwardedBy?.address).toBe("operator@inbox.example.com");
      expect(mail.candidates[0]).toMatchObject({
        from: { address: "sales@partner.example.com" },
        replyTo: [{ address: "team@partner.example.com" }],
        to: [{ address: "operator@inbox.example.com" }],
        cc: [{ address: "collaborator@partner.example.com" }],
        subject: "Partnership",
        sentAt: "2026-12-02T05:00:00.000Z",
        messageId: "<partner-1@partner.example.com>",
        inReplyTo: "<partner-0@partner.example.com>",
        references: ["<partner-0@partner.example.com>"],
        bodyText: "Proposal",
      });
      const attachment = mail.candidates[0]?.attachments[0];
      expect(attachment?.filename).toBe("details.txt");
      expect(new TextDecoder().decode(attachment?.bytes)).toBe("Details");
    },
  );

  it("parses a direct upload with the same Mail fields", async () => {
    expect(await parseEmlImport(bytes(original))).toMatchObject({
      bodyText: "Proposal",
      messageId: "<partner-1@partner.example.com>",
    });
  });

  it("keeps an unknown original available for manual inspection", async () => {
    const mail = await parseForwardedImport(
      bytes(`${outer}
Message without original headers`),
    );
    expect(mail.format).toBe("unknown");
    expect(mail.candidates[0]?.from).toBeUndefined();
    expect(mail.candidates[0]?.messageId).toBeUndefined();
    expect(mail.candidates[0]?.bodyText).toContain("Message without original headers");
  });
});

describe("forward authorization", () => {
  const auth = (headers: string, recipient = "operator@inbox.example.com") =>
    verifyForwardedSender(
      bytes(`${headers}${outer}
Test`),
      recipient,
    );

  it("uses the first Authentication-Results field that Cloudflare prepends", () => {
    const result = auth(`Authentication-Results: mx.cloudflare.net; spf=pass;
  dkim=pass (operator's domain); dmarc=pass header.from=inbox.example.com
Authentication-Results: mx.cloudflare.net; dmarc=fail
`);
    expect(result).toMatchObject({ decision: "authenticated", dmarc: "pass", dkimPass: true });
  });

  it("does not accept a later forged Cloudflare result when the prepended result fails", () => {
    const result =
      auth(`Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=inbox.example.com
Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=inbox.example.com
`);
    expect(result).toMatchObject({ decision: "quarantine", dmarc: "fail" });
  });

  it.each([
    "",
    "Authentication-Results: elsewhere.example.com; dmarc=fail\nAuthentication-Results: mx.cloudflare.net; dmarc=pass\n",
    "Authentication-Results: mx.cloudflare.net; dkim=pass; spf=pass\n",
    "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=unrelated.example.com\n",
    "Authentication-Results: mx.cloudflare.net; dmarc=fail (dmarc=pass); dmarc=pass\n",
  ])("quarantines missing or ambiguous authentication", (headers) => {
    expect(auth(headers).decision).toBe("quarantine");
  });

  it("rejects a sender even when their domain passed authentication", () => {
    expect(
      auth("Authentication-Results: mx.cloudflare.net; dmarc=pass\n", "other@inbox.example.com")
        .decision,
    ).toBe("not_allowed");
  });
});
