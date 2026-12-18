import { AppError, type CallContext, ConflictError, NotFoundError } from "@foodflow/common";
import { createEvent, type EventActor, type EventData, type FoodFlowEvent } from "@foodflow/event-contracts";
import type { EventPublisher } from "@foodflow/kafka";
import type { Logger } from "@foodflow/logger";
import type { AddressClient, CartClient, CartLine, ItemClient, RestaurantClient } from "../dependencies/clients.js";
import type { IdempotentCompletion, OrderRecord, OrderRepository, OrderSummary, Page, Viewer } from "./order-repository.js";
import type { OrderStatus } from "../generated/prisma/client.js";
import type { CancelInput, CreateOrderInput, DecisionInput, ListQuery, QueueQuery } from "./schemas.js";
import type { PaymentStatusInput as PaymentStatusBase } from "./schemas.js";

export type PaymentStatusInput = PaymentStatusBase & { failureCode?: string };
import { canTransition } from "./transitions.js";

export interface OrderDeps {
  /** Checkout's four questions (5.1). */
  cart: CartClient;
  addresses: AddressClient;
  restaurants: RestaurantClient;
  items: ItemClient;
  /** Where order facts go (6.3). Tests pass a recorder; server.ts the Kafka producer. */
  events: EventPublisher;
}
/** @deprecated name kept for readers of 5.1's notes; it is OrderDeps now. */
export type CheckoutDeps = OrderDeps;

const SYSTEM = { id: null, role: "SYSTEM" } as const;
const SOURCE = "order-service";

/**
 * Checkout, step by step. The cart is a HINT (what the customer saw); the
 * menu is the AUTHORITY (what it costs now). Anything that disagrees stops
 * the order with a reason the client can act on, never a silent correction:
 * a customer who added a 249 dal must not be charged 329 because the owner
 * repriced it meanwhile. Order of checks is cheapest-and-most-likely first.
 */
export class OrderService {
  constructor(
    private readonly orders: OrderRepository,
    private readonly deps: OrderDeps,
    private readonly opts: { deliveryFeeMinor: number },
    private readonly logger: Logger,
  ) {}

  async checkout(customer: Viewer, input: CreateOrderInput, ctx: CallContext, completion?: IdempotentCompletion): Promise<OrderRecord> {
    const cart = await this.deps.cart.get(customer.id, ctx);
    if (cart.restaurantId === null || cart.currency === null || cart.lines.length === 0) {
      throw new AppError(422, "CART_EMPTY", "Your cart is empty");
    }

    const address = await this.deps.addresses.find(customer.id, input.addressId, ctx);
    if (!address) throw new AppError(422, "UNKNOWN_ADDRESS", "Choose one of your saved addresses", { addressId: input.addressId });

    const restaurant = await this.deps.restaurants.find(cart.restaurantId, ctx);
    if (!restaurant || restaurant.status !== "ACTIVE") {
      throw new AppError(422, "RESTAURANT_UNAVAILABLE", "This restaurant is not taking orders right now", { restaurantId: cart.restaurantId });
    }

    const lines = await Promise.all(cart.lines.map((line) => this.validateLine(line, cart.restaurantId!, cart.currency!, ctx)));
    const changed = lines.filter((l) => l.priceChanged);
    if (changed.length > 0) {
      throw new ConflictError("PRICE_CHANGED", "Prices changed since you added these items; review your cart", {
        changes: changed.map((l) => ({ itemId: l.itemId, name: l.name, cartPriceMinor: l.cartPriceMinor, currentPriceMinor: l.priceMinor })),
      });
    }

    const subtotalMinor = lines.reduce((n, l) => n + l.lineTotalMinor, 0);
    const order = await this.orders.create({
      customerId: customer.id,
      restaurantId: cart.restaurantId,
      currency: cart.currency,
      subtotalMinor,
      deliveryFeeMinor: this.opts.deliveryFeeMinor,
      totalMinor: subtotalMinor + this.opts.deliveryFeeMinor,
      addressSnapshot: address,
      items: lines.map(({ itemId, name, priceMinor, quantity, lineTotalMinor }) => ({ itemId, name, priceMinor, quantity, lineTotalMinor })),
    }, completion);

    // The order is committed. Clearing the cart is a courtesy, not part of
    // the transaction (it cannot be: different store, different service). If
    // it fails the customer sees a stale cart that expires on its own.
    try {
      await this.deps.cart.clear(customer.id, ctx);
    } catch (err) {
      this.logger.warn({ err, orderId: order.id, customerId: customer.id, requestId: ctx.requestId }, "order placed but cart not cleared");
    }
    // The fact leaves AFTER the commit (6.3): an event about an order that
    // then rolled back would be a lie nobody can take back. The gap this
    // leaves (committed, then the publish fails: the order exists and
    // payment-service never hears of it) is real, logged at error, and is
    // what the outbox in 6.5 closes.
    await this.announce(
      createEvent("order.created", {
        source: SOURCE,
        correlationId: ctx.requestId,
        data: {
          ...this.ref(order),
          currency: order.currency,
          subtotalMinor: order.subtotalMinor,
          deliveryFeeMinor: order.deliveryFeeMinor,
          totalMinor: order.totalMinor,
          items: order.items.map(({ itemId, name, priceMinor, quantity, lineTotalMinor }) => ({ itemId, name, priceMinor, quantity, lineTotalMinor })),
        },
      }),
      ctx,
    );
    return order;
  }

