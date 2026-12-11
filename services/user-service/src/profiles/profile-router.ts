import { Router } from "express";
import { requireRole, requireUser, validate } from "@foodflow/common";
import type { ProfileService } from "./profile-service.js";
import {
  addressSchema,
  type AddressInput,
  idParams,
  updateProfileSchema,
  type UpdateProfileInput,
} from "./schemas.js";

/**
 * Every "/me" route takes the user id from req.user (stamped by the gateway
 * from a verified token), never from the URL or the body. A client cannot ask
 * for someone else's data because there is no parameter in which to ask.
 *
 * "/:id" is the one exception and is ADMIN-only; it is declared LAST so that
 * "/me" is never captured as an id.
 */
export function profileRouter(service: ProfileService): Router {
  const router = Router();
  const noStore = (res: { set: (k: string, v: string) => unknown }) =>
    res.set("Cache-Control", "no-store");

  router.get("/me", requireUser(), async (req, res) => {
    const profile = await service.me(req.user!.id);
    noStore(res);
    res.json({ data: { profile } });
  });

  router.put(
    "/me",
    requireUser(),
    validate({ body: updateProfileSchema }),
    async (req, res) => {
      const profile = await service.updateMe(
        req.user!.id,
        req.validated?.body as UpdateProfileInput,
      );
      req.log.info("profile updated");
      noStore(res);
      res.json({ data: { profile } });
    },
  );

  router.get("/me/addresses", requireUser(), async (req, res) => {
    const addresses = await service.listAddresses(req.user!.id);
    noStore(res);
    res.json({ data: { addresses } });
  });

  router.post(
    "/me/addresses",
    requireUser(),
    validate({ body: addressSchema }),
    async (req, res) => {
      const address = await service.addAddress(
        req.user!.id,
        req.validated?.body as AddressInput,
      );
      req.log.info({ addressId: address.id }, "address added");
      res.status(201).json({ data: { address } });
    },
  );

  router.put(
    "/me/addresses/:id",
    requireUser(),
    validate({ params: idParams, body: addressSchema }),
    async (req, res) => {
      const { id } = req.validated?.params as { id: string };
      const address = await service.updateAddress(
        req.user!.id,
        id,
        req.validated?.body as AddressInput,
      );
      res.json({ data: { address } });
    },
  );

  router.delete(
    "/me/addresses/:id",
    requireUser(),
    validate({ params: idParams }),
    async (req, res) => {
      const { id } = req.validated?.params as { id: string };
      await service.removeAddress(req.user!.id, id);
      req.log.info({ addressId: id }, "address removed");
      res.status(204).end();
    },
  );

  // Support/admin read. Validated as a uuid so "/users/me" style typos become 400, not a DB error.
  router.get(
    "/:id",
    requireRole("ADMIN"),
    validate({ params: idParams }),
    async (req, res) => {
      const { id } = req.validated?.params as { id: string };
      const profile = await service.getProfile(id);
      noStore(res);
      res.json({ data: { profile } });
    },
  );

  return router;
}
