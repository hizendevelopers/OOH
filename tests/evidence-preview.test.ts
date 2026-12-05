// IBVS-005: HEIC/HEIF evidence must be viewable in every supported browser without ever changing the
// original. The route is called as the browser would; only the signed-in session is a test double.
//
// tests/fixtures/synthetic-hevc-128x96.heic is a real HEVC-coded HEIC, made for this test and free of
// any personal data or location: ffmpeg's synthetic "testsrc" pattern, one frame encoded with libx265
// (`ffmpeg -f lavfi -i testsrc=s=128x96 -frames:v 1 -pix_fmt yuv420p -c:v libx265 -f hevc`), then
// wrapped in a minimal HEIF container (ftyp heic, meta/hdlr pict, pitm, iloc, iinf/infe hvc1,
// iprp/ipco hvcC + ispe, ipma, mdat). The prebuilt sharp cannot decode it; heic-decode can.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb } from "../apps/web/src/server/db";
import { importCsv, assign, assignments, inventory } from "../apps/web/src/server/service";
import { beginInspection, completePhoto, uploadPart } from "../apps/web/src/server/inspections";
import {
  PREVIEW_MAX_SIDE,
  PREVIEW_RETRY_AFTER_SECONDS,
  setHeicDecoderForTests,
  setPreviewLimitsForTests,
} from "../apps/web/src/server/evidence-media";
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
const hevc = readFileSync(path.join(import.meta.dirname, "fixtures", "synthetic-hevc-128x96.heic"));
// The same container with its coded picture zeroed: it parses, but the HEVC decoder fails on it.
function malformedHevc() {
  const bytes = Buffer.from(hevc);
  bytes.fill(0, bytes.indexOf("mdat") + 8);
  return bytes;
}
// The same file declaring 6000x5000 (30 MP) in its ispe property: refused before any decoding.
function oversizedHevc() {
  const bytes = Buffer.from(hevc);
  const ispe = bytes.indexOf("ispe");
  bytes.writeUInt32BE(6000, ispe + 8);
  bytes.writeUInt32BE(5000, ispe + 12);
  return bytes;
}

const kinds = ["front", "wide", "angle_1", "angle_2", "angle_3", "angle_4"] as const;
type Kind = (typeof kinds)[number];
// front: JPEG; wide: AV1 HEIF; angle_1: real HEVC HEIC; angle_2: malformed HEVC HEIC;
// angle_3: not an image format the server accepts; angle_4: HEIC declaring too many pixels.
const originals = {} as Record<Kind, Buffer>;
let inspectionId = "";

async function get(actor: ServerActor, url: string) {
  session.actor = actor;
  return GET(new Request(`http://localhost:3000/api/inspections/${url}`));
}
const bytesOf = async (response: Response) => Buffer.from(await response.arrayBuffer());
const preview = (kind: Kind) => get(admin, `${inspectionId}/media/${kind}?variant=preview`);

// The real heic-decode, counting its calls.
let realDecodes = 0;
const countingRealDecoder = async () => {
  const real = (await import("heic-decode")).default;
  return (input: { buffer: Uint8Array }) => {
    realDecodes++;
    return real(input);
  };
};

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
  originals.angle_1 = hevc;
  originals.angle_2 = malformedHevc();
  originals.angle_3 = Buffer.concat([Buffer.from("GIF89a", "ascii"), randomBytes(512)]);
  originals.angle_4 = oversizedHevc();
  const at = new Date().toISOString();
  const input: InspectionInput = {
    operationId: crypto.randomUUID(),
    assignmentId: task.assignment_id,
    faceId: face.id,
    faceCode: face.code,
    assignmentVersion: task.version,
    challengeId: null,
    photos: kinds.map((kind) => ({
      kind,
      bytes: originals[kind].length,
      sha256: digest(originals[kind]),
      capturedAt: at,
      captureMode: "gallery_original" as const,
      gps: { status: "unavailable" as const, observedAt: at },
      source: "gallery" as const,
    })),
  };
  inspectionId = (await beginInspection(worker, input)).inspectionId;
  for (const kind of kinds) {
    await uploadPart(worker, inspectionId, kind, 0, originals[kind]);
    await completePhoto(worker, inspectionId, kind);
  }
});
afterAll(closeDb);
beforeEach(() => {
  setHeicDecoderForTests(null);
  setPreviewLimitsForTests(null);
  realDecodes = 0;
});
afterEach(() => {
  setHeicDecoderForTests(null);
  setPreviewLimitsForTests(null);
  vi.restoreAllMocks();
});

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

  const unknown = await get(admin, `${inspectionId}/media/angle_3`);
  expect(unknown.headers.get("content-type")).toBe("application/octet-stream");
  expect(unknown.headers.get("content-disposition")).toBe('attachment; filename="angle_3.bin"');
});

