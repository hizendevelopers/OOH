import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb, type Database } from "../apps/web/src/server/db";
import { migrationStatus, publicHealth } from "../apps/web/src/server/migration-status";
import { verifyMigrationHistory } from "../apps/web/src/server/migration-verify";
import { seedAssignments, seedOrganization } from "./helpers/seed-assignments";

// Upgrade and clean-install checks for migrations 020 and 021, and for the manual Supabase script that applies
// them to the hosted database. Local PGlite only: DATABASE_URL is removed and no hosted database is ever used.
// The "production-shaped" database is built the way the hosted one was: 001-006 by the migration runner into the
// private ibvs schema, then db/supabase.sql (runtime grants), then every db/manual script 007-018 in order.

const ROOT = process.cwd();
const MIGRATIONS = path.join(ROOT, "db", "migrations");
const MANUAL = path.join(ROOT, "db", "manual");
const SCRIPT = path.join(MANUAL, "apply-020-021-supabase.sql");
const NEW_TABLES = ["mfa_step_up_attempts", "mfa_step_ups"];
const PRIOR_MANUAL = [
  "apply-007-009-supabase.sql",
  "apply-010-011-012-supabase.sql",
  "apply-013-supabase.sql",
  "apply-014-supabase.sql",
  "apply-015-supabase.sql",
  "apply-016-supabase.sql",
  "apply-017-supabase.sql",
  "apply-018-supabase.sql",
];
// The default of a Supabase SQL Editor session, which the manual scripts must not depend on or change.
const EDITOR_SEARCH_PATH = '"$user", public';

type Query = Database["query"];
const asDb = (pg: PGlite): Database => ({
  query: async (sql, params = []) => (await pg.query(sql, params)).rows as never[],
  transaction: async (fn) =>
    pg.transaction((tx) =>
      fn({
        query: async (sql, params = []) => (await tx.query(sql, params)).rows as never[],
        transaction: async () => {
          throw new Error("nested");
        },
      }),
    ),
});

// Schema-name-independent description of every object in one schema. Function bodies are compared by source
// only: db/supabase.sql pins trigger functions' search_path on the hosted database, which is not a migration.
async function catalog(query: Query, schema: string): Promise<string[]> {
  const strip = (text: string) => text.split(`${schema}.`).join("").split(`"${schema}".`).join("");
  const rows = await query<{ item: string }>(
    `SELECT 'column:' || c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' ||
            a.attnotnull || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS item
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = $1 AND c.relkind IN ('r','v','m','p') AND a.attnum > 0 AND NOT a.attisdropped
     UNION ALL
     SELECT 'constraint:' || c.relname || ':' || k.conname || ':' || pg_get_constraintdef(k.oid)
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
     UNION ALL
     SELECT 'index:' || indexname || ':' || indexdef FROM pg_indexes WHERE schemaname = $1
     UNION ALL
     SELECT 'trigger:' || c.relname || ':' || pg_get_triggerdef(t.oid) || ':' || t.tgenabled::text
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT t.tgisinternal
     UNION ALL
     SELECT 'function:' || p.proname || ':' || md5(p.prosrc) || ':secdef=' || p.prosecdef
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1
     UNION ALL
     SELECT 'view:' || viewname || ':' || definition FROM pg_views WHERE schemaname = $1
     UNION ALL
     SELECT 'rls:' || c.relname || ':' || c.relrowsecurity
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r'`,
    [schema],
  );
  return rows.map((r) => strip(r.item)).sort();
}

