import { z } from "zod";
import { defineEvent } from "../registry.js";
import { TOPICS } from "../topics.js";
import { currency, minorUnits, uuid } from "./shared.js";

/**
 * Facts the payment aggregate publishes, on foodflow.payments.
 *
 * Keyed by ORDER id, not payment id (ADR-034): the consumer is order-service,
 * which must see "succeeded" and a later "refunded" for the same order in
 * that order. A payment-id key would scatter them across partitions, and
 * one payment per order makes the two ids interchangeable anyway.
 */
const paymentRef = {
  paymentId: uuid,
  orderId: uuid,
  customerId: uuid,
  amountMinor: minorUnits,
  currency,
  provider: z.string().min(1).max(20),
};

export const paymentSucceeded = defineEvent({
  type: "payment.succeeded",
  topic: TOPICS.payments,
  version: 1,
  schema: z.object({ ...paymentRef, providerRef: z.string().min(1).max(64) }),
  key: (d) => d.orderId,
});

export const paymentFailed = defineEvent({
  type: "payment.failed",
  topic: TOPICS.payments,
  version: 1,
  schema: z.object({
    ...paymentRef,
    failureCode: z.string().min(1).max(40),
    failureMessage: z.string().max(200).optional(),
  }),
  key: (d) => d.orderId,
});

export const paymentRefunded = defineEvent({
  type: "payment.refunded",
  topic: TOPICS.payments,
  version: 1,
  schema: z.object({ ...paymentRef, providerRef: z.string().min(1).max(64), refundRef: z.string().min(1).max(64) }),
  key: (d) => d.orderId,
});
