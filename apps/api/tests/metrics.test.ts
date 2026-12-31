import { beforeEach, expect, it, vi } from "vitest";
import { DeliveryJobs } from "../src/domain/delivery-jobs";
import { recordBacklog } from "../src/domain/metrics";
import type { AdminCoreEnv } from "../src/env";
import { type Harness, harness } from "./harness";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
const NOW = Date.parse("2026-01-02T00:00:00Z");
const MINUTE = 60_000;

function measured(over: Partial<AdminCoreEnv> = {}) {
  const METRICS = { writeDataPoint: vi.fn() };
  const env = { DB: h.db, METRICS, ...over } as unknown as AdminCoreEnv;
  return { env, points: () => METRICS.writeDataPoint.mock.calls.map(([point]) => point) };
}

it("measures from when a job was made, and forgets a failure after a day", async () => {
  const jobs = (at: number) =>
    new DeliveryJobs(
      h.db,
      async () => {},
      () => at,
    );
  const text = { private: "reader@example.com" };
  await jobs(NOW - 40 * MINUTE)
    .statement("old", "unassigned", "notification_email", text)
    .run();
  await jobs(NOW - MINUTE)
    .statement("new", "unassigned", "notification_email", text)
    .run();
  for (const [id, at] of [
    ["failed today", NOW - 60 * MINUTE],
    ["failed before", NOW - 48 * 60 * MINUTE],
  ] as const) {
    await jobs(at).statement(id, "unassigned", "notification_email", text).run();
    await h.db.prepare("UPDATE delivery_jobs SET state='failed' WHERE id=?").bind(id).run();
  }
  // Retried a moment ago: it has still waited 40 minutes.
  await h.db
    .prepare("UPDATE delivery_jobs SET next_attempt_at=?,updated_at=? WHERE id='old'")
    .bind(new Date(NOW + MINUTE).toISOString(), new Date(NOW).toISOString())
    .run();

  const { env, points } = measured();
  await recordBacklog(env, NOW);
  expect(points()).toEqual([
    { indexes: ["inquiry-core"], blobs: ["deliveries", "gauge", ""], doubles: [2_400, 2, 1] },
  ]);
});

it("still says how many contacts are held while the database is down", async () => {
  const waiting = vi.fn(async () => ({ waiting: 2, since: NOW - 10 * MINUTE }));
  const { env, points } = measured({
    DB: { prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error("down")) }) }) },
    HELD_CONTACTS: { getByName: () => ({ waiting }) },
  } as never);
  await expect(recordBacklog(env, NOW)).rejects.toThrow("backlog_unreadable");
  expect(points()).toEqual([
    { indexes: ["inquiry-core"], blobs: ["held_contacts", "gauge", ""], doubles: [600, 2, 0] },
  ]);
});

it("reads nothing without the binding", async () => {
  await expect(recordBacklog({} as AdminCoreEnv)).resolves.toBeUndefined();
});
