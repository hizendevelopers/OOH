import { defineConfig, devices } from "@playwright/test";
// Isolated run: local database only, separate port. Used for demo browser checks, not production or the hosted test DB.
//
// IBVS_E2E_PORT        port for the disposable server (default 3100). Use another one when 3100 is taken.
// IBVS_E2E_PRODUCTION  "true" serves a prior `next build` with `next start`; otherwise `next dev`.
// The server inherits the caller's environment (tests/helpers/run-isolated-e2e.ts prepares a fresh local
// PGlite folder, a generated auth secret and a local evidence folder); DATABASE_URL is always forced empty.
const port = Number(process.env.IBVS_E2E_PORT || 3100);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("IBVS_E2E_PORT must be a port number");
const origin = `http://localhost:${port}`;
// Read by the specs (tests/e2e/base-url.ts) for Origin headers and URL assertions. The config is evaluated in
// every worker, so this reaches the tests as well.
process.env.IBVS_E2E_BASE_URL = origin;
const production = process.env.IBVS_E2E_PRODUCTION === "true";
// The fake camera flags are Chromium switches; WebKit refuses unknown launch arguments.
const fakeMedia = { launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } };
export default defineConfig({
  testDir: "tests",
  // Only Playwright specs: tests/*.test.ts are the vitest suites.
  testMatch: "**/*.spec.ts",
  workers: 1,
  fullyParallel: false,
  timeout: 120000,
  expect: { timeout: 30000 },
  outputDir: "test-results/output",
  reporter: [["list"], ["json", { outputFile: "test-results/results.json" }], ["html", { outputFolder: "playwright-report", open: "never" }]],
  use: {
    baseURL: origin,
    trace: "retain-on-failure",
    screenshot: "on",
    reducedMotion: "reduce",
  },
  webServer: {
    command: production
      ? `node node_modules/next/dist/bin/next start apps/web --hostname 127.0.0.1 --port ${port}`
      : `node node_modules/next/dist/bin/next dev apps/web --hostname 127.0.0.1 --port ${port}`,
    cwd: ".",
    env: {
      DATABASE_URL: "",
      IBVS_LOCAL_DB: process.env.IBVS_LOCAL_DB ?? "",
      IBVS_REQUIRE_SIGN_IN: "true",
      BETTER_AUTH_URL: origin,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "",
    },
    url: `${origin}/api/health`,
    reuseExistingServer: false,
    timeout: 240000,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], ...fakeMedia } },
    { name: "iphone-safari", use: { ...devices["iPhone 13"], browserName: "webkit" } },
    { name: "android-chrome", use: { ...devices["Pixel 7"], browserName: "chromium", ...fakeMedia } },
  ],
});
