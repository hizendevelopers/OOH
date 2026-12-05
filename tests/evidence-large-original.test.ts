// Evidence originals larger than 4.5 MB (gallery originals may be up to 6 MB) are streamed by the media
// route, because Vercel limits buffered function response bodies to 4.5 MB but not streamed ones. The
// streamed bytes must be exactly the stored original, with the same headers and access checks.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import sharp from "sharp";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb } from "../apps/web/src/server/db";
import { importCsv, assign, assignments, inventory } from "../apps/web/src/server/service";
import { beginInspection, completePhoto, uploadPart } from "../apps/web/src/server/inspections";
import { EVIDENCE_STREAM_CHUNK } from "../apps/web/src/server/evidence-media";
import type { ServerActor } from "../apps/web/src/server/mfa-gate";
import { CHUNK_SIZE, PHOTO_LIMIT, type InspectionInput } from "../packages/domain/src/inspection";

const session = vi.hoisted(() => ({ actor: undefined as ServerActor | undefined }));
vi.mock("@/server/access", () => ({
  currentActor: async () => session.actor!,
  signInRequired: () => true,
}));
const { GET } = await import("../apps/web/src/app/api/inspections/[[...path]]/route");

const now = Date.now();
const mfa = { enrolled: true, verifiedAt: now - 3600000, sessionCreatedAt: now - 60000 };
const admin: ServerActor = { id: "lo-admin", organizationId: "lo-org", role: "admin", name: "Admin", email: "lo-admin@test.invalid", secondFactor: mfa };
const worker: ServerActor = { id: "lo-worker", organizationId: "lo-org", role: "worker", name: "Worker", email: "lo-worker@test.invalid" };
const otherAdmin: ServerActor = { ...admin, id: "lo-admin-other", organizationId: "lo-other-org", email: "lo-admin-other@test.invalid" };
const digest = (b: Buffer | Uint8Array) => createHash("sha256").update(b).digest("hex");
const VERCEL_BUFFERED_LIMIT = 4.5 * 1024 * 1024;

let inspectionId = "";
let large = Buffer.alloc(0);

async function get(actor: ServerActor, url: string) {
  session.actor = actor;
  return GET(new Request(`http://localhost:3000/api/inspections/${url}`));
}
// Reads a response body the way a client does, piece by piece.
async function readStream(response: Response) {
  const reader = response.body!.getReader();
  const pieces: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pieces.push(value);
  }
  return { bytes: Buffer.concat(pieces), pieces };
}

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("evidence-large-db-");
  process.env.IBVS_EVIDENCE_STORE = "database";
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  await migrate();
  const db = await getDb();
  for (const org of ["lo-org", "lo-other-org"]) await db.query("INSERT INTO organizations(id,name) VALUES($1,$1)", [org]);
  for (const user of [admin, worker, otherAdmin]) {
    await db.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [user.id, user.name, user.email]);
    await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES($1,$2,$3)", [user.organizationId, user.id, user.role]);
  }
  await db.query("INSERT INTO worker_profiles(user_id,organization_id) VALUES($1,$2)", [worker.id, "lo-org"]);
  await importCsv(admin, ["code,structure_code,city,latitude,longitude", "LO-001,LOS-001,Baghdad,33,44"].join("\n"), "large.csv");
  const [face] = await inventory(admin);
  await assign(admin, { faceIds: [face.id], workerId: worker.id, dueDate: "2099-12-31" });
  await db.query("UPDATE assignments SET created_at = now() - interval '2 days'");
  const [task] = await assignments(worker);

  // A real JPEG of random noise (it barely compresses), between 5 MB and the 6 MB photo limit.
  large = await sharp({ create: { width: 2450, height: 2450, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 50 } } })
    .jpeg({ quality: 95 })
    .toBuffer();
  const small = (width: number) => sharp({ create: { width, height: 240, channels: 3, background: "#4a7" } }).jpeg().toBuffer();
  const files = { front: large, wide: await small(320), angle_1: await small(321) };
  const at = new Date().toISOString();
  const input: InspectionInput = {
    operationId: crypto.randomUUID(),
    assignmentId: task.assignment_id,
    faceId: face.id,
    faceCode: face.code,
    assignmentVersion: task.version,
    challengeId: null,
    photos: (Object.entries(files) as [keyof typeof files, Buffer][]).map(([kind, bytes]) => ({
      kind,
      bytes: bytes.length,
      sha256: digest(bytes),
      capturedAt: at,
      captureMode: "gallery_original" as const,
      gps: { status: "unavailable" as const, observedAt: at },
      source: "gallery" as const,
    })),
  };
  inspectionId = (await beginInspection(worker, input)).inspectionId;
  // Uploads arrive in CHUNK_SIZE parts, so no upload request comes near the request body limit.
  for (const [kind, bytes] of Object.entries(files) as [keyof typeof files, Buffer][]) {
    for (let part = 0; part * CHUNK_SIZE < bytes.length; part++)
      await uploadPart(worker, inspectionId, kind, part, bytes.subarray(part * CHUNK_SIZE, (part + 1) * CHUNK_SIZE));
    await completePhoto(worker, inspectionId, kind);
  }
});
afterAll(closeDb);

it("uses a test original larger than Vercel's buffered response limit", () => {
  expect(large.length).toBeGreaterThan(5_000_000);
  expect(large.length).toBeGreaterThan(VERCEL_BUFFERED_LIMIT);
  expect(large.length).toBeLessThanOrEqual(PHOTO_LIMIT);
  expect(CHUNK_SIZE).toBe(256 * 1024);
});

it("streams a >4.5 MB original in pieces, byte-identical, with Content-Length and all evidence headers", async () => {
  const [stored] = await (await getDb()).query<{ server_hash: string }>(
    "SELECT server_hash FROM media_evidence WHERE inspection_id=$1 AND kind='front'",
    [inspectionId],
  );
  for (const query of ["", "?download=1", "?variant=preview"]) {
    const response = await get(admin, `${inspectionId}/media/front${query}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(large.length));
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-evidence-variant")).toBe("original");
    expect(response.headers.get("x-evidence-format")).toBe("jpeg");
    expect(response.headers.get("content-disposition")).toBe(
      query === "?download=1" ? 'attachment; filename="front.jpg"' : 'inline; filename="front.jpg"',
    );
    const { bytes, pieces } = await readStream(response);
    expect(pieces.length).toBe(Math.ceil(large.length / EVIDENCE_STREAM_CHUNK));
    for (const piece of pieces) expect(piece.byteLength).toBeLessThanOrEqual(EVIDENCE_STREAM_CHUNK);
    expect(bytes.length).toBe(large.length);
    expect(digest(bytes)).toBe(digest(large));
    expect(digest(bytes)).toBe(stored.server_hash);
  }
});

it("streams small originals too, and keeps refusing other organizations", async () => {
  const response = await get(admin, `${inspectionId}/media/wide`);
  const { bytes, pieces } = await readStream(response);
  expect(pieces).toHaveLength(1);
  expect(response.headers.get("content-length")).toBe(String(bytes.length));
  const denied = await get(otherAdmin, `${inspectionId}/media/front`);
  expect(denied.status).toBe(404);
  expect(denied.headers.get("content-type")).toContain("application/json");
});
