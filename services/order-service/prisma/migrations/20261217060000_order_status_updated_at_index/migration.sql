-- 5.5: the acceptance-timeout sweep asks "PAID orders older than X" every few seconds.
-- (restaurant_id, status) cannot serve a status-only predicate (wrong leading column), so
-- without this index the sweep is a full scan the service inflicts on itself. Expand-only:
-- an index is additive. At scale: CREATE INDEX CONCURRENTLY, outside a transaction.

-- CreateIndex
CREATE INDEX "orders_status_updated_at_idx" ON "orders"("status", "updated_at");

