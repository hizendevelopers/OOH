import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { testDirectory } from "../scripts/test-directory";
import {
  Browser, Client, EDITOR_SEARCH_PATH, MINUTE, NEW_TABLES, SCRIPT, applyHostedScript, appSearchPath, asDb, asRole, buildAt018,
  catalog, dataFingerprint, history, makeClock, migrationFiles, runVerifyScript,
} from "./db-verification-harness";

// Database state (b): a database at 018 that is upgraded through the manual Supabase script while the release
// candidate's real sign-in, TOTP, backup-code and step-up routes run against it as the restricted ibvs_app role,
// with the same search_path the hosted connection sets (DATABASE_SCHEMA=ibvs). Local PGlite only.
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));

const { getDb, closeDb } = await import("../apps/web/src/server/db");
const { createAuth } = await import("../apps/web/src/server/auth");
const { provision } = await import("../apps/web/src/server/provision");
const { migrationStatus, publicHealth, REQUIRED_MIGRATIONS } = await import("../apps/web/src/server/migration-status");
const { verifyMigrationHistory } = await import("../apps/web/src/server/migration-verify");
const stepUpRoute = await import("../apps/web/src/app/api/security/step-up/route");
const apiRoute = await import("../apps/web/src/app/api/[...path]/route");

const org = "v-org";
const password = randomBytes(24).toString("base64url");
const clock = makeClock();
const pgHandle = () => (globalThis as unknown as { ibvsPglite: PGlite }).ibvsPglite;
let client: Client;
let dir: string;
let workerId = "";
const faceIds: string[] = [];
let A: Browser; // administrator sessions created BEFORE the script ran
let B: Browser;
let W: Browser;
let before: { data: Record<string, string>; history: { name: string; applied_at: string }[]; catalog: string[] };

const assign = (b: Browser, i: number) => client.post(b, "assignments", { faceIds: [faceIds[i]], workerId, dueDate: "2027-02-01" });
const count = async (table: string) => Number((await pgHandle().query<{ n: number }>(`SELECT count(*)::int AS n FROM ibvs.${table}`)).rows[0].n);
async function owner<T>(fn: () => Promise<T>): Promise<T> {
  await pgHandle().exec("RESET ROLE");
  try {
    return await fn();
  } finally {
    // The editor and the application share this one connection in the test; put the application's settings back.
    await pgHandle().exec(`SET search_path TO ${appSearchPath("ibvs")}`);
    await pgHandle().exec("SET ROLE ibvs_app");
  }
}

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_MIGRATION_URL;
  dir = await testDirectory("dbv-upgrade-");
  await buildAt018(dir);
  process.env.IBVS_LOCAL_DB = dir;
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  process.env.IBVS_REQUIRE_SIGN_IN = "true";
  const db = await getDb();
  await db.query(`SET search_path TO ${appSearchPath("ibvs")}`);
  await db.query("INSERT INTO organizations(id,name) VALUES($1,$1)", [org]);
  const adminId = (await provision({ name: "Upgrade Admin", email: "up-admin@qa.invalid", password, role: "admin", organizationId: org })).id;
  workerId = (await provision({ name: "Upgrade Worker", email: "up-worker@qa.invalid", password, role: "worker", organizationId: org })).id;
  expect(adminId).toBeTruthy();
  await db.query("INSERT INTO billboard_structures(id,organization_id,code,city,zone) VALUES('v-st',$1,'V-ST','Baghdad','Z')", [org]);
  for (let i = 0; i < 6; i++) {
    const id = crypto.randomUUID();
    await db.query("INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) VALUES($1,$2,'v-st',$3,'N','Upgrade face',false)", [id, org, `VF-${i}`]);
    faceIds.push(id);
  }
  client = new Client({ auth: (await createAuth()) as unknown as never, stepUpRoute, apiRoute, request }, password);
  await client.enroll("up-admin@qa.invalid");
  // From here on the application runs as the restricted role, as it does on the hosted database.
  await pgHandle().exec("SET ROLE ibvs_app");
  clock.start();
  clock.advance(2000);
  A = await client.signIn("up-admin@qa.invalid");
  B = await client.signIn("up-admin@qa.invalid");
  W = await client.signIn("up-worker@qa.invalid");
}, 300_000);

