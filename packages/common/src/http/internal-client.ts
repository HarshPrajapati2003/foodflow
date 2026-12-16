import type { Logger } from "@foodflow/logger";
import { ServiceUnavailableError, UpstreamRejectedError } from "../errors.js";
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
 *      always (both are idempotent, so repeating one cannot create a second
 *      order or charge a card twice) and for POST ONLY when the caller gives
 *      an idempotency key (5.4): the key is sent as Idempotency-Key, and the
 *      callee either dedups on it or is idempotent by state. A POST without a
 *      key gets exactly one attempt: a timeout is "unknown", never "retry".
 *   3. A RETRY BUDGET: retries are capped as a fraction of recent traffic, so a
 *      dead dependency sees at most ~1.2x load instead of 3x (see retry-budget.ts).
 *   4. A CIRCUIT BREAKER: after N consecutive failures the client fails fast
 *      without calling, and sends a single probe after a cooldown.
 *
 * Mapping of outcomes, same as before:
 *   2xx        parsed JSON body (204: null)
 *   404        GET/DELETE: null ("no such thing", a real answer, never retried)
 *   other 4xx  GET/DELETE: ServiceUnavailableError, NOT retried, not a breaker
 *              failure: the dependency is healthy; the contract between us is
 *              broken (a bug, logged at error so it is noticed)
 *   any 4xx    POST: UpstreamRejectedError with the body, NOT retried, not a
 *              breaker failure: for a command, a 404 or 409 is a business
 *              answer the caller must interpret ("no such order", "cannot be
 *              paid"), never a bug by definition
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

type Method = "GET" | "DELETE" | "POST";

interface Call {
  method: Method;
  path: string;
  body?: unknown;
  idempotencyKey?: string;
  /** Whether a failed attempt may be repeated. GET/DELETE: always. POST: only with an idempotency key. */
  retryable: boolean;
}

type Outcome<T> =
  | { kind: "ok"; body: T }
  | { kind: "not-found" }
  | { kind: "client-error"; status: number; body: unknown }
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
    return this.request<T>({ method: "GET", path, retryable: true }, ctx);
  }

  /** DELETE `path`. Idempotent by contract, so retried like a GET. Resolves to the body, or null on 404/204. */
  delete<T = unknown>(path: string, ctx: CallContext): Promise<T | null> {
    return this.request<T>({ method: "DELETE", path, retryable: true }, ctx);
  }

  /**
   * POST `body` (as JSON) to `path`. Resolves to the parsed body (null on 204).
   * Any 4xx rejects with UpstreamRejectedError carrying the callee's answer.
   *
   * Retried ONLY when `ctx.idempotencyKey` is given. Without it a timeout
   * leaves the outcome unknown and a second attempt could do the thing
   * twice; with it the retry is safe by construction, because the key names
   * the attempt: the callee either stores the first outcome under it
   * (Idempotency-Key protocol) or converges on repeat (idempotent by state).
   * Choosing the key is the caller's statement that one of those holds.
   */
  post<T = unknown>(path: string, body: unknown, ctx: CallContext & { idempotencyKey?: string }): Promise<T | null> {
    const call: Call = { method: "POST", path, body, retryable: ctx.idempotencyKey !== undefined };
    if (ctx.idempotencyKey !== undefined) call.idempotencyKey = ctx.idempotencyKey;
    return this.request<T>(call, ctx);
  }

  private async request<T>(call: Call, ctx: CallContext): Promise<T | null> {
    const dep = this.opts.dependency;
    const { method, path } = call;
    const url = new URL(path, this.opts.baseUrl);
    this.budget.recordRequest();

    for (let attempt = 1; ; attempt += 1) {
      if (!this.breaker.allowRequest()) {
        this.logger?.warn({ dependency: dep, requestId: ctx.requestId, attempt }, "circuit open, failing fast");
        throw new ServiceUnavailableError(dep, `${dep} circuit is open`);
      }

      const outcome = await this.attempt<T>(call, url, ctx);

      switch (outcome.kind) {
        case "ok":
          this.breaker.recordSuccess();
          return outcome.body;
        case "not-found":
          this.breaker.recordSuccess();
          return null;
        case "client-error":
          this.breaker.recordSuccess(); // it answered; whatever is wrong, the dependency is up
          if (method === "POST") {
            this.logger?.info({ dependency: dep, requestId: ctx.requestId, status: outcome.status, path }, "dependency rejected a command");
            throw new UpstreamRejectedError(dep, outcome.status, outcome.body);
          }
          this.logger?.error(
            { dependency: dep, requestId: ctx.requestId, status: outcome.status, path },
            "dependency rejected an internal call: contract bug",
          );
          throw new ServiceUnavailableError(dep, `${dep} answered ${outcome.status}`);
        case "failure": {
          this.breaker.recordFailure();
          const canRetry = call.retryable && attempt < this.maxAttempts && this.budget.tryAcquire();
          if (!canRetry) {
            this.logger?.warn(
              { dependency: dep, requestId: ctx.requestId, attempt, reason: outcome.reason, budget: this.budget.snapshot() },
              !call.retryable ? "internal call failed, not retried (POST without idempotency key)" : attempt < this.maxAttempts ? "internal call failed, retry budget exhausted" : "internal call failed, giving up",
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

  private async attempt<T>(call: Call, url: URL, ctx: CallContext): Promise<Outcome<T>> {
    const headers: Record<string, string> = { accept: "application/json", "x-request-id": ctx.requestId, "user-agent": "foodflow-internal-client" };
    if (call.body !== undefined) headers["content-type"] = "application/json";
    if (call.idempotencyKey !== undefined) headers["idempotency-key"] = call.idempotencyKey;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: call.method,
        headers,
        ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      // TimeoutError (our AbortSignal), ECONNREFUSED, ENOTFOUND, socket reset, ...
      return { kind: "failure", reason: err instanceof Error ? err.name : "unknown error" };
    }
    if (res.status === 404 && call.method !== "POST") return { kind: "not-found" };
    if (res.status >= 500) return { kind: "failure", reason: `answered ${res.status}` };
    if (res.status >= 400) return { kind: "client-error", status: res.status, body: await res.json().catch(() => undefined) };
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