  private async validateLine(line: CartLine, restaurantId: string, currency: string, ctx: CallContext) {
    const item = await this.deps.items.find(line.itemId, ctx);
    if (!item) throw new AppError(422, "ITEM_NOT_FOUND", `${line.name} is no longer on the menu`, { itemId: line.itemId });
    if (item.restaurantId !== restaurantId) throw new AppError(422, "ITEM_RESTAURANT_MISMATCH", `${item.name} belongs to another restaurant`, { itemId: line.itemId });
    if (item.currency !== currency) throw new AppError(422, "CURRENCY_MISMATCH", `${item.name} is priced in ${item.currency}`, { itemId: line.itemId });
    if (!item.isAvailable) throw new AppError(422, "ITEM_UNAVAILABLE", `${item.name} is sold out`, { itemId: line.itemId });
    return {
      itemId: item.id,
      name: item.name,
      priceMinor: item.priceMinor,
      cartPriceMinor: line.priceMinor,
      priceChanged: item.priceMinor !== line.priceMinor,
      quantity: line.quantity,
      lineTotalMinor: item.priceMinor * line.quantity,
    };
  }

  /**
   * Who may read an order: its customer, an admin, or (5.5) the owner of its
   * restaurant. Ownership of a restaurant is restaurant-service's fact, so it
   * is asked, every time: it can change, and a cached answer would be a
   * cached decision (concepts, 5.1). Anything not visible is a 404, never a
   * 403: "there is no such order for you" leaks nothing.
   */
  async get(id: string, viewer: Viewer, ctx: CallContext): Promise<OrderRecord> {
    if (viewer.role !== "RESTAURANT_OWNER") {
      const order = await this.orders.findForViewer(id, viewer);
      if (!order) throw new NotFoundError("Order", id);
      return order;
    }
    const order = await this.orders.findById(id);
    if (!order || !(await this.owns(viewer, order.restaurantId, ctx))) throw new NotFoundError("Order", id);
    return order;
  }

  list(customerId: string, query: ListQuery): Promise<Page<OrderSummary>> {
    return this.orders.listForCustomer(customerId, query);
  }

  /** The owner's queue for one of their restaurants (5.5). A restaurant they do not own does not exist for them. */
  async queue(restaurantId: string, owner: Viewer, query: QueueQuery, ctx: CallContext): Promise<Page<OrderSummary>> {
    if (!(await this.owns(owner, restaurantId, ctx))) throw new NotFoundError("Restaurant", restaurantId);
    return this.orders.listForRestaurant(restaurantId, query);
  }

  private async owns(owner: Viewer, restaurantId: string, ctx: CallContext): Promise<boolean> {
    const restaurant = await this.deps.restaurants.find(restaurantId, ctx);
    return restaurant !== null && restaurant.ownerId === owner.id;
  }

