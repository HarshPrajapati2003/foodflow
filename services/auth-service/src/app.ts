import cookieParser from "cookie-parser";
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
import { authRouter } from "./auth/auth-router.js";
import { AuthService } from "./auth/auth-service.js";
import type { Db } from "./db.js";
import { jwksRouter } from "./tokens/jwks-router.js";
import { RefreshTokenRepository } from "./tokens/refresh-token-repository.js";
import type { TokenService } from "./tokens/token-service.js";
import { UserRepository } from "./users/user-repository.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  tokens: TokenService;
  refreshTokenTtlSeconds: number;
  secureCookies: boolean;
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
  // Identity forwarded by the API Gateway. Safe only because this service is
  // never reachable except through the gateway (see userContext docs).
  app.use(userContext());

  app.use(
    healthRouter({
      checks: deps.readinessChecks ?? {},
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    }),
  );

  // Public keys. No body parsing needed, and it must work even if JSON parsing is misconfigured.
  app.use(jwksRouter(deps.tokens));

  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser()); // req.cookies; unsigned, the refresh token is random already

  // Composition root: the one place that wires layers together.
  // db -> repositories -> service -> router. No global singletons, so tests can
  // hand in a different db or an in-memory signing key.
  const users = new UserRepository(deps.db);
  const refreshTokens = new RefreshTokenRepository(deps.db);
  const auth = new AuthService(users, refreshTokens, deps.tokens, deps.logger, {
    refreshTokenTtlSeconds: deps.refreshTokenTtlSeconds,
  });
  app.use("/auth", authRouter(auth, { secureCookies: deps.secureCookies }));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
