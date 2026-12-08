import express, { type Express } from "express";
import type { Logger } from "@foodflow/logger";
import {
  errorHandler,
  healthRouter,
  notFoundHandler,
  requestContext,
  requestLogger,
  type HealthCheck,
} from "@foodflow/common";
import { authRouter } from "./auth/auth-router.js";
import { AuthService } from "./auth/auth-service.js";
import type { Db } from "./db.js";
import { UserRepository } from "./users/user-repository.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/** Same shape as restaurant-service. The difference: this app receives a database. */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(requestContext(deps.logger));
  app.use(requestLogger());

  app.use(
    healthRouter({
      checks: deps.readinessChecks ?? {},
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    }),
  );

  app.use(express.json({ limit: "100kb" }));

  // Composition root: the one place that wires layers together.
  // db -> repository -> service -> router. No global singletons, so tests can
  // hand in a different db and the dependency graph is visible here.
  const users = new UserRepository(deps.db);
  const auth = new AuthService(users);
  app.use("/auth", authRouter(auth));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
