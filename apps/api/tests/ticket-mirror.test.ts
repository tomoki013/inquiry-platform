import { beforeEach, expect, it, vi } from "vitest";
import AdminCore from "../src/index";
import { buildServices } from "../src/services";
import { admin, appActor, harness, seedApp, testEnv } from "./harness";

interface Sent {
  project: string;
  ref: string;
  channel: string;
  url: string | null;
  ticket: { id: string; ticket_number: string; status: string; revision: number };
  events: Array<{ actor_id: string | null }>;
  notes: Array<{ sender: string | null; body: string }>;
  relations: Array<{ target_ticket_id: string }>;
}

/** The other platform: it can be down, refuse one ticket, or have been worked in. */
function platform() {
  const tickets = new Map<string, Sent>();
  const projects = new Map<string, { id: string; name: string; profiles: object }>();
  const state = { down: false, refuse: "", broken: "", diverged: new Set<string>(), calls: 0 };
  return {
    state,
    tickets,
    projects,
    describe: async ({ project }: { project: string }) => {
      if (state.down) throw new Error("down");
      const value = projects.get(project);
      return value
        ? { ok: true as const, value }
        : { ok: false as const, error: { code: "NOT_FOUND", message: "" } };
    },
    putProject: async (input: { id: string; name: string; profiles: object }) => {
      projects.set(input.id, input);
      return { ok: true as const, value: input };
    },
    importV1: async (input: Sent) => {
      state.calls++;
      if (state.down || input.ref === state.broken) throw new Error("down");
      if (input.ref === state.refuse)
        return { ok: false as const, error: { code: "VALIDATION_ERROR", message: "" } };
      if (state.diverged.has(input.ref))
        return { ok: true as const, value: { outcome: "diverged" as const } };
      tickets.set(input.ref, structuredClone(input));
      return { ok: true as const, value: { outcome: "imported" as const } };
    },
  };
}

let there: ReturnType<typeof platform>;
let env: Record<string, unknown>;
let app: string;
let services: ReturnType<typeof buildServices>;

beforeEach(async () => {
  const h = await harness();
  app = await seedApp(h, "orbit");
  await seedApp(h, "prism");
  there = platform();
  env = {
    ...testEnv,
    OPERATOR_TICKET_URL_TEMPLATE: "https://console.example.com/{ticketNumber}",
    TICKET_PLATFORM: there,
    TICKET_PROJECTS: { [app]: { project: "orbit", name: "Orbit" } },
  };
  services = buildServices(env as never, () => {});
});

const open = async (subject = "Question", slug = "orbit") => {
  const made = await services.support.createThread(
    {
      appSlug: slug,
      source: "web_form",
      subject,
      bodyText: "Private body",
      requesterEmail: "person@example.com",
    },
    appActor,
  );
  if (!made.ok) throw new Error(made.error.code);
  return made.value.id;
};
const run = () => services.mirror.run();

it("copies a ticket, follows its changes, and sends nothing that did not change", async () => {
  const ref = await open();
  await open("Other project", "prism");
  await run();
  expect([...there.tickets.keys()]).toEqual([ref]);
  const first = there.tickets.get(ref);
  expect(first).toMatchObject({ project: "orbit", channel: "web_form", ticket: { status: "NEW" } });
  expect(first?.url).toBe(`https://console.example.com/${first?.ticket.ticket_number}`);
  await run();
  expect(there.state.calls).toBe(1);

  const id = first?.ticket.id as string;
  const note = await services.tickets.note({ id, body: "Looked", idempotencyKey: "n" }, admin);
  expect(note.ok).toBe(true);
  expect((await services.tickets.ack(id, admin)).ok).toBe(true);
  await run();
  const next = there.tickets.get(ref);
  expect(next?.ticket.status).toBe("ACKNOWLEDGED");
  expect(next?.notes).toMatchObject([{ body: "Looked" }]);
  // Never the correspondence, nor anybody's address.
  expect(JSON.stringify(next)).not.toMatch(/Private body|@example\.com/);
});

it("adds its own kinds to a project and keeps what was there", async () => {
  const incident = { workflow: "incident", features: ["autoResolve"] };
  there.projects.set("orbit", { id: "orbit", name: "Named there", profiles: { incident } });
  await open();
  await run();
  expect(there.projects.get("orbit")).toMatchObject({
    name: "Named there",
    profiles: {
      incident,
      inquiry: { workflow: "standard", features: expect.arrayContaining(["copied"]) },
      report: { features: expect.arrayContaining(["sourceDecides"]) },
    },
  });
});

