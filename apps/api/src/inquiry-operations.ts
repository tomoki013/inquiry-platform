import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";
import type { AdminCoreEnv } from "./env";
import { privateCipher } from "./privacy/crypto";
import { ProjectRegistry } from "./storage/database";

const propsSchema = z.object({ project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/) });

/** Counts only. Deployment binding props select the project. */
export class InquiryOperations extends WorkerEntrypoint<AdminCoreEnv> {
  async countUntriagedInquiries(): Promise<number> {
    const { project } = propsSchema.parse(this.ctx.props);
    const registry = new ProjectRegistry(this.env.DB, privateCipher(this.env));
    const db = await registry.forSlug(project);
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS total FROM tickets t
       JOIN services s ON s.id=t.service_id
       WHERE s.slug=? AND t.type<>'REPORT' AND t.merged_into IS NULL
         AND t.status IN ('NEW','TRIAGE')
         AND EXISTS (
           SELECT 1 FROM ticket_sources ts JOIN support_threads st ON st.id=ts.source_id
           WHERE ts.ticket_id=t.id AND ts.source_type='support' AND st.source IN ('web_form','email')
         )`,
      )
      .bind(project)
      .first<{ total: number }>();
    return row?.total ?? 0;
  }
}
