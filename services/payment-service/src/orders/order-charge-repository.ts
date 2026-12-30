import type { Writer } from "../events/outbox.js";
import type { OrderCharge } from "../generated/prisma/client.js";

export type OrderChargeRecord = OrderCharge;

export interface NewOrderCharge {
  orderId: string;
  customerId: string;
  restaurantId: string;
  amountMinor: number;
  currency: string;
}

/**
 * The projection of orders this service keeps for itself (6.3). Written only
 * by the order-event consumer, read by pay(). Every write is idempotent,
 * because events arrive at least once: the upsert ignores a repeat, and a
 * status write just writes the status again.
 */
export class OrderChargeRepository {
  constructor(private readonly db: Writer) {}

  /** The same projection over a transaction someone else opened (6.6: the inbox's). */
  bind(tx: Writer): OrderChargeRepository {
    return new OrderChargeRepository(tx);
  }

  find(orderId: string): Promise<OrderChargeRecord | null> {
    return this.db.orderCharge.findUnique({ where: { orderId } });
  }

  /** order.created: the row is born CREATED. A repeat changes nothing, not even the status a later event set. */
  async recordCreated(input: NewOrderCharge): Promise<void> {
    await this.db.orderCharge.upsert({
      where: { orderId: input.orderId },
      create: { ...input, status: "CREATED" },
      update: {},
    });
  }

  /** Any later order event: the status as last heard. Returns false when no row exists (its order.created never arrived). */
  async setStatus(orderId: string, status: string): Promise<boolean> {
    const { count } = await this.db.orderCharge.updateMany({ where: { orderId }, data: { status } });
    return count > 0;
  }
}
