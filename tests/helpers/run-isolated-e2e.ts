// Runs the Playwright suites against a disposable, isolated server (IBVS-009). Local test data only.
//
//   npx tsx tests/helpers/run-isolated-e2e.ts --seed demo|workflow|qa [--db <existing run dir>] [--label name] -- <playwright args>
//
// Every run (unless --db reuses one) gets a NEW folder under .local/ibvs-009/runs/ holding the PGlite database, the
// evidence files and temp files. DATABASE_URL is forced empty, a fresh test password and auth secret are generated
// in memory (never printed or written), and the server listens on IBVS_E2E_PORT (default 3200). The isolation facts
// are printed before anything starts and saved to <run dir>/isolation.json (no secrets).
import { randomBytes } from "node:crypto";
import { cp, mkdir, readdir, rm, stat, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const dashdash = argv.indexOf("--");
const own = dashdash < 0 ? argv : argv.slice(0, dashdash);
const playwrightArgs = dashdash < 0 ? [] : argv.slice(dashdash + 1);
const option = (name: string) => {
  const i = own.indexOf(name);
  return i >= 0 ? own[i + 1] : undefined;
};
// A reused run folder keeps the seed it was created with.
const reused = option("--db");
const seed = reused
  ? (JSON.parse(await readFile(path.join(path.resolve(reused), "isolation.json"), "utf8")) as { seed: string }).seed
  : (option("--seed") ?? "demo");
if (!["demo", "workflow", "qa", "none"].includes(seed)) throw new Error("--seed must be demo, workflow, qa or none");
const label = option("--label") ?? seed;
const port = process.env.IBVS_E2E_PORT || "3200";
const repo = process.cwd();
if (!existsSync(path.join(repo, "playwright.isolated.config.ts"))) throw new Error("Run from the repository root");

// The secrets live only in this process (and its children): a reused run dir keeps them in a git-ignored
// secrets file inside the run dir, because the database was seeded with them.
const reuse = reused;
const runDir = reuse ? path.resolve(reuse) : path.join(repo, ".local", "ibvs-009", "runs", `${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const secretsFile = path.join(runDir, ".secrets.json");
let secrets: { password: string; authSecret: string };
if (reuse) {
  secrets = JSON.parse(await readFile(secretsFile, "utf8"));
} else {
  secrets = { password: randomBytes(24).toString("base64url"), authSecret: randomBytes(48).toString("base64url") };
}
const dbDir = path.join(runDir, "db");
const evidenceDir = path.join(runDir, "evidence");
const tmpDir = path.join(runDir, "tmp");
if (!reuse) {
  await mkdir(runDir, { recursive: true });
  if ((await readdir(runDir)).length) throw new Error("Run folder is not empty");
  await mkdir(dbDir);
  await mkdir(evidenceDir);
  await mkdir(tmpDir);
  await writeFile(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
}

const env: NodeJS.ProcessEnv = { ...process.env };
// Never a hosted database, and nothing that could point the app at hosted services.
for (const key of Object.keys(env))
  if (/^(DATABASE_|PG[A-Z]*$|IBVS_EVIDENCE_S3|OPENAI|ANTHROPIC|GOOGLE_|AZURE_|VERCEL)/.test(key)) delete env[key];
Object.assign(env, {
  DATABASE_URL: "",
  DATABASE_SCHEMA: "public",
  IBVS_LOCAL_DB: dbDir,
  IBVS_EVIDENCE_STORE: "filesystem",
  IBVS_EVIDENCE_DIR: evidenceDir,
  IBVS_DEMO_PASSWORD: secrets.password,
  BETTER_AUTH_SECRET: secrets.authSecret,
  BETTER_AUTH_URL: `http://localhost:${port}`,
  IBVS_E2E_PORT: port,
  IBVS_E2E_RUN_DIR: runDir,
  IBVS_E2E_SEED: seed,
  TMP: tmpDir,
  TEMP: tmpDir,
  NEXT_TELEMETRY_DISABLED: "1",
});

