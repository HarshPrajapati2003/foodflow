import { AppError, type CallContext, ConflictError, NotFoundError, ServiceUnavailableError } from "@foodflow/common";
import { createEvent, type FoodFlowEvent } from "@foodflow/event-contracts";
import type { EventPublisher } from "@foodflow/kafka";
import type { Logger } from "@foodflow/logger";
import type { OrderChargeRepository } from "../orders/order-charge-repository.js";
import { type PaymentProvider, PspUnavailableError } from "../psp/provider.js";
import type { PaymentRecord, PaymentRepository, Viewer } from "./payment-repository.js";
import type { PayInput } from "./schemas.js";

export interface PaymentServiceDeps {
  payments: PaymentRepository;
  charges: OrderChargeRepository;
  psp: PaymentProvider;
  events: EventPublisher;
  logger: Logger;
}

const SOURCE = "payment-service";
const PAYABLE: ReadonlySet<string> = new Set(["CREATED", "PAYMENT_PENDING"]);
/** What a settled payment says about its order, for the 409 a second attempt gets. */
const ORDER_STATUS_OF: Record<Exclude<PaymentRecord["status"], "INITIATED">, string> = { SUCCEEDED: "PAID", FAILED: "PAYMENT_FAILED", REFUNDED: "REFUNDED" };

/**
 * Paying for an order, as a sequence that can be RESUMED from any step:
 *
 *   1. read the order from OUR projection (amount, owner, status)  - no side effect, no network
 *   2. find-or-create the payment row                              - unique order_id
 *   3. publish payment.initiated                                   - order-service attaches our id
 *   4. charge the PSP with our payment id as its key               - idempotent at the PSP
 *   5. record the answer                                           - compare-and-set
 *   6. publish payment.succeeded / payment.failed, mark published  - order-service moves to PAID / PAYMENT_FAILED
 *
 * 6.3 changed steps 1, 3 and 6 from HTTP calls into a projection and events.
 * What that bought: this request no longer waits on order-service or fails
 * when it is down; what it costs: the order learns the outcome a few
 * milliseconds after the customer does, and an order placed a moment ago may
 * not be in the projection yet (409 ORDER_NOT_READY, retry). A crash, timeout
 * or 503 anywhere still leaves the row saying how far we got, and the next
 * attempt continues from there.
 */
export class PaymentService {
  private readonly payments: PaymentRepository;
  private readonly charges: OrderChargeRepository;
  private readonly psp: PaymentProvider;
  private readonly events: EventPublisher;
  private readonly logger: Logger;

  constructor(deps: PaymentServiceDeps) {
    this.payments = deps.payments;
    this.charges = deps.charges;
    this.psp = deps.psp;
    this.events = deps.events;
    this.logger = deps.logger;
  }

  async pay(customer: Viewer, input: PayInput, ctx: CallContext): Promise<PaymentRecord> {
    const order = await this.charges.find(input.orderId);
    if (!order) {
      // Not known YET, or never: the projection cannot tell. A client that just
      // placed the order retries in a moment; one with a wrong id learns it then.
      throw new ConflictError("ORDER_NOT_READY", "This order is not known to payments yet; if you just placed it, retry in a moment", { orderId: input.orderId });
    }
    if (order.customerId !== customer.id) throw new NotFoundError("Order", input.orderId);

    // The payment row outranks the projection: a settled payment is the truth
    // about this order's money even if order.paid has not been heard yet.
    const existing = await this.payments.findByOrder(order.orderId);
    if (existing && existing.status !== "INITIATED" && existing.orderNotifiedAt !== null) {
      throw this.notPayable(order.orderId, ORDER_STATUS_OF[existing.status], existing.id);
    }
    if (!PAYABLE.has(order.status)) throw this.notPayable(order.orderId, order.status);

    let payment =
      existing ??
      (await this.payments.findOrCreate({
        orderId: order.orderId,
        customerId: customer.id,
        amountMinor: order.amountMinor,
        currency: order.currency,
        paymentMethod: input.paymentMethod,
        provider: this.psp.name,
      }));

    if (payment.status === "INITIATED") {
      if (payment.paymentMethod !== input.paymentMethod) {
        // An earlier attempt may already have charged the first method; switching now could pay twice.
        throw new ConflictError("PAYMENT_IN_PROGRESS", "A payment for this order is already in progress with another payment method; retry with that one", {
          paymentId: payment.id,
          paymentMethod: payment.paymentMethod,
        });
      }
      await this.publish(createEvent("payment.initiated", { source: SOURCE, correlationId: ctx.requestId, data: this.ref(payment) }), ctx);
      const result = await this.charge(payment, ctx);
      payment = await this.payments.settle(payment.id, payment.version, result);
      this.logger.info(
        { paymentId: payment.id, orderId: order.orderId, status: payment.status, providerRef: payment.providerRef, failureCode: payment.failureCode, requestId: ctx.requestId },
        "payment settled",
      );
    }

    if (payment.orderNotifiedAt === null) payment = await this.publishOutcome(payment, ctx);

    if (payment.status === "FAILED") {
      // The PSP answered "no". An answer: 402, stored under the client's key and replayed. The order becomes PAYMENT_FAILED (terminal); the customer orders again.
      throw new AppError(402, "PAYMENT_DECLINED", `Payment declined: ${payment.failureMessage ?? payment.failureCode ?? "unknown reason"}`, {
        paymentId: payment.id,
        orderId: order.orderId,
        reason: payment.failureCode,
      });
    }
    return payment;
  }

