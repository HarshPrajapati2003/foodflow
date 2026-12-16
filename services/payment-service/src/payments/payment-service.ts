import {
  AppError,
  type CallContext,
  ConflictError,
  NotFoundError,
  UpstreamRejectedError,
} from "@foodflow/common";
import type { Logger } from "@foodflow/logger";
import type {
  OrderClient,
  PaymentReport,
} from "../dependencies/order-client.js";
import { type PaymentProvider, PspUnavailableError } from "../psp/provider.js";
import type {
  PaymentRecord,
  PaymentRepository,
  Viewer,
} from "./payment-repository.js";
import type { PayInput } from "./schemas.js";

/**
 * Paying for an order, as a sequence that can be RESUMED from any step:
 *
 *   1. read the order (amount, currency, owner, state)      - no side effect
 *   2. find-or-create the payment row                        - unique order_id
 *   3. tell the order: PAYMENT_PENDING, with our payment id  - idempotent by state
 *   4. charge the PSP with our payment id as its key         - idempotent at the PSP
 *   5. record the answer                                     - compare-and-set
 *   6. tell the order: PAID or PAYMENT_FAILED                - idempotent by state
 *
 * A crash, timeout or 503 anywhere leaves the row saying how far we got, and
 * the next attempt (the client's retry, or a later reconciliation) continues
 * from there instead of starting over. Step 3 happens BEFORE step 4 on
 * purpose: if we die between them, the order already names the payment that
 * may have taken its money, so nobody starts a second one.
 *
 * This is a synchronous saga across two services and a PSP, and it has the
 * pain the roadmap promised: when step 6 fails because the customer cancelled
 * during step 4, the money is taken and the order is cancelled. Nothing here
 * can undo that; a refund (5.6) can.
 */
export class PaymentService {
  constructor(
    private readonly payments: PaymentRepository,
    private readonly orders: OrderClient,
    private readonly psp: PaymentProvider,
    private readonly logger: Logger,
  ) {}

  async pay(
    customer: Viewer,
    input: PayInput,
    ctx: CallContext,
  ): Promise<PaymentRecord> {
    const order = await this.orders.find(input.orderId, ctx);
    if (!order || order.customerId !== customer.id)
      throw new NotFoundError("Order", input.orderId);
    if (order.status !== "CREATED" && order.status !== "PAYMENT_PENDING") {
      throw new ConflictError(
        "ORDER_NOT_PAYABLE",
        `An order in state ${order.status} cannot be paid`,
        { orderId: order.id, status: order.status },
      );
    }

    let payment = await this.payments.findOrCreate({
      orderId: order.id,
      customerId: customer.id,
      amountMinor: order.totalMinor,
      currency: order.currency,
      paymentMethod: input.paymentMethod,
      provider: this.psp.name,
    });

    if (payment.status === "INITIATED") {
      if (payment.paymentMethod !== input.paymentMethod) {
        // An earlier attempt may already have charged the first method; switching now could pay twice.
        throw new ConflictError(
          "PAYMENT_IN_PROGRESS",
          "A payment for this order is already in progress with another payment method; retry with that one",
          {
            paymentId: payment.id,
            paymentMethod: payment.paymentMethod,
          },
        );
      }
      await this.tellOrder(order.id, payment, "PENDING", ctx);
      const result = await this.charge(payment, ctx);
      payment = await this.payments.settle(payment.id, payment.version, result);
      this.logger.info(
        {
          paymentId: payment.id,
          orderId: order.id,
          status: payment.status,
          providerRef: payment.providerRef,
          failureCode: payment.failureCode,
          requestId: ctx.requestId,
        },
        "payment settled",
      );
    }

    if (payment.orderNotifiedAt === null) {
      await this.tellOrder(
        order.id,
        payment,
        payment.status === "SUCCEEDED" ? "SUCCEEDED" : "FAILED",
        ctx,
      );
      payment = await this.payments.markOrderNotified(payment.id);
    }

    if (payment.status === "FAILED") {
      // The PSP answered "no". An answer: 402, stored under the client's key and replayed. The order is PAYMENT_FAILED (terminal); the customer orders again.
      throw new AppError(
        402,
        "PAYMENT_DECLINED",
        `Payment declined: ${payment.failureMessage ?? payment.failureCode ?? "unknown reason"}`,
        {
          paymentId: payment.id,
          orderId: order.id,
          reason: payment.failureCode,
        },
      );
    }
    return payment;
  }

  /**
   * The saga's compensation (5.6): give the money back. Idempotent BY STATE,
   * because order-service will ask again after any timeout:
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
      this.logger.warn({ err, paymentId: id, requestId: ctx.requestId }, "psp did not answer the refund; still SUCCEEDED, the caller retries");
      throw new AppError(503, "PSP_UNAVAILABLE", "The payment provider did not answer the refund; retry in a moment", { paymentId: id });
    }
    const refunded = await this.payments.markRefunded(payment.id, payment.version, result);
    this.logger.info({ paymentId: id, orderId: payment.orderId, amountMinor: payment.amountMinor, refundRef: refunded.refundRef, requestId: ctx.requestId }, "payment refunded");
    return refunded;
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

  private async charge(payment: PaymentRecord, ctx: CallContext) {
    try {
      return await this.psp.charge(
        {
          idempotencyKey: payment.id,
          amountMinor: payment.amountMinor,
          currency: payment.currency,
          paymentMethod: payment.paymentMethod,
        },
        ctx,
      );
    } catch (err) {
      if (!(err instanceof PspUnavailableError)) throw err;
      // Not an answer: the row stays INITIATED, the client's key is released (5xx), and the retry resumes at step 4 with the SAME PSP key.
      this.logger.warn(
        {
          err,
          paymentId: payment.id,
          orderId: payment.orderId,
          requestId: ctx.requestId,
        },
        "psp did not answer; payment left INITIATED for a retry to resume",
      );
      throw new AppError(
        503,
        "PSP_UNAVAILABLE",
        "The payment provider did not answer. Nothing can be charged twice: retry in a moment and this same payment resumes",
        { paymentId: payment.id },
      );
    }
  }

  private async tellOrder(
    orderId: string,
    payment: PaymentRecord,
    report: PaymentReport,
    ctx: CallContext,
  ): Promise<void> {
    try {
      await this.orders.report(orderId, payment.id, report, ctx);
    } catch (err) {
      if (!(err instanceof UpstreamRejectedError)) throw err; // order-service is down: 503 to the client, the row remembers where we are
      if (err.status === 404) throw new NotFoundError("Order", orderId);
      const upstream = err.upstream;
      if (report === "SUCCEEDED") {
        // Money taken, order refused it (it was cancelled while the PSP was charging). The row stays
        // un-acknowledged (orderNotifiedAt NULL) so a refund job (5.6) can find it. Loud, on purpose.
        this.logger.error(
          {
            orderId,
            paymentId: payment.id,
            amountMinor: payment.amountMinor,
            currency: payment.currency,
            upstream,
            requestId: ctx.requestId,
          },
          "payment succeeded but the order refused it: REFUND REQUIRED",
        );
      }
      throw new ConflictError(
        "ORDER_NOT_PAYABLE",
        `The order refused this payment: ${upstream?.message ?? err.message}`,
        {
          orderId,
          paymentId: payment.id,
          paymentStatus: payment.status,
          ...(upstream
            ? {
                upstream: upstream.code,
                ...(upstream.details !== undefined
                  ? { orderDetails: upstream.details }
                  : {}),
              }
            : {}),
        },
      );
    }
  }
}
