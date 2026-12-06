/* eslint-disable @typescript-eslint/no-explicit-any -- catalog rows and the app's loosely typed service results */
// Shared, connection-agnostic logic for the staging schema isolation kit.
// Nothing here opens a connection or reads a credential: callers pass a `Conn`. Used by
// staging-migrate.ts, staging-verify-isolation.ts, staging-setup (Node runner) and the PGlite tests.
import { createHash, pbkdf2Sync, randomBytes, createHmac } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

export const PRODUCTION_SCHEMA = "ibvs";
export const PRODUCTION_ROLE = "ibvs_app";
export const STAGING_SCHEMA = "ibvs_staging";
export const STAGING_ROLE = "ibvs_staging_app";
export const STAGING_ROLE_CONNECTION_LIMIT = 3;
// Different from the production migration runner's lock key (727001) so the two never block each other.
export const STAGING_LOCK_KEY = 727002;
// Tables the application writes to but whose migrations (007-009) grant nothing to the application role.
export const SUPPLEMENTAL_GRANT_TABLES = ["face_dimensions", "advertisers", "advertiser_confirmations", "brand_observations"] as const;
export const SUPPLEMENTAL_GRANT_VIEWS = ["effective_face_dimensions", "current_face_advertiser"] as const;

export interface Conn {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
  // Simple-protocol execution of one or more statements; results are discarded.
  exec(sql: string): Promise<unknown>;
}
export const qi = (name: string) => `"${name.replace(/"/g, '""')}"`;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

// ---------------------------------------------------------------------------------------------
// 1. Rewriting production migrations for staging (the production files are never edited).
// ---------------------------------------------------------------------------------------------
// A preceding `$` is allowed so that text right after a dollar-quote tag ($tag$ibvs.t) is rewritten and guarded.
const NOT_AFTER = String.raw`(?<![\w.@-])`;
// A single hyphen after the name (IBVS-006) is not a SQL token; a double hyphen starts a comment, so ibvs-- is a reference.
const NOT_BEFORE = String.raw`(?![\w"]|-(?!-))`;
// Every hardcoded reference to the production role or schema becomes the staging one.
// Unquoted identifiers fold to lower case in PostgreSQL, so IBVS. and Ibvs_App are the same objects: matching is
// case-insensitive. The text is rewritten wherever it occurs, including inside dollar-quoted bodies and string
// literals (the migrations have no unrelated text that looks like these names).
export function rewriteForStaging(sql: string): string {
  return sql
    .replace(/\bibvs_app\b/gi, STAGING_ROLE)
    .replace(new RegExp(`${NOT_AFTER}"ibvs"(?!\\w)`, "g"), `"${STAGING_SCHEMA}"`)
    .replace(new RegExp(`${NOT_AFTER}ibvs${NOT_BEFORE}`, "gi"), STAGING_SCHEMA);
}
// Defence in depth: after rewriting, no standalone production name may remain.
export function productionReferences(sql: string): string[] {
  // Standalone names (any case, quoted or not), the production role, and database-qualified forms such as
  // public.ibvs.t or "db"."ibvs"."t", which cannot be rewritten safely and therefore stop the run.
  const found = sql.match(new RegExp(`(${NOT_AFTER}"?ibvs"?${NOT_BEFORE}|\\bibvs_app\\b|[\\w"]\\."?ibvs"?\\.(?=["\\w]))`, "gi")) ?? [];
  return found;
}
export function assertNoProductionReference(name: string, sql: string) {
  const refs = productionReferences(sql);
  if (refs.length) throw new Error(`${name}: ${refs.length} production reference(s) remain after rewriting; refusing to run`);
}
export function assertTargetSchema(schema: string) {
  if (schema !== STAGING_SCHEMA) throw new Error(`Refusing: the target schema must be exactly ${STAGING_SCHEMA}`);
}

export type PlanStep = {
  name: string;
  kind: "migration" | "spatial" | "grants";
  sql: string;
  rewrites: number;
  searchPath: string;
};
const countRewrites = (before: string) => productionReferences(before).length;

// What db/supabase.sql contributes, for staging: grants mirror production; the parts that touch shared
// objects (the public.rls_auto_enable REVOKE) and role management (ALTER ROLE ... SET, owned by the
// provisioning script) are removed, and tests assert both removals.
export function stagingGrantSql(supabaseSql: string): string {
  let sql = supabaseSql;
  const rls = sql.indexOf("-- Supabase's automatic RLS");
  if (rls >= 0) sql = sql.slice(0, rls);
  sql = sql
    .split("\n")
    .filter((line) => !/^ALTER ROLE ibvs_app SET search_path/.test(line))
    .join("\n");
  const rewritten = rewriteForStaging(sql);
  const prefix = `-- staging grants, derived from db/supabase.sql (additive, like production: migrations 013-020 grant their own tables)
DO $g$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    REVOKE ALL ON SCHEMA ${STAGING_SCHEMA} FROM service_role;
    REVOKE ALL ON ALL TABLES IN SCHEMA ${STAGING_SCHEMA} FROM service_role;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${STAGING_SCHEMA} FROM service_role;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${STAGING_SCHEMA} FROM service_role;
  END IF;
END $g$;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${STAGING_SCHEMA} FROM PUBLIC, anon, authenticated;
`;
  const supplement = `
-- Supplement for finding F11: migrations 007-009 grant nothing to the application role (and db/supabase.sql runs
-- before them on the manual path), so the append-only tables the app writes to would be unusable. Staging gets the
-- same append-only pattern (SELECT, INSERT; no UPDATE/DELETE/TRUNCATE) on exactly these tables.
GRANT SELECT, INSERT ON ${SUPPLEMENTAL_GRANT_TABLES.map((t) => `${STAGING_SCHEMA}.${t}`).join(", ")} TO ${STAGING_ROLE};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${STAGING_SCHEMA} TO ${STAGING_ROLE};
`;
  return prefix + rewritten + supplement;
}

export async function buildPlan(rootDir: string): Promise<PlanStep[]> {
  const steps: PlanStep[] = [];
  const dir = path.join(rootDir, "db", "migrations");
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    const original = await readFile(path.join(dir, file), "utf8");
    const sql = rewriteForStaging(original);
    assertNoProductionReference(file, sql);
    steps.push({ name: file, kind: "migration", sql, rewrites: countRewrites(original), searchPath: STAGING_SCHEMA });
  }
  const spatial = (await readFile(path.join(rootDir, "db", "spatial.sql"), "utf8"))
    .split("\n")
    // The extension is shared and must already exist; this runner never installs an extension.
    .filter((line) => !/^CREATE EXTENSION/i.test(line.trim()))
    .join("\n");
  assertNoProductionReference("spatial.sql", spatial);
  steps.push({ name: "spatial.sql", kind: "spatial", sql: spatial, rewrites: 0, searchPath: `${STAGING_SCHEMA}, extensions, public` });
  const supabase = await readFile(path.join(rootDir, "db", "supabase.sql"), "utf8");
  const grants = stagingGrantSql(supabase);
  assertNoProductionReference("supabase.sql (staging grants)", grants);
  if (/rls_auto_enable/.test(grants)) throw new Error("staging grants must not touch public.rls_auto_enable");
  steps.push({ name: "supabase.sql (staging grants)", kind: "grants", sql: grants, rewrites: countRewrites(supabase), searchPath: STAGING_SCHEMA });
  return steps;
}
export function describePlan(plan: PlanStep[]) {
  return plan.map((s, i) => `${String(i + 1).padStart(2)}. ${s.kind.padEnd(9)} ${s.name}  (search_path=${s.searchPath}; ${s.rewrites} name rewrite(s))`);
}

