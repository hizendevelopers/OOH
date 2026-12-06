// The staging setup as a function of injected dependencies, so the order of steps, resumability and the safety gates
// can be tested without any hosted service. scripts/staging-run.ts wires the real dependencies.
//
// Order (a Vercel problem is found before any database change, and the BETTER_AUTH_SECRET is stored in Vercel
// before the seed enrols authenticators with it):
//   a preflight (database reads, FULL Vercel plan, confirmation gate)  -> nothing is changed so far
//   b provision, c migrate, d inspect (database)
//   e Vercel Preview entries (secret and role password come from the protected local state)
//   f seed (TOTP is enrolled with the secret that Preview now holds)
//   g summary
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  PRODUCTION_ROLE,
  STAGING_ROLE,
  STAGING_SCHEMA,
  adminSideChecks,
  buildPlan,
  describePlan,
  fingerprintProduction,
  generateSecret,
  parseAllowEntries,
  renderReport,
  roleSideChecks,
  scramVerifier,
  stagingMigrate,
  type Conn,
} from "./staging-lib";
import { StateCorruptError, ensureState, loadState, saveState, type SecretState } from "./staging-state";
import { buildStagingUrl, describeTarget, planVercelEnv, sharedSettingsPlan, validatePreviewOrigin, verifyNarrowed, type Desired, type VercelLike } from "./staging-vercel";

export type SetupFlags = {
  whatif: boolean;
  skipVercel: boolean;
  allowNarrow: boolean;
  allowDifferentGps: boolean;
  acceptSecretRotation: boolean;
  // Extra schema.name relations the whole-database sweep may treat as harmless (reviewed by the owner).
  allowRelations?: string[];
  rotateRolePassword: boolean;
  resetStagingSchema: boolean;
  appPort?: string;
  previewOrigin?: string;
  settings: Record<string, string>;
};
export type ConfirmInfo = { action: "first-write" | "reset"; projectRefLast4: string; host: string; database: string; vercelProject?: string; vercelTeam?: string };
export interface SetupDeps {
  root: string;
  stateDir: string;
  adminUrl: string;
  admin: Conn;
  // Opens the staging role's own session (SET ROLE in the PGlite tests, a real login otherwise).
  openRole(stagingUrl: string): Promise<{ conn: Conn; close(): Promise<void> }>;
  roleEmulated?: boolean;
  // Runs the seed child; returns its exit code (0 seeded, 3 already seeded, 4 partial, other failure).
  seed(input: { stagingUrl: string; credentialsFile: string; betterAuthSecret: string }): Promise<number>;
  vercel?: VercelLike;
  confirm(info: ConfirmInfo): Promise<boolean>;
  say(line?: string): void;
  addSecret(value: string): void;
  flags: SetupFlags;
}
export type StepResult = { name: string; ok: boolean; detail: string };

export function projectRefFromUrl(adminUrl: string) {
  const u = new URL(adminUrl);
  const user = decodeURIComponent(u.username);
  const fromUser = user.includes(".") ? user.slice(user.indexOf(".") + 1) : "";
  const fromHost = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(u.hostname)?.[1] ?? "";
  return fromUser || fromHost;
}
// The owner types the last four characters of the project reference, or YES when the URL carries no reference.
// The reset needs a different phrase, so a habitual answer to the first prompt cannot drop the schema: "RESET <last4>"
// (or just RESET when the URL carries no project reference).
export function confirmationPhrase(info: Pick<ConfirmInfo, "projectRefLast4" | "action">) {
  if (info.action === "reset") return info.projectRefLast4 ? `RESET ${info.projectRefLast4}` : "RESET";
  return info.projectRefLast4 ? info.projectRefLast4 : "YES";
}
export function confirmationMatches(answer: string, info: Pick<ConfirmInfo, "projectRefLast4"> & { action?: ConfirmInfo["action"] }) {
  return answer.trim() === confirmationPhrase({ projectRefLast4: info.projectRefLast4, action: info.action ?? "first-write" });
}
// Things that depend on the BETTER_AUTH_SECRET which the lost local state used to hold.
async function secretDependents(ac: Conn, vercelEnvs: { key: string; target: string[] }[]) {
  const reasons: string[] = [];
  if (vercelEnvs.some((e) => e.key === "BETTER_AUTH_SECRET" && e.target.length === 1 && e.target[0] === "preview")) reasons.push("Vercel already has a Preview-only BETTER_AUTH_SECRET whose value cannot be read back");
  const has = async (rel: string) => (await ac.query("SELECT to_regclass($1) IS NOT NULL AS present", [rel])).rows[0].present as boolean;
  if ((await has(`${STAGING_SCHEMA}.schema_migrations`)) && (await ac.query(`SELECT 1 FROM ${STAGING_SCHEMA}.schema_migrations WHERE name='seed:synthetic-v1'`)).rows.length) reasons.push("the staging schema was seeded earlier");
  if ((await has(`${STAGING_SCHEMA}."twoFactor"`)) && Number((await ac.query(`SELECT count(*)::int n FROM ${STAGING_SCHEMA}."twoFactor"`)).rows[0].n) > 0) reasons.push("administrator TOTP is enrolled in the staging schema");
  return reasons;
}
export function transportWarnings(adminUrl: string) {
  const host = new URL(adminUrl).hostname;
  return /^db\.[a-z0-9]+\.supabase\.co$/.test(host)
    ? ["The direct host db.<ref>.supabase.co is IPv6-only; Vercel Preview needs the SESSION POOLER host (aws-...pooler.supabase.com, port 5432) for DATABASE_URL. Use the pooler connection string as the administrative URL as well."]
    : [];
}

