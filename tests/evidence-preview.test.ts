// IBVS-005: HEIC/HEIF evidence must be viewable in every supported browser without ever changing the
// original. The route is called as the browser would; only the signed-in session is a test double.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import sharp from "sharp";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb } from "../apps/web/src/server/db";
import { importCsv, assign, assignments, inventory } from "../apps/web/src/server/service";
import { beginInspection, completePhoto, uploadPart } from "../apps/web/src/server/inspections";
import { PREVIEW_MAX_SIDE, setHeicDecoderForTests } from "../apps/web/src/server/evidence-media";
import type { ServerActor } from "../apps/web/src/server/mfa-gate";
import type { InspectionInput } from "../packages/domain/src/inspection";
import { baghdadExifText, jpegWithExif } from "./helpers/exif-jpeg";

const session = vi.hoisted(() => ({ actor: undefined as ServerActor | undefined }));
vi.mock("@/server/access", () => ({
  currentActor: async () => session.actor!,
  signInRequired: () => true,
}));
const { GET } = await import("../apps/web/src/app/api/inspections/[[...path]]/route");

const now = Date.now();
const mfa = { enrolled: true, verifiedAt: now - 3600000, sessionCreatedAt: now - 60000 };
const admin: ServerActor = { id: "pv-admin", organizationId: "pv-org", role: "admin", name: "Admin", email: "pv-admin@test.invalid", secondFactor: mfa };
const worker: ServerActor = { id: "pv-worker", organizationId: "pv-org", role: "worker", name: "Worker", email: "pv-worker@test.invalid" };
const otherWorker: ServerActor = { ...worker, id: "pv-worker-2", email: "pv-worker-2@test.invalid" };
const otherAdmin: ServerActor = { ...admin, id: "pv-admin-other", organizationId: "pv-other-org", email: "pv-admin-other@test.invalid" };

const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");

// A real HEIF still (AV1-coded; the prebuilt sharp can write and read that), branded as a generic HEIF
// ("mif1") so the server classifies it as heif. No metadata, so no location data in the fixture.
async function realHeif() {
  const avif = await sharp({ create: { width: 640, height: 480, channels: 3, background: "#3a6ea5" } })
    .heif({ compression: "av1", quality: 60 })
    .toBuffer();
  const bytes = Buffer.from(avif);
  bytes.write("mif1", 8, "ascii");
  return bytes;
}
// An iPhone-style HEIC header ("heic" brand) whose image cannot be decoded by sharp: it stands for an
// HEVC-coded photo, which the prebuilt sharp cannot decode.
const undecodableHeic = () =>
  Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic", "ascii"), Buffer.from([0, 0, 0, 0]), Buffer.from("mif1heic", "ascii"), randomBytes(2048)]);

let inspectionId = "";
const originals: Record<"front" | "wide" | "angle_1", Buffer> = {} as never;

async function get(actor: ServerActor, path: string) {
  session.actor = actor;
  const response = await GET(new Request(`http://localhost:3000/api/inspections/${path}`));
  return response;
}
const bytesOf = async (response: Response) => Buffer.from(await response.arrayBuffer());

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("evidence-preview-db-");
  process.env.IBVS_EVIDENCE_STORE = "database";
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  await migrate();
  const db = await getDb();
  for (const org of ["pv-org", "pv-other-org"]) await db.query("INSERT INTO organizations(id,name) VALUES($1,$1)", [org]);
  for (const user of [admin, worker, otherWorker, otherAdmin]) {
    await db.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [user.id, user.name, user.email]);
    await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES($1,$2,$3)", [user.organizationId, user.id, user.role]);
  }
  for (const user of [worker, otherWorker])
    await db.query("INSERT INTO worker_profiles(user_id,organization_id) VALUES($1,$2)", [user.id, user.organizationId]);
  await importCsv(admin, ["code,structure_code,city,latitude,longitude", "PV-001,PVS-001,Baghdad,33,44"].join("\n"), "preview.csv");
  const [face] = await inventory(admin);
  await assign(admin, { faceIds: [face.id], workerId: worker.id, dueDate: "2099-12-31" });
  await db.query("UPDATE assignments SET created_at = now() - interval '2 days'");
  const [task] = await assignments(worker);

  originals.front = await jpegWithExif({ lat: 33, lon: 44, dateTime: baghdadExifText(Date.now() - 600000), width: 320, height: 240 });
  originals.wide = await realHeif();
  originals.angle_1 = undecodableHeic();
  const at = new Date().toISOString();
  const input: InspectionInput = {
    operationId: crypto.randomUUID(),
    assignmentId: task.assignment_id,
    faceId: face.id,
    faceCode: face.code,
    assignmentVersion: task.version,
    challengeId: null,
    photos: (["front", "wide", "angle_1"] as const).map((kind) => ({
      kind,
      bytes: originals[kind].length,
      sha256: digest(originals[kind]),
      capturedAt: at,
      captureMode: "gallery_original" as const,
      gps: { status: "unavailable" as const, observedAt: at },
      source: "gallery" as const,
    })),
  };
  const started = await beginInspection(worker, input);
  inspectionId = started.inspectionId;
  for (const kind of ["front", "wide", "angle_1"] as const) {
    await uploadPart(worker, inspectionId, kind, 0, originals[kind]);
    await completePhoto(worker, inspectionId, kind);
  }
});
afterAll(closeDb);
beforeEach(() => setHeicDecoderForTests(null));
afterEach(() => setHeicDecoderForTests(null));

