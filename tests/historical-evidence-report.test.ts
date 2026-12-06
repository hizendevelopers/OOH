// Historical low-resolution evidence report (scripts/report-low-resolution-evidence.sql and .ts).
// Synthetic data on a local PGlite database only: this proves the METHOD, not any real production data.
// It shows the report finds under-320 px photographs, says "unknown" where the size is not stored, and changes nothing.
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { PGlite } from "@electric-sql/pglite";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb } from "../apps/web/src/server/db";
import { importCsv, assign, assignments, inventory } from "../apps/web/src/server/service";
import { putPrivate, readPrivate } from "../apps/web/src/server/evidence-storage";
import { MIN_PHOTO_SHORT_EDGE } from "../packages/domain/src/inspection";
import type { Actor } from "../packages/domain/src";
import { CONFIRM_FLAG, SELECT_CANDIDATES, measureStoredOriginals, run, toCsv } from "../scripts/report-low-resolution-evidence";

const admin: Actor = { id: "admin", organizationId: "org", role: "admin", name: "Admin", email: "admin@test.invalid" };
const worker: Actor = { ...admin, id: "worker", role: "worker", name: "Worker" };
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const jpeg = (w: number, h: number, shade: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: shade, g: 90, b: 160 } } }).jpeg().toBuffer();

type Row = Record<string, unknown>;
let pg: PGlite;
let evidenceDir = "";
const ids: Record<string, string> = {};
const assignmentIds: Record<string, string> = {};

async function sqlReport(): Promise<{ detail: Row[]; totals: Row }> {
  const text = await readFile(new URL("../scripts/report-low-resolution-evidence.sql", import.meta.url), "utf8");
  const results = await pg.exec(text);
  // BEGIN READ ONLY, detail SELECT, totals SELECT, ROLLBACK.
  const selects = results.filter((r) => r.fields.length > 0);
  return { detail: selects[0].rows as Row[], totals: selects[1].rows[0] as Row };
}

async function addInspection(
  key: string,
  index: number,
  status: "server_received" | "uploading",
  state: string | null,
  photos: { kind: string; bytes: Buffer; source: "camera" | "gallery"; format: string | null; width?: number; height?: number; verifier?: string; verdict?: string; reasons?: object[]; analysisFacts?: boolean }[],
) {
  const db = await getDb();
  const inspectionId = randomUUID();
  ids[key] = inspectionId;
  const [task] = await db.query<{ id: string; face_id: string }>("SELECT id, face_id FROM assignments ORDER BY created_at, id OFFSET $1 LIMIT 1", [index]);
  assignmentIds[key] = task.id;
  await db.query(
    "INSERT INTO inspections(id,organization_id,assignment_id,face_id,worker_id,operation_id,payload_hash,metadata,status,receipt_id,received_at) VALUES($1,'org',$2,$3,'worker',$4,'h','{}'::jsonb,$5,$6,$7)",
    [inspectionId, task.id, task.face_id, randomUUID(), status, status === "server_received" ? randomUUID() : null, status === "server_received" ? new Date().toISOString() : null],
  );
  if (status === "server_received") await db.query("INSERT INTO review_cases(inspection_id,organization_id,state) VALUES($1,'org',$2)", [inspectionId, state ?? "pending"]);
  for (const p of photos) {
    const hash = digest(p.bytes);
    const objectKey = `${inspectionId}/${p.kind}/original-${hash}`;
    await putPrivate(objectKey, p.bytes);
    const mediaId = randomUUID();
    await db.query(
      "INSERT INTO media_evidence(id,inspection_id,kind,expected_bytes,expected_hash,server_hash,object_key,width,height,receipt_id,received_at,source,original_format) VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,now(),$10,$11)",
      [mediaId, inspectionId, p.kind, p.bytes.length, hash, objectKey, p.width ?? null, p.height ?? null, randomUUID(), p.source, p.format],
    );
    if (p.verifier)
      await db.query(
        "INSERT INTO media_verification(id,media_id,organization_id,verifier_version,status,reason_codes,uploaded_at) VALUES($1,$2,'org',$3,$4,$5,now())",
        [randomUUID(), mediaId, p.verifier, p.verdict ?? "approved", JSON.stringify(p.reasons ?? [])],
      );
    if (p.analysisFacts) {
      const meta = await sharp(p.bytes).metadata();
      await db.query("INSERT INTO media_analysis(media_id,algorithm,verified_hash,phash,facts) VALUES($1,'jpeg-dct64-v1',$2,'0000000000000000',$3)", [
        mediaId,
        hash,
        JSON.stringify({ width: meta.width, height: meta.height }),
      ]);
    }
  }
}

