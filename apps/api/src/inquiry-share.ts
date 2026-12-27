import { type ActorRef, fail, ok } from "@inquiry-platform/core";
import { z } from "zod";
import { AuditRepository } from "./db/audit";
import { internalFailure, notFound } from "./domain/failures";
import { sha256Hex } from "./domain/identity";
import type { Scope } from "./domain/scope";
import type { AdminCoreEnv } from "./env";
import { privateCipher } from "./privacy/crypto";
import type { buildServices } from "./services";

const shareSchema = z
  .object({
    reviewed: z.literal(true),
    messages: z
      .array(
        z
          .object({
            speaker: z.enum(["customer", "support"]),
            text: z.string().trim().min(1).max(6000),
          })
          .strict(),
      )
      .min(1)
      .max(12),
  })
  .strict()
  .refine(({ messages }) => messages.reduce((sum, m) => sum + m.text.length, 0) <= 12000);

const digest = (value: string) => sha256Hex(new TextEncoder().encode(value));
const tokenPattern = /^[a-f0-9]{64}$/;
/**
 * Ties the audit rows of one share together. A prefix of the hash of a random
 * 256-bit code: it neither redeems the share nor leads back to the code.
 */
const shareId = (tokenHash: string) => tokenHash.slice(0, 16);
const email = /[\p{L}\p{N}_.+%-]+\s*@\s*[\p{L}\p{N}.-]+\.[\p{L}]{2,}/iu;
const phone = /(?<!\d)\+?\d(?:[\s().-]*\d){8,}(?!\d)/u;

async function createInquiryShare(
  env: AdminCoreEnv,
  actor: ActorRef & { id: string },
  thread: {
    id: string;
    service_id: string;
    requester_name: string | null;
    requester_email: string;
  },
  raw: unknown,
) {
  const parsed = shareSchema.safeParse(raw);
  if (!parsed.success) return fail("VALIDATION_ERROR", "共有する文章を確認してください。");
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
  const known = [thread.requester_name, thread.requester_email].flatMap((value) =>
    value?.trim() ? [normalize(value.trim())] : [],
  );
  const hasIdentity = parsed.data.messages.some(({ text }) => {
    const normalized = normalize(text);
    return (
      email.test(normalized) ||
      phone.test(normalized) ||
      known.some((value) => normalized.includes(value))
    );
  });
  if (hasIdentity)
    return fail(
      "VALIDATION_ERROR",
      "氏名、メールアドレス、電話番号に見える記述を削除してください。",
    );
  const cipher = privateCipher(env);
  if (!cipher) return fail("FORBIDDEN", "共有用の暗号化が設定されていません。");
  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
  const expiresAt = Date.now() + 10 * 60_000;
  const sealed = await cipher.seal(JSON.stringify(parsed.data.messages), "inquiry-mcp-share");
  const tokenHash = await digest(token);
  const share = env.DB.prepare(
    `INSERT INTO inquiry_mcp_shares VALUES(?,?,?,?,?)
     ON CONFLICT(actor_id) DO UPDATE SET service_id=excluded.service_id,token_hash=excluded.token_hash,
       context_ciphertext=excluded.context_ciphertext,expires_at=excluded.expires_at`,
  ).bind(actor.id, thread.service_id, tokenHash, sealed, expiresAt);
  await env.DB.batch([
    share,
    new AuditRepository(env.DB).statement({
      actor,
      action: "inquiry_share.created",
      targetType: "support_thread",
      targetId: thread.id,
      metadata: { shareId: shareId(tokenHash), excerpts: parsed.data.messages.length },
    }),
  ]);
  return ok({ token, expiresAt: new Date(expiresAt).toISOString() });
}

/**
 * `actor` is who must have made the share, or `null` where the caller's own
 * scope is the whole condition: a Project's console and its MCP server know the
 * same person under different ids, and only that Project's binding gets here.
 * `taker` is who the audit row names: that person, or the Project's Worker.
 */
export async function takeInquiryShare(
  env: AdminCoreEnv,
  actor: string | null,
  token: string,
  scope: Scope,
  allowedServices: readonly string[],
  taker: ActorRef,
) {
  if (!tokenPattern.test(token)) return fail("NOT_FOUND", "共有が見つかりません。");
  const cipher = privateCipher(env);
  if (!cipher) return fail("FORBIDDEN", "共有用の暗号化が設定されていません。");
  const tokenHash = await digest(token);
  const owner = await env.DB.prepare("SELECT service_id FROM inquiry_mcp_shares WHERE token_hash=?")
    .bind(tokenHash)
    .first<string>("service_id");
  if (!owner) return fail("NOT_FOUND", "共有が見つかりません。");
  const grant = scope.where("service_id");
  const take = env.DB.prepare(
    `DELETE FROM inquiry_mcp_shares WHERE actor_id=COALESCE(?,actor_id) AND token_hash=? AND expires_at>?
      AND service_id IN (SELECT value FROM json_each(?))
      ${grant ? `AND ${grant.sql}` : ""} RETURNING context_ciphertext`,
  ).bind(actor, tokenHash, Date.now(), JSON.stringify(allowedServices), ...(grant?.values ?? []));
  const [taken] = await env.DB.batch<{ context_ciphertext: string }>([
    take,
    new AuditRepository(env.DB).statement(
      {
        actor: taker,
        action: "inquiry_share.redeemed",
        targetType: "app",
        targetId: owner,
        metadata: { shareId: shareId(tokenHash) },
      },
      true,
    ),
  ]);
  const row = taken?.results[0]?.context_ciphertext;
  if (!row) return fail("NOT_FOUND", "共有が見つかりません。");
  const messages = shareSchema.parse({
    reviewed: true,
    messages: JSON.parse(await cipher.open(row, "inquiry-mcp-share")),
  }).messages;
  return ok({ messages });
}

export async function revokeInquiryShare(env: AdminCoreEnv, actor: string) {
  await env.DB.prepare("DELETE FROM inquiry_mcp_shares WHERE actor_id=?").bind(actor).run();
  return ok(null);
}

type Services = ReturnType<typeof buildServices>;

/** The conversation a console prepares a share from: its last mails, never a note. */
export async function inquiryShareContext(services: Services, ticketId: string) {
  const ticket = await services.tickets.row(ticketId);
  if (
    !ticket?.thread_id ||
    ticket.report_id ||
    ticket.merged_into ||
    !services.features.sharing().includes(ticket.service_id)
  )
    return notFound("問い合わせ");
  const detail = await services.support.detail(ticket.thread_id);
  if (!detail.ok) return detail;
  if (detail.value.reportId || detail.value.id !== ticket.thread_id) return notFound("問い合わせ");
  return ok({
    threadId: detail.value.id,
    messages: detail.value.messages
      .filter((m) => m.direction !== "internal_note")
      .slice(-12)
      .map((m) => ({
        id: m.id,
        speaker: m.direction === "inbound" ? ("customer" as const) : ("support" as const),
        text: m.bodyText,
      })),
  });
}

/** Seals what was reviewed for one thread, if its Project may share at all. */
export async function shareThread(
  env: AdminCoreEnv,
  services: Services,
  threadId: string,
  input: unknown,
  actor: ActorRef & { id: string },
) {
  const thread = await services.support.threadForReply(threadId);
  if (!thread || thread.report_id || !services.features.sharing().includes(thread.service_id))
    return notFound("問い合わせ");
  try {
    return await createInquiryShare(env, actor, thread, input);
  } catch (error) {
    return internalFailure("inquiryShare.create", error);
  }
}
