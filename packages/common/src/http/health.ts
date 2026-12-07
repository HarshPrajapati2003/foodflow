import { Router, type Router as RouterType } from "express";

export type HealthCheck = () => Promise<void> | void;

export interface HealthOptions {
  /** Named readiness checks, e.g. { postgres: () => prisma.$queryRaw`SELECT 1` } */
  checks?: Record<string, HealthCheck>;
  /** Per-check timeout. A hung dependency must not hang the probe. Default 2000 ms. */
  timeoutMs?: number;
  /** Version string to expose (git sha / image tag). */
  version?: string;
}

/**
 * Two probes with different meanings. Confusing them causes real outages.
 *
 * GET /health/live  — "Is the process alive and able to answer HTTP?"
 *   Never checks dependencies. If this fails, the orchestrator RESTARTS the
 *   container. If it checked Postgres and Postgres went down, every service
 *   would be restart-looped for no reason.
 *
 * GET /health/ready — "Can this instance serve traffic right now?"
 *   Checks dependencies. If this fails, the load balancer STOPS SENDING TRAFFIC
 *   to this instance but leaves it running to recover. Also returns 503 during
 *   graceful shutdown (Phase 8) so Nginx drains it.
 */
export function healthRouter(options: HealthOptions = {}): RouterType {
  const { checks = {}, timeoutMs = 2000, version } = options;
  const router = Router();
  const startedAt = Date.now();

  router.get("/health/live", (_req, res) => {
    res.json({ status: "ok", uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000), version });
  });

  router.get("/health/ready", async (_req, res) => {
    const results: Record<string, { status: "ok" | "fail"; error?: string; durationMs: number }> = {};
    let healthy = true;

    await Promise.all(
      Object.entries(checks).map(async ([name, check]) => {
        const start = Date.now();
        try {
          await withTimeout(check(), timeoutMs, name);
          results[name] = { status: "ok", durationMs: Date.now() - start };
        } catch (err) {
          healthy = false;
          results[name] = {
            status: "fail",
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - start,
          };
        }
      }),
    );

    res.status(healthy ? 200 : 503).json({ status: healthy ? "ok" : "degraded", checks: results, version });
  });

  return router;
}

async function withTimeout(p: Promise<void> | void, ms: number, name: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} health check timed out after ${ms}ms`)), ms);
  });
  try {
    await Promise.race([Promise.resolve(p), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
