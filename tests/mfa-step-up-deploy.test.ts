import { afterAll, beforeAll, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

// Local, in-memory PGlite only. Never run against any hosted database.
const migrations = path.join(process.cwd(), "db", "migrations");
const manual = path.join(process.cwd(), "db", "manual", "apply-020-021-supabase.sql");
let pg: PGlite;

// Applies migration files into one schema, as the hosted database keeps them in "ibvs".
async function migrateInto(schema: string, upTo: string) {
  await pg.exec(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}, public;`);
  await pg.exec("CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  for (const file of (await readdir(migrations)).filter((f) => f.endsWith(".sql")).sort()) {
    if (file > upTo) break;
    await pg.exec(await readFile(path.join(migrations, file), "utf8"));
    await pg.query("INSERT INTO schema_migrations(name) VALUES($1)", [file]);
  }
}
const shape = async (schema: string) =>
  (
    await pg.query<{ item: string }>(
      `SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable AS item FROM information_schema.columns
       WHERE table_schema = $1 AND table_name IN ('mfa_step_ups','mfa_step_up_attempts')
       UNION ALL SELECT 'index:' || indexname || ':' || replace(indexdef, $1 || '.', '') FROM pg_indexes
       WHERE schemaname = $1 AND (tablename IN ('mfa_step_ups','mfa_step_up_attempts') OR indexname = 'assignments_org_list')
       UNION ALL SELECT 'trigger:' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname IN ('mfa_step_ups','mfa_step_up_attempts') AND NOT t.tgisinternal
       ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.item);

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
});
afterAll(async () => {
  await pg.close();
});

it("reports a missing table with SQLSTATE 42P01, the code currentActor treats as no step-up", async () => {
  await expect(pg.query("SELECT max(verified_at) FROM mfa_step_ups_absent")).rejects.toMatchObject({ code: "42P01" });
});

it("the manual Supabase script for 020 and 021 creates what the migrations create, records both, and refuses a second run", async () => {
  await migrateInto("ref", "021_assignment_list_index.sql");
  await migrateInto("ibvs", "018_site_name_translations.sql");
  await pg.exec("SET search_path TO public");
  const script = await readFile(manual, "utf8");
  await pg.exec(script);
  expect(await shape("ibvs")).toEqual(await shape("ref"));
  expect((await shape("ibvs")).length).toBeGreaterThan(10);
  const recorded = (await pg.query<{ name: string }>("SELECT name FROM ibvs.schema_migrations WHERE name >= '018' ORDER BY name")).rows.map((r) => r.name);
  expect(recorded).toEqual(["018_site_name_translations.sql", "020_mfa_step_up.sql", "021_assignment_list_index.sql"]);
  // A second run stops before changing anything.
  await expect(pg.exec(script)).rejects.toThrow(/already recorded/);
  await pg.exec("ROLLBACK");
  // The new tables are append-only.
  await pg.exec("SET search_path TO ibvs, public");
  await pg.exec("INSERT INTO organizations(id,name) VALUES('o','o'); INSERT INTO \"user\"(id,name,email) VALUES('u','u','u@example.invalid')");
  await pg.exec("INSERT INTO mfa_step_up_attempts(id,organization_id,user_id,session_id,method) VALUES('a','o','u','s','totp')");
  await expect(pg.exec("UPDATE mfa_step_up_attempts SET method='backup_code'")).rejects.toThrow(/Immutable/);
});