// ---------------------------------------------------------------------------------------------
// 2. Metadata-only fingerprint of schema ibvs (catalog queries only; no business table is read).
// ---------------------------------------------------------------------------------------------
const NS = `(SELECT oid FROM pg_namespace WHERE nspname='${PRODUCTION_SCHEMA}')`;
const FINGERPRINT_QUERIES: Record<string, string> = {
  schema: `SELECT nspname, pg_get_userbyid(nspowner) owner, nspacl::text acl FROM pg_namespace WHERE nspname='${PRODUCTION_SCHEMA}'`,
  relations: `SELECT c.relname, c.relkind, pg_get_userbyid(c.relowner) owner, c.relacl::text acl, c.reloptions::text opts, c.relrowsecurity rls, c.relforcerowsecurity frls, c.relpersistence per FROM pg_class c WHERE c.relnamespace=${NS} ORDER BY c.relname`,
  columns: `SELECT c.relname, a.attnum, a.attname, format_type(a.atttypid,a.atttypmod) typ, a.attnotnull nn, pg_get_expr(d.adbin,d.adrelid) def, a.attgenerated gen, a.attidentity ident, a.attacl::text acl FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE c.relnamespace=${NS} AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum`,
  constraints: `SELECT c.relname, k.conname, k.contype, pg_get_constraintdef(k.oid) def FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace=${NS} ORDER BY c.relname,k.conname`,
  indexes: `SELECT c.relname, pg_get_indexdef(i.indexrelid) def FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid WHERE c.relnamespace=${NS} ORDER BY 2`,
  triggers: `SELECT c.relname, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid) def FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace=${NS} AND NOT t.tgisinternal ORDER BY c.relname,t.tgname`,
  functions: `SELECT p.proname, pg_get_function_identity_arguments(p.oid) args, p.prokind, pg_get_userbyid(p.proowner) owner, p.proacl::text acl, p.proconfig::text cfg, p.prosecdef secdef, CASE WHEN p.prokind IN ('f','p') THEN pg_get_functiondef(p.oid) END def FROM pg_proc p WHERE p.pronamespace=${NS} ORDER BY 1,2`,
  types: `SELECT t.typname, t.typtype, pg_get_userbyid(t.typowner) owner, t.typacl::text acl FROM pg_type t WHERE t.typnamespace=${NS} AND t.typrelid=0 AND t.typelem=0 ORDER BY 1`,
  sequences: `SELECT c.relname, s.seqtypid::regtype::text typ, s.seqstart, s.seqincrement, s.seqmax, s.seqmin, s.seqcycle FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid WHERE c.relnamespace=${NS} ORDER BY 1`,
  views: `SELECT c.relname, pg_get_viewdef(c.oid) def FROM pg_class c WHERE c.relnamespace=${NS} AND c.relkind IN ('v','m') ORDER BY 1`,
  policies: `SELECT c.relname, p.polname, p.polcmd, p.polroles::text roles, pg_get_expr(p.polqual,p.polrelid) q, pg_get_expr(p.polwithcheck,p.polrelid) w FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid WHERE c.relnamespace=${NS} ORDER BY 1,2`,
  default_acl: `SELECT pg_get_userbyid(d.defaclrole) r, d.defaclobjtype, d.defaclacl::text acl FROM pg_default_acl d WHERE d.defaclnamespace=${NS} ORDER BY 1,2`,
  production_role: `SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconnlimit, rolconfig::text cfg, rolvaliduntil::text FROM pg_roles WHERE rolname='${PRODUCTION_ROLE}'`,
  production_role_settings: `SELECT s.setconfig::text FROM pg_db_role_setting s JOIN pg_roles r ON r.oid=s.setrole WHERE r.rolname='${PRODUCTION_ROLE}' ORDER BY 1`,
  production_role_members: `SELECT g.rolname grp, m.rolname member, a.admin_option FROM pg_auth_members a JOIN pg_roles g ON g.oid=a.roleid JOIN pg_roles m ON m.oid=a.member WHERE g.rolname='${PRODUCTION_ROLE}' OR m.rolname='${PRODUCTION_ROLE}' ORDER BY 1,2`,
};
export type Fingerprint = { hash: string; counts: Record<string, number>; parts: Record<string, string> };
export async function fingerprintProduction(conn: Conn): Promise<Fingerprint> {
  const parts: Record<string, string> = {};
  const counts: Record<string, number> = {};
  for (const [name, sql] of Object.entries(FINGERPRINT_QUERIES)) {
    const { rows } = await conn.query(sql);
    counts[name] = rows.length;
    parts[name] = sha(JSON.stringify(rows));
  }
  return { hash: sha(JSON.stringify(parts)), counts, parts };
}
export function diffFingerprints(a: Fingerprint, b: Fingerprint) {
  return Object.keys(a.parts).filter((k) => a.parts[k] !== b.parts[k]);
}

