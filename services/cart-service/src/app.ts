import express, { type Express } from "express";
import type { Logger } from "@foodflow/logger";
import {
  errorHandler,
  healthRouter,
  notFoundHandler,
  requestContext,
  requestLogger,
  userContext,
  type HealthCheck,
} from "@foodflow/common";
import type { Redis } from "ioredis";
import { CartRepository, type CartLimits } from "./cart/cart-repository.js";
import { cartRouter } from "./cart/cart-router.js";
import { CartService } from "./cart/cart-service.js";
import { internalRouter } from "./internal/internal-router.js";
import type { ItemLookup } from "./menu/item-lookup.js";

export interface AppDeps {
  logger: Logger;
  redis: Redis;
  items: ItemLookup;
  limits: CartLimits & { maxQuantity: number };
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/** No database client here: Redis is the store. Build without listening (server.ts owns the port). */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(requestContext(deps.logger));
  app.use(requestLogger());
  app.use(userContext());

  app.use(
    healthRouter({
      checks: deps.readinessChecks ?? {},
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    }),
  );

  app.use(express.json({ limit: "10kb" })); // a cart write is one number; nothing bigger belongs here

  const service = new CartService(new CartRepository(deps.redis, deps.limits), deps.items);
  app.use("/cart", cartRouter(service, deps.limits.maxQuantity));
  // Private-network only (no gateway route for "/internal"): checkout reads and clears a cart here.
  app.use("/internal", internalRouter(service));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
