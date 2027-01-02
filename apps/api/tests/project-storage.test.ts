import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { parseInboundEmail } from "@inquiry-platform/mail-parser";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SupportRepository } from "../src/db/support";
import { dispatchExternalMailEvents } from "../src/domain/external-mail-events";
import { ExternalMailImports } from "../src/domain/external-mail-imports";
import { ExternalMailOutbound } from "../src/domain/external-mail-outbound";
import { expireExternalMailBodies } from "../src/domain/external-mail-retention";
import { Scope } from "../src/domain/scope";
import { TicketService } from "../src/domain/ticket-service";
import { putReportEvidence } from "../src/evidence";
import { Intake } from "../src/intake";
import { ProjectOperator } from "../src/project-operator";
import { buildServices } from "../src/services";
import { aggregateDatabase, ProjectRegistry } from "../src/storage/database";
import {
  type SchemaObject,
  type StorageSchema,
  sealStorageSql,
  storageMigration,
} from "../src/storage/migration";
import {
  rewriteIdentifiers,
  storageTables,
  tableNames,
  validatePrefix,
} from "../src/storage/schema";
import { type Harness, harness, reset, seedApp, splitMigration, testEnv } from "./harness";

let h: Harness;
let schema: StorageSchema;
const db = testEnv.DB;
const actor = { type: "admin" as const, id: "operator-1" };
const order = [
  "ticket_relations",
  "ticket_reports",
  "ticket_events",
  "ticket_messages",
  "ticket_sources",
  "tickets",
  "report_operations",
  "report_attachments",
  "report_events",
  "reports",
  "support_thread_redirects",
  "support_reply_sends",
  "support_reply_attempts",
  "support_drafts",
  "support_attachments",
  "support_messages",
  "support_threads",
] as const;
async function execute(sql: string) {
  return db.batch<Record<string, unknown>>(splitMigration(sql).map((s) => db.prepare(s)));
}
async function plan(slug: string) {
  return storageMigration(schema, { slug, prefix: `p_${slug}` });
}
async function activate(slug: string) {
  const m = await plan(slug);
  await execute(m.prepare);
  await execute(m.copy);
  const verified = await execute(m.verify);
  expect(verified.flatMap((r) => r.results).every((r) => r.mismatches === 0)).toBe(true);
  await execute(m.cutover);
  return m;
}
function bind<T>(Entry: new (ctx: ExecutionContext, env: never) => T, projects: string[]) {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", { value: { caller: "console", projects } });
  return { entry: new Entry(ctx, testEnv as never), ctx };
}
const contact = (projectSlug: string, key = "request-1") => ({
  projectSlug,
  idempotencyKey: key,
  subject: "A question",
  message: `private ${projectSlug}`,
  channel: "app" as const,
});
const report = (projectSlug: string, key = "same-external-key") => ({
  projectSlug,
  externalReportId: key,
  targetType: "post",
  targetId: "content-1",
  reason: "spam",
  description: `private report ${projectSlug}`,
});

beforeAll(async () => {
  h = await harness();
  const objects = (
    await db
      .prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL")
      .all<SchemaObject>()
  ).results;
  const columns = {} as StorageSchema["columns"];
  for (const table of storageTables)
    columns[table] = (
      await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()
    ).results.map((r) => r.name);
  schema = { objects, columns };
});
beforeEach(async () => {
  // Retain the generated schema between tests, clear its children before parents.
  const tables = new Set(
    (
      await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>()
    ).results.map((r) => r.name),
  );
  for (const slug of ["orbit", "prism", "unassigned"])
    for (const table of order) {
      const physical = tableNames(`p_${slug}`)[table];
      if (tables.has(physical)) await db.prepare(`DELETE FROM ${physical}`).run();
    }
  await db.prepare("DELETE FROM project_storage").run();
  await db.prepare("DELETE FROM project_record_ids").run();
  await reset();
  await seedApp(h, "orbit");
  await seedApp(h, "prism");
});

