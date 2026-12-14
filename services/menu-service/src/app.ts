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
import type { Db } from "./db.js";
import { internalRouter } from "./internal/internal-router.js";
import type { Cache } from "./menu/cache.js";
import { MenuRepository } from "./menu/menu-repository.js";
import { menuRouter } from "./menu/menu-router.js";
import { MenuService, type MenuServiceOptions } from "./menu/menu-service.js";
import type { RestaurantLookup } from "./restaurants/restaurant-lookup.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  cache: Cache;
  restaurants: RestaurantLookup;
  cacheOptions: MenuServiceOptions;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/**
 * The cache and the restaurant lookup are injected as interfaces: tests use
 * an in-memory lookup and either a real Redis or a NoopCache, and the app
 * never knows which. Build without listening (server.ts owns the port).
 */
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

  app.use(express.json({ limit: "100kb" }));

  const service = new MenuService(new MenuRepository(deps.db), deps.cache, deps.restaurants, deps.cacheOptions);
  app.use("/menus", menuRouter(service));
  // Private-network only (no gateway route for "/internal"): used by cart-service.
  app.use("/internal", internalRouter(deps.db));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
