import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import type { IntakeProps, ProjectOperatorProps } from "@inquiry-platform/core";
import {
  createInquiryClient,
  createProjectOperatorClient,
  type IntakeBinding,
  type ProjectOperatorApi,
} from "@inquiry-platform/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileStore } from "../src/db/files";
import { SupportRepository } from "../src/db/support";
import { Intake } from "../src/intake";
import { ProjectOperator } from "../src/project-operator";
import { harness, seedApp, testEnv } from "./harness";

/*
 * What this pins: a project's console can work its own tickets through a
 * binding, and nothing else. The binding's props decide which projects; a
 * ticket of another project is indistinguishable from a missing one; only the
 * fields a console decides reach Core; and every change is audited as the
 * calling app and the person inside it.
 */

function operator(
  props: ProjectOperatorProps | Record<string, unknown> | undefined,
  env: object = testEnv,
) {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", { value: props });
  const entry = new ProjectOperator(ctx, env as never);
  const api: ProjectOperatorApi = {
    listDeliveryJobs: (slug) => entry.listDeliveryJobs(slug),
    retryDeliveryJob: (slug, id, operator) => entry.retryDeliveryJob(slug, id, operator),
    project: entry.project.bind(entry),
    listTickets: entry.listTickets.bind(entry),
    getTicket: entry.getTicket.bind(entry),
    attachment: entry.attachment.bind(entry),
    changeTicket: entry.changeTicket.bind(entry),
    addNote: entry.addNote.bind(entry),
    previewReply: entry.previewReply.bind(entry),
    reply: entry.reply.bind(entry),
    setSignature: entry.setSignature.bind(entry),
    setSender: entry.setSender.bind(entry),
    listTemplates: entry.listTemplates.bind(entry),
    createTemplate: entry.createTemplate.bind(entry),
    updateTemplate: entry.updateTemplate.bind(entry),
    applyTemplate: entry.applyTemplate.bind(entry),
    shareSource: entry.shareSource.bind(entry),
    createShare: entry.createShare.bind(entry),
    externalMail: entry.externalMail.bind(entry),
  };
  return { ctx, api };
}

const orbitConsole: ProjectOperatorProps = { caller: "orbit-api", projects: ["orbit"] };
const person = { id: "sub-1234" };

it("scopes failure lists and manual retries through the actual project entrypoint", async () => {
  const at = new Date().toISOString();
  for (const slug of ["orbit", "prism"]) {
    const app = await testEnv.DB.prepare("SELECT id FROM apps WHERE slug=?")
      .bind(slug)
      .first<{ id: string }>();
    await testEnv.DB.prepare(
      "INSERT INTO delivery_jobs(id,service_id,kind,state,payload,last_error,next_attempt_at,created_at,updated_at) VALUES(?,?,'notification_email','failed','{}','NOTIFICATION_FAILED',?,?,?)",
    )
      .bind(slug + "-failure", app!.id, at, at, at)
      .run();
  }
  const { api, ctx } = operator(orbitConsole);
  const own = createProjectOperatorClient(api, "orbit");
  const list = await own.listDeliveryJobs();
  expect(list.ok && list.value.items.map((row) => row.id)).toEqual(["orbit-failure"]);
  expect(await own.retryDeliveryJob("prism-failure", person)).toMatchObject({
    ok: false,
    error: { code: "NOT_FOUND" },
  });
  expect(await own.retryDeliveryJob("orbit-failure", person)).toMatchObject({ ok: true });
  await waitOnExecutionContext(ctx);
  expect(await operator(undefined).api.listDeliveryJobs("orbit")).toMatchObject({
    ok: false,
    error: { code: "FORBIDDEN" },
  });
  const audit = await testEnv.DB.prepare(
    "SELECT actor_type,actor_id FROM audit_logs WHERE action='delivery.retried'",
  ).first();
  expect(audit).toMatchObject({ actor_type: "app", actor_id: "orbit-api:sub-1234" });
});

