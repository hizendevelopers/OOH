// Applies migrations 001..021 (plus db/spatial.sql when PostGIS exists, plus the db/supabase.sql grants) to schema
// ibvs_staging ONLY, in one transaction, guarded by a metadata fingerprint of schema ibvs.
//
//   $env:STAGING_ADMIN_DATABASE_URL = "<admin connection string>"   # your own shell; never written anywhere
//   npx tsx scripts/staging-migrate.ts --dry-run
//   npx tsx scripts/staging-migrate.ts
//
// Do not run via npm run db:*; those load production settings. This script reads only STAGING_ADMIN_DATABASE_URL.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, safeMessage } from "./staging-connect";
import { STAGING_SCHEMA, assertTargetSchema, buildPlan, describePlan, stagingMigrate } from "./staging-lib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  const args = process.argv.slice(2);
  const schemaArg = args.find((a) => a.startsWith("--schema="))?.slice("--schema=".length) ?? STAGING_SCHEMA;
  assertTargetSchema(schemaArg);
  const plan = await buildPlan(root);
  if (args.includes("--dry-run")) {
    console.log(`Plan: apply to schema ${STAGING_SCHEMA} only, in ONE transaction (REPEATABLE READ), advisory lock, ledger ${STAGING_SCHEMA}.schema_migrations`);
    console.log("Before and after: metadata fingerprint of schema ibvs (catalog only, no business table read); any difference rolls everything back.");
    for (const line of describePlan(plan)) console.log(line);
    console.log("No connection was made.");
    return;
  }
  const url = process.env.STAGING_ADMIN_DATABASE_URL;
  if (!url) throw new Error("Set STAGING_ADMIN_DATABASE_URL in your own shell (the administrative connection string)");
  if (process.env.DATABASE_URL) console.log("Note: DATABASE_URL is set in this shell and is ignored by this script.");
  const { client, conn } = await connect(url, "ibvs-staging-migrate");
  try {
    const summary = await stagingMigrate(conn, plan, { log: (line) => console.log(line) });
    console.log(`Applied ${summary.applied.length} migration(s), skipped ${summary.skipped.length} already recorded; spatial: ${summary.spatial}; grants: ${summary.grants}`);
    console.log(`ibvs_staging objects: ${JSON.stringify(summary.stagingObjects)}`);
    console.log(`Production fingerprint unchanged (${summary.productionObjectCount} relations in schema ibvs compared).`);
  } finally {
    await client.end();
  }
}
main().catch((error) => {
  console.error(safeMessage(error, [process.env.STAGING_ADMIN_DATABASE_URL ?? ""]));
  process.exit(1);
});
