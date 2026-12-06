import { test, expect, type Page } from "@playwright/test";
import sharp from "sharp";

// Gallery pick on phone browsers (iPhone Safari profile and Android Chrome profile).
// Needs the isolated demo worker account, like field.spec.ts.
const password = process.env.IBVS_DEMO_PASSWORD;
test.skip(!password, "Isolated demo credentials are required");

async function signIn(page: Page) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill("worker@demo.ibvs.test");
  await page.getByLabel("Password", { exact: true }).fill(password!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/field$/);
  await expect(page.getByRole("heading", { name: "Field workspace", exact: true })).toBeVisible();
}

test("a gallery photo without location shows guidance, and is kept for the server to judge", async ({ page }) => {
  test.setTimeout(180000);
  await signIn(page);
  await page.getByRole("button", { name: "Download assignments", exact: true }).click();
  await page.locator("article.field-visit").first().getByRole("button", { name: "Start visit", exact: true }).click();
  // A plain JPEG has no EXIF location, like a screenshot or a copy stripped by the picker.
  const jpeg = await sharp({ create: { width: 640, height: 480, channels: 3, background: "#777" } }).jpeg().toBuffer();
  await page.locator('input[type="file"]').setInputFiles({ name: "IMG_9999.jpg", mimeType: "image/jpeg", buffer: jpeg });
  // The advisory for the front photo: still shown after the selection moves on to Wide, naming the front photo.
  const advisory = page.getByRole("status").filter({ hasText: /This photo has no location\.|هذه الصورة لا تحتوي على موقع/ });
  await expect(advisory).toBeVisible();
  // Playwright's WebKit build on Windows cannot store Blobs in IndexedDB, so the photo is never saved there: the
  // selection does not move on and the kept-for-the-server checks cannot pass. Real Safari (and Playwright WebKit on
  // Linux/macOS) store them, so the skip is limited to WebKit on Windows, after the advisory itself was checked.
  test.skip(
    test.info().project.use.browserName === "webkit" && process.platform === "win32",
    "Playwright WebKit on Windows cannot store Blobs in IndexedDB",
  );
  // Saved, the selection moved on to Wide, and the advisory names the front photo it is about.
  await expect(advisory).toContainText(/Gallery photo check: Front photograph|فحص صورة المعرض: صورة أمامية/);
  await expect(page.getByText("Gallery original", { exact: false }).first()).toBeVisible();
});
