import { Router } from "express";
import { NotFoundError, validate } from "@foodflow/common";
import { z } from "@foodflow/config";
import type { Db } from "../db.js";

const params = z.object({ id: z.uuid() }).strict();

/**
 * Service-to-service read used by cart-service: the facts a cart snapshots
 * when an item is added. Private network only (no gateway route for
 * "/internal"). Bypasses the menu cache on purpose: a cart must be built
 * from the current price and availability, never from a copy up to 60 s old.
 */
export function internalRouter(db: Db): Router {
  const router = Router();
  router.get("/items/:id", validate({ params }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const item = await db.menuItem.findUnique({
      where: { id },
      select: { id: true, restaurantId: true, name: true, priceMinor: true, currency: true, isAvailable: true },
    });
    if (!item) throw new NotFoundError("Item", id);
    res.set("Cache-Control", "no-store");
    res.json({ data: { item } });
  });
  return router;
}
