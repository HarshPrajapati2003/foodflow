import { Router } from "express";
import { idempotent, type IdempotencyStore, leaseOf, requireRole, requireUser, validate } from "@foodflow/common";
import type { OrderRecord } from "./order-repository.js";
import { etagOf, type OrderService, parseIfMatch } from "./order-service.js";
import {
  type CancelInput,
  cancelSchema,
  type CreateOrderInput,
  createOrderSchema,
  type DecisionInput,
  decisionSchema,
  idParams,
  type ListQuery,
  listQuery,
  type QueueQuery,
  queueQuery,
  restaurantParams,
} from "./schemas.js";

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

  // The restaurant's queue (5.5). "/orders/restaurant/:restaurantId" rather
  // than "/restaurants/:id/orders": the first path segment names the owning
  // service (concepts, 4.3), and orders are order-service's. Two segments, so
  // it never collides with "/:id" below.
  router.get("/restaurant/:restaurantId", requireRole("RESTAURANT_OWNER"), validate({ params: restaurantParams, query: queueQuery }), async (req, res) => {
    const { restaurantId } = req.validated?.params as { restaurantId: string };
    const page = await service.queue(restaurantId, req.user!, req.validated?.query as QueueQuery, { requestId: req.id });
    noStore(res);
    res.json({ data: { orders: page.items }, meta: { nextCursor: page.nextCursor } });
  });

  // The ETag is the order's version (5.3). A client that wants "cancel the
  // order AS I SAW IT" sends it back as If-Match and gets 412 if it is stale.
  router.get("/:id", validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const order = await service.get(id, req.user!, { requestId: req.id });
    noStore(res);
    res.set("ETag", etagOf(order.version));
    res.json({ data: { order } });
  });

  router.post("/:id/cancel", validate({ params: idParams, body: cancelSchema }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const order = await service.cancel(id, req.user!, (req.validated?.body ?? {}) as CancelInput, { requestId: req.id }, parseIfMatch(req.get("If-Match")));
    req.log.info({ orderId: id, status: order.status, version: order.version }, "order cancelled");
    noStore(res);
    res.set("ETag", etagOf(order.version));
    res.json({ data: { order } });
  });

  // The owner's decision (5.5): two verbs on the sub-resource, like cancel.
  for (const to of ["ACCEPTED", "REJECTED"] as const) {
    router.post(`/:id/${to === "ACCEPTED" ? "accept" : "reject"}`, requireRole("RESTAURANT_OWNER"), validate({ params: idParams, body: decisionSchema }), async (req, res) => {
      const { id } = req.validated?.params as { id: string };
      const order = await service.decide(id, req.user!, to, (req.validated?.body ?? {}) as DecisionInput, { requestId: req.id }, parseIfMatch(req.get("If-Match")));
      req.log.info({ orderId: id, restaurantId: order.restaurantId, status: order.status, version: order.version }, `order ${to.toLowerCase()} by restaurant`);
      noStore(res);
      res.set("ETag", etagOf(order.version));
      res.json({ data: { order } });
    });
  }

  return router;
}
