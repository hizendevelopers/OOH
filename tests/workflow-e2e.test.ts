// IBVS-009: one end-to-end business workflow, driven through the real HTTP route handlers.
//
// Only the session lookup (@/server/access) is replaced by a test double, exactly as tests/mfa-routes.test.ts does:
// every request below then runs the real second-factor gate, the real route parsing, the real services, the real
// evidence store (a private temporary folder) and a fresh local PGlite database. Nothing here talks to a hosted
// database, object store or production service.
//
// Workflow: organization + administrators -> site/face inventory -> worker account -> assignment -> worker starts
// the visit on site (GPS inside the threshold) -> camera photos + a gallery original with EXIF GPS -> submit ->
// supervisor review (dual control where the risk report requires it) -> reference baseline -> reporting -> audit.
// Negative paths that must stay refused are in the later describe blocks.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import sharp from "sharp";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb } from "../apps/web/src/server/db";
import { provision } from "../apps/web/src/server/provision";
import { createAuth } from "../apps/web/src/server/auth";
import { SECOND_FACTOR_WINDOW_SECONDS, type ServerActor } from "../apps/web/src/server/mfa-gate";
import { CHUNK_SIZE, type PhotoKind } from "../packages/domain/src/inspection";
import type { RiskReport } from "../packages/domain/src/risk";
import { baghdadExifText, jpegWithExif } from "./helpers/exif-jpeg";

const session = vi.hoisted(() => ({ actor: undefined as ServerActor | undefined }));
vi.mock("@/server/access", () => ({
  currentActor: async () => {
    if (!session.actor) throw new Error("test did not choose an actor");
    return session.actor;
  },
  signInRequired: () => true,
}));

const catchAll = await import("../apps/web/src/app/api/[...path]/route");
const inspectionsRoute = await import("../apps/web/src/app/api/inspections/[[...path]]/route");
const reviewsRoute = await import("../apps/web/src/app/api/reviews/[[...path]]/route");

const ORIGIN = "http://localhost:3000";
const ORG = "wf-org";
const FOREIGN_ORG = "wf-foreign-org";
const now = () => Date.now();
const fresh = () => ({ enrolled: true, verifiedAt: now() - 3600_000, sessionCreatedAt: now() - 60_000 });
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Sites. Faces are kilometres apart so no "neighboring face" signal is raised between them.
const SITE = { lat: 33.3152, lon: 44.3661 }; // WF-001, the happy-path site
const SITE2 = { lat: 33.34, lon: 44.3661 }; // WF-002, negative location/EXIF checks
const SITE3 = { lat: 33.37, lon: 44.3661 }; // WF-003, duplicate evidence + dual control
const SITE4 = { lat: 33.4, lon: 44.3661 }; // WF-004, MFA / cross-organization checks
const INVENTORY_CSV = [
  "code,structure_code,city,zone,latitude,longitude",
  `WF-001,WFS-001,Baghdad,Karrada,${SITE.lat},${SITE.lon}`,
  `WF-002,WFS-002,Baghdad,Karrada,${SITE2.lat},${SITE2.lon}`,
  `WF-003,WFS-003,Baghdad,Karrada,${SITE3.lat},${SITE3.lon}`,
  `WF-004,WFS-004,Baghdad,Karrada,${SITE4.lat},${SITE4.lon}`,
].join("\n");

type Json = Record<string, unknown>;
type Reply<T = Json> = { status: number; body: T; bytes?: Buffer };
type Task = {
  id: string;
  code: string;
  assignment_id: string;
  version: number;
  status: string;
  latitude: number;
  longitude: number;
  worker_id: string;
};
type Session = { inspectionId: string; photos: { kind: PhotoKind; receiptId: string | null }[] };
type Verification = { status: string; reasons: { code: string }[] };
type Receipt = { inspectionId: string; receiptId: string; status: string; flags: string[] };
type Detail = {
  review: { state: string; version: number; independent_required: boolean };
  report: RiskReport | null;
  media: { kind: string; server_hash: string; receipt_id: string }[];
  decisions: { action: string; actor_name: string }[];
};

