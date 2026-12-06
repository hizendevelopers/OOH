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

You are asked for, one prompt each (input hidden with `Read-Host -AsSecureString`, held only in process memory and in the
environment of the child Node process, removed at the end, never written to disk, never on a command line):

1. the **administrative Postgres connection string** (the `postgres` role; Supabase > Connect > **Session pooler** URI);
2. a **Vercel API token**, the **Vercel project id** (or name) and **team id** (`team_...`);
3. the **stable Preview origin** (`-PreviewOrigin`, see section 4).

Before the first hosted write the run shows the last 4 characters of the Supabase project reference, the masked host, the
database name and the Vercel project NAME and team (fetched from Vercel after the token is validated), and asks you to type
the last 4 characters of the project reference. Nothing is typed into a command line, and `-Yes` exists only with `-WhatIf`.

Switches:

| Switch | Effect |
|---|---|
| `-WhatIf` | plan only |
| `-SkipVercel` | database steps only; the existing Preview `DATABASE_URL` stays valid (the role password is NOT rotated) |
| `-AppPort 6543` | port of the staging role's DATABASE_URL (default 5432, the SESSION pooler; whether the transaction pooler honours `options=-c search_path=...` is unproven, the role-level `ALTER ROLE ... SET search_path` set by provisioning is the fallback in either mode) |
| `-PreviewSettingKeys` / `-PreviewSettingValues` | string arrays of GPS/sign-in settings for Preview, same order and count, for example `-PreviewSettingKeys NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M -PreviewSettingValues 100` (or one string: `-PreviewSettings "KEY=VALUE;KEY=VALUE"`). Only the names in section 4 are accepted; anything else fails before any prompt. A hashtable cannot be passed through `powershell -File`, which is why arrays are used |
| `-AllowDifferentGpsSettings` | permit values that differ from production's readable ones (loud warning; default OFF) |
| `-AllowEditProductionScopedEntries` | section 5; default OFF |
| `-RotateRolePassword` | rotate the staging role password now and update Vercel in the same run |
| `-ResetStagingSchema` | recovery (section 11): drops and rebuilds ONLY `ibvs_staging`. It needs its own typed phrase, `RESET <last 4 characters of the project ref>` (just `RESET` when the URL carries no ref), different from the first-write answer |
| `-AcceptSecretRotation` | needed only when `.local/staging/secret-state` is missing while something depends on it (see "Lost or corrupt local state" below). Default OFF |
| `-AllowReadableRelations` | `schema.name` (relation) or `schema.fn(argtypes)` (function, quoted) list of tables, views or functions outside `ibvs_staging` that the staging role may read, after you reviewed them; see the sweep below. PostGIS / `pg_stat_statements` objects are allowed by default only after catalog verification (see the sweep below); SECURITY DEFINER functions need the full identity `schema.fn(argtypes)` |

The run is idempotent and resumable: re-run the same command at any time. Ctrl+C is safe: the run prints that it was
interrupted, nothing secret is printed, and every step below is re-runnable (section 11 lists the state each step leaves).

It runs, in order, and stops at the first failure:

| Step | What happens |
|---|---|
| a. preflight | database reads only; a **full Vercel plan** (token, project, team, every entry, overlaps, GPS/sign-in blockers) so a Vercel problem is found **before any database change**; then the confirmation gate |
| b. provision | runs `db/staging/provision-staging.sql`; the role password (random, 32 bytes) is created once, stored in `.local/staging/secret-state` and set as a SCRAM verifier (the plaintext never appears in a statement or server log); a re-run re-applies the SAME stored password, so Preview is not invalidated |
| c. migrate | applies migrations 001..021, `db/spatial.sql` (only if PostGIS is already installed) and the grants derived from `db/supabase.sql` to `ibvs_staging` only, in one transaction, with a metadata fingerprint of `ibvs` before and after (any difference rolls everything back) |
| d. inspect | effective-privilege inspection from the admin connection (for the role) and from the role's own session, plus a whole-database sweep. Catalog functions only: nothing is attempted against `ibvs` |
| e. Vercel | Preview-only entries via the REST API (sections 4 and 5). The `BETTER_AUTH_SECRET` is stored in Vercel **before** the seed enrols authenticators with it |
| f. seed | bounded synthetic data as `ibvs_staging_app` (section 6); credentials are appended to `.local/staging/credentials.txt` as each account is created (current Windows user only, git-ignored, never printed) |
| g. summary | pass/fail counts, no secrets |

