import { DurableObject } from "cloudflare:workers";
import {
  type ContactReceipt,
  type ContactSubmission,
  type IntakeProps,
  nowIso,
  type Result,
} from "@inquiry-platform/core";
import { hubNotice, publishNotice } from "./domain/notification-hub";
import type { AdminCoreEnv } from "./env";
import { privateCipher } from "./privacy/crypto";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SCOPE = "held-contact";
const PAGE = 20;

/** Files a held contact again, exactly as the binding it came through would have. */
export type FileHeld = (
  grant: IntakeProps,
  input: ContactSubmission,
  receivedAt: string,
) => Promise<Result<ContactReceipt>>;

interface Held {
  id: string;
  project: string;
  sealed: string;
  received_at: number;
}

/**
 * Contacts that were accepted while the database could not take them.
 *
 * One instance, with storage of its own, so it works while D1 does not. Its
 * alarm files each contact again under the key it came with, which can only
 * ever make one ticket, and removes it once that worked. Nothing is dropped:
 * a contact that still fails stays, and the operator is told through the
 * notification hub, without anything the person wrote.
 */
export class HeldContacts extends DurableObject<AdminCoreEnv> {
  constructor(ctx: DurableObjectState, env: AdminCoreEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS held(id TEXT PRIMARY KEY, project TEXT NOT NULL, sealed TEXT NOT NULL, received_at INTEGER NOT NULL)",
    );
  }

  /** Repeating a submission keeps the first copy. */
  async hold(grant: IntakeProps, input: ContactSubmission): Promise<void> {
    const project = input.projectSlug ?? "unassigned";
    const value = JSON.stringify({ grant, input });
    const sealed = (await privateCipher(this.env)?.seal(value, SCOPE)) ?? value;
    await this.schedule(MINUTE);
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO held VALUES (?,?,?,?)",
      `${project}:${input.idempotencyKey}`,
      project,
      sealed,
      Date.now(),
    );
  }

  /** How many contacts wait here and since when. Nothing about them. */
  async waiting(): Promise<{ waiting: number; since: number | null }> {
    return this.ctx.storage.sql
      .exec<{ waiting: number; since: number | null }>(
        "SELECT count(*) AS waiting,min(received_at) AS since FROM held",
      )
      .one();
  }

  override async alarm(): Promise<void> {
    const { HeldIntake } = this.ctx.exports as unknown as {
      HeldIntake(options: { props: IntakeProps }): { fileHeld(...args: unknown[]): unknown };
    };
    await this.retry(
      (grant, input, receivedAt) =>
        HeldIntake({ props: grant }).fileHeld(input, receivedAt) as ReturnType<FileHeld>,
    );
  }

  async retry(file: FileHeld): Promise<void> {
    let wait: number | null = 5 * MINUTE;
    try {
      wait = await this.run(file);
    } catch (error) {
      // Thrown on, the runtime would stop calling the alarm after a few attempts.
      this.log("failed", error instanceof Error ? error.name : "UnknownError");
    }
    if (wait !== null) await this.schedule(wait);
  }

  /** How long until the next run, or null when nothing is left. */
  private async run(file: FileHeld): Promise<number | null> {
    const rows = this.ctx.storage.sql
      .exec("SELECT * FROM held ORDER BY received_at LIMIT ?", PAGE)
      .toArray() as unknown as Held[];
    const waiting = new Map<string, Held>();
    for (const row of rows) {
      const code = await this.file(row, file);
      if (code === null) {
        this.ctx.storage.sql.exec("DELETE FROM held WHERE id=?", row.id);
        this.log("filed");
        continue;
      }
      this.log("waiting", code);
      if (!waiting.has(row.project)) waiting.set(row.project, row);
    }
    if (waiting.size === 0) return rows.length < PAGE ? null : MINUTE;

    let next = 30 * MINUTE;
    for (const row of waiting.values()) {
      const age = Date.now() - row.received_at;
      const told = await this.tell(row, Math.floor(age / DAY)).catch(() => false);
      if (!told || age < HOUR) next = 5 * MINUTE;
    }
    return next;
  }

  /** Null once the ticket exists, otherwise why it does not. */
  private async file(row: Held, file: FileHeld): Promise<string | null> {
    try {
      const value = (await privateCipher(this.env)?.open(row.sealed, SCOPE)) ?? row.sealed;
      const { grant, input } = JSON.parse(value) as {
        grant: IntakeProps;
        input: ContactSubmission;
      };
      const result = await file(grant, input, new Date(row.received_at).toISOString());
      return result.ok ? null : result.error.code;
    } catch (error) {
      return error instanceof Error ? error.name : "UnknownError";
    }
  }

  /** One notice per project at first, and one a day: the hub drops a repeated id. */
  private async tell(row: Held, day: number): Promise<boolean> {
    if (!this.env.NOTIFICATION_HUB) return true;
    const note =
      day > 0
        ? `${day}日以上登録できていません。Core のログを確認してください。`
        : "暗号化して保存しています。自動で登録し直し、登録できると新着のお知らせが届きます。";
    const response = await publishNotice(this.env.NOTIFICATION_HUB, row.project, {
      ...hubNotice({
        id: `contact-waiting:${row.received_at}:${day}`,
        kind: "contact.waiting",
        icon: "⚠️",
        headline: "登録待ちのお問い合わせがあります",
        note,
        projectName: row.project,
        ticketNumber: null,
        url: null,
        requiresAction: day > 0,
      }),
      body: note,
    });
    return ["accepted", "ignored", "conflict"].includes(response.status);
  }

  /** Never puts off a run that is already coming sooner. */
  private async schedule(wait: number): Promise<void> {
    const at = Date.now() + wait;
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }

  private log(state: "filed" | "waiting" | "failed", code?: string) {
    console.log(JSON.stringify({ event: "held_contact", state, code, at: nowIso() }));
  }
}

/** Resolves to false when it could not be held. Never throws. */
export async function holdContact(
  env: AdminCoreEnv,
  grant: IntakeProps,
  input: ContactSubmission,
): Promise<boolean> {
  if (!env.HELD_CONTACTS) return false;
  try {
    await env.HELD_CONTACTS.getByName("contacts").hold(grant, input);
    return true;
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "held_contact.not_held",
        error: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return false;
  }
}
