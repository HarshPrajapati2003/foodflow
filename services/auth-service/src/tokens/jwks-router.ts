import { Router } from "express";
import type { TokenService } from "./token-service.js";

/**
 * GET /.well-known/jwks.json  (RFC 8615 well-known path, RFC 7517 JWK Set)
 *
 * Who calls it: the API Gateway at startup and whenever it sees an unknown
 * `kid`. It caches the keys, so Auth Service being down does not stop
 * existing tokens from being verified (ADR-010).
 */
export function jwksRouter(tokens: TokenService): Router {
  const router = Router();
  router.get("/.well-known/jwks.json", (_req, res) => {
    // Public keys change rarely; let the gateway and any proxy cache them.
    res.set("Cache-Control", "public, max-age=300");
    res.json(tokens.jwks());
  });
  return router;
}
