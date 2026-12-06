// Local benchmark for the administrator visit list (IBVS-006). Seeds N visits into a fresh local PGlite
// database under .local/test-data and measures response size and query time. Never touches a server database.
// Usage: npx tsx scripts/bench-assignment-list.ts [count]
import type { Actor } from "../packages/domain/src";
import { testDirectory } from "./test-directory";

delete process.env.DATABASE_URL;
delete process.env.DATABASE_MIGRATION_URL;

const count = Number(process.argv[2] || 10000);
const admin: Actor = { id: "bench-admin", organizationId: "bench-org", role: "admin", name: "Admin", email: "admin@bench.invalid" };
const workerIds = Array.from({ length: 20 }, (_, i) => `bench-worker-${i}`);

async function timed<T>(fn: () => Promise<T>, runs = 5) {
  await fn(); // warm-up
  const times: number[] = [];
  let result!: T;
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    result = await fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return { result, medianMs: Math.round(times[Math.floor(runs / 2)]), bytes: Buffer.byteLength(JSON.stringify(result)) };
}

async function main() {
  process.env.IBVS_LOCAL_DB = await testDirectory("bench-assignments-");
  const { migrate } = await import("./migrate");
  const { getDb, closeDb } = await import("../apps/web/src/server/db");
  const { assignments } = await import("../apps/web/src/server/service");
  const page = await import("../apps/web/src/server/assignment-list").catch(() => null);
  const { seedOrganization, seedAssignments } = await import("../tests/helpers/seed-assignments");
  await migrate();
  const db = await getDb();
  await seedOrganization(db, admin.organizationId, admin.id, workerIds);
  const seedStart = performance.now();
  await seedAssignments(db, { org: admin.organizationId, adminId: admin.id, workerIds, count, prefix: "bench", withReviews: true });
  await db.query("ANALYZE");
  console.log(`seeded ${count} visits in ${Math.round(performance.now() - seedStart)} ms`);

  const legacy = await timed(() => assignments(admin));
  console.log(`legacy GET assignments (array): rows=${legacy.result.length} bytes=${legacy.bytes} median=${legacy.medianMs} ms`);
  if (page) {
    const first = await timed(() => page.assignmentPage(admin, new URLSearchParams({ paged: "true" })));
    console.log(`paged first page (default size): rows=${first.result.items.length} bytes=${first.bytes} median=${first.medianMs} ms`);
    const max = await timed(() => page.assignmentPage(admin, new URLSearchParams({ paged: "true", limit: "500" })));
    console.log(`paged first page (limit=500): rows=${max.result.items.length} bytes=${max.bytes} median=${max.medianMs} ms`);
    // Deep page: walk to the middle of the list, then time that page.
    let cursor: string | null = null;
    for (let i = 0; i < Math.floor(count / 200); i++) {
      const params: URLSearchParams = new URLSearchParams({ paged: "true", limit: "100" });
      if (cursor) params.set("cursor", cursor);
      cursor = (await page.assignmentPage(admin, params)).nextCursor;
    }
    if (cursor) {
      const deep = await timed(() => page.assignmentPage(admin, new URLSearchParams({ paged: "true", limit: "100", cursor: cursor! })));
      console.log(`paged middle page (limit=100): rows=${deep.result.items.length} median=${deep.medianMs} ms`);
    }
    const filtered = await timed(() => page.assignmentPage(admin, new URLSearchParams({ paged: "true", city: "Basra", status: "open" })));
    console.log(`paged city+open filter: rows=${filtered.result.items.length} bytes=${filtered.bytes} median=${filtered.medianMs} ms`);
    const searched = await timed(() => page.assignmentPage(admin, new URLSearchParams({ paged: "true", q: "number 77" })));
    console.log(`paged search: rows=${searched.result.items.length} median=${searched.medianMs} ms`);
    const summary = await timed(() => page.assignmentSummary(admin));
    console.log(`summary (counts by city): bytes=${summary.bytes} median=${summary.medianMs} ms total=${summary.result.total} open=${summary.result.open}`);
    // The full-list query rewritten with lateral joins, to see whether the correlated subqueries are the cost.
    const lateral = await timed(() => db.query(`${page.enrichedSelect("assignments a")} WHERE a.organization_id=$1 ORDER BY a.due_date,a.created_at DESC,a.id LIMIT 10000`, [admin.organizationId]));
    console.log(`full list via lateral joins (comparison only): rows=${lateral.result.length} bytes=${lateral.bytes} median=${lateral.medianMs} ms`);
    const ids = await timed(() => page.openAssignmentIds(admin, "Basra"));
    console.log(`open ids for one city: ids=${ids.result.ids.length} bytes=${ids.bytes} median=${ids.medianMs} ms`);
  }
  if (page && process.argv.includes("--compare-index")) {
    // Paired measurement in the same process: the same pages with and without migration 021's index.
    const cases: [string, Record<string, string>][] = [["first page", {}], ["limit=500", { limit: "500" }], ["city+open", { city: "Basra", status: "open" }]];
    for (const indexed of [false, true, false, true]) {
      if (indexed) await db.query("CREATE INDEX IF NOT EXISTS assignments_org_list ON assignments(organization_id, due_date, created_at DESC, id)");
      else await db.query("DROP INDEX IF EXISTS assignments_org_list");
      await db.query("ANALYZE assignments");
      for (const [name, extra] of cases) {
        const run = await timed(() => page.assignmentPage(admin, new URLSearchParams({ paged: "true", ...extra })));
        console.log(`${indexed ? "with" : "without"} index, ${name}: median=${run.medianMs} ms`);
      }
      const sql = page.explainSql();
      const plan = await db.query<{ "QUERY PLAN": string }>("EXPLAIN ANALYZE " + sql.text, sql.params);
      const lines = plan.map((row) => row["QUERY PLAN"]);
      // The step the index changes: choosing the page's rows, before any per-row lookups.
      const select = await db.query<{ "QUERY PLAN": string }>(
        "EXPLAIN ANALYZE SELECT a.* FROM assignments a WHERE a.organization_id=$1 ORDER BY a.due_date,a.created_at DESC,a.id LIMIT 101",
        [admin.organizationId],
      );
      console.log(`  page selection only: ${select.find((row) => row["QUERY PLAN"].startsWith("Execution Time"))?.["QUERY PLAN"]}`);
      console.log(`  first page plan:${lines.find((l) => /assignments_org_list|top-N|Seq Scan on assignments/.test(l))?.trim().slice(0, 90)} | ${lines.find((l) => l.startsWith("Execution Time"))}`);
    }
  }
  if (process.argv.includes("--explain")) {
    const sql = page?.explainSql?.();
    if (sql) for (const row of await db.query<{ "QUERY PLAN": string }>("EXPLAIN ANALYZE " + sql.text, sql.params)) console.log(row["QUERY PLAN"]);
  }
  await closeDb();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
