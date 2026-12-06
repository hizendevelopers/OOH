import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { loginAdmin } from "./admin-login";
import { cityVisits, freshStepUpCode, importSites, qaOnly, shot } from "./qa-helpers";
import { QA_SEED_WORKERS } from "../helpers/qa-constants";

// IBVS-009: a REAL expiry of the 15-minute step-up window, no interception and no backdoor. Two phases around a
// server restart against the same isolated database:
//   1. IBVS_E2E_EXPIRY_PHASE=setup  run-isolated-e2e.ts --seed qa --label expiry -- tests/e2e/qa-stepup-expiry.spec.ts --project=chromium
//      signs the administrator in and saves the browser session (cookies) in the run folder.
//   2. (server stopped) DATABASE_URL= IBVS_LOCAL_DB=<run>/db npx tsx tests/helpers/age-admin-session.ts
//   3. IBVS_E2E_EXPIRY_PHASE=resume run-isolated-e2e.ts --db <run> -- tests/e2e/qa-stepup-expiry.spec.ts --project=chromium
//      reuses the session: the server itself answers 403 mfa_step_up_required, the dialog takes a real code, the run finishes.
qaOnly();
const phase = process.env.IBVS_E2E_EXPIRY_PHASE;
test.skip(!phase || !process.env.IBVS_E2E_RUN_DIR, "Two-phase expiry check; see the header for how to run it");
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Desktop Chromium only"));
test.use({ actionTimeout: 30000 });
const stateFile = () => path.join(process.env.IBVS_E2E_RUN_DIR!, "expiry-admin-state.json");
const cityFile = () => path.join(process.env.IBVS_E2E_RUN_DIR!, "expiry-city.json");

test("setup: administrator session and a 250-site city", async ({ page, context }) => {
  test.skip(phase !== "setup", "setup phase");
  await loginAdmin(page);
  const suffix = Date.now().toString().slice(-7);
  const city = `QA Expiry City ${suffix}`;
  await importSites(
    page,
    Array.from({ length: 250 }, (_, i) => ({ code: `QA-EXP-${suffix}-${String(i).padStart(3, "0")}`, structure: `QA-EXP-S-${suffix}-${i}`, city, lat: 30 + i / 1000, lon: 47 + i / 1000 })),
    "qa-expiry.csv",
  );
  // Cookies only; written to the git-ignored run folder and deleted with it.
  await context.storageState({ path: stateFile() });
  await writeFile(cityFile(), JSON.stringify({ city }));
});

test("resume: after the window really expired, the server asks for a code mid-run and the run completes", async ({ browser }, testInfo) => {
  test.skip(phase !== "resume", "resume phase");
  test.setTimeout(240000);
  const { city } = JSON.parse(await readFile(cityFile(), "utf8")) as { city: string };
  const context = await browser.newContext({ storageState: stateFile() });
  const page = await context.newPage();
  // Same session, no new sign-in: reading is still allowed.
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  const refusals: { status: number; body: unknown }[] = [];
  page.on("response", async (r) => {
    if (r.request().method() === "POST" && new URL(r.url()).pathname === "/api/assignments" && r.status() === 403)
      refusals.push({ status: r.status(), body: await r.json().catch(() => null) });
  });
  await page.locator("aside nav button").filter({ hasText: /^Sites$/ }).click();
  await page.getByRole("combobox", { name: "City", exact: true }).selectOption(city);
  await page.getByRole("button", { name: "Assign whole city (250)", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Worker", exact: true }).selectOption({ label: QA_SEED_WORKERS[0].name });
  await dialog.getByLabel("Due date").fill("2026-12-31");
  await dialog.getByRole("button", { name: "Create assignments", exact: true }).click();
  const stepUp = page.getByRole("dialog", { name: "Confirm it's you" });
  await expect(stepUp).toBeVisible();
  // The server's own refusal, before anything was applied.
  expect(refusals[0]).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED", action: "mfa_step_up_required" } });
  expect((await cityVisits(page, city)).total).toBe(0);
  await shot(page, testInfo, "real-expiry-stepup-dialog");
  await stepUp.getByLabel("Authenticator code").fill(await freshStepUpCode());
  const verified = page.waitForResponse((r) => r.url().endsWith("/api/security/step-up"));
  await stepUp.getByRole("button", { name: "Verify and continue", exact: true }).click();
  expect((await verified).status()).toBe(200);
  await expect(page.getByText("250 assignments created")).toBeVisible();
  const visits = await cityVisits(page, city);
  expect(visits.total).toBe(250);
  expect(new Set(visits.items.map((v) => v.code)).size).toBe(250);
  expect(refusals).toHaveLength(1);
  await context.close();
});
