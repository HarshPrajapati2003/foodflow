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
  type IdempotencyOptions,
} from "@foodflow/common";
import type { Db } from "./db.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { internalRouter } from "./orders/internal-router.js";
import type { OrderDeps } from "./orders/order-service.js";
import { OrderRepository } from "./orders/order-repository.js";
import { orderRouter } from "./orders/order-router.js";
import { OrderService } from "./orders/order-service.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  clients: OrderDeps;
  deliveryFeeMinor: number;
  idempotency: IdempotencyOptions;
  /** Supplied by server.ts so the acceptance and refund sweeps share the instance; tests let createApp build one. */
  service?: OrderService;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/** Build without listening (tests drive it with Supertest; server.ts owns the port). */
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

  app.use(express.json({ limit: "10kb" })); // checkout is one address id; cancel is one reason

  const service = deps.service ?? new OrderService(new OrderRepository(deps.db), deps.clients, { deliveryFeeMinor: deps.deliveryFeeMinor }, deps.logger);
  app.use("/orders", orderRouter(service, new IdempotencyRepository(deps.db, deps.idempotency)));
  // Private-network only (no gateway route for "/internal"): payment-service reads an order and reports where the money stands.
  app.use("/internal", internalRouter(service));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
