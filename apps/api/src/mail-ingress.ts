import { WorkerEntrypoint } from "cloudflare:workers";
import { statusForErrorCode } from "@inquiry-platform/core";
import { readInboundBytes } from "@inquiry-platform/mail-parser/journal";
import { ExternalMailImports } from "./domain/external-mail-imports";
import type { AdminCoreEnv } from "./env";
import { buildServices } from "./services";

/**
 * The door for `apps/mail-ingress`, the first Worker to touch mail from
 * strangers. It hands over raw mail and nothing else: no reads, no replies and
 * no settings, so a bug in that Worker cannot reach the rest of Core.
 */
export class MailIngress extends WorkerEntrypoint<AdminCoreEnv> {
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "PUT") return json({ error: "NOT_FOUND" }, 404);
    const { pathname } = new URL(request.url);
    const services = () => buildServices(this.env, (work) => this.ctx.waitUntil(work));

    if (pathname === "/internal/mail-ingress/raw") {
      try {
        const { inbound, jobs } = services();
        const response = await inbound.store(request);
        if (response.ok) this.ctx.waitUntil(jobs.drain());
        return response;
      } catch {
        return json({ error: "MAIL_QUEUE_UNAVAILABLE" }, 503);
      }
    }

    const project = /^\/internal\/mail-ingress\/import\/([a-z0-9-]{1,64})$/.exec(pathname)?.[1];
    if (!project) return json({ error: "NOT_FOUND" }, 404);
    const operator = request.headers.get("X-Mail-Operator");
    const decision = request.headers.get("X-Mail-Authentication");
    if (!request.body || !operator || !["authenticated", "quarantine"].includes(decision ?? ""))
      return json({ error: "VALIDATION_ERROR" }, 400);
    try {
      const result = await new ExternalMailImports(this.env, services().registry).receive(
        project,
        await readInboundBytes(request.body),
        operator,
        decision === "quarantine",
      );
      return result.ok
        ? json(result.value, 202)
        : json({ error: result.error.code }, statusForErrorCode[result.error.code]);
    } catch (error) {
      return error instanceof RangeError
        ? json({ error: "TOO_LARGE" }, 413)
        : json({ error: "MAIL_QUEUE_UNAVAILABLE" }, 503);
    }
  }
}

function json(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
