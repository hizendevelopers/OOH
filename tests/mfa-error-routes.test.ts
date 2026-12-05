import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb } from "../apps/web/src/server/db";
import type { ServerActor } from "../apps/web/src/server/mfa-gate";
import { assignOperation, FACE_STATUS_MAX_IDS } from "../apps/web/src/components/bulk-operations";
import { FACE_STATUS_MAX_IDS as SERVER_MAX } from "../apps/web/src/server/face-status";

// The session is a test double, as in mfa-routes.test.ts. The gate, routes, services and database are real.
const session = vi.hoisted(() => ({ actor: undefined as ServerActor | undefined }));
vi.mock("@/server/access", () => ({ currentActor: async () => session.actor!, signInRequired: () => true }));

const origin = "http://localhost:3000";
const org = "mfa-err-org";
const now = Date.now();
const admin = (secondFactor: ServerActor["secondFactor"]): ServerActor => ({
  id: "mfa-err-admin",
  organizationId: org,
  role: "admin",
  name: "Admin",
  email: "mfa-err-admin@qa.invalid",
  secondFactor,
});
const stale = admin({ enrolled: true, verifiedAt: now - 3 * 3600_000, sessionCreatedAt: now - 20 * 60_000, sessionId: "s" });
const fresh = admin({ enrolled: true, verifiedAt: now - 3 * 3600_000, sessionCreatedAt: now - 60_000, sessionId: "s" });
const unenrolled = admin({ enrolled: false, verifiedAt: null, sessionCreatedAt: now - 60_000 });

type Handler = (request: Request) => Promise<Response>;
async function call(handler: Handler, method: string, path: string, body?: unknown) {
  const init: RequestInit =
    method === "GET" ? { method } : { method, headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) };
  const response = await handler(new Request(`${origin}/api/${path}`, init));
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("mfa-error-routes-");
  await migrate();
  const db = await getDb();
  await db.query("INSERT INTO organizations(id,name) VALUES($1,$1),('mfa-err-other','Other')", [org]);
  for (const [id, role] of [["mfa-err-admin", "admin"], ["mfa-err-worker", "worker"], ["mfa-err-worker-2", "worker"]] as const) {
    await db.query('INSERT INTO "user"(id,name,email) VALUES($1,$1,$2)', [id, `${id}@qa.invalid`]);
    await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES($1,$2,$3)", [org, id, role]);
    if (role === "worker") await db.query("INSERT INTO worker_profiles(user_id,organization_id,active) VALUES($1,$2,true)", [id, org]);
  }
});
afterAll(closeDb);
beforeEach(() => {
  session.actor = undefined;
});

describe("every API route reports a second-factor refusal the same way", () => {
  const stepUpBody = { code: "MFA_REAUTH_REQUIRED", action: "mfa_step_up_required", error: "Sign in again with your authenticator code to make this change." };
  it("returns code and the step-up action for an expired window on each route that changes data", async () => {
    session.actor = stale;
    const cases: [string, () => Promise<{ default?: unknown } & Record<string, unknown>>, string, string][] = [
      ["[...path]", () => import("../apps/web/src/app/api/[...path]/route"), "POST", "assignments"],
      ["reviews", () => import("../apps/web/src/app/api/reviews/[[...path]]/route"), "POST", "reviews/x/decision"],
      ["inspections", () => import("../apps/web/src/app/api/inspections/[[...path]]/route"), "POST", "inspections"],
      ["locations", () => import("../apps/web/src/app/api/locations/route"), "POST", "locations"],
      ["dimensions", () => import("../apps/web/src/app/api/locations/dimensions/route"), "POST", "locations/dimensions"],
      ["exceptions", () => import("../apps/web/src/app/api/locations/exceptions/route"), "POST", "locations/exceptions"],
      ["sites", () => import("../apps/web/src/app/api/sites/route"), "POST", "sites"],
      ["addresses", () => import("../apps/web/src/app/api/addresses/route"), "POST", "addresses"],
    ];
    for (const [name, load, method, path] of cases) {
      const handler = (await load())[method] as Handler;
      const result = await call(handler, method, path, {});
      expect({ name, ...result }).toMatchObject({ name, status: 403, body: stepUpBody });
    }
  });

  it("returns the code without the step-up action when a full sign-in or enrollment is needed", async () => {
    session.actor = unenrolled;
    const nearby = await import("../apps/web/src/app/api/locations/nearby/route");
    const result = await nearby.GET(new Request(`${origin}/api/locations/nearby?latitude=33.3&longitude=44.4`));
    const body = (await result.json()) as Record<string, unknown>;
    expect(result.status).toBe(403);
    expect(body).toMatchObject({ code: "MFA_SETUP_REQUIRED" });
    expect(body).not.toHaveProperty("action");
    const reviews = await import("../apps/web/src/app/api/reviews/[[...path]]/route");
    const decision = await call(reviews.POST, "POST", "reviews/x/decision", {});
    expect(decision).toMatchObject({ status: 403, body: { code: "MFA_SETUP_REQUIRED", requestId: expect.any(String) } });
    expect(decision.body).not.toHaveProperty("action");
  });
});