function routeFor(path: string) {
  if (path === "inspections" || path.startsWith("inspections/")) return inspectionsRoute as unknown as Record<string, (r: Request) => Promise<Response>>;
  if (path === "reviews" || path.startsWith("reviews/")) return reviewsRoute as unknown as Record<string, (r: Request) => Promise<Response>>;
  return catchAll as unknown as Record<string, (r: Request) => Promise<Response>>;
}
async function call<T = Json>(actor: ServerActor, method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<Reply<T>> {
  session.actor = actor;
  const url = `${ORIGIN}/api/${path}`;
  let request: Request;
  if (method === "GET") request = new Request(url, { method });
  else if (Buffer.isBuffer(body))
    request = new Request(url, { method, headers: { origin: ORIGIN, "content-type": "application/octet-stream" }, body: new Uint8Array(body) });
  else request = new Request(url, { method, headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const response = await routeFor(path)[method](request);
  const type = response.headers.get("content-type") ?? "";
  if (type.startsWith("image/") || type.startsWith("text/csv")) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, body: {} as T, bytes };
  }
  return { status: response.status, body: (await response.json().catch(() => ({}))) as T };
}

// Actors. Administrators and the foreign administrator are provisioned through the real account path.
let adminA: ServerActor, adminB: ServerActor, foreignAdmin: ServerActor, worker: ServerActor, otherWorker: ServerActor;
const workerPassword = randomBytes(18).toString("base64url");
const adminPassword = randomBytes(18).toString("base64url");
const asAdmin = (a: ServerActor, secondFactor: ServerActor["secondFactor"] = fresh()): ServerActor => ({ ...a, secondFactor });

// Images. Camera photos are distinct noise JPEGs (>= 320 px); gallery originals carry real EXIF GPS + date.
const noiseJpeg = (w = 480, h = 360) =>
  sharp(randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
let exifWhen = "";
let galleryCounter = 0;
// 640x480 or larger: gallery verification (and the review-time image analysis) refuse a short edge under 320 px (BUG-01).
const galleryOriginal = (lat: number | null, lon: number | null, size = { width: 640, height: 480 }) =>
  jpegWithExif({ lat, lon, dateTime: exifWhen, width: size.width + ++galleryCounter, height: size.height });

function cameraMeta(kind: PhotoKind, bytes: Buffer, at: { lat: number; lon: number }, accuracy = 8, mode: "online_challenged" | "online_unchallenged" = "online_unchallenged") {
  const t = new Date().toISOString();
  return {
    kind,
    bytes: bytes.length,
    sha256: sha(bytes),
    capturedAt: t,
    captureMode: mode,
    source: "camera" as const,
    gps: { status: "ok" as const, latitude: at.lat, longitude: at.lon, accuracy, observedAt: t },
  };
}
function galleryMeta(kind: PhotoKind, bytes: Buffer) {
  const t = new Date().toISOString();
  return {
    kind,
    bytes: bytes.length,
    sha256: sha(bytes),
    capturedAt: t,
    captureMode: "gallery_original" as const,
    source: "gallery" as const,
    gps: { status: "unavailable" as const, observedAt: t },
  };
}
async function upload(actor: ServerActor, inspectionId: string, kind: PhotoKind, bytes: Buffer) {
  for (let part = 0; part * CHUNK_SIZE < bytes.length; part++) {
    const put = await call(actor, "PUT", `inspections/${inspectionId}/parts/${kind}/${part}`, bytes.subarray(part * CHUNK_SIZE, (part + 1) * CHUNK_SIZE));
    expect(put.status, `part ${kind}/${part}`).toBe(200);
  }
  return call<{ receiptId: string; verification: Verification | null }>(actor, "POST", `inspections/${inspectionId}/complete/${kind}`, {});
}
async function taskFor(actor: ServerActor, code: string) {
  const list = await call<Task[]>(actor, "GET", "assignments");
  expect(list.status).toBe(200);
  const task = list.body.find((t) => t.code === code);
  expect(task, `assignment for ${code}`).toBeTruthy();
  return task!;
}
async function count(sql: string, params: unknown[] = []) {
  const [row] = await (await getDb()).query<{ n: string }>(sql, params);
  return Number(row.n);
}
async function analyze(admin: ServerActor, id: string) {
  const r = await call<RiskReport>(admin, "POST", `reviews/${id}/analyze`, {});
  expect(r.status).toBe(200);
  return r.body;
}
async function detail(admin: ServerActor, id: string) {
  const r = await call<Detail>(admin, "GET", `reviews/${id}`);
  expect(r.status).toBe(200);
  return r.body;
}
const approval = (version: number, assessmentHash: string) => ({
  operationId: randomUUID(),
  expectedVersion: version,
  assessmentHash,
  action: "approve",
  reason: "Exact face confirmed from front and wide photos",
  identityConfirmed: true,
  riskAcknowledged: true,
});

// State carried along the happy path.
const faces: Record<string, string> = {};
let mainId = "";
let mainTask: Task;
const mainBytes: Partial<Record<PhotoKind, Buffer>> = {};

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("workflow-e2e-db-");
  process.env.IBVS_EVIDENCE_DIR = await testDirectory("workflow-e2e-files-");
  delete process.env.IBVS_EVIDENCE_STORE;
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  process.env.BETTER_AUTH_URL = ORIGIN;
  await migrate();
  const db = await getDb();
  await db.query("INSERT INTO organizations(id,name) VALUES($1,'Workflow QA'),($2,'Foreign QA')", [ORG, FOREIGN_ORG]);
  const make = async (email: string, organizationId: string): Promise<ServerActor> => {
    const user = await provision({ email, name: email.split("@")[0], password: adminPassword, role: "admin", organizationId });
    return { id: user.id, organizationId, role: "admin", name: user.name, email: user.email };
  };
  adminA = await make("supervisor-a@workflow.invalid", ORG);
  adminB = await make("supervisor-b@workflow.invalid", ORG);
  foreignAdmin = await make("foreign-admin@workflow.invalid", FOREIGN_ORG);
  exifWhen = baghdadExifText(Date.now() - 10 * 60 * 1000);
});
afterAll(closeDb);
beforeEach(() => {
  session.actor = undefined;
});

