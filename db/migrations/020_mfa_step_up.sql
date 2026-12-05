-- Step-up re-verification for administrators. A signed-in administrator whose second-factor sign-in is older
-- than the sensitive-change window re-enters an authenticator (or backup) code without signing out. The server
-- records the verification here, bound to the user and to the one session that made it. The gate then accepts
-- the newer of the sign-in time and the last step-up time, for the same fixed window. Nothing is read from the
-- client. Additive only: existing tables, rows and behaviour are unchanged, and code that does not know these
-- tables keeps working.

-- Every verification attempt that passed the rate limit, successful or not. Used to rate-limit and lock out
-- guessing, per account, across sessions. Append-only.
CREATE TABLE mfa_step_up_attempts (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations(id),
  user_id text NOT NULL REFERENCES "user"(id),
  -- The better-auth session id (not the token). Not a foreign key: sessions are deleted at sign-out, and this
  -- history must outlive them. A deleted session's id is never reused, so its rows can never refresh anything.
  session_id text NOT NULL CHECK (length(session_id) BETWEEN 1 AND 200),
  method text NOT NULL CHECK (method IN ('totp', 'backup_code')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_step_up_attempts_user_time ON mfa_step_up_attempts(user_id, created_at DESC);
CREATE TRIGGER mfa_step_up_attempts_immutable BEFORE UPDATE OR DELETE ON mfa_step_up_attempts FOR EACH ROW EXECUTE FUNCTION deny_change();

-- Successful step-ups. verified_at is set by the server (application clock, the same clock that stamps
-- session creation), never by the client. code_hash lets the server refuse a TOTP code
-- that was already used for a step-up (a replay within the code's validity). Append-only.
CREATE TABLE mfa_step_ups (
  id text PRIMARY KEY,
  attempt_id text NOT NULL UNIQUE REFERENCES mfa_step_up_attempts(id),
  organization_id text NOT NULL REFERENCES organizations(id),
  user_id text NOT NULL REFERENCES "user"(id),
  session_id text NOT NULL CHECK (length(session_id) BETWEEN 1 AND 200),
  method text NOT NULL CHECK (method IN ('totp', 'backup_code')),
  code_hash text,
  verified_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_step_ups_session ON mfa_step_ups(session_id, user_id, verified_at DESC);
CREATE INDEX mfa_step_ups_user_time ON mfa_step_ups(user_id, verified_at DESC);
CREATE TRIGGER mfa_step_ups_immutable BEFORE UPDATE OR DELETE ON mfa_step_ups FOR EACH ROW EXECUTE FUNCTION deny_change();

-- The restricted application role may read and append, never change or remove (same pattern as 013).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ibvs_app') THEN
    GRANT SELECT, INSERT ON ibvs.mfa_step_up_attempts TO ibvs_app;
    GRANT SELECT, INSERT ON ibvs.mfa_step_ups TO ibvs_app;
  END IF;
END $$;
