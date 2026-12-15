import { describe, expect, it } from "vitest";
import { InternalClient, type InternalClientOptions } from "./internal-client.js";

/**
 * No sockets here: fetch is scripted. Each entry is what the next call gets:
 * a status (with an optional body), "timeout" (waits on the abort signal),
 * or "refused" (rejects immediately like ECONNREFUSED).
 */
type Step = number | { status: number; body?: unknown; text?: string } | "timeout" | "refused";

function build(script: Step[], overrides: Partial<InternalClientOptions> = {}) {
  const calls: Array<{ url: string; method: string | undefined; headers: Record<string, string> }> = [];
  const delays: number[] = [];
  let t = 0;
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), method: init?.method, headers });
    const step = script.shift();
    if (step === undefined) throw new Error("script exhausted");
    if (step === "refused") return Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { name: "FetchError" }));
    if (step === "timeout") {
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    }
    const s = typeof step === "number" ? { status: step } : step;
    if (s.status === 204) return Promise.resolve(new Response(null, { status: 204 }));
    const text = s.text ?? (s.body === undefined ? "{}" : JSON.stringify(s.body));
    return Promise.resolve(new Response(text, { status: s.status, headers: { "content-type": "application/json" } }));
  };
  const client = new InternalClient({
    dependency: "dep",
    baseUrl: "http://dep:1234",
    timeoutMs: 20,
    backoff: { baseMs: 100, maxMs: 1_000 },
    fetch: fetchImpl,
    sleep: async (ms) => void delays.push(ms),
    random: () => 0.5,
    now: () => t,
    ...overrides,
  });
  return { client, calls, delays, advance: (ms: number) => void (t += ms) };
}

const ctx = { requestId: "req-1" };

describe("InternalClient", () => {
  it("GETs the path under baseUrl, forwards the request id, returns the parsed body", async () => {
    const { client, calls } = build([{ status: 200, body: { data: { thing: 1 } } }]);
    expect(await client.get("/internal/things/1", ctx)).toEqual({ data: { thing: 1 } });
    expect(calls[0]?.url).toBe("http://dep:1234/internal/things/1");
    expect(calls[0]?.headers["x-request-id"]).toBe("req-1");
    expect(calls[0]?.headers["accept"]).toBe("application/json");
  });

  it("404 is null: a real answer, never retried, not a failure", async () => {
    const { client, calls } = build([404]);
    expect(await client.get("/x", ctx)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(client.snapshot().circuit.consecutiveFailures).toBe(0);
  });

  it("retries a 5xx with exponential, jittered backoff and then succeeds", async () => {
    const { client, calls, delays } = build([500, 503, { status: 200, body: { ok: true } }]);
    expect(await client.get("/x", ctx)).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([50, 100]); // random()=0.5 of 100 then of 200
    expect(client.snapshot().circuit.consecutiveFailures).toBe(0); // success reset it
  });

  it("timeouts and connection errors are failures too; gives up after maxAttempts with a 503", async () => {
    const { client, calls } = build(["timeout", "refused", "timeout"]);
    await expect(client.get("/x", ctx)).rejects.toMatchObject({
      statusCode: 503,
      code: "SERVICE_UNAVAILABLE",
      message: "dep TimeoutError after 3 attempt(s)",
    });
    expect(calls).toHaveLength(3);
  });

  it("a 4xx other than 404 is NOT retried and does not count against the breaker", async () => {
    const { client, calls } = build([400]);
    await expect(client.get("/x", ctx)).rejects.toMatchObject({ statusCode: 503, message: "dep answered 400" });
    expect(calls).toHaveLength(1);
    expect(client.snapshot().circuit).toMatchObject({ state: "closed", consecutiveFailures: 0 });
  });

  it("an exhausted retry budget means no second attempt, even with attempts left", async () => {
    const { client, calls } = build([500, 200], { retryBudget: { ratio: 0, minRetries: 0 } });
    await expect(client.get("/x", ctx)).rejects.toMatchObject({ statusCode: 503 });
    expect(calls).toHaveLength(1);
  });

  it("opens the circuit after N consecutive failed calls and then fails fast without calling", async () => {
    const { client, calls, advance } = build(
      [500, 500, 500, 500, { status: 200, body: { back: true } }],
      { maxAttempts: 1, breaker: { failureThreshold: 3, cooldownMs: 5_000 } },
    );
    for (let i = 0; i < 3; i += 1) await expect(client.get("/x", ctx)).rejects.toMatchObject({ statusCode: 503 });
    expect(client.breaker.state).toBe("open");
    expect(calls).toHaveLength(3);

    await expect(client.get("/x", ctx)).rejects.toMatchObject({ message: "dep circuit is open" });
    expect(calls).toHaveLength(3); // no network call was made

    advance(5_000);
    await expect(client.get("/x", ctx)).rejects.toMatchObject({ statusCode: 503 }); // probe: 500 -> re-open
    expect(calls).toHaveLength(4);
    expect(client.breaker.state).toBe("open");

    advance(5_000);
    expect(await client.get("/x", ctx)).toEqual({ back: true }); // probe succeeds
    expect(client.breaker.state).toBe("closed");
  });

  it("a failed half-open probe is not retried: one call, then the circuit is open again", async () => {
    const { client, calls, advance } = build([500, 500, 200], {
      maxAttempts: 3,
      breaker: { failureThreshold: 1, cooldownMs: 1_000 },
    });
    await expect(client.get("/x", ctx)).rejects.toMatchObject({ message: "dep circuit is open" }); // tripped by attempt 1, retry refused
    expect(calls).toHaveLength(1);
    advance(1_000);
    await expect(client.get("/x", ctx)).rejects.toMatchObject({ message: "dep circuit is open" });
    expect(calls).toHaveLength(2);
    expect(client.breaker.state).toBe("open");
  });

  it("DELETE is sent as DELETE, retried like a GET, and a 204 resolves to null", async () => {
    const { client, calls } = build([503, { status: 204, text: "" }]);
    expect(await client.delete("/internal/carts/u1", ctx)).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.method === "DELETE")).toBe(true);
  });

  it("invalid JSON from a 200 is a failure of that attempt", async () => {
    const { client } = build([{ status: 200, text: "<html>" }, { status: 200, body: { ok: 1 } }]);
    expect(await client.get("/x", ctx)).toEqual({ ok: 1 });
  });
});
