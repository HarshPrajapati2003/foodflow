import { z } from "@foodflow/config";

/**
 * Checkout takes ONE input: which address. Everything else (what, how much,
 * from where) is read from the cart and re-validated against the menu, so a
 * client cannot name its own prices. `.strict()` makes a smuggled "totalMinor"
 * a 400, not a silently ignored field.
 */
export const createOrderSchema = z.object({ addressId: z.uuid() }).strict();

export const cancelSchema = z.object({ reason: z.string().trim().min(1).max(200).optional() }).strict();

export const idParams = z.object({ id: z.uuid() }).strict();

/** payment-service's report on POST /internal/orders/:id/payment (5.4). */
export const paymentStatusSchema = z.object({ paymentId: z.uuid(), status: z.enum(["PENDING", "SUCCEEDED", "FAILED"]) }).strict();

export const listQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.uuid().optional(),
  })
  .strict();

/** The restaurant's queue (5.5): one status at a time, oldest first. */
export const restaurantParams = z.object({ restaurantId: z.uuid() }).strict();
export const ORDER_STATUSES = [
  "CREATED", "PAYMENT_PENDING", "PAID", "PAYMENT_FAILED", "ACCEPTED", "REJECTED", "PREPARING", "READY_FOR_PICKUP",
  "PARTNER_ASSIGNED", "PICKED_UP", "DELIVERED", "CANCELLED", "REFUND_PENDING", "REFUNDED",
] as const;
export const queueQuery = z
  .object({
    status: z.enum(ORDER_STATUSES).default("PAID"),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.uuid().optional(),
  })
  .strict();

/** The owner's decision on a PAID order: accept, or reject with an optional reason the customer will see. */
export const decisionSchema = z.object({ reason: z.string().trim().min(1).max(200).optional() }).strict();

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type QueueQuery = z.infer<typeof queueQuery>;
export type DecisionInput = z.infer<typeof decisionSchema>;
export type CancelInput = z.infer<typeof cancelSchema>;
export type ListQuery = z.infer<typeof listQuery>;
export type PaymentStatusInput = z.infer<typeof paymentStatusSchema>;