  /**
   * The restaurant's decision (5.5): PAID -> ACCEPTED or REJECTED, by the
   * owner of that restaurant. Same shape as cancel: read, precondition,
   * table, compare-and-set. Rejecting a PAID order means the money must go
   * back: that is the saga's first compensation, and it is 5.6's job; here
   * the order simply records the fact.
   */
  async decide(id: string, owner: Viewer, to: "ACCEPTED" | "REJECTED", input: DecisionInput, ctx: CallContext, ifMatch?: Precondition): Promise<OrderRecord> {
    const order = await this.get(id, owner, ctx);
    if (ifMatch && !ifMatch.accepts(order.version)) {
      throw new AppError(412, "PRECONDITION_FAILED", "The order changed since you last fetched it; fetch it again and retry", { currentVersion: order.version });
    }
    if (!canTransition(order.status, to, owner.role)) {
      throw new ConflictError("INVALID_STATUS_TRANSITION", `An order in state ${order.status} cannot be ${to.toLowerCase()}`, { from: order.status, to });
    }
    const reason = input.reason ?? (to === "ACCEPTED" ? "accepted by restaurant" : "rejected by restaurant");
    const decided = await this.orders.transition(id, { status: order.status, version: order.version }, to, { id: owner.id, role: owner.role }, reason);
    if (to === "ACCEPTED") {
      await this.announce(createEvent("order.accepted", { source: SOURCE, correlationId: ctx.requestId, data: { ...this.ref(decided), actor: owner.role } }), ctx);
      return decided;
    }
    // A rejected PAID order is owed its money back (5.6). The intent is
    // written now and the fact published now; the refund itself happens in
    // payment-service when it hears the fact, and the order moves on to
    // REFUNDED when payment.refunded comes back (6.3). The owner's decision
    // is already committed either way: it never waits on a PSP or a broker.
    return this.compensateQuietly(id, ctx);
  }

  /**
   * The acceptance timeout (5.5). A PAID order the restaurant has not decided
   * on by `cutoff` is rejected by SYSTEM, so the customer is not left waiting
   * on a kitchen that may have closed, and the refund (5.6) can begin. A
   * timeout is how a saga stops waiting for a participant that may never
   * answer. Each row is its own compare-and-set: an owner accepting in the
   * same instant wins or loses cleanly, never both. Returns how many were
   * rejected.
   */
  async rejectUnaccepted(cutoff: Date): Promise<number> {
    const stale = await this.orders.findUnaccepted(cutoff);
    let rejected = 0;
    for (const order of stale) {
      try {
        await this.orders.transition(order.id, { status: "PAID", version: order.version }, "REJECTED", SYSTEM, "not accepted within the acceptance window");
        rejected += 1;
        this.logger.warn({ orderId: order.id, restaurantId: order.restaurantId, paidAt: order.updatedAt }, "order auto-rejected: acceptance window elapsed");
        await this.compensateQuietly(order.id, { requestId: `acceptance-sweep:${order.id}` });
      } catch (err) {
        if (!(err instanceof ConflictError && err.code === "ORDER_MODIFIED")) throw err;
        this.logger.info({ orderId: order.id }, "acceptance sweep skipped an order that just changed");
      }
    }
    return rejected;
  }

  /** For event handlers and sweeps: no ownership filter, they are services, not users. */
  async getInternal(id: string): Promise<OrderRecord> {
    const order = await this.orders.findById(id);
    if (!order) throw new NotFoundError("Order", id);
    return order;
  }

