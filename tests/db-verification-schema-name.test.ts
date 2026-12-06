import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { Browser, Client, appSearchPath, applyHostedScript, buildAt018, migrationFiles, runVerifyScript } from "./db-verification-harness";

// Database state (d): the same upgraded database seen through DATABASE_SCHEMA=ibvs (correct, as the hosted setup
// documents) and through the application's default, `public`. DATABASE_SCHEMA only changes the search_path the pool
// sets on each connection, so the test sets the very string database-options.ts builds on the one PGlite connection.
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));

const { getDb, closeDb } = await import("../apps/web/src/server/db");
const { createAuth } = await import("../apps/web/src/server/auth");
const { provision } = await import("../apps/web/src/server/provision");
const { environment, ConfigurationError } = await import("../apps/web/src/server/env");
const stepUpRoute = await import("../apps/web/src/app/api/security/step-up/route");
const apiRoute = await import("../apps/web/src/app/api/[...path]/route");

const password = randomBytes(24).toString("base64url");
const pgHandle = () => (globalThis as unknown as { ibvsPglite: PGlite }).ibvsPglite;
let client: Client;
let A: Browser;
const useSchema = async (schema: string) => void (await (await getDb()).query(`SET search_path TO ${appSearchPath(schema)}`));
const count = async (schema: string, table: string) => (await pgHandle().query<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}."${table}"`)).rows[0].n;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_MIGRATION_URL;
  const dir = await testDirectory("dbv-schema-");
  await buildAt018(dir, false);
  process.env.IBVS_LOCAL_DB = dir;
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  process.env.IBVS_REQUIRE_SIGN_IN = "true";
  await useSchema("ibvs");
  const db = await getDb();
  await db.query("INSERT INTO organizations(id,name) VALUES('d-org','d-org')");
  await provision({ name: "D Admin", email: "d-admin@qa.invalid", password, role: "admin", organizationId: "d-org" });
  client = new Client({ auth: (await createAuth()) as unknown as never, stepUpRoute, apiRoute, request }, password);
  await client.enroll("d-admin@qa.invalid");
  await applyHostedScript(pgHandle());
  await useSchema("ibvs");
  A = await client.signIn("d-admin@qa.invalid");
}, 300_000);
afterAll(closeDb);

describe("(d) DATABASE_SCHEMA=ibvs versus public against the upgraded hosted-shaped database", () => {
  it("the documented value (ibvs): health 200, sessions work, db:verify passes", async () => {
    expect(appSearchPath("ibvs")).toBe("ibvs,extensions,public");
    expect(await client.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    expect(await client.get(A, "me")).toMatchObject({ status: 200, body: { role: "admin" } });
    expect(await runVerifyScript()).toMatchObject({ exitCode: 0, crash: null, stdout: "Migrations verified: 20 recorded, none missing or out of order." });
  });

  it("the application's default (public, when DATABASE_SCHEMA is unset): health is 503, requests fail, db:verify crashes non-zero", async () => {
    const saved = process.env.DATABASE_SCHEMA;
    delete process.env.DATABASE_SCHEMA;
    try {
      expect(environment().DATABASE_SCHEMA).toBe("public");
    } finally {
      if (saved !== undefined) process.env.DATABASE_SCHEMA = saved;
    }
    await useSchema("public");
    expect(appSearchPath("public")).toBe("public,extensions,public");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await client.get(null, "health")).toEqual({ status: 503, body: { status: "unavailable" } });
      expect((await client.get(A, "me")).status).toBeGreaterThanOrEqual(500);
      const run = await runVerifyScript();
      expect(run.exitCode).toBe(1);
      expect(run.crash).toMatch(/schema_migrations.*does not exist/);
    } finally {
      errors.mockRestore();
      await useSchema("ibvs");
    }
    // Nothing was written by the failed requests.
    expect(await count("ibvs", "user")).toBe(1);
    expect((await pgHandle().query<{ r: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS r")).rows[0].r).toBeNull();
  });

  it("the trap: a stray install in public (db:migrate run without DATABASE_SCHEMA=ibvs) makes health and db:verify report success while the app sees an empty database", async () => {
    await useSchema("public");
    const quiet = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await migrate();
      expect(quiet.mock.calls.map((c) => String(c[0]))).toEqual((await migrationFiles()).map((f) => `Applied ${f}`));
    } finally {
      quiet.mockRestore();
    }
    // Wrong schema, complete-looking history: both checks pass.
    expect(await client.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    expect(await runVerifyScript()).toMatchObject({ exitCode: 0, stdout: "Migrations verified: 20 recorded, none missing or out of order." });
    // ... but the application is looking at nothing: no accounts, and every existing session is unknown.
    expect(await count("public", "user")).toBe(0);
    expect(await count("ibvs", "user")).toBe(1);
    expect(await client.get(A, "me")).toMatchObject({ status: 401 });
    await useSchema("ibvs");
    expect(await client.get(A, "me")).toMatchObject({ status: 200 });
  });

  it("what does detect it: a stray ledger in public is visible to the owner's read-only check", async () => {
    const stray = async () => (await pgHandle().query<{ stray: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS stray")).rows[0].stray;
    expect(await stray()).toBe(true);
    // And the application-side symptom the owner can read from the admin page: one ledger in ibvs, a different one in public.
    expect((await pgHandle().query<{ n: number }>("SELECT count(*)::int AS n FROM ibvs.schema_migrations")).rows[0].n).toBe(20);
    expect(await count("public", "schema_migrations")).toBe(20);
  });

  it("only [a-z_][a-z0-9_]* schema names are accepted, so the search_path cannot be injected", () => {
    const fails = (schema: string) => {
      const saved = process.env.DATABASE_SCHEMA;
      process.env.DATABASE_SCHEMA = schema;
      try {
        environment();
        return null;
      } catch (error) {
        return error instanceof ConfigurationError ? error.fields : "other";
      } finally {
        if (saved === undefined) delete process.env.DATABASE_SCHEMA;
        else process.env.DATABASE_SCHEMA = saved;
      }
    };
    expect(fails("ibvs")).toBeNull();
    expect(fails("IBVS")).toEqual(["DATABASE_SCHEMA"]);
    expect(fails("ibvs,public")).toEqual(["DATABASE_SCHEMA"]);
    expect(fails("ibvs; DROP SCHEMA ibvs CASCADE")).toEqual(["DATABASE_SCHEMA"]);
    expect(fails("my-schema")).toEqual(["DATABASE_SCHEMA"]);
  });
});
