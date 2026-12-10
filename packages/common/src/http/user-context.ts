import type { RequestHandler } from "express";
import { ForbiddenError, UnauthorizedError } from "../errors.js";

export const USER_ID_HEADER = "x-user-id";
export const USER_ROLE_HEADER = "x-user-role";

/**
 * The platform's roles. One flat list, no hierarchy: ADMIN is not "a superset
 * of RESTAURANT_OWNER"; it is listed explicitly wherever it is allowed. A
 * hierarchy reads nicely until the day an admin must NOT be able to do
 * something owners can (e.g. accept an order on a restaurant's behalf).
 * Mirrors the Prisma enum in auth-service; the gateway rejects any other value.
 */
export const ROLES = ["CUSTOMER", "RESTAURANT_OWNER", "DELIVERY_PARTNER", "ADMIN"] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/** Identity the API Gateway established by verifying the access token. */
export interface AuthenticatedUser {
  id: string;
  role: Role;
}

/**
 * Read the identity the gateway stamped on the request.
 *
 * The trust model:
 *   - The gateway verifies the JWT signature once, then forwards the
 *     caller's identity as two plain headers. Services never see the token
 *     and never verify signatures themselves. One place to get it right,
 *     one place to rotate keys, zero crypto per hop inside the network.
 *   - This is only safe because services are NOT reachable from outside the
 *     private network (compose: `expose`, never `ports`). Anyone who can
 *     reach a service directly could forge these headers. If that boundary
 *     ever weakens (a service published to the host, a second ingress), the
 *     gateway must sign its forwarded identity (or the mesh must use mTLS).
 *   - The gateway also DELETES any x-user-* header a client sends, so a
 *     client cannot smuggle an identity past it.
 */
export function userContext(): RequestHandler {
  return (req, _res, next) => {
    const id = req.header(USER_ID_HEADER);
    const role = req.header(USER_ROLE_HEADER);
    if (id && role) {
      if (!isRole(role)) {
        // The gateway never emits this. Either a bug upstream or a direct
        // call that bypassed it: refuse to guess, treat as anonymous, and shout.
        req.log.warn({ role }, "unknown role header ignored");
      } else {
        req.user = { id, role };
        req.log = req.log.child({ userId: id, role });
      }
    }
    next();
  };
}

/** Reject anonymous callers. The gateway normally does this earlier; this is defence in depth. */
export function requireUser(): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new UnauthorizedError());
      return;
    }
    next();
  };
}

/**
 * Role-based access control, the coarse kind: "may this KIND of user call
 * this endpoint at all?" It says nothing about ownership ("is this MY
 * restaurant?"); that is a business rule and lives in the service, next to
 * the data it needs.
 *
 * 401 vs 403: 401 = we do not know who you are (go authenticate);
 * 403 = we know exactly who you are, and the answer is no. Retrying with the
 * same credentials cannot fix a 403.
 */
export function requireRole(...allowed: readonly Role[]): RequestHandler {
  const allowedSet = new Set<Role>(allowed);
  return (req, _res, next) => {
    if (!req.user) {
      next(new UnauthorizedError());
      return;
    }
    if (!allowedSet.has(req.user.role)) {
      req.log.warn({ required: allowed, actual: req.user.role }, "role denied");
      next(new ForbiddenError());
      return;
    }
    next();
  };
}