it("serves each original unchanged with the content type of its real format", async () => {
  const front = await get(admin, `${inspectionId}/media/front`);
  expect(front.status).toBe(200);
  expect(front.headers.get("content-type")).toBe("image/jpeg");
  expect(front.headers.get("x-evidence-variant")).toBe("original");
  expect(front.headers.get("x-content-type-options")).toBe("nosniff");
  expect(front.headers.get("cache-control")).toBe("private, no-store");
  expect(digest(await bytesOf(front))).toBe(digest(originals.front));

  const wide = await get(admin, `${inspectionId}/media/wide`);
  expect(wide.headers.get("content-type")).toBe("image/heif");
  expect(wide.headers.get("content-disposition")).toBe('inline; filename="wide.heif"');
  expect(digest(await bytesOf(wide))).toBe(digest(originals.wide));

  const angle = await get(admin, `${inspectionId}/media/angle_1`);
  expect(angle.headers.get("content-type")).toBe("image/heic");
  expect(angle.headers.get("content-disposition")).toBe('inline; filename="angle_1.heic"');
  expect(digest(await bytesOf(angle))).toBe(digest(originals.angle_1));

  const download = await get(admin, `${inspectionId}/media/angle_1?download=1`);
  expect(download.headers.get("content-disposition")).toBe('attachment; filename="angle_1.heic"');
  expect(digest(await bytesOf(download))).toBe(digest(originals.angle_1));
});

it("draws a JPEG preview of a HEIF original, without metadata, and passes a JPEG original through", async () => {
  const preview = await get(admin, `${inspectionId}/media/wide?variant=preview`);
  expect(preview.status).toBe(200);
  expect(preview.headers.get("content-type")).toBe("image/jpeg");
  expect(preview.headers.get("x-evidence-variant")).toBe("preview");
  expect(preview.headers.get("x-evidence-original-sha256")).toBe(digest(originals.wide));
  expect(preview.headers.get("content-disposition")).toBe('inline; filename="wide-preview.jpg"');
  const jpeg = await bytesOf(preview);
  const meta = await sharp(jpeg).metadata();
  expect(meta).toMatchObject({ format: "jpeg", width: 640, height: 480 });
  expect(meta.exif).toBeUndefined();

  const front = await get(admin, `${inspectionId}/media/front?variant=preview`);
  expect(front.headers.get("x-evidence-variant")).toBe("original");
  expect(digest(await bytesOf(front))).toBe(digest(originals.front));
});

