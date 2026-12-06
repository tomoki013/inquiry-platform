import * as cf from "cf/config";
import { deploymentConfig } from "../../scripts/deployment-config.mts";

const { bindings, defineConfig } = cf;

// Placeholder configuration for development and tests; a deployment supplies
// its own `admin.config.ts` (see apps/api/cloudflare.config.ts).
const placeholder = defineConfig({
  worker: {
    name: "inquiry-api",
    compatibilityDate: "2026-07-23",
    entrypoint: "src/worker/index.ts",
    // The one entrance. `workers.dev` is off deliberately: a Cloudflare Access
    // policy is attached to a hostname, so leaving the `*.workers.dev` URL up
    // would be a second door that Access does not cover. The Worker verifies the
    // JWT itself and would refuse that door anyway — this closes it regardless.
    // A deployment adds its own hostname, e.g. `domains: ["api.example.com"]`.
    workersDev: false,
    observability: {
      enabled: true,
    },
    env: {
      // Cloudflare Access. The AUD tag identifies the Application and is not a
      // secret — it appears in every JWT this Worker verifies. Fill both in after
      // creating the Access application; empty means "refuse everything" in
      // production, not "allow everything".
      ACCESS_TEAM_DOMAIN: bindings.text(""),
      ACCESS_AUD: bindings.text(""),
      // Origin of a browser client, if one is used. Bearer API clients do not
      // need this value; the gateway deliberately emits no CORS headers.
      ADMIN_ORIGIN: bindings.text("https://operator.example.com"),
      ENVIRONMENT: bindings.text("production"),
      // The role of anybody the Access policy admits who is not named in
      // ADMIN_ROLES (Access subject id → role). Unset means `viewer`.
      DEFAULT_ADMIN_ROLE: bindings.text("viewer"),
      // The only binding this Worker has. No D1 and no R2: the internet-facing
      // API cannot reach the database even if a route handler is
      // wrong. Least privilege, and the reason Core is separated at all.
      // A gateway that serves a console for some of the deployment's services
      // names them in `props`; Core then filters every list and refuses every
      // other record (docs/architecture/overview.md, "AdminCore の scope"):
      //   props: { scope: { services: ["example-app", "general"] } }
      ADMIN_CORE: bindings.worker({
        worker: "inquiry-core",
        exportName: "AdminCore",
      }),
    },
  },
});

export default await deploymentConfig("admin", cf, placeholder);
