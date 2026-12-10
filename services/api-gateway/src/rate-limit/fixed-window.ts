import type { RateLimitDecision, RateLimiter } from "./limiter.js";

/**
 * Fixed window, in memory. The first thing everyone builds, and the one to
 * outgrow quickly:
 *
 *   - "100 per minute" means 100 in [12:00:00, 12:01:00). A client can send
 *     100 at 12:00:59 and 100 more at 12:01:00: 200 in one second, which is
 *     the burst the limit was supposed to prevent (see the test).
 *   - In memory means per process. Two gateway instances = double the limit,
 *     and a restart forgets everything.
 *
 * Kept because it is the cheapest possible limiter (one map lookup, no I/O),
 * which makes it fine for tests and for coarse "never more than X" guards.
 */
export class FixedWindowLimiter implements RateLimiter {
  private readonly windows = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  async consume(key: string, now = Date.now()): Promise<RateLimitDecision> {
    const windowStart = now - (now % this.windowMs);
    const entry = this.windows.get(key);
    const current = entry && entry.windowStart === windowStart ? entry : { windowStart, count: 0 };
    const resetMs = windowStart + this.windowMs - now;

    if (current.count >= this.limit) {
      return { allowed: false, limit: this.limit, remaining: 0, retryAfterMs: resetMs, resetMs };
    }
    current.count += 1;
    this.windows.set(key, current);
    this.sweep(now);
    return { allowed: true, limit: this.limit, remaining: this.limit - current.count, retryAfterMs: 0, resetMs };
  }

  /** Forget old windows so the map does not grow forever. Cheap: runs rarely. */
  private sweep(now: number): void {
    if (this.windows.size < 10_000) return;
    for (const [k, v] of this.windows) {
      if (v.windowStart + this.windowMs <= now) this.windows.delete(k);
    }
  }
}
