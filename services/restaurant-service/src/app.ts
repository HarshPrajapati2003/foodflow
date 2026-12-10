import express, { type Express, Router } from "express";
import type { Logger } from "@foodflow/logger";
import {
  errorHandler,
  healthRouter,
  notFoundHandler,
  requestContext,
  requestLogger,
  requireRole,
  userContext,
  type HealthCheck,
} from "@foodflow/common";

export interface AppDeps {
  logger: Logger;
  /** Readiness checks (db, redis, kafka). Empty for now; filled in later milestones. */
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/**
 * Build the Express app WITHOUT listening on a port.
 *
 * Why split app.ts from server.ts?
 *  - Tests import createApp() and drive it with Supertest in memory. No port,
 *    no process signals, no real logger output. Fast and parallel-safe.
 *  - server.ts owns everything that touches the OS: ports, signals, exit codes.
 *
 * Middleware order matters. Read top to bottom as the path of a request.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();

  // Behind Nginx, req.ip must come from X-Forwarded-For, not the proxy's address.
  // "1" = trust exactly one hop. Never "true" (any client could spoof their IP).
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  // 1. Correlation id + per-request logger. First, so everything after can log.
  app.use(requestContext(deps.logger));
  app.use(requestLogger());
  app.use(userContext()); // identity stamped by the gateway, if any

  // 2. Health probes. Before body parsing: probes have no body and must be cheap.
  app.use(
    healthRouter({
      checks: deps.readinessChecks ?? {},
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    }),
  );

  // 3. Body parsing with a hard size limit. Nginx will also enforce one;
  //    defence in depth means the service protects itself too.
  app.use(express.json({ limit: "100kb" }));

  // 4. Business routes. Placeholder until Phase 4.
  app.use("/restaurants", restaurantsRouter());

  // 5. Unknown route → 404, then the single error handler. Always last.
  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}

function restaurantsRouter(): Router {
  const router = Router();
  router.get("/", (req, res) => {
    res.json({
      data: [],
      meta: {
        note: "Restaurant Service skeleton. Real data arrives in Phase 4.",
        // Optional auth at the gateway: anonymous browsing works, a logged-in caller is known.
        viewer: req.user ? { id: req.user.id, role: req.user.role } : "anonymous",
      },
    });
  });

  // The gateway already refused non-owners. Checking again here is cheap and
  // keeps this service correct even if the gateway's route table is wrong.
  // Ownership ("may THIS owner edit THAT restaurant?") arrives with real data in Phase 4.
  router.post("/", requireRole("RESTAURANT_OWNER", "ADMIN"), (req, res) => {
    res.status(201).json({
      data: { ownerId: req.user?.id, note: "Placeholder until Phase 4: nothing is stored yet." },
    });
  });
  return router;
}
