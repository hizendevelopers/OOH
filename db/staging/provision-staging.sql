-- IBVS staging isolation, step 1 of 3: provision. Run as the ADMIN role (postgres), once or repeatedly.
--
--   psql "$env:STAGING_ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/staging/provision-staging.sql
--   (or, simply, run scripts/staging-setup.ps1, which runs this file for you)
--
-- What it does, and ONLY this:
--   * creates schema ibvs_staging (owner = the admin role running this file);
--   * creates the login role ibvs_staging_app (restricted, connection limit 3, role-level timeouts,
--     search_path = ibvs_staging, extensions, public) with NO password: the password is set separately
--     (psql: \password ibvs_staging_app ; or scripts/staging-setup.ps1, which generates one);
--   * grants that role USAGE on ibvs_staging, plus USAGE on the shared "extensions" schema for PostGIS (an additive
--     grant to the NEW role only; production already grants ibvs_app the same), nothing else;
--   * keeps the Supabase API roles (anon, authenticated, service_role) and PUBLIC out of ibvs_staging;
--   * sets default privileges for objects the admin role creates LATER in ibvs_staging only;
--   * proves, without changing anything, that the new role has no access to schema ibvs.
--
-- What it NEVER does: it does not GRANT, REVOKE, ALTER or CREATE anything on schema ibvs, on ibvs_app,
-- or on any production role, and it never alters existing shared objects (public, extensions, pg_catalog);
-- the only shared-object change is the additive USAGE grant on "extensions" to the new role, described above.
-- Table-level grants for ibvs_staging_app are applied by staging-migrate after the tables exist
-- (derived from db/supabase.sql so they mirror what ibvs_app gets in production).
-- Nothing in this file contains a password or a connection string.
BEGIN;

DO $staging$
DECLARE
  admin_role constant text := current_user;
