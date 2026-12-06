import { defineConfig } from "@playwright/test";
// Read by the specs (tests/e2e/base-url.ts) for Origin headers and URL assertions.
process.env.IBVS_E2E_BASE_URL = "http://localhost:3000";
export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  fullyParallel: false,
  timeout: 120000,
  expect: { timeout: 30000 },
  use: {
    baseURL: "http://localhost:3000",
    trace: "off",
    reducedMotion: "reduce",
    launchOptions: {
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
      ],
    },
  },
  webServer: {
    env: { IBVS_REQUIRE_SIGN_IN: "true" },
    command:
      process.env.IBVS_E2E_PRODUCTION === "true"
        ? "node node_modules/next/dist/bin/next start apps/web --hostname 127.0.0.1"
        : "npm run dev",
    // Wait for the database as well as HTTP before attempting the first login.
    url: "http://localhost:3000/api/health",
    reuseExistingServer: false,
    timeout: 120000,
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
