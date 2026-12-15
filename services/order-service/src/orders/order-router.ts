import { Router } from "express";
import { requireRole, requireUser, validate } from "@foodflow/common";
import type { OrderService } from "./order-service.js";
import { type CancelInput, cancelSchema, type CreateOrderInput, createOrderSchema, idParams, type ListQuery, listQuery } from "./schemas.js";

/**
 * Mounted at /orders. Only customers place orders; any signed-in user may
 * read (the service decides whose orders they see). Cancel is a POST on a
 * sub-resource, not DELETE: the order is not deleted, it moves to CANCELLED
 * and keeps its history. (5.2 adds the Idempotency-Key requirement to POST /.)
 */
export function orderRouter(service: OrderService): Router {
  const router = Router();
  router.use(requireUser());
  const noStore = (res: { set: (k: string, v: string) => unknown }) => res.set("Cache-Control", "no-store");

  router.post("/", requireRole("CUSTOMER"), validate({ body: createOrderSchema }), async (req, res) => {
    const order = await service.checkout(req.user!, req.validated?.body as CreateOrderInput, { requestId: req.id });
    req.log.info({ orderId: order.id, restaurantId: order.restaurantId, totalMinor: order.totalMinor, lines: order.items.length }, "order placed");
    noStore(res);
    res.status(201).json({ data: { order } });
  });

  router.get("/", validate({ query: listQuery }), async (req, res) => {
    const page = await service.list(req.user!.id, req.validated?.query as ListQuery);
    noStore(res);
    res.json({ data: { orders: page.items }, meta: { nextCursor: page.nextCursor } });
  });

  router.get("/:id", validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    noStore(res);
    res.json({ data: { order: await service.get(id, req.user!) } });
  });

  router.post("/:id/cancel", validate({ params: idParams, body: cancelSchema }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const order = await service.cancel(id, req.user!, (req.validated?.body ?? {}) as CancelInput);
    req.log.info({ orderId: id, status: order.status }, "order cancelled");
    noStore(res);
    res.json({ data: { order } });
  });

  return router;
}
