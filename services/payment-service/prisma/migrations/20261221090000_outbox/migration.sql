-- 6.5: the transactional outbox (ADR-011 planned, ADR-038 built). Events are
-- inserted here in the same transaction as the payment change they describe
-- and published afterwards by the relay (oldest first, one relay per database).
-- published_at NULL = still owed; (published_at, id) serves the relay query.
-- payments.order_notified_at is no longer written: the outbox row is the
-- record of "told"; the column is dropped in a later contract migration.
-- CreateTable
CREATE TABLE "outbox" (
    "id" BIGSERIAL NOT NULL,
    "event_id" UUID NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "topic" VARCHAR(64) NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "outbox_event_id_key" ON "outbox"("event_id");

-- CreateIndex
CREATE INDEX "outbox_published_at_id_idx" ON "outbox"("published_at", "id");

