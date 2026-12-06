// Local PGlite proof of the staging schema isolation kit. A production-like schema "ibvs" (clean install plus
// db/supabase.sql, with synthetic rows) shares one database with the new "ibvs_staging" and its restricted role.
// PGlite limits are stated in docs/ops/staging-isolation.md: it has one superuser session, so the restricted role
// is exercised with SET ROLE. That proves privileges; it cannot prove login-level behaviour (password, connection
// limit enforcement, SET ROLE refusal, pooler), which the owner-run verifier covers on the hosted database.
import { PGlite } from "@electric-sql/pglite";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PRODUCTION_ROLE,
  STAGING_ROLE,
  adminSideChecks,
  assertNoProductionReference,
  assertTargetSchema,
  buildPlan,
  destructiveProbesForTestsOnly,
  fingerprintProduction,
  productionReferences,
  rewriteForStaging,
  roleSideChecks,
  stagingGrantSql,
  stagingMigrate,
  type PlanStep,
  renderReport,
} from "../scripts/staging-lib";
import { ROOT, buildProductionLike, conn, runProvision, seedProductionRows, SEED_STAGING_ORGS } from "./staging-fixture";
import { databaseOptions } from "../apps/web/src/server/database-options";
import { environment } from "../apps/web/src/server/env";

let pg: PGlite;
let c: ReturnType<typeof conn>;
let plan: PlanStep[];

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  c = conn(pg);
  await buildProductionLike(pg);
  await seedProductionRows(pg);
  plan = await buildPlan(ROOT);
}, 120000);
afterAll(async () => {
  await pg.close();
});

describe("cross-schema audit of the production SQL", () => {
  it("rewrites every hardcoded production reference and leaves none", async () => {
    const dir = path.join(ROOT, "db", "migrations");
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toHaveLength(20);
    const withReferences: string[] = [];
    for (const file of files) {
      const original = await readFile(path.join(dir, file), "utf8");
      if (productionReferences(original).length) withReferences.push(file);
      const rewritten = rewriteForStaging(original);
      expect(productionReferences(rewritten), file).toEqual([]);
    }
    // Exactly the migrations that grant to ibvs_app by qualified name carry references (013-018, 020).
    expect(withReferences).toEqual(files.filter((f) => /^(013|014|015|016|017|018|020)_/.test(f)));
    const grants = stagingGrantSql(await readFile(path.join(ROOT, "db", "supabase.sql"), "utf8"));
    expect(productionReferences(grants)).toEqual([]);
    expect(grants).not.toMatch(/rls_auto_enable/);
    expect(grants).not.toMatch(/ALTER ROLE ibvs_staging_app SET search_path/);
    expect(grants).toMatch(/GRANT USAGE ON SCHEMA ibvs_staging, extensions TO ibvs_staging_app/);
  });
  it("leaves the production files unedited and plans 20 migrations, spatial and grants", () => {
    expect(plan.map((s) => s.kind)).toEqual([...Array(20).fill("migration"), "spatial", "grants"]);
    expect(plan.at(-1)!.sql).not.toMatch(/ibvs\./);
    expect(plan.filter((s) => s.rewrites > 0).length).toBeGreaterThanOrEqual(8);
    expect(plan.find((s) => s.kind === "spatial")!.sql).not.toMatch(/CREATE EXTENSION/);
  });
  it("refuses any target schema other than ibvs_staging, and any leftover production name", () => {
    expect(() => assertTargetSchema("ibvs")).toThrow("exactly ibvs_staging");
    expect(() => assertTargetSchema("public")).toThrow();
    expect(() => assertTargetSchema("ibvs_staging")).not.toThrow();
    expect(() => assertNoProductionReference("x", "GRANT SELECT ON ibvs.t TO ibvs_app")).toThrow("production reference");
    expect(() => assertNoProductionReference("x", 'GRANT SELECT ON "ibvs"."t" TO ibvs_staging_app')).toThrow();
    expect(() => assertNoProductionReference("x", "SELECT 1 FROM ibvs_staging.t")).not.toThrow();
  });
  it("an UNREWRITTEN migration would have written to production (why the substitution exists)", async () => {
    const scratch = new PGlite();
    await buildProductionLike(scratch);
    // 013 as shipped grants on ibvs.* to ibvs_app: it re-grants production objects (here, after a change in them).
    await scratch.exec("REVOKE SELECT ON ibvs.location_city_history FROM ibvs_app");
    const before = await fingerprintProduction(conn(scratch));
    const raw = await readFile(path.join(ROOT, "db", "migrations", "013_app_role_grants.sql"), "utf8");
    await scratch.exec(raw);
    const after = await fingerprintProduction(conn(scratch));
    expect(after.hash).not.toBe(before.hash);
    await scratch.close();
  });
});

