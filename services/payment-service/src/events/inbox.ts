import type { FoodFlowEvent } from "@foodflow/event-contracts";
import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";

export type InboxOutcome = "handled" | "duplicate";

/**
 * How long a handled event id is remembered. It must be at least as long as
 * the broker can redeliver: a consumer group reset, or a republish from the
 * other service's outbox, can only bring back what the topic still holds,
 * and Kafka's default log retention is 7 days. Shorter than that and an old
 * replay would be "new" again.
 */
export const INBOX_KEEP_MS = 7 * 24 * 3_600_000;

/**
 * The inbox (6.6; ADR-039): the consumer-side half of ADR-011. Delivery is
 * at least once (the consumer commits its offset after the handler, the
 * relay marks after it publishes, a group can be rewound), so every event
 * may arrive again with the SAME id. `once` makes that harmless without
 * asking every handler to be clever:
 *
 *   INSERT the event id into processed_events ... ON CONFLICT DO NOTHING
 *   0 rows -> seen before: skip, touch nothing
 *   1 row  -> run the handler's effect WITH THIS TRANSACTION'S CLIENT
 *   commit both, or neither
 *
 * The row and the effect are one transaction, so there is no state in which
 * the effect happened and the id was not recorded (a redelivery would redo
 * it) or the id was recorded and the effect did not happen (a redelivery
 * would skip it forever). A handler that throws rolls the row back with its
 * half-done work, and the redelivery starts clean. Two deliveries at the same
 * instant (two instances after a rebalance) cannot both insert: the second
 * waits on the unique index until the first commits, then conflicts.
 *
 * What this does NOT cover: effects outside the database. The PSP refund a
 * handler makes is not rolled back by Postgres; it is safe because the PSP
 * call carries its own idempotency key (refund:<paymentId>, 5.6), so a redo
 * after a crash gets the same answer, not a second refund. Every external
 * effect needs a key like that; the inbox only guards the database.
 */
export class PrismaInbox {
  constructor(private readonly db: Db) {}

  async once(event: FoodFlowEvent, effect: (tx: Prisma.TransactionClient) => Promise<void>): Promise<InboxOutcome> {
    return this.db.$transaction(
      async (tx) => {
        const inserted = await tx.$executeRaw`INSERT INTO processed_events (event_id, type, key) VALUES (${event.id}::uuid, ${event.type}, ${event.key}) ON CONFLICT (event_id) DO NOTHING`;
        if (inserted === 0) return "duplicate";
        await effect(tx);
        return "handled";
      },
      // A handler may wait on the PSP; the default 5 s interactive-transaction timeout is too tight for that.
      { timeout: 15_000, maxWait: 5_000 },
    );
  }

  /** Forget ids handled before `olderThan`. Keep INBOX_KEEP_MS; see its note. */
  async prune(olderThan: Date): Promise<number> {
    const { count } = await this.db.processedEvent.deleteMany({ where: { handledAt: { lt: olderThan } } });
    return count;
  }
}
