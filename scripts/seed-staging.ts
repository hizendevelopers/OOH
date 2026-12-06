/* eslint-disable @typescript-eslint/no-explicit-any -- catalog rows and the app's loosely typed service results */
// Synthetic, bounded seed for schema ibvs_staging, run AS ibvs_staging_app (never as an administrator).
//
//   $env:STAGING_DATABASE_URL = "<the staging role's connection string>"
//   $env:STAGING_CREDENTIALS_FILE = ".local/staging/credentials-<timestamp>.txt"   # created by you or by staging-setup
//   $env:STAGING_BETTER_AUTH_SECRET = "<the Preview BETTER_AUTH_SECRET>"            # optional: enables TOTP enrolment
//   npx tsx scripts/seed-staging.ts
//
// Everything is synthetic (example.invalid-style addresses, generated JPEGs with synthetic EXIF). Passwords and
// TOTP secrets are generated now and written ONLY to the credentials file; they are never printed or logged.
// Exit codes: 0 seeded, 3 already seeded (nothing changed), 1 refused or failed.
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { jpegWithExif, baghdadExifText } from "../tests/helpers/exif-jpeg";
import { STAGING_ROLE, STAGING_SCHEMA, renderReport, roleSideChecks } from "./staging-lib";

export const LIMITS = { maxSites: 300, maxVisits: 30, maxEvidenceBytes: 20 * 1024 * 1024, maxRows: 3000, batch: 50, pauseMs: 250 } as const;
export const ORG_A = "stg-iraq";
export const ORG_B = "stg-other";
export const EMAIL_DOMAIN = "staging.ibvs.invalid";
// Known coordinates (city centres); sites are spread within about 2 km of each.
const CITIES: [string, number, number][] = [
  ["Baghdad", 33.3152, 44.3661],
  ["Basra", 30.5085, 47.7804],
  ["Erbil", 36.1911, 44.0092],
  ["Najaf", 32.0045, 44.3396],
];

export type SeedOptions = { sitesA: number; sitesB: number; visits: number; enrolTotp: boolean; sleep?: (ms: number) => Promise<void> };
export type Credential = { organization: string; role: string; email: string; password: string; totpSecret?: string; backupCodes?: string[] };
export type SeedResult = { credentials: Credential[]; counts: Record<string, number>; evidenceBytes: number; visitsReceived: number; skippedVisits: string[] };

class Budget {
  rows = 0;
  bytes = 0;
  take(n: number) {
    this.rows += n;
    if (this.rows > LIMITS.maxRows) throw new Error(`Hard row cap of ${LIMITS.maxRows} reached; stopping`);
  }
  addBytes(n: number) {
    this.bytes += n;
    if (this.bytes > LIMITS.maxEvidenceBytes) throw new Error("Evidence byte cap reached; stopping");
  }
}
const password = () => randomBytes(18).toString("base64url");
const base32Decode = (input: string) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of input.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index < 0) continue;
    value = ((value << 5) | index) & 0xffffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out).toString("utf8");
};

function siteCsv(prefix: string, count: number) {
  const rows = ["code,structure_code,city,zone,latitude,longitude,uncertainty_m,orientation"];
  for (let i = 0; i < count; i++) {
    const [city, lat, lon] = CITIES[i % CITIES.length];
    const n = Math.floor(i / CITIES.length);
    const latitude = (lat + (n % 12) * 0.0015 + (i % 3) * 0.0004).toFixed(6);
    const longitude = (lon + Math.floor(n / 12) * 0.0017 + (i % 5) * 0.0003).toFixed(6);
    rows.push([`${prefix}-${String(i + 1).padStart(4, "0")}`, `${prefix}-S${String(i + 1).padStart(4, "0")}`, city, `Zone ${n % 9}`, latitude, longitude, 50, "NSEW"[i % 4]].join(","));
  }
  return rows.join("\n");
}