describe("IBVS-009 happy path: admin -> worker -> review -> reporting -> audit", () => {
  it("WF-01 administrator imports site/face inventory (preview, then commit)", async () => {
    const preview = await call<{ rows: unknown[]; errors: unknown[] }>(asAdmin(adminA), "POST", "inventory/preview", { csv: INVENTORY_CSV });
    expect(preview.status).toBe(200);
    expect(preview.body.errors).toEqual([]);
    expect(preview.body.rows).toHaveLength(4);
    const imported = await call(asAdmin(adminA), "POST", "inventory/import", { csv: INVENTORY_CSV, sourceName: "workflow.csv" });
    expect(imported).toMatchObject({ status: 200, body: { imported: 4 } });
    const inventory = await call<{ id: string; code: string; latitude: number; longitude: number; uncertainty_m: number; city: string }[]>(asAdmin(adminA), "GET", "inventory");
    expect(inventory.status).toBe(200);
    for (const f of inventory.body) faces[f.code] = f.id;
    expect(Object.keys(faces).sort()).toEqual(["WF-001", "WF-002", "WF-003", "WF-004"]);
    const site = inventory.body.find((f) => f.code === "WF-001")!;
    expect(site).toMatchObject({ city: "Baghdad", latitude: SITE.lat, longitude: SITE.lon, uncertainty_m: 50 });
  });

  it("WF-02 administrator creates worker accounts; the worker can sign in with the chosen password", async () => {
    const created = await call<{ id: string; name: string; email: string }>(asAdmin(adminA), "POST", "workers", {
      name: "Field Worker",
      email: "Field.Worker@workflow.invalid",
      password: workerPassword,
    });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ id: expect.any(String), name: "Field Worker", email: "field.worker@workflow.invalid" });
    expect(JSON.stringify(created.body)).not.toContain(workerPassword);
    worker = { id: created.body.id, organizationId: ORG, role: "worker", name: "Field Worker", email: created.body.email };
    const second = await call<{ id: string }>(asAdmin(adminA), "POST", "workers", { name: "Other Worker", email: "other.worker@workflow.invalid", password: randomBytes(18).toString("base64url") });
    expect(second.status).toBe(201);
    otherWorker = { id: second.body.id, organizationId: ORG, role: "worker", name: "Other Worker", email: "other.worker@workflow.invalid" };
    const list = await call<{ id: string }[]>(asAdmin(adminA), "GET", "workers");
    expect(list.body.map((w) => w.id).sort()).toEqual([worker.id, otherWorker.id].sort());
    const auth = await createAuth();
    const signedIn = await auth.api.signInEmail({ body: { email: worker.email, password: workerPassword } });
    expect(signedIn.user.id).toBe(worker.id);
  });

  it("WF-03 administrator assigns the site to the worker; the worker sees it as a task", async () => {
    const assigned = await call(asAdmin(adminA), "POST", "assignments", { faceIds: [faces["WF-001"], faces["WF-002"], faces["WF-003"]], workerId: worker.id, dueDate: "2099-12-31" });
    expect(assigned).toMatchObject({ status: 201, body: { assigned: 3 } });
    // Test clock fixture (same as tests/gallery-inspection.test.ts): start the visit window two days ago so a
    // gallery capture from ten minutes ago is inside it even across Baghdad midnight.
    await (await getDb()).query("UPDATE assignments SET created_at = now() - interval '2 days' WHERE organization_id=$1", [ORG]);
    mainTask = await taskFor(worker, "WF-001");
    expect(mainTask).toMatchObject({ status: "assigned", version: 1, worker_id: worker.id, latitude: SITE.lat, longitude: SITE.lon });
    const single = await call<Task>(worker, "GET", `assignments/${mainTask.assignment_id}`);
    expect(single).toMatchObject({ status: 200, body: { code: "WF-001" } });
    // The other worker cannot see it, even by id.
    expect((await call(otherWorker, "GET", `assignments/${mainTask.assignment_id}`)).status).toBe(404);
  });

  it("WF-04..07 worker starts the visit on site, uploads camera photos + a gallery original, and submits", async () => {
    const challenge = await call<{ id: string; nonce: string }>(worker, "POST", "inspections/challenge", { assignmentId: mainTask.assignment_id });
    expect(challenge.status).toBe(200);
    mainBytes.front = await noiseJpeg();
    mainBytes.wide = await noiseJpeg(512, 384);
    mainBytes.angle_1 = await galleryOriginal(SITE.lat + 0.0001, SITE.lon); // ~11 m from the site
    const nearby = { lat: SITE.lat + 0.00005, lon: SITE.lon }; // ~5.5 m from the site, accuracy 8 m
    const begun = await call<Session>(worker, "POST", "inspections", {
      operationId: randomUUID(),
      assignmentId: mainTask.assignment_id,
      faceId: mainTask.id,
      faceCode: mainTask.code,
      assignmentVersion: mainTask.version,
      challengeId: challenge.body.id,
      photos: [
        cameraMeta("front", mainBytes.front, nearby, 8, "online_challenged"),
        cameraMeta("wide", mainBytes.wide, nearby, 8, "online_challenged"),
        galleryMeta("angle_1", mainBytes.angle_1),
      ],
    });
    expect(begun.status).toBe(201);
    mainId = begun.body.inspectionId;
    expect(begun.body.photos.every((p) => p.receiptId === null)).toBe(true);

    expect((await upload(worker, mainId, "front", mainBytes.front)).body.verification).toBeNull();
    expect((await upload(worker, mainId, "wide", mainBytes.wide)).body.verification).toBeNull();
    const gallery = await upload(worker, mainId, "angle_1", mainBytes.angle_1);
    expect(gallery.status).toBe(200);
    expect(gallery.body.verification).toEqual({ status: "approved", reasons: [] });

    const submitted = await call<Receipt>(worker, "POST", `inspections/${mainId}/submit`, {});
    expect(submitted.status).toBe(200);
    expect(submitted.body.status).toBe("server_received");
    expect(submitted.body.flags).toEqual(
      expect.arrayContaining([
        "human_review_required",
        "gallery_exif_checked_by_server",
        "overlapping_uncertainty",
        "challenge_unexpired_at_receipt_not_capture_attestation",
      ]),
    );
    expect(submitted.body.flags).not.toContain("location_supervisor_exception");
    expect(submitted.body.flags).not.toContain("duplicate_photo_candidate");
    // Replaying submit returns the same receipt.
    expect((await call<Receipt>(worker, "POST", `inspections/${mainId}/submit`, {})).body).toEqual(submitted.body);
    expect((await taskFor(worker, "WF-001")).status).toBe("server_received");
  });

  it("WF-08 submitted visit appears for supervisors (submissions list + review queue) and reporting counts it as pending", async () => {
    const list = await call<{ id: string; code: string; review_state: string; kinds: string[] }[]>(asAdmin(adminA), "GET", "inspections/submissions");
    expect(list.status).toBe(200);
    expect(list.body.find((s) => s.id === mainId)).toMatchObject({ code: "WF-001", review_state: "pending", kinds: ["front", "wide", "angle_1"] });
    const queue = await call<{ id: string; state: string }[]>(asAdmin(adminA), "GET", "reviews");
    expect(queue.body.find((q) => q.id === mainId)).toMatchObject({ state: "pending" });
    const overview = await call<{ faces: number; workers: number; assigned: number; pending: number; verified: number }>(asAdmin(adminA), "GET", "overview");
    expect(overview.body).toMatchObject({ faces: 4, workers: 2, assigned: 2, pending: 1, verified: 0 });
  });

  it("WF-09 supervisor reviews and approves; a clean visit needs one supervisor; the worker cannot review", async () => {
    const report = await analyze(asAdmin(adminA), mainId);
    expect(report.blocksApproval).toBe(false);
    expect(report.requiresIndependentReview).toBe(false);
    let d = await detail(asAdmin(adminA), mainId);
    expect(d.review.state).toBe("pending");
    expect(d.report?.assessmentHash).toBe(report.assessmentHash);
    // Positive control: approval without confirming identity is refused.
    const unconfirmed = await call(asAdmin(adminA), "POST", `reviews/${mainId}/decision`, { ...approval(d.review.version, report.assessmentHash), identityConfirmed: false });
    expect(unconfirmed.status).toBe(422);
    expect((await call(worker, "POST", `reviews/${mainId}/decision`, approval(d.review.version, report.assessmentHash))).status).toBe(403);
    const approved = await call<{ state: string }>(asAdmin(adminA), "POST", `reviews/${mainId}/decision`, approval(d.review.version, report.assessmentHash));
    expect(approved).toMatchObject({ status: 200, body: { state: "approved" } });
    d = await detail(asAdmin(adminA), mainId);
    expect(d.review.state).toBe("approved");
    expect(d.decisions.map((x) => x.action)).toEqual(["approve"]);
    expect((await taskFor(asAdmin(adminA), "WF-001")).status).toBe("approved");
    // A second supervisor enrolls the reference baseline for the exact face.
    const baseline = await call<{ id: string }>(asAdmin(adminB), "POST", `reviews/${mainId}/baseline`, {
      operationId: randomUUID(),
      expectedVersion: d.review.version,
      assessmentHash: report.assessmentHash,
      faceId: faces["WF-001"],
      identityConfirmed: true,
      shape: "Rectangle",
      mounting: "Steel monopole",
      numberOfFaces: 2,
      facing: "N",
      landmarks: "Junction next to the school",
      reason: "Approved exact-face visit",
    });
    expect(baseline.status).toBe(200);
    expect(baseline.body.id).toEqual(expect.any(String));
  });

  it("WF-10 reporting reflects the approved, verified visit (overview, city totals, CSV export)", async () => {
    const overview = await call<{ verified: number; pending: number; cities: { city: string; faces: number; submitted: number }[] }>(asAdmin(adminA), "GET", "overview");
    expect(overview.body).toMatchObject({ verified: 1, pending: 0 });
    expect(overview.body.cities.find((c) => c.city === "Baghdad")).toMatchObject({ faces: 4, submitted: 1 });
    const exported = await call(asAdmin(adminA), "GET", "export");
    expect(exported.status).toBe(200);
    const csv = exported.bytes!.toString("utf8");
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv).toContain('"face_code","city","worker","due_date","status"');
    expect(csv).toContain('"WF-001","Baghdad","Field Worker","2099-12-31","approved"');
    const submissions = await call<{ id: string; review_state: string }[]>(asAdmin(adminA), "GET", "inspections/submissions");
    expect(submissions.body.find((s) => s.id === mainId)?.review_state).toBe("approved");
  });

  it("WF-11 evidence bytes and hashes are unchanged after review and cannot be rewritten", async () => {
    const d = await detail(asAdmin(adminA), mainId);
    for (const kind of ["front", "wide", "angle_1"] as const) {
      const original = mainBytes[kind]!;
      const media = d.media.find((m) => m.kind === kind)!;
      expect(media.server_hash).toBe(sha(original));
      expect(media.receipt_id).toEqual(expect.any(String));
      const served = await call(asAdmin(adminA), "GET", `inspections/${mainId}/media/${kind}`);
      expect(served.status).toBe(200);
      expect(served.bytes!.equals(original)).toBe(true);
      // The worker who took it gets the same bytes.
      expect((await call(worker, "GET", `inspections/${mainId}/media/${kind}`)).bytes!.equals(original)).toBe(true);
    }
    const db = await getDb();
    await expect(db.query("UPDATE media_evidence SET server_hash=repeat('0',64) WHERE inspection_id=$1", [mainId])).rejects.toThrow();
    await expect(db.query("UPDATE inspections SET status='uploading' WHERE id=$1", [mainId])).rejects.toThrow();
    await expect(db.query("UPDATE review_decisions SET reason='altered' WHERE inspection_id=$1", [mainId])).rejects.toThrow();
  });

  it("WF-12 audit trail records every step, attributed to the right actor", async () => {
    const audit = await call<{ action: string; entity_id: string; actor_id: string }[]>(asAdmin(adminA), "GET", "audit");
    expect(audit.status).toBe(200);
    const has = (action: string, actorId: string, entity?: string) =>
      audit.body.some((e) => e.action === action && e.actor_id === actorId && (entity === undefined || e.entity_id === entity));
    expect(has("inventory.import", adminA.id, ORG)).toBe(true);
    expect(has("user.provisioned", adminA.id, worker.id)).toBe(true);
    expect(audit.body.filter((e) => e.action === "assignment.create" && e.actor_id === adminA.id)).toHaveLength(3);
    expect(has("inspection.initiated", worker.id, mainId)).toBe(true);
    expect(has("gallery.verified", worker.id)).toBe(true);
    expect(has("inspection.server_received", worker.id, mainId)).toBe(true);
    // The first risk assessment runs automatically right after the worker's submit, so it is attributed to the worker.
    expect(has("inspection.risk_assessed", worker.id, mainId)).toBe(true);
    expect(has("inspection.reviewed", adminA.id, mainId)).toBe(true);
    expect(has("baseline.enrolled", adminB.id, mainId)).toBe(true);
    // The audit log itself is append-only.
    await expect((await getDb()).query("DELETE FROM audit_events WHERE organization_id=$1", [ORG])).rejects.toThrow("Immutable");
    // Workers cannot read it.
    expect((await call(worker, "GET", "audit")).status).toBe(403);
  });
});

