-- 0002_entries_admin: entry binding generations and canonical marking, the
-- schema side of dual-entry revocation management.
--
-- binding_generation
--   Counter of how often this entry's binding state changed (revocation
--   flips it by exactly +1). It is an entries-level counter and must stay
--   strictly distinct from app_environments.release_generation, which tracks
--   the App release generation. Revoking an entry never touches releases,
--   release_artifacts or app_environments: the bound releaseId does not move.
--
-- is_canonical
--   Marks the declared primary entry of an (app_id, environment) tuple (the
--   first entry in composition-lock declaration order). Revocation does not
--   clear the flag — the row keeps its history; the runtime simply ignores
--   revoked rows, so canonicalOrigin resolves to null until a future,
--   explicit restore flow exists.
--
-- Backfill: new columns arrive via DEFAULT 0. Every (app_id, environment)
-- tuple that has no is_canonical=1 row gets its earliest (smallest rowid)
-- non-revoked entry marked canonical. Tuples whose entries are all revoked
-- stay without a canonical row. Applied once by the migration runner inside
-- the same transaction as its schema_migrations record; existing data (apps,
-- pointers, releases, artifacts) is never reset.
ALTER TABLE entries ADD COLUMN binding_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entries ADD COLUMN is_canonical INTEGER NOT NULL DEFAULT 0;

UPDATE entries SET is_canonical = 1
WHERE rowid IN (
  SELECT MIN(e.rowid)
  FROM entries e
  WHERE e.revoked = 0
    AND NOT EXISTS (
      SELECT 1
      FROM entries c
      WHERE c.app_id = e.app_id
        AND c.environment = e.environment
        AND c.is_canonical = 1
    )
  GROUP BY e.app_id, e.environment
);
