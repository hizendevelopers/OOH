import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { testDirectory } from "../scripts/test-directory";
import { Browser, Client, MINUTE, appSearchPath, buildAt018, makeClock, runVerifyScript } from "./db-verification-harness";

// Database state (c): the hosted database at 018 (020/021 not applied) with the RELEASE CANDIDATE application, which is
// what happens if the candidate is deployed before the manual script runs. It must fail closed and report itself
// unhealthy; it must not crash and must not hand out a sensitive-change window it cannot record. Local PGlite only,
// running as the restricted ibvs_app role with the hosted search_path.
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));

const { getDb, closeDb } = await import("../apps/web/src/server/db");
const { createAuth } = await import("../apps/web/src/server/auth");
const { provision } = await import("../apps/web/src/server/provision");
const stepUpRoute = await import("../apps/web/src/app/api/security/step-up/route");
const apiRoute = await import("../apps/web/src/app/api/[...path]/route");

const org = "c-org";
const password = randomBytes(24).toString("base64url");
const clock = makeClock();
const pgHandle = () => (globalThis as unknown as { ibvsPglite: PGlite }).ibvsPglite;
let client: Client;
let workerId = "";
const faceIds: string[] = [];
let A: Browser;
let W: Browser;
const assign = (b: Browser, i: number) => client.post(b, "assignments", { faceIds: [faceIds[i]], workerId, dueDate: "2027-02-01" });

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_MIGRATION_URL;
  const dir = await testDirectory("dbv-at018-");
  await buildAt018(dir, false);
  process.env.IBVS_LOCAL_DB = dir;
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  process.env.IBVS_REQUIRE_SIGN_IN = "true";
  const db = await getDb();
  await db.query(`SET search_path TO ${appSearchPath("ibvs")}`);
  await db.query("INSERT INTO organizations(id,name) VALUES($1,$1)", [org]);
  await provision({ name: "C Admin", email: "c-admin@qa.invalid", password, role: "admin", organizationId: org });
  workerId = (await provision({ name: "C Worker", email: "c-worker@qa.invalid", password, role: "worker", organizationId: org })).id;
  await db.query("INSERT INTO billboard_structures(id,organization_id,code,city,zone) VALUES('c-st',$1,'C-ST','Baghdad','Z')", [org]);
  for (let i = 0; i < 4; i++) {
    const id = crypto.randomUUID();
    await db.query("INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) VALUES($1,$2,'c-st',$3,'N','C face',false)", [id, org, `CF-${i}`]);
    faceIds.push(id);
  }
  client = new Client({ auth: (await createAuth()) as unknown as never, stepUpRoute, apiRoute, request }, password);
  await client.enroll("c-admin@qa.invalid");
  await pgHandle().exec("SET ROLE ibvs_app");
  clock.start();
  clock.advance(2000);
  A = await client.signIn("c-admin@qa.invalid");
  W = await client.signIn("c-worker@qa.invalid");
}, 300_000);

afterAll(async () => {
  clock.stop();
  await pgHandle()?.exec("RESET ROLE").catch(() => undefined);
  await closeDb();
});

describe("release candidate against a database still at 018", () => {
  it("/api/health reports unavailable (503) without a crash and without any detail", async () => {
    const health = await client.get(null, "health");
    expect(health).toEqual({ status: 503, body: { status: "unavailable" } });
    expect(JSON.stringify(health.body)).not.toMatch(/\d{3}_|migration|mfa|postgres|ibvs/i);
  });

  it("the administrator health view names exactly the two missing migrations", async () => {
    expect(await client.get(A, "admin/health")).toMatchObject({
      status: 200,
      body: { complete: false, requiredCount: 20, appliedCount: 18, latest: "018_site_name_translations.sql", missing: ["020_mfa_step_up.sql", "021_assignment_list_index.sql"] },
    });
  });

  it("the deployment gate (real scripts/verify-migrations.ts) exits 1 with 'missing' lines only", async () => {
    const run = await runVerifyScript();
    expect(run).toMatchObject({ exitCode: 1, crash: null, stdout: "" });
    expect(run.stderr.split("\n")).toEqual([
      "Migration verification failed:",
      "  - missing: 020_mfa_step_up.sql",
      "  - missing: 021_assignment_list_index.sql",
    ]);
  });

  it("the new tables do not exist, and the step-up lookup sees that as SQLSTATE 42P01", async () => {
    expect((await pgHandle().query<{ a: string | null; b: string | null }>("SELECT to_regclass('ibvs.mfa_step_ups')::text AS a, to_regclass('ibvs.mfa_step_up_attempts')::text AS b")).rows[0]).toEqual({ a: null, b: null });
    await expect(pgHandle().query("SELECT max(verified_at) FROM mfa_step_ups")).rejects.toMatchObject({ code: "42P01" });
  });

  it("sign-in, reads, worker access and an in-window change keep working (the window is measured from sign-in)", async () => {
    expect(await client.get(A, "me")).toMatchObject({ status: 200, body: { role: "admin", mfa: { enrolled: true } } });
    expect((await client.get(A, "inventory")).status).toBe(200);
    expect(await client.get(W, "me")).toMatchObject({ status: 200, body: { role: "worker" } });
    expect((await assign(A, 0)).status).toBe(201);
  });

  it("fails closed after 15 minutes: the change is refused and the step-up route cannot grant a window", async () => {
    clock.advance(16 * MINUTE);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await assign(A, 1)).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED", action: "mfa_step_up_required" } });
      // The refusal tells the client to step up, but the step-up cannot be recorded without the table.
      const stepUp = await client.stepUp(A, { code: await client.totp() });
      expect(stepUp.status).toBe(503);
      expect(stepUp.body).toMatchObject({ error: "Service unavailable. Try again." });
      expect(stepUp.body).not.toHaveProperty("ok");
      expect(errors.mock.calls.some((c) => String(c[0]).includes('"category":"step_up_failed"'))).toBe(true);
      // Nothing logged contains the code, the session id or the user id.
      expect(errors.mock.calls.map((c) => String(c[0])).join("\n")).not.toMatch(/c-admin|session/i);
    } finally {
      errors.mockRestore();
    }
    expect(await assign(A, 1)).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED" } });
    expect((await pgHandle().query<{ n: number }>("SELECT count(*)::int AS n FROM ibvs.assignments WHERE face_id = $1", [faceIds[1]])).rows[0].n).toBe(0);
  });

  it("reads and the worker's own work are unaffected, and a fresh sign-in restores the window", async () => {
    expect((await client.get(A, "inventory")).status).toBe(200);
    expect((await client.get(W, "me")).status).toBe(200);
    const fresh = await client.signIn("c-admin@qa.invalid");
    expect((await assign(fresh, 1)).status).toBe(201);
  });

  it("a worker cannot call the step-up route at all", async () => {
    expect(await client.stepUp(W, { code: "123456" })).toMatchObject({ status: 403 });
  });
});
