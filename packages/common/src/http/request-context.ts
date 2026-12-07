import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import type { Logger } from "@foodflow/logger";

export const REQUEST_ID_HEADER = "x-request-id";

/**
 * Attach a correlation id and a request-scoped child logger.
 *
 * Why?
 *  - When a request fans out across 6 services, the only way to find all its
 *    log lines is a shared id. The gateway generates it; every service
 *    forwards it; every log line carries it. (In Phase 10 OpenTelemetry's
 *    trace-id takes over this role; the pattern is identical.)
 *  - Returning the id in the response lets a customer-support ticket quote it.
 */
export function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header(REQUEST_ID_HEADER);
    const requestId = incoming && incoming.length <= 128 ? incoming : randomUUID();

    req.id = requestId;
    req.log = logger.child({ requestId, method: req.method, url: req.originalUrl });
    res.setHeader(REQUEST_ID_HEADER, requestId);
    next();
  };
}

/**
 * One structured line per completed request. Deliberately minimal: method,
 * url, status, duration. Bodies are never logged (PII, size, cost).
 */
export function requestLogger(): RequestHandler {
  return (req, res, next) => {
    const start = process.hrtime.bigint();

    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      const level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
      req.log[level](
        { statusCode: res.statusCode, durationMs: Math.round(durationMs * 100) / 100 },
        "request completed",
      );
    });

    next();
  };
}
