-- 6.6 (ADR-039): the inbox. One row per handled event id, inserted in the
-- handler's own transaction (ON CONFLICT DO NOTHING); a redelivery finds it and
-- is skipped. Pruned after the topic retention (7 days). Additive: expand only.
-- CreateTable
CREATE TABLE "processed_events" (
    "event_id" UUID NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "handled_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);

-- CreateIndex
CREATE INDEX "processed_events_handled_at_idx" ON "processed_events"("handled_at");

