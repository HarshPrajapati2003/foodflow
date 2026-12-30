import { ConflictError, type Role } from "@foodflow/common";
import type { FoodFlowEvent } from "@foodflow/event-contracts";
import type { AddressSnapshot } from "../dependencies/clients.js";
import { enqueue, type Writer } from "../events/outbox.js";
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

/**
 * The events a write produces, built from the row AS COMMITTED and written to
 * the outbox in the same transaction (6.5). A fact about an order that then
 * rolled back cannot exist; a committed order whose fact never leaves cannot
 * exist either.
 */
export type Facts = (order: OrderRecord) => FoodFlowEvent[];

/** One status change inside a transition chain: compare-and-set, history row, optional columns. */
export interface Step {
  to: OrderStatus;
  actor: { id: string | null; role: string };
  reason?: string;
  patch?: { paymentId?: string };
}

export class OrderRepository {
  /** Over the plain client, or over a transaction someone else opened (see bind). */
  constructor(private readonly db: Writer) {}

  /**
   * The same repository over a transaction someone else opened (6.6: the
   * inbox's). Every write below then rides that transaction and commits with
   * it, or not at all. A bound repository never opens a transaction of its
   * own (Prisma has no nested ones): tx() runs the work on the client it has.
   */
  bind(tx: Writer): OrderRepository {
    return new OrderRepository(tx);
  }

  private tx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return "$transaction" in this.db ? this.db.$transaction(fn) : fn(this.db);
  }

  /**
   * Order, lines, the first history row AND the idempotency completion in ONE
   * transaction: an order without lines, lines without an order, or an order
   * whose key does not know about it must be impossible to observe. 6.5 adds
   * the outbox row (order.created) to this same transaction: that is the
   * whole point of the outbox pattern, and why this method already existed.
   */
  create(input: NewOrder, completion?: IdempotentCompletion, facts?: Facts): Promise<OrderRecord> {
    const { items, addressSnapshot, ...order } = input;
    return this.tx(async (tx) => {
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
      if (facts) await enqueue(tx, facts(created));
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
  findUnaccepted(cutoff: Date, limit = 100): Promise<Array<Pick<Order, "id" | "restaurantId" | "status" | "version" | "paymentId" | "updatedAt">>> {
    return this.db.order.findMany({
      where: { status: "PAID", updatedAt: { lt: cutoff } },
      orderBy: { updatedAt: "asc" },
      take: limit,
      select: { id: true, restaurantId: true, status: true, version: true, paymentId: true, updatedAt: true },
    });
  }

  /**
   * A fact about an order that is already in its final state for this
   * story (6.5): no status changes, the event alone is written, durably, and
   * the relay publishes it. Used to ask for a refund again once the charge
   * has settled.
   */
  announce(events: FoodFlowEvent[]): Promise<void> {
    return enqueue(this.db, events);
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
   * `facts` (6.5) are the events this change produces, written to the outbox
   * in the same transaction.
   */
  transition(
    id: string,
    expected: { status: OrderStatus; version: number },
    to: OrderStatus,
    actor: { id: string | null; role: string },
    reason?: string,
    patch: { paymentId?: string } = {},
    facts?: Facts,
  ): Promise<OrderRecord> {
    return this.transitionAll(id, expected, [{ to, actor, ...(reason !== undefined ? { reason } : {}), patch }], facts);
  }

  /**
   * Several status changes as ONE transaction, each with its own history row
   * (6.5). A reject with money attached is REJECTED by the owner AND
   * REFUND_PENDING by SYSTEM: two rows the audit trail wants, one commit, so
   * there is no instant where the order is rejected and the refund has not
   * been promised. The compare-and-set is on the first step; every later
   * step follows from the version it produced.
   */
  transitionAll(id: string, expected: { status: OrderStatus; version: number }, steps: Step[], facts?: Facts): Promise<OrderRecord> {
    if (steps.length === 0) throw new Error("transitionAll needs at least one step");
    return this.tx(async (tx) => {
      let from = expected.status;
      let version = expected.version;
      for (const step of steps) {
        const { count } = await tx.order.updateMany({
          where: { id, status: from, version },
          data: { status: step.to, version: { increment: 1 }, ...(step.patch ?? {}) },
        });
        if (count === 0) {
          throw new ConflictError("ORDER_MODIFIED", "The order changed while you were looking at it; refresh and try again", { expectedStatus: from, expectedVersion: version });
        }
        await tx.orderStatusHistory.create({
          data: { orderId: id, from, to: step.to, actorId: step.actor.id, actorRole: step.actor.role, reason: step.reason ?? null },
        });
        from = step.to;
        version += 1;
      }
      const after = await tx.order.findUniqueOrThrow({ where: { id }, include: withChildren });
      if (facts) await enqueue(tx, facts(after));
      return after;
    });
  }
}
