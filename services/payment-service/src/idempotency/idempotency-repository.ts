import { randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import type { IdempotencyOptions, IdempotencyStore, Reservation } from "@foodflow/common";

const isUniqueViolation = (err: unknown): boolean => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

/**
 * Postgres-backed store for payment_db; the protocol lives in @foodflow/common.
 * A near-copy of order-service's: the persistence is bound to each service's
 * generated client and database, so it is the one part that is not shared.
 * Here no handler completes a key inside a transaction (the unique order_id
 * is the referee, see schema.prisma), so complete() is the only completion.
 */
export class IdempotencyRepository implements IdempotencyStore {
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly opts: IdempotencyOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  async reserve(input: { customerId: string; key: string; fingerprint: string }): Promise<Reservation> {
    const { customerId, key, fingerprint } = input;
    // Two rounds at most: the second only runs when the first found a row that
    // had expired (or vanished) and removed it. Anything else returns.
    for (let round = 0; round < 2; round += 1) {
      const now = this.now();
      const leaseToken = randomUUID();
      try {
        const row = await this.db.idempotencyKey.create({
          data: { customerId, key, fingerprint, leaseToken, expiresAt: new Date(now.getTime() + this.opts.ttlMs) },
          select: { id: true },
        });
        return { kind: "reserved", id: row.id, leaseToken };
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }

      // Someone (maybe an earlier attempt of this very client) holds the key.
      const existing = await this.db.idempotencyKey.findUnique({ where: { customerId_key: { customerId, key } } });
      if (!existing) continue; // deleted between our INSERT and this read; try the INSERT again

      if (existing.expiresAt <= now) {
        // Stale row. Delete it by id AND expiry so we never delete a fresh re-reservation.
        await this.db.idempotencyKey.deleteMany({ where: { id: existing.id, expiresAt: existing.expiresAt } });
        continue;
      }
      if (existing.fingerprint !== fingerprint) return { kind: "mismatch" };
      if (existing.state === "COMPLETED") return { kind: "completed", status: existing.responseStatus ?? 500, body: existing.responseBody };

      // IN_PROGRESS. Honest in-flight work gets "busy"; an abandoned lease gets taken over.
      // The takeover is a compare-and-set on the OLD lease token so two retries cannot both win.
      const leaseDeadline = new Date(now.getTime() - this.opts.leaseMs);
      if (existing.updatedAt > leaseDeadline) return { kind: "in-progress" };
      const { count } = await this.db.idempotencyKey.updateMany({
        where: { id: existing.id, state: "IN_PROGRESS", leaseToken: existing.leaseToken },
        data: { leaseToken, updatedAt: now },
      });
      return count === 1 ? { kind: "reserved", id: existing.id, leaseToken } : { kind: "in-progress" };
    }
    return { kind: "in-progress" };
  }

  /** Called by the middleware once the response is out, for every outcome below 500. */
  async complete(id: string, leaseToken: string, status: number, body: unknown): Promise<boolean> {
    const { count } = await this.db.idempotencyKey.updateMany({
      where: { id, leaseToken, state: "IN_PROGRESS" },
      data: { state: "COMPLETED", responseStatus: status, responseBody: (body ?? Prisma.JsonNull) as Prisma.InputJsonValue },
    });
    return count === 1;
  }

  /** A 5xx or a crash is not an answer: drop the reservation so the client's retry gets a real attempt. */
  async release(id: string, leaseToken: string): Promise<boolean> {
    const { count } = await this.db.idempotencyKey.deleteMany({ where: { id, leaseToken, state: "IN_PROGRESS" } });
    return count === 1;
  }

  /** Housekeeping. Expired rows are ignored by reserve() anyway; this keeps the table small. */
  async sweepExpired(): Promise<number> {
    const { count } = await this.db.idempotencyKey.deleteMany({ where: { expiresAt: { lt: this.now() } } });
    return count;
  }
}
