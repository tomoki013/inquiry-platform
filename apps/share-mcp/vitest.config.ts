import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      miniflare: {
        // See apps/mail-ingress/vitest.config.ts: the tests supply their own.
        serviceBindings: { SHARES: () => new Response("stub", { status: 501 }) },
      },
    }),
  ],
  test: { include: ["src/**/*.test.ts"] },
});