afterAll(async () => {
  clock.stop();
  await pgHandle()?.exec("RESET ROLE").catch(() => undefined);
  await closeDb();
});

describe("before the script (database at 018, release candidate application)", () => {
  it("runs as ibvs_app: sign-in, TOTP sign-in and reads work, and sessions exist", async () => {
    expect((await pgHandle().query<{ u: string }>("SELECT current_user AS u")).rows[0].u).toBe("ibvs_app");
    expect(await client.get(A, "me")).toMatchObject({ status: 200, body: { role: "admin", mfa: { enrolled: true } } });
    expect(await client.get(W, "me")).toMatchObject({ status: 200, body: { role: "worker" } });
    expect((await client.get(A, "inventory")).status).toBe(200);
    expect(await count("session")).toBeGreaterThanOrEqual(5);
  });

  it("reports the candidate unhealthy (503, no detail) and names 020/021 to administrators only", async () => {
    const health = await client.get(null, "health");
    expect(health).toEqual({ status: 503, body: { status: "unavailable" } });
    expect(await client.get(A, "admin/health")).toMatchObject({ status: 200, body: { complete: false, missing: ["020_mfa_step_up.sql", "021_assignment_list_index.sql"], latest: "018_site_name_translations.sql" } });
  });

  it("the deployment gate (the real scripts/verify-migrations.ts) fails with 'missing', not 'unexpected'", async () => {
    const run = await runVerifyScript();
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("missing: 020_mfa_step_up.sql");
    expect(run.stderr).toContain("missing: 021_assignment_list_index.sql");
    expect(run.stderr).not.toContain("unexpected");
  });

  it("an administrator change inside the window works; the history before the script is exactly 001-018", async () => {
    expect((await assign(A, 0)).status).toBe(201);
    expect((await history(pgHandle())).map((r) => r.name)).toEqual((await migrationFiles()).filter((f) => f <= "018_site_name_translations.sql"));
    before = await owner(async () => ({
      data: await dataFingerprint(pgHandle(), "ibvs"),
      history: await history(pgHandle()),
      catalog: await catalog(pgHandle(), "ibvs"),
    }));
  });
});

