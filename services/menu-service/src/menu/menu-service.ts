import { NotFoundError, type AuthenticatedUser } from "@foodflow/common";
import type { RestaurantLookup, RestaurantSummary } from "../restaurants/restaurant-lookup.js";
import type { MenuCategory, MenuItem } from "../generated/prisma/client.js";
import type { Cache } from "./cache.js";
import type { Menu, MenuRepository } from "./menu-repository.js";
import type { CategoryInput, ItemInput } from "./schemas.js";

export interface MenuServiceOptions {
  menuTtlSeconds: number;
  /** Short: a suspension must hide the menu within this many seconds. */
  restaurantTtlSeconds: number;
}

export interface Ctx {
  requestId: string;
  viewer: AuthenticatedUser | undefined;
}

const menuKey = (restaurantId: string) => `menu:${restaurantId}`;
const restaurantKey = (restaurantId: string) => `restaurant:${restaurantId}`;

/**
 * CACHE-ASIDE, the pattern:
 *   read:  cache.get → hit? return : db.read → cache.set → return
 *   write: db.write → cache.del
 * The application owns both sides; Redis knows nothing about PostgreSQL.
 *
 * What it buys: a hot menu costs one Redis GET instead of a two-table join.
 * What it costs: a stale window. "db.write then cache.del" has a race: a
 * reader that missed BEFORE the write and sets AFTER the del re-caches the
 * old menu. Nothing here prevents that; the TTL bounds it to MENU_CACHE_TTL
 * seconds, which is why the TTL is short. (Versioned keys or "delete twice"
 * are the next steps; Phase 7 measures whether they are needed.)
 */
export class MenuService {
  constructor(
    private readonly repo: MenuRepository,
    private readonly cache: Cache,
    private readonly restaurants: RestaurantLookup,
    private readonly opts: MenuServiceOptions,
  ) {}

  /** Public read. Returns `cached` so the router can say X-Cache: HIT/MISS. */
  async getMenu(restaurantId: string, ctx: Ctx): Promise<{ menu: Menu; cached: boolean; restaurant: RestaurantSummary }> {
    const restaurant = await this.visibleRestaurant(restaurantId, ctx);
    const hit = await this.cache.get<Menu>(menuKey(restaurantId));
    if (hit) return { menu: hit, cached: true, restaurant };
    const menu = await this.repo.getMenu(restaurantId);
    await this.cache.set(menuKey(restaurantId), menu, this.opts.menuTtlSeconds);
    return { menu, cached: false, restaurant };
  }

  async addCategory(restaurantId: string, input: CategoryInput, ctx: Ctx): Promise<MenuCategory> {
    await this.assertOwner(restaurantId, ctx);
    return this.afterWrite(restaurantId, this.repo.createCategory(restaurantId, input));
  }

  async updateCategory(restaurantId: string, id: string, input: CategoryInput, ctx: Ctx): Promise<MenuCategory> {
    await this.assertOwner(restaurantId, ctx);
    return this.afterWrite(restaurantId, this.repo.updateCategory(restaurantId, id, input));
  }

  async removeCategory(restaurantId: string, id: string, ctx: Ctx): Promise<void> {
    await this.assertOwner(restaurantId, ctx);
    await this.afterWrite(restaurantId, this.repo.deleteCategory(restaurantId, id));
  }

  async addItem(restaurantId: string, input: ItemInput, ctx: Ctx): Promise<MenuItem> {
    await this.assertOwner(restaurantId, ctx);
    return this.afterWrite(restaurantId, this.repo.createItem(restaurantId, input));
  }

  async updateItem(restaurantId: string, id: string, input: ItemInput, ctx: Ctx): Promise<MenuItem> {
    await this.assertOwner(restaurantId, ctx);
    return this.afterWrite(restaurantId, this.repo.updateItem(restaurantId, id, input));
  }

  async setAvailability(restaurantId: string, id: string, isAvailable: boolean, ctx: Ctx): Promise<MenuItem> {
    await this.assertOwner(restaurantId, ctx);
    return this.afterWrite(restaurantId, this.repo.setAvailability(restaurantId, id, isAvailable));
  }

  async removeItem(restaurantId: string, id: string, ctx: Ctx): Promise<void> {
    await this.assertOwner(restaurantId, ctx);
    await this.afterWrite(restaurantId, this.repo.deleteItem(restaurantId, id));
  }

  /** Invalidate AFTER the database write succeeded; a failed write leaves the cache correct. */
  private async afterWrite<T>(restaurantId: string, write: Promise<T>): Promise<T> {
    const result = await write;
    await this.cache.del(menuKey(restaurantId));
    return result;
  }

  /**
   * Cache-aside on the cross-service lookup too, with a shorter TTL. Only
   * EXISTING restaurants are cached: caching "not found" would turn a
   * momentary wrong answer into a 30-second one, and an attacker could pin
   * "does not exist" onto a restaurant that is about to be published.
   */
  private async summary(restaurantId: string, ctx: Ctx): Promise<RestaurantSummary | null> {
    const cached = await this.cache.get<RestaurantSummary>(restaurantKey(restaurantId));
    if (cached) return cached;
    const fresh = await this.restaurants.find(restaurantId, { requestId: ctx.requestId });
    if (fresh) await this.cache.set(restaurantKey(restaurantId), fresh, this.opts.restaurantTtlSeconds);
    return fresh;
  }

  /** Owner-only writes. Not the owner = the restaurant does not exist, for you (404, same as 4.2). */
  private async assertOwner(restaurantId: string, ctx: Ctx): Promise<void> {
    const restaurant = await this.summary(restaurantId, ctx);
    if (!restaurant || restaurant.ownerId !== ctx.viewer?.id) throw new NotFoundError("Restaurant", restaurantId);
  }

  /** Same visibility rule as restaurant-service: ACTIVE to all, any status to the owner and admins. */
  private async visibleRestaurant(restaurantId: string, ctx: Ctx): Promise<RestaurantSummary> {
    const restaurant = await this.summary(restaurantId, ctx);
    const viewer = ctx.viewer;
    const visible =
      restaurant !== null &&
      (restaurant.status === "ACTIVE" || viewer?.role === "ADMIN" || viewer?.id === restaurant.ownerId);
    if (!visible) throw new NotFoundError("Restaurant", restaurantId);
    return restaurant;
  }
}
