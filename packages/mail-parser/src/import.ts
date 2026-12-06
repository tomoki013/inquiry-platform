import PostalMime, { addressParser, decodeWords } from "postal-mime";
import { htmlToText, isAutomated, type ParsedAttachment, parseReferences } from "./index";
import { MAX_INBOUND_BYTES } from "./journal";

type Mime = Awaited<ReturnType<typeof PostalMime.parse>>;
type Address = { address: string; name?: string };

export interface OriginalMail {
  from?: Address;
  replyTo: Address[];
  to: Address[];
  cc: Address[];
  subject: string;
  sentAt?: string;
  bodyText: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  automated: boolean;
  attachments: ParsedAttachment[];
}

export type ForwardedMail = {
  forwardedBy?: Address;
  candidates: OriginalMail[];
  format: "attached" | "inline" | "unknown";
};

const parse = (bytes: Uint8Array) => {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_INBOUND_BYTES)
    throw new RangeError("MAIL_SIZE_INVALID");
  return PostalMime.parse(bytes, {
    forceRfc822Attachments: true,
    maxHeadersSize: 64 * 1024,
    maxNestingDepth: 16,
    maxPartCount: 64,
  });
};

function mailbox(value?: { address?: string; name?: string }): Address | undefined {
  const address = value?.address?.trim();
  if (!address || address.length > 254 || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(address))
    return undefined;
  if (/\p{Cc}/u.test(address)) return undefined;
  const name = value?.name
    ?.replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 120);
  return { address, ...(name ? { name } : {}) };
}

function mailboxes(values: NonNullable<Mime["to"]>): Address[] {
  const unique = new Map<string, Address>();
  for (const value of values.flatMap((value) => value.group ?? [value])) {
    const normalized = mailbox(value);
    if (normalized) unique.set(normalized.address.toLowerCase(), normalized);
    if (unique.size === 50) break;
  }
  return [...unique.values()];
}

export function rfcMessageId(value?: string): string | undefined {
  const id = value?.trim();
  return id && id.length <= 998 && /^<[^<>@\s"]+@[^<>@\s"]+>$/.test(id) && !/\p{Cc}/u.test(id)
    ? id
    : undefined;
}

function attachmentBytes(content: Mime["attachments"][number]["content"]): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

function attachments(parts: Mime["attachments"]): ParsedAttachment[] {
  return parts.map((part) => ({
    filename: part.filename ?? undefined,
    contentType: part.mimeType,
    bytes: attachmentBytes(part.content),
  }));
}

function body(mime: Mime): string {
  return (mime.text?.trim() ? mime.text : htmlToText(mime.html ?? ""))
    .replace(/\r\n?/g, "\n")
    .trim();
}

function structuredDate(raw?: string): string | undefined {
  if (!raw || !/(?:Z|[+-]\d{2}:?\d{2}|UTC|GMT)(?:\s*\([^)]*\))?$/i.test(raw.trim())) return;
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return new Date(at).toISOString();
}

function original(mime: Mime): OriginalMail {
  return {
    from:
      mime.headers.filter((header) => header.key === "from").length === 1
        ? mailbox(mime.from)
        : undefined,
    replyTo: mailboxes(mime.replyTo ?? []),
    to: mailboxes(mime.to ?? []),
    cc: mailboxes(mime.cc ?? []),
    subject: (mime.subject ?? "").slice(0, 500),
    sentAt: structuredDate(mime.date),
    bodyText: body(mime),
    messageId: rfcMessageId(mime.messageId),
    inReplyTo: rfcMessageId(mime.inReplyTo),
    references: parseReferences(mime.references).flatMap((id) => rfcMessageId(id) ?? []),
    automated: isAutomated(mime.headers, mime.from?.address ?? ""),
    attachments: attachments(mime.attachments),
  };
}

