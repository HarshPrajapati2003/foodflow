import { ServiceUnavailableError } from "@foodflow/common";

export type RestaurantStatus = "DRAFT" | "ACTIVE" | "SUSPENDED";

/** The two facts this service needs about a restaurant, and nothing else. */
export interface RestaurantSummary {
  id: string;
  ownerId: string;
  status: RestaurantStatus;
}

export interface RestaurantLookup {
  /** null = no such restaurant. Throws ServiceUnavailableError when the answer cannot be obtained. */
  find(id: string, ctx: { requestId: string }): Promise<RestaurantSummary | null>;
}

/**
 * The first service-to-service call in the platform. Rules that make it safe:
 *   - a TIMEOUT: a dependency that is slow is treated as down. Without one,
 *     every menu request would hang for as long as restaurant-service does,
 *     and the thread pool, the connection pool and the user all wait with it.
 *   - "I don't know" is not "no": a 5xx or a timeout becomes 503 for OUR
 *     caller, never a 404. A 404 would let a transient outage look like
 *     "this restaurant does not exist" and get cached as such.
 *   - the request id travels along, so one id in the logs tells the story
 *     across both services.
 * Retries and a circuit breaker arrive in Milestone 4.5; this is the minimum.
 */
export class HttpRestaurantLookup implements RestaurantLookup {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  async find(id: string, ctx: { requestId: string }): Promise<RestaurantSummary | null> {
    const url = new URL(`/internal/restaurants/${encodeURIComponent(id)}`, this.baseUrl);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { accept: "application/json", "x-request-id": ctx.requestId },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new ServiceUnavailableError("restaurant-service", `restaurant-service unreachable: ${(err as Error).name}`);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new ServiceUnavailableError("restaurant-service", `restaurant-service answered ${res.status}`);
    const body = (await res.json()) as { data: { restaurant: RestaurantSummary } };
    return body.data.restaurant;
  }
}