it("draws a JPEG preview of a HEIF original, without metadata, and passes a JPEG original through", async () => {
  const response = await preview("wide");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/jpeg");
  expect(response.headers.get("x-evidence-variant")).toBe("preview");
  expect(response.headers.get("x-evidence-original-sha256")).toBe(digest(originals.wide));
  expect(response.headers.get("content-disposition")).toBe('inline; filename="wide-preview.jpg"');
  const meta = await sharp(await bytesOf(response)).metadata();
  expect(meta).toMatchObject({ format: "jpeg", width: 640, height: 480 });
  expect(meta.exif).toBeUndefined();

  const front = await preview("front");
  expect(front.headers.get("x-evidence-variant")).toBe("original");
  expect(digest(await bytesOf(front))).toBe(digest(originals.front));
});

it("decodes a real HEVC-coded HEIC with the real heic-decode, and serves the next view from memory", async () => {
  setHeicDecoderForTests(countingRealDecoder);
  const response = await preview("angle_1");
  expect(response.status).toBe(200);
  expect(response.headers.get("x-evidence-variant")).toBe("preview");
  expect(response.headers.get("x-evidence-format")).toBe("heic");
  const jpeg = await bytesOf(response);
  expect(await sharp(jpeg).metadata()).toMatchObject({ format: "jpeg", width: 128, height: 96 });
  // The test pattern has colour bars: a decoded picture, not a blank one.
  const { channels } = await sharp(jpeg).stats();
  expect(Math.max(...channels.map((c) => c.stdev))).toBeGreaterThan(20);
  expect(realDecodes).toBe(1);
  expect((await preview("angle_1")).status).toBe(200);
  expect(realDecodes).toBe(1);
});

it("scales a large decoded HEIC down to the preview size", async () => {
  setHeicDecoderForTests(async () => async () => {
    const width = 4032, height = 3024;
    return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) };
  });
  const response = await preview("angle_1");
  expect(await sharp(await bytesOf(response)).metadata()).toMatchObject({ format: "jpeg", width: PREVIEW_MAX_SIDE, height: 1536 });
});

it("answers 415 when the real decoder fails on a malformed HEIC, and the original stays downloadable", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined); // libheif reports its own failure
  setHeicDecoderForTests(countingRealDecoder);
  const failed = await preview("angle_2");
  expect(failed.status).toBe(415);
  expect(await failed.json()).toMatchObject({ details: { code: "PREVIEW_UNAVAILABLE", format: "heic" } });
  expect(realDecodes).toBe(1);
  const logged = errors.mock.calls.map((c) => String(c[0]));
  expect(logged.some((line) => line.includes("evidence_preview_failed"))).toBe(true);
  expect(logged.join("\n")).not.toContain(inspectionId);
  const original = await get(admin, `${inspectionId}/media/angle_2?download=1`);
  expect(original.status).toBe(200);
  expect(digest(await bytesOf(original))).toBe(digest(originals.angle_2));
});

it("refuses without decoding: an unknown format, and a HEIC declaring more than 24 MP", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const decoder = vi.fn();
  setHeicDecoderForTests(async () => decoder);
  for (const [kind, format] of [["angle_3", "unknown"], ["angle_4", "heic"]] as const) {
    const response = await preview(kind);
    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ details: { code: "PREVIEW_UNAVAILABLE", format } });
  }
  expect(decoder).not.toHaveBeenCalled();
  // The originals are still there, unchanged.
  for (const kind of ["angle_3", "angle_4"] as const)
    expect(digest(await bytesOf(await get(admin, `${inspectionId}/media/${kind}?download=1`)))).toBe(digest(originals[kind]));
});

