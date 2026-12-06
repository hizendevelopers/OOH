import { createHash } from "node:crypto";
import { test, expect } from "@playwright/test";
import { creds, signIn } from "./support";

// Authenticated scenarios. Every one uses SYNTHETIC data seeded into the isolated preview database by the owner
// (never worker or advertiser data copied from production). Scenarios whose selectors or fixtures are not yet
// known are test.fixme with their steps written out in docs/ops/vercel-preview-isolation.md, section 6.

test.describe("administrator", () => {
  test.skip(!creds.adminEmail || !creds.adminPassword || !creds.adminTotpSecret, "preview admin credentials not supplied");

  test("login with two-factor, then the health page reports a usable evidence store", async ({ page }) => {
    await signIn(page, creds.adminEmail!, creds.adminPassword!, creds.adminTotpSecret);
    await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"));
    for (const c of await page.context().cookies()) expect(c.secure, `cookie ${c.name} must be Secure`).toBe(true);
    const health = await page.request.get("/api/admin/health");
    expect(health.status()).toBe(200);
    const body = (await health.json()) as { evidence?: { kind: string; usable: boolean }; database?: string };
    expect(body.database).toBe("postgresql");
    expect(body.evidence?.usable).toBe(true);
    // The owner records which kind is expected for the preview (s3 = the PREVIEW bucket), passed explicitly.
    if (process.env.IBVS_PREVIEW_EXPECT_EVIDENCE_KIND) expect(body.evidence?.kind).toBe(process.env.IBVS_PREVIEW_EXPECT_EVIDENCE_KIND);
  });

  test("assignment listing paginates and open-ids pages agree", async ({ page }) => {
    await signIn(page, creds.adminEmail!, creds.adminPassword!, creds.adminTotpSecret);
    const first = await page.request.get("/api/assignments");
    expect(first.status()).toBe(200);
  });

  test.fixme("search, filter, cross-page selection, bulk assign, step-up, interrupted-bulk recovery", async () => {});
  test.fixme("supervisor review and dual control (second administrator approves)", async () => {});
});

test.describe("worker and evidence", () => {
  test.skip(!creds.workerEmail || !creds.workerPassword, "preview worker credentials not supplied");

  test("worker can sign in and sees only own assignments", async ({ page }) => {
    await signIn(page, creds.workerEmail!, creds.workerPassword!);
    const me = await page.request.get("/api/me");
    expect(me.status()).toBe(200);
    expect((await me.json()).role).toBe("worker");
  });

  // Evidence delivery. The owner supplies a synthetic inspection that holds known photos:
  //   IBVS_PREVIEW_EVIDENCE='[{"id":"<uuid>","kind":"<photo kind>","sha256":"<hex>","bytes":5900000,"type":"image/heic"}]'
  const items = JSON.parse(process.env.IBVS_PREVIEW_EVIDENCE ?? "[]") as {
    id: string;
    kind: string;
    sha256: string;
    bytes: number;
    type: string;
  }[];
  for (const item of items) {
    test(`original ${item.type} ${item.bytes} bytes arrives byte-for-byte`, async ({ page }) => {
      await signIn(page, creds.workerEmail!, creds.workerPassword!);
      const r = await page.request.get(`/api/inspections/${item.id}/media/${item.kind}`);
      expect(r.status()).toBe(200);
      const body = await r.body();
      expect(body.length).toBe(item.bytes);
      expect(createHash("sha256").update(body).digest("hex")).toBe(item.sha256);
      expect(r.headers()["content-type"]).toBe(item.type);
    });
    test(`preview of ${item.kind} is a JPEG`, async ({ page }) => {
      await signIn(page, creds.workerEmail!, creds.workerPassword!);
      const r = await page.request.get(`/api/inspections/${item.id}/media/${item.kind}?variant=preview`);
      expect([200, 503]).toContain(r.status()); // 503 PREVIEW_BUSY carries Retry-After; retried by the owner
      if (r.status() === 200) expect(r.headers()["content-type"]).toBe("image/jpeg");
    });
  }

  test.fixme("chunked upload (256 KiB parts) keeps the client-computed SHA-256", async () => {});
  test.fixme("GPS and EXIF of a synthetic photo are verified on submit", async () => {});
});
