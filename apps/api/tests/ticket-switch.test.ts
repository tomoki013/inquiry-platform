import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import AdminCore from "../src/index";
import { InquiryOperations } from "../src/inquiry-operations";
import { Intake } from "../src/intake";
import { ProjectOperator } from "../src/project-operator";
import { buildServices } from "../src/services";
import { type SchemaObject, type StorageSchema, storageMigration } from "../src/storage/migration";
import { storageTables, tableNames } from "../src/storage/schema";
import { admin, harness, reset, seedApp, splitMigration, testEnv } from "./harness";
import { type FakePlatform, type TicketApi, ticketPlatform } from "./ticket-platform";

/*
 * What this pins: once a project is switched its inquiry tickets are the other
 * platform's, and nobody who uses this one can tell — not the form, the mail,
 * the project's console or the platform's own. Both ways of storing a project.
 */

const db = testEnv.DB;
let schema: StorageSchema;
let there: FakePlatform;
let api: TicketApi;
let orbit: string;
let prism: string;
let sent: Array<Record<string, unknown>>;
let running: ExecutionContext[];

beforeAll(async () => {
  await harness();
  const { results: objects } = await db
    .prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL")
    .all<SchemaObject>();
  const columns = {} as StorageSchema["columns"];
  for (const table of storageTables)
    columns[table] = (
      await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()
    ).results.map((row) => row.name);
  schema = { objects, columns };
});

const project = (switched: boolean) => ({
  TICKET_PROJECTS: { [orbit]: { project: "orbit", name: "Orbit", switched } },
});
const env = (switched = true) => ({
  ...testEnv,
  MAIL_API_KEY: "test-key",
  SUPPORT_FROM_EMAIL: "support@example.com",
  OPERATOR_TICKET_URL_TEMPLATE: "https://console.example.com/{ticketNumber}",
  TICKET_PLATFORM: api,
  ...project(switched),
});
function bind<T>(
  Entry: new (ctx: ExecutionContext, env: never) => T,
  props?: object,
  on: object = env(),
): T {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", { value: props });
  running.push(ctx);
  return new Entry(ctx, on as never);
}
const settled = async () => {
  await Promise.all(running.splice(0).map((ctx) => waitOnExecutionContext(ctx)));
};
const core = (props?: object) => bind(AdminCore as never, props) as AdminCore;
const console_ = () => bind(ProjectOperator, { caller: "orbit-api", projects: ["orbit"] });
const person = { id: "sub-1234" };

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}
const code = (result: { ok: boolean; error?: { code: string } }) =>
  result.ok ? "OK" : result.error?.code;

let key = 0;
async function contact(subject: string, projectSlug = "orbit", on: object = env()) {
  const intake = bind(Intake, { caller: "form", projects: ["orbit", "prism"] }, on);
  const receipt = value(
    await intake.submitContact({
      projectSlug,
      idempotencyKey: `request-${++key}`,
      subject,
      message: `private words about ${subject}`,
      email: "person@example.com",
      channel: "web_form",
    }),
  );
  await settled();
  const id = await buildServices(testEnv as never, () => {})
    .db.prepare("SELECT id FROM support_threads WHERE subject=?")
    .bind(subject)
    .first<string>("id");
  return { ...receipt, id: id as string };
}
const scheduled = async (on: object = env()) => {
  await (bind(AdminCore as never, undefined, on) as AdminCore).scheduled();
  await settled();
};
/** Copied, then handed over. */
const handOver = async () => {
  await scheduled(env(false));
  await scheduled();
};

async function activate(slug: string) {
  const plan = await storageMigration(schema, { slug, prefix: `p_${slug}` });
  for (const step of [plan.prepare, plan.copy, plan.cutover])
    await db.batch(splitMigration(step).map((statement) => db.prepare(statement)));
}
async function empty() {
  const { results } = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all<{ name: string }>();
  const present = new Set(results.map(({ name }) => name));
  const names = ["orbit", "prism"].flatMap((slug) => {
    const tables = tableNames(`p_${slug}`);
    return [...storageTables].map((table) => tables[table]);
  });
  const existing = names.filter((name) => present.has(name));
  if (existing.length > 0)
    await db.batch([
      db.prepare("PRAGMA defer_foreign_keys=ON"),
      ...existing.map((name) => db.prepare(`DELETE FROM ${name}`)),
    ]);
  await db.prepare("DELETE FROM project_storage").run();
  await db.prepare("DELETE FROM project_record_ids").run();
  await reset();
}

