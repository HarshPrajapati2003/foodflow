import { AppError, type CallContext, ConflictError, NotFoundError } from "@foodflow/common";
import { createEvent, type FoodFlowEvent } from "@foodflow/event-contracts";
import type { Logger } from "@foodflow/logger";
import type { Writer } from "../events/outbox.js";
import type { OrderChargeRepository } from "../orders/order-charge-repository.js";
import { type PaymentProvider, PspUnavailableError } from "../psp/provider.js";
import type { PaymentRecord, PaymentRepository, Viewer } from "./payment-repository.js";
import type { PayInput } from "./schemas.js";

export interface PaymentServiceDeps {
  payments: PaymentRepository;
  charges: OrderChargeRepository;
  psp: PaymentProvider;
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
 *   2. find-or-create the payment row  + payment.initiated          - unique order_id; the fact in the same transaction
 *   3. charge the PSP with our payment id as its key                - idempotent at the PSP
 *   4. record the answer  + payment.succeeded / payment.failed     - compare-and-set; the fact in the same transaction
 *
 * 6.3 turned the questions and answers into a projection and events; 6.5
 * moved the events INTO the transactions (the outbox): this request never
 * talks to the broker, never answers 503 for it, and a crash anywhere
 * leaves a row that says how far we got AND outbox rows that say what the
 * world is still owed. The relay publishes them; the next attempt resumes.
 */
export class PaymentService {
  private readonly payments: PaymentRepository;
  private readonly charges: OrderChargeRepository;
  private readonly psp: PaymentProvider;
  private readonly logger: Logger;

  constructor(deps: PaymentServiceDeps) {
    this.payments = deps.payments;
    this.charges = deps.charges;
    this.psp = deps.psp;
    this.logger = deps.logger;
  }

  /**
   * This service over a transaction someone else opened (6.6: the inbox's):
   * a handler's reads and writes all ride it. The PSP is not transactional;
   * its calls stay safe by their own idempotency keys (charge: the payment
   * id; refund: refund:<payment id>).
   */
  within(tx: Writer): PaymentService {
    return new PaymentService({ payments: this.payments.bind(tx), charges: this.charges.bind(tx), psp: this.psp, logger: this.logger });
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
    if (existing && existing.status !== "INITIATED") throw this.notPayable(order.orderId, ORDER_STATUS_OF[existing.status], existing.id);
    if (!PAYABLE.has(order.status)) throw this.notPayable(order.orderId, order.status);

    let payment =
      existing ??
      (await this.payments.findOrCreate(
        { orderId: order.orderId, customerId: customer.id, amountMinor: order.amountMinor, currency: order.currency, paymentMethod: input.paymentMethod, provider: this.psp.name },
        (created) => [createEvent("payment.initiated", { source: SOURCE, correlationId: ctx.requestId, data: this.ref(created) })],
      ));

    if (payment.status === "INITIATED") {
      if (payment.paymentMethod !== input.paymentMethod) {
        // An earlier attempt may already have charged the first method; switching now could pay twice.
        throw new ConflictError("PAYMENT_IN_PROGRESS", "A payment for this order is already in progress with another payment method; retry with that one", {
          paymentId: payment.id,
          paymentMethod: payment.paymentMethod,
        });
      }
      const result = await this.charge(payment, ctx);
      payment = await this.payments.settle(payment.id, payment.version, result, (settled) => [this.outcomeEvent(settled, ctx)]);
      this.logger.info(
        { paymentId: payment.id, orderId: order.orderId, status: payment.status, providerRef: payment.providerRef, failureCode: payment.failureCode, requestId: ctx.requestId },
        "payment settled",
      );
    }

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
   * back. Idempotent BY STATE, because order-service may ask again:
   *   SUCCEEDED  refund at the PSP (key refund:<id>, so twice is once), then REFUNDED + payment.refunded in one transaction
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
    const refunded = await this.payments.markRefunded(payment.id, payment.version, result, (row) => [this.outcomeEvent(row, ctx)]);
    this.logger.info({ paymentId: id, orderId: payment.orderId, amountMinor: payment.amountMinor, refundRef: refunded.refundRef, requestId: ctx.requestId }, "payment refunded");
    return refunded;
  }

  /**
   * The reaction to order.rejected / order.cancelled with a payment attached
   * (6.3): refund by state, then make sure the world is told where the money
   * stands, so order-service can close REFUND_PENDING. A fresh refund tells
   * it inside its own transaction; an already FAILED or REFUNDED payment
   * has its outcome announced again (order-service may have missed it, or
   * is asking because it never got an answer). An unknown payment id is
   * order-service's data error, logged and dropped (a retry cannot fix it);
   * an unsettled one is skipped (order-service asks again when the charge
   * settles: it hears payment.succeeded and re-requests).
   */
  async settleRefund(paymentId: string, ctx: CallContext): Promise<PaymentRecord | null> {
    const payment = await this.payments.findById(paymentId);
    if (!payment) {
      this.logger.error({ paymentId, requestId: ctx.requestId }, "refund requested for a payment that does not exist");
      return null;
    }
    if (payment.status === "INITIATED") {
      this.logger.info({ paymentId, orderId: payment.orderId, requestId: ctx.requestId }, "refund requested but the charge is unsettled; order-service asks again once it settles");
      return payment;
    }
    if (payment.status === "SUCCEEDED") return this.refund(paymentId, ctx);
    await this.payments.announce([this.outcomeEvent(payment, ctx)]);
    return payment;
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
      // Not an answer: the row stays INITIATED, the client's key is released (5xx), and the retry resumes at step 3 with the SAME PSP key.
      this.logger.warn({ err, paymentId: payment.id, orderId: payment.orderId, requestId: ctx.requestId }, "psp did not answer; payment left INITIATED for a retry to resume");
      throw new AppError(503, "PSP_UNAVAILABLE", "The payment provider did not answer. Nothing can be charged twice: retry in a moment and this same payment resumes", {
        paymentId: payment.id,
      });
    }
  }

  /** Where the money stands, as a fact: the event a settled row produces. */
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
}
