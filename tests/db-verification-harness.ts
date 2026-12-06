import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { databaseOptions } from "../apps/web/src/server/database-options";
import type { Database } from "../apps/web/src/server/db";
import { seedAssignments, seedOrganization } from "./helpers/seed-assignments";

// Shared helpers for the db-verification-* suites. Local PGlite only: nothing here reads an environment file,
// opens a network connection or uses DATABASE_URL. The "hosted-shaped" database is built the way the hosted one
// was: runner 001-006 into the private ibvs schema, db/supabase.sql (roles and grants), then the manual
// db/manual scripts 007-018 each in a Supabase-SQL-Editor-like session.

export const ROOT = process.cwd();
export const MIGRATIONS = path.join(ROOT, "db", "migrations");
export const MANUAL = path.join(ROOT, "db", "manual");
export const SCRIPT = path.join(MANUAL, "apply-020-021-supabase.sql");
export const NEW_TABLES = ["mfa_step_up_attempts", "mfa_step_ups"];
export const EDITOR_SEARCH_PATH = '"$user", public';
export const PRIOR_MANUAL = [
  "apply-007-009-supabase.sql",
  "apply-010-011-012-supabase.sql",
  "apply-013-supabase.sql",
  "apply-014-supabase.sql",
  "apply-015-supabase.sql",
  "apply-016-supabase.sql",
  "apply-017-supabase.sql",
  "apply-018-supabase.sql",
];
export const MINUTE = 60_000;

