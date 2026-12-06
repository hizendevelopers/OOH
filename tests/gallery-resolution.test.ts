// BUG-01: a gallery original must meet the same shorter-side minimum (MIN_PHOTO_SHORT_EDGE, 320 px) as camera
// photos and the review-time image analysis, and the server enforces it when the original is completed, before
// it is accepted. A too-small original is rejected through the normal gallery verdict, kept as evidence, blocks
// submission and can be replaced; an accepted one then passes analysis and approval with no integrity failure.
import { beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { getDb } from "../apps/web/src/server/db";
import { importCsv, assign, assignments, inventory } from "../apps/web/src/server/service";
import { beginInspection, completePhoto, submitInspection, uploadPart } from "../apps/web/src/server/inspections";
import { assessInspection } from "../apps/web/src/server/risk-analysis";
import { decide, reviewDetail } from "../apps/web/src/server/review";
import { readPrivate } from "../apps/web/src/server/evidence-storage";
import { imageAnalysis } from "../apps/web/src/server/image-analysis";
import { decideGalleryPhoto, MANDATORY_EXIF, VERIFIER_VERSION } from "../apps/web/src/server/gallery-verification";
import { verificationReason } from "../apps/web/src/field/verification-messages";
import { advisoryGalleryCheck, jpegSize } from "../apps/web/src/field/gallery-file";
import { fieldStrings } from "../apps/web/src/field/strings";
import { CHUNK_SIZE, MAX_PHOTO_PIXELS, MIN_PHOTO_SHORT_EDGE, type InspectionInput, type PhotoKind } from "../packages/domain/src/inspection";
import type { Actor } from "../packages/domain/src";
import { baghdadExifText, jpegWithExif } from "./helpers/exif-jpeg";

const admin: Actor = { id: "admin", organizationId: "org", role: "admin", name: "Admin", email: "admin@test.invalid" };
const worker: Actor = { ...admin, id: "worker", role: "worker", name: "Worker" };
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");

type Task = { faceId: string; faceCode: string; assignmentId: string; version: number };
let tasks: Task[] = [];
let when = "";
// Distinct bytes for every original (the server rejects exact duplicates): a metre or so apart, all near the site.
let counter = 0;
const original = (width: number, height: number, orientation?: number, site = { lat: 33, lon: 44 }) =>
  jpegWithExif({ lat: site.lat + ++counter * 0.00001, lon: site.lon, dateTime: when, width, height, orientation });

function meta(kind: PhotoKind, bytes: Buffer) {
  const now = new Date().toISOString();
  return {
    kind,
    bytes: bytes.length,
    sha256: digest(bytes),
    capturedAt: now,
    captureMode: "gallery_original" as const,
    gps: { status: "unavailable" as const, observedAt: now },
    source: "gallery" as const,
  };
}
function visit(index: number, photos: ReturnType<typeof meta>[], operationId = randomUUID()): InspectionInput {
  const t = tasks[index];
  return {
    operationId,
    assignmentId: t.assignmentId,
    faceId: t.faceId,
    faceCode: t.faceCode,
    assignmentVersion: t.version,
    challengeId: null,
    photos,
  };
}
async function send(inspectionId: string, kind: PhotoKind, bytes: Buffer) {
  for (let part = 0; part * CHUNK_SIZE < bytes.length; part++)
    await uploadPart(worker, inspectionId, kind, part, bytes.subarray(part * CHUNK_SIZE, (part + 1) * CHUNK_SIZE));
  return completePhoto(worker, inspectionId, kind);
}
const codes = (r: Awaited<ReturnType<typeof send>>) => (r.verification?.reasons ?? []).map((x) => x.code);

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("gallery-resolution-db-");
  process.env.IBVS_EVIDENCE_DIR = await testDirectory("gallery-resolution-files-");
  delete process.env.IBVS_EVIDENCE_STORE;
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  await migrate();
  const db = await getDb();
  await db.query("INSERT INTO organizations(id,name) VALUES('org','Test')");
  for (const user of [admin, worker]) {
    await db.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [user.id, user.name, user.id + "@test.invalid"]);
    await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES($1,$2,$3)", ["org", user.id, user.role]);
  }
  await db.query("INSERT INTO worker_profiles(user_id,organization_id) VALUES($1,$2)", [worker.id, "org"]);
  // Faces kilometres apart, so no neighbouring-face signal is raised between visits.
  await importCsv(
    admin,
    [
      "code,structure_code,city,latitude,longitude",
      "RES-001,RSTR-001,Baghdad,33,44",
      "RES-002,RSTR-002,Baghdad,33.05,44",
      "RES-003,RSTR-003,Baghdad,33.1,44",
      "RES-004,RSTR-004,Baghdad,33.15,44",
      "RES-005,RSTR-005,Baghdad,33.2,44",
    ].join("\n"),
    "resolution.csv",
  );
  const faces = await inventory(admin);
  for (const face of faces) await assign(admin, { faceIds: [face.id], workerId: worker.id, dueDate: "2099-12-31" });
  await db.query("UPDATE assignments SET created_at = now() - interval '2 days'");
  const rows = await assignments(worker);
  tasks = faces
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((face) => {
      const row = rows.find((r) => r.id === face.id)!;
      return { faceId: face.id, faceCode: face.code, assignmentId: row.assignment_id, version: row.version };
    });
  when = baghdadExifText(Date.now() - 10 * 60 * 1000);
});

