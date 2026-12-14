import { AppError, NotFoundError } from "@foodflow/common";
import type { ItemLookup } from "../menu/item-lookup.js";
import type { CartRepository, StoredCart } from "./cart-repository.js";

export interface CartView {
  restaurantId: string | null;
  currency: string | null;
  lines: Array<{ itemId: string; name: string; priceMinor: number; quantity: number; lineTotalMinor: number }>;
  lineCount: number;
  itemCount: number;
  subtotalMinor: number;
  updatedAt: string | null;
  /** When Redis will forget the cart if nothing else happens. */
  expiresAt: string | null;
}

export interface Ctx {
  requestId: string;
}

/**
 * Use cases. The menu is consulted only when a line is ADDED or CHANGED:
 * that is when the snapshot (name, price) is taken and availability is
 * checked. Removing a line and reading the cart never call another service,
 * so a menu-service outage cannot stop someone from seeing or emptying
 * their cart. Checkout (Phase 5) re-validates every line against the menu.
 */
export class CartService {
  constructor(
    private readonly carts: CartRepository,
    private readonly items: ItemLookup,
  ) {}

  async view(userId: string): Promise<CartView> {
    return toView(await this.carts.get(userId));
  }

  async setLine(userId: string, itemId: string, quantity: number, ctx: Ctx): Promise<CartView> {
    if (quantity === 0) {
      await this.carts.setLine(userId, "", { id: itemId, name: "", priceMinor: 0, currency: "" }, 0);
      return this.view(userId);
    }
    const item = await this.items.find(itemId, ctx);
    if (!item) throw new NotFoundError("Item", itemId);
    if (!item.isAvailable) {
      throw new AppError(422, "ITEM_UNAVAILABLE", `${item.name} is not available right now`, { itemId });
    }
    await this.carts.setLine(userId, item.restaurantId, item, quantity);
    return this.view(userId);
  }

  clear(userId: string): Promise<void> {
    return this.carts.clear(userId);
  }
}

/** Totals are computed on read from the stored lines, never stored: one source of truth, nothing to drift. */
export function toView(cart: StoredCart | null): CartView {
  if (!cart) {
    return { restaurantId: null, currency: null, lines: [], lineCount: 0, itemCount: 0, subtotalMinor: 0, updatedAt: null, expiresAt: null };
  }
  const lines = cart.lines.map((l) => ({ ...l, lineTotalMinor: l.priceMinor * l.quantity }));
  return {
    restaurantId: cart.restaurantId,
    currency: cart.currency,
    lines,
    lineCount: lines.length,
    itemCount: lines.reduce((n, l) => n + l.quantity, 0),
    subtotalMinor: lines.reduce((n, l) => n + l.lineTotalMinor, 0),
    updatedAt: cart.updatedAt,
    expiresAt: new Date(Date.now() + cart.ttlSeconds * 1_000).toISOString(),
  };
}
