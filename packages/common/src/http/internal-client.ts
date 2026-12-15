import type { Logger } from "@foodflow/logger";
import { ServiceUnavailableError } from "../errors.js";
import { CircuitBreaker } from "../resilience/circuit-breaker.js";
import { RetryBudget } from "../resilience/retry-budget.js";

/**
 * The one way a FoodFlow service calls another FoodFlow service over HTTP.
 *
 * Milestones 4.3 and 4.4 each hand-wrote a fetch with a timeout. Two copies
 * of the minimum is already one too many, and the minimum is not enough:
 * a transient blip (one dropped packet, one pod restarting) should be retried,
 * and a dead dependency must not be hammered. So the client owns four rules:
 *
 *   1. A TIMEOUT per attempt. Slow is down. (Unchanged from 4.3.)
 *   2. RETRIES with exponential backoff and full jitter, for GET and DELETE
 *      only: both are idempotent, so repeating one cannot create a second
 *      order or charge a card twice. POST arrives with an idempotency-key
 *      convention (Phase 5.2), never as a blind retry.
 *   3. A RETRY BUDGET: retries are capped as a fraction of recent traffic, so a
 *      dead dependency sees at most ~1.2x load instead of 3x (see retry-budget.ts).
 *   4. A CIRCUIT BREAKER: after N consecutive failures the client fails fast
 *      without calling, and sends a single probe after a cooldown.
 *
 * Mapping of outcomes, same as before:
 *   2xx        parsed JSON body
 *   404        null ("no such thing", a real answer, never retried)
 *   other 4xx  ServiceUnavailableError, NOT retried, not a breaker failure: the
 *              dependency is healthy; the contract between us is broken (a bug,
 *              logged at error so it is noticed)
 *   5xx/timeout/network/bad JSON   failure: counted by the breaker, retried while
 *              budget and attempts allow, then ServiceUnavailableError (503)
 *
 * "I don't know" is still never "no": nothing here can turn an outage into a 404.
 */
export interface InternalClientOptions {
  /** Name used in errors and logs, e.g. "restaurant-service". */
  dependency: string;
  /** Origin of the dependency, e.g. http://restaurant-service:4003. */
  baseUrl: string;
  /** Per-attempt timeout. */
  timeoutMs: number;
  /** Total attempts including the first. Default 3. */
  maxAttempts?: number;
  /** Backoff: delay before attempt n is random(0, min(maxMs, baseMs * 2^(n-1))). Defaults 50 / 1000 ms. */
  backoff?: { baseMs?: number; maxMs?: number };
  /** Breaker tuning. Defaults: 5 consecutive failures, 10 s cooldown. */
  breaker?: { failureThreshold?: number; cooldownMs?: number };
  /** Budget tuning. Defaults: ratio 0.2, minRetries 10 per 10 s window. */
  retryBudget?: { ratio?: number; minRetries?: number; windowMs?: number };
  logger?: Logger;
  /* Seams for tests: */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface CallContext {
  /** Forwarded as x-request-id so one id tells the story across services. */
  requestId: string;
}

type Outcome<T> =
  | { kind: "ok"; body: T }
  | { kind: "not-found" }
  | { kind: "client-error"; status: number }
  | { kind: "failure"; reason: string };

export class InternalClient {
  readonly breaker: CircuitBreaker;
  readonly budget: RetryBudget;
  private readonly maxAttempts: number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly logger: Logger | undefined;

  constructor(private readonly opts: InternalClientOptions) {
    this.maxAttempts = opts.maxAttempts ?? 3;
    if (this.maxAttempts < 1) throw new RangeError("maxAttempts must be >= 1");
    this.baseMs = opts.backoff?.baseMs ?? 50;
    this.maxMs = opts.backoff?.maxMs ?? 1_000;
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = opts.random ?? Math.random;
    this.logger = opts.logger;
    const now = opts.now ?? Date.now;
    this.breaker = new CircuitBreaker({
      failureThreshold: opts.breaker?.failureThreshold ?? 5,
      cooldownMs: opts.breaker?.cooldownMs ?? 10_000,
      now,
      onStateChange: (from, to) => {
        const entry = { dependency: opts.dependency, from, to };
        if (to === "open") this.logger?.error(entry, "circuit opened: failing fast");
        else this.logger?.info(entry, to === "closed" ? "circuit closed: dependency recovered" : "circuit half-open: sending one probe");
      },
    });
    this.budget = new RetryBudget({
      ratio: opts.retryBudget?.ratio ?? 0.2,
      minRetries: opts.retryBudget?.minRetries ?? 10,
      windowMs: opts.retryBudget?.windowMs ?? 10_000,
      now,
    });
  }

