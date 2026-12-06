import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { loginAdmin } from "./admin-login";
import { dueDate, faces, headers, importSites, qaOnly, shot, signInWorker, workerId } from "./qa-helpers";
import { baghdadExifText, jpegWithExif } from "../helpers/exif-jpeg";
import { heicWithExif } from "../helpers/heic-exif";

// IBVS-009 browser QA, field and review side (desktop Chromium with a fake camera and emulated geolocation):
// worker sign-in and task list, camera capture at the site and far from it, gallery originals (JPEG with EXIF GPS,
// JPEG without GPS, HEIC), submission, supervisor review with evidence rendering and dual control, session expiry
// and the offline queue. Emulation is not a physical phone: camera frames are Chromium's synthetic stream, GPS is
// whatever the test sets, and gallery files are generated fixtures.
//
// HEIC: the only HEVC fixture is 128x96. Before BUG-01 was fixed such an original was accepted; after the fix it
// is rejected as too small. Set IBVS_EXPECT_BUG01_FIX=false when running against a base without the fix.
qaOnly();
test.use({ actionTimeout: 30000 });
test.describe.configure({ mode: "serial" });
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Field flows with a fake camera run on desktop Chromium"));
const bug01Fixed = process.env.IBVS_EXPECT_BUG01_FIX !== "false";

const suffix = Date.now().toString().slice(-6);
const site = (tag: string, n: number) => ({
  code: `QA-FLD-${tag}-${suffix}`,
  structure: `QA-FLD-S${n}-${suffix}`,
  city: "QA Field City",
  lat: Number((33.33 + n / 100).toFixed(4)),
  lon: Number((44.4 + n / 100).toFixed(4)),
});
const CAM = site("CAM", 0);
const FAR = site("FAR", 1);
const GAL = site("GAL", 2);
// Same structure as GAL, never visited: makes GAL an "adjacent faces" case that needs a second supervisor.
const GAL2 = { ...site("GAL2", 2), code: `QA-FLD-GAL2-${suffix}` };
const NOGPS = site("NOGPS", 3);
const HEIC = site("HEIC", 4);
const OFF = site("OFF", 5);
const ADV = site("ADV", 6);
const assigned = [CAM, FAR, GAL, NOGPS, HEIC, OFF, ADV];

