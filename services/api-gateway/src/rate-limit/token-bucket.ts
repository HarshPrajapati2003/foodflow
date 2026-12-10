import type { Redis } from "ioredis";
import type { RateLimitDecision, RateLimiter } from "./limiter.js";

/**
 * Token bucket in Redis. The bucket holds up to `capacity` tokens and refills
 * at `refillPerSecond`. Each request takes one. Empty bucket = 429.
 *
 * Why it is the usual choice for a general API limit:
 *   - Bursts are allowed up to the capacity (a page load firing 20 calls is
 *     fine), while the AVERAGE rate is capped by the refill. Fixed and sliding
 *     windows cannot express "burst OK, sustained not OK".
 *   - O(1) memory per key: two numbers (tokens, last timestamp), not a log.
 *
 * Lazy refill: nothing ticks in the background. On each call we compute how
 * many tokens accrued since the last call. Same result, zero timers.
 * Atomic for the same reason as the sliding window: read-compute-write in
 * one script, or two concurrent calls both see 1 token and both pass.
 */
const SCRIPT = `
local key      = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill   = tonumber(ARGV[2])   -- tokens per second
local now      = tonumber(ARGV[3])   -- ms
local cost     = tonumber(ARGV[4])

local b      = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(b[1])
local ts     = tonumber(b[2])
if tokens == nil then tokens = capacity end
if ts == nil then ts = now end

local elapsed = math.max(0, now - ts) / 1000
tokens = math.min(capacity, tokens + elapsed * refill)

local allowed = 0
local retry   = 0
if tokens >= cost then
  tokens  = tokens - cost
  allowed = 1
else
  retry = math.ceil((cost - tokens) / refill * 1000)
end

redis.call('HSET', key, 'tokens', tokens, 'ts', now)
-- A full bucket needs no row: expire once it would be full again anyway.
redis.call('PEXPIRE', key, math.ceil(capacity / refill * 1000))

local to_full = math.ceil((capacity - tokens) / refill * 1000)
return {allowed, math.floor(tokens), retry, to_full}
`;

export class TokenBucketLimiter implements RateLimiter {
  private sha: string | undefined;

  constructor(
    private readonly redis: Redis,
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {}

  async consume(key: string, now = Date.now()): Promise<RateLimitDecision> {
    const [allowed, tokens, retry, toFull] = await this.run(key, now);
    return {
      allowed: allowed === 1,
      limit: this.capacity,
      remaining: tokens,
      retryAfterMs: retry,
      resetMs: toFull,
    };
  }

  private async run(key: string, now: number): Promise<[number, number, number, number]> {
    const args = [1, key, this.capacity, this.refillPerSecond, now, 1] as const;
    try {
      this.sha ??= (await this.redis.script("LOAD", SCRIPT)) as string;
      return (await this.redis.evalsha(this.sha, ...args)) as [number, number, number, number];
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("NOSCRIPT")) {
        this.sha = undefined;
        return (await this.redis.eval(SCRIPT, ...args)) as [number, number, number, number];
      }
      throw err;
    }
  }
}