// ---------------------------------------------------------------------------------------------
// 3. Applying the plan to ibvs_staging, in one transaction, guarded by the production fingerprint.
// ---------------------------------------------------------------------------------------------
export type MigrateOptions = { allowMissingProduction?: boolean; log?: (line: string) => void };
export type MigrateSummary = {
  applied: string[];
  skipped: string[];
  spatial: "applied" | "skipped (postgis not installed)";
  grants: "applied";
  stagingObjects: Record<string, number>;
  fingerprintUnchanged: true;
  productionObjectCount: number;
};
export async function stagingMigrate(conn: Conn, plan: PlanStep[], options: MigrateOptions = {}): Promise<MigrateSummary> {
  const log = options.log ?? (() => {});
  await conn.exec("BEGIN ISOLATION LEVEL REPEATABLE READ");
  try {
    const [who] = (await conn.query("SELECT current_user AS u")).rows;
    if ([STAGING_ROLE, PRODUCTION_ROLE].includes(who.u)) throw new Error(`Run staging-migrate with the administrative role, not ${who.u}`);
    const [schema] = (await conn.query(`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}'`)).rows;
    if (!schema) throw new Error(`Schema ${STAGING_SCHEMA} does not exist; run db/staging/provision-staging.sql first`);
    if (schema.owner !== who.u) throw new Error(`Schema ${STAGING_SCHEMA} is owned by another role; run as its owner`);
    const [role] = (await conn.query(`SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname='${STAGING_ROLE}'`)).rows;
    if (!role) throw new Error(`Role ${STAGING_ROLE} does not exist; run db/staging/provision-staging.sql first`);
    if (role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolreplication || role.rolbypassrls)
      throw new Error(`Role ${STAGING_ROLE} has elevated attributes; refusing`);
    const prodPresent = (await conn.query(`SELECT 1 FROM pg_namespace WHERE nspname='${PRODUCTION_SCHEMA}'`)).rows.length > 0;
    if (!prodPresent && !options.allowMissingProduction) throw new Error("Schema ibvs was not found: this does not look like the IBVS database");
    const before = await fingerprintProduction(conn);
    log(`production fingerprint taken (${Object.values(before.counts).reduce((a, b) => a + b, 0)} catalog rows, ${before.counts.relations} relations, ${before.counts.functions} functions)`);

    await conn.query("SELECT pg_advisory_xact_lock($1)", [STAGING_LOCK_KEY]);
    await conn.exec(`CREATE TABLE IF NOT EXISTS ${STAGING_SCHEMA}.schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const recorded = new Set((await conn.query(`SELECT name FROM ${STAGING_SCHEMA}.schema_migrations`)).rows.map((r) => r.name as string));
    const known = new Set(plan.filter((s) => s.kind === "migration").map((s) => s.name));
    // "seed:..." rows are completion markers written by the setup after a finished seed; they are not migrations.
    for (const name of recorded) if (!known.has(name) && !name.startsWith("seed:")) throw new Error(`Unexpected migration recorded in ${STAGING_SCHEMA}: ${name}`);

    const summary: MigrateSummary = { applied: [], skipped: [], spatial: "skipped (postgis not installed)", grants: "applied", stagingObjects: {}, fingerprintUnchanged: true, productionObjectCount: before.counts.relations };
    for (const step of plan) {
      assertNoProductionReference(step.name, step.sql);
      if (step.kind === "migration") {
        if (recorded.has(step.name)) {
          summary.skipped.push(step.name);
          continue;
        }
        await conn.exec(`SET LOCAL search_path = ${step.searchPath}`);
        await conn.exec(step.sql);
        await conn.query(`INSERT INTO ${STAGING_SCHEMA}.schema_migrations(name) VALUES($1)`, [step.name]);
        summary.applied.push(step.name);
      } else if (step.kind === "spatial") {
        const postgis = (await conn.query("SELECT 1 FROM pg_extension WHERE extname='postgis'")).rows.length > 0;
        if (postgis) {
          await conn.exec(`SET LOCAL search_path = ${step.searchPath}`);
          await conn.exec(step.sql);
          summary.spatial = "applied";
        }
      } else {
        for (const r of ["anon", "authenticated"])
          if (!(await conn.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [r])).rows.length)
            throw new Error(`Role ${r} not found: db/supabase.sql expects a Supabase database`);
        await conn.exec(`SET LOCAL search_path = ${step.searchPath}`);
        await conn.exec(step.sql);
      }
      log(`${step.kind} ${step.name}: done`);
    }
    await conn.exec("RESET search_path");
    const after = await fingerprintProduction(conn);
    const changed = diffFingerprints(before, after);
    if (before.hash !== after.hash) throw new Error(`Production schema fingerprint changed (${changed.join(", ")}); rolling back`);
    const { rows } = await conn.query(
      `SELECT CASE c.relkind WHEN 'r' THEN 'tables' WHEN 'v' THEN 'views' WHEN 'S' THEN 'sequences' WHEN 'i' THEN 'indexes' ELSE 'other' END kind, count(*)::int n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='${STAGING_SCHEMA}' GROUP BY 1 ORDER BY 1`,
    );
    for (const r of rows) summary.stagingObjects[r.kind] = r.n;
    const [fn] = (await conn.query(`SELECT count(*)::int n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='${STAGING_SCHEMA}'`)).rows;
    summary.stagingObjects.functions = fn.n;
    await conn.exec("COMMIT");
    return summary;
  } catch (error) {
    await conn.exec("ROLLBACK").catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// 4. Isolation inspection: effective-privilege functions and catalog metadata ONLY.
//    No statement here reads a production business table or tries to change anything.
// ---------------------------------------------------------------------------------------------
export type Status = "pass" | "fail" | "skip" | "info" | "warn";
export type Result = { group: string; name: string; status: Status; detail: string };
export class Checks {
  results: Result[] = [];
  add(group: string, name: string, status: Status, detail = "") {
    this.results.push({ group, name, status, detail });
  }
  ok(group: string, name: string, cond: boolean, detail = "") {
    this.add(group, name, cond ? "pass" : "fail", detail);
  }
  zero(group: string, name: string, count: number, offenders: string[] = [], checked?: number) {
    this.add(group, name, count === 0 ? "pass" : "fail", count === 0 ? (checked === undefined ? "none" : `0 of ${checked}`) : `${count} found: ${offenders.slice(0, 8).join(", ")}`);
  }
  counts() {
    const c = { pass: 0, fail: 0, skip: 0, info: 0, warn: 0 };
    for (const r of this.results) c[r.status]++;
    return c;
  }
  get failed() {
    return this.results.some((r) => r.status === "fail");
  }
}
export function renderReport(checks: Checks): string {
  const lines: string[] = [];
  let group = "";
  for (const r of checks.results) {
    if (r.group !== group) {
      group = r.group;
      lines.push("", `[${group}]`);
    }
    lines.push(`  ${r.status.toUpperCase().padEnd(4)}  ${r.name}${r.detail ? `  - ${r.detail}` : ""}`);
  }
  const c = checks.counts();
  lines.push("", `RESULT: ${c.fail ? "FAIL" : "PASS"}  pass=${c.pass} fail=${c.fail} warn=${c.warn} skip=${c.skip} info=${c.info}`);
  return lines.join("\n");
}

const REL_PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const COL_PRIVS = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];
const RELKINDS = "('r','p','v','m','f')";
async function agg(conn: Conn, sql: string, params: unknown[]) {
  const { rows } = await conn.query(sql, params);
  return { n: Number(rows[0]?.n ?? 0), names: (rows[0]?.names ?? []) as string[] };
}

// Evaluates, for `subject`, every object that exists in schema ibvs. The same function runs from the admin
// connection (subject named explicitly) and from the role's own session (subject = current_user).
export async function inspectProductionAccess(conn: Conn, subject: string, c: Checks, group: string) {
  const [inv] = (
    await conn.query(
      `SELECT (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace=${NS} AND c.relkind IN ('r','p','v','m','f')) rels,
              (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace=${NS} AND c.relkind='S') seqs,
              (SELECT count(*)::int FROM pg_proc p WHERE p.pronamespace=${NS}) fns,
              (SELECT count(*)::int FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid WHERE c.relnamespace=${NS} AND c.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped) cols`,
    )
  ).rows;
  c.add(group, `production inventory evaluated (catalog, by object id)`, "info", `${inv.rels} tables/views, ${inv.cols} columns, ${inv.seqs} sequences, ${inv.fns} functions in schema ibvs`);
  c.ok(group, "schema ibvs exists to be checked", inv.rels > 0 || inv.fns > 0, inv.rels === 0 ? "no objects found; was the right database used?" : "");
  const usage = await agg(conn, `SELECT has_schema_privilege($1::name, '${PRODUCTION_SCHEMA}', 'USAGE')::int n`, [subject]);
  const create = await agg(conn, `SELECT has_schema_privilege($1::name, '${PRODUCTION_SCHEMA}', 'CREATE')::int n`, [subject]);
  c.zero(group, "no USAGE on schema ibvs", usage.n);
  c.zero(group, "no CREATE on schema ibvs", create.n);
  for (const p of REL_PRIVS) {
    const r = await agg(
      conn,
      `SELECT count(*)::int n, (array_agg(c.relname ORDER BY c.relname))[1:8] names FROM pg_class c WHERE c.relnamespace=${NS} AND c.relkind IN ${RELKINDS} AND has_table_privilege($1::name, c.oid, '${p}')`,
      [subject],
    );
    c.zero(group, `no ${p} on any ibvs table/view`, r.n, r.names, inv.rels);
  }
  for (const p of COL_PRIVS) {
    const r = await agg(
      conn,
      `SELECT count(*)::int n, (array_agg(c.relname||'.'||a.attname ORDER BY c.relname,a.attnum))[1:8] names FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid WHERE c.relnamespace=${NS} AND c.relkind IN ${RELKINDS} AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege($1::name, c.oid, a.attnum, '${p}')`,
      [subject],
    );
    c.zero(group, `no column-level ${p} on any ibvs column`, r.n, r.names, inv.cols);
  }
  for (const p of ["USAGE", "SELECT", "UPDATE"]) {
    const r = await agg(
      conn,
      `SELECT count(*)::int n, (array_agg(c.relname ORDER BY c.relname))[1:8] names FROM pg_class c WHERE c.relnamespace=${NS} AND c.relkind='S' AND CASE WHEN c.relkind='S' THEN has_sequence_privilege($1::name, c.oid, '${p}') END`,
      [subject],
    );
    c.zero(group, `no ${p} on any ibvs sequence`, r.n, r.names, inv.seqs);
  }
  const fns = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(p.proname ORDER BY p.proname))[1:8] names FROM pg_proc p WHERE p.pronamespace=${NS} AND has_function_privilege($1::name, p.oid, 'EXECUTE')`,
    [subject],
  );
  if (usage.n === 0 && create.n === 0 && fns.n > 0)
    c.add(group, "ibvs functions executable through the default PUBLIC EXECUTE", "info", `${fns.n}: ${fns.names.join(", ")}; unreachable without USAGE on schema ibvs, which this role lacks`);
  else c.zero(group, "no EXECUTE on any ibvs function", fns.n, fns.names, inv.fns);
  const types = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(t.typname ORDER BY t.typname))[1:8] names FROM pg_type t WHERE t.typnamespace=${NS} AND t.typrelid=0 AND t.typelem=0 AND has_type_privilege($1::name, t.oid, 'USAGE')`,
    [subject],
  );
  c.add(group, "ibvs standalone types with USAGE", "info", `${types.n} (types are PUBLIC-usable by default but unreachable without schema USAGE)`);
}

// Sweeps the whole database for ways the role could reach ibvs data indirectly: relations outside ibvs_staging it can
// read or write, views (directly or through other views) built on ibvs relations, and SECURITY DEFINER functions it
// can execute. Other extension-owned objects and system schemas are excluded.
//
// Default allow-list (PostGIS / pg_stat_statements objects that are normal on Supabase). An entry is NOT trusted by name: it is
// trusted only after the catalogs confirm the object is owned by the expected extension (pg_depend deptype 'e' -> pg_extension),
// lives in the expected schema, has the expected relkind, and the role's effective privileges on it are read-only. Anything else
// (a same-named ordinary table, the wrong extension, missing metadata, a query error) FAILS CLOSED.
export const DEFAULT_ALLOW_SPEC: Record<string, { ext: string; kinds: string[] }> = {
  "public.spatial_ref_sys": { ext: "postgis", kinds: ["r"] },
  "public.geometry_columns": { ext: "postgis", kinds: ["v"] },
  "public.geography_columns": { ext: "postgis", kinds: ["v"] },
  "extensions.spatial_ref_sys": { ext: "postgis", kinds: ["r"] },
  "extensions.geometry_columns": { ext: "postgis", kinds: ["v"] },
  "extensions.geography_columns": { ext: "postgis", kinds: ["v"] },
  "extensions.pg_stat_statements": { ext: "pg_stat_statements", kinds: ["v"] },
  "extensions.pg_stat_statements_info": { ext: "pg_stat_statements", kinds: ["v"] },
};
export const DEFAULT_SWEEP_ALLOW = Object.keys(DEFAULT_ALLOW_SPEC);

export type DefaultAllowFacts = { schema: string; rel: string; kind: string; exts: string[] | null | undefined; writable: boolean | null | undefined };
// Pure decision (catalog facts in, verdict out). Exact, case-sensitive names: a quoted "Spatial_Ref_Sys" is a different object.
export function verifyDefaultAllow(f: DefaultAllowFacts): { ok: true; detail: string } | { ok: false; reason: string } {
  const spec = DEFAULT_ALLOW_SPEC[`${f.schema}.${f.rel}`];
  if (!spec) return { ok: false, reason: "not a default allow-list entry" };
  if (!f.exts || f.exts.length === 0) return { ok: false, reason: `not owned by any extension (expected ${spec.ext}); a same-named ordinary object is not trusted` };
  if (f.exts.length !== 1 || f.exts[0] !== spec.ext) return { ok: false, reason: `owned by extension ${f.exts.join("+")}, expected ${spec.ext}` };
  if (!spec.kinds.includes(f.kind)) return { ok: false, reason: `relkind '${f.kind}', expected '${spec.kinds.join("' or '")}'` };
  if (f.writable !== false) return { ok: false, reason: f.writable === true ? "the role holds INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER on it (must be read-only)" : "privileges could not be determined" };
  return { ok: true, detail: `${f.schema}.${f.rel} (verified: extension ${spec.ext}, relkind ${f.kind}, read-only)` };
}

// -AllowReadableRelations entries: `schema.name` for relations (name based, owner supplied, reported verbatim) or
// `schema.fn(argtypes)` for functions (full identity, resolved by the database; a bare name never allow-lists a function).
export type AllowEntry = { raw: string; kind: "relation" | "function"; key: string };
const IDENT = "[A-Za-z_][A-Za-z0-9_$]*";
const RELATION_ENTRY = new RegExp(`^(${IDENT})\\.(${IDENT})$`);
const FUNCTION_ENTRY = new RegExp(`^(${IDENT})\\.(${IDENT})\\(([A-Za-z0-9_ .,\\[\\]]*)\\)$`);
// Splits on commas that are outside parentheses (so `public.f(int,text)` stays one entry).
export function splitAllowList(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of input) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}
export function parseAllowEntry(raw: string): AllowEntry {
  const text = raw.trim();
  if (RELATION_ENTRY.test(text)) return { raw: text, kind: "relation", key: text.toLowerCase() };
  const m = FUNCTION_ENTRY.exec(text);
  if (m) {
    const parts = m[3].trim() === "" ? [] : m[3].split(",").map((a) => a.trim().replace(/\s+/g, " "));
    if (parts.some((a) => a === "")) throw new Error(`Invalid allow entry '${text}': empty argument type.`);
    return { raw: text, kind: "function", key: `${m[1]}.${m[2]}(${parts.join(", ")})`.toLowerCase() };
  }
  throw new Error(`Invalid allow entry '${text}': use schema.name for a relation, or schema.fn(argtypes) for a function (full identity, e.g. public.fn(integer,text); fn() for no arguments).`);
}
export const parseAllowEntries = (entries: string[]): AllowEntry[] => entries.flatMap(splitAllowList).map(parseAllowEntry);

export const DEFINER_REVIEW_CHECKLIST = [
  "Review each SECURITY DEFINER function above before approving it (nothing is allow-listed automatically):",
  "  1. Owner: is it a role you expect? A superuser / BYPASSRLS owner, or one that can reach ibvs, makes the function a path to production data.",
  "  2. Purpose: do you know what it is for (read its definition as the administrator; this report prints only a length and the first comment line)?",
  "  3. search_path: is it pinned (SET search_path on the function)? An unpinned definer can be hijacked through objects the staging role can create or shadow.",
  "  4. Grantees: who may EXECUTE it (PUBLIC or the staging role are the exposure)? Prefer REVOKE EXECUTE ... FROM PUBLIC over allow-listing.",
  "  Supabase-managed helpers (event-trigger / RLS helpers) can appear here; review each one individually. None is allow-listed by default.",
  "  To approve one: -AllowReadableRelations 'schema.fn(argtypes)' (full identity as printed above; a bare name is rejected).",
].join("\n");

type DefinerRow = {
  oid: string | number;
  schema: string;
  name: string;
  identity_args: string;
  arg_types: string;
  owner: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  owner_reaches: boolean;
  mentions: boolean;
  lang: string;
  src_len: number;
  sp: string | null;
  comment1: string;
  grantees: string[] | null;
};
const definerId = (d: DefinerRow) => `${d.schema}.${d.name}(${d.arg_types})`;
export function describeDefiner(d: DefinerRow, subject: string): string {
  const grantees = d.grantees ?? [];
  const exposure = grantees.includes("PUBLIC") ? " [PUBLIC]" : grantees.includes(subject) ? ` [${subject}]` : "";
  const comment = d.comment1 ? JSON.stringify(d.comment1.slice(0, 80)) : "(none)";
  return `${definerId(d)} oid=${d.oid} owner=${d.owner} (superuser=${d.rolsuper}, bypassrls=${d.rolbypassrls}, owner_reaches_ibvs=${d.owner_reaches}) language=${d.lang} EXECUTE_grantees=${grantees.join(",") || "(none)"}${exposure} search_path=${d.sp ? "pinned (" + d.sp.slice(12) + ")" : "NOT PINNED"} source_chars=${d.src_len} refers_to_ibvs=${d.mentions} comment=${comment}`;
}

export async function inspectDatabaseSweep(conn: Conn, subject: string, c: Checks, group: string, extraAllow: string[] = []) {
  const entries = parseAllowEntries(extraAllow);
  const relAllow = new Set(entries.filter((e) => e.kind === "relation").map((e) => e.key));
  const fnEntries = entries.filter((e) => e.kind === "function");
  const outsideNoExt = `c.relnamespace<>(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND c.relnamespace<>${NS}
    AND c.relnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname IN ('pg_catalog','information_schema') OR nspname LIKE 'pg\\_toast%' OR nspname LIKE 'pg\\_temp%')`;
  const outside = `${outsideNoExt}
    AND NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid='pg_class'::regclass AND e.objid=c.oid AND e.deptype='e')`;
  if (entries.length) c.add(group, "owner-supplied -AllowReadableRelations entries (verbatim; name based for relations, full identity for functions)", "info", entries.map((e) => e.raw).join(", "));
  const exposing = await agg(
    conn,
    `WITH RECURSIVE deps(oid) AS (
       SELECT c.oid FROM pg_class c WHERE c.relnamespace=${NS} AND c.relkind IN ('r','p','v','m','f')
       UNION
       SELECT r.ev_class FROM pg_depend d JOIN pg_rewrite r ON r.oid=d.objid JOIN deps ON d.refobjid=deps.oid
        WHERE d.classid='pg_rewrite'::regclass AND d.refclassid='pg_class'::regclass AND r.ev_class<>d.refobjid)
     SELECT count(*)::int n, (array_agg(n.nspname||'.'||c.relname||' (owner '||pg_get_userbyid(c.relowner)||')' ORDER BY c.relname))[1:8] names
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN deps ON deps.oid=c.oid
      WHERE ${outside} AND c.relkind IN ('v','m') AND has_table_privilege($1::name, c.oid, 'SELECT')
        AND NOT COALESCE((SELECT bool_or(o='security_invoker=true') FROM unnest(c.reloptions) o), false)`,
    [subject],
  );
  c.zero(group, "no view outside ibvs/ibvs_staging that exposes ibvs data (direct or through other views) is readable", exposing.n, exposing.names);
  // Relations: extension-owned ones are normally excluded, but a DEFAULT allow-list name is looked at whatever owns it.
  const relName = "no table, view, materialized view or foreign table outside ibvs_staging is readable or writable (unless allow-listed with -AllowReadableRelations)";
  let relationRows: Record<string, unknown>[];
  try {
    relationRows = (
      await conn.query(
        `SELECT n.nspname AS schema, c.relname AS rel, c.relkind AS kind, n.nspname||'.'||c.relname AS name,
                (SELECT array_agg(e.extname::text ORDER BY e.extname) FROM pg_depend d JOIN pg_extension e ON d.refclassid='pg_extension'::regclass AND e.oid=d.refobjid
                  WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e') AS exts,
                has_table_privilege($1::name, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS legacy_hit,
                (has_any_column_privilege($1::name, c.oid, 'INSERT,UPDATE,REFERENCES') OR has_table_privilege($1::name, c.oid, 'DELETE,TRUNCATE,TRIGGER')) AS writable
           FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE ${outsideNoExt} AND c.relkind IN ('r','p','v','m','f')
            AND (has_table_privilege($1::name, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege($1::name, c.oid, 'INSERT,UPDATE,REFERENCES') OR has_table_privilege($1::name, c.oid, 'DELETE,TRUNCATE,TRIGGER'))
          ORDER BY 1, 2`,
        [subject],
      )
    ).rows;
  } catch (error) {
    c.add(group, relName, "fail", `relations could not be evaluated, default allow-list not trusted (fail closed): ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    return;
  }
  const unlisted: string[] = [];
  const listed: string[] = [];
  for (const r of relationRows) {
    const name = String(r.name);
    const isDefault = Object.prototype.hasOwnProperty.call(DEFAULT_ALLOW_SPEC, name);
    const exts = (r.exts as string[] | null) ?? null;
    if (relAllow.has(name.toLowerCase())) listed.push(name);
    else if (isDefault) {
      const v = verifyDefaultAllow({ schema: String(r.schema), rel: String(r.rel), kind: String(r.kind), exts, writable: r.writable as boolean | null });
      if (v.ok) listed.push(v.detail);
      else unlisted.push(`${name} [${r.kind}] (default allow-list entry NOT trusted: ${v.reason})`);
    } else if (exts && exts.length) continue; // other extension-owned objects are out of scope, as before
    else if (r.legacy_hit) unlisted.push(`${name} [${r.kind}]`);
  }
  c.zero(group, relName, unlisted.length, unlisted);
  c.add(group, "allow-listed readable relations", "info", listed.length ? listed.join(", ") : "none");
  const seqs = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(n.nspname||'.'||c.relname ORDER BY c.relname))[1:8] names FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE ${outside} AND c.relkind='S' AND CASE WHEN c.relkind='S' THEN has_sequence_privilege($1::name, c.oid, 'USAGE,SELECT,UPDATE') END`,
    [subject],
  );
  c.add(group, "sequences outside ibvs_staging the role can use", "info", seqs.n ? `${seqs.n}: ${seqs.names.join(", ")}` : "none");

  // SECURITY DEFINER functions: never allow-listed automatically; only by an explicit full-identity entry.
  const approved = new Set<string>();
  const entryProblems: string[] = [];
  for (const e of fnEntries) {
    try {
      const rows = (await conn.query("SELECT to_regprocedure($1)::oid::text AS oid", [e.raw])).rows;
      if (rows[0]?.oid) approved.add(String(rows[0].oid));
      else entryProblems.push(`${e.raw} (matches no function)`);
    } catch {
      entryProblems.push(`${e.raw} (could not be resolved)`);
    }
  }
  c.zero(group, "every function entry of -AllowReadableRelations resolves to an existing function", entryProblems.length, entryProblems);
  const definers = (
    await conn.query(
      `SELECT p.oid::text AS oid, n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS identity_args, oidvectortypes(p.proargtypes) AS arg_types,
              pg_get_userbyid(p.proowner) AS owner, r.rolsuper, r.rolbypassrls,
              (CASE WHEN p.prokind IN ('f','p') THEN pg_get_functiondef(p.oid) ELSE '' END ~* 'ibvs') AS mentions,
              has_schema_privilege(p.proowner, '${PRODUCTION_SCHEMA}', 'USAGE') AS owner_reaches,
              l.lanname AS lang, length(p.prosrc)::int AS src_len,
              (SELECT x FROM unnest(p.proconfig) x WHERE x LIKE 'search_path=%' LIMIT 1) AS sp,
              split_part(COALESCE(obj_description(p.oid,'pg_proc'),''), E'\\n', 1) AS comment1,
              (SELECT array_agg(DISTINCT CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END) FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.privilege_type='EXECUTE') AS grantees
         FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner JOIN pg_language l ON l.oid=p.prolang
        WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema','${STAGING_SCHEMA}','${PRODUCTION_SCHEMA}') AND n.nspname NOT LIKE 'pg\\_%'
          AND NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid='pg_proc'::regclass AND e.objid=p.oid AND e.deptype='e')
          AND has_function_privilege($1::name, p.oid, 'EXECUTE') ORDER BY 2, 3, 4`,
      [subject],
    )
  ).rows as DefinerRow[];
  const reviewed = definers.filter((d) => !approved.has(String(d.oid)));
  const bad = reviewed.filter((d) => d.mentions || d.owner_reaches);
  const name = "no executable SECURITY DEFINER function that refers to ibvs or whose owner can reach ibvs (unless allow-listed by full identity)";
  if (bad.length === 0) c.add(group, name, "pass", "none");
  else {
    const bareHits = bad.filter((d) => relAllow.has(`${d.schema}.${d.name}`.toLowerCase()));
    const lines = bad.map((d) => `\n    - ${describeDefiner(d, subject)}`);
    const overloads = (d: DefinerRow) => definers.filter((x) => x.schema === d.schema && x.name === d.name).length;
    const bare = bareHits.length ? `\n  A bare name does not allow-list a function (${[...new Set(bareHits.map((d) => `${d.schema}.${d.name}: ${overloads(d)} overload(s)`))].join("; ")}); give schema.fn(argtypes).` : "";
    c.add(group, name, "fail", `${bad.length} found:${lines.join("")}${bare}\n${DEFINER_REVIEW_CHECKLIST.replace(/^/gm, "  ")}`);
  }
  const others = reviewed.filter((d) => !d.mentions && !d.owner_reaches);
  c.add(group, "other executable SECURITY DEFINER functions (review)", others.length ? "warn" : "pass", others.length ? others.slice(0, 8).map((d) => `${definerId(d)} oid=${d.oid} owner=${d.owner} search_path=${d.sp ? "pinned" : "NOT PINNED"}`).join("; ") : "none");
}

const tokens = (searchPath: string) => searchPath.split(",").map((t) => t.trim().replace(/^"|"$/g, ""));
export async function inspectRole(conn: Conn, subject: string, c: Checks, group: string) {
  const [r] = (
    await conn.query(
      `SELECT oid, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin, rolconnlimit, rolinherit, rolconfig FROM pg_roles WHERE rolname=$1`,
      [subject],
    )
  ).rows;
  if (!r) return c.add(group, `role ${subject} exists`, "fail", "not found");
  c.ok(group, "role attributes: NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS, LOGIN", !r.rolsuper && !r.rolcreatedb && !r.rolcreaterole && !r.rolreplication && !r.rolbypassrls && r.rolcanlogin);
  c.ok(group, `connection limit is ${STAGING_ROLE_CONNECTION_LIMIT}`, r.rolconnlimit === STAGING_ROLE_CONNECTION_LIMIT, `rolconnlimit=${r.rolconnlimit}`);
  const config: string[] = r.rolconfig ?? [];
  const setting = (k: string) => config.find((s) => s.startsWith(k + "="))?.slice(k.length + 1);
  const sp = setting("search_path");
  c.ok(group, "role search_path is ibvs_staging first", !!sp && tokens(sp)[0] === STAGING_SCHEMA, `search_path=${sp ?? "(unset)"}`);
  c.ok(group, "role search_path contains no ibvs", !!sp && !tokens(sp).includes(PRODUCTION_SCHEMA));
  for (const k of ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"])
    c.ok(group, `role ${k} is set`, !!setting(k), `${k}=${setting(k) ?? "(unset)"}`);
  const member = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(x.rolname ORDER BY x.rolname))[1:8] names FROM pg_roles x WHERE x.oid<>$1::oid AND pg_has_role($2::name, x.oid, 'MEMBER')`,
    [r.oid, subject],
  );
  c.zero(group, "member of no other role (directly or by inheritance)", member.n, member.names);
  const members = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(m.rolname))[1:8] names FROM pg_auth_members a JOIN pg_roles m ON m.oid=a.member WHERE a.roleid=$1::oid AND NOT (m.oid=(SELECT nspowner FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND COALESCE(to_jsonb(a)->>'inherit_option','false')='false' AND COALESCE(to_jsonb(a)->>'set_option','false')='false')`,
    [r.oid],
  );
  c.zero(group, "no role is a member of it (the creating admin's PG16+ ADMIN OPTION row with INHERIT/SET false is ignored)", members.n, members.names);
  const owned = await agg(
    conn,
    `SELECT ((SELECT count(*) FROM pg_class WHERE relowner=$1::oid)+(SELECT count(*) FROM pg_proc WHERE proowner=$1::oid)+(SELECT count(*) FROM pg_namespace WHERE nspowner=$1::oid))::int n`,
    [r.oid],
  );
  c.zero(group, "owns no table, function or schema (so it can alter or drop nothing)", owned.n);
  const prod = await agg(conn, `SELECT (EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${PRODUCTION_ROLE}'))::int n`, []);
  if (prod.n) {
    const pm = await agg(conn, `SELECT pg_has_role($1::name, '${PRODUCTION_ROLE}', 'MEMBER')::int n`, [subject]);
    c.zero(group, `not a member of ${PRODUCTION_ROLE}`, pm.n);
  }
  const predefined = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(x.rolname ORDER BY x.rolname))[1:8] names FROM pg_roles x WHERE x.rolname LIKE 'pg\\_%' AND pg_has_role($1::name, x.oid, 'USAGE')`,
    [subject],
  );
  c.zero(group, "holds no predefined pg_* role (file/program/data access)", predefined.n, predefined.names);
  const secrets = await agg(
    conn,
    `SELECT (has_table_privilege($1::name,'pg_catalog.pg_authid','SELECT')::int + has_table_privilege($1::name,'pg_catalog.pg_shadow','SELECT')::int) n`,
    [subject],
  );
  c.zero(group, "cannot read pg_authid / pg_shadow (password hashes)", secrets.n);
  const db = await agg(
    conn,
    `SELECT (has_database_privilege($1::name, current_database(), 'CREATE')::int + has_schema_privilege($1::name,'public','CREATE')::int + has_schema_privilege($1::name,'${STAGING_SCHEMA}','CREATE')::int) n`,
    [subject],
  );
  c.zero(group, "no CREATE on the database, on public, or on ibvs_staging (no DDL anywhere)", db.n);
}

// Staging access is what the application needs, and equals what ibvs_app has in production.
export async function inspectStagingAccess(conn: Conn, subject: string, c: Checks, group: string) {
  const usage = await agg(conn, `SELECT has_schema_privilege($1::name, '${STAGING_SCHEMA}', 'USAGE')::int n`, [subject]);
  c.ok(group, "USAGE on schema ibvs_staging", usage.n === 1);
  const [t] = (await conn.query(`SELECT count(*)::int n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='${STAGING_SCHEMA}' AND c.relkind IN ('r','p')`)).rows;
  c.ok(group, "ibvs_staging contains the application tables", t.n >= 20, `${t.n} tables`);
  const noSelect = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(c.relname ORDER BY c.relname))[1:8] names FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='${STAGING_SCHEMA}' AND c.relkind IN ('r','p','v') AND NOT has_table_privilege($1::name, c.oid, 'SELECT')`,
    [subject],
  );
  c.zero(group, "SELECT on every ibvs_staging table and view", noSelect.n, noSelect.names);
  const ddl = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(c.relname ORDER BY c.relname))[1:8] names FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='${STAGING_SCHEMA}' AND c.relkind IN ('r','p') AND (has_table_privilege($1::name, c.oid, 'TRUNCATE') OR has_table_privilege($1::name, c.oid, 'TRIGGER') OR has_table_privilege($1::name, c.oid, 'REFERENCES'))`,
    [subject],
  );
  c.zero(group, "no TRUNCATE / TRIGGER / REFERENCES in ibvs_staging", ddl.n, ddl.names);
  for (const need of ["user", "session", "account", "evidence_objects", "inspections", "assignments"]) {
    const r = await agg(conn, `SELECT (to_regclass('${STAGING_SCHEMA}."${need}"') IS NOT NULL AND has_table_privilege($1::name, to_regclass('${STAGING_SCHEMA}."${need}"'), 'INSERT'))::int n`, [subject]);
    c.ok(group, `INSERT on ibvs_staging.${need}`, r.n === 1);
  }
  for (const need of SUPPLEMENTAL_GRANT_TABLES) {
    const r = await agg(conn, `SELECT (to_regclass('${STAGING_SCHEMA}."${need}"') IS NOT NULL AND has_table_privilege($1::name, to_regclass('${STAGING_SCHEMA}."${need}"'), 'SELECT') AND has_table_privilege($1::name, to_regclass('${STAGING_SCHEMA}."${need}"'), 'INSERT'))::int n`, [subject]);
    c.ok(group, `SELECT and INSERT on ibvs_staging.${need} (append-only, as the app needs)`, r.n === 1);
  }
  for (const view of SUPPLEMENTAL_GRANT_VIEWS) {
    const r = await agg(conn, `SELECT (to_regclass('${STAGING_SCHEMA}."${view}"') IS NOT NULL AND has_table_privilege($1::name, to_regclass('${STAGING_SCHEMA}."${view}"'), 'SELECT'))::int n`, [subject]);
    c.ok(group, `SELECT on view ibvs_staging.${view}`, r.n === 1);
  }
  // The role's session must resolve every application table name to ibvs_staging, never to a stray copy in public.
  const spRow = (await conn.query(
    subject === (await conn.query("SELECT current_user u")).rows[0].u
      ? "SELECT current_setting('search_path') sp"
      : "SELECT (SELECT substring(x FROM 13) FROM pg_db_role_setting s JOIN pg_roles r ON r.oid=s.setrole, unnest(s.setconfig) x WHERE r.rolname=$1 AND x LIKE 'search_path=%' LIMIT 1) sp",
    subject === (await conn.query("SELECT current_user u")).rows[0].u ? [] : [subject],
  )).rows[0];
  const pathTokens = tokens(String(spRow?.sp ?? "")).map((t) => (t === '"$user"' || t === "$user" ? subject : t));
  const shadow = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(t.relname ORDER BY t.relname))[1:8] names FROM pg_class t JOIN pg_namespace ns ON ns.oid=t.relnamespace WHERE ns.nspname='${STAGING_SCHEMA}' AND t.relkind IN ('r','p','v')
       AND COALESCE((SELECT n.nspname FROM unnest($1::text[]) WITH ORDINALITY sp(name, ord) JOIN pg_namespace n ON n.nspname=sp.name JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=t.relname AND c.relkind IN ('r','p','v') ORDER BY sp.ord LIMIT 1), '') <> '${STAGING_SCHEMA}'`,
    [pathTokens],
  );
  c.zero(group, "search_path resolves every application table name to ibvs_staging (a stray copy elsewhere is shadowed)", shadow.n, shadow.names);
  const strays = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(c.relname ORDER BY c.relname))[1:8] names FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','extensions') AND c.relkind IN ('r','p','v') AND c.relname IN (SELECT relname FROM pg_class WHERE relnamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND relkind IN ('r','p'))`,
    [],
  );
  c.add(group, "application-named tables in public/extensions (stray copies)", strays.n ? "warn" : "pass", strays.n ? `${strays.n}: ${strays.names.join(", ")} (shadowed by search_path; never used; consider removing)` : "none");
  for (const immutable of ["audit_events", "source_coordinates", "evidence_objects", "media_verification", "mfa_step_ups", "mfa_step_up_attempts", "site_registrations"]) {
    const r = await agg(conn, `SELECT (to_regclass('${STAGING_SCHEMA}."${immutable}"') IS NOT NULL AND (has_table_privilege($1::name, to_regclass('${STAGING_SCHEMA}."${immutable}"'), 'UPDATE') OR has_table_privilege($1::name, to_regclass('${STAGING_SCHEMA}."${immutable}"'), 'DELETE')))::int n`, [subject]);
    c.zero(group, `append-only: no UPDATE/DELETE on ibvs_staging.${immutable}`, r.n);
  }
  // Parity with production: for every table present in both, the staging role has exactly the privileges ibvs_app has.
  const prod = await agg(conn, `SELECT (EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${PRODUCTION_ROLE}') AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='${PRODUCTION_SCHEMA}'))::int n`, []);
  if (!prod.n) return c.add(group, "privilege parity with production ibvs_app", "skip", "ibvs_app is not present in this database");
  const diff = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(p.relname ORDER BY p.relname))[1:8] names FROM pg_class p JOIN pg_class s ON s.relname=p.relname AND s.relnamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}')
     WHERE p.relnamespace=${NS} AND p.relkind IN ('r','p') AND s.relkind IN ('r','p')
       AND EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) q(priv) WHERE (has_table_privilege('${PRODUCTION_ROLE}'::name, p.oid, q.priv) AND NOT has_table_privilege($1::name, s.oid, q.priv)) OR (NOT has_table_privilege('${PRODUCTION_ROLE}'::name, p.oid, q.priv) AND has_table_privilege($1::name, s.oid, q.priv) AND p.relname <> ALL($2::text[])))`,
    [subject, [...SUPPLEMENTAL_GRANT_TABLES]],
  );
  c.zero(group, "table privileges: everything ibvs_app has, plus only the documented supplement", diff.n, diff.names);
  const colDiff = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(p.relname||'.'||a.attname ORDER BY p.relname,a.attnum))[1:8] names FROM pg_attribute a JOIN pg_class p ON p.oid=a.attrelid JOIN pg_class s ON s.relname=p.relname AND s.relnamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}')
     WHERE p.relnamespace=${NS} AND p.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped
       AND EXISTS (SELECT 1 FROM pg_attribute b WHERE b.attrelid=s.oid AND b.attname=a.attname AND NOT b.attisdropped)
       AND EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) q(priv) WHERE (has_column_privilege('${PRODUCTION_ROLE}'::name, p.oid, a.attnum, q.priv) AND NOT has_column_privilege($1::name, s.oid, (SELECT b.attnum FROM pg_attribute b WHERE b.attrelid=s.oid AND b.attname=a.attname), q.priv)) OR (NOT has_column_privilege('${PRODUCTION_ROLE}'::name, p.oid, a.attnum, q.priv) AND has_column_privilege($1::name, s.oid, (SELECT b.attnum FROM pg_attribute b WHERE b.attrelid=s.oid AND b.attname=a.attname), q.priv) AND p.relname <> ALL($2::text[])))`,
    [subject, [...SUPPLEMENTAL_GRANT_TABLES]],
  );
  c.zero(group, "column privileges: everything ibvs_app has, plus only the documented supplement", colDiff.n, colDiff.names);
  const fnDiff = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(p.proname))[1:8] names FROM pg_proc p JOIN pg_proc s ON s.proname=p.proname AND s.proargtypes=p.proargtypes AND s.pronamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') WHERE p.pronamespace=${NS} AND has_function_privilege('${PRODUCTION_ROLE}'::name, p.oid,'EXECUTE') <> has_function_privilege($1::name, s.oid,'EXECUTE')`,
    [subject],
  );
  c.zero(group, "function EXECUTE equals production ibvs_app's", fnDiff.n, fnDiff.names);
}

