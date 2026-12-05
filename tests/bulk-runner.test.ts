import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BULK_MAX_AGE_MS,
  createBulkOperation,
  listUnfinishedOperations,
  loadBulkOperation,
  outcomeFromResponse,
  runBulkOperation,
  type BulkStorage,
  type Reconciliation,
  type SendOutcome,
} from "../apps/web/src/components/bulk-runner";
import { assignOperation, moveCityOperation, moveCityTotals, type AssignParams } from "../apps/web/src/components/bulk-operations";

// Browser storage stand-in. Survives a "reload" because a reload just builds a new runner from what is stored.
class MemoryStorage implements BulkStorage {
  map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

// A server with the same rules as assign(): each batch is one transaction, and a face with an active
// assignment makes the whole batch fail with 409.
class FakeAssignServer {
  assigned = new Map<string, string>(); // faceId -> workerId
  applied: string[][] = []; // every committed batch, to detect double application
  stepUpNeeded = false;
  // Scripted faults for the next sends: "lose-after-commit" commits then loses the answer; "lose-before" loses
  // the request before it reaches the server.
  faults: ("lose-after-commit" | "lose-before" | "gateway-after-commit")[] = [];
  sends = 0;
  send = async (items: string[], params: AssignParams): Promise<SendOutcome<{ assigned: number }>> => {
    this.sends++;
    const fault = this.faults.shift();
    if (fault === "lose-before") return { kind: "unknown", message: "Failed to fetch" };
    if (this.stepUpNeeded) return { kind: "step_up" };
    if (items.some((id) => this.assigned.has(id))) return { kind: "rejected", status: 409, message: "A selected face already has an active assignment" };
    for (const id of items) this.assigned.set(id, params.workerId);
    this.applied.push([...items]);
    if (fault === "lose-after-commit") throw new TypeError("Failed to fetch");
    if (fault === "gateway-after-commit") return { kind: "unknown", message: "Bad gateway" };
    return { kind: "ok", result: { assigned: items.length } };
  };
  reconcile = async (items: string[], params: AssignParams): Promise<Reconciliation> => {
    const out: Reconciliation = { applied: [], pending: [], conflicts: [] };
    for (const id of items) {
      const worker = this.assigned.get(id);
      if (!worker) out.pending.push(id);
      else if (worker === params.workerId) out.applied.push(id);
      else out.conflicts.push({ item: id, reason: "assigned_to_other_worker" });
    }
    return out;
  };
  // No face is ever committed twice.
  expectNoDuplicates() {
    const all = this.applied.flat();
    expect(new Set(all).size).toBe(all.length);
  }
}

const faces = (n: number) => Array.from({ length: n }, (_, i) => `face-${String(i).padStart(4, "0")}`);
const params: AssignParams = { workerId: "worker-1", dueDate: "2027-02-01" };

describe("resumable bulk runner", () => {
  it("sends batches in order and clears its saved state when complete", async () => {
    const storage = new MemoryStorage();
    const server = new FakeAssignServer();
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(450), batchSize: 200 });
    expect(op.batches.map((b) => b.length)).toEqual([200, 200, 50]);
    const progress: number[] = [];
    const summary = await runBulkOperation(op, {
      storage,
      send: server.send,
      reconcile: server.reconcile,
      onStepUpRequired: async () => true,
      onProgress: (p) => progress.push(p.completedItems),
    });
    expect(summary).toMatchObject({ status: "completed", totalItems: 450, appliedItems: 450, alreadyAppliedItems: 0, conflicts: [], failure: null });
    expect(progress).toEqual([0, 200, 400]);
    expect(storage.length).toBe(0);
    server.expectNoDuplicates();
  });