describe.each(["shared", "project"])("with %s tables", (storage) => {
  beforeEach(async () => {
    running = [];
    sent = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      return Response.json({ id: `mail-${sent.length}` });
    });
    await empty();
    const h = await harness();
    orbit = await seedApp(h, "orbit");
    prism = await seedApp(h, "prism");
    if (storage === "project") await activate("orbit");
    there = await ticketPlatform();
    api = there.as("inquiry-platform");
    value(
      await api.putProject({
        id: "orbit",
        name: "Orbit",
        profiles: { incident: { workflow: "incident", features: ["relations"] } },
      }),
    );
  });
  afterEach(async () => {
    await settled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hands over once every copy is up to date, and keeps numbers and history", async () => {
    const before = await contact("Earlier", "orbit", env(false));
    await (bind(AdminCore as never, undefined, env(false)) as AdminCore).addTicketNote(
      { id: before.id, body: "Looked at it", idempotencyKey: "n1" },
      admin,
    );
    const was = value(await core().getTicket(before.id));
    // Nothing has been copied yet, so nothing can be handed over.
    const { handoff, mirror } = buildServices(env() as never, () => {});
    await handoff.advance(mirror);
    expect((await handoff.switched()).size).toBe(0);

    await handOver();
    const project = value(await api.describe({ project: "orbit" }));
    expect(project.profiles.inquiry?.features).not.toContain("copied");
    expect(project.profiles.incident).toBeDefined();
    const now = value(await core().getTicket(before.ticketNumber as string));
    expect(now.ticket).toMatchObject({
      id: before.id,
      ticket_number: before.ticketNumber,
      status: "NEW",
      subject: "Earlier",
      requester_email: "person@example.com",
      service_name: "orbit",
      thread_id: before.id,
    });
    expect(now.totalTimeline).toBe(was.totalTimeline);
    const said = (detail: typeof now) =>
      detail.timeline
        .map(({ kind, value }) =>
          kind === "message"
            ? `${value.visibility} ${value.body}`
            : `${value.event_type} ${value.metadata}`,
        )
        .sort();
    expect(said(now)).toEqual(said(was));
    // Telling the other side about what the copy already says would repeat it.
    expect(there.state.calls).not.toContain("notify");
    // And it stays that way without another word.
    there.state.calls.length = 0;
    await scheduled();
    expect(there.state.calls.filter((name) => !["get", "list"].includes(name))).toEqual([]);
  });

  it("gives a new inquiry its number, and what was written stays here", async () => {
    await handOver();
    const made = await contact("New question");
    expect(made.ticketNumber).toMatch(/^TK-1\d{6}$/);
    const found = value(await api.get({ ref: made.ticketNumber as string }));
    expect(found).toMatchObject({
      title: "New question",
      url: `https://console.example.com/${made.id}`,
      source: { system: "inquiry-platform", ref: made.id, channel: "web_form" },
    });
    expect(JSON.stringify(there.told)).not.toMatch(/private words|person@example/);
    // The one that opened it is no reply.
    expect(there.state.calls).not.toContain("notify");
  });

  it("takes inquiries in during an outage and catches up", async () => {
    await handOver();
    there.state.down = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const made = await contact("While it is down");
    expect(made.ticketNumber).toBeFalsy();
    expect(code(await core().getTicket(made.id))).toBe("INTERNAL_ERROR");
    expect(code(await core().listTickets({}))).toBe("INTERNAL_ERROR");
    // Somebody is waiting for this answer.
    const replied = await core().sendSupportReply(
      { threadId: made.id, bodyText: "On it", idempotencyKey: "reply-key-0001" },
      admin,
    );
    expect(code(replied)).toBe("OK");
    await settled();

    there.state.down = false;
    await scheduled();
    await scheduled();
    const ticket = value(await core().getTicket(made.id)).ticket;
    expect(ticket.ticket_number).toMatch(/^TK-1\d{6}$/);
    expect(ticket.first_response_at).not.toBeNull();
  }, 20_000);

  it("tells the operator the number everybody knows, or how to find it without one", async () => {
    await handOver();
    const publish = vi.fn(async () => ({ ok: true, value: { status: "stored" } }));
    const on = { ...env(), NOTIFICATION_HUB: { publish } };
    const made = await contact("With a number", "orbit", on);
    await scheduled(on);
    expect(JSON.stringify(publish.mock.calls)).toContain(made.ticketNumber);
    publish.mockClear();
    there.state.down = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const later = await contact("Without one", "orbit", on);
    await scheduled(on);
    const said = JSON.stringify(publish.mock.calls);
    expect(said).toContain(`https://console.example.com/${later.id}`);
    expect(said).not.toMatch(/TK-\d/);
  }, 40_000);

  it("lists both kinds of project together, and each console only its own", async () => {
    const ours = await contact("Prism question", "prism");
    await handOver();
    const theirs = await contact("Orbit question");
    const all = value(await core().listTickets({}));
    expect(all.total).toBe(2);
    expect(all.items.map((ticket) => ticket.id)).toEqual([ours.id, theirs.id]);
    expect(value(await core().listTickets({ limit: 1, offset: 1 })).items).toMatchObject([
      { id: theirs.id, requester_email: "person@example.com", operator_source: "web_form" },
    ]);
    for (const query of [theirs.ticketNumber, "words about Orbit", "Orbit question"])
      expect(value(await core().listTickets({ query })).items.map((t) => t.id)).toEqual([
        theirs.id,
      ]);
    expect(value(await core().listTickets({ status: "CLOSED" })).total).toBe(0);
    expect(value(await core().listTickets({ sources: ["email"] })).total).toBe(0);
    expect(value(await core().ticketDashboard())).toMatchObject({ open: 2, unacknowledged: 2 });
    const apps = value(await core().listApps({}));
    expect(apps.map((app) => app.openSupport)).toEqual([1, 1]);
    expect(value(await core().getDashboard()).openSupport).toBe(2);

    const scoped = core({ scope: { services: ["prism"] } });
    expect(value(await scoped.listTickets({})).items.map((t) => t.id)).toEqual([ours.id]);
    expect(code(await scoped.getTicket(theirs.ticketNumber as string))).toBe("NOT_FOUND");
    expect(code(await scoped.acknowledgeTicket(theirs.id, admin))).toBe("NOT_FOUND");
    expect(value(await scoped.getDashboard()).openSupport).toBe(1);
    expect(code(await console_().getTicket("orbit", ours.ticketNumber as string))).toBe(
      "NOT_FOUND",
    );
  });

  it("is worked on from the project's console", async () => {
    await handOver();
    const made = await contact("Please help");
    const own = console_();
    const listed = value(await own.listTickets("orbit", { status: "open" }));
    expect(listed.items).toMatchObject([{ id: made.id, number: made.ticketNumber, status: "NEW" }]);

    const opened = value(await own.getTicket("orbit", made.ticketNumber as string));
    const taken = value(
      await own.changeTicket(
        "orbit",
        made.id,
        { revision: opened.revision, status: "ACKNOWLEDGED" },
        person,
      ),
    );
    expect(taken).toMatchObject({ status: "ACKNOWLEDGED", assignee: person.id });
    const started = value(
      await own.changeTicket(
        "orbit",
        made.id,
        { revision: taken.revision, status: "IN_PROGRESS" },
        person,
      ),
    );
    expect(started).toMatchObject({ status: "IN_PROGRESS", assignee: person.id });
    expect(
      code(
        await own.changeTicket(
          "orbit",
          made.id,
          { revision: opened.revision, status: "RESOLVED", resolution: "RESOLVED" },
          person,
        ),
      ),
    ).toBe("CONFLICT");
    const noted = value(
      await own.addNote("orbit", made.id, { body: "Checked", idempotencyKey: "note-1" }, person),
    );
    expect(JSON.stringify(noted.timeline)).toContain("Checked");

    const reply = { body: "Here is how", idempotencyKey: "reply-key-0001" };
    const answered = value(await own.reply("orbit", made.id, reply, person));
    await settled();
    expect(sent.at(-1)).toMatchObject({ to: ["person@example.com"] });
    expect(value(await api.get({ ref: made.ticketNumber as string })).respondedAt).not.toBeNull();

    const done = value(
      await own.changeTicket(
        "orbit",
        made.id,
        {
          revision: value(await own.getTicket("orbit", made.id)).revision,
          status: "RESOLVED",
          resolution: "RESOLVED",
        },
        person,
      ),
    );
    expect(answered.status).toBe("IN_PROGRESS");
    expect(done).toMatchObject({ status: "RESOLVED", resolution: "RESOLVED" });
    const again = { body: "One more thing", idempotencyKey: "reply-key-0002" };
    expect(code(await own.reply("orbit", made.id, again, person))).toBe("CONFLICT");
    const count = sent.length;
    expect(
      value(await own.reply("orbit", made.id, { ...again, reopenIfResolved: true }, person)).status,
    ).toBe("IN_PROGRESS");
    expect(sent.length).toBe(count + 1);
  });

  it("reopens for the requester, and merges what one person sent twice", async () => {
    await handOver();
    const [first, second] = [await contact("One"), await contact("Two")];
    const admins = core();
    const revision = async (id: string) => value(await core().getTicket(id)).ticket.revision;
    value(
      await admins.changeTicket(
        {
          id: first.id,
          revision: await revision(first.id),
          status: "RESOLVED",
          resolution: "RESOLVED",
        },
        admin,
      ),
    );
    const services = buildServices(env() as never, (work) => {
      running.push({ waitUntil() {} } as never);
      void work;
    });
    value(
      await services.support.addMessage(
        { threadId: first.id, direction: "inbound", bodyText: "It broke again" } as never,
        { type: "app", id: "form" } as never,
      ),
    );
    await services.handoff.flush();
    expect(value(await core().getTicket(first.id)).ticket.status).toBe("IN_PROGRESS");

    const merged = value(
      await admins.mergeTickets(
        {
          id: second.id,
          target_id: first.id,
          revision: await revision(second.id),
          target_revision: await revision(first.id),
        },
        admin,
      ),
    );
    expect(merged.ticket).toMatchObject({ status: "CLOSED", resolution: "DUPLICATE" });
    expect(value(await core().listTickets({})).items.map((t) => t.id)).toEqual([first.id]);
  });

  it("shows the project's incidents, which nobody can answer by mail", async () => {
    await handOver();
    await contact("A question");
    const monitor = there.as("monitor");
    const { number } = value(
      await monitor.open({
        project: "orbit",
        kind: "incident",
        ref: "outage-1",
        title: "API is down",
        channel: "monitor",
        url: "https://status.example.com/1",
      }),
    );
    const listed = value(await console_().listTickets("orbit"));
    expect(listed.total).toBe(2);
    expect(listed.items.find((ticket) => ticket.number === number)).toMatchObject({
      type: "other",
      status: "NEW",
      url: "https://status.example.com/1",
    });
    const incident = value(await console_().getTicket("orbit", number));
    expect(incident.canReply).toBe(false);
    const working = value(
      await console_().changeTicket(
        "orbit",
        incident.id,
        { revision: incident.revision, status: "IN_PROGRESS" },
        person,
      ),
    );
    expect(working.status).toBe("IN_PROGRESS");
    expect(code(await core({ scope: { services: ["prism"] } }).getTicket(number))).toBe(
      "NOT_FOUND",
    );
    // Not an inquiry nobody has looked at.
    const operations = bind(InquiryOperations as never, { project: "orbit" }) as InquiryOperations;
    expect(await operations.countUntriagedInquiries()).toBe(1);
  });

  it("goes back to the tickets here when the setting is taken out again", async () => {
    await handOver();
    const made = await contact("Written meanwhile");
    const back = bind(AdminCore as never, undefined, env(false)) as AdminCore;
    const ticket = value(await back.getTicket(made.id)).ticket;
    expect(ticket).toMatchObject({ status: "NEW", ticket_number: made.ticketNumber });
    expect(value(await back.listTickets({ service_id: orbit })).total).toBe(1);
    expect(prism).toBeTruthy();
  });

  describe("the reports it already had", () => {
    /** The moderation platform, as far as a hand-over goes. */
    const moderation = () => {
      const reports = new Map<string, Record<string, unknown>>();
      const replies: unknown[] = [];
      const flaw: Record<string, unknown> = {};
      const answer = <T>(value: T) => ({ ok: true as const, value });
      return {
        reports,
        replies,
        flaw,
        binding: {
          importReport: async (input: { reportId: string }) => {
            reports.set(input.reportId, structuredClone(input));
            return answer({ outcome: "imported" });
          },
          get: async ({ reportId }: { reportId: string }) =>
            answer({ ...reports.get(reportId), ...flaw }),
          receipt: async ({ reportId }: { reportId: string }) =>
            answer({ ticketNumber: reports.get(reportId)?.ticketNumber, status: "reviewing" }),
          replied: async (input: unknown) => {
            replies.push(input);
            return answer({ applied: true });
          },
        },
      };
    };
    const on = (platform: ReturnType<typeof moderation>, switched = true) => ({
      ...env(switched),
      MODERATION: platform.binding,
      PROJECT_FEATURES: { [orbit]: { moderationPlatform: true } },
    });
    const report = {
      projectSlug: "orbit",
      externalReportId: "old-report",
      targetType: "post",
      targetId: "post-1",
      reason: "spam",
      description: "private words about it",
      reporterEmail: "person@example.com",
    };
    const submit = async (with_: object) => {
      const intake = bind(Intake, { caller: "form", projects: ["orbit"] }, with_);
      const receipt = value(await intake.submitReport(report));
      await settled();
      return receipt;
    };
    const storage_ = () => buildServices(testEnv as never, () => {}).registry.forProject(orbit);
    const evidence = async (reportId: string, expired: string | null) =>
      (await storage_())
        .prepare(
          "INSERT INTO report_attachments(id,report_id,r2_key,content_type,original_filename,byte_size,sha256,created_at,expired_at) VALUES('a1',?,'k','image/png',NULL,3,?,?,?)",
        )
        .bind(reportId, "c".repeat(64), new Date().toISOString(), expired)
        .run();

    it("move with their history, ticket and mail, and are worked on there", async () => {
      const old = await submit(env(false));
      const before = bind(AdminCore as never, undefined, env(false)) as AdminCore;
      value(await before.changeReportStatus({ reportId: old.reportId, to: "reviewing" }, admin));
      value(await before.addReportNote({ reportId: old.reportId, note: "Looked at it" }, admin));
      await evidence(old.reportId, "2026-02-01T00:00:00.000Z");
      // As the mail provider confirms it.
      await (await storage_())
        .prepare("UPDATE support_messages SET provider_message_id='<receipt@example.com>'")
        .run();
      await handOver();
      const platform = moderation();
      await scheduled(on(platform));

      expect(platform.reports.get(old.reportId)).toMatchObject({
        project: "orbit",
        externalId: "old-report",
        ticketNumber: old.ticketNumber,
        status: "reviewing",
        detail: "private words about it",
        contactable: true,
        evidence: [{ sha256: "c".repeat(64), expiredAt: "2026-02-01T00:00:00.000Z" }],
      });
      const events = platform.reports.get(old.reportId)?.events as Array<{ type: string }>;
      expect(events.map(({ type }) => type)).toEqual(
        expect.arrayContaining(["created", "status_changed", "note_added"]),
      );
      expect(
        value(await api.describe({ project: "orbit" })).profiles.report?.features,
      ).not.toContain("copied");
      // The same number, now the other platform's; listed once.
      const core_ = () => bind(AdminCore as never, undefined, on(platform)) as AdminCore;
      const { ticket } = value(await core_().getTicket(old.ticketNumber as string));
      expect(ticket).toMatchObject({ type: "REPORT", ticket_number: old.ticketNumber });
      expect(value(await api.get({ ref: old.ticketNumber as string })).source.system).toBe(
        "moderation",
      );
      const listed = value(await core_().listTickets({ domain: "report" }));
      expect(listed.items.map((item) => item.ticket_number)).toEqual([old.ticketNumber]);
      // What is left here is history.
      value(await core_().getReport(old.reportId));
      expect(
        code(await core_().changeReportStatus({ reportId: old.reportId, to: "closed" }, admin)),
      ).toBe("NOT_FOUND");
      expect(await submit(on(platform))).toMatchObject({
        reportId: old.reportId,
        ticketNumber: old.ticketNumber,
        duplicate: true,
      });
      // The reporter answers the mail they once got, and the reviewer hears of it.
      const { forwarded } = buildServices(on(platform) as never, () => {});
      expect(
        await forwarded.receive(
          {
            from: "person@example.com",
            subject: "Re",
            bodyText: "More words",
            inReplyTo: "<receipt@example.com>",
            references: [],
            attachments: [],
          } as never,
          { messageId: "<answer@example.com>", project: "orbit" },
        ),
      ).toBe(true);
      expect(platform.replies).toMatchObject([{ project: "orbit", reportId: old.reportId }]);

      // Done once, for good.
      platform.reports.clear();
      there.state.calls.length = 0;
      await scheduled(on(platform));
      expect(platform.reports.size).toBe(0);
      expect(there.state.calls.filter((name) => !["get", "list"].includes(name))).toEqual([]);
    });

    it.each([
      ["differs over there", async () => {}, { status: "closed" }],
      ["still has its evidence", (id: string) => evidence(id, null), {}],
    ])("stay here while one %s", async (_name, prepare, flaw) => {
      const old = await submit(env(false));
      await prepare(old.reportId);
      await handOver();
      const platform = moderation();
      Object.assign(platform.flaw, flaw);
      await scheduled(on(platform));
      expect(value(await api.get({ ref: old.ticketNumber as string })).source.system).toBe(
        "inquiry-platform",
      );
      const core_ = bind(AdminCore as never, undefined, on(platform)) as AdminCore;
      value(await core_.changeReportStatus({ reportId: old.reportId, to: "reviewing" }, admin));
      expect(
        await db.prepare("SELECT reports_at FROM ticket_switches").first("reports_at"),
      ).toBeNull();
    });
  });
});