describe("IBVS-009 negative paths that must stay refused", () => {
  it("NEG-01 camera photo with GPS far outside the threshold (~330 m) is refused at visit start; nothing is created", async () => {
    const task = await taskFor(worker, "WF-002");
    const before = await count("SELECT count(*)::text n FROM inspections");
    const far = { lat: SITE2.lat + 0.003, lon: SITE2.lon };
    const [front, wide] = [await noiseJpeg(), await noiseJpeg()];
    const angle = await noiseJpeg();
    const refused = await call(worker, "POST", "inspections", {
      operationId: randomUUID(),
      assignmentId: task.assignment_id,
      faceId: task.id,
      faceCode: task.code,
      assignmentVersion: task.version,
      challengeId: null,
      photos: [cameraMeta("front", front, far), cameraMeta("wide", wide, far), cameraMeta("angle_1", angle, far)],
    });
    expect(refused.status).toBe(422);
    expect(String(refused.body.error)).toContain("too far");
    expect(await count("SELECT count(*)::text n FROM inspections")).toBe(before);
  });

  it("NEG-02/03 gallery original with no GPS EXIF, and one taken >100 m away, are each rejected and block submission", async () => {
    const task = await taskFor(worker, "WF-002");
    const onSite = { lat: SITE2.lat + 0.00003, lon: SITE2.lon };
    const front = await noiseJpeg();
    const farGallery = await galleryOriginal(SITE2.lat + 0.0014, SITE2.lon); // ~156 m away
    const noGps = await galleryOriginal(null, null);
    const begun = await call<Session>(worker, "POST", "inspections", {
      operationId: randomUUID(),
      assignmentId: task.assignment_id,
      faceId: task.id,
      faceCode: task.code,
      assignmentVersion: task.version,
      challengeId: null,
      photos: [cameraMeta("front", front, onSite), galleryMeta("wide", farGallery), galleryMeta("angle_1", noGps)],
    });
    expect(begun.status).toBe(201);
    const id = begun.body.inspectionId;
    expect((await upload(worker, id, "front", front)).status).toBe(200);
    const far = await upload(worker, id, "wide", farGallery);
    expect(far.body.verification?.status).toBe("rejected");
    expect(far.body.verification?.reasons.map((r) => r.code)).toContain("distance_exceeded");
    const missing = await upload(worker, id, "angle_1", noGps);
    expect(missing.body.verification?.status).toBe("rejected");
    expect(missing.body.verification?.reasons.map((r) => r.code)).toContain("exif_missing:GPSLatitude");
    const submit = await call<{ details: { verification: { kind: string; status: string }[] } }>(worker, "POST", `inspections/${id}/submit`, {});
    expect(submit.status).toBe(422);
    expect(submit.body.details.verification.map((v) => `${v.kind}:${v.status}`).sort()).toEqual(["angle_1:rejected", "wide:rejected"]);
    expect((await taskFor(worker, "WF-002")).status).toBe("assigned");
    const queue = await call<{ id: string }[]>(asAdmin(adminA), "GET", "reviews");
    expect(queue.body.some((q) => q.id === id)).toBe(false);
  });

  it("NEG-04 an exact duplicate photo is flagged: gallery duplicate rejected, camera duplicate forces dual-control review", async () => {
    const task = await taskFor(worker, "WF-003");
    const onSite = { lat: SITE3.lat + 0.00003, lon: SITE3.lon };
    const wide = await noiseJpeg();
    const operationId = randomUUID();
    const base = { operationId, assignmentId: task.assignment_id, faceId: task.id, faceCode: task.code, assignmentVersion: task.version, challengeId: null };
    // Front reuses the approved WF-001 camera bytes; angle_1 reuses the approved WF-001 gallery original.
    const begun = await call<Session>(worker, "POST", "inspections", {
      ...base,
      photos: [cameraMeta("front", mainBytes.front!, onSite), cameraMeta("wide", wide, onSite), galleryMeta("angle_1", mainBytes.angle_1!)],
    });
    expect(begun.status).toBe(201);
    const id = begun.body.inspectionId;
    await upload(worker, id, "front", mainBytes.front!);
    await upload(worker, id, "wide", wide);
    const dup = await upload(worker, id, "angle_1", mainBytes.angle_1!);
    expect(dup.body.verification?.status).toBe("rejected");
    expect(dup.body.verification?.reasons.map((r) => r.code)).toContain("duplicate_exact");
    expect((await call(worker, "POST", `inspections/${id}/submit`, {})).status).toBe(422);

    // Replace only the rejected gallery photo with a new original; the camera duplicate is still there.
    const replacement = await galleryOriginal(SITE3.lat + 0.00005, SITE3.lon);
    const reopened = await call<Session>(worker, "POST", "inspections", {
      ...base,
      photos: [cameraMeta("front", mainBytes.front!, onSite), cameraMeta("wide", wide, onSite), galleryMeta("angle_1", replacement)],
    });
    // Same operation id: the server keeps the visit and swaps only the rejected gallery photo (camera hashes unchanged).
    expect(reopened.status).toBe(201);
    expect(reopened.body.inspectionId).toBe(id);
    expect((await upload(worker, id, "angle_1", replacement)).body.verification?.status).toBe("approved");
    const submitted = await call<Receipt>(worker, "POST", `inspections/${id}/submit`, {});
    expect(submitted.status).toBe(200);
    expect(submitted.body.flags).toContain("duplicate_photo_candidate");

    // Risk report: exact duplicate -> independent (two-supervisor) review.
    const report = await analyze(asAdmin(adminA), id);
    expect(report.signals.map((s) => s.code)).toContain("exact_duplicate");
    expect(report.requiresIndependentReview).toBe(true);
    let d = await detail(asAdmin(adminA), id);
    const first = await call<{ state: string }>(asAdmin(adminA), "POST", `reviews/${id}/decision`, approval(d.review.version, report.assessmentHash));
    expect(first).toMatchObject({ status: 200, body: { state: "ambiguous" } });
    d = await detail(asAdmin(adminA), id);
    const again = await call(asAdmin(adminA), "POST", `reviews/${id}/decision`, approval(d.review.version, report.assessmentHash));
    expect(again.status).toBe(409);
    expect(String(again.body.error)).toContain("Another supervisor");
    const second = await call<{ state: string }>(asAdmin(adminB), "POST", `reviews/${id}/decision`, approval(d.review.version, report.assessmentHash));
    expect(second).toMatchObject({ status: 200, body: { state: "approved" } });

    // The earlier approved visit, re-assessed, now carries the duplicate signal and is reopened for review.
    const mainReport = await analyze(asAdmin(adminA), mainId);
    expect(mainReport.signals.map((s) => s.code)).toContain("exact_duplicate");
    expect((await detail(asAdmin(adminA), mainId)).review.state).toBe("pending");
    // Its evidence is still byte-for-byte the original.
    expect((await call(asAdmin(adminA), "GET", `inspections/${mainId}/media/front`)).bytes!.equals(mainBytes.front!)).toBe(true);
  });

  it("NEG-05 cross-organization access is denied for reads, evidence, review and assignment", async () => {
    const foreign = asAdmin(foreignAdmin);
    expect((await call<unknown[]>(foreign, "GET", "inventory")).body).toEqual([]);
    expect((await call<unknown[]>(foreign, "GET", "reviews")).body).toEqual([]);
    expect((await call<unknown[]>(foreign, "GET", "inspections/submissions")).body).toEqual([]);
    expect((await call(foreign, "GET", `reviews/${mainId}`)).status).toBe(404);
    expect((await call(foreign, "GET", `inspections/${mainId}/media/front`)).status).toBe(404);
    expect((await call(foreign, "POST", `reviews/${mainId}/analyze`, {})).status).toBe(404);
    const d = await detail(asAdmin(adminA), mainId);
    expect((await call(foreign, "POST", `reviews/${mainId}/decision`, approval(d.review.version, d.report!.assessmentHash))).status).toBe(404);
    expect((await call(foreign, "GET", `assignments/${mainTask.assignment_id}`)).status).toBe(404);
    const before = await count("SELECT count(*)::text n FROM assignments");
    const assign = await call(foreign, "POST", "assignments", { faceIds: [faces["WF-004"]], workerId: worker.id, dueDate: "2099-12-31" });
    expect(assign.status).toBe(422);
    expect(await count("SELECT count(*)::text n FROM assignments")).toBe(before);
    // A worker from this organization cannot read another worker's visit.
    expect((await call(otherWorker, "GET", `inspections/${mainId}`)).status).toBe(404);
    expect((await call(otherWorker, "GET", `inspections/${mainId}/media/front`)).status).toBe(404);
  });

  it("NEG-06 a worker cannot perform administrator actions", async () => {
    const checks: [method: "GET" | "POST", path: string, body?: unknown][] = [
      ["GET", "inventory"],
      ["GET", "overview"],
      ["GET", "workers"],
      ["GET", "audit"],
      ["GET", "export"],
      ["GET", "reviews"],
      ["GET", `reviews/${mainId}`],
      ["GET", "inspections/submissions"],
      ["POST", "inventory/import", { csv: "code,structure_code,city,latitude,longitude\nEVIL-1,EVIL,Baghdad,33,44" }],
      ["POST", "assignments", { faceIds: [faces["WF-004"]], workerId: worker.id, dueDate: "2099-12-31" }],
      ["POST", "workers", { name: "Evil", email: "evil@workflow.invalid", password: randomBytes(18).toString("base64url") }],
      ["POST", `reviews/${mainId}/analyze`, {}],
    ];
    for (const [method, path, body] of checks) {
      const r = await call(worker, method, path, body);
      expect(r.status, `${method} ${path}`).toBe(403);
    }
    expect(await count("SELECT count(*)::text n FROM billboard_faces WHERE code='EVIL-1'")).toBe(0);
    expect(await count(`SELECT count(*)::text n FROM "user" WHERE email='evil@workflow.invalid'`)).toBe(0);
    expect(await count("SELECT count(*)::text n FROM assignments WHERE face_id=$1", [faces["WF-004"]])).toBe(0);
  });

  it("NEG-07 an administrator whose second-factor sign-in is older than 15 minutes cannot make sensitive changes", async () => {
    expect(SECOND_FACTOR_WINDOW_SECONDS).toBe(15 * 60);
    const stale = asAdmin(adminA, { enrolled: true, verifiedAt: now() - 3 * 3600_000, sessionCreatedAt: now() - (SECOND_FACTOR_WINDOW_SECONDS + 60) * 1000 });
    const assign = await call(stale, "POST", "assignments", { faceIds: [faces["WF-004"]], workerId: worker.id, dueDate: "2099-12-31" });
    expect(assign).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED" } });
    const mkWorker = await call(stale, "POST", "workers", { name: "Late", email: "late@workflow.invalid", password: randomBytes(18).toString("base64url") });
    expect(mkWorker).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED" } });
    const d = await detail(asAdmin(adminA), mainId);
    const decisionsBefore = await count("SELECT count(*)::text n FROM review_decisions WHERE inspection_id=$1", [mainId]);
    const decision = await call(stale, "POST", `reviews/${mainId}/decision`, approval(d.review.version, d.report!.assessmentHash));
    // Refused with the re-authentication message. Only status + message are asserted (FINDING-02: this route may or
    // may not also return the machine-readable `code`; an extra field is tolerated by toMatchObject).
    expect(decision).toMatchObject({ status: 403, body: { error: "Sign in again with your authenticator code to make this change." } });
    expect(await count("SELECT count(*)::text n FROM review_decisions WHERE inspection_id=$1", [mainId])).toBe(decisionsBefore);
    expect(await count("SELECT count(*)::text n FROM assignments WHERE face_id=$1", [faces["WF-004"]])).toBe(0);
    expect(await count(`SELECT count(*)::text n FROM "user" WHERE email='late@workflow.invalid'`)).toBe(0);
    // Reads remain allowed in the same session.
    expect((await call(stale, "GET", "overview")).status).toBe(200);
    // Unenrolled administrator: refused everywhere except setup.
    const unenrolled = asAdmin(adminA, { enrolled: false, verifiedAt: null, sessionCreatedAt: now() - 60_000 });
    expect(await call(unenrolled, "GET", "overview")).toMatchObject({ status: 403, body: { code: "MFA_SETUP_REQUIRED" } });
    expect(await call(unenrolled, "POST", "assignments", { faceIds: [faces["WF-004"]], workerId: worker.id, dueDate: "2099-12-31" })).toMatchObject({ status: 403, body: { code: "MFA_SETUP_REQUIRED" } });
    // Inside the window the same change succeeds (positive control for the boundary).
    const recent = asAdmin(adminA, { enrolled: true, verifiedAt: now() - 3 * 3600_000, sessionCreatedAt: now() - (SECOND_FACTOR_WINDOW_SECONDS - 60) * 1000 });
    expect((await call(recent, "POST", "assignments", { faceIds: [faces["WF-004"]], workerId: worker.id, dueDate: "2099-12-31" })).status).toBe(201);
  });

  it("NEG-08 rejected gallery originals stay on record: the replaced duplicate is superseded, not deleted", async () => {
    const rows = await (await getDb()).query<{ status: string; superseded: boolean }>(
      "SELECT v.status, m.superseded_at IS NOT NULL superseded FROM media_verification v JOIN media_evidence m ON m.id=v.media_id WHERE v.status='rejected'",
    );
    // NEG-02/03 (2 rejected, still current on the unsubmitted visit) + NEG-04 (1 rejected, superseded by the replacement).
    expect(rows.length).toBe(3);
    expect(rows.filter((r) => r.superseded)).toHaveLength(1);
  });
});

