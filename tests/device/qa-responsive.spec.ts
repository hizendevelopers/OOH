import { test, expect, type Page, type TestInfo } from "@playwright/test";
import { loginAdmin } from "../e2e/admin-login";
import { noHorizontalOverflow, qaOnly, shot, signInWorker } from "../e2e/qa-helpers";

// IBVS-009 responsive layouts: the main screens on each project's emulated device (desktop Chromium 1280x720,
// Pixel 7 in Chromium, iPhone 13 in WebKit), with a full-page screenshot and a check that nothing scrolls
// sideways (document.scrollingElement.scrollWidth <= innerWidth). Emulation only, not physical phones.
qaOnly();
test.use({ actionTimeout: 30000 });

async function check(page: Page, testInfo: TestInfo, name: string) {
  const overflow = await noHorizontalOverflow(page);
  await shot(page, testInfo, name);
  expect(overflow.ok, `${name}: scrollWidth ${overflow.scrollWidth} > innerWidth ${overflow.innerWidth}`).toBe(true);
}

test("sign-in, field workspace and an open visit fit the screen", async ({ page }, testInfo) => {
  test.setTimeout(180000);
  await page.goto("/sign-in");
  await expect(page.getByLabel("Email address")).toBeVisible();
  await check(page, testInfo, "sign-in");
  await signInWorker(page, "worker@demo.ibvs.test");
  await check(page, testInfo, "field-list-en");
  const open = page.getByRole("button", { name: /^(Start visit|Continue visit)$/ });
  await page.locator("article.field-visit").filter({ has: open }).first().getByRole("button", { name: /^(Start visit|Continue visit)$/ }).click();
  await expect(page.getByRole("button", { name: "Choose from gallery", exact: true })).toBeVisible();
  await check(page, testInfo, "field-visit-en");
  await page.getByRole("button", { name: "Switch language", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await check(page, testInfo, "field-visit-ar");
  await page.getByRole("button", { name: "تغيير اللغة", exact: true }).click();
});

test("administrator overview, sites, visits and review center fit the screen", async ({ page }, testInfo) => {
  test.setTimeout(240000);
  await loginAdmin(page);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await check(page, testInfo, "admin-overview-en");
  const mobile = (page.viewportSize()?.width ?? 1280) < 700;
  const go = async (label: string) => {
    if (mobile) await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.locator("aside nav button").filter({ hasText: new RegExp(`^${label}(\\d+)?$`) }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(label);
  };
  if (mobile) await expect(page.locator("aside")).toBeHidden();
  await go("Sites");
  await check(page, testInfo, "admin-sites-en");
  await go("Visits");
  await check(page, testInfo, "admin-visits-en");
  await page.getByRole("button", { name: "Switch language", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await check(page, testInfo, "admin-visits-ar");
  await page.getByRole("button", { name: "تغيير اللغة", exact: true }).click();
  await page.goto("/review");
  await expect(page.getByRole("heading", { name: "Review center", level: 1 })).toBeVisible();
  await check(page, testInfo, "review-center-en");
});
