import { inquiryShareMcp, type OperatorSharedExcerpts, type Result } from "@inquiry-platform/core";
import { createRemoteJWKSet, jwtVerify } from "jose";

export interface ShareMcpEnv {
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  SHARES: { take(code: string, readerId: string): Promise<Result<OperatorSharedExcerpts>> };
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/** The Access subject of the person calling. A service token has none and is refused. */
async function reader(request: Request, env: ShareMcpEnv): Promise<string | null> {
  const { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: audience } = env;
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!domain || !audience || !token) return null;
  const keys =
    keySets.get(domain) ?? createRemoteJWKSet(new URL(`https://${domain}/cdn-cgi/access/certs`));
  keySets.set(domain, keys);
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: `https://${domain}`,
      audience,
      algorithms: ["RS256"],
    });
    return payload.sub?.trim() || null;
  } catch {
    // Not logged: a verification error can quote the token.
    return null;
  }
}

/**
 * One MCP server for every Project: it reads what an operator cleared in any
 * console, by the one-time code that console gave them, and nothing else.
 * Access signs the client in (OAuth); the token is checked here again.
 */
export default {
  async fetch(request: Request, env: ShareMcpEnv): Promise<Response> {
    const answer = async () => {
      if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404 });
      const id = await reader(request, env);
      if (!id) return new Response(null, { status: 401 });
      return inquiryShareMcp(request, null, (code) => env.SHARES.take(code, id));
    };
    const response = await answer();
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  },
};