  /**
   * payment-service reports where the money stands (5.4; by event since 6.3,
   * see recordPayment). The actor is SYSTEM: a service reacting to a PSP, not
   * a user. The report is IDEMPOTENT BY STATE: the same report twice yields
   * the same answer and no second write, which is exactly what at-least-once
   * delivery needs.
   *
   *   PENDING    CREATED -> PAYMENT_PENDING, and the payment id is attached
   *   SUCCEEDED  PAYMENT_PENDING -> PAID
   *   FAILED     PAYMENT_PENDING -> PAYMENT_FAILED
   *
   * A report that contradicts the order (PAID but "it failed"; CANCELLED but
   * "it succeeded", the money arrived after the customer cancelled) is a 409
   * the caller must deal with, not a silent no-op: that second case is where
   * a refund is born (5.6). A lost compare-and-set race is re-read and
   * re-decided here, at the layer that can, up to three times.
   */
  async applyPaymentStatus(id: string, input: PaymentStatusInput): Promise<OrderRecord> {
    const { paymentId, status } = input;
    const target = PAYMENT_TARGET[status];
    for (let round = 1; ; round += 1) {
      const order = await this.getInternal(id);
      if (order.paymentId !== null && order.paymentId !== paymentId) {
        throw new ConflictError("PAYMENT_MISMATCH", "Another payment is attached to this order", { orderId: id, paymentId: order.paymentId });
      }
      if (order.paymentId === paymentId && alreadyApplied(order.status, status)) return order;
      if (!canTransition(order.status, target, "SYSTEM")) {
        throw new ConflictError("INVALID_STATUS_TRANSITION", `An order in state ${order.status} cannot move to ${target}`, { from: order.status, to: target });
      }
      try {
        return await this.orders.transition(id, { status: order.status, version: order.version }, target, SYSTEM, `payment ${status.toLowerCase()}`, { paymentId });
      } catch (err) {
        if (round >= 3 || !(err instanceof ConflictError && err.code === "ORDER_MODIFIED")) throw err;
        this.logger.info({ orderId: id, paymentId, round }, "payment status lost a write race, re-reading");
      }
    }
  }

  /**
   * Read, decide against the table, then compare-and-set on (status, version).
   * A concurrent write between our read and our write is a 409, not a lost
   * update. `ifMatch` is the client's OWN read (the ETag it got from GET):
   * when it is stale we answer 412 before deciding anything, because the
   * client is reasoning about an order that no longer exists in that form.
   */
  async cancel(id: string, viewer: Viewer, input: CancelInput, ctx: CallContext, ifMatch?: Precondition): Promise<OrderRecord> {
    const order = await this.get(id, viewer, ctx);
    if (ifMatch && !ifMatch.accepts(order.version)) {
      throw new AppError(412, "PRECONDITION_FAILED", "The order changed since you last fetched it; fetch it again and retry", { currentVersion: order.version });
    }
    if (!canTransition(order.status, "CANCELLED", viewer.role)) {
      throw new ConflictError("INVALID_STATUS_TRANSITION", `An order in state ${order.status} cannot be cancelled`, { from: order.status, to: "CANCELLED" });
    }
    const reason = input.reason ?? "cancelled by customer";
    const cancelled = await this.orders.transition(id, { status: order.status, version: order.version }, "CANCELLED", { id: viewer.id, role: viewer.role }, reason);
    // A payment attached means money may have been taken (PAID, ACCEPTED) or
    // may be about to be (PAYMENT_PENDING: the PSP is deciding right now).
    // Either way the refund question is open, and only payment-service can
    // close it (5.6). No payment attached: nothing to give back, but the fact
    // still goes out so payment-service stops accepting a payment for it.
    if (cancelled.paymentId !== null) return this.compensateQuietly(id, ctx);
    await this.announce(
      createEvent("order.cancelled", { source: SOURCE, correlationId: ctx.requestId, data: { ...this.ref(cancelled), paymentId: null, actor: viewer.role, reason } }),
      ctx,
    );
    return cancelled;
  }

  /**
   * The saga's compensation (5.6, by event since 6.3). An order that will not
   * be fulfilled (REJECTED by the restaurant or the timeout, CANCELLED by the
   * customer) after money was attached gets it back. Three steps, in three
   * places:
   *
   *   1. REJECTED|CANCELLED -> REFUND_PENDING   the INTENT, written here first, locally
   *   2. publish order.rejected / order.cancelled   the FACT, with the payment id: payment-service refunds on hearing it
   *   3. REFUND_PENDING -> REFUNDED              the OUTCOME, written by recordRefund when payment.refunded arrives
   *
   * If step 2 fails (broker down), or payment-service never answers, the
   * order sits in REFUND_PENDING and the sweep publishes the fact again:
   * nothing is lost because the debt was written down before anyone was
   * asked to pay it. Repeating step 2 is safe: payment-service refunds by
   * state and keys the PSP call on the payment id. A refund is a FORWARD
   * action with its own history row, not an undo.
   *
   * `attach` is for money that arrived AFTER the cancel (payment.succeeded on
   * a CANCELLED order whose payment id was never attached): the intent write
   * attaches it, so the fact can name it.
   */
  async compensate(id: string, ctx: CallContext, attach?: string): Promise<OrderRecord> {
    let order = await this.getInternal(id);
    const paymentId = order.paymentId ?? attach ?? null;
    if ((order.status === "REJECTED" || order.status === "CANCELLED") && paymentId !== null) {
      try {
        order = await this.orders.transition(
          id,
          { status: order.status, version: order.version },
          "REFUND_PENDING",
          SYSTEM,
          "refund owed: money was taken for an order that will not be fulfilled",
          order.paymentId === null ? { paymentId } : {},
        );
      } catch (err) {
        if (!(err instanceof ConflictError && err.code === "ORDER_MODIFIED")) throw err;
        return this.getInternal(id);
      }
    }
    if (order.status !== "REFUND_PENDING" || order.paymentId === null) return order;
    await this.announce(this.refundRequest(order, ctx), ctx);
    return order;
  }

