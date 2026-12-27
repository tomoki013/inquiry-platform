import { type AccessClaims, verifyAccessToken } from "@inquiry-platform/core/access";
import type { AdminWebEnv } from "./env";

/**
 * Verifying Cloudflare Access, in the Worker, again.
 *
 * Access already stopped the request at the edge — so why check? Because
 * "Access is in front of this hostname" is a dashboard setting, and a Worker
 * that trusts it is one misconfigured route, one preview URL or one
 * `workers.dev` subdomain away from being open. The token is checked here so
 * that the guarantee lives in code that ships with the application.
 */
export type AccessResult =
  | { ok: true; claims: AccessClaims }
  | { ok: false; reason: "missing" | "invalid" | "not_configured" };

export async function verifyAccessJwt(request: Request, env: AdminWebEnv): Promise<AccessResult> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    // Unconfigured is a refusal, never a bypass. The one exception is local
    // development, and it is decided in `identity.ts` where it is visible.
    return { ok: false, reason: "not_configured" };
  }

  const token =
    request.headers.get("Cf-Access-Jwt-Assertion") ??
    bearer(request) ??
    cookie(request, "CF_Authorization");
  if (!token) return { ok: false, reason: "missing" };

  const claims = await verifyAccessToken(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
  return claims ? { ok: true, claims } : { ok: false, reason: "invalid" };
}

function bearer(request: Request): string | undefined {
  const value = request.headers.get("Authorization");
  return value?.startsWith("Bearer ") ? value.slice("Bearer ".length).trim() : undefined;
}

function cookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("Cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}
