import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import AdminCore from "../src/index";
import { MailIngress } from "../src/mail-ingress";
import { harness, seedApp, testEnv } from "./harness";

const raw =
  "From: Person <person@example.com>\r\nTo: support@example.com\r\nMessage-ID: <one@example.com>\r\nSubject: Hello\r\n\r\nQuestion";
const url = (path: string) => `https://internal.invalid${path}`;
const mail = (method = "PUT") => ({
  method,
  headers: { "X-Mail-To": "support@example.com" },
  ...(method === "PUT" ? { body: raw } : {}),
});

async function call(path: string, init: RequestInit) {
  const ctx = createExecutionContext();
  const response = await new MailIngress(ctx, testEnv as never).fetch(new Request(url(path), init));
  await waitOnExecutionContext(ctx);
  return response;
}

beforeEach(async () => {
  await seedApp(await harness(), "orbit");
});

it("takes a raw mail and files it", async () => {
  expect((await call("/internal/mail-ingress/raw", mail())).status).toBe(202);
  const row = await testEnv.DB.prepare("SELECT count(*) AS n FROM support_messages").first();
  expect(row?.n).toBe(1);
});

it("offers the mail Worker nothing else of Core", async () => {
  for (const [path, method] of [
    ["/internal/mail-ingress/raw", "GET"],
    ["/internal/health", "GET"],
    ["/internal/support/messages/a/attachments", "PUT"],
    ["/internal/support/messages/a/attachments/b", "GET"],
    ["/internal/privacy/backfill", "POST"],
  ] as const)
    expect((await call(path, mail(method))).status).toBe(404);
  const own = Object.getOwnPropertyNames(MailIngress.prototype).filter((n) => n !== "constructor");
  expect(own).toEqual(["fetch"]);
});

it("refuses an import without an operator or an authentication result", async () => {
  expect((await call("/internal/mail-ingress/import/orbit", mail())).status).toBe(400);
});

it("is the only door for mail: the console's entrypoint no longer takes it", async () => {
  const ctx = createExecutionContext();
  const core = new AdminCore(ctx, testEnv as never);
  for (const path of ["/internal/mail-ingress/raw", "/internal/mail-ingress/import/orbit"])
    expect((await core.fetch(new Request(url(path), mail()))).status).toBe(404);
  await waitOnExecutionContext(ctx);
});
