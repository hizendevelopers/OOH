// Guided, re-runnable staging setup. Started by scripts/staging-setup.ps1 (which collects the secrets in memory);
// the steps themselves live in staging-setup-core.ts. Stops at the first failure. Safe to re-run: the Preview
// BETTER_AUTH_SECRET and the staging role password are kept in .local/staging/secret-state (git-ignored, user-only).
//
// Environment (set by the PowerShell wrapper in the child's process only; never written anywhere):
//   STAGING_ADMIN_DATABASE_URL   administrative connection string
//   VERCEL_TOKEN, VERCEL_PROJECT_ID, VERCEL_TEAM_ID   (unless --skip-vercel)
// Options: --whatif --skip-vercel --allow-edit-production-scoped --allow-different-gps --rotate-role-password --accept-secret-rotation --allow-relations=schema.name,schema.fn(argtypes),...
//          --reset-staging-schema --yes (only with --whatif or STAGING_CI=1) --preview-origin=<origin> --app-port=<port>
//          --set KEY=VALUE (repeatable; GPS/sign-in settings Preview should use)
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, safeMessage } from "./staging-connect";
import { describePlan, buildPlan, splitAllowList } from "./staging-lib";
import { ask } from "./staging-prompt";
import { confirmationMatches, confirmationPhrase, runSetup, type ConfirmInfo, type SetupFlags } from "./staging-setup-core";
import { childEnv } from "./staging-state";
import { SHARED_SETTINGS, VercelClient, describeTarget, parsePreviewSettings, redact } from "./staging-vercel";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const secrets: string[] = [];
const say = (line = "") => console.log(redact(line, secrets));

