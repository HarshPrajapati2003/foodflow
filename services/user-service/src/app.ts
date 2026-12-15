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
import { AddressRepository } from "./profiles/address-repository.js";
import { ProfileRepository } from "./profiles/profile-repository.js";
import { profileRouter } from "./profiles/profile-router.js";
import { ProfileService } from "./profiles/profile-service.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  maxAddressesPerUser: number;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/** Same shape as auth-service minus cookies and keys: this service has no secrets at all. */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(requestContext(deps.logger));
  app.use(requestLogger());
  // Identity forwarded by the API Gateway; safe only because the service is
  // never reachable except through the gateway (compose `expose`, not `ports`).
  app.use(userContext());

  app.use(
    healthRouter({
      checks: deps.readinessChecks ?? {},
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    }),
  );

  app.use(express.json({ limit: "100kb" }));

  const profiles = new ProfileRepository(deps.db);
  const addresses = new AddressRepository(deps.db, deps.maxAddressesPerUser);
  app.use("/users", profileRouter(new ProfileService(profiles, addresses)));
  // Private-network only (no gateway route for "/internal"): checkout snapshots an address here.
  app.use("/internal", internalRouter(deps.db));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
