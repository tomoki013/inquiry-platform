import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import type { IntakeProps } from "@inquiry-platform/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeldContacts } from "../src/held-contacts";
import { Intake } from "../src/intake";
import { harness, seedApp, testEnv } from "./harness";

const props: IntakeProps = { caller: "project-api", projects: ["prism"] };
const contact = (overrides: Record<string, unknown> = {}) => ({
  projectSlug: "prism",
  idempotencyKey: "held-1",
  subject: "Private subject",
  message: "Private message",
  email: "reader@example.com",
  name: "Private name",
  channel: "web_form" as const,
  ...overrides,
});
const brokenDatabase = {
  prepare() {
    throw new Error("D1 is down");
  },
};
const namespace = testEnv.HELD_CONTACTS as DurableObjectNamespace<HeldContacts>;
const stub = () => namespace.getByName("contacts");

async function submit(env: object, input = contact()) {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", { value: props });
  const result = await new Intake(ctx, { ...testEnv, ...env } as never).submitContact(input);
  await waitOnExecutionContext(ctx);
  return result;
}
const outage = (input = contact()) => submit({ DB: brokenDatabase }, input);
const rows = () =>
  runInDurableObject(stub(), (_, state) => state.storage.sql.exec("SELECT * FROM held").toArray());
const threads = async () =>
  (await testEnv.DB.prepare("SELECT created_at FROM support_threads").all()).results;

/** Runs the retry with a hub, and as if `age` had passed since the contact arrived. */
async function retry(age: number, ok = false, status = "accepted") {
  const publish = vi.fn(async (_project: string, _event: { id: string }) => ({ status }));
  const next = await runInDurableObject(stub(), async (instance, state) => {
    state.storage.sql.exec("UPDATE held SET received_at=?", Date.now() - age);
    await state.storage.deleteAlarm();
    const target = instance as unknown as { env: object; retry: HeldContacts["retry"] };
    const env = target.env;
    target.env = { ...env, NOTIFICATION_HUB: { publish } };
    await target.retry(async () =>
      ok
        ? {
            ok: true,
            value: { ticketNumber: "TK-1", receiptId: "1", status: "OPEN", duplicate: false },
          }
        : { ok: false, error: { code: "INTERNAL_ERROR", message: "" } },
    );
    target.env = env;
    const alarm = await state.storage.getAlarm();
    return alarm === null ? null : Math.round((alarm - Date.now()) / 60_000);
  });
  return { publish, next };
}

beforeEach(async () => {
  const h = await harness();
  await seedApp(h, "prism");
  await seedApp(h, "margin");
});
afterEach(async () => {
  await runInDurableObject(stub(), async (_, state) => {
    state.storage.sql.exec("DELETE FROM held");
    await state.storage.deleteAlarm();
  });
});

describe("contacts during a database outage", () => {
  it("accepts and holds one, and files it once from its alarm", async () => {
    expect(await outage()).toEqual({
      ok: true,
      value: { ticketNumber: null, receiptId: "", status: "OPEN", duplicate: false },
    });
    // The person's client sends it again.
    await outage();
    expect(await rows()).toHaveLength(1);
    expect(await threads()).toHaveLength(0);

    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(await rows()).toHaveLength(0);
    expect(await threads()).toHaveLength(1);
    expect(await runDurableObjectAlarm(stub())).toBe(false);
    // Sent once more after that, it is still the same ticket.
    expect(await submit({})).toMatchObject({ ok: true, value: { duplicate: true } });
  });

  it("keeps the time the contact arrived", async () => {
    await outage();
    const at = Date.now() - 3 * 60 * 60_000;
    await runInDurableObject(stub(), (_, state) => {
      state.storage.sql.exec("UPDATE held SET received_at=?", at);
    });
    await runDurableObjectAlarm(stub());
    expect(await threads()).toEqual([{ created_at: new Date(at).toISOString() }]);
  });

  it("holds nothing the platform refused, and no Turnstile token", async () => {
    expect(await submit({}, contact({ projectSlug: "margin" }))).toMatchObject({ ok: false });
    expect(await submit({}, contact({ email: "not an address" }))).toMatchObject({ ok: false });
    expect(await outage(contact({ turnstileToken: "token" }))).toMatchObject({
      ok: false,
      error: { code: "INTERNAL_ERROR" },
    });
    expect(await rows()).toHaveLength(0);
  });

  it("refuses the contact when it cannot be held", async () => {
    for (const HELD_CONTACTS of [
      undefined,
      {
        getByName: () => ({ hold: () => Promise.reject(new Error("down")) }),
      },
    ])
      expect(await submit({ DB: brokenDatabase, HELD_CONTACTS })).toMatchObject({
        ok: false,
        error: { code: "INTERNAL_ERROR" },
      });
  });

  it("tells the operator once a day while it waits, without what was written", async () => {
    await outage();
    const first = await retry(2 * 60_000);
    expect(first.next).toBe(5);
    expect(first.publish).toHaveBeenCalledWith(
      "prism",
      expect.objectContaining({ kind: "contact.waiting", requiresAction: false }),
    );
    expect(JSON.stringify(first.publish.mock.calls)).not.toMatch(/Private|reader@/);

    const later = await retry(25 * 60 * 60_000);
    expect(later.next).toBe(30);
    expect(later.publish.mock.calls[0]?.[1]).toMatchObject({ requiresAction: true });
    expect(await rows()).toHaveLength(1);

    // A hub that did not take it is asked again soon.
    expect((await retry(25 * 60 * 60_000, false, "unauthorized")).next).toBe(5);
    const done = await retry(0, true);
    expect(done.next).toBeNull();
    expect(done.publish).not.toHaveBeenCalled();
  });

  it("is encrypted wherever the deployment encrypts", async () => {
    await runInDurableObject(stub(), async (instance) => {
      const target = instance as unknown as { env: object; hold: HeldContacts["hold"] };
      const env = target.env;
      const key = btoa("0123456789abcdef0123456789abcdef").replace(/=+$/, "");
      target.env = { ...env, PII_ENCRYPTION_KEYS: `k1:${key}` };
      await target.hold(props, contact());
      target.env = env;
    });
    const stored = JSON.stringify(await rows());
    expect(stored).toContain("private:v1:");
    expect(stored).not.toMatch(/Private (subject|message|name)|reader@/);
  });
});
