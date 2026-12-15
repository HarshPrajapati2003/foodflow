import { Router } from "express";
import { NotFoundError, validate } from "@foodflow/common";
import { z } from "@foodflow/config";
import type { Db } from "../db.js";

const params = z.object({ userId: z.uuid(), id: z.uuid() }).strict();

/**
 * Checkout's read of one delivery address: order-service snapshots it into
 * the order, because the address a meal was sent to must not change when the
 * customer later edits their address book. Ownership is still in the WHERE
 * clause: an address that is not this user's is a 404 here too.
 * Private network only (no "/internal" gateway route).
 */
export function internalRouter(db: Db): Router {
  const router = Router();
  router.get("/users/:userId/addresses/:id", validate({ params }), async (req, res) => {
    const { userId, id } = req.validated?.params as { userId: string; id: string };
    const address = await db.address.findFirst({ where: { id, userId } });
    if (!address) throw new NotFoundError("Address", id);
    res.set("Cache-Control", "no-store");
    res.json({ data: { address } });
  });
  return router;
}