// Runs against whatever the application's getDb() points at. The CLI below points it at ibvs_staging as the
// staging role; the local tests point it at a PGlite session.
export async function runSeed(options: SeedOptions): Promise<SeedResult> {
  const { getDb } = await import("../apps/web/src/server/db");
  const { provision } = await import("../apps/web/src/server/provision");
  const { importCsv, assign, inventory, assignments } = await import("../apps/web/src/server/service");
  const { beginInspection, uploadPart, completePhoto, submitInspection } = await import("../apps/web/src/server/inspections");
  const { CHUNK_SIZE } = await import("../packages/domain/src/inspection");
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (options.sitesA + options.sitesB > LIMITS.maxSites) throw new Error(`At most ${LIMITS.maxSites} sites`);
  if (options.visits > LIMITS.maxVisits) throw new Error(`At most ${LIMITS.maxVisits} visits`);
  const { createEvidenceStoreFromEnv } = await import("../apps/web/src/server/evidence-store");
  if (createEvidenceStoreFromEnv().kind !== "database") throw new Error("Refusing: evidence must use the database store (no IBVS_EVIDENCE_* settings, or IBVS_EVIDENCE_STORE=database)");
  const budget = new Budget();
  const db = await getDb();
  const orgs = await db.query<{ id: string }>("SELECT id FROM organizations WHERE id IN ($1,$2)", [ORG_A, ORG_B]);
  if (orgs.length !== 2) throw new Error("The synthetic organisations do not exist; run db/staging/seed-organizations.sql as the administrator first");
  const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int n FROM "user" WHERE email LIKE '%@${EMAIL_DOMAIN}'`);
  if (n > 0) throw new SeedAlreadyDone();

  const credentials: Credential[] = [];
  const make = async (org: string, role: "admin" | "worker", local: string, name: string) => {
    const pw = password();
    budget.take(4);
    const user = await provision({ email: `${local}@${EMAIL_DOMAIN}`, name, password: pw, role, organizationId: org });
    credentials.push({ organization: org, role, email: `${local}@${EMAIL_DOMAIN}`, password: pw });
    return { id: user.id as string, name, email: `${local}@${EMAIL_DOMAIN}`, organizationId: org, role };
  };
  const adminA = await make(ORG_A, "admin", "stg-admin-1", "STAGING Administrator One");
  await make(ORG_A, "admin", "stg-admin-2", "STAGING Supervisor Two"); // second supervisor for dual control
  const workers = [];
  for (const i of [1, 2, 3]) workers.push(await make(ORG_A, "worker", `stg-worker-${i}`, `STAGING Worker ${i}`));
  const adminB = await make(ORG_B, "admin", "stg-admin-b", "STAGING Administrator B");
  await make(ORG_B, "worker", "stg-worker-b", "STAGING Worker B");

  // Sites, in small batches with short pauses.
  const importBatches = async (actor: typeof adminA, prefix: string, count: number) => {
    for (let done = 0; done < count; done += LIMITS.batch) {
      const size = Math.min(LIMITS.batch, count - done);
      const csv = siteCsv(prefix, done + size).split("\n");
      budget.take(size * 3);
      await importCsv(actor, [csv[0], ...csv.slice(1 + done)].join("\n"), "STAGING synthetic sites");
      await sleep(LIMITS.pauseMs);
    }
  };
  if (options.sitesA) await importBatches(adminA, "STGA", options.sitesA);
  if (options.sitesB) await importBatches(adminB, "STGB", options.sitesB);

  // Assignments: every worker of organisation A gets a share.
  const faces = (await inventory(adminA as any)).sort((a, b) => a.code.localeCompare(b.code));
  const due = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const share = Math.min(faces.length, 90);
  for (let w = 0; w < workers.length; w++) {
    const mine = faces.slice(0, share).filter((_, i) => i % workers.length === w);
    for (let at = 0; at < mine.length; at += LIMITS.batch) {
      const ids = mine.slice(at, at + LIMITS.batch).map((f) => f.id);
      budget.take(ids.length);
      await assign(adminA as any, { faceIds: ids, workerId: workers[w].id, dueDate: due });
      await sleep(LIMITS.pauseMs);
    }
  }

  // Synthetic evidence: generated JPEGs with valid EXIF GPS at the site, uploaded through the real inspection flow.
  let visitsReceived = 0;
  const skippedVisits: string[] = [];
  const worker = workers[0] as any;
  const tasks = (await assignments(worker)).slice(0, options.visits);
  let counter = 0;
  for (const task of tasks) {
    try {
      const kinds = ["front", "wide", "angle_1"] as const;
      const photos = new Map<string, Buffer>();
      for (const kind of kinds) {
        const bytes = await jpegWithExif({
          lat: Number(task.latitude) + ++counter * 0.000004,
          lon: Number(task.longitude),
          dateTime: baghdadExifText(Date.now() - 2 * 60 * 1000),
          width: 640,
          height: 480,
        });
        budget.addBytes(bytes.length);
        photos.set(kind, bytes);
      }
      budget.take(12);
      const now = new Date().toISOString();
      const { createHash } = await import("node:crypto");
      const session = await beginInspection(worker, {
        operationId: randomUUID(),
        assignmentId: task.assignment_id,
        faceId: task.id,
        faceCode: task.code,
        assignmentVersion: task.version,
        challengeId: null,
        photos: kinds.map((kind) => ({
          kind,
          bytes: photos.get(kind)!.length,
          sha256: createHash("sha256").update(photos.get(kind)!).digest("hex"),
          capturedAt: now,
          captureMode: "gallery_original" as const,
          gps: { status: "unavailable" as const, observedAt: now },
          source: "gallery" as const,
        })),
      } as any);
      for (const kind of kinds) {
        const bytes = photos.get(kind)!;
        for (let part = 0; part * CHUNK_SIZE < bytes.length; part++) await uploadPart(worker, session.inspectionId, kind, part, bytes.subarray(part * CHUNK_SIZE, (part + 1) * CHUNK_SIZE));
        await completePhoto(worker, session.inspectionId, kind);
      }
      await submitInspection(worker, session.inspectionId);
      visitsReceived++;
    } catch (error) {
      if (/cap reached/.test((error as Error).message)) throw error;
      skippedVisits.push(`${task.code}: ${(error as Error).message.slice(0, 120)}`);
    }
    await sleep(LIMITS.pauseMs);
  }

  // Optional TOTP enrolment for the administrators (needs the same BETTER_AUTH_SECRET the Preview deployment uses).
  if (options.enrolTotp) {
    const { createAuth } = await import("../apps/web/src/server/auth");
    const auth = await createAuth();
    for (const cred of credentials.filter((c) => c.role === "admin")) {
      const first = await auth.api.signInEmail({ body: { email: cred.email, password: cred.password }, returnHeaders: true });
      const jar = new Map<string, string>();
      for (const line of first.headers.getSetCookie()) {
        const [pair] = line.split(";");
        const at = pair.indexOf("=");
        jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
      }
      const headers = new Headers({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") });
      const enabled = await auth.api.enableTwoFactor({ body: { password: cred.password }, headers });
      if (enabled.method !== "totp") throw new Error("Expected TOTP enrolment");
      const secret = new URL(enabled.totpURI).searchParams.get("secret")!;
      const code = (await auth.api.generateTOTP({ body: { secret: base32Decode(secret) } })).code;
      await auth.api.verifyTOTP({ body: { code }, headers });
      cred.totpSecret = secret;
      cred.backupCodes = enabled.backupCodes;
      await sleep(LIMITS.pauseMs);
    }
  }

  const counts: Record<string, number> = {};
  for (const table of ["user", "organization_members", "billboard_faces", "assignments", "inspections", "media_evidence", "evidence_objects"]) {
    const [r] = await db.query<{ n: number }>(`SELECT count(*)::int n FROM ${table === "user" ? '"user"' : table}`);
    counts[table] = r.n;
  }
  return { credentials, counts, evidenceBytes: budget.bytes, visitsReceived, skippedVisits };
}
export class SeedAlreadyDone extends Error {
  constructor() {
    super("The staging schema is already seeded; nothing changed");
  }
}

export function credentialsText(result: SeedResult) {
  const lines = ["IBVS STAGING synthetic accounts. Synthetic data only. Delete this file when done.", ""];
  for (const c of result.credentials) {
    lines.push(`${c.role.padEnd(6)} ${c.organization.padEnd(10)} ${c.email}  password: ${c.password}`);
    if (c.totpSecret) lines.push(`       TOTP secret: ${c.totpSecret}  backup codes: ${(c.backupCodes ?? []).join(" ")}`);
  }
  return lines.join("\n") + "\n";
}
// Creates the file (if needed) readable by the current user only. Windows ignores chmod, so icacls is used there.
export async function createRestrictedFile(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "", { flag: "a", mode: 0o600 });
  if (process.platform === "win32") {
    const user = `${process.env.USERDOMAIN ? process.env.USERDOMAIN + "\\" : ""}${process.env.USERNAME}`;
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${user}:(F)`], { stdio: "ignore" });
  } else await chmod(file, 0o600);
}

