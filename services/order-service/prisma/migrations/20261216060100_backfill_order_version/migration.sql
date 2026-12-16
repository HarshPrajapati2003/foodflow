-- BACKFILL (step 2 of 3). Give every pre-existing row its value.
-- Here it is one statement because order_db is small. At scale this is NOT a
-- migration: it is a script that updates in batches of a few thousand rows by
-- primary-key range, each batch its own transaction, so no long-lived lock and
-- no giant WAL burst. The migration tool records only that the step happened.
UPDATE "orders" SET "version" = 0 WHERE "version" IS NULL;