const envFiles = [".env", ".env.local", ".env.production", ".env.production.local", ".env.development", ".env.development.local"].flatMap((f) => [
  path.join(repo, f),
  path.join(repo, "apps", "web", f),
]);
const presentEnvFiles = envFiles.filter((f) => existsSync(f)).map((f) => path.relative(repo, f));
const isolation = {
  at: new Date().toISOString(),
  seed,
  port: Number(port),
  origin: env.BETTER_AUTH_URL,
  DATABASE_URL_is_empty: env.DATABASE_URL === "",
  IBVS_LOCAL_DB: dbDir,
  IBVS_LOCAL_DB_inside_worktree: dbDir.startsWith(path.join(repo, ".local")),
  IBVS_EVIDENCE_STORE: env.IBVS_EVIDENCE_STORE,
  IBVS_EVIDENCE_DIR: evidenceDir,
  BETTER_AUTH_SECRET: "generated at runtime (48 random bytes), not printed",
  IBVS_DEMO_PASSWORD: "generated at runtime (24 random bytes), not printed",
  dotenv_files_present_in_this_checkout: presentEnvFiles,
  reused_run_dir: Boolean(reuse),
};
console.log("[isolation]", JSON.stringify(isolation, null, 2));
if (!isolation.DATABASE_URL_is_empty || !isolation.IBVS_LOCAL_DB_inside_worktree) throw new Error("Isolation check failed");
if (presentEnvFiles.length) throw new Error("A .env file is present in this checkout; refusing to start (it could point at hosted services)");
await writeFile(path.join(runDir, reuse ? `isolation-${Date.now()}.json` : "isolation.json"), JSON.stringify(isolation, null, 2));

function run(command: string, args: string[], extra: Record<string, string> = {}) {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(command, args, { env: { ...env, ...extra }, stdio: "inherit", cwd: repo });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}
const tsx = [path.join(repo, "node_modules", "tsx", "dist", "cli.mjs")];
async function mustRun(args: string[], extra: Record<string, string> = {}) {
  const code = await run(process.execPath, args, extra);
  if (code !== 0) throw new Error(`Step failed (${code}): ${path.basename(args[1] ?? args[0])}`);
}

if (!reuse) {
  // scripts/seed.ts and the workflow seed both refuse a set DATABASE_URL and NODE_ENV=production.
  if (seed === "demo" || seed === "qa") await mustRun([...tsx, "scripts/seed.ts"], { NODE_ENV: "development" });
  if (seed === "qa") await mustRun([...tsx, "tests/helpers/seed-qa-extra.ts"], { NODE_ENV: "development" });
  if (seed === "workflow") await mustRun([...tsx, "tests/helpers/seed-workflow-db.ts"], { NODE_ENV: "development" });
}
// The administrator's authenticator keys (test-results/e2e-totp-*.json) belong to one database: drop any left by
// another run, and for a reused run folder restore the keys saved with it (see the end of this script).
for (const f of await readdir(path.join(repo, "test-results")).catch(() => [] as string[]))
  if (f.startsWith("e2e-totp-")) await rm(path.join(repo, "test-results", f));
const keysDir = path.join(runDir, "totp-keys");
if (reuse && existsSync(keysDir)) {
  await mkdir(path.join(repo, "test-results"), { recursive: true });
  for (const f of await readdir(keysDir)) await cp(path.join(keysDir, f), path.join(repo, "test-results", f));
}

// Screenshots of an earlier run must not be mistaken for this one's.
await rm(path.join(repo, "test-results", "qa-shots"), { recursive: true, force: true });
const production = process.env.IBVS_E2E_PRODUCTION !== "false";
if (production && !existsSync(path.join(repo, "apps", "web", ".next", "BUILD_ID")))
  throw new Error("No production build in apps/web/.next. Run `next build apps/web` first, or set IBVS_E2E_PRODUCTION=false");
const started = Date.now();
const code = await run(process.execPath, [path.join(repo, "node_modules", "@playwright", "test", "cli.js"), "test", "-c", "playwright.isolated.config.ts", ...playwrightArgs], {
  IBVS_E2E_PRODUCTION: production ? "true" : "false",
  IBVS_ALLOW_LOCAL_DB: "true",
  NODE_ENV: production ? "production" : "development",
});
await mkdir(keysDir, { recursive: true });
for (const f of await readdir(path.join(repo, "test-results")).catch(() => [] as string[]))
  if (f.startsWith("e2e-totp-")) await cp(path.join(repo, "test-results", f), path.join(keysDir, f));
// Keep this run's report, evidence screenshots and failure traces with the run (test-results/ is reused by the next run).
const evidence = path.join(runDir, `evidence-${Date.now()}`);
await mkdir(evidence, { recursive: true });
for (const [from, to] of [
  ["test-results/results.json", "results.json"],
  ["test-results/qa-shots", "qa-shots"],
  ["test-results/output", "output"],
  ["playwright-report", "playwright-report"],
] as const)
  if (existsSync(path.join(repo, from))) await cp(path.join(repo, from), path.join(evidence, to), { recursive: true });
console.log(`[run] playwright exited ${code} after ${Math.round((Date.now() - started) / 1000)} s; run dir ${runDir}; evidence ${evidence}`);
await stat(runDir);
process.exit(code);