function runChild(script: string, extra: Record<string, string | undefined>) {
  return new Promise<number>((resolve, reject) => {
    // An allow-list: the administrative URL and the Vercel token are not inherited by the child.
    const child = spawn(process.execPath, ["--import", "tsx", script], { cwd: root, env: childEnv(process.env, extra) as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    const forward = (chunk: Buffer) => process.stdout.write(redact(chunk.toString(), secrets));
    child.stdout.on("data", forward);
    child.stderr.on("data", forward);
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function environmentChecks() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major !== 24) say(`WARNING: Node ${process.versions.node} is running; this repository is pinned to Node 24.x.`);
  try {
    const dirty = execFileSync("git", ["status", "--porcelain", "--", "scripts", "db/staging", "db/migrations"], { cwd: root, encoding: "utf8" }).trim();
    if (dirty) say("WARNING: the working tree has uncommitted changes under scripts/ or db/. Run from a clean checkout of the reviewed commit.");
  } catch {
    say("WARNING: could not check the git working tree.");
  }
  const ca = process.env.NODE_EXTRA_CA_CERTS;
  if (!ca) say("WARNING: NODE_EXTRA_CA_CERTS is not set; the Supabase TLS certificate may not verify. staging-setup.ps1 sets it to db\\certs\\supabase-ca.crt.");
  else if (!existsSync(ca)) throw new Error("NODE_EXTRA_CA_CERTS points to a file that does not exist");
}

async function main() {
  const whatif = flag("whatif");
  const skipVercel = flag("skip-vercel");
  const sets: Record<string, string> = {};
  args.forEach((a, i) => {
    if (a === "--set" && args[i + 1]) Object.assign(sets, parsePreviewSettings([], [], args[i + 1]));
  });
  const flags: SetupFlags = {
    whatif,
    skipVercel,
    allowNarrow: flag("allow-edit-production-scoped"),
    allowDifferentGps: flag("allow-different-gps"),
    acceptSecretRotation: flag("accept-secret-rotation"),
    allowRelations: splitAllowList(option("allow-relations") ?? ""),
    rotateRolePassword: flag("rotate-role-password"),
    resetStagingSchema: flag("reset-staging-schema"),
    appPort: option("app-port"),
    previewOrigin: option("preview-origin"),
    settings: sets,
  };
  const adminUrl = process.env.STAGING_ADMIN_DATABASE_URL ?? "";
  const token = process.env.VERCEL_TOKEN ?? "";
  const projectId = process.env.VERCEL_PROJECT_ID ?? "";
  const teamId = process.env.VERCEL_TEAM_ID || undefined;
  secrets.push(adminUrl, token);
  try {
    if (adminUrl) secrets.push(decodeURIComponent(new URL(adminUrl).password), new URL(adminUrl).password);
  } catch {
    /* validated below */
  }
  if (flag("yes") && !whatif && process.env.STAGING_CI !== "1") throw new Error("--yes is only accepted with --whatif (or in CI tests); type the confirmation instead");
  environmentChecks();

  if (whatif) {
    say("== Plan (-WhatIf: no hosted call will be made)");
    say("a. preflight: database reads; a full Vercel PLAN (entries, overlaps, token/project/team); confirmation gate; no change yet");
    say("b. provision: db/staging/provision-staging.sql; role password kept in .local/staging/secret-state (set on first creation, re-applied unchanged afterwards)");
    say("c. migrate (into ibvs_staging only, one transaction, production fingerprint before and after):");
    for (const line of describePlan(await buildPlan(root))) say("     " + line);
    say("d. inspect: admin-side and role-side effective-privilege checks plus a whole-database sweep (catalog only)");
    say(skipVercel ? "e. Vercel: skipped (-SkipVercel)" : "e. Vercel (Preview-only): DATABASE_URL (sensitive), DATABASE_SCHEMA, BETTER_AUTH_SECRET (sensitive, from the protected local state), BETTER_AUTH_URL, DATABASE_POOL_MAX, IBVS_EVIDENCE_STORE=database, GPS/sign-in settings (fail closed)");
    say("f. seed: bounded synthetic data; TOTP enrolled with the secret Preview now holds; credentials appended incrementally to .local/staging/credentials.txt");
    say("g. summary with pass/fail counts and no secrets");
    say(`Settings accepted for Preview: ${SHARED_SETTINGS.join(", ")}`);
    if (adminUrl) {
      const t = describeTarget(adminUrl);
      say(`Target (masked): host ${t.host}, port ${t.port}, database ${t.database}`);
    }
    say("\n-WhatIf: nothing was connected to, created or changed.");
    return;
  }
  if (!adminUrl) throw new Error("STAGING_ADMIN_DATABASE_URL is not set");
  if (!skipVercel && (!token || !projectId)) throw new Error("Vercel needs a token and project id (or use -SkipVercel)");

  const admin = await connect(adminUrl, "ibvs-staging-setup");
  try {
    await runSetup({
      root,
      stateDir: path.join(root, ".local", "staging"),
      adminUrl,
      admin: admin.conn,
      openRole: async (url) => {
        const role = await connect(url, "ibvs-staging-verify");
        return { conn: role.conn, close: () => role.client.end() };
      },
      seed: ({ stagingUrl, credentialsFile, betterAuthSecret }) =>
        runChild("scripts/seed-staging.ts", { STAGING_DATABASE_URL: stagingUrl, STAGING_CREDENTIALS_FILE: credentialsFile, STAGING_BETTER_AUTH_SECRET: betterAuthSecret }),
      vercel: skipVercel ? undefined : new VercelClient(token, projectId, teamId),
      confirm: async (info: ConfirmInfo) => {
        if (flag("yes") && process.env.STAGING_CI === "1") return true;
        say(info.action === "reset" ? "\nRESET: this DROPS schema ibvs_staging (only) and rebuilds it. Production schema ibvs is not touched." : "\nFirst hosted write is next. Check the target:");
        say(`  Supabase project reference ends with: ${info.projectRefLast4 || "(not in the URL)"}`);
        say(`  Database host (masked): ${info.host}   database: ${info.database}`);
        if (info.vercelProject) say(`  Vercel project: ${info.vercelProject}   team: ${info.vercelTeam}`);
        const phrase = confirmationPhrase(info);
        const prompt = info.action === "reset" ? `Type exactly "${phrase}" to drop and rebuild ibvs_staging: ` : info.projectRefLast4 ? `Type the last 4 characters of the project reference (${phrase}) to continue: ` : "Type YES to continue: ";
        return confirmationMatches(await ask(prompt), info);
      },
      say,
      addSecret: (value) => secrets.push(value),
      flags,
    });
  } finally {
    await admin.client.end();
  }
}
process.on("SIGINT", () => {
  console.error("\nInterrupted. Nothing secret was printed. Re-run the same command: every step is resumable (see docs/ops/staging-isolation.md > Recovery).");
  process.exit(130);
});
// Postgres errors carry a detail, a hint and the PL/pgSQL position: they say which statement was refused (never the statement
// text itself, which could hold a password verifier, so only "line N at <kind>" is taken from `where`).
function diagnostics(error: unknown): string {
  const e = error as { detail?: unknown; hint?: unknown; where?: unknown; code?: unknown };
  const parts: string[] = [];
  if (typeof e?.code === "string") parts.push(`code ${e.code}`);
  if (typeof e?.detail === "string" && e.detail) parts.push(`detail: ${e.detail}`);
  if (typeof e?.hint === "string" && e.hint) parts.push(`hint: ${e.hint}`);
  if (typeof e?.where === "string") {
    const m = /line \d+ at [A-Za-z ]+/.exec(e.where);
    if (m) parts.push(`at: ${m[0].trim()}`);
  }
  return parts.length ? `\n  (${parts.join("; ")})` : "";
}
main().catch((error) => {
  console.error(redact(safeMessage(error, secrets) + diagnostics(error), secrets));
  process.exit(1);
});
