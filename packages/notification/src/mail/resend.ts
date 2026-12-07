import { type MailLogo, plainTextToSafeHtml } from "./html";
import type { BaseMail, MailProvider, MailResult, SupportReplyMail } from "./index";

/**
 * Resend.
 *
 * Deliberately a thin adapter and not a shared package with `apps/api`: that
 * Worker's `sendSupportEmail` throws, has its own bindings and is covered by
 * its own tests, and pulling it into a common module would mean editing a live
 * mail path to serve a new operator client. The duplicated fetch is ten lines; the
 * regression risk was the expensive part.
 */
export class ResendMailProvider implements MailProvider {
  readonly configured = true;
  readonly name = "resend";

  constructor(
    private readonly apiKey: string,
    /**
     * Injectable for the tests, and wrapped rather than defaulted to bare
     * `fetch` on purpose: the Workers runtime rejects `fetch` called with the
     * wrong receiver, so storing the global itself and calling it as
     * `this.fetcher(...)` throws `TypeError: Illegal invocation` on every
     * send. Every test passes a fetcher, so the default was the one line in
     * this file the suite could not reach — and it failed the first real
     * reply, in production.
     */
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
    /** The deployment's signature picture, if it has one. */
    private readonly logo?: MailLogo,
    /** Sending-only project keys use signed delivery receipts for Message-ID. */
    private readonly lookupMessageIds = true,
    private readonly signatureAccentColor?: string,
  ) {}

  sendTransactional(mail: BaseMail): Promise<MailResult> {
    return this.send(mail);
  }

  sendAdminNotification(mail: BaseMail): Promise<MailResult> {
    return this.send(mail);
  }

  /**
   * A reply, with the headers that keep it in the customer's existing
   * conversation. Without `In-Reply-To` Gmail starts a second thread and the
   * person sees two unrelated messages about one question.
   */
  sendSupportReply(mail: SupportReplyMail): Promise<MailResult> {
    const headers: Record<string, string> = {};
    if (mail.messageId) headers["Message-ID"] = mail.messageId;
    if (mail.inReplyTo) headers["In-Reply-To"] = mail.inReplyTo;
    if (mail.automatic) {
      headers["Auto-Submitted"] = "auto-replied";
      headers["X-Auto-Response-Suppress"] = "All";
    }
    if (mail.references && mail.references.length > 0) {
      headers.References = mail.references.join(" ");
    }
    return this.send(mail, headers);
  }

  private async send(mail: BaseMail, headers?: Record<string, string>): Promise<MailResult> {
    let response: Response;
    try {
      response = await this.fetcher("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": mail.idempotencyKey,
        },
        body: JSON.stringify({
          from: mail.from,
          to: [
            mail.to,
            ...("alsoTo" in mail && Array.isArray(mail.alsoTo) ? (mail.alsoTo as string[]) : []),
          ],
          ...("cc" in mail && Array.isArray(mail.cc) && mail.cc.length ? { cc: mail.cc } : {}),
          ...("bcc" in mail && Array.isArray(mail.bcc) && mail.bcc.length ? { bcc: mail.bcc } : {}),
          ...("attachments" in mail && Array.isArray(mail.attachments) && mail.attachments.length
            ? { attachments: mail.attachments }
            : {}),
          ...("externalDeliveryId" in mail && typeof mail.externalDeliveryId === "string"
            ? { tags: [{ name: "external_mail_send", value: mail.externalDeliveryId }] }
            : {}),
          reply_to: mail.replyTo,
          subject: mail.subject,
          text: mail.text,
          html: plainTextToSafeHtml(
            mail.text,
            mail.signatureText,
            "externalDeliveryId" in mail ? undefined : this.logo,
            "externalDeliveryId" in mail ? undefined : this.signatureAccentColor,
          ),
          ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
        }),
      });
    } catch (error) {
      return {
        ok: false,
        code: "TRANSPORT_ERROR",
        detail: error instanceof Error ? error.name : "fetch failed",
      };
    }

    if (!response.ok) {
      // The status, not the body: a provider error body can quote the message
      // that was being sent, and this string reaches the log.
      return { ok: false, code: "REJECTED", detail: `resend responded ${response.status}` };
    }

    let transportId: string | undefined;
    try {
      const body = (await response.json()) as { id?: string };
      if (typeof body.id === "string") transportId = body.id;
    } catch {
      /* Accepted mail must never become a failed send. */
    }
    const providerMessageId = transportId ? await this.resolveMessageId(transportId) : undefined;
    return {
      ok: true,
      ...(transportId ? { transportId } : {}),
      ...(providerMessageId ? { providerMessageId } : {}),
    };
  }

  async resolveMessageId(transportId: string): Promise<string | undefined> {
    if (!this.lookupMessageIds) return undefined;
    try {
      const response = await this.fetcher(
        `https://api.resend.com/emails/${encodeURIComponent(transportId)}`,
        {
          headers: { Authorization: `Bearer ${this.apiKey}` },
        },
      );
      if (!response.ok) return undefined;
      const body = (await response.json()) as { message_id?: unknown };
      return typeof body.message_id === "string" && /^<[^<>\s]+@[^<>\s]+>$/.test(body.message_id)
        ? body.message_id
        : undefined;
    } catch {
      return undefined;
    }
  }
}
