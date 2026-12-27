#!/usr/bin/env node
// Deploys this checkout with a deployment's own configuration, through the cf CLI.
//
//   node scripts/deploy.mjs <deployment-dir> check
//   node scripts/deploy.mjs <deployment-dir> migrate
//   node scripts/deploy.mjs <deployment-dir> seed [--dry-run]
//   node scripts/deploy.mjs <deployment-dir> deploy <api|gateway|mail-ingress|share-mcp|all> [--dry-run]
//
// The `cloudflare.config.ts` files in this repository hold placeholders. A
// deployment keeps its real configuration — Worker names, D1 id, routes,
// addresses, BRANDING — in its own repository, in one directory:
//
//   <deployment-dir>/api.config.ts           required
//   <deployment-dir>/admin.config.ts         required
//   <deployment-dir>/mail-ingress.config.ts  optional
//   <deployment-dir>/share-mcp.config.ts     optional
//   <deployment-dir>/seed.ts                 optional, a DeploymentSeed module
//
// cf runs in apps/<app>/ with INQUIRY_DEPLOYMENT_DIR set, and that app's
// cloudflare.config.ts then returns the deployment's file instead of the
// placeholder (scripts/deployment-config.mts). Paths inside the files
// (`entrypoint`) are therefore relative to `apps/<app>/`, exactly as in the
// placeholders. See docs/operations/deployment.md.
//
// `check` runs `cf deploy --dry-run` for each configured Worker.
// Everything else acts on the Cloudflare account cf is logged in to.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APPS = ["api", "admin", "mail-ingress", "share-mcp"];
const OPTIONAL = ["mail-ingress", "share-mcp"];

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const [dirArg, command, target] = args.filter((arg) => arg !== "--dry-run");

function usage() {
  console.error(
    [
      "Usage: deploy.mjs <deployment-dir> <command>",
      "  storage <prepare|copy|verify|cutover|tables> <slug> <p_prefix> [table] [batch-size] (offline SQL)",
      "  storage seal                            generate the final storage fence (offline SQL)",
      "  check                                   cf deploy --dry-run for every Worker",
      "  migrate                                 apply D1 migrations (remote)",
      "  seed [--dry-run]                        apply <deployment-dir>/seed.ts (remote)",
      "  deploy <api|gateway|mail-ingress|share-mcp|all> [--dry-run]",
    ].join("\n"),
  );
  process.exit(2);
}

if (!dirArg || !command) usage();
// Relative to where the command was started, also when run through `pnpm run`.
const deployment = resolve(process.env.INIT_CWD ?? process.cwd(), dirArg);
const deploymentApps = APPS.filter(
  (app) => !OPTIONAL.includes(app) || existsSync(join(deployment, `${app}.config.ts`)),
);
// Each app's cloudflare.config.ts reads this (scripts/deployment-config.mts).
const env = { ...process.env, INQUIRY_DEPLOYMENT_DIR: deployment };

function run(cwd, bin, argv) {
  console.log(`\n$ (${cwd.slice(root.length + 1) || "."}) ${bin} ${argv.join(" ")}`);
  const result = spawnSync(bin, argv, { cwd, stdio: "inherit", env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function appDir(app) {
  const source = join(deployment, `${app}.config.ts`);
  if (!existsSync(source)) {
    const legacy = join(deployment, `${app}.jsonc`);
    console.error(
      existsSync(legacy)
        ? `${legacy} is a Wrangler config; since the cf migration a deployment supplies ${app}.config.ts (docs/operations/deployment.md).`
        : `Missing ${source}`,
    );
    process.exit(1);
  }
  return join(root, "apps", app);
}

function cf(app, argv) {
  run(appDir(app), "pnpm", ["exec", "cf", ...argv]);
}

function deploy(app, onlyCheck) {
  cf(app, onlyCheck ? ["deploy", "--dry-run"] : ["deploy"]);
}

// cf addresses D1 by id; it is the deployment's, read from its api.config.ts.
async function databaseId() {
  appDir("api");
  process.env.INQUIRY_DEPLOYMENT_DIR = deployment;
  const config = await import(pathToFileURL(join(root, "apps/api/cloudflare.config.ts")).href);
  const id = config.default.worker.env.DB?.id;
  if (!id) {
    console.error(`${join(deployment, "api.config.ts")} has no D1 id for DB`);
    process.exit(1);
  }
  return id;
}

switch (command) {
  case "storage": {
    // Offline generation only. stdout is SQL and may be redirected into the
    // deployment's version-controlled migration directory.
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "apps/api/scripts/project-storage.ts",
        ...args.filter((arg) => arg !== "--dry-run").slice(2),
      ],
      { cwd: root, stdio: "inherit" },
    );
    if (result.status !== 0) process.exit(result.status ?? 1);
    break;
  }
  case "check":
    for (const app of deploymentApps) deploy(app, true);
    break;
  case "migrate":
    cf("api", ["d1", "migrations", "apply", await databaseId(), "--dir", "migrations"]);
    break;
  case "seed": {
    const seed = join(deployment, "seed.ts");
    if (!existsSync(seed)) {
      console.error(`Missing ${seed}`);
      process.exit(1);
    }
    const generated = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/seed.ts", seed],
      { cwd: join(root, "apps/api"), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    );
    if (generated.status !== 0) process.exit(generated.status ?? 1);
    const dir = mkdtempSync(join(tmpdir(), "inquiry-seed-"));
    writeFileSync(join(dir, "seed.sql"), generated.stdout);
    console.log(`Seed SQL written to ${join(dir, "seed.sql")}`);
    if (dryRun) {
      process.stdout.write(generated.stdout);
      break;
    }
    // One D1 batch, so the seed applies as a single transaction. The statements
    // are split with the same splitter the migrations are tested against
    // (apps/api/vitest.config.ts).
    const { unstable_splitSqlQuery } = createRequire(join(root, "apps/api/package.json"))(
      "wrangler",
    );
    const batch = join(dir, "seed.json");
    writeFileSync(
      batch,
      JSON.stringify(unstable_splitSqlQuery(generated.stdout).map((sql) => ({ sql }))),
    );
    cf("api", ["d1", "raw", await databaseId(), "--batch", `@${batch}`]);
    break;
  }
  case "deploy": {
    const normalizedTarget = target === "gateway" ? "admin" : target;
    const apps =
      normalizedTarget === "all"
        ? deploymentApps
        : APPS.includes(normalizedTarget)
          ? [normalizedTarget]
          : usage();
    // api first: the others bind to it, and a Service Binding cannot point
    // at a Worker that does not exist yet.
    for (const app of apps) deploy(app, dryRun);
    break;
  }
  default:
    usage();
}