describe("shared minimum", () => {
  it("is 320 px on the shorter side, the same value the review-time analysis enforces", async () => {
    expect(MIN_PHOTO_SHORT_EDGE).toBe(320);
    const solid = (w: number, h: number) =>
      sharp({ create: { width: w, height: h, channels: 3, background: "#4a7" } }).jpeg().toBuffer();
    await expect(imageAnalysis(await solid(319, 1000))).rejects.toThrow("Invalid dimensions");
    await expect(imageAnalysis(await solid(1000, 319))).rejects.toThrow("Invalid dimensions");
    expect((await imageAnalysis(await solid(320, 1000))).width).toBe(320);
  });

  it("leaves the EXIF rules unchanged and records the new verifier version", () => {
    expect([...MANDATORY_EXIF]).toEqual(["DateTimeOriginal", "GPSLatitude", "GPSLatitudeRef", "GPSLongitude", "GPSLongitudeRef"]);
    expect(VERIFIER_VERSION).toBe("gallery-exif-v2");
    const base = {
      format: "jpeg" as const,
      exif: { DateTimeOriginal: "2026:11:11 10:30:00", OffsetTimeOriginal: "+03:00", GPSLatitude: [33, 0, 0], GPSLatitudeRef: "N", GPSLongitude: [44, 0, 0], GPSLongitudeRef: "E" },
      uploadedAtMs: Date.parse("2026-11-11T08:00:00Z"),
      nowMs: Date.parse("2026-11-11T08:00:00Z"),
      visitWindow: { startDate: "2026-11-10", endDate: "2026-11-12" },
      site: { latitude: 33, longitude: 44 },
      ownership: { workerMatches: true, assignmentMatches: true },
      duplicate: "none" as const,
    };
    expect(decideGalleryPhoto({ ...base, dimensions: { width: 320, height: 320 } })).toMatchObject({ status: "approved", reasons: [] });
    expect(decideGalleryPhoto({ ...base, dimensions: { width: 1000, height: 319 } })).toMatchObject({
      status: "rejected",
      reasons: [expect.objectContaining({ code: "resolution_too_low:1000x319", severity: "reject" })],
    });
    // Other rules still apply alongside it; every failure is recorded.
    const both = decideGalleryPhoto({ ...base, dimensions: { width: 200, height: 100 }, exif: {} });
    expect(both.reasons.map((r) => r.code)).toEqual(["resolution_too_low:200x100", ...MANDATORY_EXIF.map((t) => `exif_missing:${t}`)]);
  });
});

