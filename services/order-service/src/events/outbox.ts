import { EVENTS, type FoodFlowEvent } from "@foodflow/event-contracts";
import type { OutboxBatch, OutboxStore } from "@foodflow/kafka";
import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";

/** The client a transaction hands out, or the plain client for a row written on its own. */
export type Writer = Prisma.TransactionClient | Db;

/**
 * Write events into the outbox (6.5). Called INSIDE the transaction that
 * changes the state the events describe, with that transaction's client:
 * commit both or neither. The relay (OutboxRelay, @foodflow/kafka) publishes
 * them afterwards, oldest first. The event id is fixed here, so a row the
 * relay publishes twice (crash between publish and mark) carries the same id.
 */
export async function enqueue(tx: Writer, events: readonly FoodFlowEvent[]): Promise<void> {
  if (events.length === 0) return;
  await tx.outboxEvent.createMany({
    data: events.map((e) => ({ eventId: e.id, type: e.type, key: e.key, topic: EVENTS[e.type].topic, payload: e as unknown as Prisma.InputJsonValue })),
  });
}

/**
 * The relay lock: a transaction-scoped Postgres advisory lock, held for one
 * tick. A second instance whose tick collides gets false at once and skips
 * that tick; otherwise the instances take turns. No leader table, no
 * heartbeat, nothing to take over: a dead instance's transaction dies with
 * its connection and the lock goes with it. The key is arbitrary and private
 * to this database (every service has its own).
 */
const TAKE_LEASE = "SELECT pg_try_advisory_xact_lock(650001) AS locked";

/** The outbox table as the relay sees it. One transaction per tick: lease, read, publish, mark, commit. */
export class PrismaOutboxStore implements OutboxStore {
  constructor(private readonly db: Db) {}

  withLease<T>(work: (batch: OutboxBatch) => Promise<T>): Promise<{ held: true; result: T } | { held: false }> {
    return this.db.$transaction(
      async (tx): Promise<{ held: true; result: T } | { held: false }> => {
        const [row] = await tx.$queryRawUnsafe<Array<{ locked: boolean }>>(TAKE_LEASE);
        if (!row?.locked) return { held: false };
        const result = await work({
          fetch: (limit) => tx.outboxEvent.findMany({ where: { publishedAt: null }, orderBy: { id: "asc" }, take: limit }),
          markPublished: async (ids) => {
            await tx.outboxEvent.updateMany({ where: { id: { in: ids as bigint[] } }, data: { publishedAt: new Date() } });
          },
        });
        return { held: true, result };
      },
      // A batch of 100 publishes at a few ms each is well inside this; the
      // 10 s publish deadline (6.3) bounds a tick that hits a dead broker.
      { timeout: 60_000, maxWait: 5_000 },
    );
  }

  async prunePublished(olderThan: Date): Promise<number> {
    const { count } = await this.db.outboxEvent.deleteMany({ where: { publishedAt: { lt: olderThan } } });
    return count;
  }
}
