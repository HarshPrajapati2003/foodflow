import { describe, expect, it } from "vitest";
import { RetryBudget } from "./retry-budget.js";

describe("RetryBudget", () => {
  it("always allows minRetries, then only a fraction of recent requests", () => {
    const budget = new RetryBudget({ ratio: 0.2, minRetries: 2, now: () => 0 });
    expect(budget.tryAcquire()).toBe(true);
    expect(budget.tryAcquire()).toBe(true);
    expect(budget.tryAcquire()).toBe(false); // no traffic, minimum spent
    for (let i = 0; i < 10; i += 1) budget.recordRequest();
    expect(budget.tryAcquire()).toBe(true); // 2 + 0.2 * 10 = 4 allowed
    expect(budget.tryAcquire()).toBe(true);
    expect(budget.tryAcquire()).toBe(false);
    expect(budget.snapshot()).toEqual({ requests: 10, retries: 4 });
  });

  it("forgets counts that fall out of the window", () => {
    let t = 0;
    const budget = new RetryBudget({ ratio: 0, minRetries: 1, windowMs: 2_000, now: () => t });
    expect(budget.tryAcquire()).toBe(true);
    expect(budget.tryAcquire()).toBe(false);
    t = 1_500;
    expect(budget.tryAcquire()).toBe(false); // still inside the window
    t = 3_000;
    expect(budget.tryAcquire()).toBe(true); // the old second has been pruned
  });

  it("ratio 0 with minRetries 0 means never retry", () => {
    const budget = new RetryBudget({ ratio: 0, minRetries: 0 });
    budget.recordRequest();
    expect(budget.tryAcquire()).toBe(false);
  });
});