describe("server verification at upload", () => {
  it("rejects a shorter side of 319 in either orientation and accepts exactly 320, 321 and a large original", async () => {
    const files = {
      front: await original(319, 1000),
      wide: await original(1000, 319),
      angle_1: await original(320, 480),
      angle_2: await original(400, 321),
      angle_3: await original(2400, 1800),
    } as Record<PhotoKind, Buffer>;
    const kinds = Object.keys(files) as PhotoKind[];
    const session = await beginInspection(worker, visit(0, kinds.map((k) => meta(k, files[k]))));
    const results = Object.fromEntries(await Promise.all(kinds.map(async (k) => [k, await send(session.inspectionId, k, files[k])] as const)));
    expect(results.front.verification).toMatchObject({ status: "rejected" });
    expect(codes(results.front)).toEqual(["resolution_too_low:319x1000"]);
    expect(results.wide.verification).toMatchObject({ status: "rejected" });
    expect(codes(results.wide)).toEqual(["resolution_too_low:1000x319"]);
    for (const k of ["angle_1", "angle_2", "angle_3"] as const) expect(results[k].verification, k).toEqual({ status: "approved", reasons: [] });
    // The rejected original is still received and stored unchanged; its verdict is on record.
    const db = await getDb();
    const rows = await db.query<{ kind: string; status: string; reasons: { code: string }[]; verifier_version: string; object_key: string | null; receipt_id: string | null }>(
      "SELECT m.kind, v.status, v.reason_codes reasons, v.verifier_version, m.object_key, m.receipt_id FROM media_evidence m JOIN media_verification v ON v.media_id=m.id WHERE m.inspection_id=$1 ORDER BY m.kind",
      [session.inspectionId],
    );
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.object_key).toBeTruthy();
      expect(row.receipt_id).toBeTruthy();
      expect(row.verifier_version).toBe("gallery-exif-v2");
    }
    expect((await readPrivate(rows.find((r) => r.kind === "front")!.object_key!)).equals(files.front)).toBe(true);
    const [audit] = await db.query<{ detail: { status: string; reasons: string[] } }>(
      "SELECT detail FROM audit_events WHERE action='gallery.verified' AND detail->>'kind'='front' AND detail->>'status'='rejected' ORDER BY created_at DESC LIMIT 1",
    );
    expect(audit.detail.reasons).toEqual(["resolution_too_low:319x1000"]);
    // Submission is blocked while any gallery photo is not approved.
    await expect(submitInspection(worker, session.inspectionId)).rejects.toMatchObject({ status: 422 });
  });

  it("measures the displayed size of an EXIF-rotated original (orientation 6 turns 1000x319 into 319x1000)", async () => {
    const site = { lat: 33.05, lon: 44 };
    const rotatedSmall = await original(1000, 319, 6, site);
    const rotatedOk = await original(480, 320, 6, site);
    const metadata = await sharp(rotatedSmall).metadata();
    expect(metadata.orientation).toBe(6);
    const session = await beginInspection(worker, visit(1, [meta("front", rotatedSmall), meta("wide", rotatedOk), meta("angle_1", await original(640, 480, undefined, site))]));
    const small = await send(session.inspectionId, "front", rotatedSmall);
    expect(small.verification?.status).toBe("rejected");
    expect(codes(small)).toEqual(["resolution_too_low:319x1000"]);
    expect((await send(session.inspectionId, "wide", rotatedOk)).verification).toEqual({ status: "approved", reasons: [] });
    // The analysis measures the same shorter side for the rotated file, so the accepted one passes it.
    await expect(imageAnalysis(rotatedSmall)).rejects.toThrow("Invalid dimensions");
    expect(await imageAnalysis(rotatedOk)).toMatchObject({ width: 480, height: 320 });
  });

  it("rejects a HEIC original whose container size is under the minimum (128x96)", async () => {
    const heic = await readFile(new URL("./fixtures/synthetic-hevc-128x96.heic", import.meta.url));
    const session = await beginInspection(worker, visit(2, [meta("front", heic), meta("wide", await original(640, 480, undefined, { lat: 33.1, lon: 44 })), meta("angle_1", await original(640, 480, undefined, { lat: 33.1, lon: 44 }))]));
    const result = await send(session.inspectionId, "front", heic);
    expect(result.verification?.status).toBe("rejected");
    expect(codes(result)).toContain("resolution_too_low:128x96");
    const [row] = await (await getDb()).query<{ original_format: string }>(
      "SELECT original_format FROM media_evidence WHERE inspection_id=$1 AND kind='front' AND superseded_at IS NULL",
      [session.inspectionId],
    );
    expect(row.original_format).toBe("heic");
  });
});

