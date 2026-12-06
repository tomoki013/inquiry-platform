import * as cf from "cf/config";
import { deploymentConfig } from "../../scripts/deployment-config.mts";

const { bindings, defineConfig, triggers } = cf;

// This file is the reference configuration: it is what local development and
// the tests run against, and every value below is a placeholder. A real
// deployment keeps its own `api.config.ts` (its Worker names, D1 id, addresses
// and BRANDING) outside this repository and deploys with `scripts/deploy.mjs`,
// which loads it here. See docs/operations/deployment.md.
const placeholder = defineConfig({
  worker: {
    name: "inquiry-core",
    compatibilityDate: "2026-07-23",
    entrypoint: "src/index.ts",
    // Never on the internet. No route, no custom domain, and `workers.dev` off:
    // the only ways in are the Service Bindings declared by the API gateway,
    // the mail Worker and each Project's `Intake` / `ProjectOperator` binding.
    // That is what lets this Worker hold the D1 and R2 bindings while the API
    // gateway holds neither.
    workersDev: false,
    triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
    observability: {
      enabled: true,
    },
    env: {
      // Addresses live here, not in code, so moving mailboxes is a config
      // change. The operator's own forwarding address is a Secret, not a var.
      SUPPORT_EMAIL: bindings.text("support@example.com"),
      SUPPORT_FROM_NAME: bindings.text("Support"),
      NOREPLY_EMAIL: bindings.text("notification@example.com"),
      REPORT_EMAIL: bindings.text("report@example.com"),
      DEFAULT_SUPPORT_URL: bindings.text("https://example.com/support"),
      // URL template owned by the deployment's operator client. The client may
      // use any route; only the Ticket number placeholder is standardized.
      ADMIN_ORIGIN: bindings.text("https://operator.example.com"),
      OPERATOR_TICKET_URL_TEMPLATE: bindings.text(
        "https://operator.example.com/tickets/{ticketNumber}",
      ),
      // Web Push. The public key is handed to every client that subscribes, so
      // it is a var; the private half is the Secret `VAPID_PRIVATE_KEY`. Empty
      // means push is unavailable. Generate a
      // pair with `pnpm --filter @inquiry-platform/api run vapid:generate`.
      VAPID_PUBLIC_KEY: bindings.text(""),
      VAPID_SUBJECT: bindings.text("mailto:support@example.com"),
      // Everything this deployment calls itself. Code reads it through
      // `parseBranding` (packages/core/src/branding.ts) and never names it.
      // Every field is optional; see docs/architecture/overview.md §4.
      BRANDING: bindings.json({
        consoleName: "Inquiry Platform",
      }),
      // Projects whose reported content is acted on by a signed decision through
      // their own adapter: project slug → Service Binding name, for example
      // `{ "my-app": "MY_APP_MODERATION" }` together with a `bindings.worker`
      // entry `MY_APP_MODERATION` for the Worker that implements the adapter.
      SIGNED_MODERATION: bindings.json({}),
      // Migrations live in ./migrations (`cf d1 migrations apply <id> --dir migrations`).
      DB: bindings.d1({
        name: "inquiry-platform",
        // Placeholder. `cf d1 create --name <name>` prints the real id.
        id: "00000000-0000-4000-8000-000000000000",
      }),
      // Private. Report evidence and support attachments. No public URL is ever
      // generated; bytes are read back through the operator API behind Access.
      PRIVATE_FILES: bindings.r2({
        name: "inquiry-platform-files",
      }),
    },
  },
});

export default await deploymentConfig("api", cf, placeholder);
