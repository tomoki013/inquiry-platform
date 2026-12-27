import { createExecutionContext } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { AdminCore } from "../src/index";
import { InquiryShares } from "../src/inquiry-shares";
import { ProjectOperator } from "../src/project-operator";
import { admin, harness, seedApp, testEnv } from "./harness";

const keys = "test1:fo7nSQUnihDRS_AnJtn82f9hSXWpfl7S84QkzKdFqic";
let threadId: string;
let ticketId: string;
let serviceId: string;
beforeEach(async () => {
  const h = await harness();
  serviceId = await seedApp(h, "orbit");
  await seedApp(h, "prism");
  const ticket = await h.support.createThread(
    {
      appSlug: "orbit",
      source: "web_form",
      subject: "Private subject",
      requesterName: "Example Person",
      requesterEmail: "person@example.com",
      bodyText: "Original private content",
    },
    admin,
  );
  if (!ticket.ok) throw new Error(ticket.error.message);
  threadId = ticket.value.id;
  ticketId = ticket.value.id;
});

function core(slug: string, enabled = true) {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", { value: { scope: { services: [slug] } } });
  return new AdminCore(ctx, {
    ...testEnv,
    PII_ENCRYPTION_KEYS: keys,
    PROJECT_FEATURES: { [serviceId]: { inquiryShare: enabled } },
  });
}
const packet = (text: string) => ({ reviewed: true, messages: [{ speaker: "customer", text }] });

it("hands off only reviewed excerpts once to their owner and current project scope", async () => {
  const operator = core("orbit");
  const actor = "operator-1";
  expect(await operator.inquiryShareContext(ticketId)).toEqual({
    ok: true,
    value: {
      threadId,
      messages: [{ id: expect.any(String), speaker: "customer", text: "Original private content" }],
    },
  });
  expect(await core("prism").inquiryShareContext(ticketId)).toMatchObject({ ok: false });
  expect(await core("orbit", false).inquiryShareContext(ticketId)).toMatchObject({ ok: false });
  expect(
    await core("orbit", false).createInquiryShare(threadId, packet("Hello"), actor),
  ).toMatchObject({ ok: false });
  expect(
    await operator.createInquiryShare(threadId, { ...packet("Hello"), reviewed: false }, actor),
  ).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
  for (const privateText of ["EXAMPLE PERSON", "name@example.com", "０９０-１２３４-５６７８"]) {
    expect(await operator.createInquiryShare(threadId, packet(privateText), actor)).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_ERROR" },
    });
  }
  expect(await core("prism").createInquiryShare(threadId, packet("Hello"), actor)).toMatchObject({
    ok: false,
    error: { code: "NOT_FOUND" },
  });
  const first = await operator.createInquiryShare(threadId, packet("An earlier excerpt"), actor);
  const last = await operator.createInquiryShare(threadId, packet("The approved excerpt"), actor);
  if (!first.ok || !last.ok) throw new Error(JSON.stringify({ first, last }));
  const { token } = last.value;
  for (const rejected of [
    await operator.takeInquiryShare(first.value.token, actor),
    await operator.takeInquiryShare(token, "other-operator"),
    await core("prism").takeInquiryShare(token, actor),
    await core("orbit", false).takeInquiryShare(token, actor),
  ])
    expect(rejected).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  const stored = await testEnv.DB.prepare(
    "SELECT token_hash,context_ciphertext FROM inquiry_mcp_shares",
  ).first();
  expect(JSON.stringify(stored)).not.toContain(token);
  expect(JSON.stringify(stored)).not.toContain("The approved excerpt");
  const taken = await Promise.all([
    operator.takeInquiryShare(token, actor),
    operator.takeInquiryShare(token, actor),
  ]);
  expect(taken.filter((r) => r.ok)).toEqual([
    { ok: true, value: { messages: packet("The approved excerpt").messages } },
  ]);
  expect(await testEnv.DB.prepare("SELECT count(*) AS n FROM inquiry_mcp_shares").first("n")).toBe(
    0,
  );

  // Two codes were made and one was read, once: refused attempts leave no row.
  const { results: audit } = await testEnv.DB.prepare(
    "SELECT actor_type,actor_id,action,target_type,target_id,metadata_json FROM audit_logs WHERE action LIKE 'inquiry_share.%' ORDER BY rowid",
  ).all<{ action: string; metadata_json: string }>();
  const who = { actor_type: "admin", actor_id: actor };
  expect(audit).toMatchObject([
    { ...who, action: "inquiry_share.created", target_type: "support_thread", target_id: threadId },
    { ...who, action: "inquiry_share.created", target_type: "support_thread", target_id: threadId },
    { ...who, action: "inquiry_share.redeemed", target_type: "app", target_id: serviceId },
  ]);
  const ids = audit.map((row) => JSON.parse(row.metadata_json).shareId);
  expect(ids[2]).toBe(ids[1]);
  expect(ids[0]).not.toBe(ids[1]);
  expect(JSON.stringify(audit)).not.toContain(token);
  expect(JSON.stringify(audit)).not.toContain('excerpt"');

  const expired = await operator.createInquiryShare(threadId, packet("Too late"), actor);
  if (!expired.ok) throw new Error(expired.error.message);
  await testEnv.DB.prepare("UPDATE inquiry_mcp_shares SET expires_at=?")
    .bind(Date.now() - 1)
    .run();
  expect(await operator.takeInquiryShare(expired.value.token, actor)).toMatchObject({
    ok: false,
    error: { code: "NOT_FOUND" },
  });

  const revoked = await operator.createInquiryShare(threadId, packet("Revoked"), actor);
  if (!revoked.ok) throw new Error(revoked.error.message);
  await operator.revokeInquiryShare(actor);
  expect(await operator.takeInquiryShare(revoked.value.token, actor)).toMatchObject({
    ok: false,
    error: { code: "NOT_FOUND" },
  });
});

