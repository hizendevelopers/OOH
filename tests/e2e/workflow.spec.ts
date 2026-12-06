import { ORIGIN } from "./base-url";
// IBVS-009 browser workflow: administrator -> worker -> supervisor review, against the isolated server only.
//
// Run (local test data only; never a hosted database):
//   1. Seed a NEW empty folder:   IBVS_LOCAL_DB=<dir> IBVS_DEMO_PASSWORD=<generated> BETTER_AUTH_SECRET=<generated> npx tsx tests/helpers/seed-workflow-db.ts
//   2. Same env, with DATABASE_URL unset:  npx playwright test -c playwright.isolated.config.ts tests/e2e/workflow.spec.ts --project=chromium
//
// Sign-in (password + real TOTP enrollment for the administrator) goes through the UI; the field steps use the signed-in
// browser contexts' HTTP API so the run does not depend on camera or GPS hardware. Browser emulation is not a
// substitute for testing on physical phones (camera, GPS, gallery/HEIC originals, background upload).
import { test, expect, type Page } from "@playwright/test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import sharp from "sharp";
import { loginAdmin } from "./admin-login";
import { WORKFLOW_ADMIN, WORKFLOW_SITE } from "../helpers/workflow-e2e-constants";

// ORIGIN comes from the isolated config (IBVS_E2E_PORT).
const CHUNK = 256 * 1024;
test.skip(!process.env.IBVS_DEMO_PASSWORD || !process.env.IBVS_LOCAL_DB, "Requires a database seeded by tests/helpers/seed-workflow-db.ts");
// The DEMO seed (npm run test:browser, or the isolated runner with --seed demo) has no workflow administrator, so
// this spec runs only when the isolated runner says it seeded the workflow database:
//   npx tsx tests/helpers/run-isolated-e2e.ts --seed workflow -- tests/e2e/workflow.spec.ts --project=chromium
// (or set IBVS_E2E_SEED=workflow yourself after the two manual steps above).
test.skip(process.env.IBVS_E2E_SEED !== "workflow", "Runs only against the workflow seed (IBVS_E2E_SEED=workflow)");
test.use({ actionTimeout: 30000 });

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const noise = () => sharp(randomBytes(800 * 800 * 3), { raw: { width: 800, height: 800, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  const response = page.waitForResponse((r) => r.url().endsWith("/api/auth/sign-in/email"));
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  expect((await response).status()).toBe(200);
}

test("admin creates a worker and assigns a site; the worker submits on-site evidence; a supervisor approves it", async ({ page, browser }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "One run per seeded database");
  test.setTimeout(300000);
  const post = (p: Page, path: string, data: unknown) => p.request.post(path, { headers: { Origin: ORIGIN }, data });

  // Administrator: real password + authenticator enrollment/sign-in through the UI.
  await loginAdmin(page, WORKFLOW_ADMIN);
  const workerEmail = `field-${Date.now()}@workflow-e2e.test`;
  const workerPassword = randomBytes(24).toString("base64url");
  const created = await post(page, "/api/workers", { name: "Workflow Field Worker", email: workerEmail, password: workerPassword });
  expect(created.status()).toBe(201);
  const workerId = (await created.json()).id as string;
  const inventory = (await (await page.request.get("/api/inventory")).json()) as { id: string; code: string }[];
  const face = inventory.find((f) => f.code === WORKFLOW_SITE.code)!;
  expect(face).toBeTruthy();
  expect((await post(page, "/api/assignments", { faceIds: [face.id], workerId, dueDate: "2099-12-31" })).status()).toBe(201);

  // Worker: own browser context, signs in and lands on the field workspace.
  const workerContext = await browser.newContext();
  const field = await workerContext.newPage();
  await signIn(field, workerEmail, workerPassword);
  await expect(field).toHaveURL(/\/field$/);
  expect((await field.request.get("/api/inventory")).status()).toBe(403);
  const tasks = (await (await field.request.get("/api/assignments")).json()) as { id: string; code: string; assignment_id: string; version: number }[];
  const task = tasks.find((t) => t.code === WORKFLOW_SITE.code)!;
  expect(task).toBeTruthy();

  const kinds = ["front", "wide", "angle_1"] as const;
  const bytes = await Promise.all(kinds.map(() => noise()));
  const at = new Date().toISOString();
  const begun = await post(field, "/api/inspections", {
    operationId: randomUUID(),
    assignmentId: task.assignment_id,
    faceId: task.id,
    faceCode: task.code,
    assignmentVersion: task.version,
    challengeId: null,
    photos: bytes.map((b, i) => ({
      kind: kinds[i],
      sha256: sha(b),
      bytes: b.length,
      capturedAt: at,
      captureMode: "online_unchallenged",
      source: "camera",
      gps: { status: "ok", latitude: WORKFLOW_SITE.latitude + 0.00005, longitude: WORKFLOW_SITE.longitude, accuracy: 8, observedAt: at },
    })),
  });
  expect(begun.status()).toBe(201);
  const inspectionId = (await begun.json()).inspectionId as string;
  for (let i = 0; i < kinds.length; i++) {
    for (let offset = 0; offset < bytes[i].length; offset += CHUNK) {
      const part = await field.request.put(`/api/inspections/${inspectionId}/parts/${kinds[i]}/${offset / CHUNK}`, {
        headers: { Origin: ORIGIN, "Content-Type": "application/octet-stream" },
        data: bytes[i].subarray(offset, offset + CHUNK),
      });
      expect(part.ok()).toBe(true);
    }
    expect((await post(field, `/api/inspections/${inspectionId}/complete/${kinds[i]}`, {})).ok()).toBe(true);
  }
  const receipt = await post(field, `/api/inspections/${inspectionId}/submit`, {});
  expect(receipt.ok()).toBe(true);
  expect((await receipt.json()).status).toBe("server_received");
  expect((await field.request.get("/api/reviews")).status()).toBe(403);

  // Supervisor review in the administrator session.
  await page.goto("/review");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const queue = (await (await page.request.get("/api/reviews")).json()) as { id: string; state: string }[];
  expect(queue.find((q) => q.id === inspectionId)?.state).toBe("pending");
  const report = await (await post(page, `/api/reviews/${inspectionId}/analyze`, {})).json();
  expect(report.blocksApproval).toBe(false);
  const detail = await (await page.request.get(`/api/reviews/${inspectionId}`)).json();
  const decision = await post(page, `/api/reviews/${inspectionId}/decision`, {
    operationId: randomUUID(),
    expectedVersion: detail.review.version,
    assessmentHash: report.assessmentHash,
    action: "approve",
    reason: "Exact face confirmed from the browser workflow test",
    identityConfirmed: true,
    riskAcknowledged: true,
  });
  expect(decision.status()).toBe(200);
  expect((await decision.json()).state).toBe(report.requiresIndependentReview ? "ambiguous" : "approved");

  // Evidence served back is byte-identical to what the worker uploaded.
  for (let i = 0; i < kinds.length; i++) {
    const served = await page.request.get(`/api/inspections/${inspectionId}/media/${kinds[i]}`);
    expect(served.status()).toBe(200);
    expect(sha(Buffer.from(await served.body()))).toBe(sha(bytes[i]));
  }
  const audit = (await (await page.request.get("/api/audit")).json()) as { action: string; entity_id: string }[];
  for (const action of ["inspection.initiated", "inspection.server_received", "inspection.reviewed"])
    expect(audit.some((e) => e.action === action && e.entity_id === inspectionId), action).toBe(true);
  await workerContext.close();
});
