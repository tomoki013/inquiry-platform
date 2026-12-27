import * as cf from "cf/config";
import { deploymentConfig } from "../../scripts/deployment-config.mts";

const { bindings, defineConfig } = cf;

// Placeholder configuration for development and tests; a deployment supplies
// its own `share-mcp.config.ts` (see apps/api/cloudflare.config.ts).
const placeholder = defineConfig({
  worker: {
    name: "inquiry-share-mcp",
    compatibilityDate: "2026-07-23",
    entrypoint: "src/index.ts",
    // Only the hostname Access covers, e.g. `domains: ["share.example.com"]`.
    workersDev: false,
    observability: {
      enabled: true,
    },
    env: {
      // The Access application made for this hostname alone. Empty refuses everything.
      ACCESS_TEAM_DOMAIN: bindings.text(""),
      ACCESS_AUD: bindings.text(""),
      // Core's narrowest door: redeem one code. No list, no search, no writing.
      SHARES: bindings.worker({
        worker: "inquiry-core",
        exportName: "InquiryShares",
      }),
    },
  },
});

export default await deploymentConfig("share-mcp", cf, placeholder);
