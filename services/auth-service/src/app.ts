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
import { jwksRouter } from "./tokens/jwks-router.js";
import type { TokenService } from "./tokens/token-service.js";
import { UserRepository } from "./users/user-repository.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  tokens: TokenService;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/** Same shape as restaurant-service. The difference: this app receives a database and a signing key. */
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

  // Public keys. No body parsing needed, and it must work even if JSON parsing is misconfigured.
  app.use(jwksRouter(deps.tokens));

  app.use(express.json({ limit: "100kb" }));

  // Composition root: the one place that wires layers together.
  // db -> repository -> service -> router. No global singletons, so tests can
  // hand in a different db or an in-memory signing key.
  const users = new UserRepository(deps.db);
  const auth = new AuthService(users, deps.tokens);
  app.use("/auth", authRouter(auth));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