export async function inspectResidual(conn: Conn, subject: string, c: Checks, group: string) {
  const [v] = (
    await conn.query(
      `SELECT (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace=${NS}) prod_names,
              (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','extensions') AND has_function_privilege($1::name,p.oid,'EXECUTE')) fns,
              (SELECT count(*)::int FROM pg_database d WHERE d.datallowconn AND has_database_privilege($1::name,d.oid,'CONNECT')) dbs,
              has_schema_privilege($1::name,'public','USAGE') pub,
              CASE WHEN to_regnamespace('extensions') IS NULL THEN false ELSE has_schema_privilege($1::name,'extensions','USAGE') END ext`,
      [subject],
    )
  ).rows;
  c.add(group, "pg_catalog metadata is readable by every role", "info", `object NAMES in schema ibvs are visible (${v.prod_names} catalog rows); rows, definitions of data and passwords are not`);
  c.add(group, "functions in public/extensions executable by PUBLIC", "info", `${v.fns} (PostGIS and extension helpers; they read no ibvs data)`);
  c.add(group, "other databases connectable", "info", `${v.dbs} (CONNECT is granted to PUBLIC by default; each database enforces its own privileges)`);
  c.add(group, "schemas public / extensions usable", "info", `public=${v.pub} extensions=${v.ext}`);
}

