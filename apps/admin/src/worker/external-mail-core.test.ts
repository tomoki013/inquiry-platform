import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdminWebEnv } from "./env";
import { createApp } from "./index";

/**
 * An external-mail console (another site's admin, on its own Access audience)
 * works its own Project through a Core binding scoped to that Project — not
 * through `ADMIN_CORE`, whose scope is this gateway's own console and does not
 * include the console's Project.
 */

let privateKey: CryptoKey;
let jwks: { keys: unknown[] };
let domainCounter = 0;

const AUD = "aud-gateway";
const CONSOLE_AUD = "aud-console";
const PROJECT = "00000000-0000-4000-8000-000000000001";
const ORIGIN = "https://console.example.com";

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), alg: "RS256", kid: "k" }] };
});

afterEach(() => vi.unstubAllGlobals());

function setup() {
  domainCounter += 1;
  const domain = `console-core${domainCounter}.cloudflareaccess.com`;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input instanceof Request ? input.url : input).includes("/cdn-cgi/access/certs")
      ? Response.json(jwks)
      : new Response("not found", { status: 404 }),
  );
  return domain;
}

const token = (domain: string, audience: string) =>
  new SignJWT({ email: "operator@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setSubject("access-subject-id")
    .setIssuedAt()
    .setIssuer(`https://${domain}`)
    .setAudience(audience)
    .setExpirationTime("1h")
    .sign(privateKey);

const identities = () => vi.fn(async () => ({ ok: true as const, value: [] }));
const core = (externalMailOutbound: ReturnType<typeof identities>) =>
  ({
    externalMailOutbound,
    getDashboard: async () => ({
      ok: true,
      value: { openReports: 0, apps: [], recentActivity: [] },
    }),
  }) as unknown as AdminWebEnv["ADMIN_CORE"];

function env(domain: string, overrides: Record<string, unknown>): AdminWebEnv {
  return {
    ACCESS_TEAM_DOMAIN: domain,
    ACCESS_AUD: AUD,
    ADMIN_ORIGIN: "https://admin.example.com",
    ENVIRONMENT: "production",
    DEFAULT_ADMIN_ROLE: "admin",
    EXTERNAL_MAIL_CONSOLES: { [ORIGIN]: { audience: CONSOLE_AUD, projectId: PROJECT } },
    ...overrides,
  } as unknown as AdminWebEnv;
}

const ctx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

const call = async (e: AdminWebEnv, url: string, audience: string, domain: string) =>
  createApp().fetch(
    new Request(url, { headers: { "Cf-Access-Jwt-Assertion": await token(domain, audience) } }),
    e,
    ctx,
  );

describe("external-mail console Core binding", () => {
  it("sends the console's external mail to the binding named for its Project", async () => {
    const domain = setup();
    const gateway = identities();
    const scoped = identities();
    const response = await call(
      env(domain, {
        ADMIN_CORE: core(gateway),
        EXTERNAL_MAIL_CORES: { [PROJECT]: "EXTERNAL_MAIL_CORE_EXAMPLE" },
        EXTERNAL_MAIL_CORE_EXAMPLE: core(scoped),
      }),
      `${ORIGIN}/api/external-mail/${PROJECT}/identities`,
      CONSOLE_AUD,
      domain,
    );
    expect(response.status).toBe(200);
    expect(scoped).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ id: "access-subject-id" }),
      { kind: "identities" },
    );
    expect(gateway).not.toHaveBeenCalled();
  });

  it("keeps ADMIN_CORE when no binding is named", async () => {
    const domain = setup();
    const gateway = identities();
    const response = await call(
      env(domain, { ADMIN_CORE: core(gateway) }),
      `${ORIGIN}/api/external-mail/${PROJECT}/identities`,
      CONSOLE_AUD,
      domain,
    );
    expect(response.status).toBe(200);
    expect(gateway).toHaveBeenCalled();
  });

  it("refuses instead of widening when the named binding is missing or misnamed", async () => {
    for (const name of ["EXTERNAL_MAIL_CORE_MISSING", "ADMIN_CORE"]) {
      const domain = setup();
      const gateway = identities();
      const response = await call(
        env(domain, { ADMIN_CORE: core(gateway), EXTERNAL_MAIL_CORES: { [PROJECT]: name } }),
        `${ORIGIN}/api/external-mail/${PROJECT}/identities`,
        CONSOLE_AUD,
        domain,
      );
      expect(response.status).toBe(403);
      expect(gateway).not.toHaveBeenCalled();
    }
  });

  it("does not hand the scoped binding to the gateway's own console", async () => {
    const domain = setup();
    const gateway = identities();
    const scoped = identities();
    const response = await call(
      env(domain, {
        ADMIN_CORE: core(gateway),
        EXTERNAL_MAIL_CORES: { [PROJECT]: "EXTERNAL_MAIL_CORE_EXAMPLE" },
        EXTERNAL_MAIL_CORE_EXAMPLE: core(scoped),
      }),
      "https://admin.example.com/api/dashboard",
      AUD,
      domain,
    );
    expect(response.status).toBe(200);
    expect(scoped).not.toHaveBeenCalled();
  });
});
