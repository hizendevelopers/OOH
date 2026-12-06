# Migrations 020 and 021 on Supabase: order of operations, recovery, rollback, and what only a real database can prove

Scope: `db/manual/apply-020-021-supabase.sql` (adds `ibvs.mfa_step_up_attempts`, `ibvs.mfa_step_ups` and index `ibvs.assignments_org_list`, and records `020_mfa_step_up.sql` and `021_assignment_list_index.sql`).
Everything below that is marked **tested** is exercised on a local PGlite database by `tests/db-verification-*.test.ts`. The SQL blocks tagged `sql:retire` and `sql:drop` are read from this file by the tests, so the SQL you run is the SQL that was tested.
Run all SQL as the project owner (`postgres`) in the Supabase SQL Editor on the IBVS project. Never run it through the `ibvs_app` connection. Do not run `npm run db:*`, `user:*` or `org:*` against production: they load production credentials through `scripts/with-app-env.mjs`.

## 1. Order of operations (production)

| # | Step | Who | Notes |
|---|---|---|---|
| 0 | Release candidate built, **not deployed**. Deployed app stays `main` @ `51e6076`. | owner | Deploying the candidate first makes `/api/health` return 503 and disables step-up (tested: `db-verification-at018`). |
| 1 | Read-only pre-checks (section 2). Stop on any surprise. | owner | |
| 2 | Backup point. Dashboard, Database, Backups: confirm a backup from today and, if the plan has PITR, that it is on. Write down the UTC time just before step 3. | owner | The script changes no existing row, so a restore is for an unrelated accident only. For a schema-only problem use forward recovery or rollback below, never a restore. |
| 3 | Paste and run the whole script once. | owner | Sets `lock_timeout 5s` and `statement_timeout 2min` itself (`SET LOCAL`, ends with the transaction). Expected well under 1 second on about 2,750 visits. |
| 4 | Read-only validation (section 3). | owner | |
| 5 | Deploy the release candidate. | owner | `/api/health` must be 200; administrator page `/api/admin/health` must show 20 of 20. |
| 6 | Run the candidate's deployment gate from CI or an owner shell with `DATABASE_SCHEMA=ibvs` (section 7). Expect `Migrations verified: 20 recorded, none missing or out of order.` | owner | Between steps 3 and 5, `main`'s own `db:verify` reports `unexpected: 020...` and `unexpected: 021...`. That is expected and harmless (tested against the real old script). Public `/api/health` on `main` stays 200. |
| 7 | Sign in as an administrator in a session older than the window, make a sensitive change, enter the step-up code, check `SELECT count(*) FROM ibvs.mfa_step_ups` is at least 1. | owner | Sessions created before step 3 keep working and are never signed out (tested). |

## 2. Read-only pre-checks (before step 3)

```sql
-- a) 018 recorded, 020/021 absent, 019 absent. Expect 1, 0, 0.
SELECT count(*) FILTER (WHERE name = '018_site_name_translations.sql') AS has_018,
       count(*) FILTER (WHERE name IN ('020_mfa_step_up.sql','021_assignment_list_index.sql')) AS has_020_021,
       count(*) FILTER (WHERE name LIKE '019%') AS has_019
  FROM ibvs.schema_migrations;
-- b) none of the new objects exist, and the helper function does. Expect NULL, NULL, NULL, then a value.
SELECT to_regclass('ibvs.mfa_step_ups'), to_regclass('ibvs.mfa_step_up_attempts'), to_regclass('ibvs.assignments_org_list');
SELECT to_regprocedure('ibvs.deny_change()');
SELECT rolname FROM pg_roles WHERE rolname = 'ibvs_app';                      -- 1 row
-- c) there is NO second copy of the application in the public schema (see finding F6). Expect NULL.
SELECT to_regclass('public.schema_migrations');
-- d) row counts to compare afterwards.
SELECT (SELECT count(*) FROM ibvs.assignments) assignments, (SELECT count(*) FROM ibvs."user") users,
       (SELECT count(*) FROM ibvs.session) sessions, (SELECT count(*) FROM ibvs.audit_events) audit_events;
-- e) nothing long-running that holds locks on the tables the script locks.
SELECT pid, state, now() - xact_start AS xact_age, left(query, 80)
  FROM pg_stat_activity WHERE datname = current_database() AND xact_start IS NOT NULL ORDER BY xact_start;
-- f) the runtime role can read every application table (finding F11). Expect 0 rows, or know why not.
SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'ibvs' AND c.relkind IN ('r','v') AND NOT has_table_privilege('ibvs_app', c.oid, 'SELECT');
```

