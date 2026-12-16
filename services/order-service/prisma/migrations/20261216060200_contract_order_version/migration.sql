-- CONTRACT (step 3 of 3). Make the column NOT NULL without a blocking scan.
-- A plain SET NOT NULL scans the whole table under ACCESS EXCLUSIVE. Instead:
--   1. add a CHECK (version IS NOT NULL) as NOT VALID: instant, no scan;
--   2. VALIDATE it: scans the table under SHARE UPDATE EXCLUSIVE, which lets
--      reads AND writes continue;
--   3. SET NOT NULL: since PostgreSQL 12 the planner sees the validated CHECK
--      proves the column is never null and skips the scan;
--   4. drop the now-redundant CHECK.
ALTER TABLE "orders" ADD CONSTRAINT "orders_version_not_null" CHECK ("version" IS NOT NULL) NOT VALID;
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_version_not_null";
ALTER TABLE "orders" ALTER COLUMN "version" SET NOT NULL;
ALTER TABLE "orders" DROP CONSTRAINT "orders_version_not_null";
