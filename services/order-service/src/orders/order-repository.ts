import { ConflictError, type Role } from "@foodflow/common";
import type { AddressSnapshot } from "../dependencies/clients.js";
import type { Db } from "../db.js";
import type { Order, OrderItem, OrderStatus, OrderStatusHistory, Prisma } from "../generated/prisma/client.js";
import type { ListQuery, QueueQuery } from "./schemas.js";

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

/**
 * The Idempotency-Key reservation this checkout runs under (5.2). The key is
 * completed in the SAME transaction as the order, with the response the
 * client is about to receive, so a retry replays exactly that.
 */
export interface IdempotentCompletion {
  keyId: string;
  leaseToken: string;
  render: (order: OrderRecord) => { status: number; body: unknown };
}

const withChildren = { items: { orderBy: { id: "asc" as const } }, history: { orderBy: { at: "asc" as const } } };

export class OrderRepository {
  constructor(private readonly db: Db) {}

  /**
   * Order, lines, the first history row AND the idempotency completion in ONE
   * transaction: an order without lines, lines without an order, or an order
   * whose key does not know about it must be impossible to observe. (Phase 6
   * adds the outbox row to this same transaction; that is the whole point of
   * the outbox pattern, and why this method already exists.)
   */
  create(input: NewOrder, completion?: IdempotentCompletion): Promise<OrderRecord> {
    const { items, addressSnapshot, ...order } = input;
    return this.db.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          ...order,
          addressSnapshot: { ...addressSnapshot },
          items: { create: items },
          history: { create: { from: null, to: "CREATED", actorId: input.customerId, actorRole: "CUSTOMER", reason: "checkout" } },
        },
        include: withChildren,
      });
      if (completion) {
        const { status, body } = completion.render(created);
        // Compare-and-set on the lease token: if a retry took the lease over
        // because this attempt looked dead, this attempt must NOT commit, or
        // the customer gets two orders. Rolling back here is the cheap outcome.
        const { count } = await tx.idempotencyKey.updateMany({
          where: { id: completion.keyId, leaseToken: completion.leaseToken, state: "IN_PROGRESS" },
          data: { state: "COMPLETED", orderId: created.id, responseStatus: status, responseBody: body as Prisma.InputJsonValue },
        });
        if (count === 0) {
          throw new ConflictError("IDEMPOTENCY_LEASE_LOST", "This checkout took too long and a retry took over; ask for the order again with the same Idempotency-Key");
        }
      }
      return created;
    });
  }

  /** No viewer: for internal callers (payment-service), which are trusted to name any order. */
  findById(id: string): Promise<OrderRecord | null> {
    return this.db.order.findUnique({ where: { id }, include: withChildren });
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
   * The restaurant's queue (5.5): one status, OLDEST first. A queue is read
   * from the front; "newest first" is for a customer's history, not for a
   * kitchen deciding what to cook next. Served by the (restaurant_id, status)
   * index declared in 5.1 for exactly this; uuid v7 ids give the time order.
   */
  async listForRestaurant(restaurantId: string, query: QueueQuery): Promise<Page<OrderSummary>> {
    const rows = await this.db.order.findMany({
      where: { restaurantId, status: query.status, ...(query.cursor !== undefined ? { id: { gt: query.cursor } } : {}) },
      orderBy: { id: "asc" },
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
   * PAID orders nobody decided on since `cutoff` (5.5 acceptance timeout).
   * updated_at is the moment the order became PAID: the PAID transition was
   * its last write. Served by the (status, updated_at) index, added for this
   * sweep alone: a job that scans the table every few seconds is a load
   * problem the service inflicts on itself.
   */
  findUnaccepted(cutoff: Date, limit = 100): Promise<Array<Pick<Order, "id" | "restaurantId" | "status" | "version" | "updatedAt">>> {
    return this.db.order.findMany({
      where: { status: "PAID", updatedAt: { lt: cutoff } },
      orderBy: { updatedAt: "asc" },
      take: limit,
      select: { id: true, restaurantId: true, status: true, version: true, updatedAt: true },
    });
  }

  /**
   * Orders owed a refund (5.6): money was attached and the order will not be
   * fulfilled. REFUND_PENDING is the normal case (the intent was recorded,
   * the refund did not finish); REJECTED and CANCELLED with a payment are
   * the rarer one (the intent itself was not recorded: a crash between the
   * two writes, or orders decided before 5.6 shipped). Every row here ends
   * in REFUNDED, so the set drains itself. Oldest first, on the same
   * (status, updated_at) index as the acceptance sweep.
   */
  findRefundOwed(olderThan: Date, limit = 100): Promise<Array<Pick<Order, "id" | "status" | "paymentId" | "version" | "updatedAt">>> {
    return this.db.order.findMany({
      where: { status: { in: ["REFUND_PENDING", "REJECTED", "CANCELLED"] }, paymentId: { not: null }, updatedAt: { lt: olderThan } },
      orderBy: { updatedAt: "asc" },
      take: limit,
      select: { id: true, status: true, paymentId: true, version: true, updatedAt: true },
    });
  }

  /**
   * Optimistic lock (5.3). The UPDATE names the row AS THE CALLER READ IT:
   * (id, status, version). Zero rows means someone else wrote the row first,
   * whatever they changed; the caller re-reads and re-decides. Every
   * successful write bumps `version`, so two writers can never both believe
   * they won. Compare-and-set on status alone (5.1) caught concurrent STATUS
   * changes only; the version catches every write, including the ones 5.4
   * adds (payment id, partner id) that leave the status untouched. The
   * history row is written in the same transaction, so audit and state
   * cannot disagree. `patch` carries the columns a transition sets besides
   * the status (5.4: the payment id); they ride the same compare-and-set.
   */
  transition(
    id: string,
    expected: { status: OrderStatus; version: number },
    to: OrderStatus,
    actor: { id: string | null; role: string },
    reason?: string,
    patch: { paymentId?: string } = {},
  ): Promise<OrderRecord> {
    const { status: from, version } = expected;
    return this.db.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id, status: from, version },
        data: { status: to, version: { increment: 1 }, ...patch },
      });
      if (count === 0) {
        throw new ConflictError("ORDER_MODIFIED", "The order changed while you were looking at it; refresh and try again", { expectedStatus: from, expectedVersion: version });
      }
      await tx.orderStatusHistory.create({
        data: { orderId: id, from, to, actorId: actor.id, actorRole: actor.role, reason: reason ?? null },
      });
      return tx.order.findUniqueOrThrow({ where: { id }, include: withChildren });
    });
  }
}