## 3. Validation (after step 3, read-only)

```sql
SELECT name, applied_at FROM ibvs.schema_migrations WHERE name >= '018' ORDER BY name;          -- 018, 020, 021
SELECT i.indisvalid, i.indisready FROM pg_index i WHERE i.indexrelid = 'ibvs.assignments_org_list'::regclass;  -- t, t
SELECT c.relname, t.tgname, t.tgfoid::regprocedure FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
 WHERE c.relname IN ('mfa_step_ups','mfa_step_up_attempts') AND NOT t.tgisinternal;               -- 2 rows, ibvs.deny_change()
SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
 WHERE table_schema = 'ibvs' AND table_name IN ('mfa_step_ups','mfa_step_up_attempts') AND grantee <> 'postgres' ORDER BY 1,2,3;
   -- exactly ibvs_app INSERT and SELECT on each table; nothing for anon, authenticated, service_role
SELECT relname, relrowsecurity FROM pg_class WHERE oid IN ('ibvs.mfa_step_ups'::regclass, 'ibvs.mfa_step_up_attempts'::regclass);  -- both false
SELECT has_table_privilege('ibvs_app','ibvs.mfa_step_ups','UPDATE') u, has_table_privilege('ibvs_app','ibvs.mfa_step_ups','DELETE') d;  -- f, f
SHOW search_path;                                                    -- unchanged editor default: the script's SET LOCAL did not leak
```
If anon, authenticated or service_role show a grant (a Supabase default privilege), run `REVOKE ALL ON ibvs.mfa_step_ups, ibvs.mfa_step_up_attempts FROM PUBLIC, anon, authenticated, service_role;`.
If row security is on for the new tables (Supabase's automatic RLS event trigger), run `ALTER TABLE ibvs.mfa_step_ups DISABLE ROW LEVEL SECURITY; ALTER TABLE ibvs.mfa_step_up_attempts DISABLE ROW LEVEL SECURITY;` to match every other ibvs table. Otherwise the INSERTs from `ibvs_app` fail.

## 4. Forward recovery: the script fails in the SQL Editor

The script is one transaction (`BEGIN` ... `COMMIT`). Whatever fails, either everything applied or nothing did (tested: injected failure after the first table, its index and trigger exist; the whole thing rolled back; refusal when 018 is absent; refusal on a second run).

| What you see | What it means | Do this |
|---|---|---|
| Error text "Migration 018 is not recorded" or "020 or 021 is already recorded" | The guard stopped the script before any change. | Run `ROLLBACK;` in the same editor tab. Run section 2(a). If 020/021 are already recorded, the script ran before: go to section 3, do not run it again. If 018 is missing, stop: the database is not in the expected state. |
| `lock timeout` (SQLSTATE 55P03) or `canceling statement due to lock timeout` | Another transaction holds a conflicting lock on `assignments`, `organizations` or `user`. Nothing was applied. | `ROLLBACK;`. Run section 2(e) to see the blocker. Wait for it, or ask the person running it. Run the **whole** script again. Never run part of it. |
| `statement timeout` (57014) | Something was far slower than expected (2 minutes). Nothing was applied. | `ROLLBACK;`, check the database load, retry the whole script. |
| `already exists` for a table or index | A previous partial manual attempt left an object. | `ROLLBACK;`. Inspect with section 2(b). Do not drop anything until you know what created it. If the object is empty and unreferenced, drop it, then run the whole script. |
| `permission denied` | The editor session is not the owner (`postgres`). | `ROLLBACK;`, reopen the editor as the project owner. |
| Browser tab closed, connection lost, or no result shown | The server rolls back an open transaction when the connection ends. | Run section 2(a). 020/021 absent: run the whole script again. Present: it committed, go to section 3. |
| Script succeeded but validation shows wrong grants or row security | Committed; only step-up is affected. | Apply the fix lines under section 3. No rollback needed. |
| `COMMIT` returned but the candidate still reports 503 | History row missing, or the wrong schema is being read. | Section 2(a) in `ibvs`; check the application's `DATABASE_SCHEMA` is `ibvs` (section 6). |

Never restore from backup for any of these: nothing outside the new objects ever changed.

## 5. Backing out the application without dropping any table

The schema change is additive, and the previously deployed application never references the new objects (`git grep` at `51e6076`: no hits; tested by running the old application's real route handlers).

1. Redeploy `main` @ `51e6076` (a Vercel rollback to the previous deployment is enough).
2. Leave tables, index and history rows exactly as they are.
3. What you will see, all tested:
   - `/api/health` on the old application: 200, `{"status":"ok"}`.
   - Sessions created by the candidate (including those that stepped up) keep working in the old application. The old application measures the 15-minute window from sign-in alone and has no step-up route, so an administrator whose window has passed signs in again, as before step-up existed.
   - The old application's `db:verify` (run from the old checkout) prints `unexpected: 020_mfa_step_up.sql` and `unexpected: 021_assignment_list_index.sql` and exits 1. It is a false alarm for as long as 020/021 are intentionally in place. Do not use it as a gate while the candidate is withdrawn but the schema stays.
   - The step-up rows already written stay in the append-only tables and in `audit_events`.
4. To go forward again, redeploy the candidate. Nothing else is needed.

## 6. Dropping the 020/021 objects (only if the owner must)

Do this only after step 1 of section 5: the candidate must no longer be deployed, because with the history rows gone it reports 503, and with the tables gone it cannot step up. The old application is unaffected either way (tested).

**Is it safe given audit history?** The two tables are the append-only security record of step-up attempts, and dropping them destroys that record (session id, method, time, a one-way code hash). A smaller copy survives: every step-up outcome is also written to `audit_events` (action `mfa.step_up`, with outcome, method and reason, but no session id and no code hash). That table is untouched by this rollback (tested: its row count and checksum are identical before and after). So a drop loses detail, not the fact that each attempt happened. The default procedure below therefore **retires** the tables into a private schema instead of dropping them, which loses nothing. A hard drop is a separate block that refuses to run until you confirm you exported the rows.

Locks: both blocks set `lock_timeout 5s`; `DROP INDEX` and `DROP TABLE` take an ACCESS EXCLUSIVE lock on the object, and removing a foreign key briefly locks `organizations` and `"user"`. At about 2,750 visits and nearly empty new tables this takes milliseconds. If it times out, nothing changed: retry.

### 6a. Retire (recommended): keep every row, put the tables out of the application's reach

<!-- sql:retire -->
```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';
SET LOCAL search_path TO ibvs, public;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM ibvs.schema_migrations WHERE name = '020_mfa_step_up.sql') THEN
    RAISE EXCEPTION '020 is not recorded; nothing to retire';
  END IF;
  IF to_regclass('ibvs_retired.mfa_step_ups') IS NOT NULL OR to_regclass('ibvs_retired.mfa_step_up_attempts') IS NOT NULL THEN
    RAISE EXCEPTION 'ibvs_retired already holds step-up tables from an earlier rollback; rename them first';
  END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS ibvs_retired;
REVOKE ALL ON SCHEMA ibvs_retired FROM PUBLIC, anon, authenticated;
ALTER TABLE ibvs.mfa_step_ups SET SCHEMA ibvs_retired;
ALTER TABLE ibvs.mfa_step_up_attempts SET SCHEMA ibvs_retired;
REVOKE ALL ON ibvs_retired.mfa_step_ups, ibvs_retired.mfa_step_up_attempts FROM ibvs_app;
DROP INDEX IF EXISTS ibvs.assignments_org_list;
DELETE FROM ibvs.schema_migrations WHERE name IN ('020_mfa_step_up.sql', '021_assignment_list_index.sql');
COMMIT;
```

After it: the history is 001-018 again, the old application's `db:verify` passes (tested), the retired tables keep their rows, their append-only triggers and their foreign keys (so deleting a user or organization that has step-up rows still fails, finding F7), and `ibvs_app` cannot see them. The script can be run again: it recreates empty tables in `ibvs`. To bring the old rows back instead, move them back with `ALTER TABLE ibvs_retired.<name> SET SCHEMA ibvs;` for both tables, recreate the index, and re-insert the two history rows with their original names.
`DROP INDEX` is optional: `assignments_org_list` is harmless to the old application and the script uses `IF NOT EXISTS`. Drop it only if you want the exact pre-script state.

### 6b. Hard drop (only after an export, and only on an explicit owner decision)

First export the rows somewhere the owner keeps, for example in the SQL Editor `COPY` is not available, so use the dashboard's CSV export of `ibvs.mfa_step_ups` and `ibvs.mfa_step_up_attempts`, or `psql` from the owner's own shell: `\copy ibvs.mfa_step_up_attempts TO 'attempts.csv' CSV HEADER` and the same for `ibvs.mfa_step_ups`. Then change the confirmation value below from `REPLACE_WITH_exported` to `exported`.

<!-- sql:drop -->
```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';
SET LOCAL search_path TO ibvs, public;
SET LOCAL ibvs.confirm_drop = 'REPLACE_WITH_exported';
DO $$ BEGIN
  IF coalesce(current_setting('ibvs.confirm_drop', true), '') <> 'exported' THEN
    RAISE EXCEPTION 'Export the step-up rows first, then set ibvs.confirm_drop to exported';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ibvs.schema_migrations WHERE name = '020_mfa_step_up.sql') THEN
    RAISE EXCEPTION '020 is not recorded; nothing to drop';
  END IF;
END $$;
DROP TABLE ibvs.mfa_step_ups;
DROP TABLE ibvs.mfa_step_up_attempts;
DROP INDEX IF EXISTS ibvs.assignments_org_list;
DELETE FROM ibvs.schema_migrations WHERE name IN ('020_mfa_step_up.sql', '021_assignment_list_index.sql');
COMMIT;
```

`ibvs.deny_change()` is shared with older tables and is never dropped. Nothing else depends on the new objects (tested: after either block the old application works and the script applies cleanly again).

## 7. Supabase specifics from this repository

| Topic | What the repository does | Notes for the owner |
|---|---|---|
| Role model | Application connects as `ibvs_app.<project-ref>` (a login role with a password), never `postgres`. `db/supabase.sql` revokes everything on schema `ibvs` from PUBLIC, `anon`, `authenticated`; grants `ibvs_app` USAGE, SELECT on all tables, INSERT/UPDATE/DELETE on named tables; `ALTER ROLE ibvs_app SET search_path = ibvs, extensions, public`. The new tables get SELECT and INSERT only (020's own grant block and the manual script). | Grants are per table, and `db/supabase.sql` runs once. A table created later gets nothing unless its own migration grants it. Migrations 007 to 009 do not (finding F11); check section 2(f). |
| `DATABASE_SCHEMA` | Must be `ibvs` on the hosted project (docs/SUPABASE_SETUP.md). The code default is `public` (`env.ts`). It only sets the connection's `search_path` (`-c search_path=ibvs,extensions,public`). | With the wrong value `/api/health` returns 503 (tested). With a stray second copy in `public`, health and `db:verify` report success against an empty database (tested; finding F6). Check section 2(c) is NULL. |
| Pooler | Session pooler, port 5432, host `*.pooler.supabase.com`. `pg` Pool, at most 5 connections (`DATABASE_POOL_MAX`), unnamed statements only, only `pg_advisory_xact_lock` (transaction-scoped), `SET LOCAL` inside transactions, no LISTEN, no temp tables, no session `SET` (tested by source scan in `db-verification-supabase-contract.test.ts`). The code would therefore also work behind a transaction-mode pooler (port 6543), but see "only on a real instance". | Prefer the role-level `search_path` that `db/supabase.sql` sets over the `options` startup parameter, because poolers have historically ignored or rejected `options`. |
| TLS | For `*.supabase.co` and `*.pooler.supabase.com` the code forces `ssl: { rejectUnauthorized: true }` and refuses `sslmode` other than `verify-full` (tested). | Windows `sslrootcert` paths do not belong in the hosted environment (docs/SUPABASE_SETUP.md). |
| Row security | No migration enables RLS (tested by scan); the schema is private and reached only by `ibvs_app`. Supabase's automatic RLS event trigger may enable it on new tables in `public`; the script puts new tables in `ibvs`, but section 3 checks anyway. | |
| Extensions | PostGIS is installed into schema `extensions` by `db/spatial.sql` and exercised by `npm run test:postgis` and the CI job `spatial-contract`. Migrations 020/021 do not use it. | PGlite has no PostGIS. |
| Timeouts | The script sets its own `lock_timeout` (5s) and `statement_timeout` (2min) with `SET LOCAL`. The SQL Editor's own default statement timeout, and whether it sends the whole script as one call, depend on the dashboard version. | Not verifiable locally. If the editor splits the script into several calls, `BEGIN`/`COMMIT` could be separated: use the section 8 psql route instead. |
| Stale snapshots | `db/schema.sql` records migrations 001 to 006 only; `db/schema-fresh.sql` ends at 006. A project built from either one is at 006, not 018 (tested; finding F12). | After the script succeeds, regenerate with `npm run db:schema:export` from an owner shell with the right environment, or tell anyone building a new project to run the migrations and manual scripts instead. |

## 8. What can only be verified on a real PostgreSQL or Supabase instance, and how

Not provable on PGlite (single connection, WebAssembly, no PostGIS, no pooler, no platform defaults): lock queues and `lock_timeout`/`statement_timeout` behaviour under concurrent load; the SQL Editor's transaction handling; Supabase default privileges and the automatic RLS trigger; the pooler (session versus transaction mode, whether `options=-c search_path` is accepted, prepared statements); TLS with the Supabase CA; PostGIS contract tests; `CREATE INDEX` timing at real data volume; PITR restore; behaviour of the real `ibvs_app` login role (password, `CONNECTION LIMIT`).

Use an isolated database: a Supabase branch of the project, or a throwaway Supabase project, or a restored copy of last night's backup in a throwaway project. Never the production project. Everything below runs in the owner's own shell. The connection string is typed into the shell, never written to a file, and never pasted into the repository or a chat.

```bash
# Bash. Read the string without echo and keep it only in this shell's environment.
read -rs -p "Isolated database URL (owner role): " ISOLATED_DB_URL; echo; export ISOLATED_DB_URL
psql "$ISOLATED_DB_URL" -X -v ON_ERROR_STOP=1 -c "select current_database(), current_user, inet_server_addr()"
# Stop here unless that is the isolated database. Compare with the project reference in the dashboard.
```
```powershell
# PowerShell equivalent (the value is visible while typing; close the window afterwards).
$env:ISOLATED_DB_URL = Read-Host "Isolated database URL (owner role)"
psql $env:ISOLATED_DB_URL -X -v ON_ERROR_STOP=1 -c "select current_database(), current_user, inet_server_addr()"
```

1. **Build an 018-state database** (skip when restoring a backup). From the repository root at the release commit, in the same shell:
   ```bash
   cat > /tmp/build-018.psql <<'EOF'
   \set ON_ERROR_STOP on
   CREATE SCHEMA IF NOT EXISTS extensions;
   CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA extensions;
   CREATE SCHEMA IF NOT EXISTS ibvs;
   DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ibvs_app') THEN CREATE ROLE ibvs_app LOGIN NOINHERIT; END IF;
   END $$;
   SET search_path TO ibvs, extensions, public;
   CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
   \i db/migrations/001_core.sql
   INSERT INTO schema_migrations(name) VALUES ('001_core.sql');
   \i db/migrations/002_inspections.sql
   INSERT INTO schema_migrations(name) VALUES ('002_inspections.sql');
   \i db/migrations/003_human_review.sql
   INSERT INTO schema_migrations(name) VALUES ('003_human_review.sql');
   \i db/migrations/004_analysis_admission.sql
   INSERT INTO schema_migrations(name) VALUES ('004_analysis_admission.sql');
   \i db/migrations/005_review_queue_index.sql
   INSERT INTO schema_migrations(name) VALUES ('005_review_queue_index.sql');
   \i db/migrations/006_location_management.sql
   INSERT INTO schema_migrations(name) VALUES ('006_location_management.sql');
   \i db/supabase.sql
   \i db/manual/apply-007-009-supabase.sql
   \i db/manual/apply-010-011-012-supabase.sql
   \i db/manual/apply-013-supabase.sql
   \i db/manual/apply-014-supabase.sql
   \i db/manual/apply-015-supabase.sql
   \i db/manual/apply-016-supabase.sql
   \i db/manual/apply-017-supabase.sql
   \i db/manual/apply-018-supabase.sql
   EOF
   psql "$ISOLATED_DB_URL" -X -f /tmp/build-018.psql
   ```
   Then give `ibvs_app` a password (`ALTER ROLE ibvs_app PASSWORD '...'` typed in the SQL Editor or psql, never a file) and add the grants for migrations 007 to 009 if section 2(f) lists them.
2. **Pre-checks** (section 2), then **apply with psql** as the owner: `psql "$ISOLATED_DB_URL" -X -v ON_ERROR_STOP=1 -f db/manual/apply-020-021-supabase.sql`. Then section 3. Then also paste the same file into the SQL Editor on a second 018-state copy, to see how the editor handles it.
3. **Lock behaviour.** Terminal 1: `psql "$ISOLATED_DB_URL"`, then `BEGIN; LOCK TABLE ibvs.assignments IN ACCESS EXCLUSIVE MODE;` and leave it open. Terminal 2: run the script. Expected: error `55P03` after about 5 seconds and no new objects (`to_regclass` NULL). Then `ROLLBACK;` in terminal 1 and rerun: success. This proves the `lock_timeout` guard.
4. **Grants as the real role.** `psql "postgresql://ibvs_app.<project-ref>@<host>:5432/postgres?sslmode=verify-full"` (type the password at the prompt): `SELECT count(*) FROM ibvs.mfa_step_ups;` works; `INSERT` works with valid keys; `UPDATE ibvs.mfa_step_ups SET method='totp';` and `DELETE FROM ibvs.mfa_step_up_attempts;` fail with `permission denied`; `SHOW search_path;` shows `ibvs, extensions, public`.
5. **Pooler.** Repeat step 4 against the session pooler (5432) and the transaction pooler (6543) hosts from the Connect dialog. Check `SHOW search_path;` without any `options`. Then with `?options=-c%20search_path%3Dibvs`: if it is rejected or ignored on a pooler, rely on the role-level setting, which is what `db/supabase.sql` configures. Run the application's own pattern: `BEGIN; SELECT pg_advisory_xact_lock(hashtext('x')); COMMIT;` on the transaction pooler.
6. **Application against the isolated database.** In the same shell, with every setting given explicitly so that no file supplies a production value (a process environment variable takes precedence over `.env.local` in Next.js, but confirm with the health page that the database is the isolated one):
   ```bash
   export DATABASE_URL="postgresql://ibvs_app.<project-ref>:<password-typed-here>@<pooler-host>:5432/postgres?sslmode=verify-full"
   export DATABASE_SCHEMA=ibvs BETTER_AUTH_SECRET="$(openssl rand -base64 48)" BETTER_AUTH_URL=http://localhost:3000 IBVS_REQUIRE_SIGN_IN=true
   npx tsx scripts/verify-migrations.ts      # direct, not through with-app-env: expect "Migrations verified: 20 recorded ..."
   npm run dev                               # then GET /api/health -> 200; sign in; step-up; check ibvs.mfa_step_ups
   ```
   Repeat `verify-migrations.ts` with `DATABASE_SCHEMA=public` to see the crash on the real driver, and before the script to see the two `missing` lines.
7. **PostGIS contract test.** `IBVS_POSTGIS_TEST_URL="$ISOLATED_DB_URL" npm run test:postgis` (it only uses temporary tables inside a rolled-back transaction, and needs `postgis` installed in `extensions`).
8. **Rollback rehearsal.** Run section 6a on a copy that has step-up rows, then the old application's `db:verify`, then the script again.
9. **Restore rehearsal.** In the dashboard, restore a PITR point taken before step 2 into a throwaway project and confirm the tables are absent there.

When finished: drop the branch or delete the throwaway project, and close the shell (`unset ISOLATED_DB_URL DATABASE_URL`).