const inlineFields: Readonly<Record<string, string>> = {
  from: "from",
  差出人: "from",
  送信者: "from",
  送信元: "from",
  "reply-to": "replyTo",
  返信先: "replyTo",
  to: "to",
  宛先: "to",
  cc: "cc",
  subject: "subject",
  件名: "subject",
  date: "date",
  sent: "date",
  日付: "date",
  送信日時: "date",
  "message-id": "messageId",
  "in-reply-to": "inReplyTo",
  references: "references",
};

function inlineMessage(text: string, parts: Mime["attachments"]): OriginalMail | undefined {
  const lines = text.split("\n");
  const start = lines.findIndex((line) =>
    /^\s*(?:-{2,}\s*(?:forwarded message|original message|転送メッセージ|転送されたメッセージ|元のメッセージ)\s*-{2,}|begin forwarded message:|転送メッセージを開始[:：])\s*$/i.test(
      line,
    ),
  );
  if (start < 0) return;
  let end = start + 1;
  while (end < lines.length && !lines[end]?.trim()) end++;
  const fields = new Map<string, string>();
  const ambiguous = new Set<string>();
  let previous: string | undefined;
  for (; end < lines.length && end < start + 32; end++) {
    const line = lines[end] ?? "";
    const header = /^([\p{L}\p{N}-]+)\s*[:：]\s*(.*)$/u.exec(line);
    if (header?.[1] && Object.hasOwn(inlineFields, header[1].toLowerCase())) {
      const name = inlineFields[header[1].toLowerCase()];
      if (!name) break;
      if (fields.has(name)) ambiguous.add(name);
      fields.set(name, header[2] ?? "");
      previous = name;
    } else if (previous && /^[ \t]+\S/.test(line)) {
      fields.set(previous, `${fields.get(previous)} ${line.trim()}`);
    } else {
      break;
    }
  }
  if (!fields.size) return;
  for (const key of ambiguous) fields.delete(key);
  const from = mailboxes(addressParser(fields.get("from") ?? "", { flatten: true }));
  return {
    from: from.length === 1 ? from[0] : undefined,
    replyTo: mailboxes(addressParser(fields.get("replyTo") ?? "", { flatten: true })),
    to: mailboxes(addressParser(fields.get("to") ?? "", { flatten: true })),
    cc: mailboxes(addressParser(fields.get("cc") ?? "", { flatten: true })),
    subject: decodeWords(fields.get("subject") ?? "").slice(0, 500),
    sentAt: structuredDate(fields.get("date")),
    bodyText: lines.slice(end).join("\n").trim(),
    messageId: rfcMessageId(fields.get("messageId")),
    inReplyTo: rfcMessageId(fields.get("inReplyTo")),
    references: parseReferences(fields.get("references")).flatMap((id) => rfcMessageId(id) ?? []),
    automated: isAutomated([], from[0]?.address ?? ""),
    attachments: attachments(parts),
  };
}

export async function parseEmlImport(bytes: Uint8Array): Promise<OriginalMail> {
  return original(await parse(bytes));
}

export async function parseForwardedImport(bytes: Uint8Array): Promise<ForwardedMail> {
  const mime = await parse(bytes);
  const fromHeaders = mime.headers.filter((header) => header.key === "from");
  const forwardedBy = fromHeaders.length === 1 ? mailbox(mime.from) : undefined;
  const embedded = mime.attachments.filter(
    (part) => part.mimeType === "message/rfc822" || /\.eml$/i.test(part.filename ?? ""),
  );
  if (embedded.length > 10) throw new RangeError("MAIL_TOO_MANY_ORIGINALS");
  if (embedded.length) {
    return {
      forwardedBy,
      candidates: await Promise.all(
        embedded.map((part) => parseEmlImport(attachmentBytes(part.content))),
      ),
      format: "attached",
    };
  }
  const text = body(mime);
  const extracted = inlineMessage(text, mime.attachments);
  if (extracted) return { forwardedBy, candidates: [extracted], format: "inline" };
  return {
    forwardedBy,
    candidates: [
      {
        replyTo: [],
        to: [],
        cc: [],
        subject: "",
        bodyText: text,
        references: [],
        automated: false,
        attachments: attachments(mime.attachments),
      },
    ],
    format: "unknown",
  };
}