it("catches up after an outage, and one bad ticket does not hold up the rest", async () => {
  const [bad, broken, good] = [await open("1"), await open("2"), await open("3")];
  there.state.down = true;
  await expect(run()).rejects.toThrow("down");
  there.state.down = false;
  there.state.refuse = bad;
  there.state.broken = broken;
  await run();
  expect([...there.tickets.keys()]).toEqual([good]);
  const calls = there.state.calls;
  await run();
  // The refused one waits until it changes; the broken one is tried again.
  expect(there.state.calls).toBe(calls + 1);
  there.state.broken = "";
  await run();
  expect(there.tickets.has(broken)).toBe(true);
});

it("sends related tickets again once both are there, and leaves diverged ones alone", async () => {
  const [a, b] = [await open("1"), await open("2")];
  const related = await services.tickets.relation(
    { id: a, target_id: b, relation_type: "RELATED" },
    admin,
  );
  expect(related.ok).toBe(true);
  await run();
  const calls = there.state.calls;
  await run();
  expect(there.state.calls).toBe(calls + 1);
  expect(there.tickets.get(a)?.relations).toMatchObject([{ target_ticket_id: b }]);
  await run();
  expect(there.state.calls).toBe(calls + 1);

  there.state.diverged.add(b);
  await services.tickets.ack(b, admin);
  await run();
  await services.tickets.note({ id: b, body: "x", idempotencyKey: "n" }, admin);
  await run();
  expect(there.state.calls).toBe(calls + 2);
});

it("compares both sides and names the tickets that differ", async () => {
  const [a, b] = [await open("1"), await open("2")];
  await run();
  const number = (ref: string) => there.tickets.get(ref)?.ticket.ticket_number as string;
  const item = (number: string, status = "NEW") => ({
    number,
    status,
    priority: "P3",
    resolution: null,
    nextAction: null,
    slaState: "OK",
  });
  const list = vi.fn(async (_project: string, { sources }: { sources: string[] }) => {
    const items = sources.includes("report")
      ? []
      : [item(number(a)), item(number(b), "RESOLVED"), item("TK-1000001")];
    return { ok: true as const, value: { items, total: items.length } };
  });
  const said: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => said.push(String(line)));
  vi.useFakeTimers({ now: new Date("2026-01-01T03:00:00Z"), toFake: ["Date"] });
  try {
    const core = new AdminCore(
      { waitUntil() {}, props: undefined } as never,
      { ...env, TICKET_PLATFORM_V1: { listTickets: list } } as never,
    );
    await core.scheduled();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
  const compared = said
    .filter((line) => line.includes("ticket_mirror.compared"))
    .map((line) => JSON.parse(line));
  expect(compared).toMatchObject([
    { project: "orbit", total: 2, differing: 1, numbers: [number(b)] },
  ]);
});

it("asks the mail provider about recent mail only in a scheduled run", async () => {
  const [recent, old] = [await open("Recent"), await open("Old")];
  const sent = (id: string, thread: string, at: Date) =>
    testEnv.DB.prepare(
      "INSERT INTO support_messages(id,thread_id,direction,sender,recipient,body_text,transport_id,created_at) VALUES(?,?,'outbound','a@example.com','b@example.com','Hello',?,?)",
    )
      .bind(id, thread, `transport-${id}`, at.toISOString())
      .run();
  await sent("new-1", recent, new Date());
  await sent("new-2", recent, new Date());
  await sent("old-1", old, new Date(Date.now() - 30 * 86_400_000));
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url).split("/").pop() as string);
    return new Response("{}", { status: 404 });
  });
  const mail = {
    MAIL_API_KEY: "key",
    PROJECT_MAIL_PROVIDERS: { [app]: { apiKeyBinding: "MAIL_API_KEY", lookupMessageIds: true } },
  };
  try {
    const core = new AdminCore({ waitUntil() {} } as never, { ...env, ...mail } as never);
    await core.scheduled();
    expect(asked.sort()).toEqual(["transport-new-1", "transport-new-2"]);
    asked.length = 0;
    await buildServices({ ...env, ...mail } as never, () => {}).reply.refreshMessageIds();
    expect(asked.sort()).toEqual(["transport-new-1", "transport-new-2", "transport-old-1"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("never asks a shared mail key for mail records unless its route allows it", async () => {
  const thread = await open("Quiet");
  await testEnv.DB.prepare(
    "INSERT INTO support_messages(id,thread_id,direction,sender,recipient,body_text,transport_id,created_at) VALUES('quiet-1',?,'outbound','a@example.com','b@example.com','Hello','transport-quiet-1',?)",
  )
    .bind(thread, new Date().toISOString())
    .run();
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url));
    return new Response("{}", { status: 401 });
  });
  try {
    for (const routes of [undefined, { [app]: { apiKeyBinding: "MAIL_API_KEY" } }])
      await buildServices(
        { ...env, MAIL_API_KEY: "key", PROJECT_MAIL_PROVIDERS: routes } as never,
        () => {},
      ).reply.refreshMessageIds();
    expect(asked).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});