describe("IBVS-009 discovered defects (fixed; regression tests)", () => {
  // BUG-01 (fixed): completeGalleryPhoto (apps/web/src/server/inspections.ts) used to approve a gallery JPEG without
  // the 320 px short-edge rule that the camera path (completePhoto) and the review-time imageAnalysis
  // (apps/web/src/server/image-analysis.ts) enforce, so the visit was received but every later risk assessment marked
  // the photo "integrity_failure / missing_or_invalid_private_JPEG" and it could never be approved. Gallery
  // verification now applies the same shared minimum (MIN_PHOTO_SHORT_EDGE) before accepting the original.
  let bugReport: RiskReport | undefined;
  it("BUG-01 (fixed) a 400x240 gallery original is rejected at upload and blocks submission; a replacement at the 320 px minimum is accepted and approved", async () => {
    const task = await taskFor(worker, "WF-004");
    const onSite = { lat: SITE4.lat + 0.00003, lon: SITE4.lon };
    const [front, wide] = [await noiseJpeg(), await noiseJpeg()];
    const small = await galleryOriginal(SITE4.lat + 0.00005, SITE4.lon, { width: 400, height: 240 });
    const base = {
      operationId: randomUUID(),
      assignmentId: task.assignment_id,
      faceId: task.id,
      faceCode: task.code,
      assignmentVersion: task.version,
      challengeId: null,
    };
    const begun = await call<Session>(worker, "POST", "inspections", {
      ...base,
      photos: [cameraMeta("front", front, onSite), cameraMeta("wide", wide, onSite), galleryMeta("angle_1", small)],
    });
    expect(begun.status).toBe(201);
    const id = begun.body.inspectionId;
    await upload(worker, id, "front", front);
    await upload(worker, id, "wide", wide);
    const rejected = await upload(worker, id, "angle_1", small);
    expect(rejected.status).toBe(200);
    expect(rejected.body.verification?.status).toBe("rejected");
    expect(rejected.body.verification?.reasons.map((r) => r.code)).toEqual([expect.stringMatching(/^resolution_too_low:4\d\dx240$/)]);
    const refusedSubmit = await call<{ details: { verification: { kind: string; status: string }[] } }>(worker, "POST", `inspections/${id}/submit`, {});
    expect(refusedSubmit.status).toBe(422);
    expect(refusedSubmit.body.details.verification.map((v) => `${v.kind}:${v.status}`)).toEqual(["angle_1:rejected"]);

    // The worker re-picks; the same visit takes the replacement (shorter side exactly 320 px).
    const replacement = await galleryOriginal(SITE4.lat + 0.00005, SITE4.lon, { width: 400, height: 320 });
    const reopened = await call<Session>(worker, "POST", "inspections", {
      ...base,
      photos: [cameraMeta("front", front, onSite), cameraMeta("wide", wide, onSite), galleryMeta("angle_1", replacement)],
    });
    expect(reopened.status).toBe(201);
    expect(reopened.body.inspectionId).toBe(id);
    expect((await upload(worker, id, "angle_1", replacement)).body.verification).toEqual({ status: "approved", reasons: [] });
    expect((await call(worker, "POST", `inspections/${id}/submit`, {})).status).toBe(200);
    bugReport = await analyze(asAdmin(adminA), id);
    const d = await detail(asAdmin(adminA), id);
    const decided = await call<{ state: string }>(asAdmin(adminA), "POST", `reviews/${id}/decision`, approval(d.review.version, bugReport.assessmentHash));
    expect(decided).toMatchObject({ status: 200, body: { state: bugReport.requiresIndependentReview ? "ambiguous" : "approved" } });
  });
  it("BUG-01 (fixed) a gallery original accepted at upload does not later block approval as an integrity failure", () => {
    expect(bugReport, "precondition: the BUG-01 upload test must have run and produced a report").toBeDefined();
    const report = bugReport!;
    expect(report.signals.map((s) => s.code), "BUG-01 invariant").not.toContain("integrity_failure");
    expect(report.blocksApproval, "BUG-01 invariant").toBe(false);
  });
});
