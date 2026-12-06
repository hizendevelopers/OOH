-- IBVS staging: the two SYNTHETIC organisations that scripts/seed-staging.ts fills. Run as the ADMIN role.
-- The application role cannot create organisations (production grants it no INSERT on organizations either).
-- Touches schema ibvs_staging only. Idempotent. scripts/staging-setup.ps1 runs this for you.
SET search_path = ibvs_staging;
INSERT INTO ibvs_staging.organizations(id, name, is_demo) VALUES
  ('stg-iraq',  'STAGING synthetic organisation A', true),
  ('stg-other', 'STAGING synthetic organisation B', true)
ON CONFLICT (id) DO NOTHING;
