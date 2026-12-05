import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Actor } from "../packages/domain/src";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb } from "../apps/web/src/server/db";
import { assignments, type Assignment } from "../apps/web/src/server/service";
import { assignmentPage, assignmentSummary, openAssignmentIds, type AssignmentPage } from "../apps/web/src/server/assignment-list";
import { authorizeLocationException } from "../apps/web/src/server/location-exceptions";
import type { ServerActor } from "../apps/web/src/server/mfa-gate";
import { seedAssignments, seedOrganization } from "./helpers/seed-assignments";

// The session is replaced by a test double for the route checks. Everything after it is real.
const session = vi.hoisted(() => ({ actor: undefined as ServerActor | undefined }));
vi.mock("@/server/access", () => ({ currentActor: async () => session.actor!, signInRequired: () => true }));
const { GET } = await import("../apps/web/src/app/api/[...path]/route");

const admin: Actor = { id: "pa-admin", organizationId: "pa-org", role: "admin", name: "Admin", email: "pa-admin@seed.invalid" };
const workerIds = ["pa-worker-1", "pa-worker-2", "pa-worker-3"];
const worker: Actor = { ...admin, id: workerIds[0], role: "worker" };
const foreignAdmin: Actor = { id: "pb-admin", organizationId: "pb-org", role: "admin", name: "Other", email: "pb-admin@seed.invalid" };
const fresh = { enrolled: true, verifiedAt: Date.now() - 3600000, sessionCreatedAt: Date.now() - 60000 };
const OPEN = ["assigned", "resurvey_requested"];

const page = (actor: Actor, params: Record<string, string> = {}) => assignmentPage(actor, new URLSearchParams(params));
async function walk(actor: Actor, params: Record<string, string>) {
  const items: Assignment[] = [];
  const pages: AssignmentPage[] = [];
  let cursor: string | null = null;
  do {
    const result: AssignmentPage = await page(actor, cursor ? { ...params, cursor } : params);
    pages.push(result);
    items.push(...result.items);
    cursor = result.nextCursor;
  } while (cursor && pages.length < 1000);
  return { items, pages };
}
const count = async (sql: string, params: unknown[]) => (await (await getDb()).query<{ n: number }>(sql, params))[0].n;
const cityCount = (city: string, open = false) =>
  count(
    `SELECT count(*)::int n FROM assignments a JOIN billboard_faces f ON f.id=a.face_id JOIN billboard_structures s ON s.id=f.structure_id WHERE a.organization_id=$1 AND s.city=$2${open ? " AND a.status IN ('assigned','resurvey_requested')" : ""}`,
    [admin.organizationId, city],
  );

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("assignment-pagination-");
  await migrate();
  const db = await getDb();
  await seedOrganization(db, admin.organizationId, admin.id, workerIds);
  await seedOrganization(db, foreignAdmin.organizationId, foreignAdmin.id, ["pb-worker-1"]);
  // Two separate batches: each batch shares one created_at and due dates repeat, so the sort has many ties.
  await seedAssignments(db, { org: admin.organizationId, adminId: admin.id, workerIds, count: 437, prefix: "pa", withReviews: true });
  await seedAssignments(db, { org: admin.organizationId, adminId: admin.id, workerIds, count: 63, prefix: "pc", withReviews: true });
  await seedAssignments(db, { org: foreignAdmin.organizationId, adminId: foreignAdmin.id, workerIds: ["pb-worker-1"], count: 50, prefix: "pb" });
});
afterAll(closeDb);
beforeEach(() => {
  session.actor = undefined;
});

it("walks every visit exactly once, in list order, across pages with tied due dates and creation times", async () => {
  const { items, pages } = await walk(admin, { limit: "37" });
  expect(items).toHaveLength(500);
  expect(new Set(items.map((t) => t.assignment_id)).size).toBe(500);
  expect(pages[0].total).toBe(500);
  expect(pages.slice(1).every((p) => p.total === null)).toBe(true);
  expect(pages.at(-1)!.nextCursor).toBeNull();
  expect(pages.slice(0, -1).every((p) => p.items.length === 37)).toBe(true);
  // The order is due date, newest first, then id: the same rows in the same order as one big query.
  const expected = await (
    await getDb()
  ).query<{ id: string }>("SELECT id FROM assignments WHERE organization_id=$1 ORDER BY due_date,created_at DESC,id", [admin.organizationId]);
  expect(items.map((t) => t.assignment_id)).toEqual(expected.map((r) => r.id));
  // Default and maximum page sizes.
  expect((await page(admin)).items).toHaveLength(100);
  expect((await page(admin, { limit: "500" })).items).toHaveLength(500);
  expect((await page(admin, { limit: "500" })).nextCursor).toBeNull();
});

