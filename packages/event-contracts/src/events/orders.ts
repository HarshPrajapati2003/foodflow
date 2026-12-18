import { z } from "zod";
import { defineEvent } from "../registry.js";
import { TOPICS } from "../topics.js";
import { actor, currency, minorUnits, uuid } from "./shared.js";

/**
 * Facts the order aggregate publishes. All travel on foodflow.orders keyed by
 * orderId, so everything about one order is read in the order it happened.
 *
 * What goes in `data`: what a consumer needs to act WITHOUT calling back.
 * payment-service needs the amount to charge from order.created; it must not
 * need GET /internal/orders/:id (that call is what 6.3 removes). Snapshot
 * fields are copied, not referenced.
 */
const orderRef = {
  orderId: uuid,
  customerId: uuid,
  restaurantId: uuid,
};

const orderLine = z.object({
  itemId: uuid,
  name: z.string().min(1).max(80),
  priceMinor: minorUnits,
  quantity: z.number().int().min(1),
  lineTotalMinor: minorUnits,
});

export const orderCreated = defineEvent({
  type: "order.created",
  topic: TOPICS.orders,
  version: 1,
  schema: z.object({
    ...orderRef,
    currency,
    subtotalMinor: minorUnits,
    deliveryFeeMinor: minorUnits,
    totalMinor: minorUnits,
    items: z.array(orderLine).min(1),
  }),
  key: (d) => d.orderId,
});

export const orderPaid = defineEvent({
  type: "order.paid",
  topic: TOPICS.orders,
  version: 1,
  schema: z.object({ ...orderRef, paymentId: uuid, totalMinor: minorUnits, currency }),
  key: (d) => d.orderId,
});

export const orderPaymentFailed = defineEvent({
  type: "order.payment_failed",
  topic: TOPICS.orders,
  version: 1,
  schema: z.object({ ...orderRef, paymentId: uuid, failureCode: z.string().min(1).max(40) }),
  key: (d) => d.orderId,
});

export const orderAccepted = defineEvent({
  type: "order.accepted",
  topic: TOPICS.orders,
  version: 1,
  schema: z.object({ ...orderRef, actor }),
  key: (d) => d.orderId,
});

/** Rejected by the restaurant or by the acceptance timeout. paymentId is what the refund (6.3) is about. */
export const orderRejected = defineEvent({
  type: "order.rejected",
  topic: TOPICS.orders,
  version: 1,
  schema: z.object({ ...orderRef, paymentId: uuid.nullable(), actor, reason: z.string().min(1).max(200) }),
  key: (d) => d.orderId,
});

export const orderCancelled = defineEvent({
  type: "order.cancelled",
  topic: TOPICS.orders,
  version: 1,
  schema: z.object({ ...orderRef, paymentId: uuid.nullable(), actor, reason: z.string().min(1).max(200) }),
  key: (d) => d.orderId,
});

/** The refund is closed. amountMinor 0 and refundRef null mean "nothing to refund: the charge never succeeded". */
export const orderRefunded = defineEvent({
  type: "order.refunded",
  topic: TOPICS.orders,
  version: 1,
  schema: z.object({ ...orderRef, paymentId: uuid, amountMinor: minorUnits, currency, refundRef: z.string().min(1).max(64).nullable() }),
  key: (d) => d.orderId,
});
