import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import type { IntakeProps } from "@inquiry-platform/core";
import { createInquiryClient, type IntakeBinding } from "@inquiry-platform/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Intake } from "../src/intake";
import { ReporterMail } from "../src/reporter-mail";
import { buildServices } from "../src/services";
import { harness, seedApp, testEnv } from "./harness";

const externalId = "11111111-1111-4111-8111-111111111111";
const props: IntakeProps = { caller: "project-api", projects: ["orbit"] };
const report = (overrides: Record<string, unknown> = {}) => ({
  projectSlug: "orbit",
  externalReportId: externalId,
  targetType: "post",
  targetId: "content-1",
  targetOwnerId: "author-1",
  reason: "harassment",
  description: "Private detail",
  reporterId: "reporter-1",
  reporterEmail: "reporter@example.com",
  ...overrides,
});
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

/** The other platform: it can be down, and it knows a report by its id. */
function moderation() {
  const reports = new Map<string, Record<string, unknown>>();
  const replies = new Set<string>();
  const evidence: Request[] = [];
  const state = { down: false, status: "open" };
  const up = () => {
    if (state.down) throw new Error("moderation is down");
  };
  const receipt = (reportId: string) => ({
    ok: true as const,
    value: { reportId, ticketNumber: "TK-1000001", status: state.status, duplicate: false },
  });
  return {
    state,
    reports,
    replies,
    evidence,
    binding: {
      submit: vi.fn(async (input: { reportId: string }) => {
        up();
        reports.set(input.reportId, input);
        return receipt(input.reportId);
      }),
      receipt: async (input: { reportId: string }) => {
        up();
        return receipt(input.reportId);
      },
      replied: async (input: { eventId: string }) => {
        up();
        replies.add(input.eventId);
        return { ok: true as const, value: { applied: true } };
      },
      fetch: async (request: Request) => {
        up();
        evidence.push(request.clone() as Request);
        const byteSize = (await request.arrayBuffer()).byteLength;
        return Response.json({ evidenceId: "e-1", sha256: "s", byteSize }, { status: 201 });
      },
    },
  };
}

let appId: string;
let platform: ReturnType<typeof moderation>;
let env: Record<string, unknown>;
let sent: Array<{ to: string | string[]; subject: string; text: string; key: string | null }>;

beforeEach(async () => {
  const h = await harness();
  appId = await seedApp(h, "orbit");
  await seedApp(h, "prism");
  platform = moderation();
  sent = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const mail = JSON.parse(String(init.body));
    const key = new Headers(init.headers).get("idempotency-key");
    if (!sent.some((earlier) => earlier.key === key)) sent.push({ ...mail, key });
    return Response.json({ id: crypto.randomUUID() });
  });
  env = {
    ...testEnv,
    MODERATION: platform.binding,
    MAIL_API_KEY: "test",
    HASH_PEPPER: "pepper",
    PROJECT_FEATURES: features(true),
  };
});
afterEach(() => vi.unstubAllGlobals());

const features = (moderationPlatform: boolean) => ({
  [appId]: {
    moderationPlatform,
    report: { receipt: true, reply: true, inbound: true, attachments: true },
  },
});

function context(value: unknown) {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", { value });
  return ctx;
}
async function intake<T>(
  use: (client: ReturnType<typeof createInquiryClient>) => Promise<T>,
  grant = props,
) {
  const ctx = context(grant);
  const target = new Intake(ctx, env as never);
  const result = await use(
    createInquiryClient({
      submitContact: target.submitContact.bind(target),
      submitReport: target.submitReport.bind(target),
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        target.fetch(new Request(input, init)),
    } as IntakeBinding),
  );
  await waitOnExecutionContext(ctx);
  return result;
}
const submit = async (overrides = {}) => {
  const result = await intake((client) => client.createReport(report(overrides)));
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
};
/** The next scheduled run, with every wait over. */
const cron = async () => {
  await testEnv.DB.prepare("UPDATE delivery_jobs SET next_attempt_at='1970-01-01'").run();
  await buildServices(env as never, () => {}).jobs.drain();
};
const count = (table: string) =>
  testEnv.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n");
const mailApi = (projects = ["orbit"]) =>
  new ReporterMail(context({ caller: "moderation", projects }), env as never);

async function receive(overrides: { from?: string; subject?: string; id?: string } = {}) {
  const raw = [
    `From: <${overrides.from ?? "reporter@example.com"}>`,
    "To: support@example.com",
    `Subject: ${overrides.subject ?? `Re: [ID] =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(`[通報ID:${externalId}]`)))}?=`}`,
    `Message-ID: <${overrides.id ?? "reply-1"}@example.com>`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="x"',
    "",
    "--x",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Private answer",
    "--x",
    "Content-Type: image/png",
    'Content-Disposition: attachment; filename="proof.png"',
    "Content-Transfer-Encoding: base64",
    "",
    btoa(String.fromCharCode(...PNG)),
    "--x--",
  ].join("\r\n");
  const services = buildServices(env as never, () => {});
  const response = await services.inbound.store(
    new Request("https://core/", {
      method: "POST",
      headers: { "X-Mail-To": "support@example.com", "X-Mail-Project": "orbit" },
      body: raw,
    }),
  );
  expect(response.status).toBe(202);
  await services.jobs.drain();
}