describe("applying db/manual/apply-020-021-supabase.sql", () => {
  it("applies in the SQL Editor, as the owner, without disturbing the session defaults", async () => {
    await owner(async () => {
      await applyHostedScript(pgHandle());
      expect((await pgHandle().query<{ search_path: string }>("SHOW search_path")).rows[0].search_path).toBe(EDITOR_SEARCH_PATH);
    });
    // The application connection's own search_path is untouched by the script's SET LOCAL.
    expect((await pgHandle().query<{ search_path: string }>("SHOW search_path")).rows[0].search_path).toBe(`${appSearchPath("ibvs").replace(/,/g, ", ")}`);
  });

  it("leaves every pre-existing table byte-identical (row counts and content checksums)", async () => {
    const after = await owner(() => dataFingerprint(pgHandle(), "ibvs"));
    for (const table of NEW_TABLES) expect(after[table]).toBe("0:-");
    const existing = Object.fromEntries(Object.entries(after).filter(([t]) => !NEW_TABLES.includes(t)));
    expect(existing).toEqual(before.data);
    expect(Object.keys(existing).length).toBeGreaterThan(30);
    const nowHistory = await history(pgHandle());
    expect(nowHistory.slice(0, before.history.length)).toEqual(before.history);
    expect(nowHistory.slice(before.history.length).map((r) => r.name)).toEqual(["020_mfa_step_up.sql", "021_assignment_list_index.sql"]);
    const cat = await catalog(pgHandle(), "ibvs");
    expect(before.catalog.filter((i) => !cat.includes(i))).toEqual([]);
  });

  it("orders 020 before 021, records both after 018, and 019 stays intentionally unused", async () => {
    const text = await readFile(SCRIPT, "utf8");
    const at = (needle: string) => text.indexOf(needle);
    expect(at("CREATE TABLE ibvs.mfa_step_up_attempts")).toBeGreaterThan(-1);
    expect(at("CREATE TABLE ibvs.mfa_step_ups")).toBeGreaterThan(at("CREATE TABLE ibvs.mfa_step_up_attempts"));
    expect(at("INSERT INTO ibvs.schema_migrations(name) VALUES ('020")).toBeGreaterThan(at("CREATE TABLE ibvs.mfa_step_ups"));
    expect(at("INSERT INTO ibvs.schema_migrations(name) VALUES ('021")).toBeGreaterThan(at("INSERT INTO ibvs.schema_migrations(name) VALUES ('020"));
    const names = (await migrationFiles()).filter((f) => f >= "018");
    expect(names).toEqual(["018_site_name_translations.sql", "020_mfa_step_up.sql", "021_assignment_list_index.sql"]);
    expect(REQUIRED_MIGRATIONS.some((n) => n.startsWith("019"))).toBe(false);
    expect((await history(pgHandle())).some((r) => r.name.startsWith("019"))).toBe(false);
    // The strict gate would catch a reversed order: 021 recorded before 020 is reported, then rolled back.
    const db = getDb();
    await owner(async () => {
      await pgHandle().exec("BEGIN");
      try {
        await pgHandle().query("UPDATE ibvs.schema_migrations SET applied_at = applied_at - interval '1 day' WHERE name = '021_assignment_list_index.sql'");
        const reversed = await verifyMigrationHistory(await db);
        expect(reversed.ok).toBe(false);
        expect(reversed.problems).toEqual(["out of order: 021_assignment_list_index.sql applied before 020_mfa_step_up.sql"]);
      } finally {
        await pgHandle().exec("ROLLBACK");
      }
    });
  });
});

describe("db:verify and /api/health after the script (release candidate logic)", () => {
  it("health is 200 with no detail; the administrator view is complete 20/20 at 021", async () => {
    expect(await client.get(null, "health")).toEqual({ status: 200, body: { status: "ok" } });
    expect(await client.get(A, "admin/health")).toMatchObject({ status: 200, body: { complete: true, requiredCount: 20, appliedCount: 20, latest: "021_assignment_list_index.sql", missing: [] } });
    const status = await migrationStatus(await getDb());
    expect(publicHealth(status)).toEqual({ httpStatus: 200, body: { status: "ok" } });
  });

  it("the real scripts/verify-migrations.ts exits 0 and reports 20 recorded, with no 'unexpected' complaint", async () => {
    const run = await runVerifyScript();
    expect(run).toMatchObject({ exitCode: 0, crash: null });
    expect(run.stdout).toBe("Migrations verified: 20 recorded, none missing or out of order.");
    expect(run.stderr).toBe("");
  });
});

