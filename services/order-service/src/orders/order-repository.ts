import { ConflictError, type Role } from "@foodflow/common";
import type { AddressSnapshot } from "../dependencies/clients.js";
import type { Db } from "../db.js";
import type { Order, OrderItem, OrderStatus, OrderStatusHistory } from "../generated/prisma/client.js";
import type { ListQuery } from "./schemas.js";

export type OrderRecord = Order & { items: OrderItem[]; history: OrderStatusHistory[] };
export type OrderSummary = Pick<Order, "id" | "restaurantId" | "status" | "currency" | "totalMinor" | "createdAt" | "updatedAt"> & { itemCount: number };

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Viewer {
  id: string;
  role: Role;
}

export interface NewOrder {
  customerId: string;
  restaurantId: string;
  currency: string;
  subtotalMinor: number;
  deliveryFeeMinor: number;
  totalMinor: number;
  addressSnapshot: AddressSnapshot;
  items: Array<{ itemId: string; name: string; priceMinor: number; quantity: number; lineTotalMinor: number }>;
}

const withChildren = { items: { orderBy: { id: "asc" as const } }, history: { orderBy: { at: "asc" as const } } };

export class OrderRepository {
  constructor(private readonly db: Db) {}

  /**
   * Order, lines and the first history row in ONE transaction: an order
   * without lines, or lines without an order, must be impossible to observe.
   * (Phase 6 adds the outbox row to this same transaction; that is the whole
   * point of the outbox pattern, and why this method already exists.)
   */
  create(input: NewOrder): Promise<OrderRecord> {
    const { items, addressSnapshot, ...order } = input;
    return this.db.order.create({
      data: {
        ...order,
        addressSnapshot: { ...addressSnapshot },
        items: { create: items },
        history: { create: { from: null, to: "CREATED", actorId: input.customerId, actorRole: "CUSTOMER", reason: "checkout" } },
      },
      include: withChildren,
    });
  }

  /** Customers see their own orders; admins see all. (Restaurant owners get their queue in 5.5.) */
  findForViewer(id: string, viewer: Viewer): Promise<OrderRecord | null> {
    return this.db.order.findFirst({
      where: { id, ...(viewer.role === "ADMIN" ? {} : { customerId: viewer.id }) },
      include: withChildren,
    });
  }

  /** Newest first. uuid v7 ids are time-ordered, so "id < cursor" is "older than the last one shown". */
  async listForCustomer(customerId: string, query: ListQuery): Promise<Page<OrderSummary>> {
    const rows = await this.db.order.findMany({
      where: { customerId, ...(query.cursor !== undefined ? { id: { lt: query.cursor } } : {}) },
      orderBy: { id: "desc" },
      take: query.limit + 1,
      select: {
        id: true, restaurantId: true, status: true, currency: true, totalMinor: true, createdAt: true, updatedAt: true,
        _count: { select: { items: true } },
      },
    });
    const hasMore = rows.length > query.limit;
    const page = (hasMore ? rows.slice(0, query.limit) : rows).map(({ _count, ...o }) => ({ ...o, itemCount: _count.items }));
    return { items: page, nextCursor: hasMore ? page[page.length - 1]!.id : null };
  }

  /**
   * Compare-and-set, the same move as restaurant status (4.2): the UPDATE
   * names the state we believe the order is in. Zero rows means someone
   * else moved it first; the caller re-reads and re-decides. The history row
   * is written in the same transaction, so audit and state cannot disagree.
   */
  transition(id: string, from: OrderStatus, to: OrderStatus, actor: { id: string | null; role: string }, reason?: string): Promise<OrderRecord> {
    return this.db.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({ where: { id, status: from }, data: { status: to } });
      if (count === 0) {
        throw new ConflictError("ORDER_STATUS_CHANGED", "The order changed while you were looking at it; refresh and try again", { expected: from });
      }
      await tx.orderStatusHistory.create({
        data: { orderId: id, from, to, actorId: actor.id, actorRole: actor.role, reason: reason ?? null },
      });
      return tx.order.findUniqueOrThrow({ where: { id }, include: withChildren });
    });
  }
}
