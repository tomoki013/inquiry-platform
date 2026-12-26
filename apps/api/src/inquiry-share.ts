import { fail, ok } from "@inquiry-platform/core";
import { z } from "zod";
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
const email = /[\p{L}\p{N}_.+%-]+\s*@\s*[\p{L}\p{N}.-]+\.[\p{L}]{2,}/iu;
const phone = /(?<!\d)\+?\d(?:[\s().-]*\d){8,}(?!\d)/u;

async function createInquiryShare(
  env: AdminCoreEnv,
  actor: string,
  raw: unknown,
  requester: { service_id: string; requester_name: string | null; requester_email: string },
) {
  const parsed = shareSchema.safeParse(raw);
  if (!parsed.success) return fail("VALIDATION_ERROR", "共有する文章を確認してください。");
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
  const known = [requester.requester_name, requester.requester_email].flatMap((value) =>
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
  await env.DB.prepare(
    `INSERT INTO inquiry_mcp_shares VALUES(?,?,?,?,?)
     ON CONFLICT(actor_id) DO UPDATE SET service_id=excluded.service_id,token_hash=excluded.token_hash,
       context_ciphertext=excluded.context_ciphertext,expires_at=excluded.expires_at`,
  )
    .bind(actor, requester.service_id, await digest(token), sealed, expiresAt)
    .run();
  return ok({ token, expiresAt: new Date(expiresAt).toISOString() });
}

/**
 * `actor` is who must have made the share, or `null` where the caller's own
 * scope is the whole condition: a Project's console and its MCP server know the
 * same person under different ids, and only that Project's binding gets here.
 */
export async function takeInquiryShare(
  env: AdminCoreEnv,
  actor: string | null,
  token: string,
  scope: Scope,
  allowedServices: readonly string[],
) {
  if (!tokenPattern.test(token)) return fail("NOT_FOUND", "共有が見つかりません。");
  const cipher = privateCipher(env);
  if (!cipher) return fail("FORBIDDEN", "共有用の暗号化が設定されていません。");
  const grant = scope.where("service_id");
  const row = await env.DB.prepare(
    `DELETE FROM inquiry_mcp_shares WHERE actor_id=COALESCE(?,actor_id) AND token_hash=? AND expires_at>?
      AND service_id IN (SELECT value FROM json_each(?))
      ${grant ? `AND ${grant.sql}` : ""} RETURNING context_ciphertext`,
  )
    .bind(
      actor,
      await digest(token),
      Date.now(),
      JSON.stringify(allowedServices),
      ...(grant?.values ?? []),
    )
    .first<string>("context_ciphertext");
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
  actorId: string,
) {
  const thread = await services.support.threadForReply(threadId);
  if (!thread || thread.report_id || !services.features.sharing().includes(thread.service_id))
    return notFound("問い合わせ");
  try {
    return await createInquiryShare(env, actorId, input, thread);
  } catch (error) {
    return internalFailure("inquiryShare.create", error);
  }
}
