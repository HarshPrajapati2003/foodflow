/**
 * A retry budget: retries may be at most a fraction of recent traffic.
 *
 * Why a per-request "max 3 attempts" is not enough: if the dependency is truly
 * down, every request retries, so a 3-attempt policy TRIPLES the load on the
 * thing that is already failing. That is a retry storm, and it is the most
 * common way one slow service takes a whole platform down.
 *
 * A budget (the idea comes from Finagle and gRPC) caps retries GLOBALLY per
 * client: over the last `windowMs`, retries <= minRetries + ratio * requests.
 * With ratio 0.2 and a healthy dependency, the occasional blip is retried
 * (good: retries fix transient faults). With a dead dependency, only one in
 * five calls gets a second try (good: the load amplification is bounded at
 * 1.2x instead of 3x). `minRetries` keeps low-traffic clients from being
 * starved of retries entirely.
 *
 * Implementation: one counter pair per second, kept for the window. Nothing
 * fancy; O(window seconds) memory and work.
 */
export interface RetryBudgetOptions {
  /** Retries allowed as a fraction of requests in the window (0.2 = 20 %). */
  ratio: number;
  /** Retries always allowed per window regardless of traffic. */
  minRetries: number;
  /** Rolling window length. Default 10 s. */
  windowMs?: number;
  now?: () => number;
}

export class RetryBudget {
  private readonly buckets = new Map<number, { requests: number; retries: number }>();
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: RetryBudgetOptions) {
    if (opts.ratio < 0 || opts.ratio > 1) throw new RangeError("ratio must be within 0..1");
    if (opts.minRetries < 0) throw new RangeError("minRetries must be >= 0");
    this.windowMs = opts.windowMs ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  /** Call once per logical request (not per attempt). */
  recordRequest(): void {
    this.bucket().requests += 1;
  }

  /** Try to spend one retry. true = allowed (and counted). false = budget exhausted. */
  tryAcquire(): boolean {
    const { requests, retries } = this.totals();
    if (retries >= this.opts.minRetries + this.opts.ratio * requests) return false;
    this.bucket().retries += 1;
    return true;
  }

  snapshot(): { requests: number; retries: number } {
    return this.totals();
  }

  private bucket(): { requests: number; retries: number } {
    this.prune();
    const key = Math.floor(this.now() / 1_000);
    let b = this.buckets.get(key);
    if (b === undefined) {
      b = { requests: 0, retries: 0 };
      this.buckets.set(key, b);
    }
    return b;
  }

  private totals(): { requests: number; retries: number } {
    this.prune();
    let requests = 0;
    let retries = 0;
    for (const b of this.buckets.values()) {
      requests += b.requests;
      retries += b.retries;
    }
    return { requests, retries };
  }

  private prune(): void {
    const oldest = Math.floor((this.now() - this.windowMs) / 1_000);
    for (const key of this.buckets.keys()) if (key < oldest) this.buckets.delete(key);
  }
}
