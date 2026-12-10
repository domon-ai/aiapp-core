-- 0001_hosted_catalog: D1-shaped release catalog schema for the hosted runtime.
-- The read subset is aligned column-for-column with the core sqlite schema
-- (db/migrations 0001-0007 final form): entries / app_environments / releases /
-- release_export_deps / published_exports, plus the write-face tables the
-- bearer-authed CAS publish control plane needs (apps, release_artifacts,
-- store_publish_operations idempotency ledger). One table per core migration
-- concern, collapsed into a single fresh-install migration because a D1
-- database starts empty (no pre-0003/pre-0004 databases exist here, so the
-- ALTER-based history of core migrations is already folded in).
-- Applied by `wrangler d1 migrations apply <db> --local` (or --remote by the
-- owner). No PRAGMA statements: D1 keeps its own journal handling.
CREATE TABLE IF NOT EXISTS apps(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_environments(
  app_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  active_release_id TEXT,
  release_generation INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(app_id, environment)
);

CREATE TABLE IF NOT EXISTS entries(
  origin TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  binding_generation INTEGER NOT NULL DEFAULT 0,
  is_canonical INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS releases(
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  kernel_version TEXT NOT NULL,
  lock_digest TEXT NOT NULL,
  lock_json TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS release_artifacts(
  release_id TEXT NOT NULL,
  role TEXT NOT NULL,
  digest TEXT NOT NULL,
  media_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  PRIMARY KEY(release_id, role)
);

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

CREATE TABLE IF NOT EXISTS store_publish_operations(
  publisher TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  release_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(publisher, operation_id)
);

CREATE INDEX IF NOT EXISTS idx_entries_app_env ON entries(app_id, environment);
CREATE INDEX IF NOT EXISTS idx_releases_app_env ON releases(app_id, environment);
