// Historical low-resolution evidence report, second step. STRICTLY READ ONLY.
//
// scripts/report-low-resolution-evidence.sql lists photographs whose size is stored or known to be under
// 320 px. A gallery photo saved before BUG-01 (verifier gallery-exif-v1) has no stored size, so this script
// reads the stored original bytes and measures them with sharp, the same way the app does
// (EXIF/container orientation applied, shorter side compared with MIN_PHOTO_SHORT_EDGE).
//
// Guarantees:
//  - Refuses to run unless the owner passes --confirm-read-only.
//  - Opens no write path: one database connection that is read-only twice over (session default and
//    BEGIN READ ONLY), SELECT statements only, always ended with ROLLBACK. Evidence stores are only read
//    from (a GET / SELECT / file read); no put or delete is ever called.
//  - Prints no connection string, credential, object key, URL, GPS or image bytes. Rows carry ids, the photo
//    kind, measured size and the recommended action only.
//  - Reports NULL for any size that cannot be measured (missing, unreadable or corrupt object). Never a guess.
//
// Usage (owner, in their own shell with their own environment; see docs/ops/historical-evidence-report.md):
//   npx tsx scripts/report-low-resolution-evidence.ts --confirm-read-only [--format=json|csv]
// Environment: DATABASE_URL, plus the evidence store variables the app uses (IBVS_EVIDENCE_STORE and the
// IBVS_EVIDENCE_S3_* or IBVS_EVIDENCE_DIR values). Do not use db:/user:/org: scripts or with-app-env.mjs.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import sharp from "sharp";
import { MIN_PHOTO_SHORT_EDGE } from "../packages/domain/src/inspection";
import { createEvidenceStoreFromEnv } from "../apps/web/src/server/evidence-store";
import { databaseOptions } from "../apps/web/src/server/database-options";

export const CONFIRM_FLAG = "--confirm-read-only";

export type ReadOnlyQuery = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
export type ReadBytes = (objectKey: string) => Promise<Buffer>;

export type ByteReportRow = {
  inspection_id: string;
  assignment_id: string;
  photo_kind: string;
  photo_source: string;
  original_format: string | null;
  verifier_version: string | null;
  stored_width_px: number | null;
  stored_height_px: number | null;
  measured_width_px: number | null;
  measured_height_px: number | null;
  short_edge_px: number | null;
  measurement: "measured" | "unreadable_or_missing";
  bytes_match_server_hash: boolean | null;
  finding: "below_minimum" | "meets_minimum" | "unknown";
  review_state: string | null;
  inspection_status: string;
  approval_blocked: boolean | null;
  recommended_action: string;
};

// Every statement the script can send. SELECT only; the test asserts this list.
export const SELECT_CANDIDATES = `
SELECT m.id AS media_id, m.inspection_id, i.assignment_id, m.kind, m.source, m.original_format,
       m.object_key, m.server_hash, m.width, m.height, v.verifier_version,
       i.status AS inspection_status, rc.state AS review_state
FROM media_evidence m
JOIN inspections i ON i.id = m.inspection_id
LEFT JOIN media_verification v ON v.media_id = m.id
LEFT JOIN review_cases rc ON rc.inspection_id = m.inspection_id
WHERE m.receipt_id IS NOT NULL AND m.superseded_at IS NULL AND (m.width IS NULL OR m.height IS NULL)
ORDER BY i.created_at, m.inspection_id, m.kind`;

type Candidate = {
  media_id: string;
  inspection_id: string;
  assignment_id: string;
  kind: string;
  source: string;
  original_format: string | null;
  object_key: string | null;
  server_hash: string | null;
  width: number | null;
  height: number | null;
  verifier_version: string | null;
  inspection_status: string;
  review_state: string | null;
};

async function measure(bytes: Buffer): Promise<{ width: number; height: number } | null> {
  try {
    const metadata = await sharp(bytes, { limitInputPixels: false, failOn: "none" }).metadata();
    const width = metadata.autoOrient?.width ?? metadata.width;
    const height = metadata.autoOrient?.height ?? metadata.height;
    return width && height ? { width, height } : null;
  } catch {
    return null;
  }
}

function action(c: Candidate, finding: ByteReportRow["finding"]) {
  if (c.inspection_status !== "server_received")
    return finding === "below_minimum"
      ? "none_yet: visit not submitted; the worker must replace the photo before submitting"
      : "none_yet: visit not submitted";
  if (finding === "below_minimum") {
    if (c.review_state === "approved") return "URGENT: visit was approved with an under-minimum photo; supervisor to review and request a resurvey";
    if (c.review_state === "rejected" || c.review_state === "resurvey_requested") return "none: already returned; confirm the resurvey photo meets 320 px";
    return "request_resurvey: photo is under 320 px and cannot pass review";
  }
  if (finding === "meets_minimum") return "none: meets the 320 px minimum";
  return "investigate: original missing, unreadable or corrupt; the review-time analysis blocks approval for this";
}

