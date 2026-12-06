// Helpers for the IBVS-009 browser QA specs (tests/e2e/qa-*.spec.ts, tests/device/qa-*.spec.ts).
// They run only against the isolated QA database: npx tsx tests/helpers/run-isolated-e2e.ts --seed qa -- <specs>
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { totpAt } from "./admin-login";
import { ORIGIN } from "./base-url";

export const password = process.env.IBVS_DEMO_PASSWORD;
export const isQaRun = Boolean(password) && process.env.IBVS_E2E_SEED === "qa";
export function qaOnly() {
  test.skip(!isQaRun, "Runs against the isolated QA database (run-isolated-e2e.ts --seed qa)");
}
export const headers = { Origin: ORIGIN, "content-type": "application/json" };
export const dueDate = () => new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);

// Evidence screenshots kept apart from Playwright's per-test output: test-results/qa-shots/<project>/<name>.png.
export async function shot(page: Page, testInfo: TestInfo, name: string, fullPage = true) {
  const dir = path.join("test-results", "qa-shots", testInfo.project.name);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.png`);
  // Browsers cap a screenshot at 32767 device pixels per side (a long Visits list at 3x on the iPhone 13 exceeds
  // it); such a page is captured at viewport size. The overflow check measures the whole document either way.
  const tooTall = await page.evaluate(() => (document.scrollingElement ?? document.documentElement).scrollHeight * window.devicePixelRatio > 32000);
  await page.screenshot({ path: file, fullPage: fullPage && !tooTall });
  await testInfo.attach(name, { path: file, contentType: "image/png" });
}

export async function noHorizontalOverflow(page: Page) {
  return page.evaluate(() => {
    const el = document.scrollingElement ?? document.documentElement;
    return { scrollWidth: el.scrollWidth, innerWidth: window.innerWidth, ok: el.scrollWidth <= window.innerWidth };
  });
}

// Password sign-in for workers (no second factor). Honours the shared sign-in limiter's Retry-After.
export async function signInWorker(page: Page, email: string, secret = password!) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.goto("/sign-in");
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(secret);
    const response = page.waitForResponse((r) => r.url().endsWith("/api/auth/sign-in/email"));
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const result = await response;
    if (result.status() === 429 && attempt < 3) {
      await page.waitForTimeout((Math.min(60, Math.max(1, Number(result.headers()["retry-after"]) || 60)) + 1) * 1000);
      continue;
    }
    expect(result.status()).toBe(200);
    await expect(page).toHaveURL(/\/field$/);
    await expect(page.getByRole("heading", { name: "Field workspace", exact: true })).toBeVisible();
    return;
  }
  throw new Error("Sign-in refused repeatedly");
}

// A current authenticator code for a step-up. A code already used for a step-up is refused for 180 s, so each
// call waits for a 30-second window not used before in this worker process.
const usedWindows = new Set<number>();
export async function freshStepUpCode(email = "admin@demo.ibvs.test") {
  const file = path.join(process.cwd(), "test-results", `e2e-totp-${email.replace(/[^a-z0-9]/gi, "_")}.json`);
  const secret = JSON.parse(await readFile(file, "utf8")).secret as string;
  // Stay clear of the last 3 s of a window so the code is still current when the server checks it.
  for (;;) {
    const now = Date.now();
    const windowIndex = Math.floor(now / 30000);
    if (!usedWindows.has(windowIndex) && now % 30000 < 27000) {
      usedWindows.add(windowIndex);
      return totpAt(secret, now);
    }
    await new Promise((r) => setTimeout(r, 30000 - (now % 30000) + 500));
  }
}

export async function importSites(page: Page, rows: { code: string; structure: string; city: string; lat: number; lon: number; uncertainty?: number }[], sourceName: string) {
  const csv = [
    "code,structure_code,city,latitude,longitude,uncertainty_m",
    ...rows.map((r) => `${r.code},${r.structure},${r.city},${r.lat},${r.lon},${r.uncertainty ?? 10}`),
  ].join("\n");
  const response = await page.request.post("/api/inventory/import", { headers, data: { csv, sourceName } });
  expect(response.status(), await response.text()).toBe(200);
}

export type Face = { id: string; code: string; city: string; status: string | null; worker_id: string | null };
export async function faces(page: Page) {
  return (await (await page.request.get("/api/inventory")).json()) as Face[];
}
export async function workerId(page: Page, email: string) {
  const list = (await (await page.request.get("/api/workers")).json()) as { id: string; email: string; name: string }[];
  const found = list.find((w) => w.email === email);
  expect(found, email).toBeTruthy();
  return found!;
}

// Every visit of one city, read through the paged list (the same API the Visits tab uses).
export async function cityVisits(page: Page, city: string) {
  const items: { assignment_id: string; code: string; worker_id: string; worker_name: string; status: string }[] = [];
  let cursor: string | null = null;
  let total = 0;
  do {
    const params = new URLSearchParams({ paged: "true", limit: "100", city });
    if (cursor) params.set("cursor", cursor);
    const page1 = (await (await page.request.get("/api/assignments?" + params)).json()) as {
      items: typeof items;
      nextCursor: string | null;
      total: number | null;
    };
    items.push(...page1.items);
    cursor = page1.nextCursor;
    // The server counts the total on the first page only; later pages answer null.
    if (page1.total !== null) total = page1.total;
  } while (cursor);
  return { items, total };
}
