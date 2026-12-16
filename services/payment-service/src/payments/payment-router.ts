import { Router } from "express";
import { idempotent, type IdempotencyStore, requireRole, requireUser, validate } from "@foodflow/common";
import type { PaymentService } from "./payment-service.js";
import { type ByOrderQuery, byOrderQuery, idParams, type PayInput, paySchema } from "./schemas.js";

/**
 * Mounted at /payments. Only customers pay; any signed-in user may read (the
 * service decides whose payments they see). POST / requires an
 * Idempotency-Key, like checkout: the middleware now comes from
 * @foodflow/common and behaves identically. Unlike checkout, the handler
 * does not complete the key itself: the unique order_id already guarantees
 * one payment per order, so the key only has to replay the answer, and the
 * middleware does that after the response.
 */
export function paymentRouter(service: PaymentService, idempotency: IdempotencyStore): Router {
  const router = Router();
  router.use(requireUser());
  const noStore = (res: { set: (k: string, v: string) => unknown }) => res.set("Cache-Control", "no-store");

  router.post("/", requireRole("CUSTOMER"), validate({ body: paySchema }), idempotent(idempotency), async (req, res) => {
    const payment = await service.pay(req.user!, req.validated?.body as PayInput, { requestId: req.id });
    req.log.info({ paymentId: payment.id, orderId: payment.orderId, amountMinor: payment.amountMinor, status: payment.status }, "payment taken");
    noStore(res);
    res.status(201).json({ data: { payment } });
  });

  router.get("/", validate({ query: byOrderQuery }), async (req, res) => {
    const { orderId } = req.validated?.query as ByOrderQuery;
    noStore(res);
    res.json({ data: { payments: await service.listByOrder(orderId, req.user!) } });
  });

  router.get("/:id", validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    noStore(res);
    res.json({ data: { payment: await service.get(id, req.user!) } });
  });

  return router;
}
