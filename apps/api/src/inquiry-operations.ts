import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";
import { TicketHandoff } from "./domain/ticket-handoff";
import type { AdminCoreEnv } from "./env";
import { privateCipher } from "./privacy/crypto";
import { ProjectRegistry } from "./storage/database";

const propsSchema = z.object({ project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/) });

/** Counts only. Deployment binding props select the project. */
export class InquiryOperations extends WorkerEntrypoint<AdminCoreEnv> {
  async countUntriagedInquiries(): Promise<number> {
    const { project } = propsSchema.parse(this.ctx.props);
    const registry = new ProjectRegistry(this.env.DB, privateCipher(this.env));
    const handoff = new TicketHandoff(registry, this.env.TICKET_PROJECTS, this.env.TICKET_PLATFORM);
    const service = await registry.raw
      .prepare("SELECT id FROM services WHERE slug=?")
      .bind(project)
      .first<string>("id");
    const there = service && (await handoff.switched()).get(service);
    if (there) {
      const page = await this.env.TICKET_PLATFORM?.list({
        project: there,
        kinds: ["inquiry"],
        states: ["new", "triage"],
        channels: ["web_form", "email"],
        limit: 1,
      });
      if (!page?.ok) throw new Error("TicketPlatformUnavailable");
      return page.value.total;
    }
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
