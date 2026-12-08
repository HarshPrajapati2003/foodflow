import express, { type Express, Router } from "express";
import type { Logger } from "@foodflow/logger";
import {
  errorHandler,
  healthRouter,
  notFoundHandler,
  requestContext,
  requestLogger,
  type HealthCheck,
} from "@foodflow/common";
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

  // Routes receive their dependencies explicitly. No global singletons: tests
  // can hand in a different db, and the wiring is visible in one place.
  const users = new UserRepository(deps.db);
  app.use("/auth", authRouter(users));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}

// Placeholder until 3.1 part B (register/login). Keeps the route tree visible.
function authRouter(_users: UserRepository): Router {
  const router = Router();
  router.get("/", (_req, res) => {
    res.json({ data: { service: "auth-service", routes: ["POST /auth/register", "POST /auth/login"] } });
  });
  return router;
}