/** Measures every received photo that has no stored size. Reads only. */
export async function measureStoredOriginals(query: ReadOnlyQuery, read: ReadBytes): Promise<ByteReportRow[]> {
  const candidates = await query<Candidate>(SELECT_CANDIDATES);
  const rows: ByteReportRow[] = [];
  for (const c of candidates) {
    let size: { width: number; height: number } | null = null;
    let match: boolean | null = null;
    if (c.object_key) {
      try {
        const bytes = await read(c.object_key);
        match = c.server_hash ? createHash("sha256").update(bytes).digest("hex") === c.server_hash : null;
        size = await measure(bytes);
      } catch {
        size = null;
      }
    }
    const short = size ? Math.min(size.width, size.height) : null;
    const finding: ByteReportRow["finding"] = short === null ? "unknown" : short < MIN_PHOTO_SHORT_EDGE ? "below_minimum" : "meets_minimum";
    const heic = c.original_format === "heic" || c.original_format === "heif";
    rows.push({
      inspection_id: c.inspection_id,
      assignment_id: c.assignment_id,
      photo_kind: c.kind,
      photo_source: c.source,
      original_format: c.original_format,
      verifier_version: c.verifier_version,
      stored_width_px: c.width,
      stored_height_px: c.height,
      measured_width_px: size?.width ?? null,
      measured_height_px: size?.height ?? null,
      short_edge_px: short,
      measurement: size ? "measured" : "unreadable_or_missing",
      bytes_match_server_hash: match,
      finding,
      review_state: c.review_state,
      inspection_status: c.inspection_status,
      // Review-time analysis skips HEIC (never blocks); for JPEG an under-minimum or unreadable file blocks.
      approval_blocked: finding === "meets_minimum" ? false : heic && finding === "below_minimum" ? false : finding === "unknown" && heic ? null : true,
      recommended_action: action(c, finding),
    });
  }
  return rows.filter((r) => r.finding !== "meets_minimum");
}

const COLUMNS: (keyof ByteReportRow)[] = [
  "inspection_id", "assignment_id", "photo_kind", "photo_source", "original_format", "verifier_version",
  "stored_width_px", "stored_height_px", "measured_width_px", "measured_height_px", "short_edge_px",
  "measurement", "bytes_match_server_hash", "finding", "review_state", "inspection_status", "approval_blocked", "recommended_action",
];
export function toCsv(rows: ByteReportRow[]) {
  const cell = (v: unknown) => (v === null || v === undefined ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => cell(r[c])).join(","))].join("\n");
}

type Deps = { write: (text: string) => void; error: (text: string) => void };

/** Returns the process exit code. Nothing is read or connected before the flag check passes. */
export async function run(argv: string[], env: Record<string, string | undefined>, deps: Deps = { write: (t) => process.stdout.write(t), error: (t) => process.stderr.write(t) }) {
  if (!argv.includes(CONFIRM_FLAG)) {
    deps.error(`Refusing to run without ${CONFIRM_FLAG}. This script only reads, but it opens the evidence database and store, so the owner must ask for it explicitly. See docs/ops/historical-evidence-report.md.\n`);
    return 2;
  }
  if (!env.DATABASE_URL) {
    deps.error("DATABASE_URL is not set in this shell. Nothing was read.\n");
    return 2;
  }
  const format = argv.find((a) => a.startsWith("--format="))?.slice(9) ?? "json";
  if (format !== "json" && format !== "csv") {
    deps.error("--format must be json or csv.\n");
    return 2;
  }
  const options = databaseOptions({ DATABASE_URL: env.DATABASE_URL, DATABASE_POOL_MAX: 1, DATABASE_SCHEMA: env.DATABASE_SCHEMA ?? "public" } as Parameters<typeof databaseOptions>[0]);
  const pool = new Pool({ ...options, max: 1, options: `${options.options ?? ""} -c default_transaction_read_only=on` });
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const query: ReadOnlyQuery = async (sql, params = []) => (await client.query(sql, params)).rows as never;
    const store = createEvidenceStoreFromEnv(env as NodeJS.ProcessEnv);
    const readOnlyDb = { query, transaction: async () => { throw new Error("Not available in the read-only report"); } };
    const rows = await measureStoredOriginals(query, (key) => store.get(key, readOnlyDb));
    deps.write((format === "csv" ? toCsv(rows) : JSON.stringify(rows, null, 2)) + "\n");
    return 0;
  } catch (error) {
    // Never echo the message: driver errors can contain the connection string.
    deps.error(`The report failed (${(error as { code?: string }).code ?? (error as Error).name}). Nothing was changed.\n`);
    return 1;
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2), process.env);
}
