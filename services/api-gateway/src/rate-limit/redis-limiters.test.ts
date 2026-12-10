import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SlidingWindowLimiter } from "./sliding-window.js";
import { TokenBucketLimiter } from "./token-bucket.js";

// Real Redis (compose publishes it on localhost:6379). The scripts' atomicity
// is the thing under test, and no mock can prove atomicity.
const redis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379", { lazyConnect: true });
const prefix = `test:${randomUUID()}:`;
const key = (name: string) => `${prefix}${name}`;

beforeAll(async () => {
  await redis.connect();
});

afterAll(async () => {
  const keys = await redis.keys(`${prefix}*`);
  if (keys.length > 0) await redis.del(...keys);
  await redis.quit();
});

describe("SlidingWindowLimiter (Redis)", () => {
  it("allows `limit` in any 60 s span, no boundary burst", async () => {
    const limiter = new SlidingWindowLimiter(redis, 3, 60_000);
    const t0 = 1_000_000_059_000; // 1 s before a fixed-window boundary
    expect((await limiter.consume(key("sw"), t0)).allowed).toBe(true);
    expect((await limiter.consume(key("sw"), t0 + 500)).allowed).toBe(true);
    expect((await limiter.consume(key("sw"), t0 + 900)).allowed).toBe(true);
    // Across the minute boundary: a fixed window would reset here. This one does not.
    const denied = await limiter.consume(key("sw"), t0 + 2_000);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(60_000 - 2_000); // when the oldest entry falls out
    // 60 s after the first request it is allowed again.
    expect((await limiter.consume(key("sw"), t0 + 60_001)).allowed).toBe(true);
  });

  it("survives a script-cache flush (NOSCRIPT fallback)", async () => {
    const limiter = new SlidingWindowLimiter(redis, 5, 1_000);
    expect((await limiter.consume(key("flush"))).allowed).toBe(true);
    await redis.script("FLUSH");
    expect((await limiter.consume(key("flush"))).allowed).toBe(true);
  });
});

describe("TokenBucketLimiter (Redis)", () => {
  it("allows a burst up to capacity, then refills at the configured rate", async () => {
    const limiter = new TokenBucketLimiter(redis, 5, 2); // 5 burst, 2 per second
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 5; i++) expect((await limiter.consume(key("tb"), t0)).allowed).toBe(true);
    const denied = await limiter.consume(key("tb"), t0);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(denied.retryAfterMs).toBe(500); // one token at 2/s = 500 ms
    // 1 s later: 2 tokens accrued.
    expect((await limiter.consume(key("tb"), t0 + 1_000)).allowed).toBe(true);
    expect((await limiter.consume(key("tb"), t0 + 1_000)).allowed).toBe(true);
    expect((await limiter.consume(key("tb"), t0 + 1_000)).allowed).toBe(false);
    // Idle for a long time: back to full, never above capacity.
    expect((await limiter.consume(key("tb"), t0 + 60_000)).remaining).toBe(4);
  });

  it("is atomic: 50 concurrent callers on a capacity of 10 get exactly 10 passes", async () => {
    const limiter = new TokenBucketLimiter(redis, 10, 1);
    const now = Date.now();
    const results = await Promise.all(Array.from({ length: 50 }, () => limiter.consume(key("race"), now)));
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });
});
