-- 0005_dsh_kernel_bases: verified DSH minimal kernel base artifacts.
-- Applied once by the migration runner in src/control (one transaction per file,
-- recorded in schema_migrations). Default journal mode is kept (no WAL) so that
-- read-only runtime connections can always open the database.

CREATE TABLE IF NOT EXISTS dsh_kernel_bases(
  version TEXT NOT NULL,
  upstream_tag TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  plugin_interface_version INTEGER NOT NULL,
  runtime_artifact_sha256 TEXT NOT NULL,
  sdk_sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  artifact_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(version, commit_sha, runtime_artifact_sha256)
);
