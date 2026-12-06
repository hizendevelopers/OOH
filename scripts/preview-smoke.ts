// Read-only smoke check of an ISOLATED cloud preview. It performs unauthenticated GET requests only (health,
// protected-route refusal, security headers, sign-in page). The authenticated scenarios are the Playwright specs in
// tests/preview. NOTHING here has been run against any deployment (see docs/ops/vercel-preview-isolation.md).
//
//   node --import tsx scripts/preview-smoke.ts --base-url https://<preview-host> --allow-host <preview-host> \
//        --i-confirm-isolated-preview
//
// Optional: VERCEL_AUTOMATION_BYPASS_SECRET (sent as x-vercel-protection-bypass, never printed),
//           IBVS_PRODUCTION_HOSTS (comma separated hosts that must never be targeted).
import { assertPreviewTarget, parsePreviewArgs, PreviewRefusal, redact } from "../tests/preview/guard";

async function main() {
  const target = assertPreviewTarget(parsePreviewArgs(process.argv.slice(2)), process.env);
  const headers: Record<string, string> = { "user-agent": "ibvs-preview-smoke" };
  if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET)
    headers["x-vercel-protection-bypass"] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  const get = (path: string) => fetch(new URL(path, target), { headers, redirect: "manual" });
  const results: { check: string; ok: boolean; detail: string }[] = [];
  const record = (check: string, ok: boolean, detail: string) => results.push({ check, ok, detail });

  const health = await get("/api/health");
  const healthBody = (await health.json().catch(() => ({}))) as Record<string, unknown>;
  record("health answers 200 with a minimal body", health.status === 200 && Object.keys(healthBody).length <= 3, `status ${health.status}`);

  const inventory = await get("/api/inventory");
  record("protected route refuses anonymous access (401)", inventory.status === 401, `status ${inventory.status}`);

  const page = await get("/sign-in");
  record("sign-in page is served", page.status === 200, `status ${page.status}`);
  record("nosniff header", page.headers.get("x-content-type-options") === "nosniff", "x-content-type-options");
  record("frame denial", page.headers.get("x-frame-options") === "DENY", "x-frame-options");
  record("CSP present", Boolean(page.headers.get("content-security-policy")), "content-security-policy");

  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.check}  (${redact(r.detail)})`);
  }
  console.log(`${results.length - failed}/${results.length} checks passed on ${target.host}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  if (error instanceof PreviewRefusal) {
    console.error(error.message);
    process.exitCode = 2;
  } else {
    console.error(redact(String((error as Error)?.message ?? error)));
    process.exitCode = 1;
  }
});