describe("sessions created before the migration", () => {
  it("keep working without signing anyone out: reads, worker access and a change inside the window", async () => {
    expect(await client.get(A, "me")).toMatchObject({ status: 200, body: { mfa: { enrolled: true } } });
    expect(await client.get(B, "me")).toMatchObject({ status: 200 });
    expect(await client.get(W, "me")).toMatchObject({ status: 200, body: { role: "worker" } });
    expect((await client.get(W, "inventory")).status).toBe(403);
    expect((await assign(A, 1)).status).toBe(201);
    expect(await count("mfa_step_ups")).toBe(0);
  });

  it("get no implicit step-up: after 15 minutes a sensitive change is refused with the step-up hint, and fails closed", async () => {
    clock.advance(16 * MINUTE);
    const refused = await assign(A, 2);
    expect(refused).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED", action: "mfa_step_up_required" } });
    // Reads stay allowed inside the 12-hour session, as before the migration.
    expect((await client.get(A, "inventory")).status).toBe(200);
    expect(await count("mfa_step_ups")).toBe(0);
    expect((await pgHandle().query<{ n: number }>(`SELECT count(*)::int AS n FROM ibvs.assignments WHERE face_id = $1`, [faceIds[2]])).rows[0].n).toBe(0);
  });

  it("an invalid code is refused and recorded as a failed attempt, which refreshes nothing", async () => {
    const wrong = await client.stepUp(A, { code: await client.wrongTotp() });
    expect(wrong).toMatchObject({ status: 422, body: { code: "STEP_UP_INVALID_CODE" } });
    expect(await count("mfa_step_up_attempts")).toBe(1);
    expect(await count("mfa_step_ups")).toBe(0);
    expect((await assign(A, 2)).status).toBe(403);
  });

  it("a valid authenticator code refreshes only that session, for the same 15 minutes", async () => {
    clock.advance(MINUTE + 1000);
    const ok = await client.stepUp(A, { code: await client.totp() });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, method: "totp", windowSeconds: 900 } });
    expect((await assign(A, 2)).status).toBe(201);
    expect((await assign(B, 3)).status).toBe(403);
    expect(await count("mfa_step_ups")).toBe(1);
    const [row] = (await pgHandle().query<{ session_id: string; user_id: string; method: string }>("SELECT session_id,user_id,method FROM ibvs.mfa_step_ups")).rows;
    expect(row.method).toBe("totp");
    expect(row.session_id).not.toBe("");
    clock.advance(16 * MINUTE);
    expect((await assign(A, 3)).status).toBe(403);
  });

  it("a one-time backup code works once for the other session, and its reuse is refused", async () => {
    clock.advance(MINUTE + 1000);
    const code = client.backupCodes[0];
    expect(await client.stepUp(B, { method: "backup_code", code })).toMatchObject({ status: 200, body: { ok: true, method: "backup_code" } });
    expect((await assign(B, 3)).status).toBe(201);
    clock.advance(MINUTE + 1000);
    expect(await client.stepUp(A, { method: "backup_code", code })).toMatchObject({ status: 422, body: { code: "STEP_UP_INVALID_CODE" } });
  });

  it("a replayed authenticator code is refused, and a new sign-in (password then TOTP) gets a fresh window", async () => {
    clock.advance(MINUTE + 1000);
    const code = await client.totp();
    expect((await client.stepUp(A, { code })).status).toBe(200);
    clock.advance(MINUTE + 1000);
    expect(await client.stepUp(A, { code })).toMatchObject({ status: 422, body: { code: "STEP_UP_INVALID_CODE" } });
    clock.advance(20 * MINUTE);
    const fresh = await client.signIn("up-admin@qa.invalid");
    expect((await assign(fresh, 4)).status).toBe(201);
  });

  it("every outcome is also in the append-only audit log, and the rows are bound to user and session", async () => {
    const audit = (await pgHandle().query<{ outcome: string; reason: string | null }>(
      `SELECT detail->>'outcome' AS outcome, detail->>'reason' AS reason FROM ibvs.audit_events WHERE organization_id = $1 AND action = 'mfa.step_up'`, [org])).rows;
    expect(audit.filter((r) => r.outcome === "success").length).toBe(3);
    expect(audit.filter((r) => r.outcome === "failure").map((r) => r.reason).sort()).toEqual(["invalid_code", "invalid_code", "invalid_code"]);
    const bound = (await pgHandle().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ibvs.mfa_step_ups s JOIN ibvs.session x ON x.id = s.session_id AND x."userId" = s.user_id`)).rows[0].n;
    expect(bound).toBe(3);
  });
});

describe("permissions of the runtime role on the new tables", () => {
  it("ibvs_app has SELECT and INSERT only; UPDATE, DELETE and TRUNCATE are denied before any trigger runs", async () => {
    const privilege = async (table: string, p: string) =>
      (await pgHandle().query<{ ok: boolean }>(`SELECT has_table_privilege('ibvs_app', 'ibvs.${table}', $1) AS ok`, [p])).rows[0].ok;
    for (const table of NEW_TABLES) {
      expect(await privilege(table, "SELECT")).toBe(true);
      expect(await privilege(table, "INSERT")).toBe(true);
      for (const p of ["UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await privilege(table, p)).toBe(false);
    }
    await expect(pgHandle().exec("UPDATE ibvs.mfa_step_ups SET method = 'totp'")).rejects.toMatchObject({ code: "42501" });
    await expect(pgHandle().exec("DELETE FROM ibvs.mfa_step_up_attempts")).rejects.toMatchObject({ code: "42501" });
    await expect(pgHandle().exec("TRUNCATE ibvs.mfa_step_ups")).rejects.toMatchObject({ code: "42501" });
    expect(await count("mfa_step_ups")).toBe(3);
  });

  it("the Supabase API roles (anon, authenticated) cannot even see the schema", async () => {
    for (const role of ["anon", "authenticated"])
      await asRole(pgHandle(), role, async () => {
        await expect(pgHandle().query("SELECT * FROM ibvs.mfa_step_ups")).rejects.toMatchObject({ code: "42501" });
        await expect(pgHandle().query("INSERT INTO ibvs.mfa_step_up_attempts(id) VALUES('x')")).rejects.toMatchObject({ code: "42501" });
      });
  });

  it("even the owner cannot change or delete a row: the deny_change triggers fire", async () => {
    await owner(async () => {
      await expect(pgHandle().exec("UPDATE ibvs.mfa_step_ups SET method = 'totp'")).rejects.toThrow(/Immutable/);
      await expect(pgHandle().exec("DELETE FROM ibvs.mfa_step_ups")).rejects.toThrow(/Immutable/);
      await expect(pgHandle().exec("UPDATE ibvs.mfa_step_up_attempts SET method = 'totp'")).rejects.toThrow(/Immutable/);
      await expect(pgHandle().exec("DELETE FROM ibvs.mfa_step_up_attempts")).rejects.toThrow(/Immutable/);
      const triggers = (await pgHandle().query<{ f: string; e: string }>(
        `SELECT (t.tgfoid = 'ibvs.deny_change()'::regprocedure)::text AS f, t.tgenabled::text AS e FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = ANY($1) AND NOT t.tgisinternal`, [NEW_TABLES])).rows;
      expect(triggers).toEqual([{ f: "true", e: "O" }, { f: "true", e: "O" }]);
    });
  });

  it("the application cannot disable the append-only protection or read other tables' data through the new ones", async () => {
    await expect(pgHandle().exec("ALTER TABLE ibvs.mfa_step_ups DISABLE TRIGGER ALL")).rejects.toMatchObject({ code: "42501" });
    await expect(pgHandle().exec("DROP TABLE ibvs.mfa_step_ups")).rejects.toMatchObject({ code: "42501" });
    // A TRUNCATE by the table owner is the one thing the row triggers do not cover (no statement-level trigger exists).
    // That needs the owner role, which the application never holds.
    expect((await pgHandle().query<{ owner: string }>("SELECT tableowner AS owner FROM pg_tables WHERE tablename = 'mfa_step_ups'")).rows[0].owner).not.toBe("ibvs_app");
  });
});

describe("the same database seen by the editor session afterwards", () => {
  it("is unchanged in shape by the session role switches above, and the app search_path is the hosted one", async () => {
    expect(appSearchPath("ibvs")).toBe("ibvs,extensions,public");
    await owner(async () => {
      const cat = await catalog(pgHandle(), "ibvs");
      expect(cat.some((i) => i.startsWith("index:assignments_org_list:"))).toBe(true);
      expect(asDb(pgHandle())).toBeTruthy();
    });
  });
});
