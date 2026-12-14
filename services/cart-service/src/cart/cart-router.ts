import { Router } from "express";
import { requireUser, validate } from "@foodflow/common";
import { z } from "@foodflow/config";
import type { CartService } from "./cart-service.js";

const itemParams = z.object({ itemId: z.uuid() }).strict();

/**
 * Mounted at /cart. There is no cart id anywhere: the cart is the caller's,
 * found by the user id the gateway stamped. Nobody can address another
 * user's cart because the URL has no place to say whose.
 *
 * PUT with an ABSOLUTE quantity, not POST "add one": a client that retries a
 * timed-out "set to 2" ends with 2; a retried "add 1" would end with 3.
 * Idempotent writes are what make retries safe, and retries are how mobile
 * networks work.
 */
export function cartRouter(service: CartService, maxQuantity: number): Router {
  const router = Router();
  router.use(requireUser());
  const quantityBody = z.object({ quantity: z.number().int().min(0).max(maxQuantity) }).strict();
  const noStore = (res: { set: (k: string, v: string) => unknown }) => res.set("Cache-Control", "no-store");

  router.get("/", async (req, res) => {
    noStore(res);
    res.json({ data: { cart: await service.view(req.user!.id) } });
  });

  router.put("/items/:itemId", validate({ params: itemParams, body: quantityBody }), async (req, res) => {
    const { itemId } = req.validated?.params as { itemId: string };
    const { quantity } = req.validated?.body as { quantity: number };
    const cart = await service.setLine(req.user!.id, itemId, quantity, { requestId: req.id });
    req.log.info({ itemId, quantity, lineCount: cart.lineCount }, "cart line set");
    noStore(res);
    res.json({ data: { cart } });
  });

  router.delete("/items/:itemId", validate({ params: itemParams }), async (req, res) => {
    const { itemId } = req.validated?.params as { itemId: string };
    const cart = await service.setLine(req.user!.id, itemId, 0, { requestId: req.id });
    noStore(res);
    res.json({ data: { cart } });
  });

  router.delete("/", async (req, res) => {
    await service.clear(req.user!.id);
    req.log.info("cart cleared");
    res.status(204).end();
  });

  return router;
}
