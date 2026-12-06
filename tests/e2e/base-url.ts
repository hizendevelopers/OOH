// Origin of the server under test, for Origin headers and URL assertions. Set by the Playwright config
// (playwright.config.ts: port 3000; playwright.isolated.config.ts: IBVS_E2E_PORT, default 3100).
export const ORIGIN = process.env.IBVS_E2E_BASE_URL ?? "http://localhost:3000";
export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
