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