  /** compensate() for callers that must answer now: a failure is deferred to the sweep, never surfaced to the owner or customer. */
  private async compensateQuietly(id: string, ctx: CallContext): Promise<OrderRecord> {
    try {
      return await this.compensate(id, ctx);
    } catch (err) {
      this.logger.warn({ err, orderId: id, requestId: ctx.requestId }, "compensation deferred: the refund sweep retries it");
      return this.getInternal(id);
    }
  }

  /**
   * The fact that asks for the refund: the rejection or the cancellation,
   * republished with the payment id. Which one, who did it and why come from
   * the history, so the sweep publishes the same fact the request did.
   */
  private refundRequest(order: OrderRecord, ctx: CallContext): FoodFlowEvent {
    const origin = [...order.history].reverse().find((h) => h.to === "REJECTED" || h.to === "CANCELLED");
    const type = origin?.to === "CANCELLED" ? "order.cancelled" : "order.rejected";
    const data: EventData<"order.rejected"> = {
      ...this.ref(order),
      paymentId: order.paymentId,
      actor: (origin?.actorRole as EventActor | undefined) ?? "SYSTEM",
      reason: origin?.reason ?? (type === "order.cancelled" ? "cancelled" : "rejected"),
    };
    return createEvent(type, { source: SOURCE, correlationId: ctx.requestId, data });
  }

  /**
   * payment.initiated / payment.succeeded / payment.failed heard (6.3). Wraps
   * applyPaymentStatus with what an event handler needs that an HTTP caller
   * did not: a contract-level "no" is FINAL and must not be retried, so it is
   * logged and absorbed here instead of thrown; only infrastructure errors
   * propagate (and cause a redelivery). Two cases are not "no" but "late":
   * money that succeeded for an order already cancelled opens a refund, and
   * a charge that failed for an order waiting on a refund closes it.
   * Returns null when the order does not exist (payment-service's data error).
   */
  async recordPayment(orderId: string, input: PaymentStatusInput, ctx: CallContext): Promise<OrderRecord | null> {
    let order = await this.orders.findById(orderId);
    if (!order) {
      this.logger.error({ orderId, paymentId: input.paymentId, report: input.status, requestId: ctx.requestId }, "payment reported for an order that does not exist");
      return null;
    }
    try {
      // An outcome for an order that never went PAYMENT_PENDING: the initiated
      // event was not heard (lost publish). Attach first, then apply.
      if (order.status === "CREATED" && input.status !== "PENDING") order = await this.applyPaymentStatus(orderId, { paymentId: input.paymentId, status: "PENDING" });
      const after = await this.applyPaymentStatus(orderId, input);
      if (after.status === "PAID" && order.status !== "PAID") {
        await this.announce(
          createEvent("order.paid", { source: SOURCE, correlationId: ctx.requestId, data: { ...this.ref(after), paymentId: input.paymentId, totalMinor: after.totalMinor, currency: after.currency } }),
          ctx,
        );
      } else if (after.status === "PAYMENT_FAILED" && order.status !== "PAYMENT_FAILED") {
        await this.announce(
          createEvent("order.payment_failed", { source: SOURCE, correlationId: ctx.requestId, data: { ...this.ref(after), paymentId: input.paymentId, failureCode: input.failureCode ?? "unknown" } }),
          ctx,
        );
      }
      return after;
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err;
      const log = this.logger.child({ orderId, paymentId: input.paymentId, report: input.status, status: order.status, requestId: ctx.requestId });
      if (err.code === "PAYMENT_MISMATCH") {
        log.error({ attached: order.paymentId }, "payment reported for an order that has another payment attached; dropped");
        return order;
      }
      if (err.code !== "INVALID_STATUS_TRANSITION") throw err; // ORDER_MODIFIED after three rounds: let the redelivery try again
      if (input.status === "SUCCEEDED" && (order.status === "CANCELLED" || order.status === "REJECTED" || order.status === "REFUND_PENDING")) {
        log.warn("money arrived for an order that will not be fulfilled: refund owed");
        return this.compensate(orderId, ctx, input.paymentId);
      }
      if (input.status === "FAILED" && order.status === "REFUND_PENDING" && order.paymentId === input.paymentId) {
        return this.closeRefund(order, { paymentId: input.paymentId, amountMinor: 0, currency: order.currency, refundRef: null }, ctx);
      }
      log.info("late payment report absorbed: the order has moved on");
      return order;
    }
  }

