// Guided, re-runnable staging setup. Started by scripts/staging-setup.ps1 (which collects the secrets in memory);
// it can also be run directly with the same environment variables. Stops at the first failure.
//
// Environment (set by the PowerShell wrapper in the child's process only; never written anywhere):
//   STAGING_ADMIN_DATABASE_URL   administrative connection string
//   VERCEL_TOKEN, VERCEL_PROJECT_ID, VERCEL_TEAM_ID   (unless --skip-vercel)
// Options: --whatif --skip-vercel --allow-edit-production-scoped --preview-origin=<origin> --app-port=<port>
//          --set KEY=VALUE (repeatable; GPS/sign-in settings Preview should use)
import { spawn } from "node:child_process";

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, safeMessage } from "./staging-connect";
import {
  PRODUCTION_ROLE,
  STAGING_ROLE,
  STAGING_SCHEMA,
  adminSideChecks,
  buildPlan,
  describePlan,
  fingerprintProduction,
  generateSecret,
  renderReport,
  roleSideChecks,
  scramVerifier,
  stagingMigrate,
} from "./staging-lib";
import { createRestrictedFile } from "./seed-staging";
import {
  VercelClient,
  buildStagingUrl,
  describeTarget,
  normaliseEnvs,
  planVercelEnv,
  redact,
  sharedSettingsToCreate,
  validatePreviewOrigin,
  verifyNarrowed,
  type Desired,
} from "./staging-vercel";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const sets: Record<string, string> = {};
args.forEach((a, i) => {
  if (a === "--set" && args[i + 1]?.includes("=")) {
    const [k, ...v] = args[i + 1].split("=");
    sets[k] = v.join("=");
  }
});
const secrets: string[] = [];
const say = (line = "") => console.log(redact(line, secrets));
const step = (id: string, title: string) => say(`\n== ${id}. ${title}`);