  it("pauses on a step-up request, resends the same batch after the code is accepted, and never repeats a finished batch", async () => {
    const storage = new MemoryStorage();
    const server = new FakeAssignServer();
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(600), batchSize: 200 });
    let prompts = 0;
    const send = vi.fn(async (items: string[], p: AssignParams) => {
      // The window runs out after the first batch.
      if (server.applied.length === 1 && prompts === 0) server.stepUpNeeded = true;
      return server.send(items, p);
    });
    const summary = await runBulkOperation(op, {
      storage,
      send,
      reconcile: server.reconcile,
      onStepUpRequired: async () => {
        prompts++;
        // While the prompt is open, the saved state says batch 1 is not sent yet and batch 0 is done.
        const saved = loadBulkOperation(storage, op.id)!;
        expect(saved.status).toEqual(["done", "pending", "pending"]);
        server.stepUpNeeded = false;
        return true;
      },
    });
    expect(prompts).toBe(1);
    expect(summary).toMatchObject({ status: "completed", appliedItems: 600 });
    expect(server.applied.map((b) => b[0])).toEqual(["face-0000", "face-0200", "face-0400"]);
    server.expectNoDuplicates();
  });

  it("keeps progress when the prompt is cancelled, and resumes from the first unfinished batch after a reload", async () => {
    const storage = new MemoryStorage();
    const server = new FakeAssignServer();
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(500), batchSize: 200 });
    const first = await runBulkOperation(op, {
      storage,
      send: async (items, p) => {
        if (server.applied.length === 1) server.stepUpNeeded = true;
        return server.send(items, p);
      },
      reconcile: server.reconcile,
      onStepUpRequired: async () => false,
    });
    expect(first).toMatchObject({ status: "paused", appliedItems: 200, remainingBatches: 2 });
    // Reload: only what is in storage survives. Another user's tab never sees it.
    expect(listUnfinishedOperations(storage, "someone-else")).toEqual([]);
    const [saved] = listUnfinishedOperations(storage, "admin-1", "assign");
    expect(saved.id).toBe(op.id);
    expect(saved.status).toEqual(["done", "pending", "pending"]);
    server.stepUpNeeded = false;
    const second = await runBulkOperation(saved as typeof op, { storage, send: server.send, reconcile: server.reconcile, onStepUpRequired: async () => true });
    expect(second).toMatchObject({ status: "completed", totalItems: 500, appliedItems: 500 });
    expect(server.applied.length).toBe(3);
    server.expectNoDuplicates();
    expect(storage.length).toBe(0);
  });

  it("reconciles a batch whose answer was lost after it committed, instead of resending it", async () => {
    const storage = new MemoryStorage();
    const server = new FakeAssignServer();
    server.faults = [undefined as never, "lose-after-commit"];
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(600), batchSize: 200 });
    const reconcile = vi.fn(server.reconcile);
    const summary = await runBulkOperation(op, { storage, send: server.send, reconcile, onStepUpRequired: async () => true });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ status: "completed", totalItems: 600, appliedItems: 400, alreadyAppliedItems: 200, conflicts: [] });
    expect(server.applied.length).toBe(3);
    server.expectNoDuplicates();
  });

  it("resends only the pending items when a lost request never reached the server, or a gateway error hid a commit", async () => {
    const storage = new MemoryStorage();
    const server = new FakeAssignServer();
    server.faults = ["lose-before", "gateway-after-commit"];
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(300), batchSize: 200 });
    const summary = await runBulkOperation(op, { storage, send: server.send, reconcile: server.reconcile, onStepUpRequired: async () => true });
    expect(summary).toMatchObject({ status: "completed", appliedItems: 100, alreadyAppliedItems: 200 });
    server.expectNoDuplicates();
  });

  it("after a reload during an in-flight batch, reconciles it first and does not double-apply", async () => {
    const storage = new MemoryStorage();
    const server = new FakeAssignServer();
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(400), batchSize: 200 });
    // The page goes away while batch 1 is in flight: the server commits, the tab never hears back.
    const abort = new AbortController();
    let stall: (() => void) | undefined;
    const run = runBulkOperation(op, {
      storage,
      send: async (items, p) => {
        const outcome = await server.send(items, p);
        if (server.applied.length === 2) {
          await new Promise<void>((resolve) => (stall = resolve));
          throw new TypeError("page unloaded");
        }
        return outcome;
      },
      reconcile: server.reconcile,
      onStepUpRequired: async () => true,
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(stall).toBeDefined());
    // What a reload finds in storage at this moment.
    const snapshot = new MemoryStorage();
    for (const [k, v] of storage.map) snapshot.setItem(k, v);
    abort.abort();
    stall!();
    await run;
    const [saved] = listUnfinishedOperations(snapshot, "admin-1");
    expect(saved.status).toEqual(["done", "sending"]);
    const reconcile = vi.fn(server.reconcile);
    const send = vi.fn(server.send);
    const resumed = await runBulkOperation(saved as typeof op, { storage: snapshot, send, reconcile, onStepUpRequired: async () => true });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(resumed).toMatchObject({ status: "completed", appliedItems: 200, alreadyAppliedItems: 200 });
    server.expectNoDuplicates();
  });

  it("on a 409, assigns what it still can and lists faces taken by someone else; nothing is skipped silently", async () => {
    const storage = new MemoryStorage();
    const server = new FakeAssignServer();
    server.assigned.set("face-0005", "worker-2");
    server.assigned.set("face-0006", "worker-1"); // assigned to the same worker earlier
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(10), batchSize: 200 });
    const summary = await runBulkOperation(op, { storage, send: server.send, reconcile: server.reconcile, onStepUpRequired: async () => true });
    expect(summary).toMatchObject({
      status: "completed",
      appliedItems: 8,
      alreadyAppliedItems: 1,
      conflicts: [{ item: "face-0005", reason: "assigned_to_other_worker" }],
    });
    expect(server.assigned.get("face-0005")).toBe("worker-2");
    server.expectNoDuplicates();
  });

  it("stops with a resumable failure on a definite refusal, and on a reconcile that cannot be trusted", async () => {
    const storage = new MemoryStorage();
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(3), batchSize: 2 });
    const refused = await runBulkOperation(op, {
      storage,
      send: async () => ({ kind: "rejected", status: 422, message: "Select an active worker in this organization" }),
      reconcile: async () => ({ applied: [], pending: [], conflicts: [] }),
      onStepUpRequired: async () => true,
    });
    expect(refused).toMatchObject({ status: "stopped", failure: { batchIndex: 0, status: 422, message: "Select an active worker in this organization" }, appliedItems: 0 });
    expect(loadBulkOperation(storage, op.id)?.status).toEqual(["failed", "pending"]);
    // A reconcile that does not account for every item is not believed: the batch stays unknown.
    const lost = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(2), batchSize: 2 });
    const send = vi.fn(async (): Promise<SendOutcome<unknown>> => ({ kind: "unknown", message: "offline" }));
    const interrupted = await runBulkOperation(lost, {
      storage,
      send,
      reconcile: async (items) => ({ applied: [], pending: items.slice(1), conflicts: [] }),
      onStepUpRequired: async () => true,
    });
    expect(interrupted.status).toBe("interrupted");
    expect(send).toHaveBeenCalledTimes(1);
    expect(loadBulkOperation(storage, lost.id)?.status).toEqual(["sending"]);
    // An offline reconcile also leaves it unknown, to be checked again on resume.
    const again = await runBulkOperation(loadBulkOperation(storage, lost.id)!, {
      storage,
      send,
      reconcile: async () => {
        throw new Error("offline");
      },
      onStepUpRequired: async () => true,
    });
    expect(again.status).toBe("interrupted");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("gives up after repeated step-up requests for one batch, and refuses to run the same operation twice at once", async () => {
    const storage = new MemoryStorage();
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(1), batchSize: 1 });
    const prompts = vi.fn(async () => true);
    const summary = await runBulkOperation(op, { storage, send: async () => ({ kind: "step_up" }), reconcile: async () => ({ applied: [], pending: [], conflicts: [] }), onStepUpRequired: prompts });
    expect(summary.status).toBe("paused");
    expect(prompts).toHaveBeenCalledTimes(3);
    let release!: () => void;
    const slow = runBulkOperation(op, {
      storage,
      send: () => new Promise((resolve) => (release = () => resolve({ kind: "ok", result: null }))),
      reconcile: async () => ({ applied: [], pending: [], conflicts: [] }),
      onStepUpRequired: async () => true,
    });
    await expect(runBulkOperation(op, { storage, send: async () => ({ kind: "ok", result: null }), reconcile: async () => ({ applied: [], pending: [], conflicts: [] }), onStepUpRequired: async () => true })).rejects.toThrow(/already running/);
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    expect((await slow).status).toBe("completed");
  });

  it("drops stale or corrupt saved operations, and refuses duplicate items", () => {
    const storage = new MemoryStorage();
    const old = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(1), batchSize: 1 });
    storage.setItem("ibvs-bulk-op:corrupt", "{not json");
    expect(listUnfinishedOperations(storage, "admin-1", undefined, old.createdAt + BULK_MAX_AGE_MS + 1)).toEqual([]);
    expect(storage.length).toBe(0);
    expect(() => createBulkOperation(storage, { kind: "assign", userId: "a", params, items: ["x", "x"], batchSize: 1 })).toThrow(/Duplicate/);
  });

  it("classifies server answers: step-up, definite refusals, and unknown outcomes", async () => {
    const r = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    expect(await outcomeFromResponse(r(201, { assigned: 2 }))).toEqual({ kind: "ok", result: { assigned: 2 } });
    expect(await outcomeFromResponse(r(403, { code: "MFA_REAUTH_REQUIRED", action: "mfa_step_up_required" }))).toEqual({ kind: "step_up" });
    // A refusal that needs a full sign-in is not a step-up.
    expect(await outcomeFromResponse(r(403, { code: "MFA_REAUTH_REQUIRED", error: "Sign in again" }))).toMatchObject({ kind: "rejected", status: 403 });
    expect(await outcomeFromResponse(r(409, { error: "A selected face already has an active assignment" }))).toMatchObject({ kind: "rejected", status: 409 });
    expect(await outcomeFromResponse(r(401, { error: "Sign in required" }))).toMatchObject({ kind: "rejected", status: 401 });
    expect(await outcomeFromResponse(new Response("<html>Bad gateway</html>", { status: 502 }))).toMatchObject({ kind: "unknown" });
    expect(await outcomeFromResponse(r(503, { error: "Service unavailable" }))).toMatchObject({ kind: "unknown" });
  });

  it("counts 'already there' as moved only in a batch resent after an unknown outcome, otherwise as kept", () => {
    const results = [
      { moved: 200, kept: [{ assignmentId: "x", reason: "already_there" }] },
      { moved: 0, kept: [{ assignmentId: "a", reason: "already_there" }, { assignmentId: "b", reason: "started" }] },
    ];
    // Batch 0 was answered normally: its visit was already with that worker before. Batch 1 was resent.
    expect(moveCityTotals(results, [false, true])).toEqual({ moved: 201, kept: 2 });
    // Without reconciliation facts nothing is overstated.
    expect(moveCityTotals(results)).toEqual({ moved: 200, kept: 3 });
  });

  it("tells which results come from batches resent after an unknown outcome", async () => {
    const storage = new MemoryStorage();
    const server = new FakeAssignServer();
    server.faults = [undefined as never, "gateway-after-commit"];
    const op = createBulkOperation(storage, { kind: "assign", userId: "admin-1", params, items: faces(5), batchSize: 2 });
    // Batch 1 commits but its answer is lost; the reconcile finds it applied, so it has no result of its own.
    // Batch 2 is answered normally.
    const summary = await runBulkOperation(op, { storage, send: server.send, reconcile: server.reconcile, onStepUpRequired: async () => true });
    expect(summary.results.length).toBe(2);
    expect(summary.resultsReconciled).toEqual([false, false]);
    // A batch that was lost before reaching the server is reconciled and resent: its result is marked.
    const storage2 = new MemoryStorage();
    const server2 = new FakeAssignServer();
    server2.faults = ["lose-before"];
    const op2 = createBulkOperation(storage2, { kind: "assign", userId: "admin-1", params, items: faces(3), batchSize: 2 });
    const summary2 = await runBulkOperation(op2, { storage: storage2, send: server2.send, reconcile: server2.reconcile, onStepUpRequired: async () => true });
    expect(summary2.resultsReconciled).toEqual([true, false]);
    // Saved operations from before this field existed still load.
    const legacy = createBulkOperation(storage2, { kind: "assign", userId: "admin-1", params, items: faces(1), batchSize: 1 });
    delete (legacy as { reconciled?: boolean[] }).reconciled;
    storage2.setItem("ibvs-bulk-op:" + legacy.id, JSON.stringify(legacy));
    expect(loadBulkOperation(storage2, legacy.id)).not.toBeNull();
  });
});

