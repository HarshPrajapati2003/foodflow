import type { Role } from "@foodflow/common";
import type { AuthMode } from "./auth/authenticate.js";
import type { Env } from "./config.js";
import type { RateLimitPolicy } from "./rate-limit/limiter.js";

export interface Route {
  /** Path prefix, matched on segment boundaries: "/auth" matches "/auth" and "/auth/x", not "/authors". */
  prefix: string;
  /** Upstream origin, e.g. http://auth-service:4001. The full original path is forwarded. */
  target: string;
  auth: AuthMode;
  /** Restrict to these HTTP methods. Omitted = any method. A method-specific rule beats a generic one at the same prefix. */
  methods?: readonly string[];
  /** Only these roles may pass. Implies auth: "required". Omitted = any authenticated role (or anonymous, per auth). */
  roles?: readonly Role[];
  /** Route-specific limit, keyed per route. Omitted = the gateway-wide default policy, keyed globally per caller. */
  rateLimit?: RateLimitPolicy;
}

/**
 * The route table IS the public API surface. Everything not listed here is a
 * 404 at the gateway; the services behind it are unreachable by any other path.
 *
 * Matching: longest prefix wins; at equal prefix, a rule that names methods
 * beats one that does not. Order in this list does not matter.
 *
 * RBAC here is COARSE: "may this kind of user call this endpoint at all?".
 * Ownership ("is this your restaurant?") is a business rule and stays in the
 * service. Services also re-check roles (requireRole): defence in depth, and
 * the service stays correct if someone ever misconfigures this table.
 */
export function buildRoutes(
  env: Pick<
    Env,
    | "AUTH_SERVICE_URL"
    | "RESTAURANT_SERVICE_URL"
    | "USER_SERVICE_URL"
    | "MENU_SERVICE_URL"
    | "CART_SERVICE_URL"
    | "ORDER_SERVICE_URL"
    | "PAYMENT_SERVICE_URL"
    | "AUTH_RATE_LIMIT"
    | "AUTH_RATE_LIMIT_WINDOW_SECONDS"
  >,
): Route[] {
  // Credential endpoints get a small, exact, per-IP window: this is the
  // brute-force and enumeration surface. A sliding window has no boundary
  // burst, and a strict count is what "10 attempts per minute" should mean.
  const credentialLimit: RateLimitPolicy = {
    algorithm: "sliding-window",
    limit: env.AUTH_RATE_LIMIT,
    windowMs: env.AUTH_RATE_LIMIT_WINDOW_SECONDS * 1_000,
  };
  return [
    { prefix: "/auth/login", target: env.AUTH_SERVICE_URL, auth: "public", rateLimit: credentialLimit },
    { prefix: "/auth/register", target: env.AUTH_SERVICE_URL, auth: "public", rateLimit: credentialLimit },
    { prefix: "/auth/me", target: env.AUTH_SERVICE_URL, auth: "required" },
    {
      prefix: "/auth/admin",
      target: env.AUTH_SERVICE_URL,
      auth: "required",
      roles: ["ADMIN"],
    },
    { prefix: "/auth", target: env.AUTH_SERVICE_URL, auth: "public" },
    {
      prefix: "/.well-known/jwks.json",
      target: env.AUTH_SERVICE_URL,
      auth: "public",
    },
    // Profiles: "/users/me" is any signed-in user (ownership = the token's sub);
    // anything else under "/users" is a support/admin read of someone else.
    { prefix: "/users/me", target: env.USER_SERVICE_URL, auth: "required" },
    { prefix: "/users", target: env.USER_SERVICE_URL, auth: "required", roles: ["ADMIN"] },
    // Reads are open to everyone; writes need an owner (or an admin).
    // "/restaurants/mine" is the owner's dashboard list: never public, never
    // an id. Longest prefix wins, so it beats both "/restaurants" rules.
    {
      prefix: "/restaurants/mine",
      target: env.RESTAURANT_SERVICE_URL,
      auth: "required",
      roles: ["RESTAURANT_OWNER"],
    },
    {
      prefix: "/restaurants",
      target: env.RESTAURANT_SERVICE_URL,
      methods: ["POST", "PUT", "PATCH", "DELETE"],
      auth: "required",
      roles: ["RESTAURANT_OWNER", "ADMIN"],
    },
    {
      prefix: "/restaurants",
      target: env.RESTAURANT_SERVICE_URL,
      auth: "optional",
    },
    // Menus: "/menus/:restaurantId". The first path segment names the owning
    // service, so the table stays a list of prefixes. Reads are public (the
    // service hides drafts itself); writes are the restaurant owner's.
    {
      prefix: "/menus",
      target: env.MENU_SERVICE_URL,
      methods: ["POST", "PUT", "PATCH", "DELETE"],
      auth: "required",
      roles: ["RESTAURANT_OWNER"],
    },
    { prefix: "/menus", target: env.MENU_SERVICE_URL, auth: "optional" },
    // The caller's own cart. No id in the path: the cart IS the token's sub.
    { prefix: "/cart", target: env.CART_SERVICE_URL, auth: "required" },
    // Orders: any signed-in role may call; the service decides who sees or
    // changes which order (customer = own orders, owner = own restaurant's).
    { prefix: "/orders", target: env.ORDER_SERVICE_URL, auth: "required" },
    // Payments: only customers pay (coarse check here, re-checked by the
    // service); reads are ownership-scoped by the service, admins excepted.
    { prefix: "/payments", target: env.PAYMENT_SERVICE_URL, methods: ["POST"], auth: "required", roles: ["CUSTOMER"] },
    { prefix: "/payments", target: env.PAYMENT_SERVICE_URL, auth: "required" },
    // NOTE: no "/internal" prefix anywhere. Service-to-service endpoints are
    // unreachable from outside by construction, not by an allow/deny rule.
  ];
}

export function matchRoute(
  routes: readonly Route[],
  method: string,
  path: string,
): Route | undefined {
  let best: Route | undefined;
  for (const route of routes) {
    const pathHit =
      path === route.prefix || path.startsWith(`${route.prefix}/`);
    const methodHit =
      route.methods === undefined || route.methods.includes(method);
    if (!pathHit || !methodHit) continue;

    if (
      best === undefined ||
      route.prefix.length > best.prefix.length ||
      (route.prefix.length === best.prefix.length &&
        route.methods !== undefined &&
        best.methods === undefined)
    ) {
      best = route;
    }
  }
  return best;
}
