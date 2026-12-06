import { test, expect, type Page, type Route } from "@playwright/test";
import { loginAdmin } from "./admin-login";
import { cityVisits, faces, freshStepUpCode, importSites, qaOnly, shot } from "./qa-helpers";
import { QA_SEED_WORKERS } from "../helpers/qa-constants";

// IBVS-009 browser QA: interrupted bulk assignment, MFA step-up and resumption, in the real UI.
//
// The 15-minute step-up window is simulated here WITHOUT any production backdoor: Playwright answers one batch
// with the server's real refusal body ({code:"MFA_REAUTH_REQUIRED", action:"mfa_step_up_required"}, 403) so the
// client flow (StepUpDialog, pause, Resume) runs, while the authenticator code itself is checked by the real
// server (POST /api/security/step-up). A real expiry (server restart against an aged session) is covered by
// qa-stepup-expiry.spec.ts. Network loss is simulated with route abort + context.setOffline.
qaOnly();
test.use({ actionTimeout: 30000 });
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Administrator desktop flows run on desktop Chromium"));

const STEP_UP_BODY = {
  error: "Sign in again with your authenticator code to make this change.",
  code: "MFA_REAUTH_REQUIRED",
  action: "mfa_step_up_required",
};
const isAssignPost = (url: string, method: string) => method === "POST" && new URL(url).pathname === "/api/assignments";

async function prepareCity(page: Page, count: number, tag: string) {
  const suffix = Date.now().toString().slice(-7);
  const city = `QA ${tag} City ${suffix}`;
  await importSites(
    page,
    Array.from({ length: count }, (_, i) => ({ code: `QA-${tag.toUpperCase()}-${suffix}-${String(i).padStart(3, "0")}`, structure: `QA-${tag.toUpperCase()}-S-${suffix}-${i}`, city, lat: 31 + i / 1000, lon: 46 + i / 1000 })),
    `qa-${tag}.csv`,
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  return city;
}

async function startWholeCity(page: Page, city: string, count: number) {
  await page.locator("aside nav button").filter({ hasText: /^Sites$/ }).click();
  await page.getByRole("combobox", { name: "City", exact: true }).selectOption(city);
  await page.getByRole("button", { name: `Assign whole city (${count})`, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Worker", exact: true }).selectOption({ label: QA_SEED_WORKERS[0].name });
  await dialog.getByLabel("Due date").fill("2026-12-31");
  await dialog.getByRole("button", { name: "Create assignments", exact: true }).click();
}

// Exactly one active assignment per site, all with the chosen worker.
async function expectAssignedOnce(page: Page, city: string, count: number) {
  const visits = await cityVisits(page, city);
  expect(visits.total).toBe(count);
  expect(new Set(visits.items.map((v) => v.code)).size).toBe(count);
  expect(visits.items.every((v) => v.worker_id === QA_SEED_WORKERS[0].id)).toBe(true);
  const inCity = (await faces(page)).filter((f) => f.city === city);
  expect(inCity).toHaveLength(count);
  expect(inCity.every((f) => f.status === "assigned" && f.worker_id === QA_SEED_WORKERS[0].id)).toBe(true);
}

test("step-up required mid-run: the dialog asks for a code, the server accepts it, the same batch is resent once", async ({ page }, testInfo) => {
  test.setTimeout(300000);
  await loginAdmin(page);
  const count = 450; // three batches of up to 200
  const city = await prepareCity(page, count, "StepUp");
  let calls = 0;
  const reached: number[] = [];
  await page.route("**/api/assignments", async (route: Route) => {
    const request = route.request();
    if (!isAssignPost(request.url(), request.method())) return route.continue();
    calls++;
    if (calls === 2) return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify(STEP_UP_BODY) });
    const response = await route.fetch();
    reached.push(response.status());
    return route.fulfill({ response });
  });
  await startWholeCity(page, city, count);
  const stepUp = page.getByRole("dialog", { name: "Confirm it's you" });
  await expect(stepUp).toBeVisible();
  await expect(page.getByText("Waiting for your authenticator code…")).toBeVisible();
  await shot(page, testInfo, "bulk-stepup-dialog");
  // A wrong code first: refused by the server, the dialog stays, the run stays paused.
  await stepUp.getByLabel("Authenticator code").fill("000000");
  const wrong = page.waitForResponse((r) => r.url().endsWith("/api/security/step-up"));
  await stepUp.getByRole("button", { name: "Verify and continue", exact: true }).click();
  expect((await wrong).status()).toBe(422);
  await expect(stepUp.getByRole("alert")).toContainText("That code is not valid");
  await stepUp.getByLabel("Authenticator code").fill(await freshStepUpCode());
  const verified = page.waitForResponse((r) => r.url().endsWith("/api/security/step-up"));
  await stepUp.getByRole("button", { name: "Verify and continue", exact: true }).click();
  expect((await verified).status()).toBe(200);
  await expect(page.getByText(`${count} assignments created`)).toBeVisible();
  // Batch 1, the refused batch 2 (never reached the server), batch 2 resent, batch 3.
  expect(calls).toBe(4);
  expect(reached).toEqual([201, 201, 201]);
  await expectAssignedOnce(page, city, count);
});

test("step-up cancelled: the run pauses, survives a reload, and Resume finishes it without duplicates", async ({ page }, testInfo) => {
  test.setTimeout(300000);
  await loginAdmin(page);
  const count = 250;
  const city = await prepareCity(page, count, "Pause");
  let calls = 0;
  await page.route("**/api/assignments", async (route) => {
    const request = route.request();
    if (!isAssignPost(request.url(), request.method())) return route.continue();
    calls++;
    if (calls === 2) return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify(STEP_UP_BODY) });
    return route.continue();
  });
  await startWholeCity(page, city, count);
  const stepUp = page.getByRole("dialog", { name: "Confirm it's you" });
  await expect(stepUp).toBeVisible();
  await stepUp.getByRole("button", { name: "Not now", exact: true }).click();
  const notice = page.locator("main .notice.warning").filter({ hasText: "Assigning sites did not finish" });
  await expect(notice).toContainText("(1 of 2 batches)");
  await expect(page.getByText(/Paused — you can resume/).first()).toBeVisible();
  let visits = await cityVisits(page, city);
  expect(visits.total).toBe(200);
  await shot(page, testInfo, "bulk-paused-notice");
  // The saved run is in this tab's sessionStorage and survives a reload.
  await page.reload();
  await expect(notice).toContainText("(1 of 2 batches)");
  await page.unroute("**/api/assignments");
  await notice.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.getByText(`${count} of ${count} done`)).toBeVisible();
  await expectAssignedOnce(page, city, count);
  visits = await cityVisits(page, city);
  expect(visits.total).toBe(count);
});

