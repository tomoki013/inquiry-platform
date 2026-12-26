import {
  type ExternalMailImportOperation,
  type ExternalMailOutboundOperation,
  type ExternalMailReviewActor,
  externalMailConversationFilters,
  externalMailProject,
  fail,
  nowIso,
  ok,
  type Result,
} from "@inquiry-platform/core";
import type { AdminCoreEnv } from "../env";
import type { buildServices } from "../services";
import { ExternalMailImports } from "./external-mail-imports";
import { ExternalMailOutbound } from "./external-mail-outbound";
import { internalFailure, notFound } from "./failures";
import { Scope } from "./scope";

/**
 * A person working a Project's external mail, from the operator API or from the
 * Project's own console. Who may do so is `EXTERNAL_MAIL_OPERATORS`; which
 * Projects are in reach is the caller's `scope`.
 */
export class ExternalMailDesk {
  constructor(
    private readonly env: AdminCoreEnv,
    private readonly services: ReturnType<typeof buildServices>,
    private readonly scope: Scope,
    private readonly defer: (work: Promise<unknown>) => void,
  ) {}

  private mailImports() {
    return new ExternalMailImports(this.env, this.services.registry);
  }

  private mailOutbound() {
    return new ExternalMailOutbound(this.env, this.services.registry);
  }

  async conversations(
    project: string,
    actor: ExternalMailReviewActor,
    query: unknown,
    readId?: string,
  ): Promise<Result<unknown>> {
    if (!externalMailProject.safeParse(project).success) return notFound("Project");
    try {
      const { scope } = this;
      if (!(await this.mailImports().authorized(project, scope, actor))) return notFound("Project");
      if (readId !== undefined) {
        const db = await this.services.registry.forProject(project);
        const ticket = await db
          .prepare("SELECT id FROM tickets WHERE id=? AND service_id=? AND type<>'REPORT'")
          .bind(readId, project)
          .first();
        if (!ticket) return notFound("会話");
        await this.env.DB.prepare(
          `INSERT INTO external_mail_read_state(project_id,ticket_id,actor_id,last_read_at) VALUES(?,?,?,?)
           ON CONFLICT(project_id,ticket_id,actor_id) DO UPDATE SET last_read_at=MAX(last_read_at,excluded.last_read_at)`,
        )
          .bind(project, readId, actor.id, nowIso())
          .run();
        return ok(null);
      }
      const filters = externalMailConversationFilters.safeParse(query);
      if (!filters.success) return fail("VALIDATION_ERROR", "会話の絞り込み条件が不正です。");
      return await this.services.tickets.list(
        {
          ...(query && typeof query === "object" ? query : {}),
          service_id: project,
          domain: "inquiry",
        },
        Scope.service(project),
        { actorId: actor.id, ...filters.data },
      );
    } catch (error) {
      return internalFailure("mail_conversations.operator", error);
    }
  }

  async outbound(
    project: string,
    actor: { id: string; canSend: boolean },
    operation: ExternalMailOutboundOperation,
  ): Promise<Result<unknown>> {
    if (!externalMailProject.safeParse(project).success) return notFound("Project");
    try {
      const { scope } = this;
      const outbound = this.mailOutbound();
      switch (operation.kind) {
        case "identities":
          return actor.canSend
            ? await outbound.listIdentities(project, scope, actor.id)
            : notFound("Project");
        case "list":
          return actor.canSend
            ? await outbound.list(project, scope, actor.id, operation.threadId)
            : notFound("Project");
        case "draft":
          return actor.canSend
            ? await outbound.saveDraft(project, operation.input, scope, actor.id)
            : notFound("Project");
        case "send": {
          if (!actor.canSend) return notFound("Project");
          const result = await outbound.send(
            project,
            operation.id,
            operation.revision,
            scope,
            actor.id,
          );
          if (result.ok)
            this.defer(
              outbound
                .drain()
                .catch(() => console.log(JSON.stringify({ event: "mail_outbound.drain_failed" }))),
            );
          return result;
        }
        case "retry":
          return actor.canSend
            ? await outbound.retry(project, operation.id, scope, actor.id)
            : notFound("Project");
      }
    } catch (error) {
      return internalFailure("mail_outbound.operator", error);
    }
  }

  async imports(
    project: string,
    actor: ExternalMailReviewActor,
    operation: ExternalMailImportOperation,
  ): Promise<Result<unknown>> {
    if (!externalMailProject.safeParse(project).success) return notFound("Project");
    try {
      const { scope } = this;
      const imports = this.mailImports();
      switch (operation.kind) {
        case "list":
          return await imports.list(project, scope, actor);
        case "detail":
          return await imports.detail(project, operation.id, scope, actor);
        case "manual":
          return await imports.manual(project, operation.input, scope, actor);
        case "upload":
          return await imports.upload(project, operation.id, operation.bytes, scope, actor);
        case "approve":
          return await imports.approve(project, operation.id, operation.input, scope, actor);
        case "relink":
          return await imports.relink(project, operation.id, operation.threadId, scope, actor);
        case "discard":
          return await imports.discard(project, operation.id, scope, actor);
      }
    } catch (error) {
      return internalFailure("mail_import.operator", error);
    }
  }
}