function runChild(script: string, env: NodeJS.ProcessEnv) {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script], { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const forward = (chunk: Buffer) => process.stdout.write(redact(chunk.toString(), secrets));
    child.stdout.on("data", forward);
    child.stderr.on("data", forward);
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function main() {
  const whatif = flag("whatif");
  const skipVercel = flag("skip-vercel");
  const allowNarrow = flag("allow-edit-production-scoped");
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
  const origin = option("preview-origin");
  const plan = await buildPlan(root);

  step("0", whatif ? "Plan (-WhatIf: no hosted call will be made)" : "Plan");
  say("a. preflight: show masked target, confirm schema ibvs exists, detect first run or re-run");
  say("b. provision: db/staging/provision-staging.sql, then a generated password for ibvs_staging_app (SCRAM verifier only)");
  say("c. migrate: " + plan.length + " steps into ibvs_staging only, one transaction, production fingerprint before and after");
  for (const line of describePlan(plan)) say("     " + line);
  say("d. inspect: admin-side and role-side effective-privilege checks (catalog only; nothing attempted against ibvs)");
  say("e. seed: bounded synthetic data as ibvs_staging_app; credentials go to a restricted file under .local/staging/, never to the log");
  if (skipVercel) say("f. Vercel: skipped (-SkipVercel)");
  else {
    say("f. Vercel (Preview-only entries): DATABASE_URL (sensitive), DATABASE_SCHEMA, BETTER_AUTH_SECRET (sensitive), BETTER_AUTH_URL, DATABASE_POOL_MAX, IBVS_EVIDENCE_STORE=database, plus sign-in/GPS settings not already inherited");
    say(allowNarrow ? "   overlapping Production+Preview entries WILL be narrowed to remove Preview (target-only edit)" : "   overlapping Production+Preview entries are only reported; you are told the exact edit (default)");
  }
  say("g. summary with pass/fail counts and no secrets");
  if (adminUrl) {
    const t = describeTarget(adminUrl);
    say(`Target (masked): host ${t.host}, port ${t.port}, database ${t.database}`);
  }
  if (whatif) {
    say("\n-WhatIf: nothing was connected to, created or changed.");
    return;
  }
  if (!adminUrl) throw new Error("STAGING_ADMIN_DATABASE_URL is not set");
  if (!skipVercel) {
    if (!token || !projectId) throw new Error("Vercel needs a token and project id (or use -SkipVercel)");
    if (!origin) throw new Error("Provide -PreviewOrigin (the stable https origin Preview will be served from)");
    validatePreviewOrigin(origin);
  }
  const target = describeTarget(adminUrl);
  const results: { name: string; ok: boolean; detail: string }[] = [];
  const record = (name: string, ok: boolean, detail = "") => results.push({ name, ok, detail });

  // a. preflight ----------------------------------------------------------------------------------------------
  step("a", "Preflight");
  const admin = await connect(adminUrl, "ibvs-staging-setup");
  const ac = admin.conn;
  try {
    const [id] = (await ac.query("SELECT current_user u, current_database() d, version() v")).rows;
    say(`Connected: host ${target.host}, database ${id.d}, administrative role ${id.u}`);
    if ([STAGING_ROLE, PRODUCTION_ROLE].includes(id.u)) throw new Error(`Use the administrative role, not ${id.u}`);
    const ns = (await ac.query("SELECT nspname, pg_get_userbyid(nspowner) o FROM pg_namespace WHERE nspname IN ('ibvs','ibvs_staging')")).rows;
    if (!ns.some((r) => r.nspname === "ibvs")) throw new Error("Schema ibvs does not exist in this database; wrong project? Stopping.");
    const stg = ns.find((r) => r.nspname === "ibvs_staging");
    if (stg && stg.o !== id.u) throw new Error("Schema ibvs_staging exists but is owned by another role; stopping");
    const stray = (await ac.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present")).rows[0].present;
    if (stray) say("Note: a copy of the application schema exists in 'public' (public.schema_migrations). It is never used: the staging role's search_path resolves every application table to ibvs_staging first, and the inspection below verifies that. Consider removing the stray copy later.");
    say("Target schema for the app: DATABASE_SCHEMA=ibvs_staging (the only value this run configures).");
    say(stg ? "Mode: RE-RUN (ibvs_staging already exists; steps are idempotent)" : "Mode: FIRST RUN (ibvs_staging does not exist yet)");
    record("preflight", true, stg ? "re-run" : "first run");
    let vercel: VercelClient | undefined;
    let existing: ReturnType<typeof normaliseEnvs> = [];
    if (!skipVercel) {
      vercel = new VercelClient(token, projectId, teamId);
      existing = await vercel.list(); // read-only; fails fast on a bad token before anything is changed
      say(`Vercel: token accepted; ${existing.length} environment entries visible (names and targets only are used)`);
    }
    const productionBefore = await fingerprintProduction(ac);

    // b. provision -------------------------------------------------------------------------------------------
    step("b", "Provision schema ibvs_staging and role ibvs_staging_app");
    try {
      await ac.exec(await readFile(path.join(root, "db", "staging", "provision-staging.sql"), "utf8"));
    } catch (error) {
      await ac.exec("ROLLBACK").catch(() => {});
      throw error;
    }
    const password = generateSecret(32);
    secrets.push(password);
    // The server stores only the SCRAM verifier, so the plaintext never appears in a statement or server log.
    await ac.exec(`ALTER ROLE ${STAGING_ROLE} PASSWORD '${scramVerifier(password)}'`);
    say("Role created or confirmed; a new random password was set (kept in memory only).");
    record("provision", true);

    // c. migrate ---------------------------------------------------------------------------------------------
    step("c", "Migrate ibvs_staging (production fingerprint guarded)");
    const summary = await stagingMigrate(ac, plan, { log: (l) => say("  " + l) });
    await ac.exec(await readFile(path.join(root, "db", "staging", "seed-organizations.sql"), "utf8"));
    say(`Applied ${summary.applied.length}, already present ${summary.skipped.length}; spatial: ${summary.spatial}; objects ${JSON.stringify(summary.stagingObjects)}`);
    const productionAfter = await fingerprintProduction(ac);
    if (productionAfter.hash !== productionBefore.hash) throw new Error("Production fingerprint changed during setup; investigate immediately");
    say("Production schema fingerprint identical before and after.");
    record("migrate", true, `${summary.applied.length} applied`);

    // d. inspection ------------------------------------------------------------------------------------------
    step("d", "Effective-privilege inspection (admin side, then the role's own session)");
    const adminChecks = await adminSideChecks(ac);
    say(renderReport(adminChecks));
    record("admin-side inspection", !adminChecks.failed, JSON.stringify(adminChecks.counts()));
    if (adminChecks.failed) throw new Error("Admin-side isolation inspection failed; nothing was seeded or published");
    const stagingUrl = buildStagingUrl(adminUrl, password, option("app-port"));
    secrets.push(stagingUrl);
    const role = await connect(stagingUrl, "ibvs-staging-verify");
    try {
      const roleChecks = await roleSideChecks(role.conn);
      say(renderReport(roleChecks));
      record("role-side inspection", !roleChecks.failed, JSON.stringify(roleChecks.counts()));
      if (roleChecks.failed) throw new Error("Role-side isolation inspection failed; nothing was seeded or published");
    } finally {
      await role.client.end();
    }

    // e. seed --------------------------------------------------------------------------------------------------
    step("e", "Seed bounded synthetic data as ibvs_staging_app");
    const betterAuthSecret = generateSecret(48);
    secrets.push(betterAuthSecret);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
    const credentialsFile = path.join(root, ".local", "staging", `credentials-${stamp}.txt`);
    await createRestrictedFile(credentialsFile);
    const code = await runChild("scripts/seed-staging.ts", {
      STAGING_DATABASE_URL: stagingUrl,
      STAGING_CREDENTIALS_FILE: credentialsFile,
      // Enrols TOTP only when this very secret will also be given to the Preview deployment (step f).
      ...(skipVercel ? {} : { STAGING_BETTER_AUTH_SECRET: betterAuthSecret }),
    });
    if (code === 3) say("Already seeded earlier; nothing changed.");
    else if (code !== 0) throw new Error(`Seeding failed (exit ${code}); nothing was published`);
    record("seed", true, code === 3 ? "already seeded" : "seeded");

    // f. Vercel -------------------------------------------------------------------------------------------------
    if (vercel) {
      step("f", "Vercel Preview configuration (Preview-only entries)");
      const desired: Desired[] = [
        { key: "DATABASE_URL", value: stagingUrl, type: "sensitive" },
        { key: "DATABASE_SCHEMA", value: STAGING_SCHEMA, type: "plain" },
        { key: "BETTER_AUTH_SECRET", value: betterAuthSecret, type: "sensitive" },
        { key: "BETTER_AUTH_URL", value: origin!, type: "plain" },
        { key: "DATABASE_POOL_MAX", value: "2", type: "plain" },
        { key: "IBVS_EVIDENCE_STORE", value: "database", type: "plain" },
        ...sharedSettingsToCreate(existing, sets),
      ];
      // A re-run keeps the BETTER_AUTH_SECRET already in Vercel (its value cannot be read, and rotating it would
      // invalidate enrolled authenticators): only a missing entry is created.
      const hasOwnSecret = existing.some((e) => e.key === "BETTER_AUTH_SECRET" && e.target.length === 1 && e.target[0] === "preview");
      const toApply = desired.filter((d) => !(d.key === "BETTER_AUTH_SECRET" && hasOwnSecret));
      const vercelPlan = planVercelEnv(existing, toApply, { allowNarrow });
      for (const note of vercelPlan.notes) say("  note: " + note);
      for (const a of vercelPlan.actions) say(`  plan: ${a.op} ${"key" in a ? a.key : ""}${a.op === "narrow" ? ` ${a.from.join("+")} -> ${a.to.join("+")}` : ""}`);
      if (vercelPlan.blockers.length) {
        for (const b of vercelPlan.blockers) say("  BLOCKED: " + b);
        for (const m of vercelPlan.manualEdits) say("  DO THIS: " + m);
        record("vercel", false, `${vercelPlan.blockers.length} overlap(s) need your decision`);
        throw new Error("Vercel configuration not applied: resolve the items above, then re-run (database steps are idempotent)");
      }
      for (const a of vercelPlan.actions.filter((x) => x.op === "narrow")) {
        if (a.op !== "narrow") continue;
        await vercel.setTargets(a.id, a.to);
        const after = await vercel.list();
        if (!verifyNarrowed(after, a)) throw new Error(`Could not confirm the narrowed entry ${a.key}; check it in the dashboard before continuing`);
        say(`  narrowed ${a.key}: now ${a.to.join("+")} (value untouched, re-read confirmed)`);
      }
      for (const a of vercelPlan.actions) {
        const value = toApply.find((d) => d.key === (a as { key: string }).key)?.value;
        if (a.op === "create" && value !== undefined) {
          await vercel.create(a.key, value, a.type);
          say(`  created ${a.key} (Preview only, ${a.type})`);
        } else if (a.op === "update" && value !== undefined) {
          await vercel.setValue(a.id, value);
          say(`  updated ${a.key} (Preview only)`);
        }
      }
      const final = await vercel.list();
      for (const d of toApply) {
        const mine = final.find((e) => e.key === d.key && e.target.length === 1 && e.target[0] === "preview");
        if (!mine) throw new Error(`Entry ${d.key} could not be confirmed as Preview-only`);
      }
      for (const e of final.filter((x) => x.key === "IBVS_ALLOW_LOCAL_DB" && x.target.includes("preview"))) say(`  WARNING: ${e.key} is available to Preview; remove Preview from it`);
      say(`  Preview-only entries confirmed: ${toApply.map((d) => d.key).join(", ")}`);
      record("vercel", true, `${toApply.length} entries`);
    }

    // g. summary ------------------------------------------------------------------------------------------------
    step("g", "Summary (no secrets)");
    for (const r of results) say(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? "  " + r.detail : ""}`);
    say(`  ${results.filter((r) => r.ok).length} passed, ${results.filter((r) => !r.ok).length} failed`);
    say(`Credentials for the synthetic accounts: ${credentialsFile}`);
    say("Set the Preview alias/origin as BETTER_AUTH_URL's host in Vercel (Domains), then redeploy the Preview branch.");
  } finally {
    await admin.client.end();
  }
}
main().catch((error) => {
  console.error(redact(safeMessage(error, secrets), secrets));
  process.exit(1);
});