BEGIN
  IF admin_role IN ('ibvs_staging_app', 'ibvs_app') THEN
    RAISE EXCEPTION 'Run this file as the administrative role, not as %', admin_role;
  END IF;
  IF to_regnamespace('ibvs') IS NULL THEN
    RAISE EXCEPTION 'Schema ibvs was not found in this database; this does not look like the IBVS project. Stopping.';
  END IF;

  -- 1. The staging schema, owned by the admin role. IF NOT EXISTS keeps re-runs harmless.
  IF to_regnamespace('ibvs_staging') IS NULL THEN
    EXECUTE format('CREATE SCHEMA ibvs_staging AUTHORIZATION %I', admin_role);
  ELSIF (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'ibvs_staging') <> admin_role THEN
    RAISE EXCEPTION 'Schema ibvs_staging exists but is owned by another role; stopping';
  END IF;

  -- 2. The restricted login role. Created without a password (it cannot log in until one is set).
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ibvs_staging_app') THEN
    CREATE ROLE ibvs_staging_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 3;
  END IF;
  -- Re-assert the attributes, but ONLY the ones that differ. On Supabase the administrative role is not a superuser, and
  -- PostgreSQL refuses ALTER ROLE ... REPLICATION/BYPASSRLS/SUPERUSER (even the NO form) unless the caller holds that attribute,
  -- so naming an attribute that is already right would fail needlessly ("permission denied to alter role").
  DECLARE
    r pg_roles%ROWTYPE;
    clauses text := '';
  BEGIN
    SELECT * INTO r FROM pg_roles WHERE rolname = 'ibvs_staging_app';
    IF NOT r.rolcanlogin THEN clauses := clauses || ' LOGIN'; END IF;
    IF r.rolsuper THEN clauses := clauses || ' NOSUPERUSER'; END IF;
    IF r.rolcreatedb THEN clauses := clauses || ' NOCREATEDB'; END IF;
    IF r.rolcreaterole THEN clauses := clauses || ' NOCREATEROLE'; END IF;
    IF r.rolreplication THEN clauses := clauses || ' NOREPLICATION'; END IF;
    IF r.rolbypassrls THEN clauses := clauses || ' NOBYPASSRLS'; END IF;
    IF r.rolinherit THEN clauses := clauses || ' NOINHERIT'; END IF;
    IF r.rolconnlimit <> 3 THEN clauses := clauses || ' CONNECTION LIMIT 3'; END IF;
    IF clauses <> '' THEN
      EXECUTE 'ALTER ROLE ibvs_staging_app WITH' || clauses;
    END IF;
  END;

  -- 3. Not a member of any role, and nobody is a member of it. Only memberships of THIS role are removed.
  --    (A membership held by another role would be a production-visible change, so it stops the run instead.)
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'ibvs_staging_app') THEN
    RAISE EXCEPTION 'ibvs_staging_app is a member of another role; remove that membership and re-run';
  END IF;
  -- PostgreSQL 16+ gives the creating role an ADMIN OPTION membership (INHERIT and SET false); that row is expected.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles mm ON mm.oid = m.member
    WHERE r.rolname = 'ibvs_staging_app'
      AND NOT (mm.rolname = admin_role AND COALESCE(to_jsonb(m)->>'inherit_option', 'false') = 'false' AND COALESCE(to_jsonb(m)->>'set_option', 'false') = 'false')
  ) THEN
    RAISE EXCEPTION 'Another role is a member of ibvs_staging_app; remove that membership and re-run';
  END IF;

  -- 4. Role-level settings, applied at every login of that role (also through the pooler).
  --    search_path: the staging schema first. "extensions" is where Supabase installs PostGIS, and "public"
  --    matches what the application itself requests (options=-c search_path=<schema>,extensions,public).
  --    Schema ibvs is deliberately absent. Timeouts bound runaway workloads.
  ALTER ROLE ibvs_staging_app SET search_path = ibvs_staging, extensions, public;
  ALTER ROLE ibvs_staging_app SET statement_timeout = '30s';
  ALTER ROLE ibvs_staging_app SET lock_timeout = '5s';
  ALTER ROLE ibvs_staging_app SET idle_in_transaction_session_timeout = '30s';

  -- 5. Access to the staging schema only. No CREATE on the schema, so no DDL.
  REVOKE ALL ON SCHEMA ibvs_staging FROM PUBLIC;
  GRANT USAGE ON SCHEMA ibvs_staging TO ibvs_staging_app;
  -- PostGIS lives in "extensions" on Supabase; production grants the same USAGE to ibvs_app.
  IF to_regnamespace('extensions') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA extensions TO ibvs_staging_app;
  END IF;

  -- 6. Supabase API roles must have nothing in the staging schema (and it must not be exposed by the Data API).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON SCHEMA ibvs_staging FROM anon;
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON TABLES FROM anon', admin_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON SEQUENCES FROM anon', admin_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON FUNCTIONS FROM anon', admin_role);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON SCHEMA ibvs_staging FROM authenticated;
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON TABLES FROM authenticated', admin_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON SEQUENCES FROM authenticated', admin_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON FUNCTIONS FROM authenticated', admin_role);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON SCHEMA ibvs_staging FROM service_role;
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON TABLES FROM service_role', admin_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON SEQUENCES FROM service_role', admin_role);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE ALL ON FUNCTIONS FROM service_role', admin_role);
  END IF;

  -- 7. Objects the admin role creates later in ibvs_staging: never PUBLIC; the app may read tables and execute
  --    functions (the precise per-table grants are then applied by staging-migrate, mirroring production).
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC', admin_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging GRANT SELECT ON TABLES TO ibvs_staging_app', admin_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ibvs_staging GRANT EXECUTE ON FUNCTIONS TO ibvs_staging_app', admin_role);

  -- 8. Read-only proof (nothing is changed here): the role has no privilege of any kind on schema ibvs.
  --    The tests use the effective-privilege functions on object ids, so no production object is touched.
  --    A REVOKE on ibvs is deliberately NOT issued: for a role with no grants it is a no-op that could still
  --    rewrite an ibvs ACL entry, and this script must leave ibvs byte-for-byte unchanged.
  IF has_schema_privilege('ibvs_staging_app', 'ibvs', 'USAGE') OR has_schema_privilege('ibvs_staging_app', 'ibvs', 'CREATE') THEN
    RAISE EXCEPTION 'ibvs_staging_app has a privilege on schema ibvs (through PUBLIC or a grant); stopping and rolling back';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ibvs' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND (CASE WHEN c.relkind = 'S'
             THEN has_sequence_privilege('ibvs_staging_app', c.oid, 'USAGE') OR has_sequence_privilege('ibvs_staging_app', c.oid, 'SELECT') OR has_sequence_privilege('ibvs_staging_app', c.oid, 'UPDATE')
             ELSE has_table_privilege('ibvs_staging_app', c.oid, 'SELECT') OR has_table_privilege('ibvs_staging_app', c.oid, 'INSERT')
               OR has_table_privilege('ibvs_staging_app', c.oid, 'UPDATE') OR has_table_privilege('ibvs_staging_app', c.oid, 'DELETE')
               OR has_table_privilege('ibvs_staging_app', c.oid, 'TRUNCATE') OR has_table_privilege('ibvs_staging_app', c.oid, 'REFERENCES')
               OR has_table_privilege('ibvs_staging_app', c.oid, 'TRIGGER') OR has_any_column_privilege('ibvs_staging_app', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES') END)
  ) THEN
    RAISE EXCEPTION 'ibvs_staging_app has a privilege on an ibvs table, view or sequence; stopping and rolling back';
  END IF;
  -- Functions carry a default PUBLIC EXECUTE in some builds (for example when supabase.sql ran before later migrations).
  -- That is unreachable without USAGE on the schema, which was just proven absent, so it is reported, not fatal.
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'ibvs' AND has_function_privilege('ibvs_staging_app', p.oid, 'EXECUTE')) THEN
    RAISE NOTICE 'Some ibvs functions keep the default PUBLIC EXECUTE; unreachable without schema USAGE, which ibvs_staging_app does not have.';
  END IF;
  RAISE NOTICE 'ibvs_staging provisioned; ibvs_staging_app has no privilege on schema ibvs. Set its password next.';
END
$staging$;

COMMIT;
