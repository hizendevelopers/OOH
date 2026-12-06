# Staging isolation (schema level) - owner runbook

Staging and Vercel Preview use the SAME Supabase project and database as production, but a different schema
(`ibvs_staging`), a different restricted login role (`ibvs_staging_app`), different credentials and a different
auth secret. Production schema `ibvs` and role `ibvs_app` are never changed by anything in this kit.
Synthetic data only, bounded workloads, no new paid infrastructure.

## 1. The one command

From the repository root, in your own PowerShell session (after `npm ci`):

```powershell
# Plan only: no prompts, no connection, no hosted call
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\staging-setup.ps1 -WhatIf

# The real run
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\staging-setup.ps1 -PreviewOrigin https://<stable-preview-origin>
```

You are asked for (input hidden, held only in process memory and in the environment of the child Node process,
removed at the end, never written to disk or printed):

1. the **administrative Postgres connection string** (the `postgres` role; Supabase > Connect > Session pooler URI);
2. a **Vercel API token** (or set `$env:VERCEL_TOKEN` first), the **Vercel project id** (or name) and **team id** (`team_...`);
3. the **stable Preview origin** (`-PreviewOrigin`, see section 4).

Useful switches: `-SkipVercel` (database steps only), `-AppPort 6543` (port of the staging role's DATABASE_URL; on the Supabase pooler the default is 5432, the SESSION pooler,
because whether `options=-c search_path=...` is honoured by the transaction pooler is unproven; the role-level
`ALTER ROLE ... SET search_path` that provisioning sets is the robust fallback in either mode), `-PreviewSetting @{ NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M = '100' }`
(GPS/sign-in settings Preview must use when they are not already inherited; use production's values, never weaker),
`-AllowEditProductionScopedEntries` (section 5; default OFF). The run is idempotent: re-run it any time.

It runs, in order, and stops at the first failure:

| Step | What happens |
|---|---|
| a. preflight | shows the masked host suffix and database name; confirms schema `ibvs` exists; says FIRST RUN or RE-RUN; validates the Vercel token with a read-only call before anything is changed |
| b. provision | runs `db/staging/provision-staging.sql`, then sets a freshly generated random password (32 random bytes) as a SCRAM verifier, so the plaintext never appears in a statement or server log |
| c. migrate | applies migrations 001..021, `db/spatial.sql` (only if PostGIS is already installed) and the grants derived from `db/supabase.sql` to `ibvs_staging` only, in one transaction, with a metadata fingerprint of `ibvs` before and after (any difference rolls everything back) |
| d. inspect | effective-privilege inspection from the admin connection (for the role) and from the role's own session. Catalog functions only: nothing is attempted against `ibvs`, no production table is read |
| e. seed | bounded synthetic data as `ibvs_staging_app` (section 6); credentials go to `.local/staging/credentials-<timestamp>.txt`, readable by your Windows user only, git-ignored; never printed |
| f. Vercel | Preview-only entries via the REST API (section 4/5) |
| g. summary | pass/fail counts, no secrets |

### Fallback: manual steps (what the script automates)

```powershell
$env:STAGING_ADMIN_DATABASE_URL = Read-Host "admin connection string" # visible; use the script for hidden input
psql $env:STAGING_ADMIN_DATABASE_URL -v ON_ERROR_STOP=1 -f db/staging/provision-staging.sql
psql $env:STAGING_ADMIN_DATABASE_URL            # then at the prompt:  \password ibvs_staging_app   (interactive)
npx tsx scripts/staging-migrate.ts --dry-run     # prints the plan, no connection
npx tsx scripts/staging-migrate.ts
psql $env:STAGING_ADMIN_DATABASE_URL -v ON_ERROR_STOP=1 -f db/staging/seed-organizations.sql
npx tsx scripts/staging-verify-isolation.ts --admin
$env:STAGING_DATABASE_URL = "<staging role connection string>"
npx tsx scripts/staging-verify-isolation.ts
```

Do not use `npm run db:*`, `user:*` or `org:*` for staging: they load production settings.

## 2. What the verifier checks (and why it is non-mutating)

`scripts/staging-verify-isolation.ts` and the setup run evaluate `has_schema_privilege`, `has_table_privilege`,
`has_column_privilege`, `has_sequence_privilege`, `has_function_privilege`, `has_type_privilege` for every object
found in schema `ibvs` (discovered from the catalog, by object id), plus role attributes, memberships, ownership,
role settings and PUBLIC / Supabase API role grants. It does not SELECT from, INSERT into, UPDATE, DELETE from,
TRUNCATE, ALTER, CREATE in or DROP anything in `ibvs`, not even in a rolled-back transaction. The destructive
attempts exist only in the local PGlite tests (`destructiveProbesForTestsOnly`).

Expected output (counts vary slightly): every line `PASS` or `INFO`, last line `RESULT: PASS pass=<n> fail=0 ...`.
Exit code 0. Any `FAIL` stops the setup before seeding or publishing.

Residual access the role necessarily has, all harmless to production data:

* `pg_catalog` metadata is readable by every role: it can see that tables named in `ibvs` exist (names only), never rows.
* PUBLIC-executable functions in `public` / `extensions` (PostGIS and extension helpers); they read no `ibvs` data.
* `CONNECT` on other databases (PUBLIC default); each database enforces its own privileges.
* USAGE on `public` and `extensions`. Production grants `ibvs_app` the same USAGE on `extensions`.
* It cannot create objects in `public` provided PUBLIC lacks `CREATE` there (the default on current Supabase / PG 15+). The
  inspection reports a failure if it can; the fix would be `REVOKE CREATE ON SCHEMA public FROM PUBLIC`, which is a shared
  production-affecting setting, so this kit never does it for you.
* Provisioning issues no `REVOKE` against `ibvs` objects: for a role with no grants it is a no-op that could still rewrite an
  ACL entry, and `ibvs` must stay byte-for-byte unchanged. Instead it asserts, read-only, that the role has no access, and
  rolls back if it does.

## 3. Cross-schema audit: hardcoded production references

| Where | Reference | Would a run for `ibvs_staging` touch `ibvs`? | Neutralised by |
|---|---|---|---|
| migrations 001-012, 021 | none (unqualified names) | No: resolved through `search_path`, which the runner sets to `ibvs_staging` only (`SET LOCAL`), so an unqualified name that does not exist in staging fails instead of resolving elsewhere | `search_path` guarantee |
| 013, 014, 015, 016, 017, 018, 020 | `GRANT ... ON ibvs.<table> TO ibvs_app` inside `IF EXISTS (role ibvs_app)` | YES. In production's database the role exists, so each would re-grant on production tables (and fail on tables that production lacks) | staging runner rewrites `ibvs.` to `ibvs_staging.` and `ibvs_app` to `ibvs_staging_app` in memory; test shows the unrewritten 013 changes production |
| `db/supabase.sql` | `REVOKE ... ON SCHEMA/ALL TABLES/FUNCTIONS ibvs`, `ALTER DEFAULT PRIVILEGES IN SCHEMA ibvs`, `ALTER FUNCTION ibvs.deny_change() ...` (4), `GRANT ... ON ibvs.*` (many), `ALTER ROLE ibvs_app SET search_path` | YES: would modify production ACLs, functions and the production role | same rewrite; the `ALTER ROLE ... SET` line is dropped (role settings belong to provisioning) |
| `db/supabase.sql` last block | `REVOKE EXECUTE ON FUNCTION public.rls_auto_enable()` | Shared object (`public`), not `ibvs`; idempotent but a production-affecting statement | removed from the staging derivative, test asserts it is gone |
| `db/spatial.sql` | `CREATE EXTENSION IF NOT EXISTS postgis` (no schema) | Could install PostGIS into the first schema of the search path | statement removed; the runner applies the other two statements only if PostGIS already exists, with `search_path = ibvs_staging, extensions, public` |
| migrations: `CREATE FUNCTION deny_change()` etc. and `EXECUTE FUNCTION deny_change()` in triggers | unqualified | No: created and resolved in `ibvs_staging`; trigger definitions in staging show `ibvs_staging.deny_change()` (tested) | `search_path` |
| views (`security_invoker`), defaults, sequences | unqualified | No | `search_path` |
| SECURITY DEFINER functions | none exist | n/a | - |
| `scripts/migrate.ts` | unqualified `schema_migrations`; advisory lock key 727001 | Creates the ledger in the first schema of the session `search_path`; the production runner is not used for staging | staging runner keeps its own ledger `ibvs_staging.schema_migrations` and its own lock key (727002) |
| `scripts/export-schema.ts`, `db/schema.sql`, `db/schema-fresh.sql`, `db/manual/*` | fully qualified `ibvs.` | Yes if run for staging | not used; never run for staging |
| `apps/web/src/server/database-options.ts` | `options=-c search_path=<DATABASE_SCHEMA>,extensions,public` | With `DATABASE_SCHEMA=ibvs_staging` the startup search path is `ibvs_staging,extensions,public`: no `ibvs` (tested) | existing code, no change |
| seeds/tests | `@demo.ibvs.test`, `@workspace.ibvs.invalid` | text only (email domains) | n/a |

Backstop for everything above: before and after the run, a fingerprint of schema `ibvs` (object names, columns,
constraints, indexes, trigger and function definitions, ACLs, owners, default privileges, policies, views, sequences,
and the `ibvs_app` role's attributes/settings/memberships; catalog only) must be identical, or the transaction is
rolled back. A test shows a statement that builds the name at run time (evading the text guard) is caught and rolled back.

Also from the database verification findings:

* **F12.** `db/schema.sql` and `db/schema-fresh.sql` stop at migration 006. They are never used to build staging; the kit
  applies the real migration files 001..021 in order.
* **F11 (grants).** Migrations 007-009 grant nothing to the application role, and `db/supabase.sql` runs before them on the
  manual path. The staging grants step runs AFTER all migrations, re-applies the production-derived grants, and adds a
  documented supplement: `SELECT, INSERT` (append-only, no UPDATE/DELETE/TRUNCATE) on `face_dimensions`, `advertisers`,
  `advertiser_confirmations`, `brand_observations`, `SELECT` on `effective_face_dimensions` / `current_face_advertiser`
  (already covered by `SELECT ON ALL TABLES`), and `USAGE, SELECT` on sequences; default privileges cover later tables.
  The parity check requires staging to hold everything `ibvs_app` holds, with extras allowed only on those four tables.
  `/api/inventory` is exercised as the staging role in the local tests. (This is a production finding too: a repo-only
  build leaves those tables without app-role privileges.)
* **F13/F14.** A stray copy of the schema in `public` would give false assurance. Preflight reports
  `public.schema_migrations`; the inspection verifies that the role's `search_path` resolves every application table name to
  `ibvs_staging` (fails if `public` would win) and warns about application-named tables in `public`/`extensions`.
  The only schema this kit configures for the app is `DATABASE_SCHEMA=ibvs_staging`.
* **F15.** The staging role owns no object (checked), so it cannot `TRUNCATE`/drop the step-up tables; the admin owns them.

## 4. Vercel Preview configuration (Preview scope only)

The script creates these entries with target `preview` only (secrets as type `sensitive`):

| Name | Value | Notes |
|---|---|---|
| `DATABASE_URL` | the staging role's connection string, built in memory | sensitive. Host and database from your admin connection, port 5432 on the Supabase pooler unless `-AppPort`; user `ibvs_staging_app` (or `ibvs_staging_app.<project-ref>` on the Supabase pooler); password URL-encoded. No `sslmode` (the app enforces verified TLS) |
| `DATABASE_SCHEMA` | `ibvs_staging` | |
| `BETTER_AUTH_SECRET` | 48 random bytes, newly generated | sensitive; never reused from production. A re-run keeps the existing value (it cannot be read, and rotating it would invalidate enrolled authenticators). Rotate manually with `[Convert]::ToBase64String((1..48 \| % { Get-Random -Maximum 256 }))` pasted into Vercel, never into chat |
| `BETTER_AUTH_URL` | your stable Preview origin | see below |
| `DATABASE_POOL_MAX` | `2` | keep at 2-3 (section 8) |
| `IBVS_EVIDENCE_STORE` | `database` | explicit, so even a leaked bucket setting cannot point Preview at production storage |
| sign-in / GPS settings | only when not already inherited by Preview | `IBVS_REQUIRE_SIGN_IN=true` by default; `NEXT_PUBLIC_IBVS_LOCATION_*`, `IBVS_GPS_PROMOTION_MAX_ACCURACY_M`, `IBVS_REQUIRE_ADMIN_MFA` only if you pass `-PreviewSetting`. They must equal production: they define the GPS rules and must not be weakened. Defaults in code are 100 m radius, 100 m accuracy, 100 m source uncertainty, 30 s age |

`IBVS_ALLOW_LOCAL_DB` must be absent from Preview. `DATABASE_MIGRATION_URL` and every `IBVS_EVIDENCE_*` entry must not be
available to Preview either (they would point Preview at production storage or a privileged connection). The script reports
and, with `-AllowEditProductionScopedEntries`, narrows these exactly like overlaps.

**Stable origin.** The app passes `BETTER_AUTH_URL` to Better Auth as `baseURL` and configures no extra `trustedOrigins`, so
sign-in, the MFA step-up and the same-origin checks only work when the browser's origin equals `BETTER_AUTH_URL`. Per-deployment
URLs (`<project>-<hash>-<team>.vercel.app`) change on every commit and therefore cannot sign in. Use a stable alias:
a branch alias (`<project>-git-<branch>-<team>.vercel.app`, stable per branch) or a custom domain assigned to the Preview
branch in Vercel > Settings > Domains (Git branch = your staging branch). Enter exactly that origin (https, no path, no trailing
slash). Cookies are secure-only in hosted builds, so it must be https.

## 5. Removing Preview from the production-scoped entries (without disturbing Production)

Vercel allows the same name for different targets only when the targets do not overlap. Entries currently scoped
"Production and Preview" (for example `DATABASE_URL`, `DATABASE_SCHEMA`) therefore conflict with the Preview-only entries.
Order, enforced by the script: (1) list existing entries (names, ids, targets only; values are never read, logged or sent);
(2) detect overlaps; (3) if you did not pass the flag, print the exact edit and stop; with
`-AllowEditProductionScopedEntries`, narrow each overlapping entry from [production, preview(, development)] to the same list
without `preview` (a target-only PATCH), re-read to confirm the entry still exists, still has Production and no Preview;
(4) only then create the Preview-only entries. Nothing is deleted; entries without a Preview target are never touched.
Branch-specific or Preview-only entries that this tool did not create are reported as BLOCKED for your decision.

Manual alternative (dashboard): add the Preview-only entries first only if names do not overlap; otherwise for each
overlapping name open Edit, untick Preview, keep Production (and Development if ticked), save without touching the value, then
add the Preview-only entry. Confirm scoping by names and environment badges only; never reveal a value.

## 6. Synthetic seed and evidence isolation

`scripts/seed-staging.ts` runs as `ibvs_staging_app` and refuses unless the connected user is exactly `ibvs_staging_app`,
the schema is `ibvs_staging`, the isolation inspection passes for that very connection, and evidence uses the database
store. Bounds: at most 300 sites (default 140), 30 visits (default 6), 20 MB evidence, 3000 rows, batches of 50 with
250 ms pauses. Data: two synthetic organisations (`stg-iraq`, `stg-other`, created by `db/staging/seed-organizations.sql`,
because production grants the application no INSERT on `organizations`), three administrators/supervisors (two in
organisation A for dual control), four workers, sites near Baghdad, Basra, Erbil and Najaf, assignments, and generated JPEGs
with valid EXIF GPS at the site (gallery originals through the real verification path). Addresses end in
`@staging.ibvs.invalid`. TOTP is enrolled for the administrators when the Preview `BETTER_AUTH_SECRET` is supplied to the
seed (the setup run does this); otherwise administrators enrol on first sign-in. Passwords, TOTP secrets and backup codes are
generated per run and written only to the restricted credentials file. Delete the file when finished.

**Evidence storage.** `createEvidenceStoreFromEnv` chooses `IBVS_EVIDENCE_STORE`, else on hosted builds (`NODE_ENV=production`)
the `database` store unless `IBVS_EVIDENCE_S3_BUCKET` is set. With no `IBVS_EVIDENCE_*` entries in Preview, evidence is
written to `evidence_objects` inside `ibvs_staging` and cannot reach production. If production uses S3/R2 and those variables
are scoped to Preview, Preview would write to the production bucket: the script blocks or narrows them and sets
`IBVS_EVIDENCE_STORE=database` explicitly. A separate R2 bucket for staging would need its own bucket, endpoint and key pair as
Preview-only `IBVS_EVIDENCE_S3_*` entries; it is not required and nothing here creates one.

## 7. Supabase specifics

* **Data API.** Schemas `ibvs` and `ibvs_staging` must not be exposed: Supabase > Project Settings > API > "Exposed schemas"
  lists only `public` (or your own list). The admin inspection also reads `pgrst.db_schemas` when it is set at role level and
  verifies `anon`, `authenticated`, `service_role` and PUBLIC hold nothing on `ibvs_staging` (schema USAGE/CREATE, tables,
  sequences, functions). Provisioning revokes their schema rights and sets default privileges for later objects; the migrate
  step revokes on objects that exist.
* **RLS.** Tables carry no RLS and the application is a non-owner, non-bypass role, like `ibvs_app` in production. If an event
  trigger ever enables RLS on a staging table without a policy, the inspection warns (the app would see no rows).
* **Roles on the pooler.** Supabase poolers expect `<role>.<project-ref>` as the user name; the script derives it from the
  admin user. Role-level settings (`search_path`, timeouts) apply at login through the pooler.

## 8. Connection limits and bounded workloads

`ibvs_staging_app` has `CONNECTION LIMIT 3`, `statement_timeout 30s`, `lock_timeout 5s`,
`idle_in_transaction_session_timeout 30s`, `search_path = ibvs_staging, extensions, public`. With `DATABASE_POOL_MAX=2`, one
serverless instance holds at most 2; use the pooled (Supavisor) connection string so many Preview instances share a few real
connections, and avoid concurrent Preview deployments hammering it. Staging connections are counted against the same Supabase
project limit as production, so 3 is the ceiling the kit adds. Raise it only deliberately: `ALTER ROLE ibvs_staging_app CONNECTION LIMIT n;`.

## 9. Rollback

Touches nothing in `ibvs`:

```sql
DROP SCHEMA ibvs_staging CASCADE;
DROP OWNED BY ibvs_staging_app;      -- only its own default-privilege/grant remnants
DROP ROLE ibvs_staging_app;
```

Then delete the Preview-only Vercel entries (and, if you used the flag, re-add Preview to the narrowed entries if you want
Preview to inherit them again), and remove `.local/staging/credentials-*.txt`.

## 10. What local tests prove, and what they cannot

Tests (`tests/staging-isolation.test.ts`, `staging-app-flows.test.ts`, `staging-kit.test.ts`) run on PGlite with a
production-like `ibvs` (clean install + `db/supabase.sql`, with rows that share ids and emails with staging).
Proven locally: rewrite completeness, provisioning does not alter `ibvs` and is idempotent, the migrate fingerprint guard
and rollback, privilege parity with `ibvs_app`, every `has_*_privilege` check, destructive attempts all fail with permission
denied and an unexpected success is detected (negative control), no data crosses between schemas, the application's seed
flows (provisioning, import, assignments pagination, gallery verification, evidence in `ibvs_staging.evidence_objects`,
TOTP enrolment and sign-in, MFA step-up) work as the restricted role, startup options never contain `ibvs`, plus the pure
setup logic (URL encoding, masking, SCRAM, Vercel narrowing plan).
PGlite has a single superuser session, so the role is exercised through `SET ROLE`. It cannot prove: login with the role's
password, `CONNECTION LIMIT` enforcement, that the role cannot `SET ROLE` to others (a superuser session always can), the
pooler and TLS, Supabase's own event triggers/default privileges, PostGIS, or the Vercel API. The owner-run inspection
(step d) covers these on the hosted database through catalog evaluation (`pg_has_role`, role attributes, `pgrst.db_schemas`).
