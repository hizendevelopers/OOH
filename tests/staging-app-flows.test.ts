// The application's own flows, run AS ibvs_staging_app (SET ROLE on PGlite) with DATABASE_SCHEMA=ibvs_staging
// semantics (search_path = ibvs_staging, extensions, public) in the SAME database as a production-like schema
// "ibvs" that holds rows with the same ids and emails but different content. Proves the grants mirrored from
// production are enough for: provisioning, inventory import, assignments (pagination), gallery verification and
// evidence storage (database store inside ibvs_staging), TOTP enrolment, and the MFA step-up; and that nothing
// reaches schema ibvs.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { testDirectory } from "../scripts/test-directory";
import { closeDb, getDb } from "../apps/web/src/server/db";
import { buildPlan, fingerprintProduction, stagingMigrate, STAGING_ROLE } from "../scripts/staging-lib";
import { ROOT, buildProductionLike, conn, runProvision, seedProductionRows, SEED_STAGING_ORGS } from "./staging-fixture";
import { runSeed, SeedAlreadyDone, credentialsText, type SeedResult } from "../scripts/seed-staging";
import { createEvidenceStoreFromEnv } from "../apps/web/src/server/evidence-store";
import { assignmentPage } from "../apps/web/src/server/assignment-list";

const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));

let pg: PGlite;
let result: SeedResult;
let prodBefore: Awaited<ReturnType<typeof fingerprintProduction>>;
const prodCounts = async () =>
  (await pg.query("SELECT (SELECT count(*) FROM ibvs.organizations)::int orgs, (SELECT count(*) FROM ibvs.\"user\")::int users, (SELECT count(*) FROM ibvs.session)::int sessions, (SELECT count(*) FROM ibvs.account)::int accounts, (SELECT count(*) FROM ibvs.audit_events)::int audits, (SELECT count(*) FROM ibvs.evidence_objects)::int evidence, (SELECT count(*) FROM ibvs.billboard_faces)::int faces, (SELECT count(*) FROM ibvs.assignments)::int assignments, (SELECT count(*) FROM ibvs.\"twoFactor\")::int twofactor, (SELECT count(*) FROM ibvs.\"rateLimit\")::int ratelimit")).rows[0];
let prodRows: Record<string, number>;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("staging-flows-");
  for (const key of Object.keys(process.env)) if (key.startsWith("IBVS_EVIDENCE_")) delete process.env[key];
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  process.env.STAGING_BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET;
  process.env.IBVS_REQUIRE_SIGN_IN = "true";
  process.env.IBVS_EVIDENCE_STORE = "database";
  pg = (await (async () => {
    await getDb();
    return (globalThis as unknown as { ibvsPglite: PGlite }).ibvsPglite;
  })());
  await buildProductionLike(pg);
  await seedProductionRows(pg);
  // Production already holds an account with an email the seed will also use, with different content.
  await pg.exec(`INSERT INTO ibvs."user"(id,name,email) VALUES ('prod-admin-1','PRODUCTION Admin','stg-admin-1@staging.ibvs.invalid')`);
  prodRows = (await prodCounts()) as Record<string, number>;
  prodBefore = await fingerprintProduction(conn(pg));
  await runProvision(pg);
  await stagingMigrate(conn(pg), await buildPlan(ROOT));
  await pg.exec(await SEED_STAGING_ORGS());
  // From here on, every statement the application issues runs as the restricted role, with the search_path the
  // application's startup options request when DATABASE_SCHEMA=ibvs_staging.
  await pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
  result = await runSeed({ sitesA: 14, sitesB: 4, visits: 2, enrolTotp: true, sleep: async () => {} });
}, 240000);
afterAll(async () => {
  await pg.exec("RESET ROLE").catch(() => {});
  await closeDb();
});

it("seeds organisations, supervisors, workers, sites, assignments and evidence as the restricted role", async () => {
  expect(result.credentials.filter((c) => c.role === "admin")).toHaveLength(3);
  expect(result.credentials.filter((c) => c.role === "worker")).toHaveLength(4);
  expect(result.counts).toMatchObject({ user: 7, billboard_faces: 18 });
  expect(result.counts.assignments).toBeGreaterThanOrEqual(14);
  expect(result.visitsReceived, JSON.stringify(result.skippedVisits)).toBe(2);
  expect(result.counts.inspections).toBe(2);
  expect(result.counts.evidence_objects).toBeGreaterThanOrEqual(6);
  expect(result.evidenceBytes).toBeLessThan(20 * 1024 * 1024);
  for (const admin of result.credentials.filter((c) => c.role === "admin")) {
    expect(admin.totpSecret).toMatch(/^[A-Z2-7]+$/);
    expect(admin.backupCodes?.length).toBeGreaterThan(0);
  }
  // Passwords are generated per run and appear only in the credentials text.
  expect(new Set(result.credentials.map((c) => c.password)).size).toBe(7);
  expect(credentialsText(result)).toContain(result.credentials[0].password);
});

