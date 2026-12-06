import { createHash } from "node:crypto";
import { z } from "zod";
import type { Actor } from "@ibvs/domain";
import { getDb } from "./db";
import { ApiError, requireAdmin, type Assignment } from "./service";

// Administrator visit list, one page at a time (IBVS-006).
// GET /api/assignments?paged=true[&limit=1..500][&cursor=…][&status=…|open][&city=…][&worker=…][&q=…]
//   → { items: Assignment[], nextCursor: string | null, limit: number, total: number | null }
// Without paged=true, GET /api/assignments keeps returning the plain array (field app and offline sync).
// Order: due date, then newest first, then id, so ties never repeat or skip a row between pages.
export const ASSIGNMENT_PAGE_SIZE = 100;
export const ASSIGNMENT_PAGE_MAX = 500;
const OPEN_STATUSES = ["assigned", "resurvey_requested"] as const;
const STATUSES = ["assigned", "server_received", "pending_review", "baseline_verified", "approved", "ambiguous", "rejected", "resurvey_requested", "superseded"] as const;

export type AssignmentPage = { items: Assignment[]; nextCursor: string | null; limit: number; total: number | null };
export type AssignmentSummary = { total: number; open: number; cities: { city: string; total: number; open: number }[] };

const filterSchema = z.object({
  status: z.enum([...STATUSES, "open"]).nullable(),
  city: z.string().trim().min(1).max(200).nullable(),
  worker: z.string().trim().min(1).max(100).nullable(),
  // Same matching as the search box: Unicode-normalised, case-insensitive substring.
  q: z
    .string()
    .max(200)
    .transform((value) => value.normalize("NFKC").trim().toLowerCase() || null)
    .nullable(),
});
type Filters = z.infer<typeof filterSchema>;
const cursorSchema = z.object({
  v: z.literal(1),
  organizationId: z.string().min(1),
  filterHash: z.string().length(64),
  dueDate: z.iso.date(),
  createdAt: z.iso.datetime({ offset: true }),
  id: z.string().min(1).max(100),
});
type Cursor = z.infer<typeof cursorSchema>;

function parseFilters(params: URLSearchParams): Filters {
  const result = filterSchema.safeParse(Object.fromEntries(["status", "city", "worker", "q"].map((key) => [key, params.get(key) || null])));
  if (!result.success) throw new ApiError(422, "Invalid assignment filters");
  return result.data;
}
const hashFilters = (filters: Filters) => createHash("sha256").update(JSON.stringify(filters)).digest("hex");