// Row count and content hash of every table except the migration history.
async function dataFingerprint(pg: PGlite, schema: string) {
  const tables = (
    await pg.query<{ t: string }>(
      `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname <> 'schema_migrations' ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.t);
  const out: Record<string, string> = {};
  for (const t of tables) {
    const [row] = (
      await pg.query<{ n: number; h: string }>(
        `SELECT count(*)::int AS n, coalesce(md5(string_agg(x::text, E'\\n' ORDER BY x::text)), '-') AS h FROM "${schema}"."${t}" x`,
      )
    ).rows;
    out[t] = `${row.n}:${row.h}`;
  }
  return out;
}

const grantsOf = async (query: Query, schema: string) =>
  (
    await query<{ item: string }>(
      `SELECT table_name || ':' || grantee || ':' || privilege_type AS item FROM information_schema.role_table_grants
        WHERE table_schema = $1 AND table_name = ANY($2) AND grantee <> current_user ORDER BY 1`,
      [schema, NEW_TABLES],
    )
  ).map((r) => r.item);

let upgradeDir: string;
let pg: PGlite;
let script: string;
let before: { catalog: string[]; data: Record<string, string>; history: { name: string; applied_at: string }[] };
let clean: { catalog: string[]; through018: string[]; grants: string[] };

async function editorSession() {
  await pg.exec(`SET search_path TO ${EDITOR_SEARCH_PATH}`);
}
const searchPath = async () => (await pg.query<{ search_path: string }>("SHOW search_path")).rows[0].search_path;
const history = async () =>
  (await pg.query<{ name: string; applied_at: string }>("SELECT name, applied_at::text FROM ibvs.schema_migrations ORDER BY name")).rows;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_MIGRATION_URL;
  script = await readFile(SCRIPT, "utf8");

  // (b) Clean install: the migration runner, exactly as `npm run db:migrate` runs it, on an empty database.
  process.env.IBVS_LOCAL_DB = await testDirectory("mig-020-021-clean-");
  const quiet = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await migrate();
    expect(quiet.mock.calls.map((c) => String(c[0]))).toHaveLength(20);
  } finally {
    quiet.mockRestore();
  }
  const cleanDb = await getDb();
  clean = { catalog: await catalog(cleanDb.query, "public"), through018: [], grants: [] };
  await closeDb();

  // The same files through 018 only, to measure what 020 and 021 add on a clean install.
  const ref = new PGlite();
  await ref.exec("CREATE SCHEMA ref18; SET search_path TO ref18, public");
  await ref.exec("CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  for (const file of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort())
    if (file <= "018_site_name_translations.sql") await ref.exec(await readFile(path.join(MIGRATIONS, file), "utf8"));
  clean.through018 = await catalog(asDb(ref).query, "ref18");
  // Grants on the new tables need the restricted role to exist, as it does on the hosted database.
  await ref.exec("CREATE ROLE ibvs_app NOLOGIN; CREATE SCHEMA ibvs; SET search_path TO ibvs, public");
  for (const file of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort())
    await ref.exec(await readFile(path.join(MIGRATIONS, file), "utf8"));
  clean.grants = await grantsOf(asDb(ref).query, "ibvs");
  await ref.close();

  // (a) Production-shaped database at 018.
  upgradeDir = await testDirectory("mig-020-021-upgrade-");
  pg = new PGlite(upgradeDir);
  await pg.exec("CREATE ROLE ibvs_app NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE SCHEMA ibvs; CREATE SCHEMA extensions");
  await pg.exec("SET search_path TO ibvs, extensions, public");
  await pg.exec("CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  for (const file of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
    if (file > "006_location_management.sql") break;
    await pg.exec(await readFile(path.join(MIGRATIONS, file), "utf8"));
    await pg.query("INSERT INTO schema_migrations(name) VALUES($1)", [file]);
  }
  await pg.exec(await readFile(path.join(ROOT, "db", "supabase.sql"), "utf8"));
  for (const file of PRIOR_MANUAL) {
    await editorSession();
    await pg.exec(await readFile(path.join(MANUAL, file), "utf8"));
  }
  await editorSession();

  // Representative data: two organizations, 3,000 visits with reviews, sessions, two-factor rows, audit events.
  await pg.exec("SET search_path TO ibvs, public");
  const db = asDb(pg);
  const workersA = Array.from({ length: 30 }, (_, i) => `worker-a-${i}`);
  await seedOrganization(db, "org-a", "admin-a", workersA);
  await seedAssignments(db, { org: "org-a", adminId: "admin-a", workerIds: workersA, count: 2500, prefix: "a", withReviews: true });
  await seedOrganization(db, "org-b", "admin-b", ["worker-b-0", "worker-b-1"]);
  await seedAssignments(db, { org: "org-b", adminId: "admin-b", workerIds: ["worker-b-0", "worker-b-1"], count: 500, prefix: "b" });
  await pg.exec(`
    INSERT INTO session(id,"expiresAt",token,"userId","createdAt")
      SELECT 'sess-' || u.id, now() + interval '12 hours', 'tok-' || md5(u.id), u.id, now() - interval '1 hour' FROM "user" u;
    INSERT INTO "twoFactor"(id,secret,"backupCodes","userId") SELECT 'tf-' || id, 'secret', 'codes', id FROM "user" WHERE id LIKE 'admin-%';
    INSERT INTO audit_events(id,organization_id,actor_id,action,entity_id)
      SELECT 'ev-' || g, 'org-a', 'admin-a', 'assignment.create', 'x' || g FROM generate_series(1,200) g;`);
  await editorSession();
  before = { catalog: await catalog(db.query, "ibvs"), data: await dataFingerprint(pg, "ibvs"), history: await history() };
}, 600_000);

afterAll(async () => {
  await pg?.close().catch(() => undefined);
  await closeDb();
});

describe("production-shaped database before the script", () => {
  it("records 001-018 and nothing newer, and has a realistic amount of data", async () => {
    expect(before.history.map((r) => r.name)).toEqual(
      (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql") && f <= "018_site_name_translations.sql").sort(),
    );
    expect(Number(before.data.assignments.split(":")[0])).toBe(3000);
    expect(Number(before.data.session.split(":")[0])).toBeGreaterThan(30);
    expect(before.catalog.some((i) => i.includes("mfa_step_up"))).toBe(false);
  });

  it("was built to the same schema as a clean install through 018 (no drift from earlier manual scripts)", () => {
    expect({
      onlyUpgraded: before.catalog.filter((i) => !clean.through018.includes(i)),
      onlyClean: clean.through018.filter((i) => !before.catalog.includes(i)),
    }).toEqual({ onlyUpgraded: [], onlyClean: [] });
  });
});

describe("apply-020-021-supabase.sql (upgrade path)", () => {
  it("refuses to run when 018 is not recorded, and changes nothing", async () => {
    const kept = before.history.find((r) => r.name === "018_site_name_translations.sql")!;
    await pg.query("DELETE FROM ibvs.schema_migrations WHERE name = $1", [kept.name]);
    try {
      await expect(pg.exec(script)).rejects.toThrow(/Migration 018 is not recorded/);
      await pg.exec("ROLLBACK");
    } finally {
      await pg.query("INSERT INTO ibvs.schema_migrations(name, applied_at) VALUES($1, $2::timestamptz)", [kept.name, kept.applied_at]);
    }
    expect(await history()).toEqual(before.history);
    expect(await catalog(asDb(pg).query, "ibvs")).toEqual(before.catalog);
    expect(await searchPath()).toBe(EDITOR_SEARCH_PATH);
  });

  it("rolls back completely when a statement fails part-way, leaving no table, index or history row", async () => {
    // A conflicting object makes the second CREATE TABLE fail after the first table, its index and trigger exist.
    await pg.exec("CREATE TABLE ibvs.mfa_step_ups(blocker int)");
    try {
      await expect(pg.exec(script)).rejects.toThrow(/already exists/);
      await pg.exec("ROLLBACK");
    } finally {
      await pg.exec("DROP TABLE ibvs.mfa_step_ups");
    }
    expect(await history()).toEqual(before.history);
    expect(await catalog(asDb(pg).query, "ibvs")).toEqual(before.catalog);
    expect(await searchPath()).toBe(EDITOR_SEARCH_PATH);
  });

  it("applies once, in one transaction, and leaves the editor session's settings unchanged", async () => {
    await editorSession();
    await pg.exec(script);
    expect(await searchPath()).toBe(EDITOR_SEARCH_PATH);
    expect((await pg.query<{ lock_timeout: string }>("SHOW lock_timeout")).rows[0].lock_timeout).toBe("0");
    expect((await pg.query<{ statement_timeout: string }>("SHOW statement_timeout")).rows[0].statement_timeout).toBe("0");
  });

  it("changes no existing row in any table", async () => {
    const after = await dataFingerprint(pg, "ibvs");
    for (const table of NEW_TABLES) expect(after[table]).toBe("0:-");
    const existing = Object.fromEntries(Object.entries(after).filter(([t]) => !NEW_TABLES.includes(t)));
    expect(existing).toEqual(before.data);
  });

  it("adds exactly what migrations 020 and 021 add on a clean install, and removes nothing", async () => {
    const after = await catalog(asDb(pg).query, "ibvs");
    const added = after.filter((i) => !before.catalog.includes(i));
    const removed = before.catalog.filter((i) => !after.includes(i));
    const cleanAdded = clean.catalog.filter((i) => !clean.through018.includes(i));
    expect(removed).toEqual([]);
    expect(added).toEqual(cleanAdded);
    expect(added.length).toBeGreaterThan(15);
    // And the whole schema matches a clean 001-021 install.
    expect(after).toEqual(clean.catalog);
  });

  it("records 020 and 021 after 018, with history otherwise untouched", async () => {
    const now = await history();
    expect(now.slice(0, before.history.length)).toEqual(before.history);
    const added = now.slice(before.history.length);
    expect(added.map((r) => r.name)).toEqual(["020_mfa_step_up.sql", "021_assignment_list_index.sql"]);
    const last018 = Date.parse(before.history.at(-1)!.applied_at);
    for (const row of added) expect(Date.parse(row.applied_at)).toBeGreaterThanOrEqual(last018);
  });

  it("grants the application role read and append only, with no row security and no SECURITY DEFINER code", async () => {
    const grants = await grantsOf(asDb(pg).query, "ibvs");
    expect(grants).toEqual([
      "mfa_step_up_attempts:ibvs_app:INSERT",
      "mfa_step_up_attempts:ibvs_app:SELECT",
      "mfa_step_ups:ibvs_app:INSERT",
      "mfa_step_ups:ibvs_app:SELECT",
    ]);
    expect(grants).toEqual(clean.grants);
    const [secdef] = (await pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'ibvs' AND p.prosecdef",
    )).rows;
    expect(secdef.n).toBe(0);
    // The append-only triggers call the existing ibvs.deny_change, not a same-named function elsewhere.
    const fns = (await pg.query<{ f: string }>(
      `SELECT DISTINCT t.tgfoid::regprocedure::text AS f FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname = ANY($1) AND NOT t.tgisinternal`, [NEW_TABLES],
    )).rows.map((r) => r.f);
    expect(fns).toEqual(["ibvs.deny_change()"]);
  });

  it("existing sessions have no step-up row, so the gate measures their window from sign-in as before", async () => {
    const [row] = (await pg.query<{ step_up_at: string | null; sessions: number }>(
      `SELECT (SELECT max(verified_at) FROM ibvs.mfa_step_ups WHERE user_id = 'admin-a' AND session_id = 'sess-admin-a') AS step_up_at,
              (SELECT count(*)::int FROM ibvs.session) AS sessions`,
    )).rows;
    expect(row.step_up_at).toBeNull();
    expect(row.sessions).toBe(Number(before.data.session.split(":")[0]));
  });

  it("is reported complete by the release candidate's health check and deployment gate", async () => {
    await pg.exec("SET search_path TO ibvs, public");
    const status = await migrationStatus(asDb(pg));
    expect(status).toMatchObject({ complete: true, missing: [], latest: "021_assignment_list_index.sql", appliedCount: 20 });
    expect(publicHealth(status)).toEqual({ httpStatus: 200, body: { status: "ok" } });
    expect(await verifyMigrationHistory(asDb(pg))).toMatchObject({ ok: true, problems: [] });
    await editorSession();
  });

  it("refuses a second run cleanly and changes nothing", async () => {
    const catalogNow = await catalog(asDb(pg).query, "ibvs");
    const historyNow = await history();
    await expect(pg.exec(script)).rejects.toThrow(/already recorded; do not apply twice/);
    await pg.exec("ROLLBACK");
    expect(await history()).toEqual(historyNow);
    expect(await catalog(asDb(pg).query, "ibvs")).toEqual(catalogNow);
    expect(await searchPath()).toBe(EDITOR_SEARCH_PATH);
  });

  it("enforces the new tables' keys, checks and append-only rule", async () => {
    await pg.exec("SET search_path TO ibvs, public");
    await pg.exec("INSERT INTO mfa_step_up_attempts(id,organization_id,user_id,session_id,method) VALUES('t-a1','org-a','admin-a','sess-admin-a','totp')");
    await pg.exec("INSERT INTO mfa_step_ups(id,attempt_id,organization_id,user_id,session_id,method,code_hash) VALUES('t-s1','t-a1','org-a','admin-a','sess-admin-a','totp','h')");
    await expect(pg.exec("INSERT INTO mfa_step_up_attempts(id,organization_id,user_id,session_id,method) VALUES('t-a2','org-a','nobody','s','totp')")).rejects.toThrow(/foreign key/);
    await expect(pg.exec("INSERT INTO mfa_step_up_attempts(id,organization_id,user_id,session_id,method) VALUES('t-a3','org-a','admin-a','s','sms')")).rejects.toThrow(/check constraint/);
    await expect(pg.exec("INSERT INTO mfa_step_up_attempts(id,organization_id,user_id,session_id,method) VALUES('t-a4','org-a','admin-a','','totp')")).rejects.toThrow(/check constraint/);
    await expect(pg.exec("INSERT INTO mfa_step_ups(id,attempt_id,organization_id,user_id,session_id,method) VALUES('t-s2','t-a1','org-a','admin-a','sess-admin-a','totp')")).rejects.toThrow(/duplicate key/);
    await expect(pg.exec("INSERT INTO mfa_step_ups(id,attempt_id,organization_id,user_id,session_id,method) VALUES('t-s3','missing','org-a','admin-a','s','totp')")).rejects.toThrow(/foreign key/);
    await expect(pg.exec("UPDATE mfa_step_ups SET verified_at = now()")).rejects.toThrow(/Immutable/);
    await expect(pg.exec("DELETE FROM mfa_step_up_attempts")).rejects.toThrow(/Immutable/);
    const [n] = (await pg.query<{ n: number }>("SELECT max(verified_at) IS NOT NULL AS n FROM mfa_step_ups WHERE user_id='admin-a' AND session_id='sess-admin-a'")).rows;
    expect(n.n).toBe(true);
    await editorSession();
  });

  it("a later `db:migrate` run sees 020 and 021 recorded and applies nothing", async () => {
    const catalogNow = await catalog(asDb(pg).query, "ibvs");
    const historyNow = await history();
    const dataNow = await dataFingerprint(pg, "ibvs");
    await pg.close();
    process.env.IBVS_LOCAL_DB = upgradeDir;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // The hosted migration connection gets search_path from DATABASE_SCHEMA (databaseOptions). PGlite ignores
      // role and database settings, so the same path is set on the runner's one session before it starts.
      await (await getDb()).query("SET search_path TO ibvs, extensions, public");
      await migrate();
      expect(log.mock.calls.filter((c) => String(c[0]).startsWith("Applied"))).toEqual([]);
    } finally {
      log.mockRestore();
      await closeDb();
    }
    pg = new PGlite(upgradeDir);
    await editorSession();
    expect(await history()).toEqual(historyNow);
    expect(await catalog(asDb(pg).query, "ibvs")).toEqual(catalogNow);
    expect(await dataFingerprint(pg, "ibvs")).toEqual(dataNow);
    // Nothing was created outside the ibvs schema either.
    const [stray] = (await pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'",
    )).rows;
    expect(stray.n).toBe(0);
  });
});

// (c) The application currently deployed (main @ 51e6076) keeps running while and after the script is applied.
// Its migration modules are read from git history; the check is skipped where that commit is unavailable
// (for example a shallow CI checkout).
const DEPLOYED = "51e6076";
const deployedAvailable = (() => {
  try {
    execFileSync("git", ["cat-file", "-e", `${DEPLOYED}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!deployedAvailable)("deployed application (main @ 51e6076) against the upgraded database", () => {
  beforeAll(async () => {
    if (pg.closed) pg = new PGlite(upgradeDir);
  });
  it("never references the new objects", () => {
    let hits = "";
    try {
      hits = execFileSync("git", ["grep", "-n", "-e", "mfa_step_up", "-e", "assignments_org_list", DEPLOYED, "--", "apps", "packages", "scripts"], { encoding: "utf8" });
    } catch {
      hits = "";
    }
    expect(hits).toBe("");
  });

  it("health stays ok; its strict deployment gate (db:verify) reports 020/021 as unexpected", async () => {
    const dir = path.join(await testDirectory("mig-020-021-deployed-"), "server");
    await mkdir(dir, { recursive: true });
    for (const file of ["migration-status.ts", "migration-verify.ts"])
      await writeFile(path.join(dir, file), execFileSync("git", ["show", `${DEPLOYED}:apps/web/src/server/${file}`], { encoding: "utf8" }));
    const old = await import(pathToFileURL(path.join(dir, "migration-status.ts")).href);
    const oldVerify = await import(pathToFileURL(path.join(dir, "migration-verify.ts")).href);
    await pg.exec("SET search_path TO ibvs, public");
    const status = await old.migrationStatus(asDb(pg));
    expect(status).toMatchObject({ complete: true, requiredCount: 18, appliedCount: 18, latest: "018_site_name_translations.sql", missing: [] });
    expect(old.publicHealth(status)).toEqual({ httpStatus: 200, body: { status: "ok" } });
    const verify = await oldVerify.verifyMigrationHistory(asDb(pg));
    expect(verify.ok).toBe(false);
    expect(verify.problems).toEqual(["unexpected: 020_mfa_step_up.sql", "unexpected: 021_assignment_list_index.sql"]);
    await editorSession();
  });
});
