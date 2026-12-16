-- 5.6 compensation: a refund is a forward action with its own ledger line.
-- Both changes are additive and catalog-only: ADD VALUE on an enum does not
-- rewrite rows, and new nullable columns take no table lock worth noticing.
-- Nothing is backfilled: no payment taken before 5.6 has been refunded.

-- AlterEnum
ALTER TYPE "PaymentStatus" ADD VALUE 'REFUNDED';

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "refund_ref" VARCHAR(64),
ADD COLUMN     "refunded_at" TIMESTAMPTZ(3);