it("bounds the decode queue (503 PREVIEW_BUSY), shares one decode per original, and times out a slow decode", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  let started!: () => void;
  const begun = new Promise<void>((resolve) => (started = resolve));
  let finish!: (error: Error) => void;
  let calls = 0;
  setHeicDecoderForTests(async () => () => {
    calls++;
    started();
    return new Promise((_, reject) => (finish = reject));
  });
  setPreviewLimitsForTests({ maxWaiting: 0, decodeTimeoutMs: 300 });
  const first = preview("angle_1");
  await begun;
  // Another original while the only slot is busy and no one may wait: refused, retry later.
  const refused = await preview("angle_2");
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({
    details: { code: "PREVIEW_BUSY", retryAfterSeconds: PREVIEW_RETRY_AFTER_SECONDS },
  });
  // The same original joins the decode already running instead of queueing another.
  const joined = preview("angle_1");
  // The decode never finishes: both requests stop waiting at the timeout and are offered the original.
  expect((await first).status).toBe(415);
  expect((await joined).status).toBe(415);
  expect(calls).toBe(1);
  // The slot is held until the stuck work really ends, then freed for the next preview.
  expect((await preview("angle_2")).status).toBe(503);
  finish(new Error("stopped"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  setHeicDecoderForTests(null);
  setPreviewLimitsForTests(null);
  expect((await preview("angle_1")).status).toBe(200);
});

it("lets a bounded number of requests wait their turn", async () => {
  let finish!: () => void;
  const decoder = vi.fn(async () => {
    if (decoder.mock.calls.length === 1) await new Promise<void>((resolve) => (finish = resolve));
    return { width: 4, height: 4, data: new Uint8ClampedArray(64).fill(90) };
  });
  setHeicDecoderForTests(async () => decoder);
  setPreviewLimitsForTests({ maxWaiting: 1 });
  const first = preview("angle_1");
  await vi.waitFor(() => expect(decoder).toHaveBeenCalledTimes(1));
  const second = preview("angle_2"); // waits
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await preview("wide")).status).toBe(503); // AV1 HEIF also needs the slot; queue is full
  finish();
  expect((await first).status).toBe(200);
  expect((await second).status).toBe(200);
  expect(decoder).toHaveBeenCalledTimes(2);
});

it("never changes the stored originals, their hashes, formats or verdicts when previews are drawn", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const db = await getDb();
  const snapshot = async () => ({
    media: await db.query("SELECT kind, server_hash, expected_hash, object_key, original_format, receipt_id FROM media_evidence WHERE inspection_id=$1 ORDER BY kind", [inspectionId]),
    verification: await db.query("SELECT v.status, v.reason_codes FROM media_verification v JOIN media_evidence m ON m.id=v.media_id WHERE m.inspection_id=$1 ORDER BY m.kind", [inspectionId]),
    objects: await db.query("SELECT key, sha256, bytes, data FROM evidence_objects ORDER BY key"),
  });
  const before = await snapshot();
  for (const kind of kinds) await preview(kind);
  const after = await snapshot();
  expect(after).toEqual(before);
  // No preview was written anywhere (the object list is identical), and every stored object still
  // hashes to its record.
  expect((after.objects as { key: string }[]).filter((o) => o.key.includes("/original-"))).toHaveLength(kinds.length);
  expect((after.objects as { key: string }[]).some((o) => o.key.includes("preview"))).toBe(false);
  for (const row of after.objects as { sha256: string; data: Uint8Array }[]) expect(digest(Buffer.from(row.data))).toBe(row.sha256);
  for (const kind of kinds) {
    const media = (after.media as { kind: string; server_hash: string }[]).find((m) => m.kind === kind)!;
    expect(media.server_hash).toBe(digest(originals[kind]));
  }
});

it("refuses the original and the preview to another organization and to another worker", async () => {
  for (const actor of [otherAdmin, otherWorker])
    for (const query of ["", "?variant=preview", "?download=1"]) {
      const response = await get(actor, `${inspectionId}/media/angle_1${query}`);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
    }
  // The worker who took the photos may still see their own.
  expect((await get(worker, `${inspectionId}/media/wide?variant=preview`)).status).toBe(200);
  // Unknown variants are refused, not served as originals.
  expect((await get(admin, `${inspectionId}/media/wide?variant=thumbnail`)).status).toBe(422);
});
