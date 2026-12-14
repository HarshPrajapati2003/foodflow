import type { InternalClient } from "@foodflow/common";

/** What the cart snapshots about an item at the moment it is added. */
export interface ItemSummary {
  id: string;
  restaurantId: string;
  name: string;
  priceMinor: number;
  currency: string;
  isAvailable: boolean;
}

export interface ItemLookup {
  /** null = no such item. Throws ServiceUnavailableError when the answer cannot be obtained. */
  find(itemId: string, ctx: { requestId: string }): Promise<ItemSummary | null>;
}

/**
 * Thin adapter over @foodflow/common's InternalClient: path and body shape
 * only. Timeout, retries, retry budget and circuit breaker are the client's.
 */
export class HttpItemLookup implements ItemLookup {
  constructor(private readonly client: InternalClient) {}

  async find(itemId: string, ctx: { requestId: string }): Promise<ItemSummary | null> {
    const body = await this.client.get<{ data: { item: ItemSummary } }>(`/internal/items/${encodeURIComponent(itemId)}`, ctx);
    return body?.data.item ?? null;
  }
}
