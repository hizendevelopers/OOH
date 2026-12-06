// IBVS-009: makes the DEMO administrator's existing sessions look 20 minutes old, so the server's own 15-minute
// sensitive-change window has really passed. Test data only; run ONLY while the isolated server is stopped (PGlite
// is single-process) and only against the isolated folder:
//   DATABASE_URL= IBVS_LOCAL_DB=<run dir>/db npx tsx tests/helpers/age-admin-session.ts
// Moves session.createdAt and the authenticator's verifiedAt back together (the gate refuses a session older than
// its second factor's verification, so both move). Session ids, tokens and expiry are unchanged.
import { closeDb, getDb } from "../../apps/web/src/server/db";

async function main() {
  if (process.env.DATABASE_URL) throw new Error("Refusing: DATABASE_URL is set.");
  const dir = process.env.IBVS_LOCAL_DB ?? "";
  if (!/[\\/]\.local[\\/]ibvs-009[\\/]runs[\\/]/.test(dir)) throw new Error("Refusing: IBVS_LOCAL_DB is not an IBVS-009 isolated run folder.");
  const db = await getDb();
  const [admin] = await db.query<{ id: string }>(`SELECT id FROM "user" WHERE email='admin@demo.ibvs.test'`);
  if (!admin) throw new Error("No DEMO administrator");
  const sessions = await db.query<{ id: string }>(
    `UPDATE "session" SET "createdAt" = "createdAt" - interval '20 minutes' WHERE "userId"=$1 RETURNING id`,
    [admin.id],
  );
  await db.query(`UPDATE "twoFactor" SET "verifiedAt" = "verifiedAt" - interval '21 minutes' WHERE "userId"=$1 AND "verifiedAt" IS NOT NULL`, [admin.id]);
  await db.query(`UPDATE mfa_step_ups SET verified_at = verified_at - interval '20 minutes' WHERE user_id=$1`, [admin.id]);
  await closeDb();
  console.log(`Aged ${sessions.length} administrator session(s) by 20 minutes.`);
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