  /**
   * payment.refunded heard (6.3): the OUTCOME of the compensation. Idempotent
   * by state: a second delivery finds REFUNDED and does nothing. An order
   * still REJECTED/CANCELLED (the intent was never written: a crash between
   * the two writes) gets the intent first, so the history reads the same as
   * every other refund.
   */
  async recordRefund(orderId: string, refund: RefundOutcome, ctx: CallContext): Promise<OrderRecord | null> {
    let order = await this.orders.findById(orderId);
    if (!order) {
      this.logger.error({ orderId, paymentId: refund.paymentId, requestId: ctx.requestId }, "refund reported for an order that does not exist");
      return null;
    }
    if (order.paymentId !== null && order.paymentId !== refund.paymentId) {
      this.logger.error({ orderId, paymentId: refund.paymentId, attached: order.paymentId, requestId: ctx.requestId }, "refund reported for a payment this order does not have; dropped");
      return order;
    }
    if (order.status === "REJECTED" || order.status === "CANCELLED") {
      order = await this.orders.transition(orderId, { status: order.status, version: order.version }, "REFUND_PENDING", SYSTEM, "refund owed: money was taken for an order that will not be fulfilled", order.paymentId === null ? { paymentId: refund.paymentId } : {});
    }
    if (order.status !== "REFUND_PENDING") {
      if (order.status !== "REFUNDED") this.logger.warn({ orderId, status: order.status, requestId: ctx.requestId }, "refund reported for an order that was not waiting for one");
      return order;
    }
    return this.closeRefund(order, refund, ctx);
  }

  private async closeRefund(order: OrderRecord, refund: RefundOutcome, ctx: CallContext): Promise<OrderRecord> {
    const reason = refund.refundRef === null ? "nothing to refund: the charge never succeeded" : `refunded ${refund.amountMinor} ${refund.currency} (${refund.refundRef})`;
    let refunded: OrderRecord;
    try {
      refunded = await this.orders.transition(order.id, { status: "REFUND_PENDING", version: order.version }, "REFUNDED", SYSTEM, reason);
    } catch (err) {
      if (!(err instanceof ConflictError && err.code === "ORDER_MODIFIED")) throw err;
      return this.getInternal(order.id);
    }
    this.logger.info({ orderId: order.id, paymentId: refund.paymentId, refundRef: refund.refundRef, amountMinor: refund.amountMinor, requestId: ctx.requestId }, "order refunded");
    await this.announce(
      createEvent("order.refunded", { source: SOURCE, correlationId: ctx.requestId, data: { ...this.ref(refunded), paymentId: refund.paymentId, amountMinor: refund.amountMinor, currency: refund.currency, refundRef: refund.refundRef } }),
      ctx,
    );
    return refunded;
  }