async function contact(projectSlug: string, key: string, email?: string, name?: string) {
  const ctx = createExecutionContext();
  const props: IntakeProps = { caller: "form", projects: ["orbit", "prism"] };
  Object.defineProperty(ctx, "props", { value: props });
  const intake = new Intake(ctx, testEnv as never);
  const client = createInquiryClient({
    submitContact: intake.submitContact.bind(intake),
    submitReport: intake.submitReport.bind(intake),
    fetch: (input: RequestInfo | URL, init?: RequestInit) => intake.fetch(new Request(input, init)),
  } as IntakeBinding);
  const result = await client.createContact({
    projectSlug,
    idempotencyKey: key,
    subject: `件名 ${key}`,
    message: `本文 ${key}`,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    channel: "web_form",
  });
  await waitOnExecutionContext(ctx);
  if (!result.ok || !result.value.ticketNumber) throw new Error("fixture contact failed");
  const row = await testEnv.DB.prepare("SELECT id FROM tickets WHERE ticket_number = ?")
    .bind(result.value.ticketNumber)
    .first<{ id: string }>();
  return { id: row?.id ?? "", number: result.value.ticketNumber };
}

beforeEach(async () => {
  const h = await harness();
  await seedApp(h, "orbit");
  await seedApp(h, "prism");
});