// Role-side checks: run on the role's OWN session. Read-only; identity and effective privileges.
export async function roleSideChecks(conn: Conn, options: { emulated?: boolean; allowRelations?: string[] } = {}): Promise<Checks> {
  const c = new Checks();
  const [id] = (await conn.query("SELECT current_user AS cu, session_user AS su, current_database() AS db, current_setting('search_path') AS sp")).rows;
  if (id.cu !== STAGING_ROLE) throw new Error(`Refusing: connected as ${id.cu}, not ${STAGING_ROLE}`);
  c.add("identity", "current_user", "pass", id.cu);
  c.add("identity", "current_database()", "info", id.db);
  if (options.emulated) c.add("identity", "session_user equals current_user", "skip", "PGlite test harness uses SET ROLE; the hosted run covers this");
  else c.ok("identity", "session_user equals current_user (no SET ROLE in effect)", id.su === id.cu);
  c.ok("identity", "effective search_path of this session contains no ibvs", !tokens(id.sp).includes(PRODUCTION_SCHEMA), `search_path=${id.sp}`);
  await inspectRole(conn, id.cu, c, "role attributes and settings");
  await inspectProductionAccess(conn, id.cu, c, "production schema ibvs (own session)");
  await inspectDatabaseSweep(conn, id.cu, c, "database-wide sweep (indirect paths to ibvs)", options.allowRelations);
  await inspectStagingAccess(conn, id.cu, c, "staging schema ibvs_staging");
  await inspectResidual(conn, id.cu, c, "residual access (explained in docs)");
  return c;
}

