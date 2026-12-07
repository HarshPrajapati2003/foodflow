import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import type { Logger } from "@foodflow/logger";
import { AppError, NotFoundError, ValidationError } from "../errors.js";

/**
 * 404 for unmatched routes. Must be registered after all routers.
 */
export function notFoundHandler(): RequestHandler {
  return (req, _res, next) => {
    next(new NotFoundError("Route", `${req.method} ${req.path}`));
  };
}

/**
 * The last middleware in every service. Express identifies it by its 4-arg
 * signature, so `_next` must stay even though it is unused.
 *
 * Contract with clients: every error body has the same shape:
 *   { error: { code, message, details?, requestId } }
 *
 * Contract with operators:
 *   - operational 4xx  → warn, no stack (expected, high volume)
 *   - operational 5xx  → error, no stack (dependency down; we know why)
 *   - unknown errors   → error, with stack; client gets a generic 500
 */
export function errorHandler(fallbackLogger: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, _next) => {
    const log = req.log ?? fallbackLogger;
    const requestId = req.id;

    let appError: AppError;
    if (err instanceof AppError) {
      appError = err;
    } else if (err instanceof ZodError) {
      appError = new ValidationError(
        err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      );
    } else if (isBodyParserError(err)) {
      // body-parser errors: entity.too.large (413), entity.parse.failed (400),
      // encoding.unsupported (415), ... Honour its status, keep our shape.
      appError =
        err.status === 413
          ? new AppError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds the size limit")
          : new AppError(err.status ?? 400, "MALFORMED_BODY", "Malformed request body");
    } else {
      appError = new AppError(500, "INTERNAL_ERROR", "An unexpected error occurred", undefined, false);
    }

    if (!appError.isOperational) {
      log.error({ err, requestId }, "unhandled error");
    } else if (appError.statusCode >= 500) {
      log.error({ code: appError.code, details: appError.details, requestId }, appError.message);
    } else {
      log.warn({ code: appError.code, details: appError.details, requestId }, appError.message);
    }

    if (res.headersSent) {
      // Response already streaming; nothing sensible to do but let Express close it.
      return;
    }

    res.status(appError.statusCode).json({
      error: { ...appError.toJSON(), requestId },
    });
  };
}

interface BodyParserError {
  type: string;
  status?: number;
}

function isBodyParserError(err: unknown): err is BodyParserError {
  return (
    typeof err === "object" &&
    err !== null &&
    "type" in err &&
    typeof (err as { type: unknown }).type === "string" &&
    /^(entity|encoding|charset|request|parameters)\./.test((err as { type: string }).type)
  );
}