describe("ProjectOperator: who may", () => {
  it("refuses a binding without props, and a project it was not granted", async () => {
    expect(await operator(undefined).api.project("orbit")).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(await operator(orbitConsole).api.project("prism")).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(await operator({ caller: "x", projects: [] }).api.project("orbit")).toMatchObject({
      error: { code: "FORBIDDEN" },
    });
  });

  it("answers NOT_FOUND for a granted project the platform does not know", async () => {
    const { api } = operator({ caller: "x", projects: ["ghost"] });
    expect(await api.project("ghost")).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("describes its own project", async () => {
    const result = await operator(orbitConsole).api.project("orbit");
    expect(result).toMatchObject({ ok: true, value: { slug: "orbit", signature: "" } });
  });
});

describe("ProjectOperator: its own tickets and no others", () => {
  it("lists only the project's tickets", async () => {
    await contact("orbit", "o-1", "a@example.com");
    await contact("orbit", "o-2", "b@example.com");
    await contact("prism", "p-1", "c@example.com");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const page = await client.listTickets({ status: "open" });
    expect(page.ok && page.value.total).toBe(2);
    expect(page.ok && page.value.items.map((item) => item.subject).sort()).toEqual([
      "件名 o-1",
      "件名 o-2",
    ]);
  });

  it("finds a ticket by id or by number, and hides another project's", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const theirs = await contact("prism", "p-1", "c@example.com");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");

    const byId = await client.getTicket(own.id);
    const byNumber = await client.getTicket(own.number);
    expect(byId).toMatchObject({ ok: true, value: { number: own.number, canReply: true } });
    expect(byNumber.ok && byNumber.value.id).toBe(own.id);
    expect(byId.ok && byId.value.timeline.find((item) => item.kind === "message")).toMatchObject({
      kind: "message",
      direction: "inbound",
      body: "本文 o-1",
    });

    for (const ref of [theirs.id, theirs.number, "nope"]) {
      expect(await client.getTicket(ref)).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
    }
    expect(
      await client.changeTicket(theirs.id, { revision: 0, status: "ACKNOWLEDGED" }, person),
    ).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(
      await client.addNote(theirs.id, { body: "x", idempotencyKey: "note-000001" }, person),
    ).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

describe("ProjectOperator: changes go through Core's rules", () => {
  it("moves a ticket, audits the app and the person, and refuses a stale revision", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const before = await client.getTicket(own.id);
    const revision = before.ok ? before.value.revision : -1;

    const moved = await client.changeTicket(own.id, { revision, status: "ACKNOWLEDGED" }, person);
    expect(moved).toMatchObject({
      ok: true,
      value: { status: "ACKNOWLEDGED", allowedStatuses: ["IN_PROGRESS", "RESOLVED"] },
    });

    const stale = await client.changeTicket(own.id, { revision, status: "IN_PROGRESS" }, person);
    expect(stale).toMatchObject({ ok: false, error: { code: "CONFLICT" } });

    const actors = await testEnv.DB.prepare(
      "SELECT DISTINCT actor_id FROM ticket_events WHERE ticket_id = ? AND actor_id LIKE 'orbit-api:%'",
    )
      .bind(own.id)
      .all<{ actor_id: string }>();
    expect(actors.results.map((row) => row.actor_id)).toEqual(["orbit-api:sub-1234"]);
  });

  it("refuses a field a console does not decide, and an operator id that is an address", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const { api } = operator(orbitConsole);
    expect(
      await api.changeTicket(
        "orbit",
        own.id,
        { revision: 0, service_id: "prism" } as never,
        person,
      ),
    ).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(
      await api.changeTicket("orbit", own.id, { revision: 0 }, { id: "person@example.com" }),
    ).toMatchObject({ error: { code: "FORBIDDEN" } });
  });

  it("adds an internal note that shows as a note", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const noted = await client.addNote(
      own.id,
      { body: "調査中", idempotencyKey: "note-000001" },
      person,
    );
    expect(
      noted.ok &&
        noted.value.timeline.find((item) => item.kind === "message" && item.direction === "note"),
    ).toMatchObject({
      body: "調査中",
    });
  });

  it("will not reply where there is no address", async () => {
    const own = await contact("orbit", "o-1");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const replied = await client.reply(
      own.id,
      { body: "こんにちは", idempotencyKey: "reply-000001" },
      person,
    );
    expect(replied).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
  });

  it("sets the project's own signature and leaves others alone", async () => {
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const saved = await client.setSignature("  Orbit\nhttps://orbit.example  ", person);
    expect(saved).toMatchObject({ ok: true, value: { signature: "Orbit\nhttps://orbit.example" } });
    const rows = await testEnv.DB.prepare(
      "SELECT a.slug FROM app_mail_settings m JOIN apps a ON a.id = m.app_id",
    ).all<{ slug: string }>();
    expect(rows.results.map((row) => row.slug)).toEqual(["orbit"]);
  });

  it("saves the display name with the signature, keeps it on a signature-only save, and clears it", async () => {
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    expect(
      await client.setSender({ fromName: "  Orbit Support  ", signature: "Orbit team" }, person),
    ).toMatchObject({ ok: true, value: { fromName: "Orbit Support", signature: "Orbit team" } });
    expect(await client.setSignature("Orbit crew", person)).toMatchObject({
      ok: true,
      value: { fromName: "Orbit Support", signature: "Orbit crew" },
    });
    expect(
      await client.setSender({ fromName: 'Orbit <x@evil.example>"', signature: "x" }, person),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(await client.setSender({ fromName: "", signature: "Orbit crew" }, person)).toMatchObject(
      { ok: true, value: { fromName: "" } },
    );
  });
});

describe("ProjectOperator: the project's own reply templates", () => {
  const draft = {
    key: "orbit_thanks",
    name: "お礼",
    subject: "お問い合わせについて",
    body: "{{userName}} 様\n\n{{appName}}をご利用いただきありがとうございます。\n{{answer}}",
  };

  it("creates, lists, edits and retires templates of its own project only", async () => {
    const orbit = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const created = await orbit.createTemplate(draft, person);
    expect(created).toMatchObject({ ok: true, value: { key: "orbit_thanks", isActive: true } });
    if (!created.ok) return;
    const row = await testEnv.DB.prepare(
      "SELECT a.slug FROM reply_templates t JOIN apps a ON a.id = t.app_id WHERE t.id = ?",
    )
      .bind(created.value.id)
      .first<{ slug: string }>();
    expect(row?.slug).toBe("orbit");

    // A shared template exists but is not the console's to see.
    await testEnv.DB.prepare(
      `INSERT INTO reply_templates (id, key, name, category, app_id, subject, body, include_signature, is_active, sort_order, created_at, updated_at)
       VALUES ('shared-1', 'shared_one', '共有', 'general', NULL, NULL, '共有本文', 1, 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();
    const listed = await orbit.listTemplates();
    expect(listed.ok && listed.value.map((t) => t.key)).toEqual(["orbit_thanks"]);

    const edited = await orbit.updateTemplate(
      created.value.id,
      { body: "新しい本文", subject: null },
      person,
    );
    expect(edited).toMatchObject({ ok: true, value: { body: "新しい本文", subject: null } });
    const retired = await orbit.updateTemplate(created.value.id, { isActive: false }, person);
    expect(retired).toMatchObject({ ok: true, value: { isActive: false } });
    const active = await orbit.listTemplates();
    expect(active.ok && active.value).toEqual([]);
    const all = await orbit.listTemplates({ includeInactive: true });
    expect(all.ok && all.value.length).toBe(1);

    const prism = createProjectOperatorClient(
      operator({ caller: "prism-api", projects: ["prism"] }).api,
      "prism",
    );
    expect(await prism.updateTemplate(created.value.id, { body: "x" }, person)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await orbit.updateTemplate("shared-1", { body: "x" }, person)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
  });

  it("refuses an operator id that is an address and a field it does not decide", async () => {
    const orbit = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    expect(await orbit.createTemplate(draft, { id: "a@example.com" })).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(await orbit.createTemplate({ ...draft, appId: "other" } as never, person)).toMatchObject(
      { ok: false, error: { code: "VALIDATION_ERROR" } },
    );
  });

  it("renders a template against a ticket, leaving what only a person can write", async () => {
    const own = await contact("orbit", "o-1", "a@example.com", "山田");
    const orbit = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const created = await orbit.createTemplate(draft, person);
    if (!created.ok) throw new Error("fixture template failed");
    const applied = await orbit.applyTemplate(own.number, created.value.id);
    expect(applied).toMatchObject({
      ok: true,
      value: { unresolved: ["answer"], subject: "お問い合わせについて" },
    });
    expect(applied.ok && applied.value.body.startsWith("山田 様")).toBe(true);
    expect(applied.ok && applied.value.body.includes("{{appName}}")).toBe(false);

    const other = await contact("prism", "p-1", "b@example.com");
    expect(await orbit.applyTemplate(other.id, created.value.id)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
  });

  it("will not send with another project's template", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const prism = createProjectOperatorClient(
      operator({ caller: "prism-api", projects: ["prism"] }).api,
      "prism",
    );
    const theirs = await prism.createTemplate({ ...draft, key: "prism_thanks" }, person);
    if (!theirs.ok) throw new Error("fixture template failed");
    const orbit = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    expect(
      await orbit.reply(
        own.id,
        { body: "本文", idempotencyKey: "reply-000002", templateId: theirs.value.id },
        person,
      ),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });
});

describe("ProjectOperator: who took a ticket on", () => {
  it("names the console operator who acknowledged it, in the list, the detail and the timeline", async () => {
    const own = await contact("orbit", "o-a", "a@example.com");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const before = await client.getTicket(own.id);
    expect(before.ok && before.value.assignee).toBeNull();
    const revision = before.ok ? before.value.revision : -1;
    await client.changeTicket(own.id, { revision, status: "ACKNOWLEDGED" }, person);

    const listed = await client.listTickets();
    expect(listed.ok && listed.value.items.find((t) => t.id === own.id)?.assignee).toBe("sub-1234");
    const detail = await client.getTicket(own.id);
    expect(detail.ok && detail.value.assignee).toBe("sub-1234");
    const acknowledged =
      detail.ok &&
      detail.value.timeline.find((item) => item.kind === "event" && item.type === "ACKNOWLEDGED");
    expect(acknowledged).toMatchObject({ by: "sub-1234" });
    const created =
      detail.ok &&
      detail.value.timeline.find((item) => item.kind === "event" && item.type === "TICKET_CREATED");
    expect(created).toMatchObject({ by: null });
  });

  it("does not reveal an actor recorded by another caller", async () => {
    const own = await contact("orbit", "o-b", "a@example.com");
    const first = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const before = await first.getTicket(own.id);
    await first.changeTicket(
      own.id,
      { revision: before.ok ? before.value.revision : -1, status: "ACKNOWLEDGED" },
      person,
    );
    const other = createProjectOperatorClient(
      operator({ caller: "other-console", projects: ["orbit"] }).api,
      "orbit",
    );
    const seen = await other.getTicket(own.id);
    expect(seen.ok && seen.value.assignee).toBeNull();
  });
});

describe("ProjectOperator: the person's reference", () => {
  it("gives the conversation's id as the receipt ID, not the sequential number", async () => {
    const own = await contact("orbit", "o-9", "a@example.com");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const detail = await client.getTicket(own.number);
    expect(detail.ok && detail.value.receiptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(detail.ok && detail.value.receiptId).not.toBe(own.number);
  });
});

describe("createProjectOperatorClient", () => {
  it("answers UNAVAILABLE without a binding instead of throwing", async () => {
    const client = createProjectOperatorClient(undefined, "orbit");
    expect(await client.project()).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  });
});

async function reportTicket(projectSlug: string, key: string) {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", {
    value: { caller: "form", projects: [projectSlug] },
  });
  const intake = new Intake(ctx, testEnv as never);
  const result = await intake.submitReport({
    projectSlug,
    externalReportId: key,
    targetType: "post",
    targetId: "content-1",
    reason: "spam",
    reporterEmail: "reporter@example.com",
  });
  await waitOnExecutionContext(ctx);
  if (!result.ok || !result.value.ticketNumber) throw new Error("fixture report failed");
  const row = await testEnv.DB.prepare("SELECT id FROM tickets WHERE ticket_number = ?")
    .bind(result.value.ticketNumber)
    .first<{ id: string }>();
  return row?.id ?? "";
}

const reportStatus = (ticketId: string) =>
  testEnv.DB.prepare(
    "SELECT r.status FROM reports r JOIN ticket_sources s ON s.source_id = r.id AND s.source_type = 'report' WHERE s.ticket_id = ?",
  )
    .bind(ticketId)
    .first<string>("status");

describe("ProjectOperator: a report is decided on the report", () => {
  it("resolves, closes and reopens a report ticket through the report's own rules", async () => {
    const id = await reportTicket("orbit", "report-1");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const opened = await client.getTicket(id);
    expect(opened).toMatchObject({
      ok: true,
      value: { status: "NEW", source: "report" },
    });
    if (!opened.ok) return;
    expect(opened.value.allowedStatuses).toContain("RESOLVED");

    const unchosen = await client.changeTicket(
      id,
      { revision: opened.value.revision, status: "RESOLVED" },
      person,
    );
    expect(unchosen).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_ERROR" },
    });

    const resolved = await client.changeTicket(
      id,
      {
        revision: opened.value.revision,
        status: "RESOLVED",
        resolution: "RESOLVED",
      },
      person,
    );
    expect(resolved).toMatchObject({
      ok: true,
      value: { status: "RESOLVED", resolution: "CONTENT_REMOVED" },
    });
    expect(await reportStatus(id)).toBe("actioned");
    if (!resolved.ok) return;
    expect(resolved.value.allowedStatuses).toEqual(["CLOSED", "IN_PROGRESS"]);

    const closed = await client.changeTicket(
      id,
      { revision: resolved.value.revision, status: "CLOSED" },
      person,
    );
    expect(closed).toMatchObject({ ok: true, value: { status: "CLOSED" } });
    expect(await reportStatus(id)).toBe("closed");
    if (!closed.ok) return;

    const reopened = await client.changeTicket(
      id,
      { revision: closed.value.revision, status: "IN_PROGRESS" },
      person,
    );
    expect(reopened).toMatchObject({
      ok: true,
      value: { status: "IN_PROGRESS", resolution: null },
    });
    expect(await reportStatus(id)).toBe("reviewing");
    if (!reopened.ok) return;

    const dismissed = await client.changeTicket(
      id,
      {
        revision: reopened.value.revision,
        status: "RESOLVED",
        resolution: "NO_ACTION_REQUIRED",
      },
      person,
    );
    expect(dismissed).toMatchObject({
      ok: true,
      value: { status: "RESOLVED", resolution: "NO_ACTION_REQUIRED" },
    });

    const audit = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE action LIKE 'report.%' AND actor_id = 'orbit-api:sub-1234'",
    ).first<number>("n");
    expect(audit).toBeGreaterThan(0);
  });

  it("refuses a stale revision and leaves the report alone", async () => {
    const id = await reportTicket("orbit", "report-2");
    const client = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const stale = await client.changeTicket(
      id,
      { revision: 9999, status: "RESOLVED", resolution: "RESOLVED" },
      person,
    );
    expect(stale).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(await reportStatus(id)).toBe("open");
  });
});

describe("ProjectOperator: seeing and choosing a reply's To, Cc and subject", () => {
  afterEach(() => vi.unstubAllGlobals());

  function mailed() {
    const sent: Array<{ to: string[]; cc?: string[]; subject: string; from: string }> = [];
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ id: `resend-${sent.length}` });
    });
    return sent;
  }
  const editing: ProjectOperatorProps = { ...orbitConsole, allowReplyOverrides: true };
  const env = { ...testEnv, MAIL_API_KEY: "test-key" };

  it("previews what a reply would get, and the reply gets exactly that", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const sent = mailed();
    const client = createProjectOperatorClient(operator(orbitConsole, env).api, "orbit");
    const preview = await client.previewReply(own.id);
    if (!preview.ok) throw new Error(preview.error.message);
    expect(preview.value).toMatchObject({
      to: ["a@example.com"],
      cc: [],
      overridesAllowed: false,
    });
    expect(preview.value.from).toMatch(/<support@example\.com>$/);
    const replied = await client.reply(
      own.id,
      { body: "確認します", idempotencyKey: "reply-pv-0001" },
      person,
    );
    expect(replied.ok).toBe(true);
    expect(sent[0]).toMatchObject({
      from: preview.value.from,
      to: preview.value.to,
      subject: preview.value.subject,
    });
    // Another project's ticket is not there to preview.
    const other = await contact("prism", "p-1", "b@example.com");
    expect(await client.previewReply(other.id)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
  });

  it("sends with the operator's To, Cc and subject when the binding allows it", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const sent = mailed();
    const client = createProjectOperatorClient(operator(editing, env).api, "orbit");
    const preview = await client.previewReply(own.id);
    expect(preview.ok && preview.value.overridesAllowed).toBe(true);
    const replied = await client.reply(
      own.id,
      {
        body: "確認します",
        idempotencyKey: "reply-ov-0001",
        to: ["a@example.com", "b@example.com"],
        cc: ["c@example.com"],
        subject: "ご質問の件",
      },
      person,
    );
    if (!replied.ok) throw new Error(replied.error.message);
    expect(sent[0]).toMatchObject({
      to: ["a@example.com", "b@example.com"],
      cc: ["c@example.com"],
      subject: "ご質問の件",
    });
    expect(
      replied.value.timeline.find(
        (item) => item.kind === "message" && item.direction === "outbound",
      ),
    ).toMatchObject({
      recipient: "a@example.com, b@example.com, c@example.com",
    });
    const audit = await testEnv.DB.prepare(
      "SELECT metadata_json AS metadata FROM audit_logs WHERE action='support.reply_sent'",
    ).first<{ metadata: string }>();
    expect(audit?.metadata).not.toContain("@");
    expect(JSON.parse(audit?.metadata ?? "{}")).toMatchObject({
      overridden: "to,cc,subject",
      to: 2,
      cc: 1,
    });
  });

  it("makes an operator's subject the conversation's, and shows each mail's subject", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const sent = mailed();
    const client = createProjectOperatorClient(operator(editing, env).api, "orbit");
    const replied = await client.reply(
      own.id,
      { body: "確認します", idempotencyKey: "reply-sj-0001", subject: "ご質問の件" },
      person,
    );
    if (!replied.ok) throw new Error(replied.error.message);
    expect(replied.value.mailSubject).toBe("ご質問の件");
    const messages = replied.value.timeline.filter((item) => item.kind === "message");
    expect(messages.find((item) => item.direction === "outbound")).toMatchObject({
      subject: "ご質問の件",
    });
    // A form submission is not a mail: it has no subject of its own.
    expect(messages.find((item) => item.direction === "inbound")).toMatchObject({ subject: null });
    const page = await client.listTickets();
    if (!page.ok) throw new Error(page.error.message);
    expect(page.value.items.find((item) => item.id === own.id)?.mailSubject).toBe("ご質問の件");
    // The next reply, and its preview, answer it.
    const preview = await client.previewReply(own.id);
    expect(preview.ok && preview.value.subject).toBe("Re: ご質問の件");
    expect(
      (await client.reply(own.id, { body: "続きです", idempotencyKey: "reply-sj-0002" }, person))
        .ok,
    ).toBe(true);
    expect(sent[1]?.subject).toBe("Re: ご質問の件");
  });

  it("refuses too many addresses, a malformed one and the support address", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const sent = mailed();
    const api = operator(editing, env).api;
    const many = (n: number) => Array.from({ length: n }, (_, i) => `p${i}@example.com`);
    for (const overrides of [
      { to: many(6) },
      { cc: many(11) },
      { to: ["a@example.com\r\nBcc: x@attacker.example"] },
      { cc: ["support@example.com"] },
      { subject: "x".repeat(201) },
    ]) {
      expect(
        await api.reply(
          "orbit",
          own.id,
          { body: "本文", idempotencyKey: "reply-ov-0002", ...overrides },
          person,
        ),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    }
    expect(sent).toHaveLength(0);
  });
});

describe("ProjectOperator: replying from another of the project's addresses", () => {
  afterEach(() => vi.unstubAllGlobals());

  function mailed() {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ id: `resend-${sent.length}` });
    });
    return sent;
  }

  async function envWithSenders() {
    const app = await testEnv.DB.prepare("SELECT id FROM apps WHERE slug='orbit'").first<{
      id: string;
    }>();
    return {
      ...testEnv,
      MAIL_API_KEY_ORBIT: "test-project-key",
      PROJECT_MAIL_PROVIDERS: {
        [app!.id]: {
          apiKeyBinding: "MAIL_API_KEY_ORBIT",
          supportEmail: "support@orbit.example",
          senderAddresses: ["team@orbit.example"],
          senderDomains: ["staff.orbit.example"],
        },
      },
    };
  }

  const editing: ProjectOperatorProps = { ...orbitConsole, allowReplyOverrides: true };

  it("sends from a listed sender with its signature, Reply-To following it", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const env = await envWithSenders();
    const sent = mailed();
    const client = createProjectOperatorClient(operator(editing, env).api, "orbit");
    const replied = await client.reply(
      own.id,
      {
        body: "確認します",
        idempotencyKey: "reply-fr-0001",
        from: { address: "taro@staff.orbit.example", name: "Taro | Orbit" },
        signature: "Taro\ntaro@staff.orbit.example",
      },
      person,
    );
    if (!replied.ok) throw new Error(replied.error.message);
    expect(sent[0]).toMatchObject({
      from: "Taro | Orbit <taro@staff.orbit.example>",
      reply_to: "taro@staff.orbit.example",
    });
    expect(String(sent[0]?.text)).toContain("Taro\ntaro@staff.orbit.example");
    expect(
      replied.value.timeline.find(
        (item) => item.kind === "message" && item.direction === "outbound",
      ),
    ).toMatchObject({ sender: "taro@staff.orbit.example" });
    const audit = await testEnv.DB.prepare(
      "SELECT metadata_json AS metadata FROM audit_logs WHERE action='support.reply_sent'",
    ).first<{ metadata: string }>();
    expect(audit?.metadata).not.toContain("@");
    expect(JSON.parse(audit?.metadata ?? "{}")).toMatchObject({ overridden: "from,signature" });

    // Without overrides it is the project's support address, as before.
    expect(
      (await client.reply(own.id, { body: "続き", idempotencyKey: "reply-fr-0002" }, person)).ok,
    ).toBe(true);
    expect(sent[1]).toMatchObject({ reply_to: "support@orbit.example" });
    expect(String(sent[1]?.from)).toMatch(/<support@orbit\.example>$/);
  });

  it("refuses an unlisted sender, a bad name, an empty signature, and a binding without overrides", async () => {
    const own = await contact("orbit", "o-1", "a@example.com");
    const env = await envWithSenders();
    const sent = mailed();
    const send = (extra: Record<string, unknown>, props = editing) =>
      operator(props, env).api.reply(
        "orbit",
        own.id,
        { body: "本文", idempotencyKey: `reply-fr-${Math.random()}`, ...extra },
        person,
      );
    expect(await send({ from: { address: "someone@orbit.example" } })).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(await send({ from: { address: "a@example.com" } })).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(
      await send({ from: { address: "team@orbit.example", name: "Team\r\nBcc: x@example.com" } }),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(await send({ signature: "   " })).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_ERROR" },
    });
    expect(await send({ signature: "x".repeat(2001) })).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_ERROR" },
    });
    expect(await send({ from: { address: "team@orbit.example" } }, orbitConsole)).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(sent).toHaveLength(0);
  });
});

describe("ProjectOperator: files and services without an app", () => {
  async function attach(ticketId: string, contentType: string, text: string) {
    const db = testEnv.DB;
    const message = await db
      .prepare(
        "SELECT m.id, m.thread_id FROM support_messages m JOIN tickets t ON t.id = ? JOIN ticket_sources s ON s.ticket_id = t.id AND s.source_type = 'support' AND s.source_id = m.thread_id",
      )
      .bind(ticketId)
      .first<{ id: string; thread_id: string }>();
    if (!message) throw new Error("fixture has no message");
    const id = crypto.randomUUID();
    const key = FileStore.supportKey(message.thread_id, message.id, id);
    const stored = await new FileStore(testEnv.PRIVATE_FILES).put(
      key,
      new TextEncoder().encode(text),
      contentType,
    );
    await new SupportRepository(db)
      .attachmentStatement({
        id,
        messageId: message.id,
        r2Key: key,
        contentType,
        originalFilename: "note.txt",
        ...stored,
      })
      .run();
    return id;
  }

  it("lists a mail's files and serves them to its own project only", async () => {
    const mine = await contact("orbit", "k-1", "a@example.com");
    const theirs = await contact("prism", "k-2", "b@example.com");
    const id = await attach(mine.id, "text/plain", "hello");
    const page = await attach(mine.id, "text/html", "<script>1</script>");
    const other = await attach(theirs.id, "text/plain", "secret");
    const own = createProjectOperatorClient(operator(orbitConsole).api, "orbit");
    const ticket = await own.getTicket(mine.number);
    const files =
      ticket.ok &&
      ticket.value.timeline.flatMap((item) =>
        item.kind === "message" ? (item.attachments ?? []) : [],
      );
    expect(files).toContainEqual({ id, filename: "note.txt" });

    const file = await own.attachment(mine.number, id);
    expect([file.status, await file.text()]).toEqual([200, "hello"]);
    expect(file.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await own.attachment(mine.id, page);
    expect(html.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(html.headers.get("Content-Disposition")).toMatch(/^attachment/);
    await html.body?.cancel();

    // Another project's file, ticket or binding: all the same answer.
    expect((await own.attachment(mine.id, other)).status).toBe(404);
    expect((await own.attachment(theirs.id, other)).status).toBe(404);
    expect((await operator(undefined).api.attachment("orbit", mine.id, id)).status).toBe(404);
    expect((await operator(orbitConsole).api.attachment("prism", theirs.id, other)).status).toBe(
      404,
    );
  });

  it("works a service that has no app, when the binding names it", async () => {
    const ticket = await contact("orbit", "k-3", "c@example.com");
    const db = testEnv.DB;
    await db
      .prepare("INSERT INTO services(id, name, slug, is_active) VALUES ('desk', 'Desk', 'desk', 1)")
      .run();
    await db.prepare("UPDATE tickets SET service_id = 'desk' WHERE id = ?").bind(ticket.id).run();
    const { api } = operator({ caller: "desk-api", projects: ["desk", "unassigned"] });
    const desk = createProjectOperatorClient(api, "desk");
    expect(await desk.project()).toMatchObject({ ok: true, value: { slug: "desk", name: "Desk" } });
    expect(await desk.getTicket(ticket.number)).toMatchObject({ ok: true });
    expect(await desk.setSignature("x", person)).toMatchObject({ ok: false });
    expect(await operator(orbitConsole).api.project("desk")).toMatchObject({
      error: { code: "FORBIDDEN" },
    });
    expect(await api.project("unassigned")).toMatchObject({ error: { code: "NOT_FOUND" } });
    await db.prepare("UPDATE services SET is_active = 0 WHERE id = 'desk'").run();
    expect(await api.project("desk")).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});
