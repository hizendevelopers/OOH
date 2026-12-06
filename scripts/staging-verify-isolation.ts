// Read-only isolation verifier. It evaluates effective privileges (has_*_privilege) and catalog metadata only:
// it never reads a production business table and never attempts to change anything.
//
//   Role side (connect AS ibvs_staging_app):
//     $env:STAGING_DATABASE_URL = "<the staging role's connection string>"
//     npx tsx scripts/staging-verify-isolation.ts
//   Admin side (evaluate the same functions FOR the role, plus Supabase API roles, PUBLIC, Data API exposure):
//     $env:STAGING_ADMIN_DATABASE_URL = "<admin connection string>"
//     npx tsx scripts/staging-verify-isolation.ts --admin
//
// Exit code is non-zero on any failure. The report contains names and counts only, never credentials.
import { connect, safeMessage } from "./staging-connect";
import { STAGING_ROLE, adminSideChecks, renderReport, roleSideChecks } from "./staging-lib";

async function main() {
  const admin = process.argv.includes("--admin");
  const variable = admin ? "STAGING_ADMIN_DATABASE_URL" : "STAGING_DATABASE_URL";
  const url = process.env[variable];
  if (!url) throw new Error(`Set ${variable} in your own shell`);
  const { client, conn } = await connect(url, "ibvs-staging-verify");
  try {
    const checks = admin ? await adminSideChecks(conn) : await roleSideChecks(conn);
    console.log(renderReport(checks));
    if (checks.failed) process.exitCode = 1;
  } finally {
    await client.end();
  }
}
main().catch((error) => {
  console.error(safeMessage(error, [process.env.STAGING_DATABASE_URL ?? "", process.env.STAGING_ADMIN_DATABASE_URL ?? ""]));
  console.error(`(The role-side check must connect as ${STAGING_ROLE}.)`);
  process.exit(1);
});
