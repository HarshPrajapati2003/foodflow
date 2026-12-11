import { Router } from "express";
import { requireRole, validate } from "@foodflow/common";
import type { RestaurantService } from "./restaurant-service.js";
import {
  idParams,
  listQuery,
  type ListQuery,
  restaurantSchema,
  type RestaurantInput,
  statusSchema,
  type StatusInput,
} from "./schemas.js";

/**
 * Roles here are the coarse gate (the gateway applied the same one already).
 * Ownership is never checked in this file: the service takes the caller's id
 * and the repository puts it in the WHERE clause.
 *
 * Route order matters: "/mine" is declared before "/:id" so it is never read
 * as an id (and the uuid validation would otherwise answer 400 for it).
 */
export function restaurantRouter(service: RestaurantService): Router {
  const router = Router();

  // Public catalogue. Anonymous or not, everyone sees the same ACTIVE list,
  // so the response is cacheable; 30 s keeps a hot list off the database.
  router.get("/", validate({ query: listQuery }), async (req, res) => {
    const page = await service.browse(req.validated?.query as ListQuery);
    res.set("Cache-Control", "public, max-age=30");
    res.json({ data: { restaurants: page.items }, meta: { nextCursor: page.nextCursor } });
  });

  router.get("/mine", requireRole("RESTAURANT_OWNER"), async (req, res) => {
    const restaurants = await service.mine(req.user!.id);
    res.set("Cache-Control", "no-store");
    res.json({ data: { restaurants } });
  });

  // Owners register restaurants. Not ADMIN: an admin creating one would own
  // it, and "the platform owns a restaurant" is not a state we want to exist.
  router.post("/", requireRole("RESTAURANT_OWNER"), validate({ body: restaurantSchema }), async (req, res) => {
    const restaurant = await service.register(req.user!.id, req.validated?.body as RestaurantInput);
    req.log.info({ restaurantId: restaurant.id }, "restaurant registered");
    res.status(201).json({ data: { restaurant } });
  });

  router.get("/:id", validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const restaurant = await service.get(id, req.user);
    // Drafts and suspended rows are only shown to their owner/admin: never let a shared cache keep one.
    res.set("Cache-Control", restaurant.status === "ACTIVE" ? "public, max-age=30" : "no-store");
    res.json({ data: { restaurant } });
  });

  router.put(
    "/:id",
    requireRole("RESTAURANT_OWNER"),
    validate({ params: idParams, body: restaurantSchema }),
    async (req, res) => {
      const { id } = req.validated?.params as { id: string };
      const restaurant = await service.update(req.user!.id, id, req.validated?.body as RestaurantInput);
      req.log.info({ restaurantId: id }, "restaurant updated");
      res.json({ data: { restaurant } });
    },
  );

  router.patch(
    "/:id/status",
    requireRole("RESTAURANT_OWNER", "ADMIN"),
    validate({ params: idParams, body: statusSchema }),
    async (req, res) => {
      const { id } = req.validated?.params as { id: string };
      const input = req.validated?.body as StatusInput;
      const restaurant = await service.changeStatus(req.user!, id, input);
      // Status changes are the audit-worthy events of this service: who, which, to what.
      req.log.info({ restaurantId: id, status: restaurant.status }, "restaurant status changed");
      res.json({ data: { restaurant } });
    },
  );

  router.delete("/:id", requireRole("RESTAURANT_OWNER"), validate({ params: idParams }), async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    await service.remove(req.user!.id, id);
    req.log.info({ restaurantId: id }, "draft restaurant deleted");
    res.status(204).end();
  });

  return router;
}
