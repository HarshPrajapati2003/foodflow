import { Router } from "express";
import { validate } from "@foodflow/common";
import type { PaymentService } from "./payment-service.js";
import { idParams } from "./schemas.js";

/**
 * Private network only (no "/internal" gateway route). order-service is the
 * caller (5.6): when an order will not be fulfilled after its money was
 * taken, it asks for the refund here, and keeps asking until the answer is
 * final. No requireUser: a service, not a user. Idempotent by state (see
 * PaymentService.refund), so the caller may retry with a key and no worry.
 */
export function internalRouter(service: PaymentService): Router {
  const router = Router();

  router.post("/payments/:id/refund", validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const payment = await service.refund(id, { requestId: req.id });
    req.log.info({ paymentId: id, status: payment.status, refundRef: payment.refundRef, idempotencyKey: req.get("Idempotency-Key") }, "refund answered");
    res.set("Cache-Control", "no-store");
    res.json({ data: { payment } });
  });

  return router;
}