describe("project storage migration", () => {
  it("creates a verified standalone report in an already active project without creating support data", async () => {
    await activate("orbit");
    const appId = await db.prepare("SELECT id FROM apps WHERE slug='orbit'").first<string>("id");
    if (!appId) throw new Error("Missing project fixture");
    const ctx = createExecutionContext();
    Object.defineProperty(ctx, "props", { value: { caller: "console", projects: ["orbit"] } });
    const intake = new Intake(ctx, {
      ...testEnv,
      PROJECT_FEATURES: {
        [appId]: {
          inquiry: { enabled: false },
          report: {
            turnstile: {
              secretBinding: "TURNSTILE_SECRET_ORBIT",
              hostnames: ["form.example.com"],
              action: "report",
              trustedCallers: ["console"],
            },
          },
        },
      },
    });
    const submitted = await intake.submitReport(report("orbit"));
    if (!submitted.ok) throw new Error(submitted.error.message);
    expect(await intake.submitReport(report("orbit"))).toMatchObject({
      ok: true,
      value: { ...submitted.value, duplicate: true },
    });
    await waitOnExecutionContext(ctx);
    expect(await db.prepare("SELECT id,type FROM p_orbit_cases").first()).toEqual({
      id: submitted.value.reportId,
      type: "REPORT",
    });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM p_orbit_support_tickets").first("n")).toBe(
      0,
    );
    expect(await db.prepare("SELECT source_id FROM intake_verifications").first("source_id")).toBe(
      submitted.value.reportId,
    );
  });

  it("preserves every column, stable IDs, histories and retry keys, and is replay-safe", async () => {
    const old = await h.support.createThread(
      {
        appSlug: "orbit",
        source: "web_form",
        requesterEmail: "person@example.com",
        subject: "Before",
        bodyText: "private",
        providerMessageId: "form-before",
      },
      actor,
    );
    expect(old.ok).toBe(true);
    if (!old.ok) return;
    await h.reply.saveDraft({ threadId: old.value.id, bodyText: "draft" });
    await h.support.addInternalNote({ threadId: old.value.id, bodyText: "staff-only" }, actor);
    await h.reports.create(
      {
        appSlug: "orbit",
        externalReportId: "old-report",
        contentType: "post",
        reasonCode: "spam",
        detail: "evidence text",
        priority: "normal",
      },
      actor,
    );
    const m = await activate("orbit");
    await execute(m.prepare);
    await execute(m.copy);
    await execute(m.cutover);
    const services = buildServices(testEnv, () => undefined);
    const found = await services.support.detail(old.value.id);
    expect(found.ok && found.value.messages.map((r) => r.bodyText)).toEqual([
      "private",
      "staff-only",
    ]);
    expect(await services.reply.getDraft(old.value.id)).toMatchObject({
      ok: true,
      value: { bodyText: "draft" },
    });
    expect(await db.prepare("SELECT COUNT(*) n FROM support_threads").first("n")).toBe(2);
    expect(await db.prepare("SELECT COUNT(*) n FROM p_orbit_support_tickets").first("n")).toBe(2);
  });

  it("reuses an accepted or failed legacy provider key after cutover without a new delivery identity", async () => {
    const created = await h.support.createThread(
      {
        appSlug: "orbit",
        source: "email",
        requesterEmail: "person@example.com",
        subject: "Before",
        bodyText: "first",
      },
      actor,
    );
    if (!created.ok) throw new Error("fixture");
    h.mail.failNext = true;
    const send = {
      threadId: created.value.id,
      bodyText: "answer",
      idempotencyKey: "legacy-send-key",
    };
    expect((await h.reply.send(send, actor)).ok).toBe(false);
    await activate("orbit");
    const scoped = await harness({ database: await new ProjectRegistry(db).forSlug("orbit") });
    expect((await scoped.reply.send(send, actor)).ok).toBe(true);
    expect(scoped.mail.sent[0]?.idempotencyKey).toBe("legacy-send-key");
    expect((await scoped.reply.send(send, actor)).ok).toBe(true);
    expect(scoped.mail.sent).toHaveLength(1);
  });

  it("copies while intake continues, including existing parents not yet backfilled", async () => {
    const old = await h.support.createThread(
      { appSlug: "orbit", source: "email", subject: "Before", bodyText: "first" },
      actor,
    );
    if (!old.ok) throw new Error("fixture");
    const m = await plan("orbit");
    await execute(m.prepare);
    await h.support.addMessage(
      { threadId: old.value.id, direction: "inbound", bodyText: "during" },
      actor,
    );
    const during = bind(Intake, ["orbit"]);
    expect(await during.entry.submitContact(contact("orbit", "during"))).toMatchObject({
      ok: true,
    });
    await waitOnExecutionContext(during.ctx);
    await execute(m.copy);
    await execute(m.copy);
    const checks = await execute(m.verify);
    expect(checks.flatMap((r) => r.results).every((r) => r.mismatches === 0)).toBe(true);
    await execute(m.cutover);
    expect(
      await db
        .prepare("SELECT body_text FROM p_orbit_support_messages WHERE thread_id=? ORDER BY rowid")
        .bind(old.value.id)
        .all(),
    ).toMatchObject({ results: [{ body_text: "first" }, { body_text: "during" }] });
    await expect(
      h.support.addMessage(
        { threadId: old.value.id, direction: "inbound", bodyText: "stale" },
        actor,
      ),
    ).resolves.toMatchObject({ ok: false });
  });

  it("repairs a mirrored child update deferred until its new parent is copied", async () => {
    const source = await h.support.createThread(
      { appSlug: "orbit", source: "email", subject: "Source", bodyText: "first" },
      actor,
    );
    const target = await h.support.createThread(
      { appSlug: "orbit", source: "email", subject: "Target", bodyText: "target" },
      actor,
    );
    if (!source.ok || !target.ok) throw new Error("fixture");
    const m = await plan("orbit");
    await execute(m.prepare);
    await db
      .prepare("INSERT INTO p_orbit_support_tickets SELECT * FROM support_threads WHERE id=?")
      .bind(source.value.id)
      .run();
    await db
      .prepare(
        "INSERT INTO p_orbit_support_messages SELECT * FROM support_messages WHERE thread_id=?",
      )
      .bind(source.value.id)
      .run();
    await db
      .prepare("UPDATE support_messages SET thread_id=? WHERE thread_id=?")
      .bind(target.value.id, source.value.id)
      .run();
    await execute(m.copy);
    await execute(m.cutover);
    expect(
      await db
        .prepare("SELECT COUNT(*) n FROM p_orbit_support_messages WHERE thread_id=?")
        .bind(target.value.id)
        .first("n"),
    ).toBe(2);
  });

  it("refuses schema drift instead of silently omitting an unknown column", async () => {
    const incompatible = {
      ...schema,
      columns: { ...schema.columns, support_messages: schema.columns.support_messages.slice(1) },
    };
    const migration = storageMigration(incompatible, { slug: "orbit", prefix: "p_orbit" });
    await expect(execute(migration.prepare)).rejects.toThrow();
    expect(await db.prepare("SELECT state FROM project_storage").first()).toBeNull();
  });

  it("refuses cutover on missing data and rolls back the whole batch, then recovers", async () => {
    await h.support.createThread(
      { appSlug: "orbit", source: "email", subject: "Before", bodyText: "first" },
      actor,
    );
    const m = await plan("orbit");
    await execute(m.prepare);
    await expect(execute(m.cutover)).rejects.toThrow();
    expect(await db.prepare("SELECT state FROM project_storage").first("state")).toBe("copying");
    for (const table of storageTables) {
      let changed = 1;
      while (changed) changed = (await execute(m.backfill(table, 1)))[0]?.meta.changes ?? 0;
    }
    await execute(m.cutover);
    expect(await db.prepare("SELECT state FROM project_storage").first("state")).toBe("active");
  });
});

