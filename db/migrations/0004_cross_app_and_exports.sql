-- 0004_cross_app_and_exports: immutable published exports, release export
-- dependencies, and app-level service revocation.
-- Applied once by the migration runner in src/control (one transaction per file,
-- recorded in schema_migrations). Default journal mode is kept (no WAL) so that
-- read-only runtime connections can always open the database.

CREATE TABLE IF NOT EXISTS published_exports(
  source_kind TEXT NOT NULL,
  package_id TEXT NOT NULL,
  package_version TEXT NOT NULL,
  export_name TEXT NOT NULL,
  export_kind TEXT NOT NULL,
  interface_version INTEGER,
  artifact_digest TEXT NOT NULL,
  media_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  dependencies_json TEXT NOT NULL,
  provider_app_id TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY(source_kind, package_id, package_version, export_name)
);

CREATE TABLE IF NOT EXISTS release_export_deps(
  release_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  package_id TEXT NOT NULL,
  package_version TEXT NOT NULL,
  export_name TEXT NOT NULL,
  export_kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  artifact_digest TEXT NOT NULL,
  direct INTEGER NOT NULL,
  PRIMARY KEY(release_id, source_kind, package_id, package_version, export_name, scope)
);

CREATE TABLE IF NOT EXISTS revoked_app_services(
  app_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  export_name TEXT NOT NULL,
  interface_version INTEGER NOT NULL,
  revoked_at TEXT NOT NULL,
  PRIMARY KEY(app_id, environment, export_name, interface_version)
);
