-- 5.4: the payment attached to this order (payment-service's id), set when the
-- order moves to PAYMENT_PENDING. Nullable with no default: in Postgres that is a
-- catalog-only change (no table rewrite, no backfill), so the expand/backfill/
-- contract sequence of 5.3 is not needed. It stays nullable for good: an order
-- that was never paid for has no payment. No foreign key: payment_db is another
-- database, and this id is a reference, not a constraint.
ALTER TABLE "orders" ADD COLUMN "payment_id" UUID;