it("refuses to seed twice", async () => {
  await expect(runSeed({ sitesA: 1, sitesB: 1, visits: 0, enrolTotp: false, sleep: async () => {} })).rejects.toBeInstanceOf(SeedAlreadyDone);
});

it("enforces the hard caps", async () => {
  await expect(runSeed({ sitesA: 250, sitesB: 100, visits: 1, enrolTotp: false })).rejects.toThrow("At most 300 sites");
  await expect(runSeed({ sitesA: 1, sitesB: 1, visits: 31, enrolTotp: false })).rejects.toThrow("At most 30 visits");
});

it("pages the staging assignments only", async () => {
  const [row] = (await pg.query<{ id: string }>(`SELECT u.id FROM "user" u JOIN organization_members m ON m.user_id=u.id WHERE u.email='stg-admin-1@staging.ibvs.invalid'`)).rows;
  expect(row.id).not.toBe("prod-admin-1");
  const actor = { id: row.id, organizationId: "stg-iraq", role: "admin" as const, name: "A", email: "stg-admin-1@staging.ibvs.invalid" };
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page: Awaited<ReturnType<typeof assignmentPage>> = await assignmentPage(actor, new URLSearchParams(cursor ? { cursor, limit: "5" } : { limit: "5" }));
    seen.push(...page.items.map((i) => i.assignment_id));
    cursor = page.nextCursor;
    pages++;
  } while (cursor && pages < 50);
  expect(pages).toBeGreaterThan(1);
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen.length).toBe(result.counts.assignments);
});

it("stores evidence in the evidence_objects table of ibvs_staging, never in production", async () => {
  expect(createEvidenceStoreFromEnv(process.env).kind).toBe("database");
  const staging = ((await pg.query("SELECT count(*)::int n FROM ibvs_staging.evidence_objects")).rows[0] as { n: number }).n;
  expect(staging).toBe(result.counts.evidence_objects);
  expect(staging).toBeGreaterThan(0);
});

