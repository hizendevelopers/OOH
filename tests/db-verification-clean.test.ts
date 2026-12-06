import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import {
  ASSUMED_OWNER_GRANTS, Browser, Client, MINUTE, NEW_TABLES, ROOT, appSearchPath, applyHostedScript, buildAt018, catalog, history, makeClock,
  migrationFiles, runVerifyScript,
} from "./db-verification-harness";

// Database state (a): a clean install of 001-021. (a1) the portable runner into the default schema, which is what CI
// and local development do, verified by the REAL scripts/verify-migrations.ts in a child process. (a2) the hosted
// shape: private ibvs schema, restricted role, db/supabase.sql grants, the application running as ibvs_app with the
// hosted search_path. (a2) is then compared with the upgraded database (018 + manual script) for schema and grants.
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));

const { getDb, closeDb } = await import("../apps/web/src/server/db");
const { createAuth } = await import("../apps/web/src/server/auth");
const { provision } = await import("../apps/web/src/server/provision");
const stepUpRoute = await import("../apps/web/src/app/api/security/step-up/route");
const apiRoute = await import("../apps/web/src/app/api/[...path]/route");

const password = randomBytes(24).toString("base64url");
const clock = makeClock();
const pgHandle = () => (globalThis as unknown as { ibvsPglite: PGlite }).ibvsPglite;

const privilegeMatrix = async (pg: PGlite) =>
  (
    await pg.query<{ item: string }>(
      `SELECT table_name || ':' || grantee || ':' || privilege_type AS item FROM information_schema.role_table_grants
        WHERE table_schema = 'ibvs' AND grantee NOT IN ('postgres') ORDER BY 1`,
    )
  ).rows.map((r) => r.item);

describe("(a1) clean 001-021 install by the portable runner, default schema", () => {
  let dir: string;
  beforeAll(async () => {
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_MIGRATION_URL;
    dir = await testDirectory("dbv-clean-public-");
    process.env.IBVS_LOCAL_DB = dir;
    const quiet = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await migrate();
      expect(quiet.mock.calls.map((c) => String(c[0]))).toEqual((await migrationFiles()).map((f) => `Applied ${f}`));
    } finally {
      quiet.mockRestore();
    }
  }, 300_000);

  it("the real db:verify script, run as a child process with a clean environment, passes", async () => {
    await closeDb();
    const run = spawnSync(process.execPath, [path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "scripts/verify-migrations.ts"], {
      cwd: ROOT,
      encoding: "utf8",
      // Only what node needs, plus the throwaway local database. No DATABASE_URL, no env file loader.
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: process.env.TEMP ?? "", IBVS_LOCAL_DB: dir } as unknown as NodeJS.ProcessEnv,
    });
    expect({ status: run.status, stdout: run.stdout.trim(), stderr: run.stderr.trim() }).toEqual({
      status: 0,
      stdout: "Migrations verified: 20 recorded, none missing or out of order.",
      stderr: "",
    });
  }, 120_000);

  it("/api/health answers 200 with no detail", async () => {
    const response = await apiRoute.GET(new Request("http://localhost:3000/api/health"));
    expect({ status: response.status, body: await response.json() }).toEqual({ status: 200, body: { status: "ok" } });
    await closeDb();
  });
});

