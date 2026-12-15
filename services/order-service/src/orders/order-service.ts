import { AppError, type CallContext, ConflictError, NotFoundError } from "@foodflow/common";
import type { Logger } from "@foodflow/logger";
import type { AddressClient, CartClient, CartLine, ItemClient, RestaurantClient } from "../dependencies/clients.js";
import type { IdempotentCompletion, OrderRecord, OrderRepository, OrderSummary, Page, Viewer } from "./order-repository.js";
import type { CancelInput, CreateOrderInput, ListQuery } from "./schemas.js";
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

  async get(id: string, viewer: Viewer): Promise<OrderRecord> {
    const order = await this.orders.findForViewer(id, viewer);
    if (!order) throw new NotFoundError("Order", id);
    return order;
  }

  list(customerId: string, query: ListQuery): Promise<Page<OrderSummary>> {
    return this.orders.listForCustomer(customerId, query);
  }

  /** Read, decide against the table, then compare-and-set. A concurrent move between read and write is a 409, not a lost update. */
  async cancel(id: string, viewer: Viewer, input: CancelInput): Promise<OrderRecord> {
    const order = await this.get(id, viewer);
    if (!canTransition(order.status, "CANCELLED", viewer.role)) {
      throw new ConflictError("INVALID_STATUS_TRANSITION", `An order in state ${order.status} cannot be cancelled`, { from: order.status, to: "CANCELLED" });
    }
    return this.orders.transition(id, order.status, "CANCELLED", { id: viewer.id, role: viewer.role }, input.reason ?? "cancelled by customer");
  }
}