  /**
   * The saga's compensation (5.6, reached by event since 6.3): give the money
   * back. Idempotent BY STATE, because order-service publishes the request
   * again until it hears the outcome:
   *   SUCCEEDED  refund at the PSP (key refund:<id>, so twice is once), then REFUNDED
   *   REFUNDED   the same answer again, no PSP call
   *   FAILED     nothing was taken: the payment, unchanged, is the answer
   *   INITIATED  the PSP's answer is not in yet: 409, ask again later
   * A refund is a FORWARD action with its own ledger line, not a rollback:
   * the charge stays recorded, the refund is recorded next to it.
   */
  async refund(id: string, ctx: CallContext): Promise<PaymentRecord> {
    const payment = await this.payments.findById(id);
    if (!payment) throw new NotFoundError("Payment", id);
    if (payment.status === "REFUNDED" || payment.status === "FAILED") return payment;
    if (payment.status === "INITIATED") {
      throw new ConflictError("PAYMENT_UNSETTLED", "The provider has not answered for this payment yet; nothing to refund until it does", { paymentId: id });
    }
    let result;
    try {
      result = await this.psp.refund({ idempotencyKey: `refund:${payment.id}`, providerRef: payment.providerRef ?? "", amountMinor: payment.amountMinor, currency: payment.currency }, ctx);
    } catch (err) {
      if (!(err instanceof PspUnavailableError)) throw err;
      this.logger.warn({ err, paymentId: id, requestId: ctx.requestId }, "psp did not answer the refund; still SUCCEEDED, asked again later");
      throw new AppError(503, "PSP_UNAVAILABLE", "The payment provider did not answer the refund; retry in a moment", { paymentId: id });
    }
    const refunded = await this.payments.markRefunded(payment.id, payment.version, result);
    this.logger.info({ paymentId: id, orderId: payment.orderId, amountMinor: payment.amountMinor, refundRef: refunded.refundRef, requestId: ctx.requestId }, "payment refunded");
    return refunded;
  }

  /**
   * The reaction to order.rejected / order.cancelled with a payment attached
   * (6.3): refund by state, then tell the world where the money stands, so
   * order-service can close REFUND_PENDING. An unknown payment id is
   * order-service's data error, logged and dropped (a retry cannot fix it);
   * an unsettled one is skipped (order-service asks again when its sweep
   * runs, by which time the PSP has usually answered).
   */
  async settleRefund(paymentId: string, ctx: CallContext): Promise<PaymentRecord | null> {
    const payment = await this.payments.findById(paymentId);
    if (!payment) {
      this.logger.error({ paymentId, requestId: ctx.requestId }, "refund requested for a payment that does not exist");
      return null;
    }
    if (payment.status === "INITIATED") {
      this.logger.info({ paymentId, orderId: payment.orderId, requestId: ctx.requestId }, "refund requested but the charge is unsettled; order-service asks again");
      return payment;
    }
    const settled = await this.refund(paymentId, ctx);
    await this.publish(this.outcomeEvent(settled, ctx), ctx);
    return settled;
  }