describe("partitioned entrypoints", () => {
  beforeEach(async () => {
    await activate("orbit");
    await activate("prism");
  });

  it("isolates writes and per-project idempotency keys through the unchanged Intake SDK contract", async () => {
    for (const slug of ["orbit", "prism"]) {
      const { entry, ctx } = bind(Intake, [slug]);
      expect(await entry.submitContact(contact(slug))).toMatchObject({
        ok: true,
        value: { duplicate: false },
      });
      expect(await entry.submitReport(report(slug))).toMatchObject({
        ok: true,
        value: { duplicate: false },
      });
      expect(await entry.submitReport(report(slug))).toMatchObject({
        ok: true,
        value: { duplicate: true },
      });
      expect(await entry.submitContact(contact(slug))).toMatchObject({
        ok: true,
        value: { duplicate: true },
      });
      await waitOnExecutionContext(ctx);
    }
    expect(await db.prepare("SELECT COUNT(*) n FROM support_threads").first("n")).toBe(0);
    expect(await db.prepare("SELECT COUNT(*) n FROM tickets").first("n")).toBe(0);
    for (const slug of ["orbit", "prism"]) {
      expect(
        await db.prepare(`SELECT COUNT(*) n FROM p_${slug}_moderation_reports`).first("n"),
      ).toBe(1);
      const bodies = JSON.stringify(
        (await db.prepare(`SELECT * FROM p_${slug}_support_messages`).all()).results,
      );
      expect(bodies).toContain(`private ${slug}`);
      expect(bodies).not.toContain(`private ${slug === "orbit" ? "prism" : "orbit"}`);
    }
  });

  it("copies tickets out of each project's own tables", async () => {
    const { entry } = bind(Intake, ["orbit", "prism"]);
    for (const slug of ["orbit", "prism"]) {
      expect((await entry.submitContact(contact(slug))).ok).toBe(true);
      expect((await entry.submitReport(report(slug))).ok).toBe(true);
    }
    const sent: Array<{ project: string; channel: string }> = [];
    const apps = await db.prepare("SELECT id,slug FROM apps").all<{ id: string; slug: string }>();
    const services = buildServices(
      {
        ...testEnv,
        TICKET_PROJECTS: Object.fromEntries(
          apps.results.map(({ id, slug }) => [id, { project: slug, name: slug }]),
        ),
        TICKET_PLATFORM: {
          describe: async () => ({ ok: false, error: { code: "NOT_FOUND", message: "" } }),
          putProject: async () => ({ ok: true, value: null }),
          importV1: async ({ project, channel }: { project: string; channel: string }) => {
            sent.push({ project, channel });
            return { ok: true, value: { outcome: "imported" } };
          },
        },
      } as never,
      () => {},
    );
    await services.mirror.run();
    await services.mirror.run();
    expect(sent.map(({ project, channel }) => `${project} ${channel}`).sort()).toEqual([
      "orbit report",
      "orbit web_form",
      "prism report",
      "prism web_form",
    ]);
  });
  it("enforces props, ID isolation, listing pagination, notes, audit and old ProjectOperator methods", async () => {
    const one = bind(Intake, ["orbit"]);
    const two = bind(Intake, ["prism"]);
    const a = await one.entry.submitContact(contact("orbit"));
    const b = await two.entry.submitContact(contact("prism"));
    if (!a.ok || !b.ok) throw new Error("fixtures");
    await waitOnExecutionContext(one.ctx);
    await waitOnExecutionContext(two.ctx);
    const operator = bind(ProjectOperator, ["orbit"]).entry;
    expect(await operator.getTicket("orbit", b.value.ticketNumber ?? "")).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await operator.getTicket("prism", b.value.ticketNumber ?? "")).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    const list = await operator.listTickets("orbit", {});
    expect(list.ok && list.value.total).toBe(1);
    const detail = await operator.getTicket("orbit", a.value.ticketNumber ?? "");
    if (!detail.ok) throw new Error(JSON.stringify(detail));
    expect(
      await operator.addNote(
        "orbit",
        detail.value.id,
        { body: "internal-only", idempotencyKey: "note-1" },
        { id: "person-1" },
      ),
    ).toMatchObject({ ok: true });
    const all = buildServices(testEnv, () => undefined);
    const page = await all.tickets.list({ limit: 1 });
    expect(page.ok && page.value.total).toBe(2);
    expect(page.ok && page.value.items.length).toBe(1);
    expect(await one.entry.submitContact(contact("prism"))).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(await bind(Intake, ["unknown"]).entry.submitContact(contact("unknown"))).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await db.prepare("SELECT COUNT(*) n FROM delivery_jobs").first("n")).toBe(2);
  });

  it("preserves project mail settings, separates provider keys and never mails internal notes", async () => {
    const keys: string[] = [];
    for (const slug of ["orbit", "prism"]) {
      const scoped = await harness({ database: await new ProjectRegistry(db).forSlug(slug) });
      const app = await db
        .prepare("SELECT id FROM apps WHERE slug=?")
        .bind(slug)
        .first<{ id: string }>();
      if (!app) throw new Error("fixture");
      await db
        .prepare(
          "INSERT INTO app_mail_settings(app_id,signature_text,support_email,from_name,updated_at) VALUES(?,?,?,?,?)",
        )
        .bind(app.id, `${slug} signature`, `${slug}@example.com`, slug, new Date().toISOString())
        .run();
      const created = await scoped.support.createThread(
        {
          appSlug: slug,
          source: "email",
          requesterEmail: "person@example.com",
          subject: "Question",
          bodyText: "first",
        },
        actor,
      );
      if (!created.ok) throw new Error("fixture");
      expect(
        (
          await scoped.support.addInternalNote(
            { threadId: created.value.id, bodyText: "internal-only" },
            actor,
          )
        ).ok,
      ).toBe(true);
      expect(scoped.mail.sent).toHaveLength(0);
      expect(
        (
          await scoped.reply.send(
            { threadId: created.value.id, bodyText: "answer", idempotencyKey: "same-send-key" },
            actor,
          )
        ).ok,
      ).toBe(true);
      const mail = scoped.mail.sent[0];
      expect(mail?.from).toBe(`${slug} <${slug}@example.com>`);
      expect(mail?.text).toContain(`${slug} signature`);
      expect(mail?.text).not.toContain("internal-only");
      keys.push(mail?.idempotencyKey ?? "");
    }
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("routes replies from a shared mailbox by verified sender and retains evidence ownership", async () => {
    const scoped = await harness({ database: await new ProjectRegistry(db).forSlug("orbit") });
    const thread = await scoped.support.createThread(
      {
        appSlug: "orbit",
        source: "email",
        requesterEmail: "person@example.com",
        subject: "Question",
        bodyText: "first",
      },
      actor,
    );
    if (!thread.ok) throw new Error("fixture");
    const root = buildServices(testEnv, () => undefined);
    expect(
      await root.support.ingestInboundEmail(
        {
          from: "person@example.com",
          subject: `Re: [受付ID:${thread.value.id}]`,
          bodyText: "followup",
          messageId: "<shared@example.com>",
        },
        { type: "email" },
      ),
    ).toMatchObject({ ok: true, value: { threadId: thread.value.id, newThread: false } });
    expect(await db.prepare("SELECT COUNT(*) n FROM p_orbit_support_messages").first("n")).toBe(2);
    expect(await db.prepare("SELECT COUNT(*) n FROM p_prism_support_messages").first("n")).toBe(0);
    const created = await bind(Intake, ["orbit"]).entry.submitReport(report("orbit"));
    if (!created.ok) throw new Error("fixture");
    const request = () =>
      new Request("https://internal/internal/reports/x/attachments", {
        method: "PUT",
        headers: { "content-type": "image/png" },
        body: new Uint8Array([1, 2, 3]),
      });
    expect((await putReportEvidence(testEnv, created.value.reportId, request())).status).toBe(201);
    const attachment = await db
      .prepare("SELECT r2_key FROM p_orbit_moderation_evidence")
      .first<{ r2_key: string }>();
    expect(attachment?.r2_key).toContain("/moderation/");
    expect(
      (
        await bind(Intake, ["prism"]).entry.fetch(
          new Request(`https://internal/internal/reports/${created.value.reportId}/attachments`, {
            method: "PUT",
            body: new Uint8Array([1]),
          }),
        )
      ).status,
    ).toBe(404);
    const scope = await Scope.resolve(db, { scope: { services: ["prism"] } });
    expect(
      await aggregateDatabase(new ProjectRegistry(db), scope)
        .prepare("SELECT COUNT(*) n FROM reports")
        .first("n"),
    ).toBe(0);
  });

  it("blocks cross-owner rows, foreign keys, ambiguous IDs and aggregate writes", async () => {
    const entry = bind(Intake, ["orbit"]).entry;
    await entry.submitContact(contact("orbit"));
    const row = await db
      .prepare("SELECT * FROM p_orbit_support_tickets")
      .first<{ id: string; app_id: string }>();
    if (!row) throw new Error("fixture");
    const registry = new ProjectRegistry(db);
    const prism = await registry.forSlug("prism");
    const repo = new SupportRepository(prism);
    await expect(
      repo
        .insertThreadStatement({
          id: "wrong-owner",
          appId: row.app_id,
          source: "internal",
          subject: "x",
          at: new Date().toISOString(),
        })
        .run(),
    ).rejects.toThrow(/Ownership/);
    await expect(
      repo
        .insertThreadStatement({
          id: row.id,
          source: "internal",
          subject: "x",
          at: new Date().toISOString(),
        })
        .run(),
    ).rejects.toThrow(/Collision/);
    await expect(
      repo
        .insertMessageStatement({
          id: "cross-child",
          threadId: row.id,
          direction: "inbound",
          bodyText: "x",
          at: new Date().toISOString(),
        })
        .run(),
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      aggregateDatabase(registry).prepare("UPDATE tickets SET subject='oops'").run(),
    ).rejects.toThrow(/ReadOnly/);
    await expect(registry.forSlug("unregistered")).rejects.toThrow();
    expect(() => validatePrefix("p_x; DROP TABLE tickets")).toThrow();
    expect(
      rewriteIdentifiers("SELECT * FROM reports WHERE detail='reports' -- reports", {
        reports: "p_x_moderation_reports",
      }),
    ).toBe("SELECT * FROM p_x_moderation_reports WHERE detail='reports' -- reports");
  });

  it("seals all legacy writes only after every service has active storage", async () => {
    await expect(execute(sealStorageSql())).rejects.toThrow();
    expect(
      await db
        .prepare("SELECT value FROM platform_settings WHERE key='project_storage_required'")
        .first(),
    ).toBeNull();
    await activate("unassigned");
    await execute(sealStorageSql());
    expect(
      await db
        .prepare("SELECT value FROM platform_settings WHERE key='project_storage_required'")
        .first("value"),
    ).toBe("1");
    const input = {
      id: "stale",
      source: "internal" as const,
      subject: "old Worker",
      at: new Date().toISOString(),
    };
    await expect(new SupportRepository(db).insertThreadStatement(input).run()).rejects.toThrow(
      /Storage/,
    );
    const submitted = await bind(Intake, ["orbit"]).entry.submitContact(
      contact("orbit", "after-seal"),
    );
    expect(submitted.ok).toBe(true);
    await seedApp(h, "new-project");
    await expect(new ProjectRegistry(db).forSlug("new-project")).rejects.toThrow(/Unavailable/);
  });

  it("reads the storage table once per invocation only after the deployment is sealed", async () => {
    const counting = () => {
      const seen: string[] = [];
      const wrapped = new Proxy(db, {
        get(target, key) {
          if (key === "prepare")
            return (sql: string) => {
              seen.push(sql);
              return target.prepare(sql);
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const reads = (needle: string) => seen.filter((sql) => sql.includes(needle)).length;
      return { registry: new ProjectRegistry(wrapped), reads };
    };
    const id = async (slug: string) =>
      (await db.prepare("SELECT id FROM apps WHERE slug=?").bind(slug).first<string>("id")) ?? "";
    const orbit = await id("orbit");
    const prism = await id("prism");
    const open = counting();
    await open.registry.forProject(orbit);
    await open.registry.forProject(orbit);
    expect(open.reads("FROM project_storage")).toBe(2);

    await activate("unassigned");
    await execute(sealStorageSql());
    const sealed = counting();
    await sealed.registry.forProject(orbit);
    await sealed.registry.forProject(orbit);
    await sealed.registry.forProject(prism);
    expect(sealed.reads("FROM project_storage")).toBe(1);
    expect(sealed.reads("project_storage_required")).toBe(1);
    expect(sealed.reads("FROM services")).toBe(2);
    await expect(sealed.registry.forProject("missing")).rejects.toThrow(/UnknownStorageProject/);
    await expect(sealed.registry.forProject("missing")).rejects.toThrow(/UnknownStorageProject/);
    expect(sealed.reads("FROM services")).toBe(4);
  });

  it("keeps report decisions independent from support mail and general ticket changes", async () => {
    const entry = bind(Intake, ["orbit"]).entry;
    const result = await entry.submitReport(report("orbit"));
    if (!result.ok) throw new Error("fixture");
    const services = buildServices(testEnv, () => undefined);
    const reviewed = await services.reports.changeStatus(
      { reportId: result.value.reportId, to: "reviewing" },
      actor,
    );
    expect(reviewed.ok).toBe(true);
    const local = await services.registry.forSlug("orbit");
    const tickets = new TicketService(local);
    const source = await tickets.source("report", result.value.reportId);
    if (!source.ok) throw new Error("fixture");
    const row = await tickets.row(source.value.id);
    if (!row) throw new Error("fixture");
    expect(
      await tickets.change(
        { id: row.id, revision: row.revision, status: "RESOLVED", resolution: "CONTENT_REMOVED" },
        actor,
      ),
    ).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    const detail = await services.reports.detail(result.value.reportId);
    if (!detail.ok || !detail.value.supportThreadId) throw new Error("fixture");
    await services.support.setStatus(
      { threadId: detail.value.supportThreadId, status: "resolved" },
      actor,
    );
    await services.support.addMessage(
      {
        threadId: detail.value.supportThreadId,
        direction: "inbound",
        bodyText: "more information",
      },
      actor,
    );
    expect(await services.reports.detail(result.value.reportId)).toMatchObject({
      ok: true,
      value: { status: "reviewing" },
    });
  });
});

describe("external mail import review", () => {
  const reviewer = { id: "operator-1", canReview: true, canQuarantine: true };
  const forward = new TextEncoder().encode(
    [
      "From: Operator <operator@inbox.example.com>",
      "To: import-0123456789abcdef0123456789abcdef@example.com",
      "Subject: Fwd: Proposal",
      "",
      "---------- Forwarded message ----------",
      "From: Partner <business@partner.example.com>",
      "Reply-To: reply@partner.example.com",
      "To: operator@inbox.example.com",
      "Subject: Proposal",
      "Message-ID: <import-proposal@partner.example.com>",
      "",
      "Imported private message",
    ].join("\r\n"),
  );

  async function setup() {
    await activate("orbit");
    await activate("prism");
    const project = await db.prepare("SELECT id FROM apps WHERE slug='orbit'").first<string>("id");
    const other = await db.prepare("SELECT id FROM apps WHERE slug='prism'").first<string>("id");
    if (!project || !other) throw new Error("missing test projects");
    const env = {
      ...testEnv,
      EXTERNAL_MAIL_OPERATORS: { [project]: [reviewer.id], [other]: [reviewer.id] },
      PII_ENCRYPTION_KEYS: "test1:fo7nSQUnihDRS_AnJtn82f9hSXWpfl7S84QkzKdFqic",
      PII_HASH_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    };
    const { registry } = buildServices(env, () => {});
    return { project, other, env, registry, imports: new ExternalMailImports(env, registry) };
  }

  function operatorCopy(
    messageId: string,
    authentication = "dmarc=pass header.from=staff.orbit.example.com",
    options: { to?: string; inReplyTo?: string } = {},
  ) {
    return new TextEncoder().encode(
      [
        `Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=staff.orbit.example.com; dkim=pass header.d=staff.orbit.example.com; ${authentication}`,
        "From: Operator <operator@staff.orbit.example.com>",
        `To: ${options.to ?? "partner@business.example.net"}`,
        "Cc: contact@orbit.example.com, operator@staff.orbit.example.com",
        "Date: Wed, 9 Dec 2026 10:00:00 +0900",
        `Message-ID: <${messageId}@staff.orbit.example.com>`,
        ...(options.inReplyTo ? [`In-Reply-To: ${options.inReplyTo}`] : []),
        ...(options.inReplyTo ? [`References: ${options.inReplyTo}`] : []),
        "Subject: Partnership proposal",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "A proposal for partnership.",
      ].join("\r\n"),
    );
  }

  function parseRaw(bytes: Uint8Array) {
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return parseInboundEmail(buffer);
  }

  function withOperatorMail(env: typeof testEnv & Record<string, unknown>, project: string) {
    return {
      ...env,
      MAIL_API_KEY_ORBIT: "test-provider-key",
      PROJECT_MAIL_PROVIDERS: {
        [project]: {
          apiKeyBinding: "MAIL_API_KEY_ORBIT",
          supportEmail: "contact@orbit.example.com",
          senderAddresses: ["operator@staff.orbit.example.com"],
          senderDomains: ["staff.orbit.example.com"],
        },
      },
    };
  }

  async function ensureOutboundCategory() {
    await db
      .prepare(
        "INSERT OR IGNORE INTO ticket_categories(id,type,name,slug,is_active) VALUES('external-outbound','INQUIRY','運営発信','external-outbound',1)",
      )
      .run();
  }

  it("opens external mail to a listed operator of the project's own console", async () => {
    const { env } = await setup();
    const ctx = createExecutionContext();
    Object.defineProperty(ctx, "props", { value: { caller: "orbit-api", projects: ["orbit"] } });
    const own = new ProjectOperator(ctx, env as never);
    expect(await own.externalMail("orbit", { kind: "imports" }, { id: reviewer.id })).toEqual({
      ok: true,
      value: [],
    });
    expect(
      await own.externalMail("orbit", { kind: "conversations" }, { id: reviewer.id }),
    ).toMatchObject({ ok: true, value: { items: expect.any(Array) } });
    expect(await own.externalMail("orbit", { kind: "imports" }, { id: "stranger" })).toMatchObject({
      error: { code: "NOT_FOUND" },
    });
    expect(await own.externalMail("prism", { kind: "imports" }, { id: reviewer.id })).toMatchObject(
      { error: { code: "FORBIDDEN" } },
    );
    expect(
      await own.externalMail("orbit", { kind: "drop" } as never, { id: reviewer.id }),
    ).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
  });

  it("files authenticated operator CC copies once and routes partner replies without receipts", async () => {
    const { project, env, registry } = await setup();
    await ensureOutboundCategory();
    const configured = withOperatorMail(env, project);
    const imports = new ExternalMailImports(configured, registry);
    const services = buildServices(configured, () => {});
    const bytes = operatorCopy("operator-copy");
    const parsed = await parseRaw(bytes);
    const originalMessageId = parsed.messageId;
    if (!originalMessageId) throw new Error("operator copy has no Message-ID");
    const filed = await imports.ingestDirectOperatorCopy(
      "orbit",
      bytes,
      parsed,
      "contact@orbit.example.com",
    );
    expect(filed?.kind).toBe("stored");
    if (filed?.kind !== "stored") throw new Error("operator copy was not filed");
    expect(filed.value).toMatchObject({ duplicate: false, newThread: true });
    expect(
      await imports.ingestDirectOperatorCopy("orbit", bytes, parsed, "contact@orbit.example.com"),
    ).toMatchObject({ kind: "stored", value: { duplicate: true, threadId: filed.value.threadId } });

    const projectDb = await registry.forProject(project);
    const repo = new SupportRepository(projectDb);
    expect(await repo.detail(filed.value.threadId)).toMatchObject({
      source: "internal",
      requesterEmail: "partner@business.example.net",
      status: "pending_user",
      messages: [
        {
          direction: "outbound",
          sender: "operator@staff.orbit.example.com",
          to: ["partner@business.example.net"],
          cc: ["contact@orbit.example.com", "operator@staff.orbit.example.com"],
          bodyText: "A proposal for partnership.",
        },
      ],
    });
    expect(
      await projectDb
        .prepare("SELECT category_id,status FROM tickets WHERE id=?")
        .bind(filed.value.threadId)
        .first(),
    ).toEqual({ category_id: "external-outbound", status: "WAITING_CUSTOMER" });
    expect(await services.tickets.list({}, Scope.service(project))).toMatchObject({
      ok: true,
      value: { total: 0, items: [] },
    });
    expect(await services.tickets.row(filed.value.threadId)).toMatchObject({ sla_state: "OK" });
    expect(await services.tickets.dashboard(Scope.service(project))).toMatchObject({
      ok: true,
      value: { open: 0, unacknowledged: 0, slaRisk: 0, waitingCustomer: 0 },
    });
    const apps = await services.apps.list({ includeArchived: false });
    if (!apps.ok) throw new Error(apps.error.message);
    expect(apps.value.find((item) => item.id === project)?.openSupport).toBe(0);
    expect(await repo.countOpen(Scope.service(project))).toBe(0);
    expect(await repo.countAll(Scope.service(project))).toBe(0);
    expect(
      await env.DB.prepare("SELECT COUNT(*) n FROM external_mail_events WHERE project_id=?")
        .bind(project)
        .first("n"),
    ).toBe(0);

    const reply = await services.support.ingestInboundEmail(
      {
        appSlug: "orbit",
        from: "partner@business.example.net",
        to: "contact@orbit.example.com",
        recipients: ["contact@orbit.example.com", "operator@staff.orbit.example.com"],
        toAddresses: ["contact@orbit.example.com"],
        ccAddresses: ["operator@staff.orbit.example.com"],
        messageId: "<partner-reply@business.example.net>",
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        subject: "Re: Partnership proposal",
        bodyText: "We would like to discuss this.",
      },
      { type: "email", id: "mail-ingress" },
    );
    expect(reply).toMatchObject({
      ok: true,
      value: { threadId: filed.value.threadId, newThread: false },
    });
    expect(
      await env.DB.prepare("SELECT kind FROM external_mail_events WHERE project_id=?")
        .bind(project)
        .all(),
    ).toMatchObject({ results: [{ kind: "reply_received" }] });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) n FROM delivery_jobs WHERE kind LIKE 'notification_%'",
      ).first("n"),
    ).toBe(0);
    expect(
      await projectDb
        .prepare("SELECT status FROM tickets WHERE id=?")
        .bind(filed.value.threadId)
        .first("status"),
    ).toBe("IN_PROGRESS");
    expect(await repo.detail(filed.value.threadId)).toMatchObject({
      messages: [
        {
          direction: "outbound",
          to: ["partner@business.example.net"],
          cc: ["contact@orbit.example.com", "operator@staff.orbit.example.com"],
        },
        {
          direction: "inbound",
          to: ["contact@orbit.example.com"],
          cc: ["operator@staff.orbit.example.com"],
        },
      ],
    });
  });

  it("quarantines unauthenticated operator-looking copies and does not join on similar subjects", async () => {
    const { project, env, registry } = await setup();
    await ensureOutboundCategory();
    const configured = withOperatorMail(env, project);
    const verifiedImports = new ExternalMailImports(configured, registry);
    const forged = operatorCopy("forged-copy", "dmarc=pass header.from=attacker.example.net");
    const forgedParsed = await parseRaw(forged);
    expect(
      await verifiedImports.ingestDirectOperatorCopy(
        "orbit",
        forged,
        forgedParsed,
        "contact@orbit.example.com",
      ),
    ).toEqual({ kind: "held" });
    expect(
      await env.DB.prepare("SELECT state,source FROM external_mail_imports WHERE project_id=?")
        .bind(project)
        .first(),
    ).toEqual({ state: "quarantined", source: "direct" });
    const projectDb = await registry.forProject(project);
    expect(await projectDb.prepare("SELECT COUNT(*) n FROM tickets").first("n")).toBe(0);

    const first = operatorCopy("first-conversation");
    const second = operatorCopy("second-conversation");
    const firstParsed = await parseRaw(first);
    const secondParsed = await parseRaw(second);
    const filedFirst = await verifiedImports.ingestDirectOperatorCopy(
      "orbit",
      first,
      firstParsed,
      "contact@orbit.example.com",
    );
    const filedSecond = await verifiedImports.ingestDirectOperatorCopy(
      "orbit",
      second,
      secondParsed,
      "contact@orbit.example.com",
    );
    expect(filedFirst).toMatchObject({ kind: "stored", value: { newThread: true } });
    expect(filedSecond).toMatchObject({ kind: "stored", value: { newThread: true } });
    if (filedFirst?.kind !== "stored" || filedSecond?.kind !== "stored")
      throw new Error("verified copies were not filed");
    expect(filedSecond.value.threadId).not.toBe(filedFirst.value.threadId);
    expect(await projectDb.prepare("SELECT COUNT(*) n FROM tickets").first("n")).toBe(2);
    const unrelatedReference = operatorCopy("mismatched-recipient", undefined, {
      to: "different-partner@business.example.net",
      inReplyTo: firstParsed.messageId,
    });
    const heldReference = await verifiedImports.ingestDirectOperatorCopy(
      "orbit",
      unrelatedReference,
      await parseRaw(unrelatedReference),
      "contact@orbit.example.com",
    );
    expect(heldReference).toEqual({ kind: "held" });
    expect(await projectDb.prepare("SELECT COUNT(*) n FROM tickets").first("n")).toBe(2);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) n FROM delivery_jobs WHERE kind LIKE 'notification_%'",
      ).first("n"),
    ).toBe(0);
  });

  it("keeps the outer sender separate, denies review across projects and files exactly once", async () => {
    const { project, other, imports, registry, env } = await setup();
    const first = await imports.receive("orbit", forward, reviewer.id, false);
    const duplicate = await imports.receive("orbit", forward, reviewer.id, false);
    expect(duplicate).toEqual(first);
    if (!first.ok) throw new Error(first.error.code);
    expect(first.value.state).toBe("pending");
    expect(await db.prepare("SELECT COUNT(*) n FROM p_orbit_support_tickets").first("n")).toBe(0);
    expect(
      await imports.detail(project, first.value.id, Scope.service(other), reviewer),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await imports.detail(project, first.value.id, Scope.all, reviewer)).toMatchObject({
      ok: true,
      value: {
        forwardedBy: "operator@inbox.example.com",
        candidates: [
          {
            from: { address: "business@partner.example.com" },
            replyTo: [{ address: "reply@partner.example.com" }],
          },
        ],
      },
    });
    const review = { candidate: 0, subject: "Proposal", replyTo: "reply@partner.example.com" };
    expect(
      await imports.approve(
        project,
        first.value.id,
        { ...review, replyTo: "operator@inbox.example.com" },
        Scope.all,
        reviewer,
      ),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(
      await imports.approve(project, first.value.id, review, Scope.all, {
        ...reviewer,
        canReview: false,
      }),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    const approvals = await Promise.all([
      imports.approve(project, first.value.id, review, Scope.all, reviewer),
      imports.approve(project, first.value.id, review, Scope.all, reviewer),
    ]);
    const accepted = approvals[0];
    expect(approvals[1]).toEqual(accepted);
    if (!accepted?.ok || !accepted.value.threadId) throw new Error("approval failed");
    const tickets = buildServices(env, () => {}).tickets;
    expect(
      await tickets.list({ query: "Imported private message" }, Scope.service(project), {
        actorId: reviewer.id,
        origin: "forwarded",
        unread: "true",
      }),
    ).toMatchObject({
      ok: true,
      value: { total: 1, items: [{ mail_origin: "forwarded", unread: 1 }] },
    });
    await db
      .prepare("INSERT INTO external_mail_read_state VALUES(?,?,?,?)")
      .bind(project, accepted.value.threadId, reviewer.id, new Date().toISOString())
      .run();
    expect(
      await tickets.list({}, Scope.service(project), {
        actorId: reviewer.id,
        origin: "forwarded",
        unread: "true",
      }),
    ).toMatchObject({ ok: true, value: { total: 0 } });
    const publish = vi.fn(async (_project: string, _event: { body: string; kind: string }) => ({
      status: "accepted",
    }));
    const settings = { ...env, NOTIFICATION_HUB: { publish } };
    await dispatchExternalMailEvents(settings, registry);
    await dispatchExternalMailEvents(settings, registry);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls.map(([, event]) => event.kind)).toEqual([
      "mail.review_required",
      "mail.imported",
    ]);
    expect(JSON.stringify(publish.mock.calls)).not.toContain("Imported private message");
    expect(JSON.stringify(publish.mock.calls)).not.toContain("business@partner.example.com");
    const repo = new SupportRepository(await registry.forProject(project));
    expect(await repo.detail(accepted.value.threadId)).toMatchObject({
      source: "internal",
      requesterEmail: "reply@partner.example.com",
      messages: [
        {
          direction: "inbound",
          sender: "business@partner.example.com",
          bodyText: "Imported private message",
        },
      ],
    });
    const objects = await env.PRIVATE_FILES.list({
      prefix: `projects/${project}/support/mail-imports/${first.value.id}/`,
    });
    expect(objects.objects).toHaveLength(1);
    const key = objects.objects[0]?.key;
    if (!key) throw new Error("missing original");
    const raw = await env.PRIVATE_FILES.get(key);
    expect(await raw?.text()).not.toContain("Imported private message");
    expect(await db.prepare("SELECT COUNT(*) n FROM p_prism_support_tickets").first("n")).toBe(0);
    expect(
      await db
        .prepare("SELECT COUNT(*) n FROM p_orbit_support_messages WHERE direction='outbound'")
        .first("n"),
    ).toBe(0);
  });

  it("isolates incomplete authentication and expires discarded contents", async () => {
    const { project, imports } = await setup();
    expect(await imports.receive("orbit", forward, "unknown-operator", false)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    const received = await imports.receive("orbit", forward, reviewer.id, true);
    if (!received.ok) throw new Error(received.error.code);
    expect(received.value.state).toBe("quarantined");
    expect(await imports.list(project, Scope.all, { ...reviewer, canQuarantine: false })).toEqual({
      ok: true,
      value: [],
    });
    expect(await imports.detail(project, received.value.id, Scope.all, reviewer)).toMatchObject({
      ok: true,
      value: { contentAvailable: false, candidates: [] },
    });
    expect(await imports.discard(project, received.value.id, Scope.all, reviewer)).toEqual({
      ok: true,
      value: null,
    });
    await imports.expire();
    expect(
      await db
        .prepare("SELECT content_deleted_at FROM external_mail_imports WHERE id=?")
        .bind(received.value.id)
        .first("content_deleted_at"),
    ).toBeTruthy();
  });

  it("keeps hand-entered notes outside the source message", async () => {
    const { imports, project, registry } = await setup();
    const input = {
      idempotencyKey: crypto.randomUUID(),
      from: "business@partner.example.com",
      organization: "Example Partner",
      subject: "Proposal",
      bodyText: "Message",
      note: "Private note",
    };
    const received = await imports.manual(project, input, Scope.all, reviewer);
    expect(await imports.manual(project, input, Scope.all, reviewer)).toEqual(received);
    if (!received.ok) throw new Error(received.error.code);
    const accepted = await imports.approve(
      project,
      received.value.id,
      {
        candidate: 0,
        subject: input.subject,
        replyTo: input.from,
      },
      Scope.all,
      reviewer,
    );
    if (!accepted.ok || !accepted.value.threadId) throw new Error("approval failed");
    const repo = new SupportRepository(await registry.forProject(project));
    const detail = await repo.detail(accepted.value.threadId);
    expect(detail?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ direction: "inbound", bodyText: "Message" }),
        expect.objectContaining({ direction: "internal_note", bodyText: "Private note" }),
      ]),
    );
  });

  it("replies through the Project inbox with stable threading and suppresses its own copy", async () => {
    const { project, env, registry } = await setup();
    await ensureOutboundCategory();
    const configured = {
      ...withOperatorMail(env, project),
      EXTERNAL_MAIL_IDENTITIES: {
        [project]: [
          {
            address: "operator@staff.orbit.example.com",
            name: "Example Operator",
            signature: "Example team",
            verified: true,
          },
        ],
      },
    };
    const imports = new ExternalMailImports(configured, registry);
    const original = operatorCopy("console-reply-seed");
    const filed = await imports.ingestDirectOperatorCopy(
      "orbit",
      original,
      await parseRaw(original),
      "contact@orbit.example.com",
    );
    if (filed?.kind !== "stored") throw new Error("operator copy was not filed");

    const transportId = crypto.randomUUID();
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ id: transportId }));
    const outbound = new ExternalMailOutbound(configured, registry, fetcher);
    const id = crypto.randomUUID();
    const draft = {
      id,
      revision: 0,
      from: "operator@staff.orbit.example.com",
      to: ["partner@business.example.net"],
      subject: "Re: Partnership proposal",
      bodyText: "Thank you. Let us schedule a call.",
      includeSignature: false,
      threadId: filed.value.threadId,
    };
    const saved = await outbound.saveDraft(project, draft, Scope.all, reviewer.id);
    expect(saved).toMatchObject({
      ok: true,
      value: {
        preview: {
          to: draft.to,
          cc: [],
          replyTo: "contact@orbit.example.com",
        },
      },
    });
    if (!saved.ok) throw new Error(saved.error.code);
    await outbound.send(project, id, saved.value.revision, Scope.all, reviewer.id);
    await outbound.drain();

    const sent = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)) as {
      headers: Record<string, string>;
      reply_to: string;
      to: string[];
      cc?: string[];
    };
    const outboundMessageId = `<${id}@staff.orbit.example.com>`;
    expect(sent).toMatchObject({
      reply_to: "contact@orbit.example.com",
      to: draft.to,
      headers: {
        "Message-ID": outboundMessageId,
        "In-Reply-To": "<console-reply-seed@staff.orbit.example.com>",
        References: "<console-reply-seed@staff.orbit.example.com>",
      },
    });
    expect(sent.cc).toBeUndefined();

    const supportDb = await registry.forProject(project);
    const support = new SupportRepository(supportDb);
    expect(await support.detail(filed.value.threadId)).toMatchObject({
      messages: [
        { direction: "outbound", to: ["partner@business.example.net"] },
        {
          direction: "outbound",
          sender: "operator@staff.orbit.example.com",
          to: ["partner@business.example.net"],
          cc: [],
          bodyText: "Thank you. Let us schedule a call.",
        },
      ],
    });

    const selfCopy = operatorCopy(id);
    expect(
      await imports.ingestDirectOperatorCopy(
        "orbit",
        selfCopy,
        await parseRaw(selfCopy),
        "contact@orbit.example.com",
      ),
    ).toMatchObject({
      kind: "stored",
      value: { duplicate: true, threadId: filed.value.threadId },
    });
    expect((await support.detail(filed.value.threadId))?.messages).toHaveLength(2);

    const services = buildServices(configured, () => {});
    const reply = await services.support.ingestInboundEmail(
      {
        appSlug: "orbit",
        from: "partner@business.example.net",
        to: "contact@orbit.example.com",
        recipients: ["contact@orbit.example.com"],
        toAddresses: ["contact@orbit.example.com"],
        ccAddresses: [],
        messageId: "<partner-console-reply@business.example.net>",
        inReplyTo: outboundMessageId,
        references: ["<console-reply-seed@staff.orbit.example.com>", outboundMessageId],
        subject: "Re: Partnership proposal",
        bodyText: "Tuesday works for us.",
      },
      { type: "email", id: "mail-ingress" },
    );
    expect(reply).toMatchObject({
      ok: true,
      value: { threadId: filed.value.threadId, newThread: false },
    });
    expect(
      await env.DB.prepare("SELECT kind FROM external_mail_events WHERE project_id=?")
        .bind(project)
        .all(),
    ).toMatchObject({ results: [{ kind: "reply_received" }] });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) n FROM delivery_jobs WHERE kind LIKE 'notification_%'",
      ).first("n"),
    ).toBe(0);
  });

  it("sends external mail with the Project's saved display name and signature", async () => {
    const { project, env } = await setup();
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ id: crypto.randomUUID() }));
    const sender = "contact@example.com";
    const configured = {
      ...env,
      MAIL_API_KEY_ORBIT: "mock-only",
      PROJECT_MAIL_PROVIDERS: {
        [project]: { apiKeyBinding: "MAIL_API_KEY_ORBIT", supportEmail: sender },
      },
      EXTERNAL_MAIL_IDENTITIES: {
        [project]: [
          { address: sender, name: "Deployment Name", signature: "Deployment sig", verified: true },
        ],
      },
    };
    const { registry } = buildServices(configured, () => {});
    const outbound = new ExternalMailOutbound(configured, registry, fetcher);
    expect(await outbound.listIdentities(project, Scope.all, reviewer.id)).toMatchObject({
      ok: true,
      value: [{ name: "Deployment Name", signature: "Deployment sig" }],
    });
    await env.DB.prepare(
      "INSERT INTO app_mail_settings(app_id,signature_text,from_name,updated_at) VALUES(?,?,?,?)",
    )
      .bind(project, "Saved sig", "Saved Name", new Date().toISOString())
      .run();
    expect(await outbound.listIdentities(project, Scope.all, reviewer.id)).toMatchObject({
      ok: true,
      value: [{ address: sender, name: "Saved Name", signature: "Saved sig" }],
    });
    const id = crypto.randomUUID();
    const saved = await outbound.saveDraft(
      project,
      {
        id,
        revision: 0,
        from: sender,
        to: ["partner@partner.example.com"],
        subject: "Hello",
        bodyText: "Body",
        includeSignature: true,
      },
      Scope.all,
      reviewer.id,
    );
    if (!saved.ok) throw new Error(saved.error.code);
    // A later edit of the settings does not void the queued draft.
    await env.DB.prepare("UPDATE app_mail_settings SET from_name='Renamed' WHERE app_id=?")
      .bind(project)
      .run();
    await outbound.send(project, id, saved.value.revision, Scope.all, reviewer.id);
    await outbound.drain();
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)) as {
      from: string;
      text: string;
    };
    expect(body.from).toBe(`Saved Name <${sender}>`);
    expect(body.text).toContain("Saved sig");
  });

  it("previews, retries an immutable send once, and threads a provider-confirmed reply", async () => {
    const { project, env } = await setup();
    const resultId = crypto.randomUUID();
    const providerId = "<external-outbound@example.com>";
    let unavailable = true;
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (url.toString().endsWith("/emails") && unavailable)
        return new Response(null, { status: 503 });
      return Response.json({ id: resultId, message_id: providerId });
    });
    const sender = "contact@example.com";
    const configured = {
      ...env,
      MAIL_API_KEY_ORBIT: "mock-only",
      PROJECT_MAIL_PROVIDERS: {
        [project]: {
          apiKeyBinding: "MAIL_API_KEY_ORBIT",
          supportEmail: sender,
          lookupMessageIds: true,
          outboundTicketNumberAt: "end",
        },
      },
      EXTERNAL_MAIL_IDENTITIES: {
        [project]: [
          {
            address: sender,
            name: "Example Service",
            signature: "Example team",
            verified: true,
          },
        ],
      },
    };
    const { registry } = buildServices(configured, () => {});
    const outbound = new ExternalMailOutbound(configured, registry, fetcher);
    const id = crypto.randomUUID();
    const draft = {
      id,
      revision: 0,
      from: sender,
      to: ["business@partner.example.com"],
      cc: ["partner@partner.example.com"],
      bcc: ["blind@partner.example.com"],
      subject: "Business proposal",
      bodyText: "Hello",
      attachments: [
        { filename: "proposal.txt", contentType: "text/plain", content: btoa("Attachment") },
      ],
    };
    expect(
      await outbound.saveDraft(
        project,
        { ...draft, from: "other@example.com" },
        Scope.all,
        reviewer.id,
      ),
    ).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(await outbound.saveDraft(project, draft, Scope.all, reviewer.id)).toMatchObject({
      ok: true,
      value: {
        revision: 1,
        preview: { to: draft.to, bcc: draft.bcc, replyTo: sender },
      },
    });
    expect(fetcher).not.toHaveBeenCalled();
    await outbound.send(project, id, 1, Scope.all, reviewer.id);
    await outbound.drain();
    expect(await outbound.list(project, Scope.all, reviewer.id)).toMatchObject({
      ok: true,
      value: [{ state: "failed", canRetry: true }],
    });
    unavailable = false;
    await outbound.retry(project, id, Scope.all, reviewer.id);
    await Promise.all([outbound.drain(), outbound.drain()]);
    const called = fetcher.mock.calls.filter(([url]) => url.toString().endsWith("/emails"));
    expect(called).toHaveLength(2);
    expect(called[0]?.[1]?.body).toBe(called[1]?.[1]?.body);
    const headers = called.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
    expect(headers[0]).toBe(headers[1]);
    expect(JSON.parse(String(called[1]?.[1]?.body))).toMatchObject({
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      headers: { "Message-ID": `<${id}@example.com>` },
      attachments: draft.attachments.map(({ filename, content }) => ({ filename, content })),
    });
    // The new mail's ticket number is reserved before the first attempt, kept by
    // the retry and the ticket, and sits at the end of the sent subject only.
    const ticketNumber = await env.DB.prepare(
      "SELECT 'TK-' || printf('%06d',seq) AS n FROM ticket_numbers WHERE ticket_id=?",
    )
      .bind(id)
      .first<string>("n");
    expect(ticketNumber).toMatch(/^TK-\d{6}$/);
    for (const [, init] of called)
      expect(JSON.parse(String(init?.body)).subject).toBe(`Business proposal [${ticketNumber}]`);
    const projectDb = await buildServices(configured, () => {}).registry.forProject(project);
    expect(
      await projectDb
        .prepare("SELECT ticket_number FROM tickets WHERE id=?")
        .bind(id)
        .first("ticket_number"),
    ).toBe(ticketNumber);
    expect(await outbound.list(project, Scope.all, reviewer.id)).toMatchObject({
      ok: true,
      value: [{ state: "sent", threadId: id }],
    });
    const view = await buildServices(configured, () => {}).support.detail(id);
    expect(JSON.stringify(view)).not.toContain("blind@partner.example.com");
    const receipt = {
      eventId: "event-one",
      type: "delivered",
      transportId: resultId,
      at: new Date().toISOString(),
      messageId: providerId,
      recipients: [...draft.to, ...draft.cc, ...draft.bcc],
    };
    expect(await outbound.recordEvent(project, receipt)).toEqual({ ok: true, value: null });
    expect(await outbound.recordEvent(project, receipt)).toEqual({ ok: true, value: null });
    expect(await outbound.list(project, Scope.all, reviewer.id)).toMatchObject({
      ok: true,
      value: [{ state: "delivered" }],
    });
    const services = buildServices(configured, () => {});
    const inbound = await services.support.ingestInboundEmail(
      {
        appSlug: "orbit",
        from: draft.to[0],
        to: sender,
        messageId: "<answer@partner.example.com>",
        inReplyTo: providerId,
        subject: "Re: Business proposal",
        bodyText: "A reply",
      },
      { type: "email", id: "mail-ingress" },
    );
    expect(inbound).toMatchObject({ ok: true, value: { threadId: id, newThread: false } });
    const untrusted = await services.support.ingestInboundEmail(
      {
        appSlug: "orbit",
        from: "stranger@partner.example.com",
        to: sender,
        messageId: "<spoof@partner.example.com>",
        inReplyTo: providerId,
        subject: "Re: Business proposal",
        bodyText: "Unrelated message",
      },
      { type: "email", id: "mail-ingress" },
    );
    expect(untrusted).toMatchObject({
      ok: false,
      error: { code: "CONFLICT", fields: { threading: "review" } },
    });
  });
  it("takes the transport's Message-ID from delivery events and threads replies to it", async () => {
    const { project, env } = await setup();
    const resultId = crypto.randomUUID();
    // Like Resend: the send returns only its id, the transport replaces our
    // Message-ID header, and the webhooks report the one recipients see.
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ id: resultId }));
    const sender = "contact@example.com";
    const configured = {
      ...env,
      MAIL_API_KEY_ORBIT: "mock-only",
      PROJECT_MAIL_PROVIDERS: {
        [project]: { apiKeyBinding: "MAIL_API_KEY_ORBIT", supportEmail: sender },
      },
      EXTERNAL_MAIL_IDENTITIES: {
        [project]: [{ address: sender, name: "Example Service", verified: true }],
      },
    };
    const { registry } = buildServices(configured, () => {});
    const outbound = new ExternalMailOutbound(configured, registry, fetcher);
    const id = crypto.randomUUID();
    const draft = {
      id,
      revision: 0,
      from: sender,
      to: ["business@partner.example.com"],
      subject: "Hello",
      bodyText: "Hello",
    };
    expect(await outbound.saveDraft(project, draft, Scope.all, reviewer.id)).toMatchObject({
      ok: true,
    });
    await outbound.send(project, id, 1, Scope.all, reviewer.id);
    await outbound.drain();
    const event = {
      type: "sent",
      transportId: resultId,
      at: new Date().toISOString(),
      messageId: "<0106-transport-id@transport.example.net>",
      recipients: draft.to,
    };
    expect(await outbound.recordEvent(project, { ...event, eventId: "event-sent" })).toEqual({
      ok: true,
      value: null,
    });
    const delivered = { ...event, eventId: "event-delivered", type: "delivered" };
    expect(await outbound.recordEvent(project, delivered)).toEqual({ ok: true, value: null });
    expect(await outbound.list(project, Scope.all, reviewer.id)).toMatchObject({
      ok: true,
      value: [{ state: "delivered" }],
    });
    const projectDb = await registry.forProject(project);
    expect(
      await projectDb
        .prepare("SELECT provider_message_id FROM support_messages WHERE id=?")
        .bind(id)
        .first("provider_message_id"),
    ).toBe(event.messageId);
    const reply = await buildServices(configured, () => {}).support.ingestInboundEmail(
      {
        appSlug: "orbit",
        from: draft.to[0],
        to: sender,
        messageId: "<reply@partner.example.com>",
        inReplyTo: event.messageId,
        subject: "Re: Hello",
        bodyText: "A reply",
      },
      { type: "email", id: "mail-ingress" },
    );
    expect(reply).toMatchObject({ ok: true, value: { threadId: id, newThread: false } });
  });
  it.each([
    ["here", false],
    ["on the ticket platform", true],
  ])(
    "expires external content closed %s and leaves an existing inquiry intact",
    async (_, held) => {
      const { project, imports, registry, env } = await setup();
      const created = await imports.manual(
        project,
        {
          idempotencyKey: crypto.randomUUID(),
          from: "sales@partner.example.com",
          subject: "Retained external subject",
          bodyText: "Retained external content",
        },
        Scope.all,
        reviewer,
      );
      if (!created.ok) throw new Error(created.error.code);
      const accepted = await imports.approve(
        project,
        created.value.id,
        {
          candidate: 0,
          replyTo: "sales@partner.example.com",
          subject: "Retained external subject",
        },
        Scope.all,
        reviewer,
      );
      if (!accepted.ok || !accepted.value.threadId) throw new Error("approval failed");
      const old = "2020-01-01T00:00:00.000Z";
      const supportDb = await registry.forProject(project);
      const support = new SupportRepository(supportDb);
      const other = crypto.randomUUID();
      await supportDb.batch([
        support.insertThreadStatement({
          id: other,
          appId: project,
          source: "web_form",
          at: old,
          subject: "Preserve legacy inquiry",
          requesterEmail: "existing@example.com",
        }),
        support.insertMessageStatement({
          id: crypto.randomUUID(),
          threadId: other,
          direction: "inbound",
          at: old,
          bodyText: "Original inquiry body",
        }),
        supportDb
          .prepare(
            "UPDATE tickets SET status='CLOSED',resolution='RESOLVED',closed_at=?,resolved_at=? WHERE id IN (?,?)",
          )
          .bind(old, old, other, accepted.value.threadId),
      ]);
      const thread = accepted.value.threadId;
      const finished: { phase: string; closedAt: string | null } = {
        phase: "active",
        closedAt: null,
      };
      const get = vi.fn(async () => ({
        ok: true,
        value: { ...finished, resolvedAt: finished.closedAt, mergedInto: null },
      }));
      const expire = () =>
        expireExternalMailBodies(
          {
            ...env,
            EXTERNAL_MAIL_RETENTION_DAYS: { [project]: 365 },
            TICKET_PLATFORM: { get } as never,
          },
          registry,
          held ? new Map([[project, "orbit"]]) : undefined,
        );
      const link = () =>
        db
          .prepare("SELECT erased FROM ticket_links WHERE ticket_id=?")
          .bind(thread)
          .first("erased");
      if (held) {
        // What the ticket says here is not what counts: somebody reopened it there.
        await supportDb.batch([
          supportDb
            .prepare(
              "INSERT INTO ticket_links(ticket_id,project_id,number,linked_at) VALUES(?,?,'TK-1000001',?)",
            )
            .bind(thread, project, old),
          supportDb.prepare("UPDATE ticket_messages SET created_at=?").bind(old),
        ]);
        await expire();
        expect(get).toHaveBeenCalledWith({ ref: "TK-1000001" });
        expect(await support.detail(thread)).toMatchObject({
          subject: "Retained external subject",
        });
        Object.assign(finished, { phase: "done", closedAt: old });
      }
      await expire();
      expect(await link()).toBe(held ? 1 : null);
      expect(await support.detail(accepted.value.threadId)).toMatchObject({
        subject: "（保存期間終了）",
        messages: [{ bodyText: "（保存期間終了）" }],
      });
      expect(await support.detail(other)).toMatchObject({
        subject: "Preserve legacy inquiry",
        messages: [{ bodyText: "Original inquiry body" }],
      });
    },
  );
});
