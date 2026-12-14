import { ServiceUnavailableError } from "@foodflow/common";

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

/** Same three rules as menu-service's restaurant lookup: timeout, 5xx/timeouts are 503 not 404, request id forwarded. */
export class HttpItemLookup implements ItemLookup {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  async find(itemId: string, ctx: { requestId: string }): Promise<ItemSummary | null> {
    const url = new URL(`/internal/items/${encodeURIComponent(itemId)}`, this.baseUrl);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { accept: "application/json", "x-request-id": ctx.requestId },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new ServiceUnavailableError("menu-service", `menu-service unreachable: ${(err as Error).name}`);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new ServiceUnavailableError("menu-service", `menu-service answered ${res.status}`);
    const body = (await res.json()) as { data: { item: ItemSummary } };
    return body.data.item;
  }
}
