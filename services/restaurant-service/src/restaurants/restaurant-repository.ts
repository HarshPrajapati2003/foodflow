import { randomBytes } from "node:crypto";
import { AppError, ConflictError, NotFoundError, type Role } from "@foodflow/common";
import type { Db } from "../db.js";
import { Prisma, type Restaurant, type RestaurantStatus } from "../generated/prisma/client.js";
import type { ListQuery, RestaurantInput } from "./schemas.js";

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Who is asking. Visibility and permitted transitions depend on it. */
export interface Viewer {
  id: string;
  role: Role;
}

/**
 * Which status changes each role may make. The table is the whole policy:
 * an owner publishes a draft; only an admin suspends, and only an admin
 * lifts a suspension. ADMIN is not "owner plus more": it cannot publish
 * someone's draft, because that is the owner's business decision.
 */
const TRANSITIONS: Record<"RESTAURANT_OWNER" | "ADMIN", Partial<Record<RestaurantStatus, readonly RestaurantStatus[]>>> = {
  RESTAURANT_OWNER: { DRAFT: ["ACTIVE"] },
  ADMIN: { DRAFT: ["SUSPENDED"], ACTIVE: ["SUSPENDED"], SUSPENDED: ["ACTIVE"] },
};

/**
 * Ownership and visibility are both WHERE clauses:
 *   - owner writes:  WHERE id = $1 AND owner_id = $caller        → 0 rows = 404
 *   - public reads:  WHERE status = 'ACTIVE' (or owner, or admin)  → nothing = 404
 * A restaurant you may not touch is indistinguishable from one that does not exist.
 *
 * Status changes use COMPARE-AND-SET instead of the row lock 4.1 used:
 *   UPDATE ... WHERE id = $1 AND status = $expected
 * If a concurrent change got there first, zero rows match and the caller is
 * told the state moved (409). No lock is held, so nothing waits; the loser
 * simply re-reads. Right choice when conflicts are rare and the rule is
 * "from THIS state to THAT state", which the WHERE can express exactly.
 */
export class RestaurantRepository {
  constructor(private readonly db: Db) {}

  async create(ownerId: string, input: RestaurantInput): Promise<Restaurant> {
    // The unique index is the referee. A collision on the 24-bit suffix is a
    // once-in-sixteen-million event per equal name; retrying beats pre-checking,
    // because a pre-check can pass for two concurrent inserts and still fail.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.db.restaurant.create({ data: { ...input, ownerId, slug: slugify(input.name) } });
      } catch (err) {
        if (attempt === 0 && isUniqueViolation(err)) continue;
        throw err;
      }
    }
    throw new ConflictError("SLUG_TAKEN", "Could not allocate a unique slug; please retry");
  }

  /** Public catalogue: ACTIVE only, optional city filter, keyset-paginated by id. */
  async listPublic(query: ListQuery): Promise<Page<Restaurant>> {
    const rows = await this.db.restaurant.findMany({
      where: {
        status: "ACTIVE",
        ...(query.city !== undefined ? { city: { equals: query.city, mode: "insensitive" } } : {}),
        // Keyset: "everything after the last id I saw". Unlike OFFSET this
        // costs the same on page 1 and page 1000, and a row inserted or
        // deleted meanwhile cannot shift the window and duplicate/skip items.
        ...(query.cursor !== undefined ? { id: { gt: query.cursor } } : {}),
      },
      orderBy: { id: "asc" }, // uuid v7 = creation order
      take: query.limit + 1, // one extra row answers "is there a next page?" without a COUNT
    });
    const hasMore = rows.length > query.limit;
    const items = hasMore ? rows.slice(0, query.limit) : rows;
    return { items, nextCursor: hasMore ? items[items.length - 1]!.id : null };
  }

  listByOwner(ownerId: string): Promise<Restaurant[]> {
    return this.db.restaurant.findMany({ where: { ownerId }, orderBy: { createdAt: "asc" } });
  }

  /** Visible to everyone when ACTIVE; to its owner and to admins in any state. */
  async findVisible(id: string, viewer: Viewer | undefined): Promise<Restaurant> {
    const row = await this.db.restaurant.findFirst({
      where:
        viewer?.role === "ADMIN"
          ? { id }
          : { id, OR: [{ status: "ACTIVE" }, ...(viewer ? [{ ownerId: viewer.id }] : [])] },
    });
    if (!row) throw new NotFoundError("Restaurant", id);
    return row;
  }

  async update(ownerId: string, id: string, input: RestaurantInput): Promise<Restaurant> {
    // The slug is NOT regenerated on rename: links and QR codes already point at it.
    const { count } = await this.db.restaurant.updateMany({ where: { id, ownerId }, data: input });
    if (count === 0) throw new NotFoundError("Restaurant", id);
    return this.db.restaurant.findUniqueOrThrow({ where: { id } });
  }

  async changeStatus(viewer: Viewer, id: string, to: RestaurantStatus): Promise<Restaurant> {
    const allowed = TRANSITIONS[viewer.role as "RESTAURANT_OWNER" | "ADMIN"] ?? {};
    // Owners only see their own rows; admins see any. Same WHERE idea as update().
    const current = await this.db.restaurant.findFirst({
      where: viewer.role === "ADMIN" ? { id } : { id, ownerId: viewer.id },
    });
    if (!current) throw new NotFoundError("Restaurant", id);
    if (!(allowed[current.status] ?? []).includes(to)) {
      throw new AppError(409, "INVALID_STATUS_TRANSITION", `Cannot move a ${current.status} restaurant to ${to}`, {
        from: current.status,
        to,
      });
    }
    // Compare-and-set: the row must still be in the state we decided from.
    const { count } = await this.db.restaurant.updateMany({
      where: { id, status: current.status },
      data: { status: to },
    });
    if (count === 0) {
      throw new ConflictError("STATUS_CHANGED", "The restaurant changed state while you were deciding; reload and retry");
    }
    return this.db.restaurant.findUniqueOrThrow({ where: { id } });
  }

  /**
   * Only drafts can be deleted. An ACTIVE or SUSPENDED restaurant may be
   * referenced by menus, carts and orders in OTHER databases, where no
   * foreign key can stop us; it is retired by status instead.
   */
  async deleteDraft(ownerId: string, id: string): Promise<void> {
    const current = await this.db.restaurant.findFirst({ where: { id, ownerId } });
    if (!current) throw new NotFoundError("Restaurant", id);
    if (current.status !== "DRAFT") {
      throw new AppError(409, "RESTAURANT_NOT_DRAFT", "Only a DRAFT restaurant can be deleted; suspend or close it instead", {
        status: current.status,
      });
    }
    const { count } = await this.db.restaurant.deleteMany({ where: { id, ownerId, status: "DRAFT" } });
    if (count === 0) throw new ConflictError("STATUS_CHANGED", "The restaurant was published meanwhile");
  }
}

function slugify(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "restaurant"}-${randomBytes(3).toString("hex")}`;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}
