export async function postDiscordNotification(
  webhook: string,
  notice: { title: string; app: string; url: string },
  send: typeof fetch = fetch,
): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(webhook);
  } catch {
    return false;
  }
  if (
    url.origin !== "https://discord.com" ||
    url.username ||
    url.password ||
    !/^\/api\/(?:v[0-9]+\/)?webhooks\/[0-9]+\/[A-Za-z0-9_-]+$/.test(url.pathname)
  )
    return false;
  url.search = "wait=true";
  url.hash = "";
  try {
    const response = await send(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: `${notice.app} · ${notice.title}\n<${notice.url}>`,
        allowed_mentions: { parse: [] },
        flags: 4,
      }),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}
