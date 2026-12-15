import { randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import type { IdempotencyStore, Reservation } from "./idempotency.js";

export interface IdempotencyOptions {
  /** How long a completed key keeps replaying. Stripe uses 24 h; the client should mint a new key per attempt anyway. */
  ttlMs: number;
  /**
   * How long an IN_PROGRESS reservation is trusted. If the process that
   * reserved it died mid-checkout, the next retry takes the lease over after
   * this long instead of being told "in progress" until the key expires.
   * Must exceed the slowest honest checkout (all upstream timeouts × attempts).
   */
  leaseMs: number;
  now?: () => Date;
}

const isUniqueViolation = (err: unknown): boolean => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

/**
 * Postgres-backed store. Why Postgres and not Redis?
 *  - The reservation must be exactly-once under concurrency: the UNIQUE index
 *    on (customer_id, key) is that referee, and it is already there.
 *  - Completion happens INSIDE the order's transaction (see OrderRepository),
 *    which only works if the key lives in the same database as the order.
 *  - A replay is one primary-key lookup. A Redis cache in front of it would be
 *    a cache of a correctness decision, and we have just learnt what a cached
 *    decision without a TTL does (concepts, 5.1).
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

  /** Used for outcomes decided OUTSIDE the order transaction (4xx). Success is completed inside it by OrderRepository. */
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
