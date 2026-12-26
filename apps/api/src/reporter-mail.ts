import { WorkerEntrypoint } from "cloudflare:workers";
import { fail, ok, type Result } from "@inquiry-platform/core";
import { z } from "zod";
import { internalFailure, notFound, validationFailure } from "./domain/failures";
import type { ReporterMessage } from "./domain/forwarded-reports";
import type { AdminCoreEnv } from "./env";
import { buildServices } from "./services";

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const propsSchema = z.object({ caller: z.string().min(1).max(64), projects: z.array(slug) });
const aboutSchema = z.object({ project: slug, reportId: z.string().min(1).max(64) });
const sendSchema = aboutSchema.extend({
  idempotencyKey: z.string().min(1).max(200),
  body: z.string().trim().min(1).max(20_000),
});

/**
 * Mail to the people who made a report, for the moderation platform only.
 *
 * It names a report, never an address: who that is stays here. A project that
 * is not in the binding's `props` answers like a report that does not exist.
 */
export class ReporterMail extends WorkerEntrypoint<AdminCoreEnv> {
  private async report(about: z.output<typeof aboutSchema>) {
    const props = propsSchema.safeParse((this.ctx as { props?: unknown }).props);
    if (!props.success || !props.data.projects.includes(about.project)) return null;
    const { forwarded } = buildServices(this.env, (work) => this.ctx.waitUntil(work));
    const report = await forwarded.byId(about.reportId);
    return report?.slug === about.project ? { forwarded, report } : null;
  }

  async send(raw: unknown): Promise<Result<null>> {
    const input = sendSchema.safeParse(raw);
    if (!input.success) return validationFailure(input.error);
    try {
      const found = await this.report(input.data);
      if (!found) return notFound("通報");
      const { idempotencyKey, body } = input.data;
      const sent = await found.forwarded.send(found.report, {
        key: `operator:${idempotencyKey}`,
        body,
      });
      // The caller tries an INTERNAL_ERROR again, and takes any other as final.
      return !sent.ok && sent.error.code === "MAIL_ERROR"
        ? fail("INTERNAL_ERROR", sent.error.message)
        : sent;
    } catch (error) {
      return internalFailure("reporterMail.send", error);
    }
  }

  async conversation(raw: unknown): Promise<Result<ReporterMessage[]>> {
    const input = aboutSchema.safeParse(raw);
    if (!input.success) return validationFailure(input.error);
    try {
      const found = await this.report(input.data);
      return found ? ok(await found.forwarded.conversation(found.report)) : notFound("通報");
    } catch (error) {
      return internalFailure("reporterMail.conversation", error);
    }
  }
}
