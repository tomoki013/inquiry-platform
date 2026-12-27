import * as cf from "cf/config";
import { deploymentConfig } from "../../scripts/deployment-config.mts";

const { bindings, defineConfig } = cf;

// Placeholder configuration for development and tests; a deployment supplies
// its own `mail-ingress.config.ts` (see apps/api/cloudflare.config.ts).
const placeholder = defineConfig({
  worker: {
    name: "inquiry-mail-ingress",
    compatibilityDate: "2026-07-23",
    // postal-mime reaches for a few Node built-ins when parsing MIME.
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/index.ts",
    // An Email Worker is addressed by Cloudflare Email Routing, not by a URL.
    // Nothing here should be reachable over HTTP.
    workersDev: false,
    observability: {
      enabled: true,
    },
    env: {
      SUPPORT_EMAIL: bindings.text("support@example.com"),
      APP_MAIL_ROUTES: bindings.text("[]"),
      // Bytes above this are forwarded but not stored: a 25MB mail parsed into a
      // Worker's memory is a way to make ingestion fail for everybody.
      MAX_STORED_BYTES: bindings.text("5242880"),
      PRIVATE_FILES: bindings.r2({
        name: "inquiry-private-files",
      }),
      // D1 stays in Core. Raw mail is journaled directly to the shared bucket.
      // `MailIngress` only takes raw mail: this Worker cannot read a record.
      MAIL_CORE: bindings.worker({
        worker: "inquiry-core",
        exportName: "MailIngress",
      }),
      // SUPPORT_FORWARD_EMAIL is a Secret, not a var: it is the operator's
      // personal address and does not belong in git. Set with:
      //   cf workers secrets update SUPPORT_FORWARD_EMAIL --worker <name> --type secret_text
    },
  },
});

export default await deploymentConfig("mail-ingress", cf, placeholder);
