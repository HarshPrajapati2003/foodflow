import type { CallContext, InternalClient } from "@foodflow/common";

/** order-service's charging view of an order (GET /internal/orders/:id). */
export interface OrderView {
  id: string;
  customerId: string;
  restaurantId: string;
  status: string;
  currency: string;
  totalMinor: number;
  paymentId: string | null;
  version: number;
}

/** What we tell the order: a payment is in flight, or how it ended. */
export type PaymentReport = "PENDING" | "SUCCEEDED" | "FAILED";

/**
 * The one upstream. Reads are plain GETs. The report is a POST that
 * order-service makes idempotent BY STATE, so it may be retried after a
 * timeout: that is why the InternalClient gets an idempotency key for it.
 * A 4xx from the report surfaces as UpstreamRejectedError (the order said
 * no); a dead order-service as ServiceUnavailableError (nobody said anything).
 */
export interface OrderClient {
  find(orderId: string, ctx: CallContext): Promise<OrderView | null>;
  report(orderId: string, paymentId: string, status: PaymentReport, ctx: CallContext): Promise<OrderView>;
}

export class HttpOrderClient implements OrderClient {
  constructor(private readonly client: InternalClient) {}

  async find(orderId: string, ctx: CallContext): Promise<OrderView | null> {
    const body = await this.client.get<{ data: { order: OrderView } }>(`/internal/orders/${encodeURIComponent(orderId)}`, ctx);
    return body?.data.order ?? null;
  }

  async report(orderId: string, paymentId: string, status: PaymentReport, ctx: CallContext): Promise<OrderView> {
    const body = await this.client.post<{ data: { order: OrderView } }>(
      `/internal/orders/${encodeURIComponent(orderId)}/payment`,
      { paymentId, status },
      { ...ctx, idempotencyKey: `${paymentId}:${status}` },
    );
    if (!body) throw new Error("order-service answered the payment report without a body");
    return body.data.order;
  }
}
