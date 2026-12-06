# Vercel preview isolation, runtime compatibility and cloud test plan

**Status: NOT DEPLOYED. Preview isolation is UNVERIFIED. Exact owner configuration is required before any push.**

Nothing in this document, `scripts/preview-smoke.ts` or `tests/preview/` has been run against any deployment. The analysis is static (code at commit 24df259 plus Vercel's public documentation, read 2026-12), combined with a read-only look at the Vercel dashboard (names and scope labels only; no values revealed) recorded in 0.1.

## 0.1 VERIFIED STATE: previews are wired to PRODUCTION (blocker)

Read-only dashboard facts for project `hizendeveloper/ooh` (Environment Variables page):

| Variable | Scope found |
|---|---|
| `DATABASE_URL` (Secret) | **Production and Preview** (one shared value) |
| `BETTER_AUTH_SECRET` (flagged "Needs Attention") | **Production and Preview** |
| `BETTER_AUTH_URL`, `DATABASE_SCHEMA`, `DATABASE_POOL_MAX`, `IBVS_REQUIRE_SIGN_IN`, `IBVS_WORKSPACE_ID`, four `NEXT_PUBLIC_IBVS_LOCATION_*` | Production and Preview |
| `GEMINI_API_KEY` | Production only |
| Any `IBVS_EVIDENCE_*` / S3 / R2 variable | none exist |
| Preview-only variables | none exist |

Deployment Protection: Vercel Authentication at Standard Protection (keeps previews from the public, but does not change what a preview connects to). The Settings page offers a "Separate Production Secret Values" policy; not visibly enabled.

**Consequences.**
1. **Every Preview deployment, including the existing PR #39 preview of f0061c8, runs against the PRODUCTION database with the PRODUCTION `BETTER_AUTH_SECRET`.** A push to any branch creates another one. No push is allowed until section 0.2 is done.
2. **Evidence store with no `IBVS_EVIDENCE_*` variables:** `createEvidenceStoreFromEnv` on a hosted instance (`NODE_ENV=production`, `IBVS_ALLOW_LOCAL_DB` not true) with no bucket and no explicit store chooses `database`. Photos are therefore stored in the `evidence_objects` table of whatever `DATABASE_URL` points to, i.e. production. A preview upload would add evidence rows to production; nothing writes to R2 today (so there is no R2 exposure yet, and the bucket must still be separated before R2 is introduced).
3. **`BETTER_AUTH_URL` is shared, so it is (presumably) the production origin.** On a preview host: better-auth's origin check and the nine route-level `Origin === BETTER_AUTH_URL` checks reject the preview origin, so **sign-in and every state-changing request from a preview URL fail with 403**; cookies are host-only, so production sessions are never sent to the preview host. Conversely, a stolen production session cookie value would be accepted by a preview (same secret, same database): the shared secret removes the separation. If the shared value were instead a preview-style URL, production sign-in would break; confirm which. Anonymous GET requests (health, pages, auth session lookups) do reach the production database.
4. **First-request behaviour of the candidate code against the production DB** (code at 24df259; migrations 020 and 021 listed in `REQUIRED_MIGRATIONS` but not applied in production):
   - Nothing runs migrations or seeds on build or startup: the Vercel build is `next build`; there is no `instrumentation` file; migrations and seeding are operator scripts only (`db:migrate`, `db:seed`), and seeding is refused under `NODE_ENV=production`.
   - `GET /api/health` reads `schema_migrations`; with 020/021 missing it answers **503 `{"status":"unavailable"}`**. It writes nothing.
   - Step-up: `lastStepUp` treats a missing `mfa_step_ups` table (SQLSTATE 42P01) as "no step-up", so sensitive actions fail closed (re-authentication demanded) instead of erroring. Recording a step-up would `INSERT` into that table and fail.
   - Writes that DO happen on a preview against production: better-auth rate-limit rows (database storage) on any `/api/auth/*` request; session rows and 30-minute session refresh on signed-in requests (not reachable from a preview origin while the origin check fails, but reachable if the origin matched); audit rows and all business writes for any signed-in action; evidence rows (point 2). So a preview is not read-only.
   - Code deployed to preview that expects 020/021 does not alter schema; the migration gap shows only as the 503 above and degraded step-up.

## 0.2 Owner steps, in order (new infrastructure; owner approval required)

Do not push, redeploy or promote anything until step 7.

1. **Approve and create an isolated database**: a new Supabase project (preferred) or a Supabase branch database. Create the restricted application role there, run the operator migrations (001 to 021) and, if wanted, the synthetic seed. This is the only way to get a Preview-capable database because the Supabase Preview integration is skipped for this repo. Record the new project reference (not the password) next to the production reference.
2. **Optional but recommended: separate R2 bucket and bucket-scoped token** for previews. If skipped, preview evidence goes to the isolated database (acceptable, step 1).
3. **Generate a new `BETTER_AUTH_SECRET`** (32+ chars, random). Decide the stable preview origin (branch domain or custom environment domain) for the validation branch.
4. **Add Preview-only entries** in Vercel (Environment Variables -> Add, choose only Preview, optionally a Git branch): `DATABASE_URL` (isolated), `DATABASE_SCHEMA`, `DATABASE_POOL_MAX=3`, `BETTER_AUTH_SECRET` (new), `BETTER_AUTH_URL` (preview origin), `IBVS_EVIDENCE_STORE` plus S3 values if step 2, mark secrets Sensitive. Keep `IBVS_REQUIRE_SIGN_IN` / `IBVS_WORKSPACE_ID` / `NEXT_PUBLIC_*` as needed.
5. **Remove Preview from the production-scoped entries**: edit `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` (and `DATABASE_SCHEMA`, `DATABASE_POOL_MAX`, `IBVS_WORKSPACE_ID`, `IBVS_REQUIRE_SIGN_IN`, `NEXT_PUBLIC_*` as applicable) so each ticks **Production only**. Do the edit only after step 4 so Preview never has a gap; leaving Preview empty would fail closed at boot ("Production requires DATABASE_URL and BETTER_AUTH_SECRET"), which is safe but breaks previews. Consider enabling the "Separate Production Secret Values" policy and resolving the "Needs Attention" flag on `BETTER_AUTH_SECRET` (re-save it as Sensitive for Production).
6. **Verify scoping** per 2.1 (names and badges only, no value reveal). Confirm the existing PR #39 preview is superseded: it is already deployed with the old values and keeps them until redeployed; consider deleting that deployment or leaving it protected, and do not use it for testing.
7. Only then run the go/no-go list (2.3), push the validation branch, and run the test plan.
8. After validation: rotate the preview token and the automation bypass secret.

## 0. Read this first

1. The repository is connected to Vercel (project `hizendeveloper/ooh`). **Any push of any branch, including a docs-only branch, creates a preview deployment** that builds with the Preview scope, which currently shares the production database and secret (0.1). Do not push until 0.2 is complete, or stop the build first (2.3 item 8).
2. A Vercel preview runs with `NODE_ENV=production`. To this application it is therefore a hosted production instance: every production safeguard passes identically, and **nothing in the code distinguishes a preview from production**. `VERCEL_ENV` is never read. The only thing separating preview data from production data is the set of variable values the owner puts in the Preview scope.
3. Vercel's FAQ states preview deployments use Preview-scope variables, not Production ones. The one exception is the project's very first deployment (not applicable here; the project already has deployments) and "Promote to Production", which rebuilds with Production values.

## 1. Environment variables the code reads

"Runtime" = read by the deployed Next.js server. "Tooling" = operator scripts and tests only; these must never be given to a Vercel project.

### 1.1 Runtime variables (apps/web)

| Variable | Read in | Controls | Safeguard in code | Gap |
|---|---|---|---|---|
| `DATABASE_URL` | `env.ts`, `db.ts`, `database-options.ts`, `spatial.ts`, `[...path]/route.ts` (admin health: reports "postgresql") | The Postgres every query uses, including auth tables, audit log and (default hosted evidence store) photo bytes. If unset and not production, an embedded PGlite store is used. | Must be a `postgres(ql)://` URL. In production it is required unless `IBVS_ALLOW_LOCAL_DB=true`. On `*.supabase.co` / `*.pooler.supabase.com`: TLS with certificate validation forced, `sslmode` other than `verify-full` refused. | **No check that it is not the production database.** A preview given the production URL reads and writes production, including admin sign-in data. |
| `DATABASE_SCHEMA` | `env.ts`, `database-options.ts` (`search_path`) | Schema all queries resolve to. Default `public`; `.env.example` says Supabase uses private schema `ibvs`. | Regex `^[a-z_][a-z0-9_]*$`. | Pointing a preview at a different schema of the same Supabase project is NOT isolation (same project, same roles). Default `public` silently selects the wrong schema if forgotten. |
| `DATABASE_POOL_MAX` | `env.ts` | `pg` pool size per server instance (1 to 20, default 5). | Range check. | Per-instance, multiplied by concurrent instances; see 3.5. |
| `BETTER_AUTH_SECRET` | `env.ts`, `auth.ts` | Signs sessions/cookies and encrypts two-factor secrets. At least 32 characters. | Production without it: refuses to boot (fail closed). | Nothing stops the production secret being reused. Combined with a shared DB, preview and production become interchangeable. |
| `BETTER_AUTH_URL` | `env.ts`, `auth.ts` (`baseURL`), and the same-origin check of 9 route files (`Origin` must equal it exactly) | The one origin better-auth and all state-changing routes accept. | Production requires `https://`, origin only. Unset in production: defaults to `http://localhost:3000` and the https rule refuses to boot. | If set to the production origin on a preview, sign-in and every write from the preview host fail with 403 (safe but confusing). If the preview origin is per-deployment, see 3.8. |
| `NODE_ENV` | `env.ts`, `db.ts`, `auth.ts`, `evidence-store.ts`, `access.ts`, `mfa-gate.ts` | Set by Next/Vercel to `production` for builds. Switches on all hosted rules (sign-in required, secure cookies, evidence-store rules). | Enum. | Not owner-controllable on Vercel in practice. |
| `IBVS_ALLOW_LOCAL_DB` | `env.ts`, `db.ts`, `auth.ts`, `mfa-gate.ts`, `evidence-store.ts`, `access.ts` | When `true` in production: disables the DATABASE_URL/secret requirement, turns **off** required sign-in (`signInRequired`), secure cookies and MFA production mode, and lets the filesystem evidence store be chosen. Intended for the local production-mode test server only. | Enum `true/false`, default false. | **Nothing refuses `IBVS_ALLOW_LOCAL_DB=true` when `VERCEL` is set.** If it were set in any Vercel scope together with a `DATABASE_URL`, the deployment would serve the administrator workspace with no sign-in. Must be absent or `false` in all Vercel scopes. |
| `IBVS_LOCAL_DB` / `IBVS_ROOT` | `db.ts` | Directory of the embedded PGlite store / repo root. Only used when `DATABASE_URL` is unset and not hosted. | Hosted without DATABASE_URL throws "Production requires DATABASE_URL". | Must be absent on Vercel. |
| `IBVS_REQUIRE_SIGN_IN` | `env.ts`, `access.ts` | Forces sign-in outside production. | Implied true when hosted. | Harmless on Vercel. |
| `IBVS_REQUIRE_ADMIN_MFA` | `mfa-policy.ts` | Whether administrators must enroll in two-factor. | Documented as "set only after every administrator has enrolled". | Verify the value for the preview; the plan assumes enforcement is on. |
| `IBVS_WORKSPACE_ID` | `env.ts`, `access.ts` | Which organization the unauthenticated/local actor maps to (non-demo workspace). | Optional. | Irrelevant when sign-in is required. |
| `IBVS_EVIDENCE_STORE` | `env.ts`, `evidence-store.ts` | `database`, `s3` or `filesystem`. Unset on a hosted instance: `s3` if `IBVS_EVIDENCE_S3_BUCKET` is set, otherwise `database`. | `filesystem` is refused whenever `VERCEL` is set. Invalid value throws. | If the S3 variables are missing, photos silently go to the `database` store, i.e. into whichever DB the preview has (isolated if section 2 is followed). |
| `IBVS_EVIDENCE_S3_BUCKET`, `_ENDPOINT`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_REGION` (default `auto`), `_FORCE_PATH_STYLE`, `_PREFIX` (default `evidence/`) | `evidence-store.ts` | The R2/S3 bucket, endpoint, credentials and key prefix for photo originals. Keys are content-addressed (`put` skips an existing object of the same size). | All four of bucket, endpoint, key id and secret required for `s3`. | **No check that the bucket or credentials are not the production ones.** A preview holding the production R2 token can read production evidence referenced by its DB and write to the production bucket. The prefix is a convention, not a security boundary. |
| `IBVS_EVIDENCE_DIR` | `env.ts`, `evidence-store.ts` | Filesystem store directory. | Refused on Vercel; must be absolute in production. | Must be absent on Vercel. |
| `IBVS_GPS_PROMOTION_MAX_ACCURACY_M` | `gps-promotion.ts` | GPS promotion accuracy threshold (values above 50 refused). | Cap in code. | None. |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | `site-names.ts` | Enables Arabic site-name translation; sends English site-name text to Google. | None needed. | A production key on a preview spends production quota and sends the preview's site names to Google. Leave unset in Preview unless Arabic translation is under test. |
| `NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M`, `_MAX_ACCURACY_M`, `_MAX_SOURCE_UNCERTAINTY_M`, `_MAX_AGE_MS` | `field/location-policy.ts` | Public, **build-time** location validation policy. | Defaults in code. | Baked into the preview bundle at build; changing them needs a rebuild. |
| `VERCEL` | `evidence-store.ts` | System variable, present on Vercel. | Used only to refuse the filesystem store. | `VERCEL_ENV`, `VERCEL_URL`, `VERCEL_BRANCH_URL` are available but unused (relevant to proposals P1 and P2). |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | not read by the app; set by Vercel; read by `scripts/preview-smoke.ts` and `tests/preview` | Deployment Protection bypass for automation, sent as `x-vercel-protection-bypass`. | Never printed. | Treat as a credential. |

### 1.2 Tooling-only variables (must NOT be present in any Vercel scope)

`DATABASE_MIGRATION_URL` (migrations, verify, bench), `IBVS_DEMO_PASSWORD` (`seed.ts`; seeding is refused when `NODE_ENV=production`, and when `DATABASE_URL` is set the seed script has its own check at its top), `IBVS_USER_PASSWORD` (provision), `DATABASE_SCHEMA` for `remove-demo-data.ts`, `IBVS_POSTGIS_TEST_URL`, `IBVS_RUN_INTEGRITY_CHECK`, `IBVS_RUN_LIFECYCLE_PLAN`, `IBVS_E2E_*`, `NODE_EXTRA_CA_CERTS` (`with-app-env.mjs`). Vercel's build runs only `next build`; **no migration runs on deploy**, so a new preview database must be migrated by an operator beforehand (health reports migration status).

### 1.3 Safeguards that exist (verified in code)

- Production (including preview) refuses to boot without `DATABASE_URL` and a 32+ character `BETTER_AUTH_SECRET`, and requires an `https` `BETTER_AUTH_URL` origin.
- Sign-in is mandatory whenever hosted; open sign-up is disabled (`disableSignUp`); secure cookies are on.
- Demo seeding is refused under `NODE_ENV=production`.
- The filesystem evidence store is refused on Vercel.
- Supabase TLS is forced to certificate-validated.
- State-changing API routes require `Origin === BETTER_AUTH_URL`.
- Anonymous `/api/health` returns only a minimal status; detail needs an administrator.

### 1.4 Gaps (what a misconfigured Preview scope could do)

| # | Gap | Consequence |
|---|---|---|
| G1 | Preview is indistinguishable from production (`NODE_ENV=production`, `VERCEL_ENV` unread). | All safeguards pass with production values. |
| G2 | No denylist of the production database host. | Preview with the production `DATABASE_URL` reads and writes production, including audit log and workers. |
| G3 | No check on the production `BETTER_AUTH_SECRET`. | Same secret in two deployments over one DB; preview can mint sessions valid in production. |
| G4 | No check on the production bucket/credentials. | Preview writes into or reads from the production evidence bucket. |
| G5 | `IBVS_ALLOW_LOCAL_DB=true` is honoured on Vercel. | Unauthenticated administrator access if set in any scope. |
| G6 | Unset S3 variables fall back to the `database` evidence store. | Evidence lands in the preview DB (acceptable only if that DB is isolated). |
| G7 | `GEMINI_API_KEY` shared. | Cost and data leaving to Google. |

## 2. PREVIEW ISOLATION CHECKLIST (owner action)

Required value class for every variable in the **Preview** scope only (never Production, never Development unless deliberately):

| Variable | Required Preview value class | Never |
|---|---|---|
| `DATABASE_URL` | A separate Supabase **project** (preferred) or Supabase branch database created for validation, via the restricted `ibvs_app`-style role, Session-pooler host, `sslmode=verify-full`. Migrated by an operator (`db:migrate` run by the owner against that URL). Synthetic data only. | The production URL, the production project's other schemas, the production password, or `DATABASE_MIGRATION_URL`. |
| `DATABASE_SCHEMA` | Explicitly set to the schema the preview DB uses (`ibvs`). | Left unset on Supabase. |
| `DATABASE_POOL_MAX` | 2 to 3 (see 3.5). | Above the preview pooler's client limit divided by expected instances. |
| `BETTER_AUTH_SECRET` | A freshly generated random value (32+ chars, e.g. 48 random bytes base64url), different from production, stored Sensitive. | A copy of the production secret. |
| `BETTER_AUTH_URL` | The exact origin the testers will browse, `https://...`, no trailing slash, and **stable** (a custom domain or branch domain assigned to the validation branch; see 3.8). | The production origin; a per-deployment `*-hash-*.vercel.app` URL that changes each push. |
| `IBVS_EVIDENCE_STORE` | `s3` (explicit). | Unset. |
| `IBVS_EVIDENCE_S3_BUCKET`, `_ENDPOINT`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_REGION`, `_PREFIX` | A **separate** R2 bucket used for previews only, with an R2 API token scoped to that bucket alone (object read/write, no bucket admin, no other buckets), stored Sensitive. Different key id from production. | The production bucket or token; an account-wide token. |
| `IBVS_ALLOW_LOCAL_DB`, `IBVS_LOCAL_DB`, `IBVS_ROOT`, `IBVS_EVIDENCE_DIR` | **Absent** (or `IBVS_ALLOW_LOCAL_DB=false`). | `true`. |
| `IBVS_REQUIRE_ADMIN_MFA` | `true` if the preview is meant to exercise MFA enforcement (every preview admin enrolled first). | |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | Absent, unless Arabic translation is under test, then a separate low-quota key. | The production key. |
| `NEXT_PUBLIC_IBVS_LOCATION_*` | Same as production values, or absent for defaults (build-time). | |
| `DATABASE_MIGRATION_URL`, `IBVS_DEMO_PASSWORD`, `IBVS_USER_PASSWORD`, `IBVS_E2E_*`, `IBVS_POSTGIS_TEST_URL` | Absent in every Vercel scope. | |

Test accounts: synthetic administrator(s) and workers created by the operator in the isolated DB. No production worker data, no real advertiser data, no real phone numbers.

### 2.1 How to verify scoping in the Vercel dashboard without revealing values

Project -> Settings -> Environment Variables.
1. Use the environment filter (Production / Preview / Development, and any custom environment) and read down the **names** column only. Do not click the eye icon.
2. For each variable above, the row's environment badges show where it applies. `DATABASE_URL`, `BETTER_AUTH_SECRET`, `IBVS_EVIDENCE_S3_*` must each appear as **separate rows**, one Production-only and one Preview-only. A single row ticked for both Production and Preview means the same value is shared: split it.
3. Branch-specific overrides (Preview with a Git branch) take precedence over the general Preview value for that branch; list them and confirm the validation branch has no override pointing at production.
4. Mark every secret (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `IBVS_EVIDENCE_S3_ACCESS_KEY_ID`, `IBVS_EVIDENCE_S3_SECRET_ACCESS_KEY`, API keys) **Sensitive** so values cannot be read back after saving. (A Sensitive variable cannot be tagged for the Development scope; that is fine, nothing here needs it.) Confirm the badge is shown.
5. Compare non-secret fingerprints instead of values: for the database, the owner reads the project reference in the Supabase dashboard for each URL and confirms they differ; for R2, the bucket names differ and the Preview token lists only the preview bucket in Cloudflare.
6. Check Marketplace/Integration-managed variables (the Supabase integration is "skipped" for this repo; confirm no integration injects `POSTGRES_*`/`SUPABASE_*` into Preview).
7. Check Project Settings -> Environments -> Preview and Production for any variable group or shared (team-level) environment variable linked to the project, which can inject values that do not show as project rows.
8. After the first preview deploys, the build log lists the variable **names** it used (Vercel prints "Environment Variables" names count); do not enable verbose value logging.

### 2.2 Deployment Protection

- Project -> Settings -> Deployment Protection: scope **Standard Protection** (protects all non-production domains; default for new projects) or **All Deployments** during the validation window; method **Vercel Authentication** (free; only team members) or Password Protection (Pro, $20 per month per project). Confirm preview URLs return the Vercel login wall when opened in a private window.
- For automation (Playwright, `preview-smoke`): create a **Protection Bypass for Automation** secret; it is exposed as `VERCEL_AUTOMATION_BYPASS_SECRET` and sent in the `x-vercel-protection-bypass` header. It works on every deployment of the project until regenerated: store it as a secret, and regenerate after the validation. A Shareable Link is an alternative for humans.
- Protection is defence in depth only. It does not replace isolation: a protected preview with the production database is still a production risk.
- Vercel adds `X-Robots-Tag: noindex` to ordinary preview URLs but **not** to a custom domain assigned to a Git branch; that domain is then indexable unless protected (it is protected by the setting above) or given the header.

### 2.3 Before the first push (go / no-go)

- [ ] 1. Isolated Supabase project/branch exists, migrated by the operator, containing only synthetic data. Its project reference differs from production.
- [ ] 2. Preview-only `DATABASE_URL`, `DATABASE_SCHEMA`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` (stable origin) set, Sensitive where applicable, as separate rows from Production.
- [ ] 3. Preview-only R2 bucket and bucket-scoped token set; `IBVS_EVIDENCE_STORE=s3`.
- [ ] 4. `IBVS_ALLOW_LOCAL_DB` and the filesystem/local variables absent in every scope.
- [ ] 5. No shared/team variable or integration injects production values into Preview (2.1 items 6 and 7).
- [ ] 6. Deployment Protection is on for preview; bypass secret created for automation.
- [ ] 7. A stable preview origin exists (custom/branch domain) and equals `BETTER_AUTH_URL` exactly.
- [ ] 8. If something cannot be confirmed: **stop the build for the branch before pushing**. Options (owner's choice, all unverified here): Project -> Settings -> Git -> Ignored Build Step with a command that exits 0 (skip) unless `$VERCEL_GIT_COMMIT_REF` is the validation branch; or disable Preview deployments for the branch via `git.deploymentEnabled` in `vercel.json` (the file this repository does not currently set; that is a change to a file outside this task's scope).
- [ ] 9. Optional code guard P1 (section 5) accepted and merged first, so a mistake fails closed instead of connecting.
- [ ] 10. Only then push, and open the PR's preview URL while signed out of Vercel to confirm the protection wall.

## 3. Runtime compatibility on Vercel (static analysis)

Sources: Vercel docs "Functions limits" (updated 2026-08), "Environments" (2026-09), "Deployment Protection" (2026-09); local `next@16.4.5`, `sharp@0.35.5`, `libheif-js@1.23.5`, `heic-decode@2.1.0`.

| Topic | Finding | Verdict |
|---|---|---|
| Function size (250 MB uncompressed limit) | `heic-decode` 13 KB plus `libheif-js` (the code uses `libheif-js/wasm-bundle`, a ~2 MB JS file with the WebAssembly embedded as base64; the separate `libheif.wasm` 1.4 MB is not loaded). `serverExternalPackages` lists `heic-decode`, `libheif-js`, `pg`, `@electric-sql/pglite`, so file tracing copies them whole. | Fine. Tracing needs no WASM include because the WASM is inside the JS. Confirm with `VERCEL_ANALYZE_BUILD_OUTPUT=1` on first build. PGlite (large, WASM) is external and traced into functions that import it; it is only used when `DATABASE_URL` is unset but is still bundled: a candidate `outputFileTracingExcludes` (proposal, not applied) if size is close to the limit. |
| sharp native binaries | `sharp` is in Next.js's built-in default external list (`server-external-packages.jsonc`), so it need not be listed by the app. `package-lock.json` contains `@img/sharp-linux-x64` and `@img/sharp-libvips-linux-x64` (the platform optional dependencies), so `npm ci` on Vercel's Linux builders installs them; Next's file tracing includes the `.node` binary and libvips shared object. The local `node_modules` only has win32 and wasm32 variants, so this was NOT proven by a local build. | Likely fine; verify on first preview that `variant=preview` returns a JPEG for an AV1/JPEG-source HEIC and that no "Could not load the sharp module" error is logged. Never delete the lockfile's linux entries. |
| Node version | No `engines` field in any package.json; Vercel uses the project's Node setting (dashboard default). Local development is 24.12. | Proposal: pin Project Settings -> Node.js Version to 24.x and add `engines.node` later (not edited here). The WASM decoder and sharp 0.35 need a current Node. |
| Memory / CPU | Default 2 GB / 1 vCPU (Pro up to 4 GB). Heaviest work: 24 MP cap (`PREVIEW_MAX_PIXELS`) is about 96 MB RGBA plus sharp buffers; preview cache is capped at 48 MB; a single decode runs at a time per instance. | 2 GB is adequate. Fluid compute lets several requests share an instance; the decode mutex and cache are per instance (module state), which is correct. |
| `maxDuration` | Every route file already exports `maxDuration`: auth 30, step-up 30, sites 30, addresses 30, locations 60, nearby 30, dimensions 30, exceptions 30, `[...path]` 60, inspections 60, reviews 120. Vercel's default with fluid compute is 300 s (Hobby max 300 s), so the explicit values are lower caps, intentionally. | Adequate. A 20 s decode timeout plus 15 s queue wait fits inside the reviews route's 120 s. No `vercel.json` `functions` entry needed. If fluid compute is off for the project, defaults differ (legacy 10 to 60 s): confirm Fluid compute is enabled. |
| Request body limit (4.5 MB) | Uploads are 256 KiB parts (`CHUNK_SIZE`), `body(request, CHUNK_SIZE)` rejects above 256 KiB; JSON bodies are capped at 32 KiB. `PHOTO_LIMIT` (6 MiB) is a total across up to 24 parts, never one request. | Compliant; no request approaches 4.5 MB. The 20 MiB beta is not needed. |
| Response limit for 5 to 6 MB originals | Docs: "The response body size limit is 4.5 MB, except for streamed responses." `evidenceResponse` returns a `Response` whose body is a `ReadableStream` that enqueues 256 KiB pieces, with an explicit `Content-Length`. The bytes are first read fully into memory (DB or R2), then streamed. | Designed to qualify as streaming. The documentation does not state how a streamed body with a pre-declared `Content-Length` is classified, so this is **UNVERIFIED and must be tested** with a 5.9 MB original (test `original ... arrives byte-for-byte`, expect 200 and identical SHA-256, not 500 `FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE`). Fallback if it fails: remove `Content-Length` (leave chunked) or serve large originals by short-lived presigned R2 URL (design change, not proposed here). |
| Database pooling | App uses `pg.Pool` per instance (`max` default 5, `idleTimeoutMillis` 30 s, `connectionTimeoutMillis` 10 s) in `globalThis` (reused across invocations on a warm instance). It already targets the Supabase **Session** pooler (IPv4 compatible; Vercel functions cannot rely on IPv6 so the direct `db.<ref>.supabase.co` host is unusable). Session mode holds one pooler client per `pg` connection, so total clients = instances x `DATABASE_POOL_MAX`. Prepared statements: `pg` only uses them when a query has a `name`; the app passes none, so transaction-mode pooling is not blocked by that. | Risk: client limit exhaustion under fluid scale-out; use a low pool max (2 to 3) on the preview. Do NOT switch to the transaction pooler (port 6543) without testing: `databaseOptions` sets `search_path` via the startup `options` parameter, which transaction-mode poolers may ignore or reject. **UNVERIFIED**. Also: the system trust store must accept the Supabase pooler certificate with `rejectUnauthorized: true` and no `sslrootcert`; test on first request (`/api/health` returning `ok` proves it). The repo's `docs/SUPABASE_SETUP.md` says to remove any Windows `sslrootcert` path from the URL. |
| Cold start and WASM decode | WASM is loaded by dynamic `import("heic-decode")` only when a HEVC-coded HEIC preview is requested (about 2 MB parse and instantiate, then synchronous decode bounded by the pixel cap and 20 s timeout). sharp loads lazily on first image route. The first preview after a cold start is slower; later ones hit the 32-entry cache. | Acceptable; measure first-preview latency in the test plan and record it. `PREVIEW_BUSY` (503 with `Retry-After`) is the designed overload answer. |
| Cookies / secure flags | `useSecureCookies` is true when `NODE_ENV=production` and `IBVS_ALLOW_LOCAL_DB!=true`, which holds on preview. Cookies are host-only; preview is HTTPS. | Works. A Secure-cookie session is not shared between preview and production hosts (different hosts), but with a shared DB and secret it would be accepted by both: another reason for G3. Vercel Authentication adds its own `_vercel_jwt` cookie, unrelated. |
| `trustedOrigins` / dynamic preview URLs | `createAuth` sets only `baseURL: BETTER_AUTH_URL`; no `trustedOrigins` and no dynamic `baseURL`. better-auth therefore trusts exactly that origin, and the app's own routes compare `Origin` to the same string. | **Sign-in works only on the origin equal to `BETTER_AUTH_URL`.** It will NOT work on arbitrary `*.vercel.app` per-commit URLs; the validation must use one stable origin (branch domain/custom environment domain) and set `BETTER_AUTH_URL` to it exactly. Because Preview variables are shared by every preview branch, a branch-specific override for the validation branch is the safe pattern. Proposal P2 below makes this derivable. |
| Rate limiting on serverless | better-auth `rateLimit.storage: "database"` (shared, survives cold starts and scale-out). Step-up limits are database rows too. In-memory state exists only for the decode mutex and preview cache (per instance, by design). Client IP for the limiter comes from forwarding headers set by Vercel. | Correct for serverless. Note the sign-in limiter (8 per 60 s) applies per IP, so repeated test logins from one runner can trip it; the test helper honours the limiter rather than disabling it. |
| Region | `vercel.json` pins `hnd1` (Tokyo), matching the Supabase pooler region `ap-northeast-1`. | Keep the preview database and bucket in the same region class to avoid misleading latency. |

## 4. (Owner configuration summary) Exact Preview scope to create

See 2. In one line each: `DATABASE_URL`, `DATABASE_SCHEMA=ibvs`, `DATABASE_POOL_MAX=3`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL=https://<stable-preview-origin>`, `IBVS_EVIDENCE_STORE=s3` plus the six `IBVS_EVIDENCE_S3_*` values for the preview bucket, `IBVS_REQUIRE_ADMIN_MFA=true` (after enrolling the preview admins). Nothing else.

## 5. Optional code-level guard (PROPOSALS, NOT IMPLEMENTED)

These touch `apps/web/src/server/env.ts` (outside this task's file ownership) and are therefore only described. All are opt-in or fail-closed-only-on-Vercel and leave local and production behaviour unchanged.

- **P1: fail closed on a production host in Preview.** In `environment()`: `if (process.env.VERCEL_ENV === "preview")` and `IBVS_PRODUCTION_DB_HOSTS` (comma list, set only in the *Preview* scope) contains the hostname of `DATABASE_URL` (or the Supabase project ref found in the username `ibvs_app.<ref>`), throw `ConfigurationError("Preview must not use a production database", ["DATABASE_URL"])`. Same for `IBVS_PRODUCTION_S3_BUCKETS` against `IBVS_EVIDENCE_S3_BUCKET`, and a SHA-256 fingerprint list `IBVS_PRODUCTION_SECRET_FINGERPRINTS` against `BETTER_AUTH_SECRET` (so the denylist itself holds no secret). Weakness: depends on the owner maintaining the list; it catches a copy-paste mistake, not an unknown production host.
- **P1b (stronger, no list): positive allow-list.** In Preview require `IBVS_PREVIEW_DB_PROJECT_REF` to match the ref in `DATABASE_URL`; refuse if absent. Fails closed when the owner forgets.
- **P2: derive the origin.** Opt-in `IBVS_TRUST_VERCEL_PREVIEW=true`: when `VERCEL_ENV=preview`, use `https://${VERCEL_BRANCH_URL}` as `BETTER_AUTH_URL`. Removes the stable-domain requirement at the cost of a more permissive origin.
- **P3: refuse `IBVS_ALLOW_LOCAL_DB=true` when `VERCEL` is set.** Closes G5.
- **P4: Node pin and tracing.** `engines.node`, optional `outputFileTracingExcludes` for `@electric-sql/pglite` on non-local routes, and `attachDatabasePool` from `@vercel/functions` so idle pool connections close when an instance freezes.

Each needs unit tests in `tests/environment.test.ts` style before merging.

## 6. Cloud preview TEST PLAN

Preconditions: section 2.3 all checked; test accounts and fixtures created by the operator in the isolated database; automation bypass secret available. All data is synthetic. Credentials are supplied through environment variables only and are never printed (`redact()` in `tests/preview/guard.ts` scrubs messages).

### 6.1 Tooling delivered (all refuse to run unless explicitly targeted)

| File | Purpose |
|---|---|
| `tests/preview/guard.ts` | Pure refusal logic. Requires: `--base-url`, explicit `--allow-host` (exact host match, no wildcards), `--i-confirm-isolated-preview`, https, origin only, no credentials in the URL, not an IP, not localhost, not on `--deny-host` or `IBVS_PRODUCTION_HOSTS`. |
| `tests/preview-guard.test.ts` | Vitest (10 tests) proving the refusals. Runs in `npm test`; contains no network access. |
| `scripts/preview-smoke.ts` | Read-only unauthenticated smoke (health, anonymous 401, sign-in page, security headers). Exit 2 on refusal. |
| `tests/preview/preview.config.ts` | Playwright config for the preview; **throws on load** unless the same guard passes (via `IBVS_PREVIEW_BASE_URL`, `IBVS_PREVIEW_ALLOW_HOSTS`, `IBVS_PREVIEW_CONFIRM=i-confirm-isolated-preview`). Root `playwright.config.ts` has `testDir: tests/e2e`, specs here are `*.spec.ts` (not matched by vitest's `*.test.ts`) and no CI file was changed. |
| `tests/preview/public.spec.ts`, `authenticated.spec.ts`, `support.ts` | Specs and helpers. Implemented: health, anonymous 401, cross-origin write refusal, sign-in page headers, unknown-account refusal, admin sign-in with TOTP, Secure cookies, admin health evidence status, worker sign-in, evidence delivery and hash equality, preview variants. `test.fixme` placeholders for scenarios that need fixtures/selectors learned on the first run. |

Commands (do not run until the go/no-go list is complete):

```
node --import tsx scripts/preview-smoke.ts --base-url https://<origin> --allow-host <host> --i-confirm-isolated-preview
IBVS_PREVIEW_BASE_URL=https://<origin> IBVS_PREVIEW_ALLOW_HOSTS=<host> IBVS_PREVIEW_CONFIRM=i-confirm-isolated-preview \
  npx playwright test -c tests/preview/preview.config.ts
```

### 6.2 Scenarios and pass criteria

| ID | Scenario | Pass criteria | Automation |
|---|---|---|---|
| P0 | Isolation proof before anything else | Admin `/api/admin/health` reports `database: postgresql`, evidence `kind: s3`, `usable: true`; owner compares DB project ref and bucket to production in the Supabase/Cloudflare dashboards (not by value): different. Sign in at the preview origin succeeds; sign in against a production account email fails. | spec + owner |
| P1 | Health endpoint | `/api/health` 200, minimal body, `no-store`; migration status current in admin health. | public.spec |
| P2 | Anonymous refusal | 401 on inventory, assignments, admin health, inspections. | public.spec |
| P3 | Admin login + MFA | Password then TOTP; session cookie `Secure`; no sign-in loop; step-up required for sensitive action; wrong code locked out per policy. | authenticated.spec |
| P4 | Worker login | Own assignments only; admin routes 403. | authenticated.spec (role); isolation manual |
| P5 | Assignment list | Pagination, search, filter, counts; page boundaries stable; `assignments/open-ids` matches. | spec (list); rest fixme |
| P6 | Selection and bulk | Cross-page selection survives paging; bulk assign/reassign/move-city; step-up prompt; interrupted bulk resumes (reload mid-run). | fixme (UI), reuse selectors from `tests/e2e/qa-bulk-resume.spec.ts` |
| P7 | Evidence delivery | For each synthetic JPEG, HEIC (HEVC) and HEIF original: 200, exact byte length and SHA-256, correct type, `nosniff`, `no-store`. | authenticated.spec via `IBVS_PREVIEW_EVIDENCE` |
| P8 | Previews | `variant=preview` returns JPEG for HEIC/HEIF (200) or 503 with `Retry-After` under load; record cold and warm latency. | authenticated.spec |
| P9 | 5 to 6 MB original | 5.9 MB file (below `PHOTO_LIMIT` 6 MiB) downloads fully via the streamed response; no 413/500; also `?download=1`. | authenticated.spec (set `bytes`) |
| P10 | Chunked upload | Worker flow uploads 256 KiB parts, resumes after interruption, server-side SHA-256 equals client hash; part above 256 KiB gets 413. | fixme (uses worker UI/API helper from `tests/e2e/qa-field.spec.ts`) |
| P11 | GPS / EXIF | Synthetic photos with known EXIF GPS and timestamps: accepted/flagged per policy; gallery photos verified; accuracy over the limit refused. | fixme (fixtures in `tests/helpers/exif-jpeg.ts`, `heic-exif.ts`) |
| P12 | Supervisor review and dual control | Reviewer decides; second administrator required where dual control applies; the same admin cannot self-approve; audit rows present. | fixme |
| P13 | Arabic / English | RTL layout, translated labels on sign-in, field and review pages; site names keep English when no translation key. | partial (sign-in); rest fixme |
| P14 | Serverless behaviour | No cold-start 504; sign-in on the stable origin works; same sign-in on a different `*.vercel.app` URL is refused (documents 3.8); rate-limit 429 appears after 8 sign-ins/min and clears. | manual/spec |
| P15 | Teardown | Rotate/delete the automation bypass secret and the preview token; empty the preview bucket; keep or delete the preview DB per owner. | owner |

### 6.3 Evidence to keep

Per scenario: pass/fail, request ids from the structured server log, response size and latency. Never store cookies, passwords, TOTP secrets, bypass secrets or screenshots of the Vercel variables page.

## 7. Risks found (summary)

1. Preview deployments are automatic on push and the Preview scope is unverified (blocker).
2. G1 to G5: no code distinction between preview and production; production database, secret, bucket or `IBVS_ALLOW_LOCAL_DB=true` would all be accepted silently.
3. `BETTER_AUTH_URL` is a single exact origin; per-deployment preview URLs cannot sign in.
4. 5 to 6 MB streamed response with `Content-Length` is unverified against Vercel's 4.5 MB buffered-response rule.
5. Supabase Session-pooler client limit versus fluid scale-out; transaction pooler incompatible until `search_path` handling is proven.
6. sharp's linux binaries are expected from the lockfile but unproven without a Linux build.
7. Supabase Preview integration is skipped, so there is no automatic branch database: the owner must create and migrate it.