describe("provisioning", () => {
  it("creates the schema and role without touching schema ibvs, and is idempotent", async () => {
    const before = await fingerprintProduction(c);
    await runProvision(pg);
    await runProvision(pg);
    expect((await fingerprintProduction(c)).hash).toBe(before.hash);
    const [role] = (await c.query("SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin, rolconnlimit, rolinherit, rolconfig FROM pg_roles WHERE rolname=$1", [STAGING_ROLE])).rows;
    expect(role).toMatchObject({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, rolcanlogin: true, rolconnlimit: 3, rolinherit: false });
    expect(role.rolconfig).toEqual(expect.arrayContaining(["search_path=ibvs_staging, extensions, public", "statement_timeout=30s", "lock_timeout=5s", "idle_in_transaction_session_timeout=30s"]));
    expect((await c.query("SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.roleid, m.member) WHERE r.rolname=$1", [STAGING_ROLE])).rows).toEqual([]);
    const code = (await readFile(path.join(ROOT, "db/staging/provision-staging.sql"), "utf8")).split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(code).not.toMatch(/PASSWORD\s+'|postgres(ql)?:[/][/]/i);
  });
  it("stops (and rolls back) when the role already holds a production privilege", async () => {
    const scratch = new PGlite();
    await buildProductionLike(scratch);
    await scratch.exec(`CREATE ROLE ${STAGING_ROLE} LOGIN; GRANT USAGE ON SCHEMA ibvs TO ${STAGING_ROLE}`);
    await expect(runProvision(scratch)).rejects.toThrow(/privilege on schema ibvs/);
    expect((await scratch.query("SELECT 1 FROM pg_namespace WHERE nspname='ibvs_staging'")).rows).toEqual([]);
    await scratch.close();
  });
  it("refuses to run as the staging or production application role", async () => {
    const scratch = new PGlite();
    await buildProductionLike(scratch);
    await scratch.exec("SET ROLE ibvs_app");
    await expect(runProvision(scratch)).rejects.toThrow();
    await scratch.close();
  });
});

describe("staging migrate", () => {
  it("refuses when the schema or role is missing, or when run as the application role", async () => {
    const scratch = new PGlite();
    await buildProductionLike(scratch);
    await expect(stagingMigrate(conn(scratch), plan)).rejects.toThrow(/does not exist/);
    await scratch.exec(`CREATE ROLE ${STAGING_ROLE} LOGIN; CREATE SCHEMA ibvs_staging; GRANT ALL ON SCHEMA ibvs_staging TO ${STAGING_ROLE}`);
    await scratch.exec(`SET ROLE ${STAGING_ROLE}`);
    await expect(stagingMigrate(conn(scratch), plan)).rejects.toThrow(/administrative role/);
    await scratch.close();
  });
  it("rolls back everything when the production fingerprint would change", async () => {
    const scratch = new PGlite();
    await buildProductionLike(scratch);
    await runProvision(scratch);
    const before = await fingerprintProduction(conn(scratch));
    // A statement that evades the textual guard by building the name at run time still cannot get through.
    const sneaky: PlanStep[] = [
      { ...plan[0] },
      { name: "999_sneaky.sql", kind: "migration", rewrites: 0, searchPath: "ibvs_staging", sql: "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || 'ib' || 'vs.organizations ADD COLUMN zz int'; END $$;" },
    ];
    await expect(stagingMigrate(conn(scratch), sneaky)).rejects.toThrow(/fingerprint changed/);
    expect((await fingerprintProduction(conn(scratch))).hash).toBe(before.hash);
    expect((await scratch.query("SELECT to_regclass('ibvs_staging.schema_migrations') IS NOT NULL AS t")).rows[0]).toEqual({ t: false });
    await scratch.close();
  });
  it("applies 001..021 plus grants to ibvs_staging only, then re-runs as a no-op", async () => {
    await runProvision(pg);
    const before = await fingerprintProduction(c);
    const first = await stagingMigrate(c, plan);
    expect(first.applied).toHaveLength(20);
    expect(first.spatial).toBe("skipped (postgis not installed)");
    expect(first.stagingObjects.tables).toBeGreaterThanOrEqual(26);
    expect((await fingerprintProduction(c)).hash).toBe(before.hash);
    const second = await stagingMigrate(c, plan);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toHaveLength(20);
    expect((await fingerprintProduction(c)).hash).toBe(before.hash);
    // Same table, function and view names in both schemas.
    const names = async (schema: string) =>
      (await c.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','v','S') ORDER BY 1", [schema])).rows.map((r) => r.relname);
    expect(await names("ibvs_staging")).toEqual(await names("ibvs"));
    const [owner] = (await c.query("SELECT DISTINCT pg_get_userbyid(relowner) o FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='ibvs_staging' AND relkind='r'")).rows;
    expect(owner.o).toBe("postgres");
    // Functions carry the same hardened search_path as production, in their own schema.
    const fn = (await c.query("SELECT proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='ibvs_staging' AND proname='deny_change'")).rows[0];
    expect(fn.proconfig).toEqual(["search_path=pg_catalog"]);
    // Triggers in staging call the staging functions.
    const trig = (await c.query("SELECT DISTINCT pg_get_triggerdef(t.oid) d FROM pg_trigger t JOIN pg_class k ON k.oid=t.tgrelid JOIN pg_namespace n ON n.oid=k.relnamespace WHERE n.nspname='ibvs_staging' AND t.tgname='audit_immutable'")).rows;
    expect(trig[0].d).toContain("ibvs_staging.deny_change()");
    await pg.exec(await SEED_STAGING_ORGS());
  });
});

describe("isolation, from the role's own session (inspection only)", () => {
  it("every effective-privilege check passes", async () => {
    await pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
    try {
      const checks = await roleSideChecks(c, { emulated: true });
      const failed = checks.results.filter((r) => r.status === "fail");
      expect(failed, renderReport(checks)).toEqual([]);
      expect(checks.counts().pass).toBeGreaterThan(45);
      expect(renderReport(checks)).toContain("RESULT: PASS");
      // The report is metadata only.
      expect(renderReport(checks)).not.toMatch(/postgres(ql)?:\/\/|password\s*[=:]/i);
    } finally {
      await pg.exec("RESET ROLE; RESET search_path");
    }
  });
  it("refuses to run as anyone but ibvs_staging_app", async () => {
    await expect(roleSideChecks(c)).rejects.toThrow(/not ibvs_staging_app/);
    await pg.exec(`SET ROLE ${PRODUCTION_ROLE}`);
    await expect(roleSideChecks(c)).rejects.toThrow(/not ibvs_staging_app/);
    await pg.exec("RESET ROLE");
  });
});

describe("grants the application needs, and a stray copy of the schema elsewhere", () => {
  it("without the documented supplement the inspection reports the four append-only tables (finding F11)", async () => {
    const scratch = new PGlite();
    const sc = conn(scratch);
    await buildProductionLike(scratch);
    await runProvision(scratch);
    const stripped = plan.map((s) => (s.kind === "grants" ? { ...s, sql: s.sql.split("-- Supplement for finding F11")[0] } : s));
    await stagingMigrate(sc, stripped);
    await scratch.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
    const checks = await roleSideChecks(sc, { emulated: true });
    const failed = checks.results.filter((r) => r.status === "fail").map((r) => r.name);
    expect(failed).toEqual(
      expect.arrayContaining(["SELECT and INSERT on ibvs_staging.face_dimensions (append-only, as the app needs)", "SELECT and INSERT on ibvs_staging.advertisers (append-only, as the app needs)"]),
    );
    await scratch.close();
  });
  it("the staging role is never the owner of any object, so it cannot truncate or drop the step-up tables (F15)", async () => {
    const [n] = (await c.query("SELECT count(*)::int n FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='ibvs_staging' AND pg_get_userbyid(c.relowner)=$1", [STAGING_ROLE])).rows;
    expect(n.n).toBe(0);
    expect((await c.query("SELECT has_table_privilege($1, 'ibvs_staging.mfa_step_ups', 'TRUNCATE') t, has_table_privilege($1, 'ibvs_staging.mfa_step_ups', 'UPDATE') u", [STAGING_ROLE])).rows[0]).toEqual({ t: false, u: false });
  });
  it("a stray copy of the application schema in public is shadowed, reported, and never used (F13/F14)", async () => {
    await pg.exec("CREATE TABLE public.schema_migrations(name text); CREATE TABLE public.organizations(id text)");
    try {
      await pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
      const good = await roleSideChecks(c, { emulated: true });
      expect(good.failed).toBe(false);
      expect(good.results.find((r) => r.name.startsWith("application-named tables in public"))).toMatchObject({ status: "warn" });
      expect((await c.query("SELECT to_regclass('organizations')::oid = to_regclass('ibvs_staging.organizations')::oid AS r")).rows[0]).toEqual({ r: true });
      // A session whose search_path put public first would use the stray copy: the check fails.
      await pg.exec("SET search_path = public, ibvs_staging");
      const bad = await roleSideChecks(c, { emulated: true });
      expect(bad.results.find((r) => r.name.startsWith("search_path resolves"))!.status).toBe("fail");
    } finally {
      await pg.exec("RESET ROLE; RESET search_path; DROP TABLE public.schema_migrations; DROP TABLE public.organizations");
    }
  });
});

describe("isolation, from the admin connection (inspection only)", () => {
  it("lists the effective privileges and finds no failure", async () => {
    const checks = await adminSideChecks(c);
    expect(checks.results.filter((r) => r.status === "fail"), renderReport(checks)).toEqual([]);
    const text = renderReport(checks);
    expect(text).toContain("anon: no privilege on any ibvs_staging object");
    expect(text).toContain("service_role: no privilege on any ibvs_staging object");
  });
  it("detects Data API exposure of ibvs_staging", async () => {
    await pg.exec("ALTER ROLE authenticator SET pgrst.db_schemas = 'public,ibvs_staging'");
    const checks = await adminSideChecks(c);
    expect(checks.results.find((r) => r.name.startsWith("Data API exposed"))!.status).toBe("fail");
    await pg.exec("ALTER ROLE authenticator RESET pgrst.db_schemas");
  });
});

describe("destructive attempts (PGlite only; the hosted scripts never run these)", () => {
  it("every attempt against production fails with permission denied, and nothing in ibvs changes", async () => {
    const before = await fingerprintProduction(c);
    const rowsBefore = (await c.query("SELECT (SELECT count(*) FROM ibvs.organizations)::int o, (SELECT count(*) FROM ibvs.evidence_objects)::int e")).rows[0];
    await pg.exec(`SET ROLE ${STAGING_ROLE}`);
    let checks;
    try {
      checks = await destructiveProbesForTestsOnly(c);
    } finally {
      await pg.exec("RESET ROLE");
    }
    expect(checks.results.filter((r) => r.status === "fail"), renderReport(checks)).toEqual([]);
    expect(checks.results.length).toBeGreaterThanOrEqual(12);
    expect((await fingerprintProduction(c)).hash).toBe(before.hash);
    expect((await c.query("SELECT (SELECT count(*) FROM ibvs.organizations)::int o, (SELECT count(*) FROM ibvs.evidence_objects)::int e")).rows[0]).toEqual(rowsBefore);
  });
  it("both the inspection and the probes DETECT a leaked production grant (negative control)", async () => {
    const scratch = new PGlite();
    const sc = conn(scratch);
    await buildProductionLike(scratch);
    await runProvision(scratch);
    await stagingMigrate(sc, plan);
    await scratch.exec(`GRANT USAGE ON SCHEMA ibvs TO ${STAGING_ROLE}; GRANT SELECT, DELETE ON ibvs.organizations TO ${STAGING_ROLE}`);
    await scratch.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
    const inspected = await roleSideChecks(sc, { emulated: true });
    expect(inspected.failed).toBe(true);
    expect(inspected.results.find((r) => r.name === "no USAGE on schema ibvs")!.status).toBe("fail");
    expect(inspected.results.find((r) => r.name.startsWith("no DELETE on any ibvs table"))!.detail).toContain("organizations");
    const probed = await destructiveProbesForTestsOnly(sc);
    expect(probed.failed).toBe(true);
    // The unexpected success was rolled back.
    await scratch.exec("RESET ROLE");
    expect(((await scratch.query("SELECT count(*)::int n FROM ibvs.organizations")).rows[0] as { n: number }).n).toBe(0);
    await scratch.close();
  });
});

describe("no data crosses between the schemas", () => {
  it("the same ids, emails and codes hold different content in each schema", async () => {
    await pg.exec(`
      INSERT INTO ibvs_staging."user"(id,name,email) VALUES ('shared-user','STAGING Person','shared@staging.ibvs.invalid');
      INSERT INTO ibvs_staging.organization_members(organization_id,user_id,role) VALUES ('stg-iraq','shared-user','admin');
      INSERT INTO ibvs_staging.billboard_structures(id,organization_id,code,city) VALUES ('shared-structure','stg-iraq','SHARED-S','Erbil');
      INSERT INTO ibvs_staging.billboard_faces(id,organization_id,structure_id,code,description) VALUES ('shared-face','stg-iraq','shared-structure','SHARED-001','STAGING face');`);
    const prodName = (await c.query("SELECT name FROM ibvs.organizations WHERE id='stg-iraq'")).rows[0].name;
    expect(prodName).toBe("PRODUCTION organisation");
    // As the application role, with the search_path the app requests, unqualified names resolve to staging only.
    await pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
    try {
      expect((await c.query(`SELECT name FROM "user" WHERE email='shared@staging.ibvs.invalid'`)).rows).toEqual([{ name: "STAGING Person" }]);
      expect((await c.query("SELECT description FROM billboard_faces WHERE id='shared-face'")).rows).toEqual([{ description: "STAGING face" }]);
      expect((await c.query("SELECT count(*)::int n FROM evidence_objects")).rows).toEqual([{ n: 0 }]);
      expect((await c.query("SELECT name FROM organizations WHERE id='stg-iraq'")).rows[0].name).toBe("STAGING synthetic organisation A");
      // Qualified access to production is refused, for data and for the ledger.
      await expect(c.query(`SELECT name FROM ibvs."user"`)).rejects.toMatchObject({ code: "42501" });
      await expect(c.query(`SELECT * FROM ibvs.evidence_objects`)).rejects.toMatchObject({ code: "42501" });
      // Even if the search_path were set to production, nothing is readable.
      await pg.exec("SET search_path = ibvs");
      await expect(c.query(`SELECT name FROM "user"`)).rejects.toMatchObject({ code: "42P01" });
    } finally {
      await pg.exec("RESET ROLE; RESET search_path");
    }
    expect((await c.query(`SELECT name FROM ibvs."user" WHERE id='shared-user'`)).rows).toEqual([{ name: "PRODUCTION Person" }]);
  });
  it("the application's startup options never include ibvs when DATABASE_SCHEMA=ibvs_staging", () => {
    const options = databaseOptions({
      ...environment(),
      DATABASE_URL: "postgresql://ibvs_staging_app:x@aws-0-eu.pooler.supabase.com:6543/postgres",
      DATABASE_SCHEMA: "ibvs_staging",
      DATABASE_POOL_MAX: 2,
    });
    expect(options.options).toBe("-c search_path=ibvs_staging,extensions,public");
    expect(options.options!.split("=")[1].split(",")).not.toContain("ibvs");
    expect(options.max).toBe(2);
  });
});
