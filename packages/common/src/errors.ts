/**
 * The single error hierarchy every service throws.
 *
 * Why a hierarchy instead of `throw new Error("not found")`?
 *  - The error handler needs to know the HTTP status without string-matching.
 *  - Clients need a stable machine-readable `code` ("ORDER_NOT_FOUND"), not
 *    English text that changes when someone fixes a typo.
 *  - `isOperational` separates "expected" failures (bad input, missing row)
 *    from bugs (TypeError, null deref). Operational errors are logged at
 *    warn and returned as-is; bugs are logged at error with a stack and
 *    returned as a generic 500 so we never leak internals.
 */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly isOperational: boolean = true,
  ) {
    super(message);
    this.name = new.target.name;
    Error.captureStackTrace?.(this, new.target);
  }

  toJSON(): { code: string; message: string; details?: unknown } {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

export class ValidationError extends AppError {
  constructor(details: unknown, message = "Request validation failed") {
    super(400, "VALIDATION_ERROR", message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Authentication required") {
    super(401, "UNAUTHORIZED", message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "You do not have permission to perform this action") {
    super(403, "FORBIDDEN", message);
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id?: string) {
    super(
      404,
      `${resource.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_NOT_FOUND`,
      id === undefined ? `${resource} not found` : `${resource} ${id} not found`,
    );
  }
}

export class ConflictError extends AppError {
  constructor(code: string, message: string, details?: unknown) {
    super(409, code, message, details);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(public readonly retryAfterSeconds: number) {
    super(429, "RATE_LIMITED", "Too many requests", { retryAfterSeconds });
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(dependency: string, message = `${dependency} is unavailable`) {
    super(503, "SERVICE_UNAVAILABLE", message, { dependency });
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

/**
 * A dependency answered one of OUR POSTs with a 4xx. That is an answer, not
 * an outage: "that order cannot be paid", "no such order". Never retried and
 * never counted by the circuit breaker. The calling service is expected to
 * catch it and decide what it means for ITS client; if it does not, the
 * error handler turns it into a 502, "a service behind me refused and I did
 * not expect that", which is a contract bug worth noticing.
 */
export class UpstreamRejectedError extends AppError {
  constructor(
    public readonly dependency: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    const upstream = UpstreamRejectedError.envelopeOf(body);
    super(502, "UPSTREAM_REJECTED", `${dependency} answered ${status}${upstream ? ` ${upstream.code}` : ""}`, {
      dependency,
      status,
      ...(upstream ? { upstream } : {}),
    });
  }

  /** The dependency's own error envelope, when it sent one in FoodFlow's shape. */
  get upstream(): { code: string; message: string; details?: unknown } | undefined {
    return UpstreamRejectedError.envelopeOf(this.body);
  }

  private static envelopeOf(body: unknown): { code: string; message: string; details?: unknown } | undefined {
    const err = (body as { error?: { code?: unknown; message?: unknown; details?: unknown } } | null)?.error;
    if (!err || typeof err.code !== "string" || typeof err.message !== "string") return undefined;
    return err.details === undefined ? { code: err.code, message: err.message } : { code: err.code, message: err.message, details: err.details };
  }
}