async function main() {
  const url = process.env.STAGING_DATABASE_URL;
  const credentialsFile = process.env.STAGING_CREDENTIALS_FILE;
  if (!url) throw new Error("Set STAGING_DATABASE_URL (the ibvs_staging_app connection string) in your own shell");
  if (!credentialsFile) throw new Error("Set STAGING_CREDENTIALS_FILE to a path under .local/staging/ (generated passwords are written there, never printed)");
  const target = path.resolve(credentialsFile);
  if (!target.includes(`${path.sep}.local${path.sep}`)) throw new Error("The credentials file must be under a git-ignored .local folder");
  // Point the application's own database layer at the staging schema, as the staging role.
  for (const key of Object.keys(process.env)) if (key.startsWith("IBVS_EVIDENCE_")) delete process.env[key];
  delete process.env.DATABASE_MIGRATION_URL;
  delete process.env.IBVS_ALLOW_LOCAL_DB;
  // Evidence lives in the evidence_objects table of ibvs_staging: never a filesystem path or a shared bucket.
  process.env.IBVS_EVIDENCE_STORE = "database";
  process.env.DATABASE_URL = url;
  process.env.DATABASE_SCHEMA = STAGING_SCHEMA;
  process.env.DATABASE_POOL_MAX = "2";
  const preview = process.env.STAGING_BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = preview && preview.length >= 32 ? preview : randomBytes(48).toString("base64url");
  const { connect } = await import("./staging-connect");
  // Preconditions: the isolation inspection must pass for this very connection.
  const { client, conn } = await connect(url, "ibvs-staging-seed-precheck");
  try {
    const [who] = (await conn.query("SELECT current_user u, current_setting('search_path') sp")).rows;
    if (who.u !== STAGING_ROLE) throw new Error(`Refusing: connected as ${who.u}, not ${STAGING_ROLE}`);
    const checks = await roleSideChecks(conn);
    if (checks.failed) {
      console.error(renderReport(checks));
      throw new Error("Refusing to seed: the isolation checks do not pass");
    }
    console.log(`Isolation preconditions passed (${checks.counts().pass} checks).`);
  } finally {
    await client.end();
  }
  const { closeDb } = await import("../apps/web/src/server/db");
  try {
    const result = await runSeed({ sitesA: 120, sitesB: 20, visits: 6, enrolTotp: Boolean(preview && preview.length >= 32) });
    await createRestrictedFile(target);
    await appendFile(target, credentialsText(result));
    console.log(`Seeded: ${JSON.stringify(result.counts)}; evidence ${result.evidenceBytes} bytes; visits received ${result.visitsReceived}${result.skippedVisits.length ? `; skipped ${result.skippedVisits.length}` : ""}.`);
    for (const s of result.skippedVisits) console.log(`  skipped visit: ${s}`);
    console.log(`${result.credentials.length} synthetic accounts written to ${target} (restricted to the current user).`);
    if (!preview) console.log("TOTP was not enrolled (no STAGING_BETTER_AUTH_SECRET): administrators enrol on first sign-in at /security.");
  } finally {
    await closeDb();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    if (error instanceof SeedAlreadyDone) {
      console.log(error.message);
      process.exit(3);
    }
    const url = process.env.STAGING_DATABASE_URL ?? "";
    console.error(String(error?.message ?? error).split(url || "\u0000").join("****").replace(/postgres(ql)?:\/\/\S+/gi, "postgresql://****"));
    process.exit(1);
  });
}
