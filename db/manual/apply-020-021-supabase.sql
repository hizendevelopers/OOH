-- Apply migrations 020 (administrator step-up re-verification) and 021 (administrator visit list index) to the
-- hosted IBVS database. Run in the Supabase SQL Editor as the project owner. Take a backup first, and check that
-- 018 is recorded before running. Deploy the application code that uses 020 only after this has run (the code
-- tolerates a missing 020 by measuring the 15-minute window from sign-in alone, but step-up will not work).
-- It adds two new append-only tables and one index, and changes no existing data. Migration 019 does not exist.
-- One transaction: it either applies fully or not at all. If any statement fails, run ROLLBACK before anything else
-- in the same editor session, then fix the cause and run the whole script again.
-- Settings are SET LOCAL, so they end with the transaction and never leak into the session. lock_timeout stops the
-- script (and rolls it back) instead of queueing behind a long transaction and blocking the application behind it.
BEGIN;
SET LOCAL search_path TO ibvs, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM ibvs.schema_migrations WHERE name = '018_site_name_translations.sql') THEN
    RAISE EXCEPTION 'Migration 018 is not recorded in ibvs.schema_migrations; stop and review';
  END IF;
  IF EXISTS (SELECT 1 FROM ibvs.schema_migrations WHERE name IN ('020_mfa_step_up.sql', '021_assignment_list_index.sql')) THEN
    RAISE EXCEPTION 'Migration 020 or 021 is already recorded; do not apply twice';
  END IF;
END $$;

-- 020: every step-up attempt that passed the rate limit, and every successful step-up, bound to user and session.
CREATE TABLE ibvs.mfa_step_up_attempts (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES ibvs.organizations(id),
  user_id text NOT NULL REFERENCES ibvs."user"(id),
  session_id text NOT NULL CHECK (length(session_id) BETWEEN 1 AND 200),
  method text NOT NULL CHECK (method IN ('totp', 'backup_code')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_step_up_attempts_user_time ON ibvs.mfa_step_up_attempts(user_id, created_at DESC);
CREATE TRIGGER mfa_step_up_attempts_immutable BEFORE UPDATE OR DELETE ON ibvs.mfa_step_up_attempts FOR EACH ROW EXECUTE FUNCTION ibvs.deny_change();

CREATE TABLE ibvs.mfa_step_ups (
  id text PRIMARY KEY,
  attempt_id text NOT NULL UNIQUE REFERENCES ibvs.mfa_step_up_attempts(id),
  organization_id text NOT NULL REFERENCES ibvs.organizations(id),
  user_id text NOT NULL REFERENCES ibvs."user"(id),
  session_id text NOT NULL CHECK (length(session_id) BETWEEN 1 AND 200),
  method text NOT NULL CHECK (method IN ('totp', 'backup_code')),
  code_hash text,
  verified_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_step_ups_session ON ibvs.mfa_step_ups(session_id, user_id, verified_at DESC);
CREATE INDEX mfa_step_ups_user_time ON ibvs.mfa_step_ups(user_id, verified_at DESC);
CREATE TRIGGER mfa_step_ups_immutable BEFORE UPDATE OR DELETE ON ibvs.mfa_step_ups FOR EACH ROW EXECUTE FUNCTION ibvs.deny_change();

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ibvs_app') THEN
    GRANT SELECT, INSERT ON ibvs.mfa_step_up_attempts TO ibvs_app;
    GRANT SELECT, INSERT ON ibvs.mfa_step_ups TO ibvs_app;
  END IF;
END $$;
INSERT INTO ibvs.schema_migrations(name) VALUES ('020_mfa_step_up.sql');

-- 021: administrator visit list pages read in the list's own order.
CREATE INDEX IF NOT EXISTS assignments_org_list ON ibvs.assignments(organization_id, due_date, created_at DESC, id);
INSERT INTO ibvs.schema_migrations(name) VALUES ('021_assignment_list_index.sql');
COMMIT;
