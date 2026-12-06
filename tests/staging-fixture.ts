/* eslint-disable @typescript-eslint/no-explicit-any -- catalog rows and the app's loosely typed service results */
// Local PGlite fixtures for the staging isolation tests. No hosted database is ever touched.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import type { Conn } from "../scripts/staging-lib";

export const ROOT = path.resolve(__dirname, "..");
export const conn = (pg: PGlite): Conn => ({
  query: async (sql, params) => ({ rows: (await pg.query(sql, params as unknown[] | undefined)).rows as any[] }),
  exec: (sql) => pg.exec(sql),
});
const read = (...p: string[]) => readFile(path.join(ROOT, ...p), "utf8");

// A production-like database: Supabase-style roles, schema "extensions", and schema "ibvs" installed exactly as a
// clean install does (migrations 001..021 in order, then db/supabase.sql unchanged), with synthetic rows.
export async function buildProductionLike(pg: PGlite) {
  await pg.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE ROLE authenticator NOLOGIN;
    CREATE SCHEMA extensions;
    CREATE ROLE ibvs_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    CREATE SCHEMA ibvs;
    SET search_path = ibvs, extensions, public;
    CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());`);
  const dir = path.join(ROOT, "db", "migrations");
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    await pg.exec(await readFile(path.join(dir, file), "utf8"));
    await pg.query("INSERT INTO schema_migrations(name) VALUES($1)", [file]);
  }
  await pg.exec(await read("db", "supabase.sql"));
  await pg.exec("RESET search_path");
}
// Production rows whose ids, emails and codes are reused in staging with different content.
export async function seedProductionRows(pg: PGlite) {
  await pg.exec(`
    INSERT INTO ibvs.organizations(id,name) VALUES ('stg-iraq','PRODUCTION organisation');
    INSERT INTO ibvs."user"(id,name,email) VALUES ('shared-user','PRODUCTION Person','shared@staging.ibvs.invalid');
    INSERT INTO ibvs.organization_members(organization_id,user_id,role) VALUES ('stg-iraq','shared-user','admin');
    INSERT INTO ibvs.billboard_structures(id,organization_id,code,city) VALUES ('shared-structure','stg-iraq','SHARED-S','Basra');
    INSERT INTO ibvs.billboard_faces(id,organization_id,structure_id,code,description) VALUES ('shared-face','stg-iraq','shared-structure','SHARED-001','PRODUCTION face');
    INSERT INTO ibvs.evidence_objects(key,bytes,sha256,data) VALUES ('00000000-0000-4000-8000-000000000001/front/original-${"a".repeat(64)}', 4, '${"a".repeat(64)}', '\\x70726f64');`);
}
export async function runProvision(pg: PGlite) {
  try {
    await pg.exec(await read("db", "staging", "provision-staging.sql"));
  } catch (error) {
    // psql with ON_ERROR_STOP ends the session, which rolls the open transaction back; do the same here.
    await pg.exec("ROLLBACK").catch(() => {});
    throw error;
  }
}
export const SEED_STAGING_ORGS = () => read("db", "staging", "seed-organizations.sql");

// Production built in the REAL manual order (docs/ops/db-020-021-recovery.md): migrations 001..006, then
// db/supabase.sql, then db/manual/apply-*.sql (which carry migrations 007..021). Functions created after
// supabase.sql keep the default PUBLIC EXECUTE, which is the situation audit finding 3 describes.
export async function buildProductionRealOrder(pg: PGlite) {
  await pg.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE ROLE authenticator NOLOGIN;
    CREATE SCHEMA extensions;
    CREATE ROLE ibvs_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    CREATE SCHEMA ibvs;
    SET search_path = ibvs, extensions, public;
    CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());`);
  const dir = path.join(ROOT, "db", "migrations");
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql") && /^00[1-6]_/.test(f)).sort()) {
    await pg.exec(await readFile(path.join(dir, file), "utf8"));
    await pg.query("INSERT INTO schema_migrations(name) VALUES($1)", [file]);
  }
  await pg.exec(await read("db", "supabase.sql"));
  await pg.exec("SET search_path = ibvs, extensions, public");
  const manual = path.join(ROOT, "db", "manual");
  for (const file of (await readdir(manual)).filter((f) => f.endsWith(".sql")).sort()) await pg.exec(await readFile(path.join(manual, file), "utf8"));
  await pg.exec("RESET search_path");
}
