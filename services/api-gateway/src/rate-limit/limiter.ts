/**
 * One call per request: "may `key` do one more thing right now?"
 *
 * Every algorithm answers the same shape so the middleware does not care which
 * one is behind it. All times are milliseconds; `now` is injected so tests can
 * move the clock instead of sleeping.
 */
export interface RateLimitDecision {
  allowed: boolean;
  /** The ceiling the client is told about (RateLimit-Limit). */
  limit: number;
  /** Requests still allowed right now (RateLimit-Remaining). */
  remaining: number;
  /** When denied: how long until one more request would be allowed. 0 when allowed. */
  retryAfterMs: number;
  /** When the limit fully resets (window end, or bucket back to full). */
  resetMs: number;
}

export interface RateLimiter {
  consume(key: string, now?: number): Promise<RateLimitDecision>;
}

/** Algorithm + parameters, declared per route (or once as the default). Data, not code. */
export type RateLimitPolicy =
  | { algorithm: "fixed-window"; limit: number; windowMs: number }
  | { algorithm: "sliding-window"; limit: number; windowMs: number }
  | { algorithm: "token-bucket"; capacity: number; refillPerSecond: number };
