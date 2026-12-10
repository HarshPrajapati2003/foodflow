import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type { RateLimitDecision, RateLimiter } from "./limiter.js";

/**
 * Sliding window LOG in Redis: one sorted-set member per request, scored by
 * timestamp. "10 per minute" means: in the last 60 s, whatever those 60 s
 * are, at most 10. No boundary burst.
 *
 * Cost: O(limit) memory per key, so right for small strict limits (login
 * attempts, password resets), wrong for "10 000 per minute" (use the token
 * bucket or a sliding-window COUNTER approximation for those).
 *
 * Why Lua? The check-then-add must be atomic. Two concurrent requests that
 * each run ZCARD, see 9, and each ZADD would make 11. A script runs on the
 * server with no other command interleaved; it is Redis's transaction with
 * conditional logic (MULTI/EXEC cannot branch on a value it just read).
 */
const SCRIPT = `
local key    = KEYS[1]
local now    = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit  = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)

if count < limit then
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, window)
  return {1, limit - count - 1, 0}
end

local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local retry = (tonumber(oldest[2]) + window) - now
return {0, 0, retry}
`;

export class SlidingWindowLimiter implements RateLimiter {
  private sha: string | undefined;

  constructor(
    private readonly redis: Redis,
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  async consume(key: string, now = Date.now()): Promise<RateLimitDecision> {
    const [allowed, remaining, retry] = await this.run(key, now);
    return {
      allowed: allowed === 1,
      limit: this.limit,
      remaining,
      retryAfterMs: retry,
      resetMs: this.windowMs,
    };
  }

  /** EVALSHA with the script cached server-side; fall back to EVAL once after a Redis restart. */
  private async run(key: string, now: number): Promise<[number, number, number]> {
    const args = [1, key, now, this.windowMs, this.limit, `${now}-${randomUUID()}`] as const;
    try {
      this.sha ??= (await this.redis.script("LOAD", SCRIPT)) as string;
      return (await this.redis.evalsha(this.sha, ...args)) as [number, number, number];
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("NOSCRIPT")) {
        this.sha = undefined;
        return (await this.redis.eval(SCRIPT, ...args)) as [number, number, number];
      }
      throw err;
    }
  }
}
