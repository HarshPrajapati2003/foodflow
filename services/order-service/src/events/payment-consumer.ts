import type { FoodFlowEvent } from "@foodflow/event-contracts";
import type { ConsumeContext, EventHandler } from "@foodflow/kafka";
import type { Logger } from "@foodflow/logger";
import type { OrderService } from "../orders/order-service.js";

export interface PaymentEventDeps {
  service: OrderService;
  logger: Logger;
}

/**
 * What order-service does with foodflow.payments (6.3): the three reports
 * that used to arrive on POST /internal/orders/:id/payment, plus the refund
 * outcome that used to be the answer to a refund call. The service methods
 * are idempotent by state and absorb contract-level conflicts; what still
 * throws here is infrastructure (database, broker), and a throw means
 * "deliver it again".
 */
export async function applyPaymentEvent(event: FoodFlowEvent, deps: PaymentEventDeps, ctx?: Pick<ConsumeContext, "partition" | "offset">): Promise<void> {
  const log = deps.logger.child({ eventId: event.id, type: event.type, orderId: event.key, correlationId: event.correlationId, ...ctx });
  const call = { requestId: event.correlationId ?? `event:${event.id}` };
  switch (event.type) {
    case "payment.initiated":
      await deps.service.recordPayment(event.data.orderId, { paymentId: event.data.paymentId, status: "PENDING" }, call);
      break;
    case "payment.succeeded":
      await deps.service.recordPayment(event.data.orderId, { paymentId: event.data.paymentId, status: "SUCCEEDED" }, call);
      break;
    case "payment.failed":
      await deps.service.recordPayment(event.data.orderId, { paymentId: event.data.paymentId, status: "FAILED", failureCode: event.data.failureCode }, call);
      break;
    case "payment.refunded":
      await deps.service.recordRefund(
        event.data.orderId,
        { paymentId: event.data.paymentId, amountMinor: event.data.amountMinor, currency: event.data.currency, refundRef: event.data.refundRef },
        call,
      );
      break;
    default:
      log.debug("event type not handled by order-service");
      return;
  }
  log.debug("payment event applied");
}

export function paymentEventHandler(deps: PaymentEventDeps): EventHandler {
  return (event, ctx) => applyPaymentEvent(event, deps, { partition: ctx.partition, offset: ctx.offset });
}