describe("replacement and review", () => {
  const SITE = { lat: 33.15, lon: 44 };
  let inspectionId = "";
  it("blocks submission until the too-small original is replaced, keeping the rejected one as superseded evidence", async () => {
    const tooSmall = await original(1000, 319, undefined, SITE);
    const wide = await original(427, 320, 8, SITE); // stored 427x320, displayed 320x427
    const angle = await original(1000, 320, undefined, SITE);
    const operationId = randomUUID();
    const first = visit(3, [meta("front", tooSmall), meta("wide", wide), meta("angle_1", angle)], operationId);
    const session = await beginInspection(worker, first);
    inspectionId = session.inspectionId;
    const rejected = await send(inspectionId, "front", tooSmall);
    expect(rejected.verification?.status).toBe("rejected");
    expect(codes(rejected)).toEqual(["resolution_too_low:1000x319"]);
    expect((await send(inspectionId, "wide", wide)).verification?.status).toBe("approved");
    expect((await send(inspectionId, "angle_1", angle)).verification?.status).toBe("approved");
    await expect(submitInspection(worker, inspectionId)).rejects.toMatchObject({
      status: 422,
      details: { verification: [expect.objectContaining({ kind: "front", status: "rejected", reasons: [expect.objectContaining({ code: "resolution_too_low:1000x319" })] })] },
    });

    // The worker picks another original (exactly at the minimum); the same visit takes it in place.
    const replacement = await original(320, 427, undefined, SITE);
    const reopened = await beginInspection(worker, visit(3, [meta("front", replacement), meta("wide", wide), meta("angle_1", angle)], operationId));
    expect(reopened.inspectionId).toBe(inspectionId);
    expect(reopened.photos.find((p) => p.kind === "front")!.receiptId).toBeNull();
    expect((await send(inspectionId, "front", replacement)).verification).toEqual({ status: "approved", reasons: [] });
    expect((await submitInspection(worker, inspectionId)).status).toBe("server_received");

    const db = await getDb();
    const fronts = await db.query<{ superseded: boolean; status: string; object_key: string }>(
      "SELECT m.superseded_at IS NOT NULL superseded, v.status, m.object_key FROM media_evidence m JOIN media_verification v ON v.media_id=m.id WHERE m.inspection_id=$1 AND m.kind='front' ORDER BY m.superseded_at NULLS LAST",
      [inspectionId],
    );
    expect(fronts.map((f) => [f.superseded, f.status])).toEqual([
      [true, "rejected"],
      [false, "approved"],
    ]);
    expect((await readPrivate(fronts[0].object_key)).equals(tooSmall)).toBe(true);
    const [replacedAudit] = await db.query<{ detail: { kinds: string[] } }>(
      "SELECT detail FROM audit_events WHERE action='inspection.gallery_photo_replaced' AND entity_id=$1",
      [inspectionId],
    );
    expect(replacedAudit.detail.kinds).toEqual(["front"]);
  });

  it("an original accepted at the minimum (including an EXIF-rotated one) passes analysis and approval with no integrity failure", async () => {
    expect(inspectionId).not.toBe("");
    const report = await assessInspection(admin, inspectionId);
    expect(report.signals.map((s) => s.code)).not.toContain("integrity_failure");
    expect(report.blocksApproval).toBe(false);
    const detail = await reviewDetail(admin, inspectionId);
    const result = await decide(admin, inspectionId, {
      operationId: randomUUID(),
      expectedVersion: detail.review.version,
      assessmentHash: report.assessmentHash,
      action: "approve",
      reason: "Exact face confirmed from the gallery originals",
      identityConfirmed: true,
      riskAcknowledged: true,
    });
    expect(result).toMatchObject({ state: report.requiresIndependentReview ? "ambiguous" : "approved" });
  });
});

