import { describe, expect, it } from "vitest";
import { FixedWindowLimiter } from "./fixed-window.js";

describe("FixedWindowLimiter", () => {
  it("allows `limit` requests per window and then refuses with a retry hint", async () => {
    const limiter = new FixedWindowLimiter(3, 60_000);
    const t0 = 1_000_000_020_000; // a window boundary (divisible by 60_000)
    expect((await limiter.consume("k", t0)).allowed).toBe(true);
    expect((await limiter.consume("k", t0 + 1)).allowed).toBe(true);
    expect((await limiter.consume("k", t0 + 2)).remaining).toBe(0);
    const denied = await limiter.consume("k", t0 + 3);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(60_000 - 3);
  });

  it("keys are independent", async () => {
    const limiter = new FixedWindowLimiter(1, 60_000);
    expect((await limiter.consume("a")).allowed).toBe(true);
    expect((await limiter.consume("b")).allowed).toBe(true);
    expect((await limiter.consume("a")).allowed).toBe(false);
  });

  it("has the boundary-burst flaw: 2x the limit can pass within one second", async () => {
    const limiter = new FixedWindowLimiter(100, 60_000);
    const boundary = 1_000_000_020_000; // divisible by 60_000
    let passed = 0;
    for (let i = 0; i < 100; i++) if ((await limiter.consume("k", boundary - 500)).allowed) passed++;
    for (let i = 0; i < 100; i++) if ((await limiter.consume("k", boundary + 500)).allowed) passed++;
    // "100 per minute" just let 200 through in one second. This is why we move on.
    expect(passed).toBe(200);
  });
});
