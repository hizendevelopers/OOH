import { test, expect, type Page } from "@playwright/test";
import { openFakeCamera } from "../helpers/camera";

// Regression for the intermittent "camera never became ready" failures (field.spec, pending-gps, qa-field).
// With the instrumented helper the failure was caught once: getUserMedia rejected within 30 ms with
// NotReadableError "Could not start video source" (the Chromium fake device refused one start), the page showed
// "Camera unavailable" and the video stayed at readyState 0 until the poll gave up. A phone can see the same
// refusal while another tab or app still holds the camera, so the field page now retries that error itself.
// These tests inject the refusal deterministically in front of the real fake camera.
const password = process.env.IBVS_DEMO_PASSWORD;
test.skip(!password, "Isolated demo credentials are required");
test.use({ actionTimeout: 30000 });

async function failFirstStarts(page: Page, failures: number, name: string) {
  await page.addInitScript(
    ({ failures, name }) => {
      const md = navigator.mediaDevices;
      const original = md.getUserMedia.bind(md);
      const w = window as unknown as { __gumCalls: number };
      w.__gumCalls = 0;
      md.getUserMedia = async (constraints) => {
        w.__gumCalls++;
        if (w.__gumCalls <= failures) throw new DOMException("Could not start video source", name);
        return original(constraints);
      };
    },
    { failures, name },
  );
}
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __gumCalls: number }).__gumCalls);

async function startVisit(page: Page) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill("worker@demo.ibvs.test");
  await page.getByLabel("Password", { exact: true }).fill(password!);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = page.waitForResponse((r) => r.url().endsWith("/api/auth/sign-in/email"));
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const result = await response;
    if (result.status() === 429 && attempt === 0) {
      const seconds = Math.min(60, Math.max(1, Number(result.headers()["retry-after"]) || 60));
      await page.waitForTimeout((seconds + 1) * 1000);
      await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
      continue;
    }
    expect(result.status()).toBe(200);
    break;
  }
  await expect(page).toHaveURL(/\/field$/);
  await expect(page.locator('[data-offline-ready="true"]')).toBeAttached();
  const card = page
    .locator("article.field-visit")
    .filter({ has: page.getByRole("heading", { name: "DEMO-BGD-001", exact: true }) });
  await page.getByRole("button", { name: "Download assignments", exact: true }).click();
  await expect(card.getByText("Saved on this phone for offline use", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Start visit", exact: true }).click();
  await expect(page.getByRole("heading", { name: "DEMO-BGD-001", exact: true })).toBeVisible();
}

test("a transient device refusal (NotReadableError) is retried and the camera still opens", async ({ browser }) => {
  test.setTimeout(120000);
  const context = await browser.newContext({ permissions: ["camera"], viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await failFirstStarts(page, 2, "NotReadableError");
  await startVisit(page);
  await openFakeCamera(page);
  expect(await calls(page)).toBe(3);
  await expect(page.getByText("Camera unavailable", { exact: false })).toHaveCount(0);
  await context.close();
});

test("a refused permission is not retried and is reported", async ({ browser }) => {
  test.setTimeout(120000);
  const context = await browser.newContext({ permissions: ["camera"], viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await failFirstStarts(page, 5, "NotAllowedError");
  await startVisit(page);
  await page.getByRole("button", { name: "Open camera", exact: true }).click();
  await expect(page.getByText("Camera permission denied", { exact: false })).toBeVisible();
  expect(await calls(page)).toBe(1);
  await expect(page.getByRole("button", { name: "Open camera", exact: true })).toBeEnabled();
  await context.close();
});

test("a device that keeps refusing is reported after a bounded number of tries and can be opened again", async ({ browser }) => {
  test.setTimeout(120000);
  const context = await browser.newContext({ permissions: ["camera"], viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await failFirstStarts(page, 3, "NotReadableError");
  await startVisit(page);
  await page.getByRole("button", { name: "Open camera", exact: true }).click();
  await expect(page.getByText("Camera unavailable", { exact: false })).toBeVisible();
  expect(await calls(page)).toBe(3);
  await openFakeCamera(page);
  await context.close();
});
