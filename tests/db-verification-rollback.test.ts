import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import { testDirectory } from "../scripts/test-directory";
import {
  Browser, Client, MINUTE, NEW_TABLES, ROOT, appSearchPath, applyHostedScript, buildAt018, dataFingerprint, history, makeClock, migrationFiles,
  runVerifyScript,
} from "./db-verification-harness";

// Application back-out and object rollback for migrations 020/021, on local PGlite, as the restricted ibvs_app role.
//   1. The deployed application (main @ 51e6076, its real route handlers and its real scripts/verify-migrations.ts,
//      extracted from git) against the migrated schema, using sessions the release candidate created.
//   2. The documented "retire" rollback (docs/ops/db-020-021-recovery.md, the SQL block is read from that file).
//   3. Rolling forward again, then the documented hard drop, then forward once more.
// Skipped where commit 51e6076 is not in the checkout (shallow clone).
const DEPLOYED = "51e6076";
const available = (() => {
  try {
    execFileSync("git", ["cat-file", "-e", `${DEPLOYED}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));

const { getDb, closeDb } = await import("../apps/web/src/server/db");
const { createAuth } = await import("../apps/web/src/server/auth");
const { provision } = await import("../apps/web/src/server/provision");
const candidateStepUp = await import("../apps/web/src/app/api/security/step-up/route");
const candidateApi = await import("../apps/web/src/app/api/[...path]/route");

const org = "r-org";
const password = randomBytes(24).toString("base64url");
const clock = makeClock();
const pgHandle = () => (globalThis as unknown as { ibvsPglite: PGlite }).ibvsPglite;
const RECOVERY = path.join(ROOT, "docs", "ops", "db-020-021-recovery.md");

async function documentedSql(tag: string) {
  const text = await readFile(RECOVERY, "utf8");
  const match = new RegExp(`<!-- sql:${tag} -->\\s*\`\`\`sql\\n([\\s\\S]*?)\\n\`\`\``).exec(text);
  if (!match) throw new Error(`No sql:${tag} block in docs/ops/db-020-021-recovery.md`);
  return match[1];
}

// The deployed commit's server code, with its "@/" and "@ibvs/domain" imports pointed at its own extracted files.
async function extractDeployed() {
  const base = await testDirectory("dbv-deployed-");
  const tarball = execFileSync("git", ["archive", "--format=tar", DEPLOYED, "apps/web/src", "packages/domain", "scripts/verify-migrations.ts"], { maxBuffer: 512 * 1024 * 1024 });
  const untar = spawnSync("tar", ["-x", "-f", "-"], { cwd: base, input: tarball });
  if (untar.status !== 0) throw new Error(`tar failed: ${untar.stderr?.toString()}`);
  const src = path.join(base, "apps", "web", "src");
  const domain = path.join(base, "packages", "domain", "src", "index");
  const walk = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await walk(full)));
      else if (/\.tsx?$/.test(entry.name)) out.push(full);
    }
    return out;
  };
  const rel = (from: string, to: string) => {
    const r = path.relative(path.dirname(from), to).split(path.sep).join("/");
    return r.startsWith(".") ? r : `./${r}`;
  };
  for (const file of await walk(src)) {
    const original = await readFile(file, "utf8");
    const rewritten = original
      .replace(/(["'])@\/([^"']*)\1/g, (_m, q: string, rest: string) => `${q}${rel(file, path.join(src, rest))}${q}`)
      .replace(/(["'])@ibvs\/domain\1/g, (_m, q: string) => `${q}${rel(file, domain)}${q}`);
    if (rewritten !== original) await writeFile(file, rewritten);
  }
  const url = (...parts: string[]) => pathToFileURL(path.join(base, ...parts)).href;
  return {
    base,
    route: await import(/* @vite-ignore */ url("apps", "web", "src", "app", "api", "[...path]", "route.ts")),
    auth: await import(/* @vite-ignore */ url("apps", "web", "src", "server", "auth.ts")),
    verify: { script: path.join(base, "scripts", "verify-migrations.ts"), dbModule: path.join(src, "server", "db.ts") },
  };
}

let candidate: Client;
let old: Client;
let A: Browser; // administrator session that stepped up (candidate era)
let B: Browser; // administrator session that used a backup code
let W: Browser;
let oldVerify: { script: string; dbModule: string };
let workerId = "";
const faceIds: string[] = [];
let nextFace = 0;
const assign = (c: Client, b: Browser) => c.post(b, "assignments", { faceIds: [faceIds[nextFace++]], workerId, dueDate: "2027-02-01" });
const count = async (table: string, schema = "ibvs") => Number((await pgHandle().query<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}.${table}`)).rows[0].n);
async function owner<T>(fn: () => Promise<T>): Promise<T> {
  await pgHandle().exec("RESET ROLE");
  try {
    return await fn();
  } finally {
    // A failed script leaves the editor transaction open and aborted; the editor user would run ROLLBACK.
    await pgHandle().exec("ROLLBACK").catch(() => undefined);
    await pgHandle().exec(`SET search_path TO ${appSearchPath("ibvs")}`);
    await pgHandle().exec("SET ROLE ibvs_app");
  }
}
const runOwnerSql = (sql: string) => owner(() => pgHandle().exec(sql));
const everythingButStepUp = () => owner(() => dataFingerprint(pgHandle(), "ibvs", NEW_TABLES));
const tablesGone = async () =>
  (await pgHandle().query<{ a: string | null; b: string | null; c: string | null }>(
    "SELECT to_regclass('ibvs.mfa_step_ups')::text AS a, to_regclass('ibvs.mfa_step_up_attempts')::text AS b, to_regclass('ibvs.assignments_org_list')::text AS c",
  )).rows[0];

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_MIGRATION_URL;
  const dir = await testDirectory("dbv-rollback-");
  await buildAt018(dir, false);
  process.env.IBVS_LOCAL_DB = dir;
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  process.env.IBVS_REQUIRE_SIGN_IN = "true";
  const db = await getDb();
  await db.query(`SET search_path TO ${appSearchPath("ibvs")}`);
  await db.query("INSERT INTO organizations(id,name) VALUES($1,$1)", [org]);
  await provision({ name: "R Admin", email: "r-admin@qa.invalid", password, role: "admin", organizationId: org });
  workerId = (await provision({ name: "R Worker", email: "r-worker@qa.invalid", password, role: "worker", organizationId: org })).id;
  await db.query("INSERT INTO billboard_structures(id,organization_id,code,city,zone) VALUES('r-st',$1,'R-ST','Baghdad','Z')", [org]);
  for (let i = 0; i < 40; i++) {
    const id = crypto.randomUUID();
    await db.query("INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) VALUES($1,$2,'r-st',$3,'N','R face',false)", [id, org, `RF-${i}`]);
    faceIds.push(id);
  }
  candidate = new Client({ auth: (await createAuth()) as unknown as never, stepUpRoute: candidateStepUp, apiRoute: candidateApi, request }, password);
  await candidate.enroll("r-admin@qa.invalid");
  await pgHandle().exec("SET ROLE ibvs_app");
  clock.start();
  clock.advance(2000);
  // Sessions that exist BEFORE the script, then the script, then candidate-era step-ups (rows in both new tables).
  A = await candidate.signIn("r-admin@qa.invalid");
  B = await candidate.signIn("r-admin@qa.invalid");
  W = await candidate.signIn("r-worker@qa.invalid");
  await owner(() => applyHostedScript(pgHandle()));
  clock.advance(16 * MINUTE);
  expect((await candidate.stepUp(A, { code: await candidate.totp() })).status).toBe(200);
  clock.advance(MINUTE + 1000);
  expect((await candidate.stepUp(B, { method: "backup_code", code: candidate.backupCodes[0] })).status).toBe(200);
  clock.advance(MINUTE + 1000);
  expect((await candidate.stepUp(A, { code: await candidate.wrongTotp() })).status).toBe(422);
  if (available) {
    const deployed = await extractDeployed();
    old = new Client({ auth: await deployed.auth.createAuth(), stepUpRoute: { POST: async () => Response.json({ error: "Not Found" }, { status: 404 }) }, apiRoute: deployed.route, request }, password);
    old.secret = candidate.secret;
    old.backupCodes = candidate.backupCodes;
    oldVerify = deployed.verify;
  }
}, 600_000);

afterAll(async () => {
  clock.stop();
  await pgHandle()?.exec("RESET ROLE").catch(() => undefined);
  await closeDb();
});

describe.skipIf(!available)("1. back out the application only: deployed app (51e6076) on the migrated schema, tables untouched", () => {
  let mfaBefore: Record<string, string>;
  it("candidate-era state: 2 successful step-ups and 3 attempts are recorded, and the audit log has the matching rows", async () => {
    expect(await count("mfa_step_ups")).toBe(2);
    expect(await count("mfa_step_up_attempts")).toBe(3);
    const audit = (await pgHandle().query<{ outcome: string }>("SELECT detail->>'outcome' AS outcome FROM ibvs.audit_events WHERE action = 'mfa.step_up' ORDER BY outcome")).rows.map((r) => r.outcome);
    expect(audit).toEqual(["failure", "success", "success"]);
    mfaBefore = await owner(async () => {
      const all = await dataFingerprint(pgHandle(), "ibvs");
      return Object.fromEntries(NEW_TABLES.map((t) => [t, all[t]]));
    });
  });

  it("the old application's health is 200 and its administrator page reports its 18 migrations complete", async () => {
    expect(await old.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    expect(await old.get(A, "admin/health")).toMatchObject({ status: 200, body: { complete: true, requiredCount: 18, appliedCount: 18, latest: "018_site_name_translations.sql" } });
  });

  it("sessions made before the script and by the candidate (including stepped-up ones) can read in the old application", async () => {
    for (const browser of [A, B]) expect(await old.get(browser, "me")).toMatchObject({ status: 200, body: { role: "admin", mfa: { enrolled: true } } });
    expect(await old.get(W, "me")).toMatchObject({ status: 200, body: { role: "worker" } });
    expect((await old.get(A, "inventory")).status).toBe(200);
  });

  it("the old application measures the 15-minute window from sign-in only: a step-up the candidate recorded does not extend it, there is no step-up route and no hint, and a fresh sign-in works", async () => {
    // A and B signed in 18+ minutes ago and only stepped up. The old code has never heard of step-up, so it refuses, as it did before 020.
    for (const browser of [A, B]) {
      const refused = await assign(old, browser);
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: "MFA_REAUTH_REQUIRED" });
      expect(refused.body).not.toHaveProperty("action");
    }
    expect((await old.stepUp(A, { code: await old.totp() })).status).toBe(404);
    expect((await old.get(A, "me")).status).toBe(200);
    const fresh = await old.signIn("r-admin@qa.invalid");
    expect((await assign(old, fresh)).status).toBe(201);
    clock.advance(16 * MINUTE);
    expect((await assign(old, fresh)).status).toBe(403);
  });

  it("the old application leaves both new tables byte-identical", async () => {
    const after = await owner(async () => {
      const all = await dataFingerprint(pgHandle(), "ibvs");
      return Object.fromEntries(NEW_TABLES.map((t) => [t, all[t]]));
    });
    expect(after).toEqual(mfaBefore);
  });

  it("the old application's own db:verify (its real script) reports exactly the two extra rows as 'unexpected' and exits 1", async () => {
    const run = await runVerifyScript(oldVerify);
    expect(run).toMatchObject({ exitCode: 1, crash: null });
    expect(run.stderr.split("\n")).toEqual(["Migration verification failed:", "  - unexpected: 020_mfa_step_up.sql", "  - unexpected: 021_assignment_list_index.sql"]);
  });
});

describe.skipIf(!available)("2. documented rollback 6a (retire): the old application works afterwards and no history is lost", () => {
  let beforeOthers: Record<string, string>;
  let beforeStepUp: Record<string, string>;
  let auditSuccesses = 0;

  it("the retire block runs in one transaction and refuses a second run without changing anything", async () => {
    beforeOthers = await everythingButStepUp();
    beforeStepUp = await owner(async () => {
      const all = await dataFingerprint(pgHandle(), "ibvs");
      return Object.fromEntries(NEW_TABLES.map((t) => [t, all[t]]));
    });
    auditSuccesses = (await pgHandle().query<{ n: number }>("SELECT count(*)::int AS n FROM ibvs.audit_events WHERE action = 'mfa.step_up' AND detail->>'outcome' = 'success'")).rows[0].n;
    expect(auditSuccesses).toBe(await count("mfa_step_ups"));
    const sql = await documentedSql("retire");
    await runOwnerSql(sql);
    expect(await tablesGone()).toEqual({ a: null, b: null, c: null });
    await expect(runOwnerSql(sql)).rejects.toThrow(/020 is not recorded/);
    await owner(() => pgHandle().exec("ROLLBACK"));
  });

  it("history is 001-018 again; every other table, the audit log included, is byte-identical", async () => {
    expect((await history(pgHandle())).map((r) => r.name)).toEqual((await migrationFiles()).filter((f) => f <= "018_site_name_translations.sql"));
    expect(await everythingButStepUp()).toEqual(beforeOthers);
    expect(await count("audit_events")).toBeGreaterThan(0);
  });

  it("the step-up rows are retained with their append-only triggers, out of the application's reach", async () => {
    const retained = await owner(async () => {
      const all = await dataFingerprint(pgHandle(), "ibvs_retired");
      await expect(pgHandle().exec("UPDATE ibvs_retired.mfa_step_ups SET method = 'totp'")).rejects.toThrow(/Immutable/);
      await expect(pgHandle().exec("DELETE FROM ibvs_retired.mfa_step_up_attempts")).rejects.toThrow(/Immutable/);
      return all;
    });
    expect(retained).toEqual(beforeStepUp);
    await expect(pgHandle().query("SELECT * FROM ibvs_retired.mfa_step_ups")).rejects.toMatchObject({ code: "42501" });
    await expect(pgHandle().query("SELECT * FROM ibvs.mfa_step_ups")).rejects.toMatchObject({ code: "42P01" });
  });

  it("the old application is fully healthy, and its db:verify passes with 18 recorded", async () => {
    expect(await old.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    expect(await old.get(A, "admin/health")).toMatchObject({ body: { complete: true, appliedCount: 18 } });
    expect(await old.get(A, "me")).toMatchObject({ status: 200 });
    expect(await old.get(W, "me")).toMatchObject({ status: 200 });
    const fresh = await old.signIn("r-admin@qa.invalid");
    expect((await assign(old, fresh)).status).toBe(201);
    expect(await runVerifyScript(oldVerify)).toEqual({ exitCode: 0, crash: null, stderr: "", stdout: "Migrations verified: 18 recorded, none missing or out of order." });
  });

  it("the release candidate against the rolled-back database fails closed: health 503, window from sign-in, step-up unavailable", async () => {
    expect(await candidate.get(null, "health")).toEqual({ status: 503, body: { status: "unavailable" } });
    const fresh = await candidate.signIn("r-admin@qa.invalid");
    expect((await assign(candidate, fresh)).status).toBe(201);
    clock.advance(16 * MINUTE);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await assign(candidate, fresh)).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED" } });
      expect((await candidate.stepUp(fresh, { code: await candidate.totp() })).status).toBe(503);
    } finally {
      errors.mockRestore();
    }
    expect(await assign(candidate, fresh)).toMatchObject({ status: 403 });
  });

  it("rolling forward again: the whole script applies cleanly, empty tables are created, the candidate is healthy and steps up", async () => {
    await owner(() => applyHostedScript(pgHandle()));
    expect(await count("mfa_step_ups")).toBe(0);
    expect(await count("mfa_step_up_attempts")).toBe(0);
    expect(await owner(() => count("mfa_step_ups", "ibvs_retired"))).toBe(2);
    expect(await candidate.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    expect((await history(pgHandle())).map((r) => r.name).slice(-3)).toEqual(["018_site_name_translations.sql", "020_mfa_step_up.sql", "021_assignment_list_index.sql"]);
    clock.advance(MINUTE + 1000);
    const fresh = await candidate.signIn("r-admin@qa.invalid");
    clock.advance(16 * MINUTE);
    expect((await candidate.stepUp(fresh, { code: await candidate.totp() })).status).toBe(200);
    expect((await assign(candidate, fresh)).status).toBe(201);
    expect(await count("mfa_step_ups")).toBe(1);
  });
});

describe.skipIf(!available)("3. documented rollback 6b (hard drop): refuses without the export confirmation, then drops, and the old application works", () => {
  it("the unmodified block refuses to run and changes nothing", async () => {
    const sql = await documentedSql("drop");
    expect(sql).toContain("REPLACE_WITH_exported");
    await expect(runOwnerSql(sql)).rejects.toThrow(/Export the step-up rows first/);
    await owner(() => pgHandle().exec("ROLLBACK"));
    expect(await count("mfa_step_ups")).toBe(1);
    expect((await history(pgHandle())).map((r) => r.name)).toContain("020_mfa_step_up.sql");
  });

  it("the confirmed block drops the tables and the index and the two history rows; the audit log keeps its record of every step-up", async () => {
    const auditBefore = (await pgHandle().query<{ n: number }>("SELECT count(*)::int AS n FROM ibvs.audit_events WHERE action = 'mfa.step_up'")).rows[0].n;
    const successes = (await pgHandle().query<{ n: number }>("SELECT count(*)::int AS n FROM ibvs.audit_events WHERE action = 'mfa.step_up' AND detail->>'outcome' = 'success'")).rows[0].n;
    expect(successes).toBe(1 + 2); // the new step-up and the two kept in ibvs_retired by 6a
    await runOwnerSql((await documentedSql("drop")).replace("REPLACE_WITH_exported", "exported"));
    expect(await tablesGone()).toEqual({ a: null, b: null, c: null });
    expect((await history(pgHandle())).map((r) => r.name)).toEqual((await migrationFiles()).filter((f) => f <= "018_site_name_translations.sql"));
    expect((await pgHandle().query<{ n: number }>("SELECT count(*)::int AS n FROM ibvs.audit_events WHERE action = 'mfa.step_up'")).rows[0].n).toBe(auditBefore);
  });

  it("the old application works after the drop, its db:verify passes, and the candidate fails closed", async () => {
    expect(await old.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    const fresh = await old.signIn("r-admin@qa.invalid");
    expect((await assign(old, fresh)).status).toBe(201);
    expect(await runVerifyScript(oldVerify)).toMatchObject({ exitCode: 0, stdout: "Migrations verified: 18 recorded, none missing or out of order." });
    expect(await candidate.get(null, "health")).toEqual({ status: 503, body: { status: "unavailable" } });
  });

  it("rolling forward after a hard drop works the same way: script, healthy candidate, step-up", async () => {
    await owner(() => applyHostedScript(pgHandle()));
    expect(await candidate.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    expect(await runVerifyScript()).toMatchObject({ exitCode: 0, stdout: "Migrations verified: 20 recorded, none missing or out of order." });
    clock.advance(MINUTE + 1000);
    const fresh = await candidate.signIn("r-admin@qa.invalid");
    clock.advance(16 * MINUTE);
    expect((await candidate.stepUp(fresh, { code: await candidate.totp() })).status).toBe(200);
    expect(await count("mfa_step_ups")).toBe(1);
  });
});