it("completes TOTP enrolment, a TOTP sign-in and the MFA step-up, all inside ibvs_staging", async () => {
  const { createAuth } = await import("../apps/web/src/server/auth");
  const stepUpRoute = await import("../apps/web/src/app/api/security/step-up/route");
  const auth = await createAuth();
  const admin = result.credentials.find((c) => c.email === "stg-admin-1@staging.ibvs.invalid")!;
  const decode = (input: string) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0;
    let value = 0;
    const out: number[] = [];
    for (const char of input) {
      value = ((value << 5) | alphabet.indexOf(char)) & 0xffffff;
      bits += 5;
      if (bits >= 8) {
        out.push((value >>> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }
    return Buffer.from(out).toString("utf8");
  };
  const jar = new Map<string, string>();
  const absorb = (headers: Headers) => {
    for (const line of headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  };
  const cookies = () => new Headers({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") });
  const code = async () => (await auth.api.generateTOTP({ body: { secret: decode(admin.totpSecret!) } })).code;
  const first = await auth.api.signInEmail({ body: { email: admin.email, password: admin.password }, returnHeaders: true });
  absorb(first.headers);
  expect((first.response as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
  const second = await auth.api.verifyTOTP({ body: { code: await code() }, headers: cookies(), returnHeaders: true });
  absorb(second.headers);
  request.headers = new Headers({ cookie: cookies().get("cookie")!, origin: "http://localhost:3000", "content-type": "application/json" });
  const response = await stepUpRoute.POST(new Request("http://localhost:3000/api/security/step-up", { method: "POST", headers: request.headers, body: JSON.stringify({ code: await code() }) }));
  const body = (await response.json()) as Record<string, unknown>;
  expect([200, 409, 429], JSON.stringify(body)).toContain(response.status);
  if (response.status === 200) expect(body).toMatchObject({ ok: true, windowSeconds: 900 });
  // /api/inventory (reads face_dimensions through a view) works as the staging role.
  const apiRoute = await import("../apps/web/src/app/api/[...path]/route");
  const inventory = await apiRoute.GET(new Request("http://localhost:3000/api/inventory", { headers: cookies() }));
  const inventoryText = await inventory.text();
  expect(inventory.status, inventoryText.slice(0, 200)).toBe(200);
  expect(inventoryText).toContain("STGA-0001");
  expect(inventoryText).not.toContain("SHARED-001");
  const staged = (await pg.query("SELECT (SELECT count(*) FROM ibvs_staging.mfa_step_up_attempts)::int attempts, (SELECT count(*) FROM ibvs_staging.session)::int sessions, (SELECT count(*) FROM ibvs_staging.\"twoFactor\")::int twofactor")).rows[0] as Record<string, number>;
  expect(staged.attempts).toBeGreaterThanOrEqual(1);
  expect(staged.sessions).toBeGreaterThanOrEqual(1);
  expect(staged.twofactor).toBe(3);
});

it("left production exactly as it was: fingerprint, rows and same-email accounts", async () => {
  await pg.exec("RESET ROLE; RESET search_path");
  expect((await fingerprintProduction(conn(pg))).hash).toBe(prodBefore.hash);
  expect(await prodCounts()).toEqual(prodRows);
  expect((await pg.query(`SELECT id, name FROM ibvs."user" WHERE email='stg-admin-1@staging.ibvs.invalid'`)).rows).toEqual([{ id: "prod-admin-1", name: "PRODUCTION Admin" }]);
  expect((await pg.query(`SELECT name FROM ibvs.organizations WHERE id='stg-iraq'`)).rows).toEqual([{ name: "PRODUCTION organisation" }]);
  const staging = (await pg.query(`SELECT name FROM ibvs_staging.organizations WHERE id='stg-iraq'`)).rows;
  expect(staging).toEqual([{ name: "STAGING synthetic organisation A" }]);
});

it("an interrupted seed keeps the credentials written so far, is classified partial, and recovers after a reset (audit item 10)", async () => {
  const { classifySeedState, SEED_MARKER } = await import("../scripts/seed-staging");
  const { seedLooksComplete } = await import("../scripts/staging-setup-core");
  const c = conn(pg);
  const rebuild = async () => {
    await pg.exec("RESET ROLE; RESET search_path");
    await pg.exec("DROP SCHEMA ibvs_staging CASCADE");
    await runProvision(pg);
    await stagingMigrate(c, await buildPlan(ROOT));
    await pg.exec(await SEED_STAGING_ORGS());
    await pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
  };
  await pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
  expect((await classifySeedState(c)).state).toBe("partial"); // seeded above, but the setup has not recorded the marker
  expect(await seedLooksComplete(c)).toBe(true); // the counts prove it finished, so the setup repairs a missing marker (N6)
  await pg.exec("RESET ROLE; RESET search_path");
  await pg.exec(`INSERT INTO ibvs_staging.schema_migrations(name) VALUES('${SEED_MARKER}')`);
  await pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
  expect((await classifySeedState(c)).state).toBe("complete");
  // Reset ONLY ibvs_staging (what -ResetStagingSchema does), rebuild, then interrupt a seed after two accounts.
  await rebuild();
  expect((await classifySeedState(c)).state).toBe("empty");
  const written: string[] = [];
  await expect(
    runSeed({ sitesA: 2, sitesB: 1, visits: 0, enrolTotp: false, sleep: async () => {}, onCredential: (cred) => void written.push(cred.email) }, { failAfterAccounts: 2 }),
  ).rejects.toThrow("Simulated interruption");
  expect(written).toHaveLength(2); // persisted as each account was created
  expect(await classifySeedState(c)).toMatchObject({ state: "partial", users: 2 });
  expect(await seedLooksComplete(c)).toBe(false); // an interrupted seed is not mistaken for a finished one
  // Recovery: reset, then a complete seed.
  await rebuild();
  const again = await runSeed({ sitesA: 2, sitesB: 1, visits: 0, enrolTotp: false, sleep: async () => {} });
  expect(again.credentials).toHaveLength(7);
  await pg.exec("RESET ROLE; RESET search_path");
  expect((await fingerprintProduction(c)).hash).toBe(prodBefore.hash);
});
