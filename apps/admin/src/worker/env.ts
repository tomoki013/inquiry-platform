import type { AdminCoreStub } from "@inquiry-platform/core";

export interface AdminWebEnv {
  /** The only binding this Worker has. See `cloudflare.config.ts`. */
  ADMIN_CORE: AdminCoreStub;

  /** e.g. `example.cloudflareaccess.com`. Empty means Access is not wired up
   * yet, which in production means every request is refused. */
  ACCESS_TEAM_DOMAIN: string;
  /** The Access Application's AUD tag. Not a secret — it is a claim in every
   * token this Worker verifies — so it lives in `vars`, not in Secrets. */
  ACCESS_AUD: string;
  /** Allowed Origin for cookie-authenticated browser clients. */
  ADMIN_ORIGIN: string;
  /** Exact browser origin to alternate Access audience and immutable Project ID. External mail only. */
  EXTERNAL_MAIL_CONSOLES?: Record<string, { audience: string; projectId: string }>;
  ENVIRONMENT: string;
  ENABLE_INQUIRY_MCP?: string;
  ALLOW_INQUIRY_REPLY_SUBJECT?: string;
  /** Console slug to a dedicated, deployment-scoped Core binding. */
  INQUIRY_SHARE_PROJECTS?: Record<string, string>;
  INQUIRY_SHARE_REDEEM?: Pick<AdminCoreStub, "takeInquiryShare">;
  /** External-mail Project ID → name of a Core binding scoped to that Project
   * (`EXTERNAL_MAIL_CORE_*`). A console's external-mail requests use it instead of
   * `ADMIN_CORE`, whose scope belongs to this gateway's own console. */
  EXTERNAL_MAIL_CORES?: Record<string, string>;

  /**
   * The role of anybody Access lets in and `ADMIN_ROLES` does not name.
   * `viewer`, `operator`, `admin`, `support` or `moderator`; anything else, or unset, is `viewer`,
   * so a typo narrows access rather than widening it.
   */
  DEFAULT_ADMIN_ROLE?: string;
  /** Per-person roles, keyed by the Access subject id (never an address):
   * `{ "<sub>": "operator" }`. A JSON object in `vars`. */
  ADMIN_ROLES?: Record<string, string>;
  /** Access subject → name of a scoped Core Service Binding. When present, unlisted subjects are denied. */
  ADMIN_CORE_ROUTES?: Record<string, string>;

  /** Local development only, and only honoured when `ENVIRONMENT` is `local`.
   * There is no code path that lets this stand in for Access in production. */
  DEV_ADMIN_EMAIL?: string;
}
