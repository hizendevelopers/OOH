import { existsSync } from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { loginAdmin } from "./admin-login";
import { cityVisits, faces, headers, importSites, noHorizontalOverflow, qaOnly, shot } from "./qa-helpers";
import { QA_SEED_VISITS, QA_SEED_WORKERS } from "../helpers/qa-constants";

// IBVS-009 browser QA, administrator side: TOTP enrollment and sign-in, every dashboard tab in English (LTR) and
// Arabic (RTL), the paged Visits list, inventory selection across search/filters, and bulk assignment of more
// than 200 sites (several batches), move-city and single-visit reassignment. Desktop Chromium only.
qaOnly();
test.use({ actionTimeout: 30000 });
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Administrator desktop flows run on desktop Chromium"));

const tabsEn = ["Overview", "Sites", "Workers", "Visits", "Submissions", "Activity"];
const tabsAr = ["نظرة عامة", "المواقع", "الموظفون", "الزيارات", "الزيارات المكتملة", "النشاط"];
const navButton = (page: Page, label: string) => page.locator("aside nav button").filter({ hasText: new RegExp(`^${label}(\\d+)?$`) });

test("administrator enrolls an authenticator through Security, then signs in with password + TOTP code", async ({ page, context }, testInfo) => {
  const secretFile = path.join("test-results", "e2e-totp-admin_demo_ibvs_test.json");
  const enrolledBefore = existsSync(secretFile);
  await loginAdmin(page);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  // This spec runs first against a fresh database, so the first sign-in went through enrollment.
  expect(enrolledBefore, "a fresh QA database starts without an enrolled authenticator").toBe(false);
  expect(existsSync(secretFile)).toBe(true);
  const me = await (await page.request.get("/api/me")).json();
  expect(me.role).toBe("admin");
  // A brand-new session: password first, then the authenticator step (no enrollment this time).
  await context.clearCookies();
  // Leave the live workspace first: its own requests would race the navigation.
  await page.goto("about:blank");
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in/);
  await page.getByLabel("Email address").fill("admin@demo.ibvs.test");
  await page.getByLabel("Password", { exact: true }).fill(process.env.IBVS_DEMO_PASSWORD!);
  const signIn = page.waitForResponse((r) => r.url().endsWith("/api/auth/sign-in/email"));
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  expect((await (await signIn).json()).twoFactorRedirect).toBe(true);
  await expect(page.getByLabel("Authenticator code")).toBeVisible();
  await shot(page, testInfo, "admin-totp-step");
  // A wrong code is refused by the server and the workspace stays closed.
  await page.getByLabel("Authenticator code").fill("000000");
  const refused = page.waitForResponse((r) => r.url().endsWith("/api/auth/two-factor/verify-totp"));
  await page.getByRole("button", { name: "Verify and sign in", exact: true }).click();
  expect((await refused).ok()).toBe(false);
  await expect(page).not.toHaveURL(/\/$/);
  await loginAdmin(page);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
});