  /**
   * The outcome sweep (6.3): every settled payment whose outcome was never
   * published (the broker was down after the charge, or the process died
   * between step 5 and step 6) gets it published now. This is a poor man's
   * outbox: it works because the row remembers "not yet told", and 6.5
   * generalises it for every event. Returns how many were published.
   */
  async publishUnpublishedOutcomes(olderThan: Date, limit = 100): Promise<number> {
    const rows = await this.payments.findSettledUnpublished(olderThan, limit);
    let published = 0;
    for (const row of rows) {
      try {
        await this.publishOutcome(row, { requestId: `outcome-sweep:${row.id}` });
        published += 1;
      } catch (err) {
        this.logger.warn({ err, paymentId: row.id, orderId: row.orderId, since: row.updatedAt }, "outcome sweep: still cannot publish, retried next round");
      }
    }
    return published;
  }

  async get(id: string, viewer: Viewer): Promise<PaymentRecord> {
    const payment = await this.payments.findForViewer(id, viewer);
    if (!payment) throw new NotFoundError("Payment", id);
    return payment;
  }

  async listByOrder(orderId: string, viewer: Viewer): Promise<PaymentRecord[]> {
    const payment = await this.payments.findByOrderForViewer(orderId, viewer);
    return payment ? [payment] : [];
  }

  private notPayable(orderId: string, status: string, paymentId?: string): ConflictError {
    return new ConflictError("ORDER_NOT_PAYABLE", `An order in state ${status} cannot be paid`, { orderId, status, ...(paymentId ? { paymentId } : {}) });
  }

  private async charge(payment: PaymentRecord, ctx: CallContext) {
    try {
      return await this.psp.charge({ idempotencyKey: payment.id, amountMinor: payment.amountMinor, currency: payment.currency, paymentMethod: payment.paymentMethod }, ctx);
    } catch (err) {
      if (!(err instanceof PspUnavailableError)) throw err;
      // Not an answer: the row stays INITIATED, the client's key is released (5xx), and the retry resumes at step 4 with the SAME PSP key.
      this.logger.warn({ err, paymentId: payment.id, orderId: payment.orderId, requestId: ctx.requestId }, "psp did not answer; payment left INITIATED for a retry to resume");
      throw new AppError(503, "PSP_UNAVAILABLE", "The payment provider did not answer. Nothing can be charged twice: retry in a moment and this same payment resumes", {
        paymentId: payment.id,
      });
    }
  }

  /** Step 6: the outcome goes out, then the row records that it did. Publish first: a row marked before the event exists would hide a lost event forever. */
  private async publishOutcome(payment: PaymentRecord, ctx: CallContext): Promise<PaymentRecord> {
    await this.publish(this.outcomeEvent(payment, ctx), ctx);
    return this.payments.markOrderNotified(payment.id);
  }

  private outcomeEvent(payment: PaymentRecord, ctx: CallContext): FoodFlowEvent {
    const base = { source: SOURCE, correlationId: ctx.requestId };
    switch (payment.status) {
      case "SUCCEEDED":
        return createEvent("payment.succeeded", { ...base, data: { ...this.ref(payment), providerRef: payment.providerRef ?? "" } });
      case "FAILED":
        return createEvent("payment.failed", {
          ...base,
          data: { ...this.ref(payment), failureCode: payment.failureCode ?? "unknown", ...(payment.failureMessage ? { failureMessage: payment.failureMessage } : {}) },
        });
      case "REFUNDED":
        return createEvent("payment.refunded", { ...base, data: { ...this.ref(payment), providerRef: payment.providerRef ?? "", refundRef: payment.refundRef ?? "" } });
      case "INITIATED":
        throw new Error(`payment ${payment.id} has no outcome to publish`);
    }
  }

  private ref(payment: PaymentRecord) {
    return { paymentId: payment.id, orderId: payment.orderId, customerId: payment.customerId, amountMinor: payment.amountMinor, currency: payment.currency, provider: payment.provider };
  }

  /** A publish that fails is a 503 to a waiting client and a retry for a sweep: the row already says what still has to go out. */
  private async publish(event: FoodFlowEvent, ctx: CallContext): Promise<void> {
    try {
      await this.events.publish(event);
    } catch (err) {
      this.logger.warn({ err, eventId: event.id, type: event.type, orderId: event.key, requestId: ctx.requestId }, "could not publish; the row remembers what is owed");
      throw new ServiceUnavailableError("kafka");
    }
  }
}