describe("face status by id, for reconciling a bulk assignment", () => {
  const ids: string[] = [];
  let foreign = "";
  beforeAll(async () => {
    const db = await getDb();
    await db.query("INSERT INTO billboard_structures(id,organization_id,code,city,zone) VALUES('mfa-err-st',$1,'ME-1','Erbil','Z'),('mfa-err-st-2','mfa-err-other','ME-2','Erbil','Z')", [org]);
    for (let i = 0; i < 3; i++) {
      const id = crypto.randomUUID();
      ids.push(id);
      await db.query("INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) VALUES($1,$2,'mfa-err-st',$3,'N','Face',false)", [id, org, `ME-${i}`]);
    }
    foreign = crypto.randomUUID();
    await db.query("INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) VALUES($1,'mfa-err-other','mfa-err-st-2','MO-1','N','Face',false)", [foreign]);
    await db.query("INSERT INTO assignments(id,organization_id,face_id,worker_id,assigned_by,due_date) VALUES($1,$2,$3,'mfa-err-worker','mfa-err-admin','2027-02-01')", [crypto.randomUUID(), org, ids[0]]);
    await db.query("INSERT INTO assignments(id,organization_id,face_id,worker_id,assigned_by,due_date) VALUES($1,$2,$3,'mfa-err-worker-2','mfa-err-admin','2027-02-01')", [crypto.randomUUID(), org, ids[1]]);
  });

  it("reports this organization's faces only, works with an expired window, and limits the request", async () => {
    const route = await import("../apps/web/src/app/api/[...path]/route");
    expect(FACE_STATUS_MAX_IDS).toBe(SERVER_MAX);
    // A read: allowed even when the sensitive window has passed (that is when reconciling is needed).
    session.actor = stale;
    const result = await call(route.GET, "GET", `faces/status?ids=${[...ids, foreign].join(",")}`);
    expect(result.status).toBe(200);
    const rows = result.body as unknown as { id: string; status: string | null; worker_id: string | null }[];
    expect(rows.map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(rows.find((r) => r.id === ids[0])).toMatchObject({ status: "assigned", worker_id: "mfa-err-worker" });
    expect(rows.find((r) => r.id === ids[2])).toMatchObject({ status: null, worker_id: null });
    // Malformed or too many ids are refused.
    expect((await call(route.GET, "GET", "faces/status?ids=not-a-uuid")).status).toBe(422);
    expect((await call(route.GET, "GET", "faces/status")).status).toBe(422);
    const tooMany = Array.from({ length: SERVER_MAX + 1 }, () => crypto.randomUUID()).join(",");
    expect((await call(route.GET, "GET", `faces/status?ids=${tooMany}`)).status).toBe(422);
    // Workers cannot use it.
    session.actor = { id: "mfa-err-worker", organizationId: org, role: "worker", name: "W", email: "w@qa.invalid" };
    expect((await call(route.GET, "GET", `faces/status?ids=${ids[0]}`)).status).toBe(403);
  });

  it("classifies faces by id, so a face outside the inventory list cap is never mistaken for a missing one", async () => {
    session.actor = fresh;
    const route = await import("../apps/web/src/app/api/[...path]/route");
    const requested: string[] = [];
    const fetchImpl = (async (input: string) => {
      requested.push(input);
      return route.GET(new Request(origin + input));
    }) as typeof fetch;
    const op = assignOperation(fetchImpl);
    const found = await op.reconcile([...ids, foreign], { workerId: "mfa-err-worker", dueDate: "2027-02-01" });
    expect(found).toEqual({
      applied: [ids[0]],
      pending: [ids[2]],
      conflicts: [
        { item: ids[1], reason: "assigned_to_other_worker" },
        { item: foreign, reason: "not_found" },
      ],
    });
    // It never reads the capped inventory list.
    expect(requested.every((url) => url.startsWith("/api/faces/status?ids="))).toBe(true);
    // More than one request's worth of ids is split.
    requested.length = 0;
    const many = [...ids, ...Array.from({ length: SERVER_MAX }, () => crypto.randomUUID())];
    const split = await op.reconcile(many, { workerId: "mfa-err-worker", dueDate: "2027-02-01" });
    expect(requested.length).toBe(2);
    expect(split.applied.length + split.pending.length + split.conflicts.length).toBe(many.length);
  });
});
