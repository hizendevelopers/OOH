// IBVS-009 browser QA: adds list-sized data to the isolated DEMO database after scripts/seed.ts. Local test data only.
// Run through tests/helpers/run-isolated-e2e.ts --seed qa (refuses a set DATABASE_URL).
//
// Adds two worker accounts without passwords (they never sign in; they only hold visits) and 130 visits across
// the seed cities, so the administrator's Visits list (100 per page) shows "Load more".
import { closeDb, getDb } from "../../apps/web/src/server/db";
import { seedAssignments } from "./seed-assignments";
import { QA_SEED_VISITS, QA_SEED_WORKERS } from "./qa-constants";

async function main() {
  if (process.env.DATABASE_URL) throw new Error("Refusing to seed: DATABASE_URL is set.");
  if (!process.env.IBVS_LOCAL_DB) throw new Error("Set IBVS_LOCAL_DB to the isolated test folder.");
  const db = await getDb();
  const [admin] = await db.query<{ id: string }>(
    `SELECT u.id FROM "user" u JOIN organization_members m ON m.user_id=u.id WHERE m.organization_id='demo-iraq' AND u.email='admin@demo.ibvs.test'`,
  );
  if (!admin) throw new Error("Run the DEMO seed first");
  for (const w of QA_SEED_WORKERS) {
    await db.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [w.id, w.name, w.email]);
    await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES('demo-iraq',$1,'worker')", [w.id]);
    await db.query("INSERT INTO worker_profiles(user_id,organization_id,active) VALUES($1,'demo-iraq',true)", [w.id]);
  }
  await seedAssignments(db, { org: "demo-iraq", adminId: admin.id, workerIds: QA_SEED_WORKERS.map((w) => w.id), count: QA_SEED_VISITS, prefix: "qa" });
  await closeDb();
  console.log(`Seeded ${QA_SEED_VISITS} QA visits and ${QA_SEED_WORKERS.length} QA workers in the DEMO organization.`);
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
