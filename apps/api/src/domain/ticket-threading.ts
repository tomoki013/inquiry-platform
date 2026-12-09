import { mailRecipientAddresses } from "@inquiry-platform/core";
import { findReportReplyThread } from "./report-threading";

type ReplyReference = { from: string; subject: string; bodyText: string; appId?: string };
type NumberedReceipt = (appId: string | undefined) => boolean;

/**
 * A reply that lost its threading headers still belongs to its ticket when it
 * names the ticket number and comes from the address that opened it.
 *
 * Accepted: a number in the subject (`[TK-000123]`, `TK-000123`), or an exact
 * `受付番号: TK-000123` line in the body — which is how a quoted receipt mail
 * carries it. Never a number found anywhere else in prose, and never a ticket
 * whose requester or recorded outgoing recipients exclude the sender: naming a number does not let a stranger
 * write into another person's conversation.
 */
const NUMBER = "TK-\\d{1,12}";

export function ticketNumbersFromReply(subject: string, body: string): string[] {
  const inSubject = [
    ...subject.matchAll(new RegExp(`(?:^|[^A-Za-z0-9-])(${NUMBER})(?![0-9])`, "gi")),
  ];
  const found = inSubject.length
    ? inSubject
    : [
        ...body.matchAll(
          new RegExp(
            `(?:^|\\n)[ \\t>]*(?:受付番号|受付ID)[ \\t]*[:：][ \\t]*(${NUMBER})[ \\t]*(?=\\r?$)`,
            "gim",
          ),
        ),
      ];
  return [...new Set(found.map((m) => (m[1] ?? "").toUpperCase()).filter(Boolean))];
}

async function findTicketReplyThread(
  db: D1Database,
  input: ReplyReference,
  quotedNumberedReceipt?: NumberedReceipt,
): Promise<string | null> {
  const numbers = ticketNumbersFromReply(input.subject, input.bodyText);
  if (numbers.length !== 1) return null;
  const rows = await db
    .prepare(`SELECT th.id, th.app_id, th.requester_email, t.type FROM tickets t
    JOIN ticket_sources s ON s.ticket_id = t.id AND s.source_type = 'support'
    JOIN support_threads th ON th.id = s.source_id
    WHERE t.ticket_number = ? AND t.merged_into IS NULL LIMIT 64`)
    .bind(numbers[0])
    .all<{ id: string; app_id: string | null; requester_email: string; type: string }>();
  const sender = input.from.trim().toLowerCase();
  const matches = [];
  for (const row of rows.results) {
    if (input.appId && row.app_id !== input.appId) continue;
    if (
      quotedNumberedReceipt &&
      (row.type === "REPORT" || !quotedNumberedReceipt(row.app_id ?? undefined))
    )
      continue;
    if (row.requester_email.trim().toLowerCase() === sender) {
      matches.push(row);
      continue;
    }
    // A recipient of a recorded outgoing reply (for example the operator
    // copied on a receipt) can reply-all after a client drops its headers.
    // Read recipient normally so private storage decrypts it before matching.
    const recipients = await db
      .prepare("SELECT recipient FROM support_messages WHERE thread_id=? AND direction='outbound'")
      .bind(row.id)
      .all<{ recipient: string | null }>();
    if (
      recipients.results.some((message) =>
        mailRecipientAddresses(message.recipient).some(
          (address) => address.trim().toLowerCase() === sender,
        ),
      )
    )
      matches.push(row);
  }
  if (rows.results.length === 64 || matches.length !== 1) return null;
  const row = matches[0];
  // Mail to one project's address never lands in another project's ticket.
  if (!row || (input.appId && row.app_id !== input.appId)) return null;
  return row.id;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** `[受付ID:…]` in the subject, or an exact `受付ID: …` line — a quoted receipt. */
export function receiptIdsFromReply(subject: string, body: string): string[] {
  const tagged = [...subject.matchAll(new RegExp(`\\[受付ID[:：]\\s*(${UUID})\\]`, "gi"))];
  const found = tagged.length
    ? tagged
    : [
        ...body.matchAll(
          new RegExp(`(?:^|\\n)[ \\t>]*受付ID[ \\t]*[:：][ \\t]*(${UUID})[ \\t]*(?=\\r?$)`, "gim"),
        ),
      ];
  return [...new Set(found.map((m) => (m[1] ?? "").toLowerCase()).filter(Boolean))];
}

/**
 * The conversation a receipt ID names, when the reply comes from the address
 * that opened it and was sent to the same project. Reports have their own
 * receipt IDs and are matched before this (`report-threading.ts`).
 */
export async function findReceiptReplyThread(
  db: D1Database,
  input: { from: string; subject: string; bodyText: string; appId?: string },
): Promise<string | null> {
  const ids = receiptIdsFromReply(input.subject, input.bodyText);
  if (ids.length !== 1) return null;
  const row = await db
    .prepare("SELECT id, app_id, requester_email FROM support_threads WHERE lower(id) = ? LIMIT 1")
    .bind(ids[0])
    .first<{ id: string; app_id: string | null; requester_email: string }>();
  if (
    !row ||
    row.requester_email.trim().toLowerCase() !== input.from.trim().toLowerCase() ||
    (input.appId && row.app_id !== input.appId)
  )
    return null;
  return row.id;
}

/** Prefer the receipt number quoted in the body over a subject edit where
 * numbered receipts are enabled. Other mail keeps the existing fallback order. */
export async function findInboundReplyThread(
  db: D1Database,
  input: ReplyReference,
  numberedReceipt?: NumberedReceipt,
): Promise<string | null> {
  return (
    (numberedReceipt &&
      (await findTicketReplyThread(db, { ...input, subject: "" }, numberedReceipt))) ??
    (await findReportReplyThread(db, input)) ??
    (await findReceiptReplyThread(db, input)) ??
    (await findTicketReplyThread(db, input))
  );
}

/**
 * The references in a subject that file a reply which lost its headers:
 * ticket numbers (`[TK-000123]`, `TK-000123`), receipt IDs (`[受付ID:…]`) and
 * report IDs (`[通報ID:…]`), each as the tag it would be written back as.
 */
export function referenceTags(subject: string): string[] {
  return [
    ...ticketNumbersFromReply(subject, "").map((number) => `[${number}]`),
    ...receiptIdsFromReply(subject, "").map((id) => `[受付ID:${id}]`),
    ...[...subject.matchAll(new RegExp(`\\[通報ID[:：]\\s*(${UUID})\\]`, "gi"))].map(
      (m) => `[通報ID:${(m[1] ?? "").toLowerCase()}]`,
    ),
  ];
}

/**
 * `subject`, with every reference `carrier` had and `subject` lacks added at
 * the end. A subject somebody chose — an operator's, or the person's client
 * editing it — is otherwise left exactly as written.
 */
export function keepingReferences(subject: string, carrier: string | null | undefined): string {
  const own = referenceTags(subject).map((tag) => tag.toLowerCase());
  const missing = referenceTags(carrier ?? "").filter((tag) => !own.includes(tag.toLowerCase()));
  return [subject, ...missing].join(" ");
}
