import { AppError, ConflictError, NotFoundError } from "@foodflow/common";
import type { Db } from "../db.js";
import { Prisma, type MenuCategory, type MenuItem } from "../generated/prisma/client.js";
import type { CategoryInput, ItemInput } from "./schemas.js";

/** The public read model: categories in display order, each with its items. */
export interface Menu {
  restaurantId: string;
  categories: Array<MenuCategory & { items: MenuItem[] }>;
}

/**
 * Every write carries `restaurantId` in its WHERE clause (the 4.1/4.2 rule):
 * whether the CALLER may touch that restaurant was decided one layer up, so
 * here "this category, in this restaurant" is the whole check. An item's
 * category must belong to the same restaurant; otherwise an owner could
 * hang their item under a competitor's section.
 */
export class MenuRepository {
  constructor(private readonly db: Db) {}

  async getMenu(restaurantId: string): Promise<Menu> {
    const categories = await this.db.menuCategory.findMany({
      where: { restaurantId },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      include: { items: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] } },
    });
    return { restaurantId, categories };
  }

  async createCategory(restaurantId: string, input: CategoryInput): Promise<MenuCategory> {
    try {
      return await this.db.menuCategory.create({ data: { ...input, restaurantId } });
    } catch (err) {
      throw translateUnique(err, "CATEGORY_EXISTS", "A category with this name already exists");
    }
  }

  async updateCategory(restaurantId: string, id: string, input: CategoryInput): Promise<MenuCategory> {
    try {
      const { count } = await this.db.menuCategory.updateMany({ where: { id, restaurantId }, data: input });
      if (count === 0) throw new NotFoundError("Category", id);
    } catch (err) {
      throw translateUnique(err, "CATEGORY_EXISTS", "A category with this name already exists");
    }
    return this.db.menuCategory.findUniqueOrThrow({ where: { id } });
  }

  /** Cascades to the category's items (schema: onDelete Cascade). */
  async deleteCategory(restaurantId: string, id: string): Promise<void> {
    const { count } = await this.db.menuCategory.deleteMany({ where: { id, restaurantId } });
    if (count === 0) throw new NotFoundError("Category", id);
  }

  async createItem(restaurantId: string, input: ItemInput): Promise<MenuItem> {
    await this.assertCategory(restaurantId, input.categoryId);
    return this.db.menuItem.create({ data: { ...input, restaurantId } });
  }

  async updateItem(restaurantId: string, id: string, input: ItemInput): Promise<MenuItem> {
    await this.assertCategory(restaurantId, input.categoryId);
    const { count } = await this.db.menuItem.updateMany({ where: { id, restaurantId }, data: input });
    if (count === 0) throw new NotFoundError("Item", id);
    return this.db.menuItem.findUniqueOrThrow({ where: { id } });
  }

  async setAvailability(restaurantId: string, id: string, isAvailable: boolean): Promise<MenuItem> {
    const { count } = await this.db.menuItem.updateMany({ where: { id, restaurantId }, data: { isAvailable } });
    if (count === 0) throw new NotFoundError("Item", id);
    return this.db.menuItem.findUniqueOrThrow({ where: { id } });
  }

  async deleteItem(restaurantId: string, id: string): Promise<void> {
    const { count } = await this.db.menuItem.deleteMany({ where: { id, restaurantId } });
    if (count === 0) throw new NotFoundError("Item", id);
  }

  private async assertCategory(restaurantId: string, categoryId: string): Promise<void> {
    const category = await this.db.menuCategory.findFirst({ where: { id: categoryId, restaurantId }, select: { id: true } });
    // 422, not 404: the URL resource exists; it is the BODY that points at
    // something this restaurant does not have.
    if (!category) {
      throw new AppError(422, "UNKNOWN_CATEGORY", "categoryId does not belong to this restaurant", { categoryId });
    }
  }
}

function translateUnique(err: unknown, code: string, message: string): unknown {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    return new ConflictError(code, message);
  }
  return err;
}
