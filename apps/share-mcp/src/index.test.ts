import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import worker, { type ShareMcpEnv } from "./index";

const domain = "team.cloudflareaccess.com";
const code = "a".repeat(64);
let key: CryptoKey;
let jwks: unknown;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  key = pair.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), alg: "RS256", kid: "k" }] };
});
afterEach(() => vi.unstubAllGlobals());

const sign = (sub: string, audience = "aud", expires = "1h") =>
  new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setSubject(sub)
    .setIssuedAt()
    .setIssuer(`https://${domain}`)
    .setAudience(audience)
    .setExpirationTime(expires)
    .sign(key);

function call(token: string | null, method = "tools/list", params?: object, path = "/mcp") {
  vi.stubGlobal("fetch", async () => Response.json(jwks));
  const take = vi.fn<ShareMcpEnv["SHARES"]["take"]>(async () => ({
    ok: true,
    value: { messages: [{ speaker: "customer", text: "画面が開きません。" }] },
  }));
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("Cf-Access-Jwt-Assertion", token);
  const request = new Request(`https://share.example.com${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const env = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: "aud", SHARES: { take } };
  return { take, env, request, response: () => worker.fetch(request, env) };
}

it("refuses everybody Access did not sign in for this hostname", async () => {
  for (const token of [
    null,
    "not-a-token",
    await sign("person-1", "another-app"),
    await sign("person-1", "aud", "-1h"),
    await sign(""),
  ]) {
    const { response, take } = call(token, "tools/call", {
      name: "read_approved_inquiry",
      arguments: { shareCode: code },
    });
    expect((await response()).status).toBe(401);
    expect(take).not.toHaveBeenCalled();
  }
  const unset = call(await sign("person-1"));
  expect((await worker.fetch(unset.request, { ...unset.env, ACCESS_AUD: "" })).status).toBe(401);
});

it("has one tool, and passes the code with the reader's id", async () => {
  const token = await sign("person-1");
  expect((await call(token, "tools/list", undefined, "/").response()).status).toBe(404);
  const list = await (await call(token).response()).json<{
    result: { tools: { name: string }[] };
  }>();
  expect(list.result.tools.map(({ name }) => name)).toEqual(["read_approved_inquiry"]);

  const read = call(token, "tools/call", {
    name: "read_approved_inquiry",
    arguments: { shareCode: code },
  });
  const response = await read.response();
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.text()).toContain("画面が開きません。");
  expect(read.take).toHaveBeenCalledExactlyOnceWith(code, "person-1");
});