async function openVisit(page: Page, code: string) {
  await expect(page.locator('[data-offline-ready="true"]')).toBeAttached();
  await page.getByRole("button", { name: "Download assignments", exact: true }).click();
  const card = page.locator("article.field-visit").filter({ has: page.getByRole("heading", { name: code, exact: true }) });
  await expect(card.getByText("Saved on this phone for offline use", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Start visit", exact: true }).click();
  await expect(page.getByRole("heading", { name: code, exact: true })).toBeVisible();
}
async function openCamera(page: Page) {
  await page.getByRole("button", { name: "Open camera", exact: true }).click();
  await expect.poll(() => page.locator("video").evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
}
async function captureAt(page: Page, context: BrowserContext, at: { lat: number; lon: number }, expectedSaved: number) {
  // A fresh reading for every photo (the policy refuses readings older than 30 s).
  await context.setGeolocation({ latitude: at.lat, longitude: at.lon, accuracy: 8 });
  await page.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(page.getByText("Photo saved", { exact: true })).toHaveCount(expectedSaved);
}
async function pickFromGallery(page: Page, file: { name: string; mimeType: string; buffer: Buffer }) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose from gallery", exact: true }).click();
  await (await chooser).setFiles(file);
}
async function finishAndSubmit(page: Page) {
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("button", { name: "Blank face", exact: true }).click();
  await page.getByRole("button", { name: "Submit visit", exact: true }).click();
}
const exifNow = () => baghdadExifText(Date.now() - 60000);
const jpeg = (lat: number | null, lon: number | null, width = 640, height = 480) =>
  jpegWithExif({ lat, lon, dateTime: exifNow(), offset: "+03:00", width, height });

let worker: Page;
let workerContext: BrowserContext;

test("setup: administrator imports six field sites and assigns them to the DEMO worker", async ({ page }) => {
  await loginAdmin(page);
  await importSites(page, [...assigned, GAL2], "qa-field.csv");
  const byCode = new Map((await faces(page)).map((f) => [f.code, f]));
  const w = await workerId(page, "worker@demo.ibvs.test");
  const response = await page.request.post("/api/assignments", {
    headers,
    data: { faceIds: assigned.map((s) => byCode.get(s.code)!.id), workerId: w.id, dueDate: dueDate() },
  });
  expect(response.status()).toBe(201);
});

test("worker signs in, sees only own tasks, captures at the site with the camera and submits", async ({ browser }, testInfo) => {
  test.setTimeout(180000);
  workerContext = await browser.newContext({ permissions: ["camera", "geolocation"], viewport: { width: 390, height: 844 } });
  worker = await workerContext.newPage();
  await signInWorker(worker, "worker@demo.ibvs.test");
  for (const s of assigned) await expect(worker.getByRole("heading", { name: s.code, exact: true })).toBeVisible();
  await expect(worker.getByRole("heading", { name: GAL2.code, exact: true })).toHaveCount(0);
  expect((await worker.request.get("/api/inventory")).status()).toBe(403);
  await shot(worker, testInfo, "worker-task-list");
  await openVisit(worker, CAM.code);
  await openCamera(worker);
  await captureAt(worker, workerContext, CAM, 1);
  await expect(worker.getByText("Location at capture:", { exact: false }).first()).toBeVisible();
  await captureAt(worker, workerContext, CAM, 2);
  await worker.getByRole("button", { name: "Add an angle photo", exact: true }).click();
  await captureAt(worker, workerContext, CAM, 3);
  await shot(worker, testInfo, "worker-camera-3-photos");
  await finishAndSubmit(worker);
  await expect(worker.getByText("Submitted — waiting for review", { exact: true }).first()).toBeVisible();
});

test("camera capture far from the site is flagged on the phone and refused by the server", async ({}, testInfo) => {
  test.setTimeout(180000);
  const far = { lat: FAR.lat + 0.1, lon: FAR.lon + 0.1 }; // about 14 km away
  await worker.goto("/field");
  await openVisit(worker, FAR.code);
  await openCamera(worker);
  await captureAt(worker, workerContext, far, 1);
  await expect(worker.getByText("You seem to be too far from this billboard", { exact: false }).first()).toBeVisible();
  await captureAt(worker, workerContext, far, 2);
  await worker.getByRole("button", { name: "Add an angle photo", exact: true }).click();
  await captureAt(worker, workerContext, far, 3);
  await shot(worker, testInfo, "worker-far-warning");
  let begun = 0;
  const watch = (r: { method(): string; url(): string }) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/inspections") begun++;
  };
  worker.on("request", watch);
  await finishAndSubmit(worker);
  // The phone refuses to send: a too-far alert, nothing goes to the server, the photos stay as a draft.
  await expect(worker.getByRole("alert").filter({ hasText: "You seem to be too far from this billboard" })).toBeVisible();
  await expect(worker.getByText("Photo remains saved as a draft.", { exact: false }).first()).toBeVisible();
  await expect(worker.getByText("Submitted — waiting for review", { exact: true })).toHaveCount(0);
  await shot(worker, testInfo, "worker-far-refused");
  worker.off("request", watch);
  expect(begun).toBe(0);
  // The server enforces the same rule on its own: a camera visit claiming the far reading is refused.
  const task = ((await (await worker.request.get("/api/assignments")).json()) as { code: string; id: string; assignment_id: string; version: number }[]).find((t) => t.code === FAR.code)!;
  const at = new Date().toISOString();
  const forged = await worker.request.post("/api/inspections", {
    headers,
    data: {
      operationId: crypto.randomUUID(),
      assignmentId: task.assignment_id,
      faceId: task.id,
      faceCode: task.code,
      assignmentVersion: task.version,
      challengeId: null,
      photos: ["front", "wide", "angle_1"].map((kind, i) => ({
        kind,
        sha256: String(i).repeat(64),
        bytes: 1000,
        capturedAt: at,
        captureMode: "online_unchallenged",
        source: "camera",
        gps: { status: "ok", latitude: far.lat, longitude: far.lon, accuracy: 8, observedAt: at },
      })),
    },
  });
  expect(forged.status()).toBeGreaterThanOrEqual(400);
  expect(forged.status()).toBeLessThan(500);
  testInfo.annotations.push({ type: "server-refusal", description: `${forged.status()} ${(await forged.text()).slice(0, 200)}` });
});

test("gallery originals with EXIF GPS at the site are verified by the server and the visit is received", async ({}, testInfo) => {
  test.setTimeout(180000);
  await worker.goto("/field");
  await openVisit(worker, GAL.code);
  await pickFromGallery(worker, { name: "IMG_1001.jpg", mimeType: "image/jpeg", buffer: await jpeg(GAL.lat + 0.00002, GAL.lon) });
  await expect(worker.getByText("Original photo selected. Location and date are checked by the server after upload.")).toBeVisible();
  await expect(worker.getByText("Photo saved", { exact: true })).toHaveCount(1);
  await pickFromGallery(worker, { name: "IMG_1002.jpg", mimeType: "image/jpeg", buffer: await jpeg(GAL.lat + 0.00004, GAL.lon) });
  await expect(worker.getByText("Photo saved", { exact: true })).toHaveCount(2);
  await worker.getByRole("button", { name: "Add an angle photo", exact: true }).click();
  await pickFromGallery(worker, { name: "IMG_1003.jpg", mimeType: "image/jpeg", buffer: await jpeg(GAL.lat + 0.00006, GAL.lon) });
  await expect(worker.getByText("Photo saved", { exact: true })).toHaveCount(3);
  await expect(worker.getByText("Gallery original", { exact: false }).first()).toBeVisible();
  await shot(worker, testInfo, "worker-gallery-3-photos");
  await finishAndSubmit(worker);
  await expect(worker.getByText("Submitted — waiting for review", { exact: true }).first()).toBeVisible();
});

test("a gallery photo without GPS EXIF is warned about on the phone and rejected by the server with a message", async ({}, testInfo) => {
  test.setTimeout(180000);
  await worker.goto("/field");
  await openVisit(worker, NOGPS.code);
  await openCamera(worker);
  await captureAt(worker, workerContext, NOGPS, 1);
  await captureAt(worker, workerContext, NOGPS, 2);
  await worker.getByRole("button", { name: "Add an angle photo", exact: true }).click();
  // Picked into the angle slot: for the front slot the advisory is not shown (see the next test).
  await pickFromGallery(worker, { name: "IMG_2001.jpg", mimeType: "image/jpeg", buffer: await jpeg(null, null) });
  await expect(worker.getByText("Photo saved", { exact: true })).toHaveCount(3);
  await expect(worker.getByText("This photo has no location.", { exact: false }).first()).toBeVisible();
  await shot(worker, testInfo, "worker-gallery-no-gps-warning");
  await finishAndSubmit(worker);
  await expect(worker.getByText("The server rejected a gallery photo. Replace it with the original from your gallery, then submit again.").first()).toBeVisible();
  const steps = worker.getByRole("navigation", { name: "Visit steps" });
  await steps.getByRole("button", { name: "Photos", exact: true }).click();
  await expect(worker.getByText("Server verification: Rejected", { exact: false }).first()).toBeVisible();
  await expect(worker.getByText("Submitted — waiting for review", { exact: true })).toHaveCount(0);
  await shot(worker, testInfo, "worker-gallery-no-gps-rejected");
});

// QA-BUG-01 (found by this suite): the gallery advisory (no location / no date / too small) is shown only while the
// photo's own slot is selected, and saving a FRONT photo moves the selection to Wide at once
// (apps/web/src/field/capture.tsx save(): setKind("wide"); the notice renders only when galleryNotice.kind === kind).
// A worker therefore never sees the advisory for a front gallery photo. Expected to fail until fixed.
test("gallery advisory is visible after picking a FRONT photo without GPS (known bug, expected to fail)", async ({}, testInfo) => {
  test.fail(true, "QA-BUG-01: the front-slot gallery advisory disappears because the slot switches to Wide on save");
  test.setTimeout(90000);
  await worker.goto("/field");
  await openVisit(worker, ADV.code);
  await pickFromGallery(worker, { name: "IMG_4001.jpg", mimeType: "image/jpeg", buffer: await jpeg(null, null) });
  await expect(worker.getByText("Photo saved", { exact: true })).toHaveCount(1);
  await shot(worker, testInfo, "worker-front-gallery-advisory-missing");
  await expect(worker.getByText("This photo has no location.", { exact: false }).first()).toBeVisible({ timeout: 5000 });
});

test("HEIC gallery original (synthetic 128x96 HEVC with EXIF GPS): server outcome matches the 320 px rule", async ({}, testInfo) => {
  test.setTimeout(180000);
  await worker.goto("/field");
  await openVisit(worker, HEIC.code);
  const heic = await heicWithExif({ lat: HEIC.lat + 0.00002, lon: HEIC.lon, dateTime: exifNow() });
  await pickFromGallery(worker, { name: "IMG_3001.HEIC", mimeType: "image/heic", buffer: heic });
  await expect(worker.getByText("Photo saved", { exact: true })).toHaveCount(1);
  await pickFromGallery(worker, { name: "IMG_3002.jpg", mimeType: "image/jpeg", buffer: await jpeg(HEIC.lat + 0.00004, HEIC.lon) });
  await worker.getByRole("button", { name: "Add an angle photo", exact: true }).click();
  await pickFromGallery(worker, { name: "IMG_3003.jpg", mimeType: "image/jpeg", buffer: await jpeg(HEIC.lat + 0.00006, HEIC.lon) });
  await expect(worker.getByText("Photo saved", { exact: true })).toHaveCount(3);
  await shot(worker, testInfo, "worker-heic-picked");
  await finishAndSubmit(worker);
  if (bug01Fixed) {
    await expect(worker.getByText("The server rejected a gallery photo.", { exact: false }).first()).toBeVisible();
    await worker.getByRole("navigation", { name: "Visit steps" }).getByRole("button", { name: "Photos", exact: true }).click();
    await expect(worker.getByText(/This photo is too small \(128[x×]96\)/).first()).toBeVisible();
  } else {
    await expect(worker.getByText("Submitted — waiting for review", { exact: true }).first()).toBeVisible();
  }
  await shot(worker, testInfo, "worker-heic-outcome");
});

test("supervisor review: evidence renders, the first approval needs an independent second supervisor", async ({ page, browser }, testInfo) => {
  test.setTimeout(300000);
  await loginAdmin(page);
  await page.goto("/review");
  await expect(page.getByRole("heading", { name: "Review center", level: 1 })).toBeVisible();
  const item = page.locator(".review-queue-item").filter({ hasText: GAL.code });
  await item.click();
  await expect(page.getByRole("button", { name: "Enlarge front photograph", exact: true })).toBeVisible();
  await expect.poll(() => page.locator(".review-photo img").evaluateAll((imgs) => imgs.length > 0 && imgs.every((i) => (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
  await shot(page, testInfo, "review-gallery-evidence");
  await page.getByRole("tab", { name: "Risk analysis", exact: true }).click();
  await expect(page.getByText("Nearby faces require identity disambiguation", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Evidence", exact: true }).click();
  const queue = (await (await page.request.get("/api/reviews")).json()) as { id: string; code?: string; state: string }[];
  const decide = async (p: Page, reason: string) => {
    await p.getByLabel("Decision reason (required)").fill(reason);
    await p.getByLabel("I confirmed the exact billboard face, its structure and surroundings.").check();
    await p.getByLabel("I reviewed the anomalies and supporting evidence.").check();
    await p.getByRole("button", { name: "Record decision", exact: true }).click();
  };
  await decide(page, "Gallery originals match the registered face");
  await expect(page.getByRole("status")).toContainText("Saved on server");
  const id = queue.find((q) => q.code === GAL.code)?.id;
  expect(id).toBeTruthy();
  const stateOf = async (p: Page) => ((await (await p.request.get(`/api/reviews/${id}`)).json()) as { review: { state: string } }).review.state;
  // Adjacent faces: one approval is not enough, the case waits for an independent supervisor.
  expect(await stateOf(page)).toBe("ambiguous");
  // The same supervisor cannot also give the independent second approval.
  await decide(page, "Repeat approval by the same supervisor");
  await expect(page.getByRole("alert").filter({ hasText: "Another supervisor" })).toBeVisible();
  const second = await browser.newContext();
  const reviewer = await second.newPage();
  await loginAdmin(reviewer, "reviewer2@demo.ibvs.test");
  await reviewer.goto("/review");
  await reviewer.getByLabel("Status", { exact: true }).selectOption("ambiguous");
  await reviewer.locator(".review-queue-item").filter({ hasText: GAL.code }).click();
  await decide(reviewer, "Independent supervisor confirms the exact face");
  await expect(reviewer.getByRole("status")).toContainText("Saved on server");
  await shot(reviewer, testInfo, "review-second-supervisor");
  expect(await stateOf(reviewer)).toBe("approved");
  await second.close();
});

test("supervisor review of the HEIC visit renders the server preview (only when HEIC was accepted)", async ({ page }, testInfo) => {
  test.skip(bug01Fixed, "After BUG-01 the only HEVC fixture (128x96) is rejected at upload, so no HEIC visit reaches review");
  await loginAdmin(page);
  await page.goto("/review");
  await page.locator(".review-queue-item").filter({ hasText: HEIC.code }).click();
  await expect.poll(() => page.locator(".review-photo img").evaluateAll((imgs) => imgs.length > 0 && imgs.every((i) => (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
  const sources = await page.locator(".review-photo img").evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).src));
  expect(sources.some((s) => s.includes("variant=preview"))).toBe(true);
  const preview = sources.find((s) => s.includes("variant=preview"))!;
  const response = await page.request.get(preview);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("image/jpeg");
  await shot(page, testInfo, "review-heic-preview");
});

test("worker offline: photos queue on the phone and send when the connection returns", async ({}, testInfo) => {
  test.setTimeout(180000);
  await worker.goto("/field");
  await openVisit(worker, OFF.code);
  await openCamera(worker);
  await workerContext.setOffline(true);
  await captureAt(worker, workerContext, OFF, 1);
  await captureAt(worker, workerContext, OFF, 2);
  await worker.getByRole("button", { name: "Add an angle photo", exact: true }).click();
  await captureAt(worker, workerContext, OFF, 3);
  await expect(worker.getByText("Taken offline", { exact: true })).toHaveCount(3);
  await finishAndSubmit(worker);
  await expect(worker.getByText("Waiting to send", { exact: true }).first()).toBeVisible();
  await shot(worker, testInfo, "worker-offline-queued");
  await worker.reload();
  await expect(worker.getByText("Waiting to send", { exact: true }).first()).toBeVisible();
  await workerContext.setOffline(false);
  await expect(worker.getByText("Submitted — waiting for review", { exact: true }).first()).toBeVisible();
});

test("session expiry: cleared cookies send the administrator to sign-in and lock the worker's API", async ({ page, context }, testInfo) => {
  await loginAdmin(page);
  await context.clearCookies();
  await page.goto("about:blank");
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in/);
  await page.goto("/review");
  await expect(page).toHaveURL(/\/sign-in/);
  await workerContext.clearCookies();
  expect((await worker.request.get("/api/assignments")).status()).toBe(401);
  await worker.goto("/field");
  await expect(worker.getByRole("link", { name: /Sign in/ }).first()).toBeVisible();
  await shot(worker, testInfo, "worker-session-expired");
  await workerContext.close();
});
