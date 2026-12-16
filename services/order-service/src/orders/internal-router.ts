import { Router } from "express";
import { validate } from "@foodflow/common";
import type { OrderRecord } from "./order-repository.js";
import type { OrderService } from "./order-service.js";
import { idParams, type PaymentStatusInput, paymentStatusSchema } from "./schemas.js";

/** What another service may know about an order: enough to charge for it, nothing a customer typed. */
const summary = (o: OrderRecord) => ({
  id: o.id,
  customerId: o.customerId,
  restaurantId: o.restaurantId,
  status: o.status,
  currency: o.currency,
  totalMinor: o.totalMinor,
  paymentId: o.paymentId,
  version: o.version,
});

/**
 * Private network only (no "/internal" gateway route). payment-service is the
 * caller (5.4): it reads the order to learn what to charge, and reports the
 * payment's progress. No requireUser: there is no end user here, there is a
 * service, and the gateway's identity headers never reach this path.
 *
 * The POST is idempotent BY STATE (see OrderService.applyPaymentStatus), not
 * by Idempotency-Key: the caller's key is logged for tracing and otherwise
 * ignored, because the order's own state already answers "did this happen?".
 */
export function internalRouter(service: OrderService): Router {
  const router = Router();

  router.get("/orders/:id", validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    res.set("Cache-Control", "no-store");
    res.json({ data: { order: summary(await service.getInternal(id)) } });
  });

  router.post("/orders/:id/payment", validate({ params: idParams, body: paymentStatusSchema }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const input = req.validated?.body as PaymentStatusInput;
    const order = await service.applyPaymentStatus(id, input);
    req.log.info(
      { orderId: id, paymentId: input.paymentId, report: input.status, status: order.status, version: order.version, idempotencyKey: req.get("Idempotency-Key") },
      "payment status applied",
    );
    res.set("Cache-Control", "no-store");
    res.json({ data: { order: summary(order) } });
  });

  return router;
}
