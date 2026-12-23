import { EventContractError, parseEvent } from "@foodflow/event-contracts";
import type { Logger } from "@foodflow/logger";
import type { EventPublisher } from "./producer.js";

/**
 * One row of a service's outbox table: an event written in the SAME database
 * transaction as the state change it describes (ADR-011, built in 6.5).
 * `payload` is the whole envelope as it will be published; `id` is the
 * insertion order, which is the publish order.
 */
export interface OutboxRow {
  id: bigint | number | string;
  eventId: string;
  type: string;
  key: string;
  payload: unknown;
  createdAt: Date;
}

/** What one relay tick may do with the table, inside the lease. */
export interface OutboxBatch {
  /** The oldest unpublished rows, in insertion order. */
  fetch(limit: number): Promise<OutboxRow[]>;
  /** These rows have left; a crash before this commits republishes them (at-least-once, same event ids). */
  markPublished(ids: OutboxRow["id"][]): Promise<void>;
}

/**
 * The database side of the outbox, implemented per service with its own
 * Prisma client (each service owns its table). The relay never sees SQL.
 */
export interface OutboxStore {
  /**
   * Run `work` while this instance holds the relay LOCK for the database,
   * or resolve `{ held: false }` without calling it when another instance's
   * tick holds it right now. One tick at a time per database is what keeps
   * the publish order equal to the insertion order: N instances all polling
   * would otherwise race each other and interleave one order's facts. The
   * lock lasts one tick, so instances take turns; nothing is elected and
   * nothing has to be taken over when one dies.
   */
  withLease<T>(work: (batch: OutboxBatch) => Promise<T>): Promise<{ held: true; result: T } | { held: false }>;
  /** Delete rows published before `olderThan`. Returns how many. */
  prunePublished(olderThan: Date): Promise<number>;
}

export interface OutboxRelayOptions {
  store: OutboxStore;
  publisher: EventPublisher;
  logger: Logger;
  /** How long to sleep when the table is empty. Default 500 ms: the added latency of "publish after commit" through the outbox. */
  pollIntervalMs?: number;
  /** Rows per tick. Default 100. A full batch is followed by another tick at once. */
  batchSize?: number;
  /** Published rows are kept this long for inspection, then pruned. Default 24 h. */
  keepPublishedMs?: number;
  /** Warn when the oldest unpublished row has waited longer than this. Default 30 s. */
  lagWarnMs?: number;
}

export interface RelayTick {
  /** False when another instance holds the lease: nothing was looked at. */
  held: boolean;
  published: number;
  /** Rows fetched but not published in this tick (the first one failed, so the rest waited: order is kept). */
  remaining: number;
  /** The publish error that stopped the tick, if any. */
  failed?: unknown;
  /** Age of the oldest row still waiting after this tick, 0 when none. */
  oldestWaitingMs: number;
}

/**
 * The poller half of the transactional outbox pattern: reads what services
 * wrote in their transactions and publishes it, oldest first, marking each
 * batch as it goes.
 *
 *   - ORDER: rows are published in insertion order and a tick STOPS at the
 *     first failure, because the next row may be about the same order and
 *     publishing it first would reorder that order's story. The rest waits
 *     for the next tick.
 *   - AT LEAST ONCE: the mark is written after the publish. A crash between
 *     the two republishes the batch with the same event ids; consumers are
 *     idempotent by state (and dedupe by id from 6.6).
 *   - ONE TICK AT A TIME: a tick runs under the store's lock; an instance
 *     whose tick collides with another's skips it and tries again next poll.
 *     With N instances the work is simply shared, in turns.
 *   - POISON: a row that does not parse as an event (a bug in our own write)
 *     is logged at error and skipped, because an outbox that stalls forever
 *     on one row takes every later fact down with it.
 */
export class OutboxRelay {
  private readonly opts: Required<OutboxRelayOptions>;
  private readonly log: Logger;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<unknown> = Promise.resolve();
  private active = false;
  private failures = 0;
  private lastPrune = 0;

