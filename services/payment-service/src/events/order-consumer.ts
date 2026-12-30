import type { EventOf, FoodFlowEvent } from "@foodflow/event-contracts";
import type { ConsumeContext, EventHandler } from "@foodflow/kafka";
import type { Logger } from "@foodflow/logger";
import type { OrderChargeRepository } from "../orders/order-charge-repository.js";
import type { PaymentService } from "../payments/payment-service.js";
import type { PrismaInbox } from "./inbox.js";

export interface OrderEventDeps {
  charges: OrderChargeRepository;
  service: PaymentService;
  inbox: PrismaInbox;
  logger: Logger;
}

/** The order status each order event announces, as this service records it. */
const STATUS_OF: Partial<Record<FoodFlowEvent["type"], string>> = {
  "order.paid": "PAID",
  "order.payment_failed": "PAYMENT_FAILED",
  "order.accepted": "ACCEPTED",
  "order.rejected": "REJECTED",
  "order.cancelled": "CANCELLED",
  "order.refunded": "REFUNDED",
};

/**
 * What payment-service does with foodflow.orders (6.3). Two jobs:
 *
 *   1. keep the projection: order.created makes the row pay() reads; every
 *      later event updates its status, so a cancelled order cannot be paid.
 *   2. react: an order that will not be fulfilled after money was attached
 *      (order.rejected / order.cancelled with a paymentId) gets its refund,
 *      and the outcome goes back out as a payment event.
 *
 * Every branch is idempotent by state, because every event may arrive twice.
 * The handler THROWS only for infrastructure (database, PSP silent, broker
 * down), so the message is redelivered; a contract-level "no" (unknown
 * payment) is logged and skipped, because retrying it cannot change it.
 *
 * Since 6.6 the whole reaction runs inside the inbox's transaction: the
 * event id, the projection write and the refund's row commit together, so
 * a redelivery with the same id is skipped before any of it runs. A throw
 * rolls the id back too, and the redelivery starts clean.
 */
export async function applyOrderEvent(event: FoodFlowEvent, deps: OrderEventDeps, ctx?: Pick<ConsumeContext, "partition" | "offset">): Promise<void> {
  const log = deps.logger.child({ eventId: event.id, type: event.type, orderId: event.key, correlationId: event.correlationId, ...ctx });
  const outcome = await deps.inbox.once(event, async (tx) => {
    const charges = deps.charges.bind(tx);
    const service = deps.service.within(tx);
    switch (event.type) {
      case "order.created": {
        const { orderId, customerId, restaurantId, totalMinor, currency } = event.data;
        await charges.recordCreated({ orderId, customerId, restaurantId, amountMinor: totalMinor, currency });
        log.info({ amountMinor: totalMinor, currency }, "order known to payments");
        return;
      }
      case "order.rejected":
      case "order.cancelled": {
        await status(event, charges, log);
        if (event.data.paymentId === null) return; // nothing was ever attached: nothing to give back
        await service.settleRefund(event.data.paymentId, { requestId: event.correlationId ?? `event:${event.id}` });
        return;
      }
      case "order.paid":
      case "order.payment_failed":
      case "order.accepted":
      case "order.refunded":
        await status(event, charges, log);
        return;
      default:
        log.debug("event type not handled by payment-service");
    }
  });
  if (outcome === "duplicate") log.info("duplicate delivery skipped by the inbox");
}

async function status(event: EventOf<"order.paid" | "order.payment_failed" | "order.accepted" | "order.rejected" | "order.cancelled" | "order.refunded">, charges: OrderChargeRepository, log: Logger) {
  const to = STATUS_OF[event.type]!;
  const known = await charges.setStatus(event.data.orderId, to);
  if (!known) log.warn({ status: to }, "status for an order payments never heard of (its order.created was not published?)");
  else log.debug({ status: to }, "order status recorded");
}

export function orderEventHandler(deps: OrderEventDeps): EventHandler {
  return (event, ctx) => applyOrderEvent(event, deps, { partition: ctx.partition, offset: ctx.offset });
}
