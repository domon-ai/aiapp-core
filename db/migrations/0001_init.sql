-- 0001_init: initial catalog schema for aiapp-core.
-- Applied once by the migration runner in src/control (one transaction per file,
-- recorded in schema_migrations). Default journal mode is kept (no WAL) so that
-- read-only runtime connections can always open the database.
CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS apps(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS app_environments(app_id TEXT NOT NULL, environment TEXT NOT NULL, active_release_id TEXT, release_generation INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(app_id, environment));
CREATE TABLE IF NOT EXISTS entries(origin TEXT PRIMARY KEY, app_id TEXT NOT NULL, environment TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS releases(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, environment TEXT NOT NULL, kernel_version TEXT NOT NULL, lock_digest TEXT NOT NULL, lock_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS release_artifacts(release_id TEXT NOT NULL, role TEXT NOT NULL, digest TEXT NOT NULL, media_type TEXT NOT NULL, byte_size INTEGER NOT NULL, PRIMARY KEY(release_id, role));
