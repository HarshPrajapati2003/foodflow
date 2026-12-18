import { ConflictError, type Role } from "@foodflow/common";
import type { Db } from "../db.js";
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

const isUniqueViolation = (err: unknown): boolean => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

export class PaymentRepository {
  constructor(private readonly db: Db) {}

  /**
   * One payment per order. The INSERT is the claim; losing it (P2002 on
   * order_id) means an earlier attempt, maybe one that crashed halfway, holds
   * the row, and THAT is the payment to resume. No read-then-insert: two
   * concurrent attempts would both read nothing and both insert.
   */
  async findOrCreate(input: NewPayment): Promise<PaymentRecord> {
    try {
      return await this.db.payment.create({ data: input });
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
   * matches zero rows and simply reads what the winner wrote. A row still
   * INITIATED after a lost race cannot happen today (nothing else bumps the
   * version while INITIATED); the throw keeps that invariant loud.
   */
  async settle(id: string, version: number, result: ChargeResult): Promise<PaymentRecord> {
    const data =
      result.outcome === "succeeded"
        ? { status: "SUCCEEDED" as const, providerRef: result.providerRef }
        : { status: "FAILED" as const, failureCode: result.code, failureMessage: result.message };
    const { count } = await this.db.payment.updateMany({ where: { id, status: "INITIATED", version }, data: { ...data, version: { increment: 1 } } });
    const row = await this.db.payment.findUniqueOrThrow({ where: { id } });
    if (count === 0 && row.status === "INITIATED") {
      throw new ConflictError("PAYMENT_MODIFIED", "The payment changed underneath this attempt", { paymentId: id, expectedVersion: version });
    }
    return row;
  }

  /** For the order-event consumer (a refund request names a payment id): any payment, by id. */
  findById(id: string): Promise<PaymentRecord | null> {
    return this.db.payment.findUnique({ where: { id } });
  }

  /** The one payment an order has, if any. */
  findByOrder(orderId: string): Promise<PaymentRecord | null> {
    return this.db.payment.findUnique({ where: { orderId } });
  }

  /**
   * Settled payments whose outcome was never published (6.3): the rows the
   * outcome sweep republishes. "Older than" keeps the sweep off a row whose
   * request is publishing right now. Small table of exceptions; a scan is fine.
   */
  findSettledUnpublished(olderThan: Date, limit = 100): Promise<PaymentRecord[]> {
    return this.db.payment.findMany({
      where: { status: { in: ["SUCCEEDED", "FAILED"] }, orderNotifiedAt: null, updatedAt: { lt: olderThan } },
      orderBy: { updatedAt: "asc" },
      take: limit,
    });
  }

  /** The money went back (5.6). Compare-and-set from SUCCEEDED; a lost race re-reads, like settle(). */
  async markRefunded(id: string, version: number, result: RefundResult): Promise<PaymentRecord> {
    const { count } = await this.db.payment.updateMany({
      where: { id, status: "SUCCEEDED", version },
      data: { status: "REFUNDED", refundRef: result.refundRef, refundedAt: new Date(), version: { increment: 1 } },
    });
    const row = await this.db.payment.findUniqueOrThrow({ where: { id } });
    if (count === 0 && row.status !== "REFUNDED") {
      throw new ConflictError("PAYMENT_MODIFIED", "The payment changed underneath this refund", { paymentId: id, expectedVersion: version });
    }
    return row;
  }

  /** The outcome has been published (6.3; acknowledged over HTTP before that); nothing is owed to the world any more. Idempotent: a second mark is harmless. */
  markOrderNotified(id: string): Promise<PaymentRecord> {
    return this.db.payment.update({ where: { id }, data: { orderNotifiedAt: new Date(), version: { increment: 1 } } });
  }
}