export async function runSetup(deps: SetupDeps): Promise<StepResult[]> {
  const { say, flags, admin: ac } = deps;
  parseAllowEntries(flags.allowRelations ?? []); // throws on a malformed -AllowReadableRelations entry before anything runs
  const results: StepResult[] = [];
  const record = (name: string, ok: boolean, detail = "") => results.push({ name, ok, detail });
  const step = (id: string, title: string) => say(`\n== ${id}. ${title}`);
  const target = describeTarget(deps.adminUrl);
  const vercel = flags.skipVercel ? undefined : deps.vercel;
  if (!flags.skipVercel && !vercel) throw new Error("Vercel is enabled but no Vercel client was supplied");
  if (!flags.skipVercel) {
    if (!flags.previewOrigin) throw new Error("Provide -PreviewOrigin (the stable https origin Preview will be served from)");
    validatePreviewOrigin(flags.previewOrigin);
  }
  for (const warning of transportWarnings(deps.adminUrl)) say("WARNING: " + warning);

  // a. preflight ----------------------------------------------------------------------------------------------
  step("a", "Preflight (reads only)");
  const [id] = (await ac.query("SELECT current_user u, current_database() d")).rows;
  say(`Connected: host ${target.host}, database ${id.d}, administrative role ${id.u}`);
  if ([STAGING_ROLE, PRODUCTION_ROLE].includes(id.u)) throw new Error(`Use the administrative role, not ${id.u}`);
  const ns = (await ac.query("SELECT nspname, pg_get_userbyid(nspowner) o FROM pg_namespace WHERE nspname IN ('ibvs','ibvs_staging')")).rows;
  if (!ns.some((r) => r.nspname === "ibvs")) throw new Error("Schema ibvs does not exist in this database; wrong project? Stopping.");
  const stg = ns.find((r) => r.nspname === "ibvs_staging");
  if (stg && stg.o !== id.u) throw new Error("Schema ibvs_staging exists but is owned by another role; stopping");
  const roleExisted = (await ac.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [STAGING_ROLE])).rows.length > 0;
  if ((await ac.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present")).rows[0].present)
    say("Note: a copy of the application schema exists in 'public' (public.schema_migrations). It is never used: the staging role's search_path resolves every application table to ibvs_staging first, and the inspection verifies that.");
  say(stg ? "Mode: RE-RUN (ibvs_staging already exists; steps are idempotent)" : "Mode: FIRST RUN (ibvs_staging does not exist yet)");
  record("preflight", true, stg ? "re-run" : "first run");

  // Full Vercel plan BEFORE any database change.
  let vercelNames: { project: string; team: string } | undefined;
  let vercelEnvs: Awaited<ReturnType<VercelLike["list"]>> = [];
  if (vercel) {
    vercelNames = await vercel.names();
    const existing = await vercel.list();
    vercelEnvs = existing;
    say(`Vercel: token accepted for project "${vercelNames.project}" (team ${vercelNames.team}); ${existing.length} entries visible (names and targets only are used)`);
    const { desired, blockers, manual } = vercelDesired(existing, deps, "placeholder");
    const plan = planVercelEnv(existing, desired, { allowNarrow: flags.allowNarrow });
    blockers.push(...plan.blockers);
    for (const note of plan.notes) say("  note: " + note);
    for (const a of plan.actions) say(`  plan: ${a.op} ${"key" in a ? a.key : ""}${a.op === "narrow" ? ` ${a.from.join("+")} -> ${a.to.join("+")}` : ""}`);
    if (blockers.length) {
      for (const b of blockers) say("  BLOCKED: " + b);
      for (const m of [...manual, ...plan.manualEdits]) say("  DO THIS: " + m);
      record("vercel plan", false, `${blockers.length} blocker(s)`);
      throw new Error("Vercel plan has blockers; NOTHING in the database was changed. Resolve the items above, then re-run.");
    }
    record("vercel plan", true, `${plan.actions.length} action(s)`);
  }
  // Lost or corrupt local state: never silently create a new secret.
  const stored = await loadState(deps.stateDir); // throws StateCorruptError (no content) when the file is present but invalid
  if (!stored && !flags.resetStagingSchema) {
    const reasons = await secretDependents(ac, vercelEnvs);
    if (reasons.length && !flags.acceptSecretRotation) {
      for (const r of reasons) say("  STOP: " + r);
      throw new Error("The local secret state (.local/staging/secret-state) is missing, but a new BETTER_AUTH_SECRET would replace one that is in use. Enrolled administrator TOTP would stop working. Restore the file, or re-run with -AcceptSecretRotation (or -ResetStagingSchema to rebuild the staging schema and its accounts). Nothing was changed.");
    }
    if (reasons.length) say("WARNING: -AcceptSecretRotation: a new BETTER_AUTH_SECRET will be created and stored in Vercel; enrolled administrator TOTP stops working.");
  }
  if (flags.whatif) {
    say("\n-WhatIf: nothing was changed.");
    return results;
  }

  // Confirmation gate before the first hosted write.
  const ref = projectRefFromUrl(deps.adminUrl);
  const info: ConfirmInfo = { action: "first-write", projectRefLast4: ref.slice(-4), host: target.host, database: id.d, vercelProject: vercelNames?.project, vercelTeam: vercelNames?.team };
  if (!(await deps.confirm(info))) throw new Error("Not confirmed; nothing was changed");

  const productionBefore = await fingerprintProduction(ac);

  // Optional: drop and rebuild only ibvs_staging (recovery from a partial seed).
  if (flags.resetStagingSchema && stg) {
    if (!/^ibvs_staging$/.test(STAGING_SCHEMA as string)) throw new Error("Refusing to reset any schema other than ibvs_staging");
    if (!(await deps.confirm({ ...info, action: "reset" }))) throw new Error("Reset not confirmed; nothing was changed");
    await ac.exec(`DROP SCHEMA ${STAGING_SCHEMA} CASCADE`);
    say("Dropped schema ibvs_staging (only); it is rebuilt below. Credentials of the earlier partial run are obsolete.");
  }

  // b. provision -------------------------------------------------------------------------------------------
  step("b", "Provision schema ibvs_staging and role ibvs_staging_app");
  try {
    await ac.exec(await readFile(path.join(deps.root, "db", "staging", "provision-staging.sql"), "utf8"));
  } catch (error) {
    await ac.exec("ROLLBACK").catch(() => {});
    throw error;
  }
  const { state } = await ensureState(deps.stateDir);
  deps.addSecret(state.betterAuthSecret);
  // The role password changes only when the Vercel update is part of this run, or on explicit request.
  let rotate = flags.rotateRolePassword;
  if (roleExisted && !state.rolePassword && !rotate) {
    if (flags.skipVercel) throw new Error("The role already exists but no local password record was found, and -SkipVercel would leave Preview with a stale password. Re-run without -SkipVercel (the new password is stored in Vercel in the same run), or pass -RotateRolePassword to rotate deliberately.");
    rotate = true;
  }
  let password = state.rolePassword;
  if (!password || rotate) {
    password = generateSecret(32);
    if (rotate && flags.skipVercel) say("WARNING: the role password is rotated and Vercel is skipped: the Preview DATABASE_URL is now stale until you re-run without -SkipVercel.");
  }
  deps.addSecret(password);
  const next: SecretState = { ...state, rolePassword: password };
  await saveState(deps.stateDir, next); // stored before it is used, so no later failure can lose it
  // The server stores only the SCRAM verifier. Setting the stored value again is not a rotation.
  await ac.exec(`ALTER ROLE ${STAGING_ROLE} PASSWORD '${scramVerifier(password)}'`);
  say(rotate || !state.rolePassword ? "Role created or confirmed; a new random password was set and stored in the protected local state." : "Role confirmed; the stored password was re-applied (unchanged).");
  record("provision", true);

  // c. migrate ---------------------------------------------------------------------------------------------
  step("c", "Migrate ibvs_staging (production fingerprint guarded)");
  const plan = await buildPlan(deps.root);
  for (const line of describePlan(plan)) say("     " + line);
  const summary = await stagingMigrate(ac, plan, { log: (l) => say("  " + l) });
  await ac.exec(await readFile(path.join(deps.root, "db", "staging", "seed-organizations.sql"), "utf8"));
  say(`Applied ${summary.applied.length}, already present ${summary.skipped.length}; spatial: ${summary.spatial}; objects ${JSON.stringify(summary.stagingObjects)}`);
  if ((await fingerprintProduction(ac)).hash !== productionBefore.hash) throw new Error("Production fingerprint changed during setup; investigate immediately");
  say("Production schema fingerprint identical before and after.");
  record("migrate", true, `${summary.applied.length} applied`);

  // d. inspection ------------------------------------------------------------------------------------------
  step("d", "Effective-privilege inspection (admin side, then the role's own session)");
  const adminChecks = await adminSideChecks(ac, { allowRelations: flags.allowRelations });
  say(renderReport(adminChecks));
  record("admin-side inspection", !adminChecks.failed, JSON.stringify(adminChecks.counts()));
  if (adminChecks.failed) throw new Error("Admin-side isolation inspection failed; nothing was seeded or published");
  const stagingUrl = buildStagingUrl(deps.adminUrl, password, flags.appPort);
  deps.addSecret(stagingUrl);
  const role = await deps.openRole(stagingUrl);
  try {
    const roleChecks = await roleSideChecks(role.conn, { emulated: deps.roleEmulated, allowRelations: flags.allowRelations });
    say(renderReport(roleChecks));
    record("role-side inspection", !roleChecks.failed, JSON.stringify(roleChecks.counts()));
    if (roleChecks.failed) throw new Error("Role-side isolation inspection failed; nothing was seeded or published");
  } finally {
    await role.close();
  }

  // e. Vercel -------------------------------------------------------------------------------------------------
  if (vercel) {
    step("e", "Vercel Preview configuration (Preview-only entries)");
    const fresh = await vercel.list();
    const { desired, blockers, manual } = vercelDesired(fresh, deps, password, stagingUrl, next.betterAuthSecret);
    const vercelPlan = planVercelEnv(fresh, desired, { allowNarrow: flags.allowNarrow });
    blockers.push(...vercelPlan.blockers);
    if (blockers.length) {
      for (const b of blockers) say("  BLOCKED: " + b);
      for (const m of [...manual, ...vercelPlan.manualEdits]) say("  DO THIS: " + m);
      record("vercel", false, `${blockers.length} blocker(s) appeared since the preflight`);
      throw new Error("Vercel configuration not applied: resolve the items above, then re-run (database steps are idempotent; the stored secret and password are reused)");
    }
    for (const a of vercelPlan.actions) {
      if (a.op !== "narrow") continue;
      const current = (await vercel.list()).find((e) => e.id === a.id);
      if (!current || current.target.join() !== a.from.join()) throw new Error(`${a.key} changed in Vercel since it was planned; re-run`);
      await vercel.setTargets(a.id, a.to);
      if (!verifyNarrowed(await vercel.list(), a)) throw new Error(`Could not confirm the narrowed entry ${a.key}; check it in the dashboard before continuing`);
      say(`  narrowed ${a.key}: now ${a.to.join("+")} (value untouched, re-read confirmed)`);
    }
    for (const d of desired) say(`  ${await vercel.upsertPreview(d.key, d.value, d.type)} ${d.key} (Preview only, ${d.type})`);
    const final = await vercel.list();
    for (const d of desired) {
      const mine = final.find((e) => e.key === d.key && e.target.length === 1 && e.target[0] === "preview");
      if (!mine) throw new Error(`Entry ${d.key} could not be confirmed as Preview-only`);
      if (d.type === "sensitive" && mine.type !== "sensitive") throw new Error(`Entry ${d.key} is not of type sensitive`);
    }
    say(`  Preview-only entries confirmed: ${desired.map((d) => d.key).join(", ")}`);
    record("vercel", true, `${desired.length} entries`);
  } else say("\n== e. Vercel: skipped (-SkipVercel); Preview keeps whatever it already had");

  // f. seed ---------------------------------------------------------------------------------------------------
  step("f", "Seed bounded synthetic data as ibvs_staging_app");
  const credentialsFile = path.join(deps.stateDir, "credentials.txt");
  const code = await deps.seed({ stagingUrl, credentialsFile, betterAuthSecret: next.betterAuthSecret });
  if (code === 3) say("Already seeded earlier; nothing changed.");
  else if (code === 4 && (await seedLooksComplete(ac))) {
    // The seed finished earlier but the marker write was interrupted: the account and TOTP counts prove completion.
    await ac.exec(`INSERT INTO ${STAGING_SCHEMA}.schema_migrations(name) VALUES('seed:synthetic-v1') ON CONFLICT DO NOTHING`);
    say("The earlier seed had finished (account counts verified); the completion marker was recorded now.");
  } else if (code === 4) {
    record("seed", false, "partially seeded earlier");
    throw new Error("The staging schema holds a partial seed from an earlier run. Nothing was changed. Re-run with -ResetStagingSchema to rebuild ONLY ibvs_staging (see docs/ops/staging-isolation.md > Recovery).");
  } else if (code !== 0) throw new Error(`Seeding failed (exit ${code}). Accounts created so far are in the credentials file; re-run with -ResetStagingSchema to start the staging schema again.`);
  else await ac.exec(`INSERT INTO ${STAGING_SCHEMA}.schema_migrations(name) VALUES('seed:synthetic-v1') ON CONFLICT DO NOTHING`);
  record("seed", true, code === 3 ? "already seeded" : "seeded");

  // g. summary ------------------------------------------------------------------------------------------------
  step("g", "Summary (no secrets)");
  for (const r of results) say(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? "  " + r.detail : ""}`);
  say(`  ${results.filter((r) => r.ok).length} passed, ${results.filter((r) => !r.ok).length} failed`);
  say(`Credentials for the synthetic accounts: ${credentialsFile}`);
  say("Point the stable Preview alias at the Preview branch (Vercel > Domains), then redeploy that branch.");
  return results;
}

// A finished seed leaves exactly the seven synthetic accounts, TOTP for the three administrators, sites and assignments.
export async function seedLooksComplete(ac: Conn) {
  try {
    const q = async (sql: string) => Number((await ac.query(sql)).rows[0].n);
    return (
      (await q(`SELECT count(*)::int n FROM ${STAGING_SCHEMA}."user" WHERE email LIKE '%@staging.ibvs.invalid'`)) === 7 &&
      (await q(`SELECT count(*)::int n FROM ${STAGING_SCHEMA}."twoFactor"`)) >= 3 &&
      (await q(`SELECT count(*)::int n FROM ${STAGING_SCHEMA}.billboard_faces`)) > 0 &&
      (await q(`SELECT count(*)::int n FROM ${STAGING_SCHEMA}.assignments`)) > 0
    );
  } catch {
    return false;
  }
}

// The Preview-only entries this run wants, plus blockers found by the GPS/sign-in handling.
function vercelDesired(existing: Awaited<ReturnType<VercelLike["list"]>>, deps: SetupDeps, password: string, stagingUrl?: string, secret?: string) {
  const { flags } = deps;
  const shared = sharedSettingsPlan(existing, flags.settings, { allowDifferent: flags.allowDifferentGps });
  for (const w of shared.warnings) deps.say("  WARNING: " + w);
  const desired: Desired[] = [
    { key: "DATABASE_URL", value: stagingUrl ?? "placeholder", type: "sensitive" },
    { key: "DATABASE_SCHEMA", value: STAGING_SCHEMA, type: "plain" },
    { key: "BETTER_AUTH_SECRET", value: secret ?? "placeholder", type: "sensitive" },
    { key: "BETTER_AUTH_URL", value: flags.previewOrigin!, type: "plain" },
    { key: "DATABASE_POOL_MAX", value: "2", type: "plain" },
    { key: "IBVS_EVIDENCE_STORE", value: "database", type: "plain" },
    ...shared.desired,
  ];
  return { desired, blockers: [...shared.blockers], manual: [] as string[] };
}

export { loadState, StateCorruptError };
