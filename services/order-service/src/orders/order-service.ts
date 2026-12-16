import { AppError, type CallContext, ConflictError, NotFoundError } from "@foodflow/common";
import type { Logger } from "@foodflow/logger";
import type { AddressClient, CartClient, CartLine, ItemClient, RestaurantClient } from "../dependencies/clients.js";
import type { IdempotentCompletion, OrderRecord, OrderRepository, OrderSummary, Page, Viewer } from "./order-repository.js";
import type { OrderStatus } from "../generated/prisma/client.js";
import type { CancelInput, CreateOrderInput, DecisionInput, ListQuery, PaymentStatusInput, QueueQuery } from "./schemas.js";
import { canTransition } from "./transitions.js";

export interface CheckoutDeps {
  cart: CartClient;
  addresses: AddressClient;
  restaurants: RestaurantClient;
  items: ItemClient;
}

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
    private readonly deps: CheckoutDeps,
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
    return this.orders.transition(id, { status: order.status, version: order.version }, to, { id: owner.id, role: owner.role }, reason);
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
        await this.orders.transition(order.id, { status: "PAID", version: order.version }, "REJECTED", { id: null, role: "SYSTEM" }, "not accepted within the acceptance window");
        rejected += 1;
        this.logger.warn({ orderId: order.id, restaurantId: order.restaurantId, paidAt: order.updatedAt }, "order auto-rejected: acceptance window elapsed");
      } catch (err) {
        if (!(err instanceof ConflictError && err.code === "ORDER_MODIFIED")) throw err;
        this.logger.info({ orderId: order.id }, "acceptance sweep skipped an order that just changed");
      }
    }
    return rejected;
  }

  /** For internal callers: no ownership filter, they are services, not users. */
  async getInternal(id: string): Promise<OrderRecord> {
    const order = await this.orders.findById(id);
    if (!order) throw new NotFoundError("Order", id);
    return order;
  }

  /**
   * payment-service reports where the money stands (5.4). The actor is SYSTEM:
   * a service reacting to a PSP, not a user. The report is IDEMPOTENT BY STATE:
   * the same report twice yields the same answer and no second write, so the
   * caller may repeat a timed-out call blindly. Phase 6 turns these calls into
   * events, which arrive at least once; this handler already copes.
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
        return await this.orders.transition(id, { status: order.status, version: order.version }, target, { id: null, role: "SYSTEM" }, `payment ${status.toLowerCase()}`, { paymentId });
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
    return this.orders.transition(id, { status: order.status, version: order.version }, "CANCELLED", { id: viewer.id, role: viewer.role }, input.reason ?? "cancelled by customer");
  }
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