function consoleOf(slug: string, caller = `${slug}-api`) {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", { value: { caller, projects: [slug] } });
  return new ProjectOperator(ctx, {
    ...testEnv,
    PII_ENCRYPTION_KEYS: keys,
    PROJECT_FEATURES: { [serviceId]: { inquiryShare: true } },
  });
}

it("lets a project's console share its own ticket and only its own binding redeem it", async () => {
  const own = consoleOf("orbit");
  const other = consoleOf("prism");
  const person = { id: "operator-1" };
  expect(await own.shareSource("orbit", ticketId)).toEqual({
    ok: true,
    value: {
      messages: [{ id: expect.any(String), speaker: "customer", text: "Original private content" }],
    },
  });
  expect(await other.shareSource("prism", ticketId)).toMatchObject({ ok: false });
  expect(await other.shareSource("orbit", ticketId)).toMatchObject({
    error: { code: "FORBIDDEN" },
  });
  expect(await other.createShare("prism", ticketId, packet("Hello"), person)).toMatchObject({
    ok: false,
  });
  expect(
    await own.createShare("orbit", ticketId, packet("name@example.com"), person),
  ).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

  const made = await own.createShare("orbit", ticketId, packet("The approved excerpt"), person);
  if (!made.ok) throw new Error(made.error.message);
  const { token } = made.value;
  expect(await other.takeShare("prism", token)).toMatchObject({ error: { code: "NOT_FOUND" } });
  expect(await core("orbit").takeInquiryShare(token, person.id)).toMatchObject({
    error: { code: "NOT_FOUND" },
  });
  expect(await own.takeShare("orbit", token)).toEqual({
    ok: true,
    value: { messages: packet("The approved excerpt").messages },
  });
  expect(await own.takeShare("orbit", token)).toMatchObject({ error: { code: "NOT_FOUND" } });
});

it("redeems any sharing project's code once through the common door, and names the reader", async () => {
  const door = (enabled: boolean) =>
    new InquiryShares(createExecutionContext(), {
      ...testEnv,
      PII_ENCRYPTION_KEYS: keys,
      PROJECT_FEATURES: { [serviceId]: { inquiryShare: enabled } },
    });
  const person = { id: "operator-1" };
  const made = await consoleOf("orbit").createShare("orbit", ticketId, packet("Cleared"), person);
  if (!made.ok) throw new Error(made.error.message);
  const { token } = made.value;
  for (const refused of [
    await door(true).take(token, ""),
    await door(true).take("0".repeat(64), "reader-1"),
    await door(false).take(token, "reader-1"),
  ])
    expect(refused).toMatchObject({ error: { code: "NOT_FOUND" } });
  const both = await Promise.all([
    door(true).take(token, "reader-1"),
    door(true).take(token, "reader-1"),
  ]);
  expect(both.filter(({ ok }) => ok)).toEqual([
    { ok: true, value: { messages: packet("Cleared").messages } },
  ]);
  const { results } = await testEnv.DB.prepare(
    "SELECT actor_type,actor_id,target_id FROM audit_logs WHERE action='inquiry_share.redeemed'",
  ).all();
  expect(results).toEqual([{ actor_type: "admin", actor_id: "reader-1", target_id: serviceId }]);
});
