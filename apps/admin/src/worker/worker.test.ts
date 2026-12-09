import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdminWebEnv } from "./env";
import { createApp } from "./index";

/**
 * The gate, and the guards behind it.
 *
 * These tests mint real RS256 tokens and serve a real JWKS, because the thing
 * being asserted is that `jose` verifies signature, issuer, audience and expiry
 * — not that a hand-written parser reads the claims we expected. A test with a
 * stubbed verifier would pass against a Worker that checks nothing.
 */

let privateKey: CryptoKey;
let jwks: { keys: unknown[] };

const AUD = "aud-tag-for-inquiry-admin";
let domainCounter = 0;

/** A fresh team domain per test: `createRemoteJWKSet` is cached per domain, on
 * purpose, and reusing one would have a later test verifying against an earlier
 * test's keys. */
function newDomain(): string {
  domainCounter += 1;
  return `team${domainCounter}.cloudflareaccess.com`;
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  const publicJwk = await exportJWK(pair.publicKey);
  jwks = { keys: [{ ...publicJwk, alg: "RS256", kid: "test-key" }] };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function serveJwks(): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/cdn-cgi/access/certs")) {
      return new Response(JSON.stringify(jwks), {
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });
}

async function token(options: {
  domain: string;
  audience?: string;
  issuer?: string;
  expiresIn?: string;
}): Promise<string> {
  return await new SignJWT({ email: "operator@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setSubject("access-subject-id")
    .setIssuedAt()
    .setIssuer(options.issuer ?? `https://${options.domain}`)
    .setAudience(options.audience ?? AUD)
    .setExpirationTime(options.expiresIn ?? "1h")
    .sign(privateKey);
}

const profile = {
  consoleName: "Example Console",
  consoleShortName: "Example",
  replyFromAddress: "support@example.com",
  defaultSignature: "Example Support",
};

const coreStub = {
  consoleProfile: () => Promise.resolve(profile),
  mailProviderConfigured: () => Promise.resolve(true),
  getDashboard: () =>
    Promise.resolve({ ok: true, value: { openReports: 1, apps: [], recentActivity: [] } }),
  acknowledgeTicket: () => Promise.resolve({ ok: true, value: { id: "r1" } }),
} as unknown as AdminWebEnv["ADMIN_CORE"];

function env(overrides: Partial<AdminWebEnv> = {}): AdminWebEnv {
  return {
    ADMIN_CORE: coreStub,
    ACCESS_TEAM_DOMAIN: "",
    ACCESS_AUD: "",
    ADMIN_ORIGIN: "https://admin.example.com",
    ENVIRONMENT: "production",
    DEFAULT_ADMIN_ROLE: "admin",
    ...overrides,
  };
}

const ctx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://admin.example.com${path}`, { headers });
}

describe("Cloudflare Access", () => {
  it("sends a plain query object across the external mail service binding", async () => {
    serveJwks();
    const domain = newDomain();
    const externalMailConversations = vi.fn(async (_project, _actor, filters) => {
      if (Object.getPrototypeOf(filters) !== Object.prototype) {
        throw new DOMException("Unsupported RPC object", "DataCloneError");
      }
      return { ok: true as const, value: { items: [], total: 0 } };
    });
    const response = await createApp().fetch(
      get("/api/external-mail/example-project/conversations?limit=30&origin=forwarded", {
        "Cf-Access-Jwt-Assertion": await token({ domain }),
      }),
      env({
        ACCESS_TEAM_DOMAIN: domain,
        ACCESS_AUD: AUD,
        ADMIN_CORE: { ...coreStub, externalMailConversations },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(externalMailConversations).toHaveBeenCalledWith(
      "example-project",
      expect.objectContaining({ id: "access-subject-id" }),
      { limit: "30", origin: "forwarded" },
    );
  });

  it("accepts the configured Project ID's Access audience on its external-mail route", async () => {
    serveJwks();
    const domain = newDomain();
    const externalAudience = "aud-tag-for-example-console";
    const projectId = "00000000-0000-4000-8000-000000000001";
    const externalMailConversations = vi.fn(async () => ({
      ok: true as const,
      value: { items: [], total: 0 },
    }));
    const response = await createApp().fetch(
      get(`/api/external-mail/${projectId}/conversations`, {
        "Cf-Access-Jwt-Assertion": await token({ domain, audience: externalAudience }),
      }),
      env({
        ACCESS_TEAM_DOMAIN: domain,
        ACCESS_AUD: AUD,
        EXTERNAL_MAIL_CONSOLES: {
          "https://admin.example.com": {
            audience: externalAudience,
            projectId,
          },
        },
        ADMIN_CORE: { ...coreStub, externalMailConversations },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(externalMailConversations).toHaveBeenCalledWith(
      projectId,
      expect.objectContaining({ id: "access-subject-id" }),
      {},
    );
  });

  it("does not apply an external-mail audience to another Project ID or Origin", async () => {
    serveJwks();
    const domain = newDomain();
    const externalAudience = "aud-tag-for-example-console";
    const projectId = "00000000-0000-4000-8000-000000000001";
    const assertion = await token({ domain, audience: externalAudience });
    const configured = env({
      ACCESS_TEAM_DOMAIN: domain,
      ACCESS_AUD: AUD,
      EXTERNAL_MAIL_CONSOLES: {
        "https://admin.example.com": {
          audience: externalAudience,
          projectId,
        },
      },
    });
    const otherProject = await createApp().fetch(
      get("/api/external-mail/00000000-0000-4000-8000-000000000002/conversations", {
        "Cf-Access-Jwt-Assertion": assertion,
      }),
      configured,
      ctx,
    );
    const otherOrigin = await createApp().fetch(
      new Request(`https://other.example.com/api/external-mail/${projectId}/conversations`, {
        headers: { "Cf-Access-Jwt-Assertion": assertion },
      }),
      configured,
      ctx,
    );
    const otherRoute = await createApp().fetch(
      get("/api/dashboard", { "Cf-Access-Jwt-Assertion": assertion }),
      configured,
      ctx,
    );
    expect(otherProject.status).toBe(401);
    expect(otherOrigin.status).toBe(401);
    expect(otherRoute.status).toBe(401);
  });

  it("refuses a request with no token", async () => {
    const response = await createApp().fetch(
      get("/api/dashboard"),
      env({ ACCESS_TEAM_DOMAIN: newDomain(), ACCESS_AUD: AUD }),
      ctx,
    );
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "UNAUTHORIZED",
    );
  });

  it("refuses a token that is not a token", async () => {
    serveJwks();
    const response = await createApp().fetch(
      get("/api/dashboard", { "Cf-Access-Jwt-Assertion": "not.a.jwt" }),
      env({ ACCESS_TEAM_DOMAIN: newDomain(), ACCESS_AUD: AUD }),
      ctx,
    );
    expect(response.status).toBe(401);
  });

  /** The check that catches a valid token minted for a different application. */
  it("refuses a token with the wrong audience", async () => {
    serveJwks();
    const domain = newDomain();
    const response = await createApp().fetch(
      get("/api/dashboard", {
        "Cf-Access-Jwt-Assertion": await token({ domain, audience: "some-other-app" }),
      }),
      env({ ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: AUD }),
      ctx,
    );
    expect(response.status).toBe(401);
  });

  it("refuses a token from the wrong issuer", async () => {
    serveJwks();
    const domain = newDomain();
    const response = await createApp().fetch(
      get("/api/dashboard", {
        "Cf-Access-Jwt-Assertion": await token({ domain, issuer: "https://evil.example.com" }),
      }),
      env({ ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: AUD }),
      ctx,
    );
    expect(response.status).toBe(401);
  });

  it("refuses an expired token", async () => {
    serveJwks();
    const domain = newDomain();
    const response = await createApp().fetch(
      get("/api/dashboard", {
        "Cf-Access-Jwt-Assertion": await token({ domain, expiresIn: "-1h" }),
      }),
      env({ ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: AUD }),
      ctx,
    );
    expect(response.status).toBe(401);
  });

  it("accepts a valid token, and accepts it from the cookie too", async () => {
    serveJwks();
    const domain = newDomain();
    const jwt = await token({ domain });
    const configured = env({ ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: AUD });

    const viaHeader = await createApp().fetch(
      get("/api/dashboard", { "Cf-Access-Jwt-Assertion": jwt }),
      configured,
      ctx,
    );
    expect(viaHeader.status).toBe(200);

    const viaCookie = await createApp().fetch(
      get("/api/dashboard", { Cookie: `CF_Authorization=${jwt}` }),
      configured,
      ctx,
    );
    expect(viaCookie.status).toBe(200);
  });

  /**
   * The most important negative case in this file: an unconfigured production
   * deployment refuses everything. "Access is in front of this hostname" is a
   * dashboard setting; a Worker that falls open when it cannot verify is a
   * Worker that is open the day somebody points a preview URL at it.
   */
  it("refuses everything when Access is not configured in production", async () => {
    const response = await createApp().fetch(get("/api/dashboard"), env(), ctx);
    expect(response.status).toBe(401);
  });

  it("refuses the root because there is no UI surface", async () => {
    const response = await createApp().fetch(get("/"), env(), ctx);
    expect(response.status).toBe(401);
  });

  it("allows a named developer only when the deployment says it is local", async () => {
    const local = env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com" });
    expect((await createApp().fetch(get("/api/dashboard"), local, ctx)).status).toBe(200);

    // The same variables in production change nothing.
    const production = env({ ENVIRONMENT: "production", DEV_ADMIN_EMAIL: "dev@example.com" });
    expect((await createApp().fetch(get("/api/dashboard"), production, ctx)).status).toBe(401);
  });
});

describe("mutation guard", () => {
  const local = () => env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com" });

  const post = (headers: Record<string, string>) =>
    new Request("https://admin.example.com/api/tickets/r1/ack", {
      method: "POST",
      headers,
      body: JSON.stringify({ to: "reviewing" }),
    });

  it("refuses a state change with no Origin", async () => {
    const response = await createApp().fetch(
      post({ "Content-Type": "application/json" }),
      local(),
      ctx,
    );
    expect(response.status).toBe(403);
  });

  it("refuses a state change from another origin", async () => {
    const response = await createApp().fetch(
      post({ "Content-Type": "application/json", Origin: "https://evil.example.com" }),
      local(),
      ctx,
    );
    expect(response.status).toBe(403);
  });

  it("refuses a form content type", async () => {
    const response = await createApp().fetch(
      post({
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://localhost:4330",
      }),
      local(),
      ctx,
    );
    expect(response.status).toBe(400);
  });

  it("allows a same-origin JSON request", async () => {
    const response = await createApp().fetch(
      post({ "Content-Type": "application/json", Origin: "http://localhost:4330" }),
      local(),
      ctx,
    );
    expect(response.status).toBe(200);
  });

  it("allows a bearer-authenticated API client without a browser Origin", async () => {
    serveJwks();
    const domain = newDomain();
    const jwt = await token({ domain });
    const response = await createApp().fetch(
      post({ Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" }),
      env({
        ACCESS_TEAM_DOMAIN: domain,
        ACCESS_AUD: AUD,
        DEFAULT_ADMIN_ROLE: "operator",
      }),
      ctx,
    );
    expect(response.status).toBe(200);
  });

  it("does not gate reads", async () => {
    const response = await createApp().fetch(get("/api/dashboard"), local(), ctx);
    expect(response.status).toBe(200);
  });
});

describe("security headers", () => {
  it("are on every response, including refused ones", async () => {
    for (const response of [
      await createApp().fetch(get("/api/dashboard"), env(), ctx),
      await createApp().fetch(
        get("/api/dashboard"),
        env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com" }),
        ctx,
      ),
    ]) {
      const csp = response.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(response.headers.get("Permissions-Policy")).toContain("camera=()");
    }
  });

  it("never sends a CORS allow header", async () => {
    const response = await createApp().fetch(
      get("/api/dashboard", { Origin: "https://evil.example.com" }),
      env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com" }),
      ctx,
    );
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("keeps API responses out of any cache", async () => {
    const response = await createApp().fetch(
      get("/api/dashboard"),
      env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com" }),
      ctx,
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("unknown API paths", () => {
  it("are a 404 with a request id, not a stack trace", async () => {
    const response = await createApp().fetch(
      get("/api/nope"),
      env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com" }),
      ctx,
    );
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string }; requestId: string };
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.requestId).toBeTruthy();
    expect(JSON.stringify(body)).not.toContain("at ");
  });
});

describe("Ticket API confidentiality", () => {
  it.each([
    "/api/tickets",
    "/api/tickets/t1",
    "/api/tickets/dashboard",
    "/api/tickets/masters",
    "/api/tickets/t1/reply-context",
  ])("rejects unauthenticated reads of %s", async (path) => {
    const response = await createApp().fetch(
      get(path),
      env({ ACCESS_TEAM_DOMAIN: newDomain(), ACCESS_AUD: AUD }),
      ctx,
    );
    expect(response.status).toBe(401);
  });
  it.each(["ack", "notes", "relations", "merge"])("rejects unauthenticated %s", async (action) => {
    const request = new Request(`https://admin.example.com/api/tickets/t1/${action}`, {
      method: "POST",
      headers: { Origin: "https://admin.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ body: "internal" }),
    });
    expect(
      (
        await createApp().fetch(
          request,
          env({ ACCESS_TEAM_DOMAIN: newDomain(), ACCESS_AUD: AUD }),
          ctx,
        )
      ).status,
    ).toBe(401);
  });
});

describe("Ticket RPC boundary", () => {
  it("passes a serializable plain query object across the Service Binding", async () => {
    const listTickets = vi.fn(async (query: unknown) => {
      expect(Object.getPrototypeOf(query)).toBe(Object.prototype);
      expect(query).toEqual({ status: "NEW", limit: "50" });
      return { ok: true, value: { items: [], total: 0 } };
    });
    const bindings = env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com" });
    bindings.ADMIN_CORE = { listTickets } as unknown as AdminWebEnv["ADMIN_CORE"];
    const response = await createApp().fetch(
      get("/api/tickets?status=NEW&limit=50"),
      bindings,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(listTickets).toHaveBeenCalledOnce();
  });

  it("requires moderation read permission and fixes the report domain for the report list", async () => {
    const listTickets = vi.fn(async () => ({ ok: true, value: { items: [], total: 0 } }));
    const bindings = env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com" });
    bindings.ADMIN_CORE = { listTickets } as unknown as AdminWebEnv["ADMIN_CORE"];
    const request = get("/api/reports/tickets?domain=inquiry&type=INQUIRY&limit=1");
    const app = createApp();
    expect(
      (await app.fetch(request, { ...bindings, DEFAULT_ADMIN_ROLE: "support" }, ctx)).status,
    ).toBe(403);
    expect(listTickets).not.toHaveBeenCalled();
    expect(
      (await app.fetch(request, { ...bindings, DEFAULT_ADMIN_ROLE: "moderator" }, ctx)).status,
    ).toBe(200);
    expect(listTickets).toHaveBeenCalledWith({ domain: "report", type: "REPORT", limit: "1" });
  });
});

describe("inquiry reply subject editing", () => {
  it("passes only the subject override when the gateway enables editing", async () => {
    const send = vi.fn(async () => ({ ok: true as const, value: { id: "t1" } }));
    const core = { ...coreStub, sendSupportReply: send } as unknown as AdminWebEnv["ADMIN_CORE"];
    const bindings = env({
      ENVIRONMENT: "local",
      DEV_ADMIN_EMAIL: "dev@example.com",
      ADMIN_CORE: core,
    });
    const request = () =>
      new Request("https://admin.example.com/api/support/threads/t1/reply", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://admin.example.com" },
        body: JSON.stringify({ bodyText: "回答", subject: "編集後の件名" }),
      });

    const gateway = createApp();
    expect((await gateway.fetch(request(), bindings, ctx)).status).toBe(200);
    expect(send).toHaveBeenLastCalledWith({ threadId: "t1", bodyText: "回答" }, expect.anything());

    expect(
      (await gateway.fetch(request(), { ...bindings, ALLOW_INQUIRY_REPLY_SUBJECT: "true" }, ctx))
        .status,
    ).toBe(200);
    expect(send).toHaveBeenLastCalledWith(
      { threadId: "t1", bodyText: "回答" },
      expect.anything(),
      "編集後の件名",
    );
  });
});

describe("API-only gateway and notifications", () => {
  const local = (overrides: Partial<AdminWebEnv> = {}) =>
    env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com", ...overrides });

  it("does not expose a UI or HTML fallback", async () => {
    const response = await createApp().fetch(get("/tickets"), local(), ctx);
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toContain("application/json");
  });

  it("exposes the canonical API descriptor", async () => {
    const response = await createApp().fetch(get("/api"), local(), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      data: {
        version: "v1",
        implementationPolicy: "platform-owned",
        extensionPolicy: "outside-standard-surface",
      },
    });
  });

  it("returns the console profile with the session", async () => {
    const response = await createApp().fetch(get("/api/session"), local(), ctx);
    const body = (await response.json()) as { data: { profile: unknown } };
    expect(body.data.profile).toEqual(profile);
  });

  it("saves the operator's mail setting under the signed-in operator", async () => {
    const saveNotificationSettings = vi
      .fn()
      .mockResolvedValue({ ok: true, value: { emailEnabled: false } });
    const response = await createApp().fetch(
      new Request("https://admin.example.com/api/notifications/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "http://localhost:4330" },
        body: JSON.stringify({ emailEnabled: false }),
      }),
      local({ ADMIN_CORE: { saveNotificationSettings } as never }),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(saveNotificationSettings).toHaveBeenCalledWith(
      { emailEnabled: false },
      { type: "admin", id: "local:dev@example.com" },
    );
  });

  it("refuses a cross-site settings change before Admin Core hears of it", async () => {
    const saveNotificationSettings = vi.fn();
    const response = await createApp().fetch(
      new Request("https://admin.example.com/api/notifications/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example.com" },
        body: JSON.stringify({ emailEnabled: false }),
      }),
      local({ ADMIN_CORE: { saveNotificationSettings } as never }),
      ctx,
    );
    expect(response.status).toBe(403);
    expect(saveNotificationSettings).not.toHaveBeenCalled();
  });

  it("refuses unauthenticated notification calls", async () => {
    for (const request of [
      get("/api/notifications"),
      new Request("https://admin.example.com/api/notifications/settings", {
        method: "PUT",
        headers: { Origin: "https://admin.example.com", "Content-Type": "application/json" },
        body: "{}",
      }),
    ]) {
      const response = await createApp().fetch(
        request,
        env({ ACCESS_TEAM_DOMAIN: newDomain(), ACCESS_AUD: AUD }),
        ctx,
      );
      expect(response.status).toBe(401);
    }
  });
});

describe("authorization", () => {
  const as = (overrides: Partial<AdminWebEnv>) =>
    env({ ENVIRONMENT: "local", DEV_ADMIN_EMAIL: "dev@example.com", ...overrides });
  const write = (path: string, method = "POST") =>
    new Request(`https://admin.example.com${path}`, {
      method,
      headers: { Origin: "https://admin.example.com", "Content-Type": "application/json" },
      body: "{}",
    });

  it("lets a viewer read but not act on a ticket", async () => {
    const viewer = as({ DEFAULT_ADMIN_ROLE: "viewer" });
    expect((await createApp().fetch(get("/api/dashboard"), viewer, ctx)).status).toBe(200);
    const acted = await createApp().fetch(write("/api/tickets/r1/ack"), viewer, ctx);
    expect(acted.status).toBe(403);
    expect(await acted.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
  });

  it("lets an operator act on a ticket but not change configuration", async () => {
    const operator = as({ DEFAULT_ADMIN_ROLE: "operator" });
    expect((await createApp().fetch(write("/api/tickets/r1/ack"), operator, ctx)).status).toBe(200);
    expect((await createApp().fetch(write("/api/apps"), operator, ctx)).status).toBe(403);
    expect(
      (await createApp().fetch(write("/api/support/mail-settings", "PUT"), operator, ctx)).status,
    ).toBe(403);
  });

  it("treats an unset or unknown default role as viewer", async () => {
    for (const DEFAULT_ADMIN_ROLE of [undefined, "owner", "ADMIN"]) {
      const response = await createApp().fetch(
        write("/api/tickets/r1/ack"),
        as({ DEFAULT_ADMIN_ROLE }),
        ctx,
      );
      expect(response.status).toBe(403);
    }
  });

  it("gives a person named in ADMIN_ROLES their own role, by subject id", async () => {
    const response = await createApp().fetch(
      write("/api/tickets/r1/ack"),
      as({
        DEFAULT_ADMIN_ROLE: "viewer",
        ADMIN_ROLES: { "local:dev@example.com": "operator" },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
  });

  it("refuses a method the API does not accept, whatever the role", async () => {
    const response = await createApp().fetch(
      new Request("https://admin.example.com/api/tickets", { method: "OPTIONS" }),
      as({ DEFAULT_ADMIN_ROLE: "admin" }),
      ctx,
    );
    expect(response.status).toBe(403);
  });
});

describe("domain permissions", () => {
  const ctx = { waitUntil: () => undefined } as unknown as ExecutionContext;
  function request(path: string) {
    return new Request(`https://admin.example.com${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: "https://admin.example.com" },
      body: "{}",
    });
  }
  it("refuses an operator's moderation decision before Core is called", async () => {
    const core = { prepareReportDecision: vi.fn() } as unknown as AdminWebEnv["ADMIN_CORE"];
    const response = await createApp().fetch(
      request("/api/reports/r1/decision/prepare"),
      env({
        ENVIRONMENT: "local",
        DEV_ADMIN_EMAIL: "dev@example.com",
        DEFAULT_ADMIN_ROLE: "operator",
        ADMIN_CORE: core,
      }),
      ctx,
    );
    expect(response.status).toBe(403);
    expect(core.prepareReportDecision).not.toHaveBeenCalled();
  });
  it("hides a report's transport thread from support-only operators", async () => {
    const core = {
      getSupportThread: vi.fn(async () => ({ ok: true, value: { reportId: "r1" } })),
    } as unknown as AdminWebEnv["ADMIN_CORE"];
    const response = await createApp().fetch(
      new Request("https://admin.example.com/api/support/threads/t1"),
      env({
        ENVIRONMENT: "local",
        DEV_ADMIN_EMAIL: "dev@example.com",
        DEFAULT_ADMIN_ROLE: "support",
        ADMIN_CORE: core,
      }),
      ctx,
    );
    expect(response.status).toBe(404);
  });
});

it("exposes only reviewed excerpts through the dedicated inquiry MCP", async () => {
  const take = vi.fn(async () => ({
    ok: true,
    value: {
      messages: [
        { speaker: "customer", text: "画面が開きません。", sender: "private@example.com" },
      ],
      threadId: "private-ticket",
    },
  }));
  const get = vi.fn();
  const gateway = createApp();
  const context = { waitUntil: () => undefined } as unknown as ExecutionContext;
  const code = "a".repeat(64);
  function call(method: string, params?: object, role = "support", path = "/inquiry-mcp") {
    return gateway.fetch(
      new Request(`https://admin.example.com${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      env({
        ENVIRONMENT: "local",
        DEV_ADMIN_EMAIL: "dev@example.com",
        DEFAULT_ADMIN_ROLE: role,
        ENABLE_INQUIRY_MCP: "true",
        ADMIN_CORE: {
          takeInquiryShare: take,
          getSupportThread: get,
        } as unknown as AdminWebEnv["ADMIN_CORE"],
      }),
      context,
    );
  }
  expect((await call("tools/list", undefined, "support", "/mcp")).status).toBe(404);
  expect((await call("tools/list", undefined, "viewer")).status).toBe(404);
  const list = await (await call("tools/list")).json<{
    result: { tools: Array<{ name: string }> };
  }>();
  expect(list.result.tools.map((tool) => tool.name)).toEqual(["read_approved_inquiry"]);
  expect(
    await (
      await call("tools/call", { name: "get_inquiry", arguments: { id: "private-ticket" } })
    ).json(),
  ).toMatchObject({ error: { code: -32602 } });
  expect(
    await (
      await call("tools/call", {
        name: "read_approved_inquiry",
        arguments: { shareCode: code, id: "private-ticket" },
      })
    ).json(),
  ).toMatchObject({ error: { code: -32602 } });
  const result = await (
    await call("tools/call", { name: "read_approved_inquiry", arguments: { shareCode: code } })
  ).text();
  expect(result).toContain("画面が開きません。");
  expect(result).not.toContain("private");
  expect(take).toHaveBeenCalledExactlyOnceWith(code, "local:dev@example.com");
  expect(get).not.toHaveBeenCalled();
});

it("uses an identity's deployment-selected scoped binding and rejects an unmapped identity", async () => {
  const selected = {
    listTickets: vi.fn(async () => ({ ok: true, value: { items: [], total: 0 } })),
  };
  const ctx = { waitUntil: () => undefined } as unknown as ExecutionContext;
  const settings = {
    ...env({
      ENVIRONMENT: "local",
      DEV_ADMIN_EMAIL: "dev@example.com",
      ADMIN_CORE_ROUTES: { "local:dev@example.com": "CORE_PROJECT" },
    }),
    CORE_PROJECT: selected,
  };
  const response = await createApp().fetch(
    new Request("https://admin.example.com/api/tickets?service_id=other"),
    settings,
    ctx,
  );
  expect(response.status).toBe(200);
  expect(selected.listTickets).toHaveBeenCalled();
  const denied = await createApp().fetch(
    new Request("https://admin.example.com/api/tickets"),
    { ...settings, ADMIN_CORE_ROUTES: {} },
    ctx,
  );
  expect(denied.status).toBe(403);
});
