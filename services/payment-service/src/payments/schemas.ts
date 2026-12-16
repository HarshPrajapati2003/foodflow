import { z } from "@foodflow/config";

/**
 * Paying takes WHICH order and HOW. Never how much: the amount and currency
 * come from the order, so a client cannot pay 1 paisa for a 279 rupee order.
 * The method is an opaque token (a real PSP mints them from card details that
 * never reach us; the mock reads its behaviour from the token).
 */
export const paySchema = z
  .object({
    orderId: z.uuid(),
    paymentMethod: z.string().regex(/^pm_[a-z0-9_]{2,60}$/, "paymentMethod must look like pm_xxx"),
  })
  .strict();

export const idParams = z.object({ id: z.uuid() }).strict();
export const byOrderQuery = z.object({ orderId: z.uuid() }).strict();

export type PayInput = z.infer<typeof paySchema>;
export type ByOrderQuery = z.infer<typeof byOrderQuery>;