test("connection lost after the server applied a batch: Resume reconciles first and never assigns twice", async ({ page, context }, testInfo) => {
  test.setTimeout(300000);
  await loginAdmin(page);
  const count = 450;
  const city = await prepareCity(page, count, "Offline");
  let calls = 0;
  const reachedServer: string[][] = [];
  await page.route("**/api/assignments", async (route) => {
    const request = route.request();
    if (!isAssignPost(request.url(), request.method())) return route.continue();
    calls++;
    const body = JSON.parse(request.postData() ?? "{}") as { faceIds: string[] };
    if (calls === 2) {
      // The server applies the batch, then the connection drops before the answer arrives.
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      reachedServer.push(body.faceIds);
      await context.setOffline(true);
      return route.abort("internetdisconnected");
    }
    reachedServer.push(body.faceIds);
    return route.continue();
  });
  await startWholeCity(page, city, count);
  const notice = page.locator("main .notice.warning").filter({ hasText: "Assigning sites did not finish" });
  await expect(notice).toBeVisible();
  await expect(page.getByText(/Connection lost — resuming checks what was applied first/).first()).toBeVisible();
  await expect(page.getByText("You are offline.", { exact: false })).toBeVisible();
  await shot(page, testInfo, "bulk-interrupted-offline");
  await context.setOffline(false);
  await page.unroute("**/api/assignments");
  const sent: string[][] = [];
  page.on("request", (r) => {
    if (isAssignPost(r.url(), r.method())) sent.push((JSON.parse(r.postData() ?? "{}") as { faceIds: string[] }).faceIds);
  });
  const statusChecks = page.waitForRequest((r) => r.url().includes("/api/faces/status"));
  await notice.getByRole("button", { name: "Resume", exact: true }).click();
  await statusChecks;
  await expect(notice).toHaveCount(0);
  await expect(page.getByText(`${count} of ${count} done`)).toBeVisible();
  // After resuming only batch 3 was sent: batch 2 was found already applied and not resent.
  expect(sent).toHaveLength(1);
  expect(sent[0]).toHaveLength(50);
  expect(sent[0].some((id) => reachedServer[1].includes(id))).toBe(false);
  await expectAssignedOnce(page, city, count);
});