it("returns the same visit fields as the full list, review and location exception included", async () => {
  const legacy = await assignments(admin);
  const target = legacy.find((t) => t.status === "assigned")!;
  await authorizeLocationException(admin, { assignmentId: target.assignment_id, assignmentVersion: target.version, reason: "Approved exception because GPS reception is obstructed" });
  const full = new Map((await assignments(admin)).map((t) => [t.assignment_id, t]));
  const { items } = await walk(admin, { limit: "500" });
  expect(items).toHaveLength(full.size);
  for (const item of items) expect(item).toEqual(full.get(item.assignment_id));
  // The fields that came from lateral lookups really are populated somewhere in the data.
  expect(items.find((t) => t.assignment_id === target.assignment_id)!.location_exception).toMatchObject({ assignment_version: target.version });
  expect(items.some((t) => t.review_state === "pending")).toBe(true);
  expect(items.some((t) => t.review_reason === "Checked against reference photos")).toBe(true);
  expect(items.some((t) => t.width_m === 12 && t.height_m === 4)).toBe(true);
  expect(items.some((t) => t.description_ar?.startsWith("لوحة"))).toBe(true);
  expect(items.some((t) => t.worker_address?.startsWith("Street"))).toBe(true);
});

it("filters by status, open, city, worker and search, on every page", async () => {
  const open = await walk(admin, { status: "open", limit: "60" });
  expect(open.items.every((t) => OPEN.includes(t.status))).toBe(true);
  const openTotal = await count("SELECT count(*)::int n FROM assignments WHERE organization_id=$1 AND status IN ('assigned','resurvey_requested')", [admin.organizationId]);
  expect(open.items).toHaveLength(openTotal);
  expect(open.pages[0].total).toBe(openTotal);

  const rejected = await walk(admin, { status: "rejected", limit: "10" });
  expect(rejected.items.length).toBeGreaterThan(0);
  expect(rejected.items.every((t) => t.status === "rejected")).toBe(true);

  const basra = await walk(admin, { city: "Basra", limit: "7" });
  expect(basra.items.every((t) => t.city === "Basra")).toBe(true);
  expect(basra.items).toHaveLength(await cityCount("Basra"));
  const basraOpen = await walk(admin, { city: "Basra", status: "open", limit: "7" });
  expect(basraOpen.items).toHaveLength(await cityCount("Basra", true));

  const mine = await walk(admin, { worker: workerIds[1], limit: "50" });
  expect(mine.items.every((t) => t.worker_id === workerIds[1])).toBe(true);
  expect(mine.items).toHaveLength(await count("SELECT count(*)::int n FROM assignments WHERE organization_id=$1 AND worker_id=$2", [admin.organizationId, workerIds[1]]));

  // Search covers code (case-insensitive), the Arabic name and the worker name, like the search box.
  expect((await page(admin, { q: "pa-f-000077" })).items.map((t) => t.code)).toEqual(["PA-F-000077"]);
  expect((await page(admin, { q: "رقم 77" })).items.map((t) => t.code)).toEqual(["PA-F-000077"]);
  const byWorker = await walk(admin, { q: "NAME PA-WORKER-2", limit: "40" });
  expect(byWorker.items.length).toBeGreaterThan(0);
  expect(byWorker.items.every((t) => t.worker_id === "pa-worker-2")).toBe(true);
  // Wildcards are taken literally.
  expect((await page(admin, { q: "%" })).items).toHaveLength(0);
  expect((await page(admin, { q: "   " })).total).toBe(500);
});

it("rejects tampered, foreign and mismatched cursors and invalid parameters", async () => {
  const first = await page(admin, { limit: "10", city: "Basra" });
  const cursor = first.nextCursor!;
  expect(cursor).toBeTruthy();
  const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  const forge = (change: object) => Buffer.from(JSON.stringify({ ...decoded, ...change })).toString("base64url");
  for (const bad of ["not a cursor", "x".repeat(1001), "eyJ2IjoxfQ", forge({ v: 2 }), forge({ dueDate: "yesterday" }), forge({ createdAt: "2026-01-01" }), forge({ id: 7 })])
    await expect(page(admin, { limit: "10", city: "Basra", cursor: bad })).rejects.toMatchObject({ status: 422 });
  // A cursor only continues the list it came from.
  await expect(page(admin, { limit: "10", cursor })).rejects.toMatchObject({ status: 422 });
  await expect(page(admin, { limit: "10", city: "Erbil", cursor })).rejects.toMatchObject({ status: 422 });
  await expect(page(foreignAdmin, { limit: "10", city: "Basra", cursor })).rejects.toMatchObject({ status: 422 });
  // Re-labelling the cursor with the other organization only moves the position: rows still come from the caller's organization.
  const relabelled = await page(foreignAdmin, { limit: "10", city: "Basra", cursor: forge({ organizationId: foreignAdmin.organizationId }) });
  expect(relabelled.items.every((t) => t.code.startsWith("PB-"))).toBe(true);
  // The page size is changed freely; the cursor still continues the same list.
  expect((await page(admin, { limit: "20", city: "Basra", cursor })).items[0].assignment_id).not.toBe(first.items[0].assignment_id);
  const invalid: Record<string, string>[] = [{ limit: "0" }, { limit: "501" }, { limit: "ten" }, { status: "done" }, { city: "x".repeat(201) }, { q: "x".repeat(201) }];
  for (const params of invalid)
    await expect(page(admin, params)).rejects.toMatchObject({ status: 422 });
});

