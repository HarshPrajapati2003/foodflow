import type { InternalClient } from "@foodflow/common";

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
 * Thin adapter: knows the path and the body shape of restaurant-service's
 * internal endpoint, nothing else. Timeouts, retries, the retry budget and
 * the circuit breaker live in @foodflow/common's InternalClient (4.5), so
 * every service-to-service call in the platform behaves the same way.
 */
export class HttpRestaurantLookup implements RestaurantLookup {
  constructor(private readonly client: InternalClient) {}

  async find(id: string, ctx: { requestId: string }): Promise<RestaurantSummary | null> {
    const body = await this.client.get<{ data: { restaurant: RestaurantSummary } }>(
      `/internal/restaurants/${encodeURIComponent(id)}`,
      ctx,
    );
    return body?.data.restaurant ?? null;
  }
}
