import { createRemoteJWKSet, jwtVerify } from "jose";

/** The person a Cloudflare Access token names. */
export interface AccessClaims {
  /** Access's stable subject id for the person. */
  sub: string;
  email?: string;
}

/** One JWKS fetcher per team domain, kept across requests — `jose` caches and
 * refreshes the keys itself, and building a new one per request would fetch
 * Cloudflare's certificates on every page load. */
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function keySet(teamDomain: string) {
  let existing = keySets.get(teamDomain);
  if (!existing) {
    existing = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    keySets.set(teamDomain, existing);
  }
  return existing;
}

/**
 * Who this Access token is for, or null when it does not prove anybody.
 *
 * Signature, issuer, audience and expiry — all four, because three of them
 * still admit a valid token minted for a different application. A service token
 * has no subject and is nobody. Nothing about *why* is reported: a verification
 * error message can quote the token.
 */
export async function verifyAccessToken(
  token: string,
  teamDomain: string,
  audience: string,
): Promise<AccessClaims | null> {
  try {
    const { payload } = await jwtVerify(token, keySet(teamDomain), {
      issuer: `https://${teamDomain}`,
      audience,
      algorithms: ["RS256"],
    });
    const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
    if (!sub) return null;
    return { sub, email: typeof payload.email === "string" ? payload.email : undefined };
  } catch {
    return null;
  }
}
