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
import { RestaurantRepository } from "./restaurants/restaurant-repository.js";
import { restaurantRouter } from "./restaurants/restaurant-router.js";
import { RestaurantService } from "./restaurants/restaurant-service.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/**
 * Build the Express app WITHOUT listening on a port (tests drive it with
 * Supertest in memory; server.ts owns ports, signals and exit codes).
 * Middleware order is the path of a request, top to bottom.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(requestContext(deps.logger));
  app.use(requestLogger());
  // Identity stamped by the API Gateway. Trusted only because this service is
  // reachable solely through the gateway (compose `expose`, never `ports`).
  app.use(userContext());

  app.use(
    healthRouter({
      checks: deps.readinessChecks ?? {},
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    }),
  );

  app.use(express.json({ limit: "100kb" }));

  app.use("/restaurants", restaurantRouter(new RestaurantService(new RestaurantRepository(deps.db))));
  // Private-network only (no gateway route for "/internal"): used by other services.
  app.use("/internal", internalRouter(deps.db));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