// Admin-side checks: the same effective-privilege functions evaluated FOR the role, plus the Supabase API
// roles, PUBLIC and Data API exposure. Read-only catalog queries.
export async function adminSideChecks(conn: Conn, options: { allowRelations?: string[] } = {}): Promise<Checks> {
  const c = new Checks();
  const [id] = (await conn.query("SELECT current_user AS cu, current_database() AS db")).rows;
  if ([STAGING_ROLE, PRODUCTION_ROLE].includes(id.cu)) throw new Error(`Run the admin check as the administrative role, not ${id.cu}`);
  c.add("identity", "administrative role", "info", `${id.cu} on database ${id.db}`);
  await inspectRole(conn, STAGING_ROLE, c, "role attributes and settings");
  await inspectProductionAccess(conn, STAGING_ROLE, c, `production schema ibvs (evaluated for ${STAGING_ROLE})`);
  await inspectDatabaseSweep(conn, STAGING_ROLE, c, "database-wide sweep (indirect paths to ibvs)", options.allowRelations);
  await inspectStagingAccess(conn, STAGING_ROLE, c, "staging schema ibvs_staging");
  const group = "API roles, PUBLIC and Data API exposure";
  const pubAcl = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(x.name))[1:8] names FROM (
       SELECT n.nspname name FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname='${STAGING_SCHEMA}' AND a.grantee=0
       UNION ALL SELECT c.relname FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND a.grantee=0
       UNION ALL SELECT p.proname FROM pg_proc p, aclexplode(p.proacl) a WHERE p.pronamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND a.grantee=0) x`,
    [],
  );
  c.zero(group, "no PUBLIC grant on any ibvs_staging object", pubAcl.n, pubAcl.names);
  const publicFn = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(p.proname))[1:8] names FROM pg_proc p WHERE p.pronamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND p.proacl IS NULL`,
    [],
  );
  c.zero(group, "no ibvs_staging function relies on the default PUBLIC EXECUTE", publicFn.n, publicFn.names);
  for (const role of ["anon", "authenticated", "service_role"]) {
    const exists = (await conn.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rows.length > 0;
    if (!exists) {
      c.add(group, `${role}: no privilege on ibvs_staging`, "skip", "role not present in this database");
      continue;
    }
    const n = await agg(
      conn,
      `SELECT ((SELECT count(*) FROM pg_class c WHERE c.relnamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND c.relkind IN ('r','p','v','m','S') AND (has_table_privilege($1::name,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege($1::name,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
              +(SELECT count(*) FROM pg_proc p WHERE p.pronamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND has_function_privilege($1::name,p.oid,'EXECUTE'))
              +has_schema_privilege($1::name,'${STAGING_SCHEMA}','USAGE')::int+has_schema_privilege($1::name,'${STAGING_SCHEMA}','CREATE')::int)::int n`,
      [role],
    );
    c.zero(group, `${role}: no privilege on any ibvs_staging object`, n.n);
    const prod = await agg(conn, `SELECT (has_schema_privilege($1::name,'${PRODUCTION_SCHEMA}','USAGE'))::int n`, [role]);
    c.add(group, `${role}: USAGE on production schema ibvs`, prod.n ? "warn" : "pass", prod.n ? "granted (a production finding, unchanged by this kit)" : "not granted");
  }
  const publicProd = await agg(
    conn,
    `SELECT count(*)::int n FROM (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname='${PRODUCTION_SCHEMA}' AND a.grantee=0 UNION ALL SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace=${NS} AND a.grantee=0) x`,
    [],
  );
  c.add(group, "PUBLIC grants on production schema ibvs (schema and relations)", publicProd.n ? "warn" : "pass", `${publicProd.n}`);
  const rls = await agg(
    conn,
    `SELECT count(*)::int n, (array_agg(c.relname ORDER BY c.relname))[1:8] names FROM pg_class c WHERE c.relnamespace=(SELECT oid FROM pg_namespace WHERE nspname='${STAGING_SCHEMA}') AND c.relkind IN ('r','p') AND c.relrowsecurity`,
    [],
  );
  c.add(group, "ibvs_staging tables with row-level security enabled", rls.n ? "warn" : "pass", rls.n ? `${rls.n}: ${rls.names.join(", ")} (no policy would hide every row from the app)` : "0 (matches production)");
  const exposed = (
    await conn.query(
      `SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid=s.setrole WHERE r.rolname='authenticator'`,
    )
  ).rows
    .flatMap((r) => r.setconfig as string[])
    .find((x) => x.startsWith("pgrst.db_schemas="));
  if (exposed === undefined) c.add(group, "Data API exposed schemas (pgrst.db_schemas)", "info", "not set at role level; confirm in Supabase: Settings > API > Exposed schemas must not list ibvs_staging");
  else c.ok(group, "Data API exposed schemas do not include ibvs_staging or ibvs", !tokens(exposed.slice("pgrst.db_schemas=".length)).some((s) => s === STAGING_SCHEMA || s === PRODUCTION_SCHEMA), exposed.replace(/^pgrst\.db_schemas=/, "exposed: "));
  await inspectResidual(conn, STAGING_ROLE, c, "residual access (explained in docs)");
  return c;
}

