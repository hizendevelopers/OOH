// Seeds a NEW, empty local PGlite directory for tests/e2e/workflow.spec.ts. Local test data only.
//
//   IBVS_LOCAL_DB=<new empty folder> IBVS_DEMO_PASSWORD=<generated test password> npx tsx tests/helpers/seed-workflow-db.ts
//
// Refuses to run when DATABASE_URL is set (never a hosted database) or when the folder already holds data.
// Creates one organization, one administrator (no second factor yet: the spec enrolls it through the real UI)
// and one billboard face. The worker is created by the spec through the administrator's API.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { migrate } from "../../scripts/migrate";
import { closeDb, getDb } from "../../apps/web/src/server/db";
import { provision } from "../../apps/web/src/server/provision";
import { importCsv } from "../../apps/web/src/server/service";
import { WORKFLOW_ADMIN, WORKFLOW_ORG, WORKFLOW_SITE } from "./workflow-e2e-constants";

async function main() {
  if (process.env.DATABASE_URL) throw new Error("Refusing to seed: DATABASE_URL is set. This helper is for a local test folder only.");
  const dir = process.env.IBVS_LOCAL_DB;
  if (!dir || !path.isAbsolute(dir)) throw new Error("Set IBVS_LOCAL_DB to an absolute path of a new, empty folder.");
  const existing = await readdir(dir).catch(() => []);
  if (existing.length) throw new Error("Refusing to seed: the folder is not empty.");
  const password = process.env.IBVS_DEMO_PASSWORD;
  if (!password || password.length < 12) throw new Error("Set IBVS_DEMO_PASSWORD to a generated test password (12+ characters).");
  if (!process.env.BETTER_AUTH_SECRET) throw new Error("Set BETTER_AUTH_SECRET (the same value the isolated server will use).");
  await migrate();
  const db = await getDb();
  await db.query("INSERT INTO organizations(id,name) VALUES($1,'Workflow E2E')", [WORKFLOW_ORG]);
  const admin = await provision({ email: WORKFLOW_ADMIN, name: "Workflow Admin", password, role: "admin", organizationId: WORKFLOW_ORG });
  await importCsv(
    { id: admin.id, organizationId: WORKFLOW_ORG, role: "admin", name: admin.name, email: admin.email },
    `code,structure_code,city,zone,latitude,longitude\n${WORKFLOW_SITE.code},WFE-S1,Baghdad,Karrada,${WORKFLOW_SITE.latitude},${WORKFLOW_SITE.longitude}`,
    "workflow-e2e.csv",
  );
  await closeDb();
  console.log("Seeded workflow E2E database (1 organization, 1 administrator, 1 face).");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