describe("a project whose reports the moderation platform decides", () => {
  it("hands the report over once, without the address, and sends the receipt itself", async () => {
    const first = await submit();
    expect(first).toMatchObject({ ticketNumber: "TK-1000001", status: "OPEN", duplicate: false });
    platform.state.status = "closed";
    expect(await submit()).toEqual({ ...first, status: "CLOSED", duplicate: true });
    await cron();
    expect(platform.binding.submit).toHaveBeenCalledTimes(1);
    const handed = platform.reports.get(first.reportId);
    expect(handed).toMatchObject({
      project: "orbit",
      externalId,
      detail: "Private detail",
      contactable: true,
      reporterRef: expect.stringMatching(/^[0-9a-f]{64}$/),
      authorRef: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(JSON.stringify(handed)).not.toMatch(/reporter@|reporter-1|author-1/);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toContain(`[通報ID:${externalId}]`);
    expect(sent[0]?.text).toContain(`受付ID: ${externalId}`);
    // Nothing of it is decided, numbered or kept here.
    expect(await count("reports")).toBe(0);
    expect(await count("tickets")).toBe(0);
    expect(await count("support_threads")).toBe(0);
    const jobs = await testEnv.DB.prepare("SELECT payload FROM delivery_jobs").all();
    expect(JSON.stringify(jobs.results)).not.toContain("Private");
  });

  it("copies sent at the same moment are one report", async () => {
    const all = await Promise.all([submit(), submit(), submit()]);
    expect(new Set(all.map((receipt) => receipt.reportId)).size).toBe(1);
    expect(platform.reports.size).toBe(1);
    await cron();
    expect(sent).toHaveLength(1);
  });

  it("accepts reports while the platform is down, for as long as that takes", async () => {
    platform.state.down = true;
    const receipt = await submit();
    expect(receipt).toMatchObject({ ticketNumber: null, status: "OPEN", duplicate: false });
    // The person is answered all the same.
    expect(sent).toHaveLength(1);
    const evidence = { bytes: PNG, contentType: "image/png", filename: "証拠.png" };
    const attach = () =>
      intake((client) => client.attachReportEvidence(receipt.reportId, evidence as never));
    expect(await attach()).toMatchObject({ ok: false, error: { code: "STORAGE_ERROR" } });
    for (let i = 0; i < 12; i++) await cron();
    platform.state.down = false;
    await cron();
    await cron();
    expect(platform.reports.size).toBe(1);
    expect(await submit()).toMatchObject({
      ...receipt,
      ticketNumber: "TK-1000001",
      duplicate: true,
    });
    expect(await attach()).toMatchObject({ ok: true, value: { attachmentId: "e-1", byteSize: 8 } });
    expect(platform.evidence[0]?.url).toBe(
      `https://moderation/projects/orbit/reports/${receipt.reportId}/evidence`,
    );
    expect(decodeURIComponent(platform.evidence[0]?.headers.get("x-filename") ?? "")).toBe(
      "証拠.png",
    );
    expect(sent).toHaveLength(1);
  });

  it("takes the reporter's answer with its attachment, and tells the platform once", async () => {
    const { reportId } = await submit();
    platform.state.down = true;
    await receive();
    platform.state.down = false;
    await cron();
    await receive();
    await cron();
    expect(platform.replies.size).toBe(1);
    expect(platform.evidence.length).toBeGreaterThan(0);
    const conversation = await mailApi().conversation({ project: "orbit", reportId });
    expect(conversation).toMatchObject({
      ok: true,
      value: [
        { direction: "outbound", automatic: true },
        { direction: "inbound", body: expect.stringContaining("Private answer") },
      ],
    });
    expect(await count("support_threads")).toBe(0);
  });

  it("files anybody else's mail as before, even when it names the report", async () => {
    await submit();
    await receive({ from: "somebody@example.com" });
    await receive({ subject: "Hello", id: "other" });
    expect(await count("support_threads")).toBe(2);
    expect(platform.replies.size).toBe(0);
  });

  it("lets only the platform's binding write, once per key, to that project's reporters", async () => {
    const { reportId } = await submit();
    const mail = { project: "orbit", reportId, idempotencyKey: "m-1", body: "Private reply" };
    expect((await mailApi().send(mail)).ok).toBe(true);
    expect((await mailApi().send(mail)).ok).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ subject: expect.stringMatching(/^Re: .*通報ID/) });
    for (const answer of [
      await mailApi(["prism"]).send(mail),
      await mailApi(["prism", "orbit"]).send({ ...mail, project: "prism" }),
      await mailApi(["prism"]).conversation({ project: "orbit", reportId }),
      await new ReporterMail(context(undefined), env as never).send(mail),
    ])
      expect(answer).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    const anonymous = await submit({ externalReportId: "r-2", reporterEmail: undefined });
    expect(await mailApi().send({ ...mail, reportId: anonymous.reportId })).toMatchObject({
      ok: false,
      error: { code: "CONFLICT" },
    });
    expect(sent).toHaveLength(2);
  });

  it("answers another project's binding as if the report did not exist", async () => {
    const { reportId } = await submit();
    const evidence = { bytes: PNG, contentType: "image/png" };
    const other = { caller: "other", projects: ["prism"] };
    expect(
      await intake((client) => client.attachReportEvidence(reportId, evidence as never), other),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(platform.evidence).toHaveLength(0);
  });
});

describe("the switch", () => {
  it("is per project and off by default, and moves only new reports", async () => {
    env.PROJECT_FEATURES = features(false);
    const before = await submit();
    expect(platform.reports.size).toBe(0);
    expect(await count("reports")).toBe(1);
    env.PROJECT_FEATURES = features(true);
    expect(await submit()).toMatchObject({ reportId: before.reportId, duplicate: true });
    expect(platform.reports.size).toBe(0);
    const after = await submit({ externalReportId: "r-2" });
    expect(platform.reports.has(after.reportId)).toBe(true);
    // Back again: the report that moved is still known by its id.
    env.PROJECT_FEATURES = features(false);
    expect(await submit({ externalReportId: "r-2" })).toMatchObject({
      reportId: after.reportId,
      duplicate: true,
    });
    expect(await count("reports")).toBe(1);
  });
});