**Local protected state.** `.local/staging/secret-state` holds the Preview `BETTER_AUTH_SECRET` and the staging role
password. It is created with a current-user-only ACL (`%SystemRoot%\System32\icacls.exe`), is git-ignored, is never printed
or logged, and is written **before** a value is used anywhere, so a failed run cannot lose a secret that was already used. A
re-run reuses it. If you delete it while the role exists, a run with Vercel enabled rotates the password and the secret and
updates Vercel in the same run; `-SkipVercel` refuses instead of leaving Preview with a stale password. Treat the file like the
credentials themselves and delete it when the staging environment is retired. It is written to a temporary file with the same
restricted ACL and renamed into place, so an interruption never leaves a truncated file. The temporary file is created
exclusively (`wx`), restricted BEFORE any secret is written (if the restriction fails nothing is written), flushed before the
rename and removed on any error. A leftover `secret-state.<pid>.tmp` from a crash is overwritten with zeros and deleted at the next
start when its process is gone or it is older than 5 minutes; links are never followed and contents are never printed.

**Lost or corrupt local state.** A file that exists but is unreadable or invalid (not JSON, no valid secret) stops the run
before any change with a message that never shows its content: restore it from a backup, or move it aside. A missing file is
fine on a first run. If it is missing while a new secret would replace one in use (Vercel already has a Preview-only
`BETTER_AUTH_SECRET`, the staging schema carries the `seed:synthetic-v1` marker, or administrator TOTP is enrolled in it), the
run STOPS before any write and lists the reasons: enrolled administrator TOTP would stop working with a new secret. Re-run with
`-AcceptSecretRotation` to accept that, or with `-ResetStagingSchema`, which drops the accounts and their TOTP anyway.

**If the confirmation prompt gets no input** (closed stdin, Ctrl+D) the run exits non-zero with "Input ended before the
confirmation was typed; nothing was changed", and the PowerShell wrapper exits non-zero too.

**TLS.** `staging-setup.ps1` sets `NODE_EXTRA_CA_CERTS` to `db\certs\supabase-ca.crt` when it is not already set (checked to
exist), and restores the previous value afterwards. Certificate verification is never disabled (`rejectUnauthorized` stays
true); any host other than localhost requires TLS. The direct host `db.<ref>.supabase.co` is IPv6-only and does not work from
Vercel: use the **session pooler** host for the administrative URL so the derived `DATABASE_URL` works for Preview.

**Environment limitation.** While the script runs, the secrets are plaintext in the PowerShell process and in the environment
of the child Node process; that is how the child receives them. They are never written to disk or put on a command line, and
are removed in `finally`. A `VERCEL_TOKEN` that already existed in your session is restored, not deleted. The seed child gets
an allow-listed environment (no administrative URL, no Vercel token, no production settings).

**Pre-flight warnings** (not failures): Node other than 24.x, and uncommitted changes under `scripts/` or `db/`.

### Fallback: running the pieces by hand

Only the Node runners are supported by hand. Do not put a connection string or password on a command line and do not use
`psql` with one. Set the connection string through the hidden prompt of `staging-setup.ps1` (preferred), or keep it in a
`pgpass` file or `PGPASSWORD` of your own if you choose to use `psql` yourself; then:

