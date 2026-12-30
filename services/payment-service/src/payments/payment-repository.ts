import { ConflictError, type Role } from "@foodflow/common";
import type { FoodFlowEvent } from "@foodflow/event-contracts";
import { enqueue, type Writer } from "../events/outbox.js";
import { type Payment, Prisma } from "../generated/prisma/client.js";
import type { ChargeResult, RefundResult } from "../psp/provider.js";

export type PaymentRecord = Payment;

export interface Viewer {
  id: string;
  role: Role;
}

export interface NewPayment {
  orderId: string;
  customerId: string;
  amountMinor: number;
  currency: string;
  paymentMethod: string;
  provider: string;
}

/**
 * The events a write produces, built from the row AS COMMITTED and written to
 * the outbox in the same transaction (6.5): a payment that settled and whose
 * outcome will never be told cannot exist.
 */
export type Facts = (payment: PaymentRecord) => FoodFlowEvent[];

const isUniqueViolation = (err: unknown): boolean => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

export class PaymentRepository {
  /** Over the plain client, or over a transaction someone else opened (see bind). */
  constructor(private readonly db: Writer) {}

  /**
   * The same repository over a transaction someone else opened (6.6: the
   * inbox's). Every write then commits with that transaction or not at all.
   * A bound repository never opens its own (Prisma has no nested ones).
   * Note for findOrCreate: a unique violation inside a bound transaction
   * aborts the whole transaction (Postgres), so the P2002 fallback only
   * works unbound; pay() is an HTTP path and is never bound.
   */
  bind(tx: Writer): PaymentRepository {
    return new PaymentRepository(tx);
  }

  private tx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return "$transaction" in this.db ? this.db.$transaction(fn) : fn(this.db);
  }

  /**
   * One payment per order. The INSERT is the claim; losing it (P2002 on
   * order_id) means an earlier attempt, maybe one that crashed halfway, holds
   * the row, and THAT is the payment to resume. No read-then-insert: two
   * concurrent attempts would both read nothing and both insert. The facts
   * (payment.initiated) ride the INSERT's transaction: a lost claim rolls
   * them back with it, so only the winner's "initiated" ever leaves.
   */
  async findOrCreate(input: NewPayment, facts?: Facts): Promise<PaymentRecord> {
    try {
      return await this.tx(async (tx) => {
        const created = await tx.payment.create({ data: input });
        if (facts) await enqueue(tx, facts(created));
        return created;
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
    return this.db.payment.findUniqueOrThrow({ where: { orderId: input.orderId } });
  }

  /** Customers see their own payments; admins see all. */
  findForViewer(id: string, viewer: Viewer): Promise<PaymentRecord | null> {
    return this.db.payment.findFirst({ where: { id, ...(viewer.role === "ADMIN" ? {} : { customerId: viewer.id }) } });
  }

  findByOrderForViewer(orderId: string, viewer: Viewer): Promise<PaymentRecord | null> {
    return this.db.payment.findFirst({ where: { orderId, ...(viewer.role === "ADMIN" ? {} : { customerId: viewer.id }) } });
  }

  /**
   * Record the PSP's answer, once. Compare-and-set on (INITIATED, version):
   * a concurrent attempt that got the same (replayed) answer from the PSP
   * matches zero rows and simply reads what the winner wrote, and writes no
   * facts (the winner's transaction carried them). A row still INITIATED
   * after a lost race cannot happen today (nothing else bumps the version
   * while INITIATED); the throw keeps that invariant loud.
   */
  settle(id: string, version: number, result: ChargeResult, facts?: Facts): Promise<PaymentRecord> {
    const data =
      result.outcome === "succeeded"
        ? { status: "SUCCEEDED" as const, providerRef: result.providerRef }
        : { status: "FAILED" as const, failureCode: result.code, failureMessage: result.message };
    return this.compareAndSet(id, { status: "INITIATED", version }, { ...data, version: { increment: 1 } }, facts, (row) => row.status === "INITIATED", "The payment changed underneath this attempt");
  }

  /** For the order-event consumer (a refund request names a payment id): any payment, by id. */
  findById(id: string): Promise<PaymentRecord | null> {
    return this.db.payment.findUnique({ where: { id } });
  }

  /** The one payment an order has, if any. */
  findByOrder(orderId: string): Promise<PaymentRecord | null> {
    return this.db.payment.findUnique({ where: { orderId } });
  }

  /** The money went back (5.6). Compare-and-set from SUCCEEDED; a lost race re-reads, like settle(). payment.refunded rides the same transaction (6.5). */
  markRefunded(id: string, version: number, result: RefundResult, facts?: Facts): Promise<PaymentRecord> {
    return this.compareAndSet(
      id,
      { status: "SUCCEEDED", version },
      { status: "REFUNDED", refundRef: result.refundRef, refundedAt: new Date(), version: { increment: 1 } },
      facts,
      (row) => row.status !== "REFUNDED",
      "The payment changed underneath this refund",
    );
  }

  /**
   * Tell the world again where a settled payment stands (6.5): no status
   * change, the event alone, durably, published by the relay. For a refund
   * request about a payment that is already FAILED or REFUNDED, so
   * order-service can close its REFUND_PENDING.
   */
  announce(events: FoodFlowEvent[]): Promise<void> {
    return enqueue(this.db, events);
  }

  /** The write, the re-read and the facts in one transaction; `lostRace` decides from the re-read whether a zero-row update is a conflict or someone else's identical win. */
  private compareAndSet(
    id: string,
    expected: { status: Payment["status"]; version: number },
    data: Prisma.PaymentUpdateManyMutationInput,
    facts: Facts | undefined,
    lostRace: (row: PaymentRecord) => boolean,
    conflictMessage: string,
  ): Promise<PaymentRecord> {
    return this.tx(async (tx) => {
      const { count } = await tx.payment.updateMany({ where: { id, ...expected }, data });
      const row = await tx.payment.findUniqueOrThrow({ where: { id } });
      if (count === 0) {
        if (lostRace(row)) throw new ConflictError("PAYMENT_MODIFIED", conflictMessage, { paymentId: id, expectedVersion: expected.version });
        return row;
      }
      if (facts) await enqueue(tx, facts(row));
      return row;
    });
  }
}
