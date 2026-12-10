import type { AuthMode } from "./auth/authenticate.js";
import type { Env } from "./config.js";

export interface Route {
  /** Path prefix, matched on segment boundaries: "/auth" matches "/auth" and "/auth/x", not "/authors". */
  prefix: string;
  /** Upstream origin, e.g. http://auth-service:4001. The full original path is forwarded. */
  target: string;
  auth: AuthMode;
}

/**
 * The route table IS the public API surface. Everything not listed here is a
 * 404 at the gateway; the services behind it are unreachable by any other path.
 *
 * Order does not matter: the longest prefix wins, so "/auth/me" (required)
 * beats "/auth" (public).
 */
export function buildRoutes(env: Pick<Env, "AUTH_SERVICE_URL" | "RESTAURANT_SERVICE_URL">): Route[] {
  return [
    { prefix: "/auth/me", target: env.AUTH_SERVICE_URL, auth: "required" },
    { prefix: "/auth", target: env.AUTH_SERVICE_URL, auth: "public" },
    { prefix: "/.well-known/jwks.json", target: env.AUTH_SERVICE_URL, auth: "public" },
    { prefix: "/restaurants", target: env.RESTAURANT_SERVICE_URL, auth: "optional" },
  ];
}

export function matchRoute(routes: readonly Route[], path: string): Route | undefined {
  let best: Route | undefined;
  for (const route of routes) {
    const hit = path === route.prefix || path.startsWith(`${route.prefix}/`);
    if (hit && (best === undefined || route.prefix.length > best.prefix.length)) {
      best = route;
    }
  }
  return best;
}
