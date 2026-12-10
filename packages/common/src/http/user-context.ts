import type { RequestHandler } from "express";
import { UnauthorizedError } from "../errors.js";

export const USER_ID_HEADER = "x-user-id";
export const USER_ROLE_HEADER = "x-user-role";

/** Identity the API Gateway established by verifying the access token. */
export interface AuthenticatedUser {
  id: string;
  role: string;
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
      req.user = { id, role };
      req.log = req.log.child({ userId: id });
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
