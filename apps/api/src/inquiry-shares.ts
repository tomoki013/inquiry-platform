import { WorkerEntrypoint } from "cloudflare:workers";
import type { OperatorSharedExcerpts, Result } from "@inquiry-platform/core";
import { internalFailure, notFound } from "./domain/failures";
import { Scope } from "./domain/scope";
import type { AdminCoreEnv } from "./env";
import { takeInquiryShare } from "./inquiry-share";
import { buildServices } from "./services";

/**
 * Redeems a one-time code of any Project that may share, for `apps/share-mcp`
 * only. The code names one reviewed excerpt, so this door has no list, no search
 * and no Project argument. `readerId` is who the caller signed in, for the audit.
 */
export class InquiryShares extends WorkerEntrypoint<AdminCoreEnv> {
  async take(code: string, readerId: string): Promise<Result<OperatorSharedExcerpts>> {
    if (typeof code !== "string" || typeof readerId !== "string" || !readerId.trim())
      return notFound("共有");
    try {
      const { features } = buildServices(this.env, (work) => this.ctx.waitUntil(work));
      return await takeInquiryShare(this.env, null, code, Scope.all, features.sharing(), {
        type: "admin",
        id: readerId,
      });
    } catch (error) {
      return internalFailure("inquiryShares.take", error);
    }
  }
}
