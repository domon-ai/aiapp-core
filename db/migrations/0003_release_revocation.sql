-- 0003_release_revocation: release-level revocation flag on catalog releases.
-- Applied once by the migration runner in src/control (one transaction per file,
-- recorded in schema_migrations). Default journal mode is kept (no WAL) so that
-- read-only runtime connections can always open the database.
--
-- revoked:
--   0 = eligible for activation/rollback; 1 = revoked (prepareActivation and
--   activateRelease refuse to target it). Revoking a release never touches
--   entries, binding_generation, or app_environments.
ALTER TABLE releases ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0;