function decodeCursor(encoded: string, actor: Actor, filterHash: string): Cursor {
  if (encoded.length > 1000 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new ApiError(422, "Invalid assignment cursor");
  let cursor: Cursor;
  try {
    cursor = cursorSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
  } catch {
    throw new ApiError(422, "Invalid assignment cursor");
  }
  // A cursor only continues the list it came from: same organization, same filters.
  if (cursor.organizationId !== actor.organizationId || cursor.filterHash !== filterHash)
    throw new ApiError(422, "Assignment cursor does not match organization or filters");
  return cursor;
}

// Filters shared by the page and its total. $1 is always the organization. Only the joins a filter needs are
// added, so an unfiltered page is read straight from the assignments index in list order.
function filterSql(filters: Filters, params: unknown[]) {
  const where = ["a.organization_id=$1"];
  const add = (value: unknown) => {
    params.push(value);
    return "$" + params.length;
  };
  if (filters.status === "open") where.push(`a.status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(",")})`);
  else if (filters.status) where.push(`a.status=${add(filters.status)}`);
  if (filters.city) where.push(`s.city=${add(filters.city)}`);
  if (filters.worker) where.push(`a.worker_id=${add(filters.worker)}`);
  if (filters.q)
    where.push(
      `strpos(lower(concat_ws(' ',f.code,s.city,s.zone,f.description,(SELECT t.name_ar FROM face_name_translations t WHERE t.face_id=f.id AND t.source_text=f.description),u.name)),${add(filters.q)})>0`,
    );
  let from = "FROM assignments a";
  if (filters.city || filters.q) from += " JOIN billboard_faces f ON f.id=a.face_id AND f.organization_id=a.organization_id JOIN billboard_structures s ON s.id=f.structure_id";
  if (filters.q) from += ` JOIN "user" u ON u.id=a.worker_id`;
  return { from, where: where.join(" AND ") };
}

// Every column the visit list shows, for a handful of already-chosen assignments (source is aliased a). Latest-row lookups are
// lateral joins evaluated only for the rows of the page, never for the whole organization.
export function enrichedSelect(source: string, extra = "") {
  return `SELECT f.id,f.code,f.orientation,f.description,tr.name_ar AS description_ar,dim.width_m::float8 AS width_m,dim.height_m::float8 AS height_m,addr.address AS worker_address,f.is_test,s.code structure_code,s.city,s.zone,c.latitude,c.longitude,c.uncertainty_m,c.original_latitude,c.original_longitude,c.original_uncertainty_m,r.gps_status,r.city_status,r.city_label,r.source_site_id,r.needs_review,r.open_issues,r.dimension_status,r.reference_latitude,r.reference_longitude,a.id assignment_id,a.parent_inspection_id,a.instructions,rc.state review_state,rd.reason review_reason,a.status,a.worker_id,a.due_date::text,a.version,u.name worker_name,ex.exception location_exception${extra}
FROM ${source}
JOIN billboard_faces f ON f.id=a.face_id JOIN billboard_structures s ON s.id=f.structure_id JOIN "user" u ON u.id=a.worker_id
LEFT JOIN effective_source_coordinates c ON c.face_id=f.id
LEFT JOIN location_import_records r ON r.face_id=f.id
LEFT JOIN face_name_translations tr ON tr.face_id=f.id AND tr.source_text=f.description
LEFT JOIN LATERAL (SELECT d.width_m,d.height_m FROM face_dimensions d WHERE d.face_id=f.id ORDER BY d.recorded_at DESC,d.id DESC LIMIT 1) dim ON true
LEFT JOIN LATERAL (SELECT wa.address FROM face_addresses wa WHERE wa.face_id=f.id ORDER BY wa.recorded_at DESC,wa.id DESC LIMIT 1) addr ON true
LEFT JOIN inspections i ON i.assignment_id=a.id
LEFT JOIN review_cases rc ON rc.inspection_id=i.id
LEFT JOIN LATERAL (SELECT d.reason FROM review_decisions d WHERE d.inspection_id=i.id ORDER BY d.version DESC LIMIT 1) rd ON true
LEFT JOIN LATERAL (SELECT jsonb_build_object('id',e.id,'reason',e.reason,'authorized_by',e.authorized_by,'expires_at',e.expires_at,'assignment_version',e.assignment_version) exception FROM location_exceptions e WHERE e.assignment_id=a.id AND e.organization_id=a.organization_id AND e.assignment_version=a.version AND e.expires_at>now() ORDER BY e.created_at DESC,e.id DESC LIMIT 1) ex ON true`;
}

function pageQuery(actor: Actor, filters: Filters, limit: number, cursor?: Cursor) {
  const params: unknown[] = [actor.organizationId];
  const { from, where } = filterSql(filters, params);
  let after = "";
  if (cursor) {
    params.push(cursor.dueDate, cursor.createdAt, cursor.id);
    const [d, c, i] = [params.length - 2, params.length - 1, params.length].map((n) => "$" + n);
    after = ` AND (a.due_date>${d}::date OR (a.due_date=${d}::date AND (a.created_at<${c}::timestamptz OR (a.created_at=${c}::timestamptz AND a.id>${i}))))`;
  }
  params.push(limit);
  const order = "a.due_date,a.created_at DESC,a.id";
  // The page is chosen from assignments (and only the joins its filters need); the expensive columns are
  // then looked up for those rows alone.
  const text = `WITH page AS MATERIALIZED (SELECT a.* ${from} WHERE ${where}${after} ORDER BY ${order} LIMIT $${params.length})
${enrichedSelect("page a", `,to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') cursor_created_at`)} ORDER BY ${order}`;
  return { text, params };
}

// For the benchmark: the SQL of a default first page.
export function explainSql() {
  return pageQuery({ id: "", organizationId: "bench-org", role: "admin", name: "", email: "" }, { status: null, city: null, worker: null, q: null }, ASSIGNMENT_PAGE_SIZE);
}

export async function assignmentPage(actor: Actor, params = new URLSearchParams()): Promise<AssignmentPage> {
  requireAdmin(actor);
  const limit = z.coerce.number().int().min(1).max(ASSIGNMENT_PAGE_MAX).safeParse(params.get("limit") || ASSIGNMENT_PAGE_SIZE);
  if (!limit.success) throw new ApiError(422, "Invalid assignment page size");
  const filters = parseFilters(params);
  const filterHash = hashFilters(filters);
  const encoded = params.get("cursor");
  const cursor = encoded ? decodeCursor(encoded, actor, filterHash) : undefined;
  const db = await getDb();
  const query = pageQuery(actor, filters, limit.data + 1, cursor);
  const rows = await db.query<Assignment & { cursor_created_at: string }>(query.text, query.params);
  const more = rows.length > limit.data;
  const page = rows.slice(0, limit.data);
  const last = page.at(-1);
  const nextCursor =
    more && last
      ? Buffer.from(
          JSON.stringify({ v: 1, organizationId: actor.organizationId, filterHash, dueDate: last.due_date, createdAt: last.cursor_created_at, id: last.assignment_id } satisfies Cursor),
        ).toString("base64url")
      : null;
  // The total for these filters is counted once, on the first page; later pages reuse it.
  let total: number | null = null;
  if (!cursor) {
    const countParams: unknown[] = [actor.organizationId];
    const count = filterSql(filters, countParams);
    total = (await db.query<{ n: number }>(`SELECT count(*)::int n ${count.from} WHERE ${count.where}`, countParams))[0].n;
  }
  const items: Assignment[] = page.map((row) => {
    const item: Partial<typeof row> = { ...row };
    delete item.cursor_created_at;
    return item as Assignment;
  });
  return { items, nextCursor, limit: limit.data, total };
}

// Counts for the navigation badge and the city filter, without loading any visit.
export async function assignmentSummary(actor: Actor): Promise<AssignmentSummary> {
  requireAdmin(actor);
  const cities = await (
    await getDb()
  ).query<{ city: string; total: number; open: number }>(
    `SELECT s.city,count(*)::int total,(count(*) FILTER (WHERE a.status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(",")})))::int open FROM assignments a JOIN billboard_faces f ON f.id=a.face_id AND f.organization_id=a.organization_id JOIN billboard_structures s ON s.id=f.structure_id WHERE a.organization_id=$1 GROUP BY s.city ORDER BY s.city`,
    [actor.organizationId],
  );
  return { total: cities.reduce((n, c) => n + c.total, 0), open: cities.reduce((n, c) => n + c.open, 0), cities };
}

// Ids of every visit in one city that nobody has started, for "Move city visits". Ids only, so a large city stays small.
export const OPEN_IDS_MAX = 50000;
export async function openAssignmentIds(actor: Actor, city: string | null): Promise<{ ids: string[]; truncated: boolean }> {
  requireAdmin(actor);
  const name = z.string().trim().min(1).max(200).safeParse(city);
  if (!name.success) throw new ApiError(422, "City required");
  const rows = await (
    await getDb()
  ).query<{ id: string }>(
    `SELECT a.id FROM assignments a JOIN billboard_faces f ON f.id=a.face_id AND f.organization_id=a.organization_id JOIN billboard_structures s ON s.id=f.structure_id WHERE a.organization_id=$1 AND s.city=$2 AND a.status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(",")}) ORDER BY a.due_date,a.created_at DESC,a.id LIMIT $3`,
    [actor.organizationId, name.data, OPEN_IDS_MAX + 1],
  );
  return { ids: rows.slice(0, OPEN_IDS_MAX).map((r) => r.id), truncated: rows.length > OPEN_IDS_MAX };
}