export const migrationFiles = async () => (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort();

export const asDb = (pg: PGlite): Database => ({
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

// The search_path the application sets on every hosted connection, taken from the application's own code
// (database-options.ts) for the given DATABASE_SCHEMA, so the tests cannot drift from it.
export function appSearchPath(schema: string): string {
  const options = databaseOptions({
    DATABASE_URL: "postgresql://ibvs_app.example:x@aws-0-example.pooler.supabase.com:5432/postgres",
    DATABASE_SCHEMA: schema,
    DATABASE_POOL_MAX: 5,
  } as never);
  const match = /-c search_path=(\S+)/.exec(options.options ?? "");
  if (!match) throw new Error("database-options no longer sets search_path");
  return match[1];
}

// Builds a database at migration 018 exactly as the hosted one stands today, then closes it.
// Migrations 007-009 (face dimensions, advertisers) grant nothing to ibvs_app, and db/supabase.sql runs before
// them, so the repository's own manual path leaves ibvs_app without privileges on these objects (finding F11).
// The hosted application works, so the owner must have granted them outside the repository. The harness assumes
// exactly that, so the application can run as ibvs_app; `ownerGrants: false` reproduces the repository-only path.
export const UNGRANTED_BY_REPO_SCRIPTS = ["advertiser_confirmations", "advertisers", "brand_observations", "current_face_advertiser", "effective_face_dimensions", "face_dimensions"];
export const ASSUMED_OWNER_GRANTS = `
  GRANT SELECT, INSERT ON ibvs.face_dimensions, ibvs.advertisers, ibvs.advertiser_confirmations, ibvs.brand_observations TO ibvs_app;
  GRANT SELECT ON ibvs.effective_face_dimensions, ibvs.current_face_advertiser TO ibvs_app;`;

export async function buildAt018(dir: string, seed = true, ownerGrants = true) {
  const pg = new PGlite(dir);
  await pg.exec("CREATE ROLE ibvs_app NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE SCHEMA ibvs; CREATE SCHEMA extensions");
  await pg.exec("SET search_path TO ibvs, extensions, public");
  await pg.exec("CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  for (const file of await migrationFiles()) {
    if (file > "006_location_management.sql") break;
    await pg.exec(await readFile(path.join(MIGRATIONS, file), "utf8"));
    await pg.query("INSERT INTO schema_migrations(name) VALUES($1)", [file]);
  }
  await pg.exec(await readFile(path.join(ROOT, "db", "supabase.sql"), "utf8"));
  for (const file of PRIOR_MANUAL) {
    await pg.exec(`SET search_path TO ${EDITOR_SEARCH_PATH}`);
    await pg.exec(await readFile(path.join(MANUAL, file), "utf8"));
  }
  if (ownerGrants) await pg.exec(ASSUMED_OWNER_GRANTS);
  if (seed) {
    await pg.exec("SET search_path TO ibvs, public");
    const db = asDb(pg);
    const workers = Array.from({ length: 10 }, (_, i) => `seed-worker-${i}`);
    await seedOrganization(db, "seed-org", "seed-admin", workers);
    await seedAssignments(db, { org: "seed-org", adminId: "seed-admin", workerIds: workers, count: 400, prefix: "sd", withReviews: true });
    await pg.exec(`
      INSERT INTO session(id,"expiresAt",token,"userId","createdAt")
        SELECT 'sess-' || u.id, now() + interval '12 hours', 'tok-' || md5(u.id), u.id, now() - interval '1 hour' FROM "user" u;
      INSERT INTO audit_events(id,organization_id,actor_id,action,entity_id)
        SELECT 'ev-' || g, 'seed-org', 'seed-admin', 'assignment.create', 'x' || g FROM generate_series(1,50) g;`);
  }
  await pg.exec(`SET search_path TO ${EDITOR_SEARCH_PATH}`);
  await pg.close();
}

// Runs the hosted script the way the SQL Editor does: whole file, one call, from the editor's default search_path.
export async function applyHostedScript(pg: PGlite) {
  await pg.exec(`SET search_path TO ${EDITOR_SEARCH_PATH}`);
  await pg.exec(await readFile(SCRIPT, "utf8"));
}

// Schema-name-independent description of every object in one schema.
export async function catalog(pg: PGlite, schema: string): Promise<string[]> {
  const strip = (text: string) => text.split(`${schema}.`).join("").split(`"${schema}".`).join("");
  const rows = await pg.query<{ item: string }>(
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
  return rows.rows.map((r) => strip(r.item)).sort();
}

// Row count and content hash of every table except the migration history and the given exclusions.
export async function dataFingerprint(pg: PGlite, schema: string, exclude: string[] = []) {
  const tables = (
    await pg.query<{ t: string }>(
      `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname <> 'schema_migrations' AND NOT (c.relname = ANY($2)) ORDER BY 1`,
      [schema, exclude],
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

export const history = async (pg: PGlite, schema = "ibvs") =>
  (await pg.query<{ name: string; applied_at: string }>(`SELECT name, applied_at::text FROM ${schema}.schema_migrations ORDER BY name`)).rows;

// The restricted runtime role. The application's connection on the hosted database is this role, never postgres.
export async function asRole<T>(pg: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec("RESET ROLE");
  }
}

// Runs scripts/verify-migrations.ts itself (the file `npm run db:verify` executes, minus the env-file loader),
// in this process, against the database the application module currently has open. process.exit and the console
// are captured. A crash (the script throws before it can report) is returned as `crash`.
class ExitSignal extends Error {}
export type VerifyRun = { exitCode: number; stdout: string; stderr: string; crash: string | null };
// For another checkout of the script (the deployed commit extracted from git), pass its file and its db module.
export async function runVerifyScript(from?: { script: string; dbModule: string }): Promise<VerifyRun> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  let exitCode = 0;
  let crash: string | null = null;
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode = code ?? 0;
    throw new ExitSignal();
  }) as never);
  // The script closes the database when it finishes. Keep the suite's connection (and its search_path) open.
  const dbModule = from?.dbModule ?? "../apps/web/src/server/db";
  vi.doMock(dbModule, async (original) => ({ ...(await original<Record<string, unknown>>()), closeDb: async () => undefined }));
  try {
    vi.resetModules();
    if (from) await import(/* @vite-ignore */ from.script);
    else await import("../scripts/verify-migrations");
  } catch (e) {
    if (!(e instanceof ExitSignal)) {
      crash = (e as Error).message;
      exitCode = 1;
    }
  } finally {
    vi.doUnmock(dbModule);
    log.mockRestore();
    error.mockRestore();
    exit.mockRestore();
  }
  return { exitCode, stdout: out.join("\n"), stderr: err.join("\n"), crash };
}

// ---------------------------------------------------------------------------------------------------------
// Browser, TOTP and route helpers, shared by the suites that exercise the real routes.

export class Browser {
  jar = new Map<string, string>();
  absorb(headers: Headers) {
    for (const line of headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || /max-age=0/i.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
  headers(extra: Record<string, string> = {}) {
    return new Headers({ ...extra, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") });
  }
}

export function base32Decode(input: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of input.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index < 0) continue;
    value = ((value << 5) | index) & 0xffffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out).toString("utf8");
}

type Handler = { GET?: (r: Request) => Promise<Response>; POST: (r: Request) => Promise<Response> };
export type Modules = {
  auth: { api: Record<string, (arg: unknown) => Promise<any>> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  stepUpRoute: Handler;
  apiRoute: Required<Handler>;
  request: { headers: Headers };
};

export const ORIGIN = "http://localhost:3000";

// A client for the real better-auth instance and the real route handlers. Only next/headers is replaced
// (by the suite's vi.mock), so the session cookie of whichever browser is "in use" reaches currentActor.
export class Client {
  secret = "";
  backupCodes: string[] = [];
  constructor(
    private m: Modules,
    private password: string,
  ) {}
  use(browser: Browser) {
    this.m.request.headers = browser.headers();
    return browser;
  }
  totp = async () => (await this.m.auth.api.generateTOTP({ body: { secret: this.secret } })).code as string;
  wrongTotp = async () => String((Number(await this.totp()) + 500000) % 1000000).padStart(6, "0");

  async signIn(email: string) {
    const browser = new Browser();
    const first = await this.m.auth.api.signInEmail({ body: { email, password: this.password }, returnHeaders: true });
    browser.absorb(first.headers);
    if (first.response?.twoFactorRedirect) {
      const second = await this.m.auth.api.verifyTOTP({ body: { code: await this.totp() }, headers: browser.headers(), returnHeaders: true });
      browser.absorb(second.headers);
    }
    return browser;
  }
  // Enrol an authenticator exactly as the Security page does: enable, then verify one code.
  async enroll(email: string) {
    const browser = await this.signIn(email);
    const enabled = await this.m.auth.api.enableTwoFactor({ body: { password: this.password }, headers: browser.headers() });
    this.secret = base32Decode(new URL(enabled.totpURI).searchParams.get("secret")!);
    this.backupCodes = enabled.backupCodes;
    await this.m.auth.api.verifyTOTP({ body: { code: await this.totp() }, headers: browser.headers() });
  }
  async stepUp(browser: Browser, body: unknown) {
    this.use(browser);
    const response = await this.m.stepUpRoute.POST(
      new Request(`${ORIGIN}/api/security/step-up`, {
        method: "POST",
        headers: browser.headers({ origin: ORIGIN, "content-type": "application/json" }),
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  async get(browser: Browser | null, route: string) {
    if (browser) this.use(browser);
    else this.m.request.headers = new Headers();
    const response = await this.m.apiRoute.GET(new Request(`${ORIGIN}/api/${route}`, { method: "GET", headers: browser?.headers() }));
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  async post(browser: Browser, route: string, body: unknown) {
    this.use(browser);
    const response = await this.m.apiRoute.POST(
      new Request(`${ORIGIN}/api/${route}`, {
        method: "POST",
        headers: browser.headers({ origin: ORIGIN, "content-type": "application/json" }),
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
}

// An application clock the suites can move. Session creation, codes and step-up records all read Date.
export function makeClock() {
  let now = Date.now();
  return {
    start() {
      vi.useFakeTimers({ toFake: ["Date"] });
      now = Date.now();
      vi.setSystemTime(now);
    },
    advance(ms: number) {
      now += ms;
      vi.setSystemTime(now);
    },
    stop: () => vi.useRealTimers(),
  };
}
