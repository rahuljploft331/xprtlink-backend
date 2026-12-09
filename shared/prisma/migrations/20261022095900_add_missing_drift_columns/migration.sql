-- Columns that exist on the dev database but were added by hand and never captured in a migration.
-- 20261022100000_add_profile_password_hash copies users.password_updated_at, so a fresh database
-- could not be built from the migration history. IF NOT EXISTS makes this a no-op wherever they
-- already exist (dev) and creates them everywhere else.
ALTER TABLE "users"           ADD COLUMN IF NOT EXISTS "password_updated_at" TIMESTAMPTZ(6);
ALTER TABLE "expert_profiles" ADD COLUMN IF NOT EXISTS "pricing_updated_at"  TIMESTAMPTZ(6);
ALTER TABLE "quote_requests"  ADD COLUMN IF NOT EXISTS "location_details"    VARCHAR(500);
