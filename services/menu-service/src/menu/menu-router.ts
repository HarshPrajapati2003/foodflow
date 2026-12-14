import { Router } from "express";
import { requireRole, validate } from "@foodflow/common";
import type { Ctx, MenuService } from "./menu-service.js";
import {
  availabilitySchema,
  type AvailabilityInput,
  categorySchema,
  type CategoryInput,
  childParams,
  itemSchema,
  type ItemInput,
  restaurantParams,
} from "./schemas.js";

/**
 * Mounted at /menus. The first path segment names the owning service: the
 * gateway routes by prefix, so "/restaurants/:id/menu" would land on
 * restaurant-service. "/menus/:restaurantId" keeps the route table a list
 * of prefixes with no pattern matching.
 */
export function menuRouter(service: MenuService): Router {
  const router = Router();
  const ctx = (req: { id: string; user?: Ctx["viewer"] }): Ctx => ({ requestId: req.id, viewer: req.user });
  const owner = requireRole("RESTAURANT_OWNER");
  const rid = (req: { validated?: { params: unknown } }) => (req.validated?.params as { restaurantId: string }).restaurantId;
  const cid = (req: { validated?: { params: unknown } }) => (req.validated?.params as { id: string }).id;

  router.get("/:restaurantId", validate({ params: restaurantParams }), async (req, res) => {
    const { menu, cached, restaurant } = await service.getMenu(rid(req), ctx(req));
    res.set("X-Cache", cached ? "HIT" : "MISS");
    res.set("Cache-Control", restaurant.status === "ACTIVE" ? "public, max-age=30" : "no-store");
    res.json({ data: { menu } });
  });

  router.post("/:restaurantId/categories", owner, validate({ params: restaurantParams, body: categorySchema }), async (req, res) => {
    const category = await service.addCategory(rid(req), req.validated?.body as CategoryInput, ctx(req));
    req.log.info({ restaurantId: rid(req), categoryId: category.id }, "category added");
    res.status(201).json({ data: { category } });
  });

  router.put("/:restaurantId/categories/:id", owner, validate({ params: childParams, body: categorySchema }), async (req, res) => {
    const category = await service.updateCategory(rid(req), cid(req), req.validated?.body as CategoryInput, ctx(req));
    res.json({ data: { category } });
  });

  router.delete("/:restaurantId/categories/:id", owner, validate({ params: childParams }), async (req, res) => {
    await service.removeCategory(rid(req), cid(req), ctx(req));
    req.log.info({ restaurantId: rid(req), categoryId: cid(req) }, "category removed");
    res.status(204).end();
  });

  router.post("/:restaurantId/items", owner, validate({ params: restaurantParams, body: itemSchema }), async (req, res) => {
    const item = await service.addItem(rid(req), req.validated?.body as ItemInput, ctx(req));
    req.log.info({ restaurantId: rid(req), itemId: item.id }, "item added");
    res.status(201).json({ data: { item } });
  });

  router.put("/:restaurantId/items/:id", owner, validate({ params: childParams, body: itemSchema }), async (req, res) => {
    const item = await service.updateItem(rid(req), cid(req), req.validated?.body as ItemInput, ctx(req));
    res.json({ data: { item } });
  });

  // The most frequent owner action ("sold out") gets its own tiny endpoint,
  // so a tablet in a kitchen does not have to resend the whole item.
  router.patch(
    "/:restaurantId/items/:id/availability",
    owner,
    validate({ params: childParams, body: availabilitySchema }),
    async (req, res) => {
      const { isAvailable } = req.validated?.body as AvailabilityInput;
      const item = await service.setAvailability(rid(req), cid(req), isAvailable, ctx(req));
      req.log.info({ restaurantId: rid(req), itemId: cid(req), isAvailable }, "item availability changed");
      res.json({ data: { item } });
    },
  );

  router.delete("/:restaurantId/items/:id", owner, validate({ params: childParams }), async (req, res) => {
    await service.removeItem(rid(req), cid(req), ctx(req));
    req.log.info({ restaurantId: rid(req), itemId: cid(req) }, "item removed");
    res.status(204).end();
  });

  return router;
}
