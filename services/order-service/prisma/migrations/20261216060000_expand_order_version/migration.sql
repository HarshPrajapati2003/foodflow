-- EXPAND (step 1 of 3, Milestone 5.3). Add the column in its most permissive
-- form: nullable, with a default for NEW rows only. Since PostgreSQL 11 a
-- default on ADD COLUMN is stored in the catalog, not written into every row,
-- so this takes a brief ACCESS EXCLUSIVE lock and no table rewrite, whatever
-- the table size. Old rows read back as NULL until the backfill. Code shipped
-- with this step must tolerate NULL (COALESCE(version, 0)) and may already
-- write the column.
ALTER TABLE "orders" ADD COLUMN "version" INTEGER DEFAULT 0;
