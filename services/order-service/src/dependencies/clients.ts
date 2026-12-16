import { type CallContext, type InternalClient, UpstreamRejectedError } from "@foodflow/common";

/**
 * Checkout's four questions, each a small interface so tests use fakes and
 * production uses one InternalClient PER DEPENDENCY. Per dependency matters:
 * a breaker is a statement about one upstream; sharing it would let a dead
 * menu-service open the circuit to a healthy cart-service.
 */

export interface CartLine {
  itemId: string;
  name: string;
  priceMinor: number;
  quantity: number;
}
export interface CartSnapshot {
  restaurantId: string | null;
  currency: string | null;
  lines: CartLine[];
}
export interface CartClient {
  get(userId: string, ctx: CallContext): Promise<CartSnapshot>;
  clear(userId: string, ctx: CallContext): Promise<void>;
}

export interface AddressSnapshot {
  id: string;
  label: string;
  line1: string;
  line2: string | null;
  city: string;
  postalCode: string;
  country: string;
  latitude: number | null;
  longitude: number | null;
}
export interface AddressClient {
  find(userId: string, addressId: string, ctx: CallContext): Promise<AddressSnapshot | null>;
}

export interface RestaurantSummary {
  id: string;
  ownerId: string;
  status: "DRAFT" | "ACTIVE" | "SUSPENDED";
}
export interface RestaurantClient {
  find(id: string, ctx: CallContext): Promise<RestaurantSummary | null>;
}

export interface ItemSummary {
  id: string;
  restaurantId: string;
  name: string;
  priceMinor: number;
  currency: string;
  isAvailable: boolean;
}
export interface ItemClient {
  find(id: string, ctx: CallContext): Promise<ItemSummary | null>;
}

/** What payment-service answers to a refund request (5.6): REFUNDED (money went back) or FAILED (none was ever taken). */
export interface RefundOutcome {
  id: string;
  status: "REFUNDED" | "FAILED";
  refundRef: string | null;
  amountMinor: number;
  currency: string;
}
export interface PaymentClient {
  /**
   * Ask for the money back. `null` means "not settled yet, ask again later"
   * (the PSP has not answered the original charge). Throws when
   * payment-service cannot be reached or answers something unexpected; the
   * caller decides whether to defer (the sweep retries) or fail.
   */
  refund(paymentId: string, ctx: CallContext): Promise<RefundOutcome | null>;
}

export class HttpCartClient implements CartClient {
  constructor(private readonly client: InternalClient) {}
  async get(userId: string, ctx: CallContext): Promise<CartSnapshot> {
    const body = await this.client.get<{ data: { cart: CartSnapshot } }>(`/internal/carts/${encodeURIComponent(userId)}`, ctx);
    // cart-service answers 200 with an empty cart for unknown users; a 404 would be a contract change, treat it as empty.
    return body?.data.cart ?? { restaurantId: null, currency: null, lines: [] };
  }
  async clear(userId: string, ctx: CallContext): Promise<void> {
    await this.client.delete(`/internal/carts/${encodeURIComponent(userId)}`, ctx);
  }
}

export class HttpAddressClient implements AddressClient {
  constructor(private readonly client: InternalClient) {}
  async find(userId: string, addressId: string, ctx: CallContext): Promise<AddressSnapshot | null> {
    const body = await this.client.get<{ data: { address: AddressSnapshot & Record<string, unknown> } }>(
      `/internal/users/${encodeURIComponent(userId)}/addresses/${encodeURIComponent(addressId)}`,
      ctx,
    );
    if (!body) return null;
    const a = body.data.address;
    // Snapshot only what an order needs; never store another service's timestamps or flags.
    return { id: a.id, label: a.label, line1: a.line1, line2: a.line2, city: a.city, postalCode: a.postalCode, country: a.country, latitude: a.latitude, longitude: a.longitude };
  }
}

export class HttpRestaurantClient implements RestaurantClient {
  constructor(private readonly client: InternalClient) {}
  async find(id: string, ctx: CallContext): Promise<RestaurantSummary | null> {
    const body = await this.client.get<{ data: { restaurant: RestaurantSummary } }>(`/internal/restaurants/${encodeURIComponent(id)}`, ctx);
    return body?.data.restaurant ?? null;
  }
}

export class HttpPaymentClient implements PaymentClient {
  constructor(private readonly client: InternalClient) {}
  async refund(paymentId: string, ctx: CallContext): Promise<RefundOutcome | null> {
    try {
      // The key makes the POST retryable: a refund asked twice is one refund, by payment-service's own rule.
      const body = await this.client.post<{ data: { payment: RefundOutcome } }>(
        `/internal/payments/${encodeURIComponent(paymentId)}/refund`,
        {},
        { ...ctx, idempotencyKey: `refund:${paymentId}` },
      );
      if (!body) throw new Error("payment-service answered a refund with no body");
      return body.data.payment;
    } catch (err) {
      // "Not settled yet" is an answer we expect; everything else (404 = our data is wrong, 5xx, timeout) propagates.
      if (err instanceof UpstreamRejectedError && err.status === 409 && err.upstream?.code === "PAYMENT_UNSETTLED") return null;
      throw err;
    }
  }
}

export class HttpItemClient implements ItemClient {
  constructor(private readonly client: InternalClient) {}
  async find(id: string, ctx: CallContext): Promise<ItemSummary | null> {
    const body = await this.client.get<{ data: { item: ItemSummary } }>(`/internal/items/${encodeURIComponent(id)}`, ctx);
    return body?.data.item ?? null;
  }
}
