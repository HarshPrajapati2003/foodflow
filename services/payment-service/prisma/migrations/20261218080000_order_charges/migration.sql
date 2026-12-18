-- 6.3: the charging view of an order is a projection fed by order events, so
-- POST /payments never asks order-service a question. Additive: one new table,
-- empty at deploy. Orders created before 6.3 have no row here; paying for one
-- answers 409 ORDER_NOT_READY, which is right: nothing published them.

-- CreateTable
CREATE TABLE "order_charges" (
    "order_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "restaurant_id" UUID NOT NULL,
    "amount_minor" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "order_charges_pkey" PRIMARY KEY ("order_id")
);

