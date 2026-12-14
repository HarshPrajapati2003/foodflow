import { Router } from "express";
import { NotFoundError, validate } from "@foodflow/common";
import type { Db } from "../db.js";
import { idParams } from "../restaurants/schemas.js";

/**
 * Service-to-service read used by menu-service (and later cart/order):
 * "who owns restaurant X and what state is it in?"
 *
 * Reachable only on the private network: the gateway's route table has no
 * "/internal" prefix, so from outside it is a 404 before any proxying. The
 * response is deliberately the minimum: id, owner, status. Nothing a caller
 * could use to display a restaurant, so nobody is tempted to call this
 * instead of the public API.
 */
export function internalRouter(db: Db): Router {
  const router = Router();
  router.get("/restaurants/:id", validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const restaurant = await db.restaurant.findUnique({
      where: { id },
      select: { id: true, ownerId: true, status: true },
    });
    if (!restaurant) throw new NotFoundError("Restaurant", id);
    res.set("Cache-Control", "no-store");
    res.json({ data: { restaurant } });
  });
  return router;
}
