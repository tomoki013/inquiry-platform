import { createRemoteJWKSet, type JWTPayload, jwtVerify } from "jose";
import type { AdminWebEnv } from "./env";

/**
 * Verifying Cloudflare Access, in the Worker, again.
 *
 * Access already stopped the request at the edge — so why check? Because
 * "Access is in front of this hostname" is a dashboard setting, and a Worker
 * that trusts it is one misconfigured route, one preview URL or one
 * `workers.dev` subdomain away from being open. The token is checked here so
 * that the guarantee lives in code that ships with the application.
 *
 * `jose` does the cryptography. Nothing in this file parses a JWT by hand.
 */
export interface AccessClaims {
  /** Access's stable subject id for the person. */
  sub: string;
  email?: string;
}

export type AccessResult =
  | { ok: true; claims: AccessClaims }
  | { ok: false; reason: "missing" | "invalid" | "not_configured" };

/** One JWKS fetcher per team domain, kept across requests — `jose` caches and
 * refreshes the keys itself, and building a new one per request would fetch
 * Cloudflare's certificates on every page load. */
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function keySet(teamDomain: string) {
  let existing = jwksCache.get(teamDomain);
  if (!existing) {
    existing = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    jwksCache.set(teamDomain, existing);
  }
  return existing;
}

export async function verifyAccessJwt(request: Request, env: AdminWebEnv): Promise<AccessResult> {
  const console = externalMailConsole(request, env);
  const audience = console?.audience ?? env.ACCESS_AUD;
  if (!env.ACCESS_TEAM_DOMAIN || !audience) {
    // Unconfigured is a refusal, never a bypass. The one exception is local
    // development, and it is decided in `identity.ts` where it is visible.
    return { ok: false, reason: "not_configured" };
  }

  const token =
    request.headers.get("Cf-Access-Jwt-Assertion") ??
    bearer(request) ??
    cookie(request, "CF_Authorization");
  if (!token) return { ok: false, reason: "missing" };

  try {
    const { payload } = await jwtVerify(token, keySet(env.ACCESS_TEAM_DOMAIN), {
      // Signature, issuer, audience and expiry — all four, because three of
      // them still admit a valid token minted for a different application.
      issuer: `https://${env.ACCESS_TEAM_DOMAIN}`,
      audience,
      algorithms: ["RS256"],
    });
    const claims = toClaims(payload);
    return claims ? { ok: true, claims } : { ok: false, reason: "invalid" };
  } catch {
    // Nothing about *why* goes anywhere near the response or the log: a
    // verification error message can quote the token.
    return { ok: false, reason: "invalid" };
  }
}

function bearer(request: Request): string | undefined {
  const value = request.headers.get("Authorization");
  return value?.startsWith("Bearer ") ? value.slice("Bearer ".length).trim() : undefined;
}

function toClaims(payload: JWTPayload): AccessClaims | null {
  if (typeof payload.sub !== "string" || !payload.sub.trim()) return null;
  const email = typeof payload.email === "string" ? payload.email : undefined;
  return { sub: payload.sub, email };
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

export function externalMailConsole(request: Request, env: AdminWebEnv) {
  const url = new URL(request.url);
  const projectId = /^\/api\/external-mail\/([a-z0-9-]{1,64})\//.exec(url.pathname)?.[1];
  const consoles = env.EXTERNAL_MAIL_CONSOLES;
  if (!projectId || !consoles || !Object.hasOwn(consoles, url.origin)) return undefined;
  const console = consoles[url.origin];
  return console?.projectId === projectId &&
    typeof console.audience === "string" &&
    console.audience
    ? console
    : undefined;
}