describe("(a2) clean install in the hosted shape (ibvs schema, ibvs_app, supabase.sql), then the real flows", () => {
  let client: Client;
  let A: Browser;
  let workerId = "";
  let clean: { catalog: string[]; privileges: string[] };
  const org = "a-org";
  const faceIds: string[] = [];
  const assign = (b: Browser, i: number) => client.post(b, "assignments", { faceIds: [faceIds[i]], workerId, dueDate: "2027-02-01" });

  beforeAll(async () => {
    const dir = await testDirectory("dbv-clean-ibvs-");
    const prep = new PGlite(dir);
    await prep.exec("CREATE ROLE ibvs_app NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE SCHEMA ibvs; CREATE SCHEMA extensions");
    await prep.close();
    process.env.IBVS_LOCAL_DB = dir;
    process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
    process.env.IBVS_REQUIRE_SIGN_IN = "true";
    const db = await getDb();
    // `DATABASE_SCHEMA=ibvs` gives the migration connection this search_path (database-options.ts).
    await db.query(`SET search_path TO ${appSearchPath("ibvs")}`);
    const quiet = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await migrate();
    } finally {
      quiet.mockRestore();
    }
    const { readFile } = await import("node:fs/promises");
    await pgHandle().exec(await readFile(path.join(ROOT, "db", "supabase.sql"), "utf8"));
    await pgHandle().exec(ASSUMED_OWNER_GRANTS);
    await db.query(`SET search_path TO ${appSearchPath("ibvs")}`);
    clean = { catalog: await catalog(pgHandle(), "ibvs"), privileges: await privilegeMatrix(pgHandle()) };
    await db.query("INSERT INTO organizations(id,name) VALUES($1,$1)", [org]);
    await provision({ name: "A Admin", email: "a-admin@qa.invalid", password, role: "admin", organizationId: org });
    workerId = (await provision({ name: "A Worker", email: "a-worker@qa.invalid", password, role: "worker", organizationId: org })).id;
    await db.query("INSERT INTO billboard_structures(id,organization_id,code,city,zone) VALUES('a-st',$1,'A-ST','Baghdad','Z')", [org]);
    for (let i = 0; i < 3; i++) {
      const id = crypto.randomUUID();
      await db.query("INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) VALUES($1,$2,'a-st',$3,'N','A face',false)", [id, org, `AF-${i}`]);
      faceIds.push(id);
    }
    client = new Client({ auth: (await createAuth()) as unknown as never, stepUpRoute, apiRoute, request }, password);
    await client.enroll("a-admin@qa.invalid");
    await pgHandle().exec("SET ROLE ibvs_app");
    clock.start();
    clock.advance(2000);
    A = await client.signIn("a-admin@qa.invalid");
  }, 300_000);

  afterAll(async () => {
    clock.stop();
    await pgHandle()?.exec("RESET ROLE").catch(() => undefined);
    await closeDb();
  });

  it("records 001-018, 020, 021 only (019 intentionally unused), and the application connection is ibvs_app", async () => {
    expect((await history(pgHandle())).map((r) => r.name)).toEqual(await migrationFiles());
    expect((await migrationFiles()).some((f) => f.startsWith("019"))).toBe(false);
    expect((await pgHandle().query<{ u: string }>("SELECT current_user AS u")).rows[0].u).toBe("ibvs_app");
  });

  it("health 200 and db:verify (the real script) exit 0 with 20 recorded and no complaint", async () => {
    expect(await client.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    expect(await client.get(A, "admin/health")).toMatchObject({ body: { complete: true, appliedCount: 20, latest: "021_assignment_list_index.sql" } });
    expect(await runVerifyScript()).toEqual({ exitCode: 0, crash: null, stderr: "", stdout: "Migrations verified: 20 recorded, none missing or out of order." });
  });

  it("sign-in, TOTP, the 15-minute window, step-up and backup codes behave as specified", async () => {
    expect((await assign(A, 0)).status).toBe(201);
    clock.advance(16 * MINUTE);
    expect(await assign(A, 1)).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED", action: "mfa_step_up_required" } });
    expect(await client.stepUp(A, { code: await client.totp() })).toMatchObject({ status: 200, body: { ok: true, windowSeconds: 900 } });
    expect((await assign(A, 1)).status).toBe(201);
    clock.advance(16 * MINUTE + 5000);
    expect((await assign(A, 2)).status).toBe(403);
    expect(await client.stepUp(A, { method: "backup_code", code: client.backupCodes[0] })).toMatchObject({ status: 200, body: { method: "backup_code" } });
    expect((await assign(A, 2)).status).toBe(201);
    expect((await pgHandle().query<{ n: number }>("SELECT count(*)::int AS n FROM ibvs.mfa_step_ups")).rows[0].n).toBe(2);
  });

  it("append-only holds for the restricted role: SELECT and INSERT only", async () => {
    for (const table of NEW_TABLES) {
      const has = async (p: string) => (await pgHandle().query<{ ok: boolean }>(`SELECT has_table_privilege('ibvs_app','ibvs.${table}',$1) AS ok`, [p])).rows[0].ok;
      expect([await has("SELECT"), await has("INSERT"), await has("UPDATE"), await has("DELETE"), await has("TRUNCATE")]).toEqual([true, true, false, false, false]);
    }
  });

  it("an upgraded database (018 + manual script) has the same schema and the same privilege matrix as this clean install", async () => {
    const dir = await testDirectory("dbv-clean-vs-upgraded-");
    await buildAt018(dir, false);
    const up = new PGlite(dir);
    try {
      await applyHostedScript(up);
      const upgraded = { catalog: await catalog(up, "ibvs"), privileges: await privilegeMatrix(up) };
      expect(upgraded.catalog).toEqual(clean.catalog);
      expect(upgraded.privileges).toEqual(clean.privileges);
      expect(upgraded.privileges.filter((p) => p.startsWith("mfa_step_up"))).toEqual([
        "mfa_step_up_attempts:ibvs_app:INSERT",
        "mfa_step_up_attempts:ibvs_app:SELECT",
        "mfa_step_ups:ibvs_app:INSERT",
        "mfa_step_ups:ibvs_app:SELECT",
      ]);
    } finally {
      await up.close();
    }
  }, 300_000);
});
