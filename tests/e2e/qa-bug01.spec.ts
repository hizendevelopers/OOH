import { test, expect, type Page } from "@playwright/test";
import { loginAdmin } from "./admin-login";
import { dueDate, faces, headers, importSites, qaOnly, shot, signInWorker, workerId } from "./qa-helpers";
import { baghdadExifText, jpegWithExif } from "../helpers/exif-jpeg";

// @bug01 BUG-01: a gallery original whose shorter side is under 320 px must be rejected at upload with a bilingual
// message; a 640x480 original with the same valid EXIF GPS is accepted. Expected to FAIL on a base without the fix.
//   npx tsx tests/helpers/run-isolated-e2e.ts --seed qa -- tests/e2e/qa-bug01.spec.ts --project=chromium --grep @bug01
qaOnly();
test.use({ actionTimeout: 30000 });
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Desktop Chromium only"));

const suffix = Date.now().toString().slice(-6);
const SMALL = { code: `QA-B01-SMALL-${suffix}`, structure: `QA-B01-S1-${suffix}`, city: "QA Bug01 City", lat: 33.21, lon: 44.21 };
const LARGE = { code: `QA-B01-LARGE-${suffix}`, structure: `QA-B01-S2-${suffix}`, city: "QA Bug01 City", lat: 33.23, lon: 44.23 };

async function galleryVisit(page: Page, code: string, lat: number, lon: number, width: number, height: number) {
  await page.goto("/field");
  await expect(page.locator('[data-offline-ready="true"]')).toBeAttached();
  await page.getByRole("button", { name: "Download assignments", exact: true }).click();
  const card = page.locator("article.field-visit").filter({ has: page.getByRole("heading", { name: code, exact: true }) });
  await card.getByRole("button", { name: "Start visit", exact: true }).click();
  const when = baghdadExifText(Date.now() - 60000);
  for (const [i, kind] of ["front", "wide", "angle"].entries()) {
    if (kind === "angle") await page.getByRole("button", { name: "Add an angle photo", exact: true }).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Choose from gallery", exact: true }).click();
    // Only the front photo has the size under test; the others are ordinary 640x480 originals.
    const [w, h] = i === 0 ? [width, height] : [640, 480];
    await (await chooser).setFiles({ name: `IMG_${i}.jpg`, mimeType: "image/jpeg", buffer: await jpegWithExif({ lat: lat + i * 0.00002, lon, dateTime: when, offset: "+03:00", width: w, height: h }) });
    await expect(page.getByText("Photo saved", { exact: true })).toHaveCount(i + 1);
  }
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("button", { name: "Blank face", exact: true }).click();
  await page.getByRole("button", { name: "Submit visit", exact: true }).click();
}

test("@bug01 gallery original under 320 px is rejected at upload with a message; 640x480 is accepted", async ({ page, browser }, testInfo) => {
  test.setTimeout(240000);
  await loginAdmin(page);
  await importSites(page, [SMALL, LARGE], "qa-bug01.csv");
  const byCode = new Map((await faces(page)).map((f) => [f.code, f]));
  const w = await workerId(page, "worker2@demo.ibvs.test");
  expect((await page.request.post("/api/assignments", { headers, data: { faceIds: [byCode.get(SMALL.code)!.id, byCode.get(LARGE.code)!.id], workerId: w.id, dueDate: dueDate() } })).status()).toBe(201);

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const field = await context.newPage();
  await signInWorker(field, "worker2@demo.ibvs.test");

  // 400x240: shorter side 240 px.
  await galleryVisit(field, SMALL.code, SMALL.lat, SMALL.lon, 400, 240);
  await expect(field.getByText("The server rejected a gallery photo.", { exact: false }).first()).toBeVisible({ timeout: 60000 });
  await field.getByRole("navigation", { name: "Visit steps" }).getByRole("button", { name: "Photos", exact: true }).click();
  await expect(field.getByText(/This photo is too small \(400[x×]240\)/).first()).toBeVisible();
  await expect(field.getByText("Submitted — waiting for review", { exact: true })).toHaveCount(0);
  await shot(field, testInfo, "bug01-small-rejected-en");
  // The same explanation in Arabic.
  await field.getByRole("button", { name: "Switch language", exact: true }).click();
  await expect(field.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(field.getByText("320", { exact: false }).first()).toBeVisible();
  await shot(field, testInfo, "bug01-small-rejected-ar");
  await field.getByRole("button", { name: "تغيير اللغة", exact: true }).click();

  // 640x480 with the same kind of EXIF: accepted and received.
  await galleryVisit(field, LARGE.code, LARGE.lat, LARGE.lon, 640, 480);
  await expect(field.getByText("Submitted — waiting for review", { exact: true }).first()).toBeVisible({ timeout: 60000 });
  await shot(field, testInfo, "bug01-large-accepted");
  await context.close();
});
