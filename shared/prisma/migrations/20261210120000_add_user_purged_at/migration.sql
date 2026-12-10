-- Set when the scheduled purge has de-identified a deleted account, so it never runs twice.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "purged_at" TIMESTAMPTZ(6);
