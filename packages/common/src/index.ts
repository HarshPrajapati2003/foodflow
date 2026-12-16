import "./http/express-augment.js";

export * from "./errors.js";
export { requestContext, requestLogger, REQUEST_ID_HEADER } from "./http/request-context.js";
export { validate, type ValidationSchemas } from "./http/validate.js";
export { errorHandler, notFoundHandler } from "./http/error-handler.js";
export { healthRouter, type HealthCheck, type HealthOptions } from "./http/health.js";
export {
  userContext,
  requireUser,
  requireRole,
  isRole,
  ROLES,
  USER_ID_HEADER,
  USER_ROLE_HEADER,
  type AuthenticatedUser,
  type Role,
} from "./http/user-context.js";
export { InternalClient, type InternalClientOptions, type CallContext } from "./http/internal-client.js";
export {
  CircuitBreaker,
  type CircuitBreakerOptions,
  type CircuitState,
  type CircuitSnapshot,
} from "./resilience/circuit-breaker.js";
export { RetryBudget, type RetryBudgetOptions } from "./resilience/retry-budget.js";
export { canonicalize, fingerprint } from "./idempotency/fingerprint.js";
export {
  idempotent,
  leaseOf,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_REPLAYED_HEADER,
  type IdempotencyLease,
  type IdempotencyOptions,
  type IdempotencyStore,
  type Reservation,
} from "./idempotency/idempotency.js";
export { InMemoryIdempotencyStore } from "./idempotency/memory-store.js";