  constructor(opts: OutboxRelayOptions) {
    this.opts = { pollIntervalMs: 500, batchSize: 100, keepPublishedMs: 24 * 3_600_000, lagWarnMs: 30_000, ...opts };
    this.log = opts.logger.child({ component: "outbox-relay" });
  }

  /** One pass: take the lease, publish one batch, mark it. Safe to call by hand (tests, tools). */
  async runOnce(): Promise<RelayTick> {
    const outcome = await this.opts.store.withLease(async (batch) => {
      const rows = await batch.fetch(this.opts.batchSize);
      const done: OutboxRow["id"][] = [];
      let failed: unknown;
      for (const row of rows) {
        try {
          const event = parseEvent(row.payload);
          await this.opts.publisher.publish(event);
          done.push(row.id);
        } catch (err) {
          if (err instanceof EventContractError) {
            this.log.error({ err, outboxId: String(row.id), eventId: row.eventId, type: row.type }, "outbox row is not a valid event; skipped so the rows behind it can leave");
            done.push(row.id);
            continue;
          }
          failed = err;
          break;
        }
      }
      if (done.length > 0) await batch.markPublished(done);
      const oldest = rows[done.length];
      return {
        published: done.length,
        remaining: rows.length - done.length,
        ...(failed !== undefined ? { failed } : {}),
        oldestWaitingMs: oldest ? Math.max(0, Date.now() - oldest.createdAt.getTime()) : 0,
      };
    });

    if (!outcome.held) {
      this.log.debug("outbox tick skipped: another instance is relaying right now");
      return { held: false, published: 0, remaining: 0, oldestWaitingMs: 0 };
    }
    if (!this.active) {
      this.active = true;
      this.log.info("outbox relay active");
    }

    const tick = outcome.result;
    if (tick.failed !== undefined) {
      this.failures += 1;
      this.log.error({ err: tick.failed, published: tick.published, remaining: tick.remaining, consecutiveFailures: this.failures }, "outbox publish failed; the rest of the batch waits in order");
    } else {
      this.failures = 0;
      if (tick.published > 0) this.log.debug({ published: tick.published, remaining: tick.remaining }, "outbox rows published");
    }
    if (tick.oldestWaitingMs > this.opts.lagWarnMs) this.log.warn({ oldestWaitingMs: tick.oldestWaitingMs, remaining: tick.remaining }, "outbox is falling behind");

    if (Date.now() - this.lastPrune > 60_000) {
      this.lastPrune = Date.now();
      const pruned = await this.opts.store.prunePublished(new Date(Date.now() - this.opts.keepPublishedMs)).catch((err: unknown) => {
        this.log.warn({ err }, "outbox prune failed");
        return 0;
      });
      if (pruned > 0) this.log.info({ pruned }, "published outbox rows pruned");
    }
    return { held: true, ...tick };
  }

  /** Poll forever: at once again after a full batch, after a backoff on failure, after pollIntervalMs otherwise. */
  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async (): Promise<void> => {
      if (!this.running) return;
      let delay = this.opts.pollIntervalMs;
      try {
        const tick = await this.runOnce();
        if (tick.held && tick.failed === undefined && tick.remaining === 0 && tick.published === this.opts.batchSize) delay = 0;
        if (tick.failed !== undefined) delay = Math.min(this.opts.pollIntervalMs * 2 ** this.failures, 10_000);
      } catch (err) {
        this.log.error({ err }, "outbox relay tick failed");
        delay = Math.min(this.opts.pollIntervalMs * 4, 10_000);
      }
      if (this.running) this.timer = setTimeout(() => void (this.inFlight = loop()), delay);
    };
    this.inFlight = loop();
  }

  /** Stop polling and wait for the tick in flight, so no publish is cut off mid-batch. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.inFlight;
    this.log.info("outbox relay stopped");
  }
}