it("draws an HEVC-coded HEIC preview with the in-process decoder, scaled to the preview size", async () => {
  const decoded: Buffer[] = [];
  setHeicDecoderForTests(async () => async ({ buffer }) => {
    decoded.push(Buffer.from(buffer));
    const width = 4032, height = 3024;
    return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) };
  });
  const preview = await get(admin, `${inspectionId}/media/angle_1?variant=preview`);
  expect(preview.status).toBe(200);
  expect(preview.headers.get("content-type")).toBe("image/jpeg");
  expect(preview.headers.get("x-evidence-variant")).toBe("preview");
  expect(await sharp(await bytesOf(preview)).metadata()).toMatchObject({ format: "jpeg", width: PREVIEW_MAX_SIDE, height: 1536 });
  // The decoder was given the original bytes, exactly.
  expect(decoded.map(digest)).toEqual([digest(originals.angle_1)]);
  // A second view comes from memory, not another decode.
  expect((await get(admin, `${inspectionId}/media/angle_1?variant=preview`)).status).toBe(200);
  expect(decoded).toHaveLength(1);
});

it("never changes the stored original, its hash, format or verdict when previews are drawn", async () => {
  const db = await getDb();
  const snapshot = async () => ({
    media: await db.query("SELECT kind, server_hash, expected_hash, object_key, original_format, receipt_id FROM media_evidence WHERE inspection_id=$1 ORDER BY kind", [inspectionId]),
    verification: await db.query("SELECT v.status, v.reason_codes FROM media_verification v JOIN media_evidence m ON m.id=v.media_id WHERE m.inspection_id=$1 ORDER BY m.kind", [inspectionId]),
    objects: await db.query("SELECT key, sha256, bytes, data FROM evidence_objects ORDER BY key"),
  });
  const before = await snapshot();
  setHeicDecoderForTests(async () => async () => ({ width: 8, height: 8, data: new Uint8ClampedArray(256) }));
  for (const kind of ["front", "wide", "angle_1"]) await get(admin, `${inspectionId}/media/${kind}?variant=preview`);
  const after = await snapshot();
  expect(after).toEqual(before);
  // No preview was written anywhere (the object list is identical), and every stored object, the three
  // originals included, still hashes to its record.
  expect((after.objects as { key: string }[]).filter((o) => o.key.includes("/original-"))).toHaveLength(3);
  expect((after.objects as { key: string }[]).some((o) => o.key.includes("preview"))).toBe(false);
  for (const row of after.objects as { sha256: string; data: Uint8Array }[]) expect(digest(Buffer.from(row.data))).toBe(row.sha256);
  for (const kind of ["front", "wide", "angle_1"] as const) {
    const media = (after.media as { kind: string; server_hash: string }[]).find((m) => m.kind === kind)!;
    expect(media.server_hash).toBe(digest(originals[kind]));
  }
});

it("refuses the original and the preview to another organization and to another worker", async () => {
  for (const actor of [otherAdmin, otherWorker])
    for (const query of ["", "?variant=preview", "?download=1"]) {
      const response = await get(actor, `${inspectionId}/media/wide${query}`);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
    }
  // The worker who took the photos may still see their own.
  expect((await get(worker, `${inspectionId}/media/wide?variant=preview`)).status).toBe(200);
  // Unknown variants are refused, not served as originals.
  expect((await get(admin, `${inspectionId}/media/wide?variant=thumbnail`)).status).toBe(422);
});

it("answers 415 with a code when a preview cannot be drawn, and the original stays downloadable", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  setHeicDecoderForTests(async () => async () => {
    throw new Error("Unsupported HEVC stream");
  });
  const failed = await get(admin, `${inspectionId}/media/angle_1?variant=preview`);
  expect(failed.status).toBe(415);
  expect(await failed.json()).toMatchObject({ details: { code: "PREVIEW_UNAVAILABLE", format: "heic" } });
  // Also when no decoder is available at all (the real one, unless installed, or garbage input for it).
  setHeicDecoderForTests(null);
  expect((await get(admin, `${inspectionId}/media/angle_1?variant=preview`)).status).toBe(415);
  const logged = errors.mock.calls.map((c) => String(c[0]));
  expect(logged.some((line) => line.includes("evidence_preview_failed"))).toBe(true);
  expect(logged.join("\n")).not.toContain(inspectionId);
  errors.mockRestore();
  const original = await get(admin, `${inspectionId}/media/angle_1?download=1`);
  expect(original.status).toBe(200);
  expect(digest(await bytesOf(original))).toBe(digest(originals.angle_1));
});
