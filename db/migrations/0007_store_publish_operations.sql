-- 0007_store_publish_operations: control-plane idempotency ledger for
-- store-publish operations (store-publish/1). Written atomically inside the
-- same BEGIN IMMEDIATE transaction as first-publish activation or guarded
-- compare-and-swap release pointer updates.
-- Strictly additive: never drops or resets existing tables or rows.
-- Default journal mode is kept (no WAL) so read-only runtime connections can
-- always open the database safely and never need to know about this table.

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
