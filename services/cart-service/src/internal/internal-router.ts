import { Router } from "express";
import { validate } from "@foodflow/common";
import { z } from "@foodflow/config";
import type { CartService } from "../cart/cart-service.js";

const params = z.object({ userId: z.uuid() }).strict();

/**
 * Checkout's view of a cart. Private network only (no "/internal" gateway route).
 *
 * The public API has no user id in the URL because the cart is the token's
 * sub. Here order-service is the caller and it names the user, because the
 * gateway's identity headers belong to the END USER's request, which
 * order-service forwards as its own judgement, not as proof. That is why
 * this endpoint exists instead of order-service calling "/cart" with a
 * borrowed x-user-id: the trust boundary stays explicit.
 *
 * DELETE is "best effort" from the caller's point of view: the order is
 * already committed when it runs, and a cart that survives is a nuisance,
 * not a bug (it expires anyway).
 */
export function internalRouter(service: CartService): Router {
  const router = Router();

  router.get("/carts/:userId", validate({ params }), async (req, res) => {
    const { userId } = req.validated?.params as { userId: string };
    res.set("Cache-Control", "no-store");
    res.json({ data: { cart: await service.view(userId) } });
  });

  router.delete("/carts/:userId", validate({ params }), async (req, res) => {
    const { userId } = req.validated?.params as { userId: string };
    await service.clear(userId);
    req.log.info({ userId }, "cart cleared by checkout");
    res.status(204).end();
  });

  return router;
}