// The same runner against the real API route, database and gate. Only the session is a test double, as in
// mfa-routes.test.ts: its second-factor facts are what the server would derive, including a step-up time.
const session = vi.hoisted(() => ({
  state: { enrolled: true, verifiedAt: 0, sessionCreatedAt: 0, sessionId: "bulk-session" } as {
    enrolled: boolean;
    verifiedAt: number;
    sessionCreatedAt: number;
    sessionId: string;
    stepUpAt?: number;
  },
}));
vi.mock("@/server/access", () => ({
  currentActor: async () => ({
    id: "bulk-admin",
    organizationId: "bulk-org",
    role: "admin",
    name: "Bulk Admin",
    email: "bulk-admin@qa.invalid",
    secondFactor: { ...session.state },
  }),
  signInRequired: () => true,
}));

describe("bulk runner against the assignments route", async () => {
  const { testDirectory } = await import("../scripts/test-directory");
  const { migrate } = await import("../scripts/migrate");
  const { closeDb, getDb } = await import("../apps/web/src/server/db");
  const route = await import("../apps/web/src/app/api/[...path]/route");
  const origin = "http://localhost:3000";
  const ids: string[] = [];
  let dropNextAnswer = false;
  // Same-origin fetch into the route handler. dropNextAnswer simulates a connection lost after the server answered.
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    const url = origin + input;
    const request =
      init?.method === "POST"
        ? new Request(url, { method: "POST", headers: { origin, "content-type": "application/json" }, body: init.body as string })
        : new Request(url);
    const response = init?.method === "POST" ? await route.POST(request) : await route.GET(request);
    if (init?.method === "POST" && dropNextAnswer) {
      dropNextAnswer = false;
      throw new TypeError("Failed to fetch");
    }
    return response;
  }) as typeof fetch;

  beforeAll(async () => {
    delete process.env.DATABASE_URL;
    process.env.IBVS_LOCAL_DB = await testDirectory("bulk-runner-");
    await migrate();
    const db = await getDb();
    await db.query("INSERT INTO organizations(id,name) VALUES('bulk-org','Bulk')");
    for (const [id, role] of [["bulk-admin", "admin"], ["bulk-worker", "worker"], ["bulk-other", "worker"]]) {
      await db.query('INSERT INTO "user"(id,name,email) VALUES($1,$1,$2)', [id, `${id}@qa.invalid`]);
      await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES('bulk-org',$1,$2)", [id, role]);
      if (role === "worker") await db.query("INSERT INTO worker_profiles(user_id,organization_id,active) VALUES($1,'bulk-org',true)", [id]);
    }
    await db.query("INSERT INTO billboard_structures(id,organization_id,code,city,zone) VALUES('bulk-st','bulk-org','BS-1','Basra','Z')");
    for (let i = 0; i < 450; i++) {
      const id = crypto.randomUUID();
      ids.push(id);
      await db.query(
        "INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) VALUES($1,'bulk-org','bulk-st',$2,'N','Bulk face',false)",
        [id, `BF-${i}`],
      );
    }
    // One face is already assigned to someone else.
    await db.query(
      "INSERT INTO assignments(id,organization_id,face_id,worker_id,assigned_by,due_date) VALUES($1,'bulk-org',$2,'bulk-other','bulk-admin','2027-02-01')",
      [crypto.randomUUID(), ids[300]],
    );
  });
  afterAll(closeDb);

  it("survives an expired window and a lost answer, assigning every face exactly once", async () => {
    const now = Date.now();
    // Signed in 14 minutes ago: the window runs out partway through.
    session.state = { enrolled: true, verifiedAt: now - 60 * 60000, sessionCreatedAt: now - 14 * 60000, sessionId: "bulk-session" };
    const storage = new MemoryStorage();
    const op = assignOperation(fetchImpl);
    const params = { workerId: "bulk-worker", dueDate: "2027-02-01" };
    const state = createBulkOperation(storage, { kind: op.kind, userId: "bulk-admin", params, items: ids, batchSize: op.batchSize });
    let batchesSent = 0;
    const send = async (items: string[], p: AssignParams) => {
      batchesSent++;
      // After the first batch the window has passed (the clock moved on 2 minutes).
      if (batchesSent === 2) session.state.sessionCreatedAt = now - 16 * 60000;
      // Send 2 asks for a step-up, send 3 is refused (409) for the face held by another worker, and send 4
      // (the rest of that batch) commits but its answer is lost.
      if (batchesSent === 4) dropNextAnswer = true;
      return op.send(items, p);
    };
    const onStepUpRequired = vi.fn(async () => {
      // What a successful POST /api/security/step-up records for this session.
      session.state.stepUpAt = Date.now();
      return true;
    });
    const summary = await runBulkOperation(state, { storage, send, reconcile: op.reconcile, onStepUpRequired });
    expect(onStepUpRequired).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({
      status: "completed",
      totalItems: 450,
      conflicts: [{ item: ids[300], reason: "assigned_to_other_worker" }],
    });
    expect(summary).toMatchObject({ appliedItems: 250, alreadyAppliedItems: 199 });
    const db = await getDb();
    const rows = await db.query<{ face_id: string; worker_id: string }>(
      "SELECT face_id,worker_id FROM assignments WHERE organization_id='bulk-org' AND status='assigned'",
    );
    expect(rows.length).toBe(450);
    expect(new Set(rows.map((r) => r.face_id)).size).toBe(450);
    expect(rows.filter((r) => r.worker_id === "bulk-worker").length).toBe(449);
    // One audit event per created assignment: nothing was applied twice.
    const [{ n }] = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM audit_events WHERE action='assignment.create' AND organization_id='bulk-org'");
    expect(n).toBe("449");
  });

  it("without a step-up the expired window refuses the change and the run pauses with nothing applied", async () => {
    const now = Date.now();
    session.state = { enrolled: true, verifiedAt: now - 60 * 60000, sessionCreatedAt: now - 16 * 60000, sessionId: "bulk-session-2" };
    const storage = new MemoryStorage();
    const op = moveCityOperation(fetchImpl);
    const db = await getDb();
    const tasks = await db.query<{ id: string }>("SELECT id FROM assignments WHERE organization_id='bulk-org' AND worker_id='bulk-worker' LIMIT 5");
    const state = createBulkOperation(storage, { kind: op.kind, userId: "bulk-admin", params: { workerId: "bulk-other" }, items: tasks.map((t) => t.id), batchSize: op.batchSize });
    const summary = await runBulkOperation(state, { storage, send: op.send, reconcile: op.reconcile, onStepUpRequired: async () => false });
    expect(summary).toMatchObject({ status: "paused", appliedItems: 0 });
    const [{ n }] = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM assignments WHERE worker_id='bulk-other' AND organization_id='bulk-org'");
    expect(n).toBe("1");
  });
});