```powershell
npx tsx scripts/staging-migrate.ts --dry-run     # prints the plan, no connection
npx tsx scripts/staging-verify-isolation.ts --admin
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
| `BETTER_AUTH_SECRET` | 48 random bytes from a cryptographic generator, created once and kept in `.local/staging/secret-state` | sensitive (an existing plain Preview entry is converted); never reused from production. It encrypts the TOTP secrets, so the seed enrols authenticators only after Vercel holds it, and every re-run writes the same stored value |
| `BETTER_AUTH_URL` | your stable Preview origin | see below |
| `DATABASE_POOL_MAX` | `2` | section 8 explains why this is tight against the role's connection limit |
| `IBVS_EVIDENCE_STORE` | `database` | explicit, so even a leaked bucket setting cannot point Preview at production storage |
| sign-in / GPS settings | fail closed (below) | `IBVS_REQUIRE_SIGN_IN` (resolves to true on Preview), `NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M`, `_MAX_ACCURACY_M`, `_MAX_SOURCE_UNCERTAINTY_M`, `_MAX_AGE_MS` and `IBVS_GPS_PROMOTION_MAX_ACCURACY_M`. They define the GPS rules and must equal production. Defaults in code are 100 m radius, 100 m accuracy, 100 m source uncertainty, 30 s age |

**GPS and sign-in parity fails closed.** An entry Preview inherits is accepted as is. An entry scoped away from Preview
(production only) is copied to a Preview-only entry when its value is readable (type plain); when it is sensitive and
unreadable the run stops (BLOCKED) and asks you to supply the same value with `-PreviewSettingKeys`/`-PreviewSettingValues`.
A supplied value that differs from a readable production value is a blocker unless `-AllowDifferentGpsSettings` is given
(then a loud warning says Preview will not match production). Nothing is ever loosened silently. `IBVS_REQUIRE_ADMIN_MFA` is
not propagated: no code on this head reads it, so setting it would only suggest a control that does not exist.

**Vercel API behaviour.** Every call has a timeout; HTTP 429 is retried honouring `Retry-After`; a paginated entry list stops
the run instead of acting on a partial view; the list is read again immediately before every write; secrets are always sent
as type `sensitive` (an existing plain Preview entry is converted); a create that conflicts (409) is re-listed and either
updated (when the conflicting entry is Preview-only) or reported.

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
`@staging.ibvs.invalid`. TOTP is enrolled for the administrators with the stored `BETTER_AUTH_SECRET`, which Vercel already holds by
then. Passwords, TOTP secrets and backup codes are generated and appended to the restricted credentials file as each account is
created (nothing is printed). A completed seed is recorded by the setup (a `seed:synthetic-v1` row in `ibvs_staging.schema_migrations`);
accounts without that record mean an interrupted run, which stops with exit code 4 and the recovery steps in section 11.
Delete the credentials file when finished.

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
serverless instance holds at most 2, which is tight against a limit of 3: two concurrent Preview instances can already
exhaust it, and the third caller waits or errors. Lower `DATABASE_POOL_MAX` to 1 if you see "too many connections" (the app
then serialises its queries), or raise the limit deliberately. Use the pooled (Supavisor) connection string so many Preview instances share a few real
connections, and avoid concurrent Preview deployments hammering it. Staging connections are counted against the same Supabase
project limit as production, so 3 is the ceiling the kit adds. Raise it only deliberately: `ALTER ROLE ibvs_staging_app CONNECTION LIMIT n;`.
Supavisor may reject `statement_timeout` sent as a connection startup parameter; the role-level `ALTER ROLE ... SET statement_timeout`
that provisioning applies is the fallback and is what actually protects the database.

## 9. Rollback

Touches nothing in `ibvs`:

```sql
DROP SCHEMA ibvs_staging CASCADE;
DROP OWNED BY ibvs_staging_app;      -- only its own default-privilege/grant remnants
DROP ROLE ibvs_staging_app;
```

Then delete the Preview-only Vercel entries (and, if you used the flag, re-add Preview to the narrowed entries if you want
Preview to inherit them again), and remove `.local/staging/credentials.txt` and `.local/staging/secret-state`.

## 10. What local tests prove, and what they cannot

Tests (`tests/staging-isolation.test.ts`, `staging-app-flows.test.ts`, `staging-kit.test.ts`, `staging-audit.test.ts`) run on PGlite with a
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

## 11. Recovery: the state each step leaves and what to do

Every step is re-runnable; re-run the same command after fixing the cause. Nothing secret is lost between runs because the
secret and the role password are stored in `.local/staging/secret-state` before they are used.

| Stopped at | State left | What to do |
|---|---|---|
| a. preflight / Vercel plan / confirmation | nothing changed anywhere | follow the printed instructions (for example narrow an overlapping entry, supply an unreadable GPS value), re-run |
| b. provision | schema and role exist or the transaction rolled back; the role may have no password yet | re-run; the stored password is applied again |
| c. migrate | rolled back as one transaction, or complete; `ibvs` fingerprint unchanged (a difference aborts) | re-run |
| d. inspect | database complete, nothing seeded or published | read the FAIL lines, fix, re-run |
| e. Vercel | database complete; some Preview entries may exist | re-run: entries are updated in place from the stored values; a blocked plan lists the exact dashboard edit |
| f. seed | accounts created so far are in `.local/staging/credentials.txt`; no completion record | exit code 4 on re-run. Use `-ResetStagingSchema` (drops and rebuilds ONLY `ibvs_staging`, typed confirmation, `ibvs` untouched), then the run seeds from scratch with new credentials; the TOTP enrolments of the dropped accounts disappear with them |
| g. summary | complete | none |

Other cases: lost `secret-state` while the role exists: run with Vercel enabled (password and secret are rotated and written to
Vercel in the same run) or use `-RotateRolePassword`; an enrolled authenticator from before the loss needs `-ResetStagingSchema`.
`-SkipVercel` never rotates anything. Ctrl+C at any point behaves like a failure at that step.

## 12. Closed audit findings (staging kit audit)

* PUBLIC default EXECUTE on `ibvs` functions is information only while the role has no USAGE on `ibvs` (the functions are listed);
  it fails if the role does have USAGE. PGlite fixture `buildProductionRealOrder` builds production in the documented manual
  order and proves provisioning succeeds and the fingerprint is unchanged.
* The PostgreSQL 16+ ADMIN OPTION membership the creating admin receives on the new role (INHERIT and SET false) is ignored;
  any other membership still fails.
* Whole-database sweep (role side and admin side), now strict: ANY table, view, materialized view or foreign table outside
  `ibvs_staging` that the role can read or write FAILS, unless it is a catalog object, owned by another extension, a verified
  default allow-list entry, or named by you with `-AllowReadableRelations schema.name` (the report lists those verbatim as INFO).
  Views over `ibvs` relations (direct or through other views) FAIL unless `security_invoker`.
* Default allow-list (`public`/`extensions` `spatial_ref_sys`, `geometry_columns`, `geography_columns`, `pg_stat_statements`,
  `pg_stat_statements_info`) is NOT trusted by name. An entry is trusted only when the catalogs show the object is owned by the
  expected extension (`pg_depend` deptype `e` to `pg_extension`: `postgis`, or `pg_stat_statements`), in the expected schema, of the
  expected relkind, and the staging role has no INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER (table or column level) on it. A
  same-named ordinary table, the wrong extension, missing metadata or a failed query FAILS the sweep, naming the object.
* SECURITY DEFINER functions are never allow-listed automatically. An executable one FAILS when its definition mentions `ibvs` OR its
  owner can reach `ibvs` (any superuser-owned or `postgres`-owned definer qualifies); one whose owner cannot reach `ibvs` is a warning.
  Each blocked function is printed with its exact identity (`schema.name(argtypes)`, oid), owner, whether the owner can reach `ibvs`,
  the owner's superuser/bypassrls flags, EXECUTE grantees (PUBLIC / the staging role flagged), whether `search_path` is pinned,
  language, source length and the first comment line (never the source). The only exception is an explicit
  `-AllowReadableRelations 'schema.fn(argtypes)'` using the full identity (quote it: the argument list contains a comma; `fn()` for
  none). The database resolves it to one function; a bare `schema.fn` never allow-lists a function (and the failure names the overload
  count), an entry that matches no function fails, and a malformed entry stops the run before anything is changed.
  Review checklist before approving a definer:
  1. Owner: expected role? Superuser/BYPASSRLS owners or owners that can reach `ibvs` make it a path to production data.
  2. Purpose: you know what it does (read the definition as the administrator).
  3. `search_path` pinned on the function (an unpinned definer can be hijacked through objects the role can shadow).
  4. Grantees: who may EXECUTE it; prefer `REVOKE EXECUTE ... FROM PUBLIC` over allow-listing.
  Supabase-managed helpers (event-trigger and RLS helpers) may appear in this list on a real project. Review each one individually;
  none is allow-listed by default, and no Supabase function name is trusted by this kit.
  On a first real run, if the sweep names something normal, review it, then add it and re-run.
* Rewrite and guard are case-insensitive; forms that cannot be rewritten safely (`public.ibvs.t`, `"IBVS"`) stop the run. Migrations
  run as the administrative role (a dedicated migration role without rights on `ibvs` was not adopted: it would need object-owner
  privileges for the grants and extension steps); the compensating controls are the text guard, the `SET LOCAL search_path` and the
  fingerprint comparison with rollback.
