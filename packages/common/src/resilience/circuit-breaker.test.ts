import { describe, expect, it } from "vitest";
import { CircuitBreaker, type CircuitState } from "./circuit-breaker.js";

function build(threshold = 3, cooldownMs = 1_000) {
  let t = 0;
  const changes: Array<[CircuitState, CircuitState]> = [];
  const breaker = new CircuitBreaker({
    failureThreshold: threshold,
    cooldownMs,
    now: () => t,
    onStateChange: (from, to) => changes.push([from, to]),
  });
  return { breaker, changes, advance: (ms: number) => void (t += ms) };
}

describe("CircuitBreaker", () => {
  it("stays closed below the threshold and a success resets the count", () => {
    const { breaker } = build(3);
    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordSuccess();
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.state).toBe("closed");
    expect(breaker.allowRequest()).toBe(true);
  });

  it("opens at the threshold and rejects every call until the cooldown passes", () => {
    const { breaker, changes, advance } = build(3, 1_000);
    for (let i = 0; i < 3; i += 1) breaker.recordFailure();
    expect(breaker.state).toBe("open");
    expect(changes).toEqual([["closed", "open"]]);
    expect(breaker.allowRequest()).toBe(false);
    advance(999);
    expect(breaker.allowRequest()).toBe(false);
    expect(breaker.snapshot().retryInMs).toBe(1);
  });

  it("after the cooldown lets exactly ONE probe through; success closes it", () => {
    const { breaker, changes, advance } = build(1, 1_000);
    breaker.recordFailure();
    advance(1_000);
    expect(breaker.allowRequest()).toBe(true); // the probe
    expect(breaker.state).toBe("half-open");
    expect(breaker.allowRequest()).toBe(false); // everyone else waits for the verdict
    breaker.recordSuccess();
    expect(breaker.state).toBe("closed");
    expect(breaker.allowRequest()).toBe(true);
    expect(changes).toEqual([
      ["closed", "open"],
      ["open", "half-open"],
      ["half-open", "closed"],
    ]);
  });

  it("a failed probe re-opens the circuit for another full cooldown", () => {
    const { breaker, advance } = build(1, 1_000);
    breaker.recordFailure();
    advance(1_000);
    expect(breaker.allowRequest()).toBe(true);
    breaker.recordFailure();
    expect(breaker.state).toBe("open");
    advance(500);
    expect(breaker.allowRequest()).toBe(false);
    advance(500);
    expect(breaker.allowRequest()).toBe(true);
  });

  it("rejects nonsense configuration", () => {
    expect(() => new CircuitBreaker({ failureThreshold: 0, cooldownMs: 1 })).toThrow(RangeError);
  });
});