test("every dashboard tab in English (LTR) and Arabic (RTL)", async ({ page }, testInfo) => {
  test.setTimeout(180000);
  await loginAdmin(page);
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  for (const [i, label] of tabsEn.entries()) {
    await navButton(page, label).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(label);
    // No error notice (the empty alert is Next.js's route announcer).
    await expect(page.locator("main .notice.danger")).toHaveCount(0);
    expect((await noHorizontalOverflow(page)).ok, `no horizontal overflow on ${label}`).toBe(true);
    await shot(page, testInfo, `admin-en-${i + 1}-${label.toLowerCase()}`);
  }
  await page.getByRole("button", { name: "Switch language", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  for (const [i, label] of tabsAr.entries()) {
    await navButton(page, label).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(label);
    // The sidebar sits on the right in RTL.
    const aside = (await page.locator("aside").boundingBox())!;
    const main = (await page.locator("main").boundingBox())!;
    expect(aside.x).toBeGreaterThan(main.x);
    expect((await noHorizontalOverflow(page)).ok, `no horizontal overflow on ${label}`).toBe(true);
    await shot(page, testInfo, `admin-ar-${i + 1}-${tabsEn[i].toLowerCase()}`);
  }
  // The choice is remembered for the next visit.
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.getByRole("button", { name: "تغيير اللغة", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
});

test("Visits list: 100 per page, Load more, open-visit badge, search and city filter run on the server", async ({ page }, testInfo) => {
  test.setTimeout(180000);
  await loginAdmin(page);
  const summary = (await (await page.request.get("/api/assignments/summary")).json()) as {
    total: number;
    open: number;
    cities: { city: string; total: number; open: number }[];
  };
  expect(summary.total).toBeGreaterThan(100);
  expect(summary.total).toBeGreaterThanOrEqual(QA_SEED_VISITS);
  await navButton(page, "Visits").click();
  await expect(page.locator(".nav-count")).toHaveText(String(summary.open));
  const cards = page.locator(".task-card");
  await expect(cards).toHaveCount(100);
  const footer = page.locator(".panel-footer");
  await expect(footer).toContainText(`100 of ${summary.total} records`);
  await expect(page.getByRole("combobox", { name: "City", exact: true }).locator("option").first()).toHaveText(`All cities (${summary.total})`);
  await shot(page, testInfo, "visits-page-1");
  const listRequest = page.waitForRequest((r) => r.url().includes("/api/assignments?") && r.url().includes("cursor="));
  await page.getByRole("button", { name: "Load more", exact: true }).click();
  await listRequest;
  const expected = Math.min(200, summary.total);
  await expect(cards).toHaveCount(expected);
  if (summary.total <= 200) {
    await expect(page.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    await expect(footer).toContainText(`${summary.total} records`);
  }
  // No visit is listed twice across pages.
  const codes = await page.locator(".task-card h3").allTextContents();
  expect(new Set(codes).size).toBe(codes.length);
  await shot(page, testInfo, "visits-after-load-more");

  // Search (server side): one seeded visit by its code.
  const search = page.getByRole("textbox", { name: "Search face ID, city or zone…" });
  const searched = page.waitForResponse((r) => r.url().includes("/api/assignments?") && r.url().toLowerCase().includes("q=qa-f-000007"));
  await search.fill("QA-F-000007");
  await searched;
  await expect(cards).toHaveCount(1);
  await expect(cards.first().locator("h3")).toHaveText("QA-F-000007");
  await expect(page.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
  await search.fill("");

  // City filter (server side): the count matches the summary for that city and every card is in it.
  const basra = summary.cities.find((c) => c.city === "Basra")!;
  expect(basra.total).toBeGreaterThan(0);
  const cityRequest = page.waitForResponse((r) => r.url().includes("/api/assignments?") && r.url().includes("city=Basra"));
  await page.getByRole("combobox", { name: "City", exact: true }).selectOption("Basra");
  await cityRequest;
  await expect(cards).toHaveCount(Math.min(100, basra.total));
  for (const line of await page.locator(".task-card p").allTextContents()) expect(line).toContain("Basra");
  // The visit list has no status filter in this UI: statuses show as badges on each card.
  await expect(page.getByRole("combobox", { name: /status/i })).toHaveCount(0);
  await shot(page, testInfo, "visits-city-basra");
});

test("inventory selection: kept across search and view changes, cleared by city/type filters, Select all replaces it", async ({ page }, testInfo) => {
  test.setTimeout(180000);
  await loginAdmin(page);
  const suffix = Date.now().toString().slice(-7);
  const city = `QA Sel City ${suffix}`;
  const codes = ["A", "B", "C"].map((x) => `QA-SEL-${suffix}-${x}`);
  await importSites(page, codes.map((code, i) => ({ code, structure: `QA-SEL-S-${suffix}-${i}`, city, lat: 33.1 + i / 100, lon: 44.1 + i / 100 })), "qa-selection.csv");
  await page.goto("/");
  await navButton(page, "Sites").click();
  await page.getByRole("button", { name: "Table", exact: true }).click();
  const search = page.getByRole("textbox", { name: "Search face ID, city or zone…" });
  const box = (code: string) => page.getByRole("checkbox", { name: `Select ${code}`, exact: true });
  await search.fill(codes[0]);
  await box(codes[0]).check();
  await search.fill(codes[1]);
  await expect(box(codes[0])).toHaveCount(0);
  await box(codes[1]).check();
  // The selection includes a site the current search hides.
  await expect(page.locator(".selection-bar")).toContainText("2 selected");
  await expect(page.getByRole("button", { name: "Assign visits (2)", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "By city", exact: true }).click();
  await expect(page.locator(".selection-bar")).toContainText("2 selected");
  await page.getByRole("button", { name: "Table", exact: true }).click();
  await search.fill("");
  await shot(page, testInfo, "inventory-selection-2");
  // Changing the location type or the city clears the selection (by design in workspace.tsx).
  await page.getByRole("combobox", { name: "Location type", exact: true }).selectOption("real");
  await expect(page.locator(".selection-bar")).toHaveCount(0);
  await page.getByRole("combobox", { name: "Location type", exact: true }).selectOption("all");
  await search.fill(codes[0]);
  await box(codes[0]).check();
  await search.fill("");
  await page.getByRole("combobox", { name: "City", exact: true }).selectOption(city);
  await expect(page.locator(".selection-bar")).toHaveCount(0);
  // "Select all unassigned faces" selects what the filters show and REPLACES an earlier selection.
  await page.getByRole("combobox", { name: "City", exact: true }).selectOption("");
  await search.fill(codes[2]);
  await box(codes[2]).check();
  await search.fill(`QA-SEL-${suffix}-`);
  await expect(page.getByRole("row").filter({ hasText: `QA-SEL-${suffix}-` })).toHaveCount(3);
  await search.fill(codes[0]);
  await page.getByRole("checkbox", { name: "Select all unassigned faces", exact: true }).check();
  await expect(page.locator(".selection-bar")).toContainText("1 selected");
  await search.fill(codes[1]);
  await box(codes[1]).check();
  await search.fill("");
  await expect(page.locator(".selection-bar")).toContainText("2 selected");
  // Assign the two (A and B; C was dropped by Select all). The form counts what is selected, not what is shown.
  await page.getByRole("button", { name: "Assign visits (2)", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("2 selected");
  await dialog.getByRole("combobox", { name: "Worker", exact: true }).selectOption({ label: QA_SEED_WORKERS[0].name });
  await dialog.getByLabel("Due date").fill("2026-12-31");
  await dialog.getByRole("button", { name: "Create assignments", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const byCode = new Map((await faces(page)).map((f) => [f.code, f]));
  expect(byCode.get(codes[0])!.worker_id).toBe(QA_SEED_WORKERS[0].id);
  expect(byCode.get(codes[1])!.worker_id).toBe(QA_SEED_WORKERS[0].id);
  expect(byCode.get(codes[2])!.status).toBeNull();
});

test("bulk: assign a 250-site city in two batches, move the city's visits, then move one visit back", async ({ page }, testInfo) => {
  test.setTimeout(300000);
  await loginAdmin(page);
  const suffix = Date.now().toString().slice(-7);
  const city = `QA Bulk City ${suffix}`;
  const count = 250;
  // Imported through the real Import inventory dialog.
  const csv = [
    "code,structure_code,city,latitude,longitude",
    ...Array.from({ length: count }, (_, i) => `QA-BULK-${suffix}-${String(i).padStart(3, "0")},QA-BULK-S-${suffix}-${i},${city},${(32 + i / 1000).toFixed(4)},${(45 + i / 1000).toFixed(4)}`),
  ].join("\n");
  await page.getByRole("button", { name: "Import inventory", exact: true }).click();
  await page.getByLabel("CSV contents").fill(csv);
  await page.getByRole("button", { name: "Validate & preview" }).click();
  await expect(page.getByText(`${count} valid rows · 0 errors`)).toBeVisible();
  await page.getByRole("button", { name: "Import valid rows" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const posts: number[] = [];
  page.on("response", (r) => {
    if (r.request().method() === "POST" && new URL(r.url()).pathname === "/api/assignments") posts.push(r.status());
  });
  await navButton(page, "Sites").click();
  await page.getByRole("combobox", { name: "City", exact: true }).selectOption(city);
  await page.getByRole("button", { name: `Assign whole city (${count})`, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(`All ${count} unassigned sites in ${city}`, { exact: true })).toBeVisible();
  await dialog.getByRole("combobox", { name: "Worker", exact: true }).selectOption({ label: QA_SEED_WORKERS[0].name });
  await dialog.getByLabel("Due date").fill("2026-12-31");
  await dialog.getByRole("button", { name: "Create assignments", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText(`${count} assignments created`)).toBeVisible();
  // Two batches of at most 200 sites, both accepted.
  expect(posts).toEqual([201, 201]);
  let visits = await cityVisits(page, city);
  expect(visits.total).toBe(count);
  expect(new Set(visits.items.map((v) => v.code)).size).toBe(count);
  expect(visits.items.every((v) => v.worker_id === QA_SEED_WORKERS[0].id)).toBe(true);
  await shot(page, testInfo, "bulk-assigned-visits");

  // Move every open visit of the city to the second worker (two batches of the move-city operation).
  const moves: number[] = [];
  page.on("response", (r) => {
    if (r.request().method() === "POST" && new URL(r.url()).pathname === "/api/assignments/move-city") moves.push(r.status());
  });
  await navButton(page, "Visits").click();
  await page.getByRole("combobox", { name: "City", exact: true }).selectOption(city);
  await page.getByRole("button", { name: `Move city visits (${count})`, exact: true }).click();
  const move = page.getByRole("dialog");
  await expect(move).toContainText(`${count} visits that can move`);
  await move.getByRole("combobox", { name: "New worker", exact: true }).selectOption({ label: QA_SEED_WORKERS[1].name });
  await move.getByRole("button", { name: "Move visits", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText(`${count} visits moved.`)).toBeVisible();
  expect(moves).toEqual([200, 200]);
  visits = await cityVisits(page, city);
  expect(visits.total).toBe(count);
  expect(visits.items.every((v) => v.worker_id === QA_SEED_WORKERS[1].id)).toBe(true);

  // Reassign a single visit from its detail view.
  await page.locator(".task-card").first().click();
  await page.getByRole("button", { name: "Move to another worker", exact: true }).click();
  const single = page.getByRole("dialog");
  const code = (await single.locator("bdi").first().textContent())!.trim();
  await single.getByRole("combobox", { name: "New worker", exact: true }).selectOption({ label: QA_SEED_WORKERS[0].name });
  await single.getByRole("button", { name: "Move visit", exact: true }).click();
  await expect(page.getByText("Visit moved to the other worker.")).toBeVisible();
  visits = await cityVisits(page, city);
  expect(visits.total).toBe(count);
  expect(visits.items.filter((v) => v.worker_id === QA_SEED_WORKERS[0].id).map((v) => v.code)).toEqual([code]);
  expect(visits.items.filter((v) => v.worker_id === QA_SEED_WORKERS[1].id)).toHaveLength(count - 1);
  // The administrator's API refuses a cross-origin bulk call.
  expect((await page.request.post("/api/assignments/move-city", { headers: { ...headers, Origin: "https://evil.invalid" }, data: {} })).status()).toBe(403);
  await shot(page, testInfo, "bulk-after-moves");
});