it("keeps each organization's visits, counts and ids to itself, and refuses workers", async () => {
  const foreign = await walk(foreignAdmin, { limit: "500" });
  expect(foreign.items).toHaveLength(50);
  expect(foreign.items.every((t) => t.code.startsWith("PB-"))).toBe(true);
  expect((await assignmentSummary(foreignAdmin)).total).toBe(50);
  expect((await page(foreignAdmin, { q: "pa-f" })).items).toHaveLength(0);
  expect((await page(foreignAdmin, { worker: workerIds[0] })).items).toHaveLength(0);
  const foreignIds = new Set(foreign.items.map((t) => t.assignment_id));
  const foreignOpen = await openAssignmentIds(foreignAdmin, "Basra");
  expect(foreignOpen.ids.length).toBeGreaterThan(0);
  expect(foreignOpen.ids.every((id) => foreignIds.has(id))).toBe(true);
  await expect(page(worker)).rejects.toMatchObject({ status: 403 });
  await expect(assignmentSummary(worker)).rejects.toMatchObject({ status: 403 });
  await expect(openAssignmentIds(worker, "Basra")).rejects.toMatchObject({ status: 403 });
});

it("counts open visits and visits per city without loading the list", async () => {
  const summary = await assignmentSummary(admin);
  const all = await assignments(admin);
  expect(summary.total).toBe(all.length);
  expect(summary.open).toBe(all.filter((t) => OPEN.includes(t.status)).length);
  for (const city of summary.cities) {
    expect(city.total).toBe(all.filter((t) => t.city === city.city).length);
    expect(city.open).toBe(all.filter((t) => t.city === city.city && OPEN.includes(t.status)).length);
  }
  expect(summary.cities.map((c) => c.city)).toEqual([...summary.cities.map((c) => c.city)].sort());
  // "Move city visits" gets every open visit of the city, whatever page is loaded.
  const movable = await openAssignmentIds(admin, "Basra");
  expect(movable.truncated).toBe(false);
  expect(new Set(movable.ids)).toEqual(new Set(all.filter((t) => t.city === "Basra" && OPEN.includes(t.status)).map((t) => t.assignment_id)));
  await expect(openAssignmentIds(admin, null)).rejects.toMatchObject({ status: 422 });
  await expect(openAssignmentIds(admin, " ")).rejects.toMatchObject({ status: 422 });
});

it("keeps GET /api/assignments a plain array for workers and administrators; paged lists are opt-in", async () => {
  const get = async (path: string) => {
    const response = await GET(new Request("http://localhost:3000/api/" + path));
    return { status: response.status, body: await response.json() };
  };
  session.actor = { ...worker };
  const field = await get("assignments");
  expect(field.status).toBe(200);
  expect(Array.isArray(field.body)).toBe(true);
  expect(field.body).toEqual(JSON.parse(JSON.stringify(await assignments(worker))));
  expect(field.body.every((t: Assignment) => t.worker_id === worker.id)).toBe(true);
  // The worker's rows keep every field the field app reads.
  expect(Object.keys(field.body[0]).sort()).toEqual(Object.keys((await assignments(admin))[0]).sort());
  // Workers cannot use the administrator list or counts.
  expect((await get("assignments?paged=true")).status).toBe(403);
  expect((await get("assignments/summary")).status).toBe(403);
  expect((await get("assignments/open-ids?city=Basra")).status).toBe(403);

  session.actor = { ...admin, secondFactor: fresh };
  const legacy = await get("assignments");
  expect(Array.isArray(legacy.body)).toBe(true);
  expect(legacy.body).toHaveLength(500);
  const paged = await get("assignments?paged=true&limit=25&status=open");
  expect(paged.status).toBe(200);
  expect(Object.keys(paged.body).sort()).toEqual(["items", "limit", "nextCursor", "total"]);
  expect(paged.body.items).toHaveLength(25);
  const next = await get(`assignments?paged=true&limit=25&status=open&cursor=${paged.body.nextCursor}`);
  expect(next.body.items[0].assignment_id).not.toBe(paged.body.items[0].assignment_id);
  expect((await get("assignments?paged=true&cursor=forged")).status).toBe(422);
  const summary = await get("assignments/summary");
  expect(summary.body).toMatchObject({ total: 500 });
  const ids = await get("assignments/open-ids?city=Basra");
  expect(ids.body.ids).toHaveLength(await cityCount("Basra", true));
  // Single visit lookups are unchanged.
  const one = await get("assignments/" + paged.body.items[0].assignment_id);
  expect(one.body).toEqual(paged.body.items[0]);
});