  /** For health pages and tests. */
  snapshot(): { dependency: string; circuit: ReturnType<CircuitBreaker["snapshot"]>; budget: ReturnType<RetryBudget["snapshot"]> } {
    return { dependency: this.opts.dependency, circuit: this.breaker.snapshot(), budget: this.budget.snapshot() };
  }

  /** GET `path` (relative to baseUrl). Resolves to the parsed body, or null on 404. */
  get<T>(path: string, ctx: CallContext): Promise<T | null> {
    return this.request<T>("GET", path, ctx);
  }

  /** DELETE `path`. Idempotent by contract, so retried like a GET. Resolves to the body, or null on 404/204. */
  delete<T = unknown>(path: string, ctx: CallContext): Promise<T | null> {
    return this.request<T>("DELETE", path, ctx);
  }

  private async request<T>(method: "GET" | "DELETE", path: string, ctx: CallContext): Promise<T | null> {
    const dep = this.opts.dependency;
    const url = new URL(path, this.opts.baseUrl);
    this.budget.recordRequest();

    for (let attempt = 1; ; attempt += 1) {
      if (!this.breaker.allowRequest()) {
        this.logger?.warn({ dependency: dep, requestId: ctx.requestId, attempt }, "circuit open, failing fast");
        throw new ServiceUnavailableError(dep, `${dep} circuit is open`);
      }

      const outcome = await this.attempt<T>(method, url, ctx);

      switch (outcome.kind) {
        case "ok":
          this.breaker.recordSuccess();
          return outcome.body;
        case "not-found":
          this.breaker.recordSuccess();
          return null;
        case "client-error":
          this.breaker.recordSuccess(); // it answered; the fault is ours
          this.logger?.error(
            { dependency: dep, requestId: ctx.requestId, status: outcome.status, path },
            "dependency rejected an internal call: contract bug",
          );
          throw new ServiceUnavailableError(dep, `${dep} answered ${outcome.status}`);
        case "failure": {
          this.breaker.recordFailure();
          const canRetry = attempt < this.maxAttempts && this.budget.tryAcquire();
          if (!canRetry) {
            this.logger?.warn(
              { dependency: dep, requestId: ctx.requestId, attempt, reason: outcome.reason, budget: this.budget.snapshot() },
              attempt < this.maxAttempts ? "internal call failed, retry budget exhausted" : "internal call failed, giving up",
            );
            throw new ServiceUnavailableError(dep, `${dep} ${outcome.reason} after ${attempt} attempt(s)`);
          }
          const delayMs = this.backoffMs(attempt);
          this.logger?.warn({ dependency: dep, requestId: ctx.requestId, attempt, reason: outcome.reason, delayMs }, "internal call failed, retrying");
          await this.sleep(delayMs);
        }
      }
    }
  }

  private async attempt<T>(method: "GET" | "DELETE", url: URL, ctx: CallContext): Promise<Outcome<T>> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: { accept: "application/json", "x-request-id": ctx.requestId, "user-agent": "foodflow-internal-client" },
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      // TimeoutError (our AbortSignal), ECONNREFUSED, ENOTFOUND, socket reset, ...
      return { kind: "failure", reason: err instanceof Error ? err.name : "unknown error" };
    }
    if (res.status === 404) return { kind: "not-found" };
    if (res.status >= 500) return { kind: "failure", reason: `answered ${res.status}` };
    if (res.status >= 400) return { kind: "client-error", status: res.status };
    if (res.status === 204) return { kind: "not-found" }; // no body: resolves to null, counts as success
    try {
      return { kind: "ok", body: (await res.json()) as T };
    } catch {
      return { kind: "failure", reason: "sent invalid JSON" };
    }
  }

  /** Full jitter: random(0, min(max, base * 2^(attempt-1))). Spreads retries so they do not arrive as a wave. */
  private backoffMs(attempt: number): number {
    const cap = Math.min(this.maxMs, this.baseMs * 2 ** (attempt - 1));
    return Math.floor(this.random() * cap);
  }
}
