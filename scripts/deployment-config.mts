// Lets a deployment supply each Worker's real configuration from its own
// repository. The `cloudflare.config.ts` files in apps/ hold placeholders: they
// are what local development and the tests run against. `scripts/deploy.mjs`
// sets INQUIRY_DEPLOYMENT_DIR, and then each app's config is the deployment's
// `<deployment-dir>/<app>.config.ts` instead.
//
// A deployment file default-exports a function that receives cf's config
// helpers (`bindings`, `triggers`, `defineConfig`, …) and returns the Worker's
// config, so it needs no dependency of its own:
//
//   export default ({ bindings, defineConfig }) => defineConfig({ worker: { … } });
//
// Paths inside it (`entrypoint`) are relative to apps/<app>/, as in the
// placeholders. See docs/operations/deployment.md.
// Free of node: imports so it type-checks inside each Worker's tsconfig. It
// only ever runs in Node, where cf loads the config; deploy.mjs passes an
// absolute directory and has already checked that the file exists.

export type DeploymentApp = "api" | "admin" | "mail-ingress" | "share-mcp";

export async function deploymentConfig<Helpers, Config>(
  app: DeploymentApp,
  helpers: Helpers,
  placeholder: Config,
): Promise<Config> {
  const { process } = globalThis as {
    process?: { env: Record<string, string | undefined> };
  };
  const dir = process?.env.INQUIRY_DEPLOYMENT_DIR;
  if (!dir) return placeholder;
  const file = `${dir.replace(/\/+$/, "")}/${app}.config.ts`;
  const module = (await import(new URL(`file://${file}`).href)) as {
    default: (helpers: Helpers) => unknown;
  };
  if (typeof module.default !== "function") {
    throw new Error(`${file} must default-export a function of cf's config helpers`);
  }
  // Typed as the placeholder so `cf workers types` describes the same bindings.
  return module.default(helpers) as Config;
}
