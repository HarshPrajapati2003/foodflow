/**
 * A circuit breaker for calls to one dependency.
 *
 * The problem it solves: when a dependency is down, every call to it still
 * costs a full timeout. A service making 200 calls/s with a 2 s timeout keeps
 * 400 sockets, 400 pending promises and 400 waiting users hostage, for nothing,
 * and when the dependency comes back it is greeted by a wall of queued calls
 * (plus retries) that knocks it over again. The breaker turns "wait and fail"
 * into "fail now", and later lets ONE probe through to see whether to resume.
 *
 * Three states, like the electrical part it is named after:
 *   closed    normal; calls flow. Consecutive failures are counted.
 *   open      tripped; every call is rejected immediately for `cooldownMs`.
 *   half-open cooldown over; exactly one probe call is let through. Success
 *             closes the circuit, failure re-opens it for another cooldown.
 *
 * What counts as a failure is the CALLER's decision (timeouts, connection
 * errors and 5xx do; a 404 or a 4xx means the dependency is healthy and
 * answered). The breaker only counts what it is told.
 *
 * "Consecutive failures" is the simplest trip condition. Production libraries
 * (resilience4j, Envoy outlier detection) use a failure RATE over a rolling
 * window so one slow second among a thousand good calls does not trip it;
 * that refinement is a drop-in change here and a Phase 7 exercise.
 */
export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitBreakerOptions {
  /** Consecutive failures that trip the circuit. */
  failureThreshold: number;
  /** How long to reject calls before letting one probe through. */
  cooldownMs: number;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Observability hook: log state changes, export a metric, etc. */
  onStateChange?: (from: CircuitState, to: CircuitState) => void;
}

export interface CircuitSnapshot {
  state: CircuitState;
  consecutiveFailures: number;
  /** Milliseconds until the next probe is allowed; 0 when not open. */
  retryInMs: number;
}

export class CircuitBreaker {
  private state_: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private probeInFlight = false;
  private readonly now: () => number;

  constructor(private readonly opts: CircuitBreakerOptions) {
    if (opts.failureThreshold < 1) throw new RangeError("failureThreshold must be >= 1");
    if (opts.cooldownMs < 0) throw new RangeError("cooldownMs must be >= 0");
    this.now = opts.now ?? Date.now;
  }

  get state(): CircuitState {
    return this.state_;
  }

  /**
   * Ask before every call. true = go ahead. false = fail fast, do not call.
   * In half-open only the first asker gets a yes; the rest wait for its verdict.
   */
  allowRequest(): boolean {
    if (this.state_ === "closed") return true;
    if (this.state_ === "open") {
      if (this.now() - this.openedAt < this.opts.cooldownMs) return false;
      this.transition("half-open");
      this.probeInFlight = true;
      return true;
    }
    // half-open
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    if (this.state_ !== "closed") this.transition("closed");
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    this.probeInFlight = false;
    if (this.state_ === "half-open") {
      this.trip();
      return;
    }
    if (this.state_ === "closed" && this.consecutiveFailures >= this.opts.failureThreshold) this.trip();
  }

  snapshot(): CircuitSnapshot {
    const retryInMs =
      this.state_ === "open" ? Math.max(0, this.opts.cooldownMs - (this.now() - this.openedAt)) : 0;
    return { state: this.state_, consecutiveFailures: this.consecutiveFailures, retryInMs };
  }

  private trip(): void {
    this.openedAt = this.now();
    this.transition("open");
  }

  private transition(to: CircuitState): void {
    const from = this.state_;
    if (from === to) return;
    this.state_ = to;
    this.opts.onStateChange?.(from, to);
  }
}