describe("worker-facing message and advisory check", () => {
  it("explains the rejection in English and Arabic with the measured size", () => {
    const en = verificationReason("resolution_too_low:319x1000", false);
    expect(en).toBe(
      "This photo is too small (319×1000). Photos must be at least 320 pixels on the shorter side. Choose the original photo, not a screenshot or a resized copy, or take a new photo.",
    );
    const ar = verificationReason("resolution_too_low:319x1000", true);
    expect(ar).toContain("هذه الصورة صغيرة جداً");
    expect(ar).toContain("⁦319×1000⁩"); // size isolated left-to-right inside the right-to-left sentence
    expect(ar).toContain("320");
    expect(ar).not.toMatch(/[A-Za-z]/);
    // A malformed size is not echoed.
    expect(verificationReason("resolution_too_low:<b>", false)).toMatch(/^This photo is too small\. /);
  });

  it("warns before upload when a JPEG is under the minimum (advisory only)", async () => {
    const small = await jpegWithExif({ lat: 33, lon: 44, dateTime: "2026:11:11 10:30:00", width: 1000, height: 319 });
    const ok = await jpegWithExif({ lat: 33, lon: 44, dateTime: "2026:11:11 10:30:00", width: 1000, height: 320 });
    expect(jpegSize(small)).toEqual({ width: 1000, height: 319 });
    expect(await advisoryGalleryCheck(new Blob([new Uint8Array(small)], { type: "image/jpeg" }))).toEqual(["too_small"]);
    expect(await advisoryGalleryCheck(new Blob([new Uint8Array(ok)], { type: "image/jpeg" }))).toEqual([]);
    expect(jpegSize(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

// Audit follow-up (F1, F2): a JPEG the review-time analysis cannot decode, or one over its 24 MP cap, is refused at
// upload with a reason that says why, instead of being accepted and failing review as an integrity failure.
describe("decodability and the pixel cap", () => {
  const SITE = { lat: 33.2, lon: 44 };
  it("rejects a truncated JPEG with valid EXIF/GPS as unsupported_or_corrupt, accepts 6000x4000 and rejects 6001x4000 as too high", async () => {
    expect(MAX_PHOTO_PIXELS).toBe(24_000_000);
    const whole = await original(800, 600, undefined, SITE);
    const truncated = whole.subarray(0, Math.floor(whole.length * 0.6));
    // The header (size, EXIF) still reads, which is why a metadata-only check let it through before.
    expect(await sharp(truncated).metadata()).toMatchObject({ format: "jpeg", width: 800, height: 600 });
    await expect(imageAnalysis(truncated)).rejects.toThrow();
    const atCap = await original(6000, 4000, undefined, SITE);
    const overCap = await original(6001, 4000, undefined, SITE);
    const valid = await original(800, 600, undefined, SITE);
    const session = await beginInspection(
      worker,
      visit(4, [meta("front", atCap), meta("wide", valid), meta("angle_1", truncated), meta("angle_2", overCap)]),
    );
    const corrupt = await send(session.inspectionId, "angle_1", truncated);
    expect(corrupt.verification?.status).toBe("rejected");
    expect(codes(corrupt)).toEqual(["unsupported_or_corrupt"]);
    expect((await send(session.inspectionId, "wide", valid)).verification).toEqual({ status: "approved", reasons: [] });
    expect((await send(session.inspectionId, "front", atCap)).verification).toEqual({ status: "approved", reasons: [] });
    const tooHigh = await send(session.inspectionId, "angle_2", overCap);
    expect(tooHigh.verification?.status).toBe("rejected");
    expect(codes(tooHigh)).toEqual(["resolution_too_high:6001x4000"]);
    // What upload accepts, the analysis accepts; what it refuses, the analysis would refuse.
    expect(await imageAnalysis(atCap)).toMatchObject({ width: 6000, height: 4000 });
    expect(await imageAnalysis(valid)).toMatchObject({ width: 800, height: 600 });
    await expect(imageAnalysis(overCap)).rejects.toThrow();
    // Both rejected originals are still stored unchanged.
    const db = await getDb();
    const rows = await db.query<{ kind: string; object_key: string }>(
      "SELECT kind, object_key FROM media_evidence WHERE inspection_id=$1 AND kind IN ('angle_1','angle_2') AND superseded_at IS NULL ORDER BY kind",
      [session.inspectionId],
    );
    expect((await readPrivate(rows[0].object_key)).equals(truncated)).toBe(true);
    expect((await readPrivate(rows[1].object_key)).equals(overCap)).toBe(true);
    await expect(submitInspection(worker, session.inspectionId)).rejects.toMatchObject({ status: 422 });
  });

  it("applies the pixel cap to JPEG only (HEIC/HEIF is not analysed at review)", () => {
    const base = {
      exif: { DateTimeOriginal: "2026:11:11 10:30:00", OffsetTimeOriginal: "+03:00", GPSLatitude: [33, 0, 0], GPSLatitudeRef: "N", GPSLongitude: [44, 0, 0], GPSLongitudeRef: "E" },
      uploadedAtMs: Date.parse("2026-11-11T08:00:00Z"),
      nowMs: Date.parse("2026-11-11T08:00:00Z"),
      visitWindow: { startDate: "2026-11-10", endDate: "2026-11-12" },
      site: { latitude: 33, longitude: 44 },
      ownership: { workerMatches: true, assignmentMatches: true },
      duplicate: "none" as const,
    };
    expect(decideGalleryPhoto({ ...base, format: "jpeg", dimensions: { width: 6000, height: 4000 } }).status).toBe("approved");
    expect(decideGalleryPhoto({ ...base, format: "jpeg", dimensions: { width: 4000, height: 6001 } }).reasons.map((r) => r.code)).toEqual(["resolution_too_high:4000x6001"]);
    expect(decideGalleryPhoto({ ...base, format: "heic", dimensions: { width: 8064, height: 6048 } }).status).toBe("approved");
  });

  it("explains a too-large photo in English and Arabic, and the advisory text uses the shared minimum", () => {
    expect(verificationReason("resolution_too_high:6001x4000", false)).toBe(
      "This photo is too large (6001×4000). Photos can be at most 24 megapixels. Choose a smaller photo or take a new photo with the camera.",
    );
    const ar = verificationReason("resolution_too_high:6001x4000", true);
    expect(ar).toContain("هذه الصورة كبيرة جداً");
    expect(ar).toContain("⁦6001×4000⁩");
    expect(ar).toContain("24");
    expect(ar).not.toMatch(/[A-Za-z]/);
    expect(verificationReason("resolution_too_high:<b>", false)).toMatch(/^This photo is too large\. /);
    expect(fieldStrings.en.galleryWarnTooSmall).toContain(`${MIN_PHOTO_SHORT_EDGE} pixels`);
    expect(fieldStrings.ar.galleryWarnTooSmall).toContain(`${MIN_PHOTO_SHORT_EDGE} بكسل`);
  });
});
