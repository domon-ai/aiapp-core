-- 0006_kernel_execution_targets: target-specific verified DSH execution
-- artifacts, per-module sha256/byteSize records, and atomic target pointers.
-- Strictly additive: never drops or resets existing tables or rows.
-- Default journal mode is kept (no WAL) so read-only runtime connections can
-- always open the database safely.

CREATE TABLE IF NOT EXISTS kernel_execution_targets(
  id TEXT PRIMARY KEY,
  kernel_version TEXT NOT NULL,
  upstream_tag TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  plugin_interface_version INTEGER NOT NULL,
  base_artifact_sha256 TEXT NOT NULL,
  sdk_sha256 TEXT NOT NULL,
  target_host TEXT NOT NULL,
  transform_id TEXT NOT NULL,
  params_json TEXT NOT NULL,
  module_graph_digest TEXT NOT NULL,
  execution_sha256 TEXT NOT NULL,
  total_byte_size INTEGER NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'verified',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kernel_execution_modules(
  target_id TEXT NOT NULL REFERENCES kernel_execution_targets(id),
  module_name TEXT NOT NULL,
  role TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  artifact_path TEXT NOT NULL,
  PRIMARY KEY(target_id, module_name)
);

CREATE TABLE IF NOT EXISTS kernel_target_pointers(
  kernel_version TEXT NOT NULL,
  target_host TEXT NOT NULL,
  active_target_id TEXT NOT NULL REFERENCES kernel_execution_targets(id),
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(kernel_version, target_host)
);
