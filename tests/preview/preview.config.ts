// Playwright configuration for the ISOLATED cloud preview. Not used by `npm run test:e2e` (that config's testDir is
// tests/e2e) and not referenced by CI. It refuses to load, so no spec can start, unless the target passes the guard.
//
//   IBVS_PREVIEW_BASE_URL=https://<preview-host> IBVS_PREVIEW_ALLOW_HOSTS=<preview-host> \
//   IBVS_PREVIEW_CONFIRM=i-confirm-isolated-preview \
//   npx playwright test -c tests/preview/preview.config.ts
//
// Credentials (never printed, never committed): IBVS_PREVIEW_ADMIN_EMAIL / _PASSWORD / _TOTP_SECRET,
// IBVS_PREVIEW_WORKER_EMAIL / _PASSWORD, optional VERCEL_AUTOMATION_BYPASS_SECRET.
import { defineConfig } from "@playwright/test";
import { assertPreviewTarget, CONFIRM_FLAG } from "./guard";

const env = process.env;
const target = assertPreviewTarget(
  {
    baseUrl: env.IBVS_PREVIEW_BASE_URL,
    allowHosts: (env.IBVS_PREVIEW_ALLOW_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    denyHosts: [],
    confirmed: env.IBVS_PREVIEW_CONFIRM === CONFIRM_FLAG.replace(/^--/, ""),
  },
  env,
);
// Specs read the (already validated) origin from here.
process.env.IBVS_PREVIEW_ORIGIN = target.origin;

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts/,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 120000,
  expect: { timeout: 30000 },
  use: {
    baseURL: target.origin,
    trace: "off",
    screenshot: "off",
    video: "off",
    extraHTTPHeaders: env.VERCEL_AUTOMATION_BYPASS_SECRET
      ? { "x-vercel-protection-bypass": env.VERCEL_AUTOMATION_BYPASS_SECRET }
      : {},
  },
});
