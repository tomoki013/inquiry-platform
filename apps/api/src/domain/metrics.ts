import type { AdminCoreEnv } from "../env";

const SERVICE = "inquiry-core";
const DAY = 86_400_000;

/**
 * How far this platform is behind, for whoever watches it: seconds the oldest
 * item has waited, how many wait, how many were given up on within a day.
 * Numbers only — no project, ticket, address or text. Without the `METRICS`
 * binding nothing is read or written.
 */
export async function recordBacklog(env: AdminCoreEnv, now = Date.now()): Promise<void> {
  const { METRICS } = env;
  if (!METRICS) return;
  const write = (operation: string, since: number | null, waiting: number, failed: number) =>
    METRICS.writeDataPoint({
      indexes: [SERVICE],
      blobs: [operation, "gauge", ""],
      doubles: [since === null ? 0 : Math.max(0, now - since) / 1_000, waiting, failed],
    });
  // Each on its own: contacts are held exactly while the database is not there.
  const results = await Promise.allSettled([
    env.DB.prepare(
      `SELECT count(*) AS waiting,min(created_at) AS since,
         (SELECT count(*) FROM delivery_jobs WHERE state='failed' AND updated_at>=?) AS failed
       FROM delivery_jobs WHERE state IN ('queued','running')`,
    )
      .bind(new Date(now - DAY).toISOString())
      .first<{ waiting: number; since: string | null; failed: number }>()
      .then((row) => {
        if (row)
          write("deliveries", row.since ? Date.parse(row.since) : null, row.waiting, row.failed);
      }),
    env.HELD_CONTACTS?.getByName("contacts")
      .waiting()
      .then(({ since, waiting }) => write("held_contacts", since, waiting, 0)),
  ]);
  if (results.some(({ status }) => status === "rejected")) throw new Error("backlog_unreadable");
}