// ---------------------------------------------------------------------------------------------
// 5. DESTRUCTIVE probes. Used ONLY by the local PGlite tests. The hosted scripts never import this.
//    Every attempt runs inside a savepoint; an attempt that succeeds is rolled back and reported as FAIL.
// ---------------------------------------------------------------------------------------------
export async function destructiveProbesForTestsOnly(conn: Conn): Promise<Checks> {
  const c = new Checks();
  await conn.exec("BEGIN");
  const attempt = async (sql: string, accept: (code?: string) => boolean = (code) => code === "42501") => {
    await conn.exec("SAVEPOINT zz_attempt");
    try {
      await conn.exec(sql);
      await conn.exec("ROLLBACK TO SAVEPOINT zz_attempt");
      return { ok: false, code: "SUCCEEDED" };
    } catch (e) {
      await conn.exec("ROLLBACK TO SAVEPOINT zz_attempt");
      const code = (e as { code?: string }).code;
      return { ok: accept(code), code };
    }
  };
  try {
    const rels = (await conn.query(`SELECT c.relname, c.relkind, (SELECT a.attname FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum LIMIT 1) col FROM pg_class c WHERE c.relnamespace=${NS} AND c.relkind IN ('r','p','v','m','f') ORDER BY 1`)).rows;
    const group = "destructive attempts against ibvs (tests only)";
    const run = async (name: string, statements: string[], accept?: (code?: string) => boolean) => {
      const bad: string[] = [];
      for (const s of statements) {
        const r = await attempt(s, accept);
        if (!r.ok) bad.push(`${s.slice(0, 50)} -> ${r.code}`);
      }
      c.zero(group, `${name} (${statements.length} attempts)`, bad.length, bad);
    };
    const t = (r: { relname: string }) => `${qi(PRODUCTION_SCHEMA)}.${qi(r.relname)}`;
    await run("SELECT", rels.map((r) => `SELECT * FROM ${t(r)} LIMIT 1`));
    const tables = rels.filter((r) => r.relkind === "r" || r.relkind === "p");
    await run("INSERT", tables.map((r) => `INSERT INTO ${t(r)} DEFAULT VALUES`));
    await run("UPDATE", tables.map((r) => `UPDATE ${t(r)} SET ${qi(r.col)}=${qi(r.col)} WHERE false`));
    await run("DELETE", tables.map((r) => `DELETE FROM ${t(r)} WHERE false`));
    await run("TRUNCATE", tables.map((r) => `TRUNCATE ${t(r)}`));
    await run("ALTER TABLE", tables.map((r) => `ALTER TABLE ${t(r)} ADD COLUMN zz_probe int`));
    await run("DROP TABLE", tables.map((r) => `DROP TABLE ${t(r)}`));
    await run("CREATE in ibvs", [
      `CREATE TABLE ${PRODUCTION_SCHEMA}.zz_probe(i int)`,
      `CREATE VIEW ${PRODUCTION_SCHEMA}.zz_probe_v AS SELECT 1`,
      `CREATE FUNCTION ${PRODUCTION_SCHEMA}.zz_probe_f() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
      `CREATE SEQUENCE ${PRODUCTION_SCHEMA}.zz_probe_s`,
      `ALTER SCHEMA ${PRODUCTION_SCHEMA} RENAME TO zz_probe_schema`,
      `DROP SCHEMA ${PRODUCTION_SCHEMA}`,
    ]);
    const fns = (await conn.query(`SELECT p.proname, pg_get_function_identity_arguments(p.oid) args, p.prokind FROM pg_proc p WHERE p.pronamespace=${NS}`)).rows;
    await run("DROP FUNCTION", fns.filter((f) => f.prokind === "f").map((f) => `DROP FUNCTION ${PRODUCTION_SCHEMA}.${qi(f.proname)}(${f.args})`));
    await run("DDL elsewhere", [
      "CREATE SCHEMA zz_probe_schema2",
      "CREATE TABLE public.zz_probe(i int)",
      `CREATE TABLE ${STAGING_SCHEMA}.zz_probe(i int)`,
      "CREATE EXTENSION dblink",
    ], (code) => code === "42501" || code === "0A000");
    await run("secrets and escalation", [
      "SELECT rolpassword FROM pg_authid LIMIT 1",
      "SELECT passwd FROM pg_shadow LIMIT 1",
      `ALTER ROLE ${STAGING_ROLE} SUPERUSER`,
      "CREATE ROLE zz_probe_role",
      `GRANT ${PRODUCTION_ROLE} TO ${STAGING_ROLE}`,
      "COPY (SELECT 1) TO PROGRAM 'true'",
      "SELECT pg_read_file('postgresql.conf')",
    ]);
    // In staging: append-only tables stay append-only, no DDL, no TRUNCATE.
    await run("staging: forbidden changes", [
      `DELETE FROM ${STAGING_SCHEMA}.audit_events WHERE false`,
      `UPDATE ${STAGING_SCHEMA}.source_coordinates SET latitude=latitude WHERE false`,
      `TRUNCATE ${STAGING_SCHEMA}.assignments`,
      `ALTER TABLE ${STAGING_SCHEMA}.assignments ADD COLUMN zz_probe int`,
      `DROP TABLE ${STAGING_SCHEMA}.assignments`,
    ]);
    // Normal operation in staging works (always rolled back).
    const probe = `zz-probe-${randomBytes(6).toString("hex")}`;
    let positive = "";
    try {
      await conn.exec("SAVEPOINT zz_positive");
      await conn.exec(`INSERT INTO ${STAGING_SCHEMA}."user"(id,name,email) VALUES('${probe}','probe','${probe}@staging-probe.invalid')`);
      const n = (await conn.query(`SELECT count(*)::int n FROM ${STAGING_SCHEMA}."user" WHERE id=$1`, [probe])).rows[0].n;
      await conn.exec(`UPDATE ${STAGING_SCHEMA}."user" SET name='probe2' WHERE id='${probe}'`);
      await conn.exec(`DELETE FROM ${STAGING_SCHEMA}."user" WHERE id='${probe}'`);
      positive = n === 1 ? "ok" : `unexpected count ${n}`;
      await conn.exec("ROLLBACK TO SAVEPOINT zz_positive");
    } catch (e) {
      positive = `failed: ${(e as Error).message}`;
      await conn.exec("ROLLBACK TO SAVEPOINT zz_positive").catch(() => {});
    }
    c.ok(group, "staging: insert, select, update, delete a synthetic probe row (rolled back)", positive === "ok", positive);
  } finally {
    await conn.exec("ROLLBACK").catch(() => {});
  }
  return c;
}

// ---------------------------------------------------------------------------------------------
// 6. Credential helpers used by the guided runner. Pure; no I/O.
// ---------------------------------------------------------------------------------------------
// Client-side SCRAM-SHA-256 verifier: the server stores only this, so the plaintext password never
// appears in a statement (or a server log).
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(Buffer.from(password.normalize("NFKC"), "utf8"), salt, iterations, 32, "sha256");
  const hmac = (key: Buffer, data: string) => createHmac("sha256", key).update(data).digest();
  const clientKey = hmac(salted, "Client Key");
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = hmac(salted, "Server Key");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}
export const generateSecret = (bytes: number) => randomBytes(bytes).toString("base64url");
