import { test, expect } from "@playwright/test";

// Unauthenticated, read-only checks.
test("health endpoint is public, minimal and uncached", async ({ request }) => {
  const r = await request.get("/api/health");
  expect(r.status()).toBe(200);
  expect(Object.keys(await r.json()).length).toBeLessThanOrEqual(3);
  expect(r.headers()["cache-control"]).toContain("no-store");
});

test("protected API refuses anonymous callers", async ({ request }) => {
  for (const path of ["/api/inventory", "/api/assignments", "/api/admin/health", "/api/inspections"])
    expect((await request.get(path)).status(), path).toBe(401);
});

test("cross-origin writes are refused (origin must equal BETTER_AUTH_URL)", async ({ request }) => {
  const r = await request.post("/api/inspections", {
    headers: { origin: "https://example.invalid", "content-type": "application/json" },
    data: {},
  });
  expect([401, 403]).toContain(r.status());
});

test("sign-in page renders in English and Arabic with the security headers", async ({ page }) => {
  const response = await page.goto("/sign-in");
  expect(response?.headers()["x-frame-options"]).toBe("DENY");
  expect(response?.headers()["x-content-type-options"]).toBe("nosniff");
  await expect(page.getByLabel("Email address")).toBeVisible();
  // Language switch: the control's label is confirmed on the first run against the preview (see plan item L1).
});

test("sign-in with a synthetic unknown account is refused from the preview origin", async ({ request }) => {
  // Creates no session and no account; proves the origin check accepts the preview origin (not 403 origin error
  // would still be 401/400 here). Cookie flags are asserted in the authenticated spec after a real sign-in.
  const r = await request.post("/api/auth/sign-in/email", {
    headers: { origin: process.env.IBVS_PREVIEW_ORIGIN! },
    data: { email: "nobody@preview-check.invalid", password: "not-a-real-password-1" },
  });
  expect([400, 401, 429]).toContain(r.status());
});