  /**
   * The refund sweep (5.6, by event since 6.3): every order still owed money,
   * and not touched in the last `olderThanMs`, has its request published
   * again. The inline publish is the fast path, this loop is the guarantee:
   * it covers a broker that was down, a payment-service that was down or
   * found the charge unsettled, and a crash between the two writes (the
   * intent itself not recorded: that row is REJECTED/CANCELLED with a
   * payment, and compensate writes the intent first). Returns how many were
   * re-asked and how many could not be.
   */
  async settleRefunds(olderThanMs = 5_000, limit = 100): Promise<{ requested: number; failed: number }> {
    const owed = await this.orders.findRefundOwed(new Date(Date.now() - olderThanMs), limit);
    let requested = 0;
    let failed = 0;
    for (const o of owed) {
      try {
        await this.compensate(o.id, { requestId: `refund-sweep:${o.id}` });
        requested += 1;
      } catch (err) {
        failed += 1;
        this.logger.warn({ err, orderId: o.id, paymentId: o.paymentId, since: o.updatedAt }, "refund sweep: could not re-ask, retried next round");
      }
    }
    return { requested, failed };
  }

  private ref(order: OrderRecord) {
    return { orderId: order.id, customerId: order.customerId, restaurantId: order.restaurantId };
  }

  /**
   * Publish a fact about a committed order. Never throws: the order is
   * already true, and failing the request now would tell the customer the
   * opposite. A fact that could not leave is logged at error; the sweeps
   * republish the ones that carry money, and the outbox (6.5) will carry all.
   */
  private async announce(event: FoodFlowEvent, ctx: CallContext): Promise<boolean> {
    try {
      await this.deps.events.publish(event);
      return true;
    } catch (err) {
      this.logger.error({ err, eventId: event.id, type: event.type, orderId: event.key, requestId: ctx.requestId }, "event not published: the order is committed, the world does not know");
      return false;
    }
  }
}

/** payment.refunded's content, or "nothing to refund" (amount 0, no reference). */
export interface RefundOutcome {
  paymentId: string;
  amountMinor: number;
  currency: string;
  refundRef: string | null;
}

const PAYMENT_TARGET: Record<PaymentStatusInput["status"], OrderStatus> = { PENDING: "PAYMENT_PENDING", SUCCEEDED: "PAID", FAILED: "PAYMENT_FAILED" };

/** States an order can only be in if a SUCCEEDED report was applied earlier (money taken, not refunded). */
const SETTLED_AS_PAID: ReadonlySet<OrderStatus> = new Set(["PAID", "ACCEPTED", "REJECTED", "PREPARING", "READY_FOR_PICKUP", "PARTNER_ASSIGNED", "PICKED_UP", "DELIVERED"]);

/**
 * Has this report, for the payment already attached to the order, been applied?
 * PENDING: attaching the id IS the application, whatever happened since.
 * SUCCEEDED: only if the order shows the money was taken; a CANCELLED order
 * with this payment attached must NOT absorb a late "succeeded" silently.
 */
function alreadyApplied(current: OrderStatus, report: PaymentStatusInput["status"]): boolean {
  if (report === "PENDING") return true;
  if (report === "SUCCEEDED") return SETTLED_AS_PAID.has(current);
  return current === "PAYMENT_FAILED";
}

/** A parsed If-Match header: either any version (`*`) or a set of versions the client has seen. */
export interface Precondition {
  accepts(version: number): boolean;
}

/** ETag for an order: a strong validator derived from the version, quoted as RFC 9110 requires. */
export const etagOf = (version: number): string => `"${version}"`;

/**
 * Parse `If-Match`. Accepts `*`, one tag, or a comma list; tolerates the weak
 * marker `W/` (we compare versions, not bytes). Anything unparseable is a 400:
 * a precondition we cannot read must not be silently ignored, or the client
 * believes it is protected when it is not.
 */
export function parseIfMatch(header: string | undefined): Precondition | undefined {
  if (header === undefined) return undefined;
  const raw = header.trim();
  if (raw === "*") return { accepts: () => true };
  const versions = new Set<number>();
  for (const part of raw.split(",")) {
    const m = /^\s*(?:W\/)?"(\d{1,9})"\s*$/.exec(part);
    if (!m) throw new AppError(400, "INVALID_IF_MATCH", "If-Match must be * or a quoted ETag as returned by GET /orders/:id", { header });
    versions.add(Number(m[1]));
  }
  return { accepts: (v) => versions.has(v) };
}
