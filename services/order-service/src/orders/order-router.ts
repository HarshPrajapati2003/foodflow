import { Router } from "express";
import { requireRole, requireUser, validate } from "@foodflow/common";
import { idempotent, type IdempotencyStore, leaseOf } from "../idempotency/idempotency.js";
import type { OrderRecord } from "./order-repository.js";
import { etagOf, type OrderService, parseIfMatch } from "./order-service.js";
import { type CancelInput, cancelSchema, type CreateOrderInput, createOrderSchema, idParams, type ListQuery, listQuery } from "./schemas.js";

/** The one place that knows what a successful checkout looks like on the wire; stored with the key and replayed. */
const checkoutResponse = (order: OrderRecord) => ({ status: 201, body: { data: { order } } });

/**
 * Mounted at /orders. Only customers place orders; any signed-in user may
 * read (the service decides whose orders they see). Cancel is a POST on a
 * sub-resource, not DELETE: the order is not deleted, it moves to CANCELLED
 * and keeps its history. POST / requires an Idempotency-Key (5.2): checkout
 * is the one request a client MUST retry after a timeout and must never
 * see doubled.
 */
export function orderRouter(service: OrderService, idempotency: IdempotencyStore): Router {
  const router = Router();
  router.use(requireUser());
  const noStore = (res: { set: (k: string, v: string) => unknown }) => res.set("Cache-Control", "no-store");

  router.post("/", requireRole("CUSTOMER"), validate({ body: createOrderSchema }), idempotent(idempotency), async (req, res) => {
    const lease = leaseOf(res);
    const order = await service.checkout(req.user!, req.validated?.body as CreateOrderInput, { requestId: req.id }, {
      keyId: lease.id,
      leaseToken: lease.leaseToken,
      render: checkoutResponse,
    });
    lease.completed = true; // committed together with the order; the middleware must not touch the key again
    req.log.info({ orderId: order.id, restaurantId: order.restaurantId, totalMinor: order.totalMinor, lines: order.items.length }, "order placed");
    noStore(res);
    const { status, body } = checkoutResponse(order);
    res.set("ETag", etagOf(order.version));
    res.status(status).json(body);
  });

  router.get("/", validate({ query: listQuery }), async (req, res) => {
    const page = await service.list(req.user!.id, req.validated?.query as ListQuery);
    noStore(res);
    res.json({ data: { orders: page.items }, meta: { nextCursor: page.nextCursor } });
  });

  // The ETag is the order's version (5.3). A client that wants "cancel the
  // order AS I SAW IT" sends it back as If-Match and gets 412 if it is stale.
  router.get("/:id", validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const order = await service.get(id, req.user!);
    noStore(res);
    res.set("ETag", etagOf(order.version));
    res.json({ data: { order } });
  });

  router.post("/:id/cancel", validate({ params: idParams, body: cancelSchema }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const order = await service.cancel(id, req.user!, (req.validated?.body ?? {}) as CancelInput, parseIfMatch(req.get("If-Match")));
    req.log.info({ orderId: id, status: order.status, version: order.version }, "order cancelled");
    noStore(res);
    res.set("ETag", etagOf(order.version));
    res.json({ data: { order } });
  });

  return router;
}