// Whole-database fingerprint: row count and an order-independent checksum of every row of every table,
// plus the evidence files (name, size, content hash).
async function fingerprint() {
  const db = await getDb();
  const tables = await db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name");
  const out: Record<string, string> = {};
  for (const { table_name } of tables) {
    const [r] = await db.query<{ n: string; sum: string }>(
      `SELECT count(*)::text n, coalesce(md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))),'') sum FROM "${table_name}" t`,
    );
    out[table_name] = `${r.n}:${r.sum}`;
  }
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.push(`${path.relative(evidenceDir, full)}:${(await stat(full)).size}:${digest(await readFile(full))}`);
    }
  };
  await walk(evidenceDir);
  out["__evidence_files__"] = `${files.length}:${digest(Buffer.from(files.sort().join("\n")))}`;
  return out;
}

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("hist-report-db-");
  evidenceDir = await testDirectory("hist-report-files-");
  process.env.IBVS_EVIDENCE_DIR = evidenceDir;
  delete process.env.IBVS_EVIDENCE_STORE;
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  await migrate();
  const db = await getDb();
  pg = (globalThis as unknown as { ibvsPglite: PGlite }).ibvsPglite;
  await db.query("INSERT INTO organizations(id,name) VALUES('org','Test')");
  for (const user of [admin, worker]) {
    await db.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [user.id, user.name, user.id + "@test.invalid"]);
    await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES($1,$2,$3)", ["org", user.id, user.role]);
  }
  await db.query("INSERT INTO worker_profiles(user_id,organization_id) VALUES($1,$2)", [worker.id, "org"]);
  await importCsv(
    admin,
    ["code,structure_code,city,latitude,longitude", ...[1, 2, 3, 4, 5, 6, 7].map((n) => `HIS-00${n},HSTR-00${n},Baghdad,${33 + n / 20},44`)].join("\n"),
    "hist.csv",
  );
  for (const face of await inventory(admin)) await assign(admin, { faceIds: [face.id], workerId: worker.id, dueDate: "2099-12-31" });
  await assignments(worker);

  const ok = async (n: number) => jpeg(640 + n, 480, 100 + n);
  const heic = await readFile(new URL("./fixtures/synthetic-hevc-128x96.heic", import.meta.url));
  // A: BUG-01-era gallery photo (verifier gallery-exif-v1): front 300x400 stored with NO dimensions. Still pending review.
  await addInspection("A", 0, "server_received", "pending", [
    { kind: "front", bytes: await jpeg(300, 400, 10), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1" },
    { kind: "wide", bytes: await ok(1), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1", analysisFacts: true },
    { kind: "angle_1", bytes: await ok(2), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1", analysisFacts: true },
  ]);
  // B: same, but a stored assessment already recorded the integrity_failure that blocks approval.
  await addInspection("B", 1, "server_received", "pending", [
    { kind: "front", bytes: await jpeg(1000, 250, 20), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1" },
    { kind: "wide", bytes: await ok(3), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1", analysisFacts: true },
    { kind: "angle_1", bytes: await ok(4), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1", analysisFacts: true },
  ]);
  await db.query("INSERT INTO verification_runs(id,organization_id,inspection_id,rule_version,assessment_hash,report) VALUES($1,'org',$2,'test','x',$3)", [
    randomUUID(),
    ids.B,
    JSON.stringify({ signals: [{ code: "integrity_failure", blocksApproval: true, evidence: { kind: "front", reason: "missing_or_invalid_private_JPEG" } }] }),
  ]);
  // C: gallery-exif-v2 rejected a 319x1000 photo; the visit was never submitted (worker can replace it).
  await addInspection("C", 2, "uploading", null, [
    { kind: "front", bytes: await jpeg(319, 1000, 30), source: "gallery", format: "jpeg", verifier: "gallery-exif-v2", verdict: "rejected", reasons: [{ code: "resolution_too_low:319x1000", severity: "reject" }] },
  ]);
  // D: a legacy camera row with stored dimensions 200x300 on an approved visit (synthetic worst case).
  await addInspection("D", 3, "server_received", "approved", [
    { kind: "front", bytes: await jpeg(200, 300, 40), source: "camera", format: null, width: 200, height: 300 },
    { kind: "wide", bytes: await jpeg(800, 600, 41), source: "camera", format: null, width: 800, height: 600 },
    { kind: "angle_1", bytes: await jpeg(800, 600, 42), source: "camera", format: null, width: 800, height: 600 },
  ]);
  // E: clean visit, exactly 320 px on the short side is acceptable.
  await addInspection("E", 4, "server_received", "pending", [
    { kind: "front", bytes: await jpeg(320, 480, 50), source: "camera", format: null, width: 320, height: 480 },
    { kind: "wide", bytes: await ok(5), source: "gallery", format: "jpeg", verifier: "gallery-exif-v2", analysisFacts: true },
    { kind: "angle_1", bytes: await ok(6), source: "gallery", format: "jpeg", verifier: "gallery-exif-v2", analysisFacts: true },
  ]);
  // F: HEIC original 128x96 saved by v1 with no stored size.
  await addInspection("F", 5, "server_received", "pending", [
    { kind: "front", bytes: heic, source: "gallery", format: "heic", verifier: "gallery-exif-v1" },
    { kind: "wide", bytes: await ok(7), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1", analysisFacts: true },
    { kind: "angle_1", bytes: await ok(8), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1", analysisFacts: true },
  ]);
  // G: 319 px under-minimum photo on a visit already sent back for a resurvey; its replacement is current and fine.
  await addInspection("G", 6, "server_received", "resurvey_requested", [
    { kind: "front", bytes: await jpeg(319, 700, 60), source: "gallery", format: "jpeg", verifier: "gallery-exif-v1" },
  ]);
}, 120000);

afterAll(async () => {
  await closeDb();
});

const by = (rows: Row[], key: string, kind: string) => rows.find((r) => r.inspection_id === ids[key] && (r.photo_kind ?? r.kind) === kind);

describe("SQL report", () => {
  it("is SELECT-only and wrapped in BEGIN READ ONLY ... ROLLBACK", async () => {
    const text = await readFile(new URL("../scripts/report-low-resolution-evidence.sql", import.meta.url), "utf8");
    const code = text.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    const statements = code.split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements[0]).toBe("BEGIN READ ONLY");
    expect(statements.at(-1)).toBe("ROLLBACK");
    for (const s of statements.slice(1, -1)) expect(s).toMatch(/^(WITH|SELECT)\b/);
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|COMMIT|SET)\b/i);
  });

  it("finds under-320 photographs, reports unknown sizes as NULL, and changes nothing", async () => {
    const before = await fingerprint();
    const { detail, totals } = await sqlReport();
    const after = await fingerprint();
    expect(after).toEqual(before);

    // A: v1 gallery photo, size not stored: NULL dimensions, "unknown", not claimed to be blocked.
    expect(by(detail, "A", "front")).toMatchObject({
      assignment_id: assignmentIds.A, photo_source: "gallery", verifier_version: "gallery-exif-v1",
      width_px: null, height_px: null, short_edge_px: null, dimension_source: null,
      finding: "unknown_not_stored", review_state: "pending", approval_blocked: null, analysis_integrity_failure: false,
    });
    expect(String(by(detail, "A", "front")!.recommended_action)).toMatch(/^measure_original_bytes/);
    // B: a stored assessment shows the blocking integrity_failure for that photo.
    expect(by(detail, "B", "front")).toMatchObject({ finding: "unknown_not_stored", approval_blocked: true, analysis_integrity_failure: true, width_px: null });
    expect(String(by(detail, "B", "front")!.recommended_action)).toMatch(/^measure_original_bytes_then_request_resurvey/);
    // C: dimensions recovered from the v2 rejection reason; not submitted yet.
    expect(by(detail, "C", "front")).toMatchObject({ width_px: 319, height_px: 1000, short_edge_px: 319, dimension_source: "media_verification_reason", finding: "below_minimum", inspection_status: "uploading", approval_blocked: true });
    expect(String(by(detail, "C", "front")!.recommended_action)).toMatch(/^none_yet/);
    // D: stored dimensions, approved visit: urgent.
    expect(by(detail, "D", "front")).toMatchObject({ width_px: 200, height_px: 300, dimension_source: "media_evidence", finding: "below_minimum", review_state: "approved", approval_blocked: true });
    expect(String(by(detail, "D", "front")!.recommended_action)).toMatch(/^URGENT/);
    // F: HEIC is skipped by the review analysis, so not blocked by it; its size is not stored either.
    expect(by(detail, "F", "front")).toMatchObject({ original_format: "heic", finding: "unknown_not_stored", width_px: null });
    // G: sent back already.
    expect(by(detail, "G", "front")).toMatchObject({ finding: "unknown_not_stored", review_state: "resurvey_requested" });
    // Nothing from the clean visit, nor any photo whose size is known and >= 320.
    expect(detail.some((r) => r.inspection_id === ids.E)).toBe(false);
    expect(detail.filter((r) => r.finding === "meets_minimum")).toHaveLength(0);
    // Analysed photos (size in media_analysis) are not reported as unknown.
    expect(by(detail, "A", "wide")).toBeUndefined();
    expect(detail).toHaveLength(6);
    expect(detail[0]).toHaveProperty("recommended_action");
    expect(Number(totals.received_current_photos)).toBe(17);
    expect(Number(totals.gallery_photos_verifier_v1)).toBe(10);
    expect(Number(totals.known_below_minimum_in_media_evidence)).toBe(1);
  });

  it("refuses to write inside the report's read-only transaction", async () => {
    const before = await fingerprint();
    await pg.exec("BEGIN READ ONLY");
    await expect(pg.exec("UPDATE media_analysis SET phash='f'")).rejects.toThrow(/read-only/i);
    await pg.exec("ROLLBACK");
    expect(await fingerprint()).toEqual(before);
  });
});

describe("byte-measuring script", () => {
  it("refuses to run without the explicit flag and touches nothing", async () => {
    let wrote = "";
    let err = "";
    const code = await run([], { DATABASE_URL: "postgres://user:SECRETPW@example.invalid/db" }, { write: (t) => (wrote += t), error: (t) => (err += t) });
    expect(code).toBe(2);
    expect(wrote).toBe("");
    expect(err).toContain(CONFIRM_FLAG);
    expect(err).not.toContain("SECRETPW");
    // With the flag but no database configured it also stops before connecting anywhere.
    err = "";
    expect(await run([CONFIRM_FLAG], {}, { write: (t) => (wrote += t), error: (t) => (err += t) })).toBe(2);
    expect(wrote).toBe("");
  });

  it("measures stored originals with sharp, sends only SELECTs, and changes nothing", async () => {
    const db = await getDb();
    const statements: string[] = [];
    const query = async <T,>(sql: string, params?: unknown[]) => {
      statements.push(sql);
      return db.query<T>(sql, params);
    };
    const before = await fingerprint();
    const rows = await measureStoredOriginals(query, (key) => readPrivate(key));
    expect(await fingerprint()).toEqual(before);
    expect(statements.length).toBeGreaterThan(0);
    for (const s of statements) expect(s.trim()).toMatch(/^SELECT\b/);
    expect(SELECT_CANDIDATES).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);

    const row = (key: string, kind: string) => rows.find((r) => r.inspection_id === ids[key] && r.photo_kind === kind)!;
    expect(row("A", "front")).toMatchObject({ measured_width_px: 300, measured_height_px: 400, short_edge_px: 300, finding: "below_minimum", approval_blocked: true, bytes_match_server_hash: true, verifier_version: "gallery-exif-v1" });
    expect(row("B", "front")).toMatchObject({ measured_width_px: 1000, measured_height_px: 250, finding: "below_minimum" });
    expect(row("C", "front")).toMatchObject({ short_edge_px: 319, finding: "below_minimum", recommended_action: expect.stringMatching(/^none_yet/) });
    expect(row("F", "front")).toMatchObject({ original_format: "heic", measured_width_px: 128, measured_height_px: 96, finding: "below_minimum", approval_blocked: false });
    expect(row("G", "front")).toMatchObject({ short_edge_px: 319, review_state: "resurvey_requested" });
    // Photos at or above the minimum are not reported; stored-dimension camera photos are the SQL step's job.
    expect(rows.every((r) => r.short_edge_px === null || r.short_edge_px < MIN_PHOTO_SHORT_EDGE)).toBe(true);
    expect(rows.some((r) => r.inspection_id === ids.E)).toBe(false);
    expect(rows.some((r) => r.inspection_id === ids.D)).toBe(false);
    // Output carries no object keys, hashes or paths.
    expect(JSON.stringify(rows)).not.toMatch(/original-[a-f0-9]{64}/);
    expect(toCsv(rows).split("\n")[0]).toContain("recommended_action");
  });

  it("reports NULL, never a guess, when the original cannot be read or measured", async () => {
    const db = await getDb();
    const rows = await measureStoredOriginals(
      (sql, params) => db.query(sql, params),
      async (key) => {
        if (key.startsWith(ids.A)) throw new Error("missing");
        if (key.startsWith(ids.B)) return Buffer.from("not an image");
        return readPrivate(key);
      },
    );
    const a = rows.find((r) => r.inspection_id === ids.A && r.photo_kind === "front")!;
    const b = rows.find((r) => r.inspection_id === ids.B && r.photo_kind === "front")!;
    for (const r of [a, b]) expect(r).toMatchObject({ measured_width_px: null, measured_height_px: null, short_edge_px: null, measurement: "unreadable_or_missing", finding: "unknown" });
    expect(a.bytes_match_server_hash).toBeNull();
  });
});
