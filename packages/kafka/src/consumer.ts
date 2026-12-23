import { EventContractError, parseEvent, type FoodFlowEvent } from "@foodflow/event-contracts";
import type { Logger } from "@foodflow/logger";
import type { Consumer, EachMessagePayload, Kafka } from "kafkajs";
import { decodeHeaders, decodeValue, MessageCodecError } from "./codec.js";
import { partitionFor } from "./partition.js";

export interface ConsumeContext {
  topic: string;
  partition: number;
  offset: string;
  /** Broker timestamp of the record, epoch ms. Not the producer's occurredAt. */
  timestamp: number;
  headers: Record<string, string>;
  /**
   * The Kafka record key as the producer sent it. Normally equal to event.key
   * (the codec copies it), and that equality is what put the record on this
   * partition. When they differ the producer was not ours or was broken: the
   * event is still handed over (dropping a true fact is worse than reading it
   * out of order) and a warning is logged.
   */
  recordKey: string | null;
}

export type EventHandler = (event: FoodFlowEvent, ctx: ConsumeContext) => Promise<void>;

export interface UndecodableMessage {
  ctx: ConsumeContext;
  error: MessageCodecError | EventContractError;
  /** The raw value as text, for logs and for the DLQ in 6.7. */
  rawValue: string | null;
}

export interface EventConsumerOptions {
  /** The consumer group: one bookmark per partition per group. Name it after the service and the purpose. */
  groupId: string;
  /** Normally TOPICS.* from event-contracts. Plain strings are allowed so tests can read a throwaway topic. */
  topics: readonly string[];
  logger: Logger;
  /** Where a NEW group starts. true = earliest retained record; false (default) = only records after the group was created. */
  fromBeginning?: boolean;
  /**
   * Called for a message that cannot even be decoded or does not match any
   * contract. Default: log at error and skip it, because leaving it in place
   * would block its partition forever (every retry hits the same bytes).
   * 6.7 replaces the default with "write to the dead-letter topic".
   */
  onUndecodable?: (bad: UndecodableMessage) => Promise<void>;
  /**
   * How many partitions this instance works on at the same time (kafkajs's
   * partitionsConsumedConcurrently). Default 1: one event at a time, in
   * order, across every assigned partition. Set it to the topic's partition
   * count to get the parallelism a partition promises even inside one
   * process: ordering is per partition, so running partitions side by side
   * breaks nothing, while two orders no longer wait for each other's PSP
   * call. More than the assigned partitions buys nothing.
   */
  concurrency?: number;
}

/** topic -> partitions this member currently owns. Empty until the group has assigned something. */
export type Assignment = Record<string, number[]>;

/**
 * Reads FoodFlow events for one consumer group and hands each to a handler.
 *
 * Delivery semantics: AT LEAST ONCE. The offset is committed after the handler
 * returns (kafkajs commits resolved offsets at the end of each fetched batch,
 * and on a clean stop). If the process dies between "handler done" and
 * "commit", the same event is delivered again after restart. Every handler
 * must therefore be idempotent: the state machine's "already in that state
 * -> no-op" from Phase 5 is exactly that, and 6.6 adds an inbox for handlers
 * that have no natural no-op.
 *
 * A handler that throws stops its partition: kafkajs retries the message with
 * backoff, then crashes and restarts the consumer, which fetches the same
 * offset again. That is correct (nothing is lost) and dangerous (one poison
 * message halts every order that hashed to that partition). 6.7 adds the
 * retry topic and DLQ that turn "halt" into "park and continue".
 *
 * Crashes kafkajs gives up on: kafkajs restarts a crashed consumer only for
 * errors it calls retriable. A broker restart can surface a non-retriable one
 * (`KafkaJSGroupCoordinatorNotFound`, "Failed to find group coordinator",
 * when the group's coordinator moved while the broker was down) and then
 * kafkajs emits CRASH with restart=false and leaves the consumer stopped for
 * the life of the process: HTTP keeps answering, /health/live keeps passing,
 * and no event is ever read again. Seen in the 6.5 drill. So on such a crash
 * this class reconnects, resubscribes and reruns the consumer itself, with
 * exponential backoff, until stop() is called.
 */
export class EventConsumer {
  private readonly consumer: Consumer;
  private readonly log: Logger;
  private readonly opts: EventConsumerOptions;
  private running = false;
  private current: Assignment = {};
  private handler: EventHandler | undefined;
  private reviveTimer: NodeJS.Timeout | undefined;
  private reviveAttempt = 0;

  /**
   * What the group gave this member at the last rebalance. Partitions are
   * the unit of parallelism: with 3 partitions, a 4th instance in the group
   * sits idle, and when one instance leaves, its partitions move to the
   * survivors (a rebalance) without anyone being told.
   */
  get assignment(): Assignment {
    return this.current;
  }

  constructor(kafka: Kafka, opts: EventConsumerOptions) {
    this.opts = opts;
    this.log = opts.logger.child({ component: "event-consumer", groupId: opts.groupId });
    this.consumer = kafka.consumer({
      groupId: opts.groupId,
      allowAutoTopicCreation: false,
      // Faster failure detection than the 30 s default, at the cost of a
      // rebalance when a handler stalls longer than this without a heartbeat.
      sessionTimeout: 15_000,
      heartbeatInterval: 3_000,
    });
    // Membership is invisible unless logged: these are the lines to read when
    // "the consumer is up but nothing happens" (it may own no partition) or
    // "events are slow" (the group rebalanced and paused everyone meanwhile).
    const ev = this.consumer.events;
    this.consumer.on(ev.GROUP_JOIN, ({ payload }) => {
      this.current = payload.memberAssignment;
      this.log.info(
        { memberId: payload.memberId, leader: payload.isLeader, protocol: payload.groupProtocol, assignment: payload.memberAssignment },
        "joined consumer group",
      );
    });
    this.consumer.on(ev.REBALANCING, ({ payload }) => this.log.info({ memberId: payload.memberId }, "group rebalancing: partitions are being reassigned"));
    this.consumer.on(ev.CRASH, ({ payload }) => {
      this.log.error({ err: payload.error, restart: payload.restart }, "consumer crashed");
      if (!payload.restart) this.revive();
    });
  }

  async start(handler: EventHandler): Promise<void> {
    if (this.running) throw new Error("consumer already started");
    this.running = true;
    this.handler = handler;
    await this.run();
    this.log.info({ topics: this.opts.topics }, "consumer started");
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.current = {};
    if (this.reviveTimer) {
      clearTimeout(this.reviveTimer);
      this.reviveTimer = undefined;
    }
    await this.consumer.disconnect();
    this.log.info("consumer stopped");
  }

  /** connect + subscribe + run: the whole start sequence, reused by revive() after a crash kafkajs abandoned. */
  private async run(): Promise<void> {
    const handler = this.handler;
    if (!handler) throw new Error("no handler");
    await this.consumer.connect();
    await this.consumer.subscribe({ topics: [...this.opts.topics], fromBeginning: this.opts.fromBeginning ?? false });
    await this.consumer.run({
      partitionsConsumedConcurrently: this.opts.concurrency ?? 1,
      eachMessage: (payload) => this.handle(payload, handler),
    });
  }

  /**
   * kafkajs emitted CRASH with restart=false: it disconnected the consumer and
   * will not try again. Try again ourselves, later, with backoff (1 s, 2 s, 4 s
   * ... capped at 30 s), as long as nobody called stop(). The offsets are in
   * the broker, so a revived consumer carries on where the crashed one left
   * off; nothing is lost, only delayed.
   */
  private revive(): void {
    if (!this.running || this.reviveTimer) return;
    const delayMs = Math.min(1_000 * 2 ** this.reviveAttempt, 30_000);
    this.reviveAttempt += 1;
    this.current = {};
    this.log.warn({ delayMs, attempt: this.reviveAttempt }, "kafkajs will not restart the consumer; restarting it ourselves");
    this.reviveTimer = setTimeout(() => {
      this.reviveTimer = undefined;
      if (!this.running) return;
      this.run().then(
        () => {
          this.reviveAttempt = 0;
          this.log.info({ topics: this.opts.topics }, "consumer restarted after a crash kafkajs abandoned");
        },
        (err: unknown) => {
          this.log.error({ err }, "consumer restart failed");
          this.revive();
        },
      );
    }, delayMs);
    this.reviveTimer.unref();
  }

  private async handle({ topic, partition, message }: EachMessagePayload, handler: EventHandler): Promise<void> {
    const ctx: ConsumeContext = {
      topic,
      partition,
      offset: message.offset,
      timestamp: Number(message.timestamp),
      headers: decodeHeaders(message.headers),
      recordKey: message.key?.toString("utf8") ?? null,
    };

    let event: FoodFlowEvent;
    try {
      event = parseEvent(decodeValue(message));
    } catch (err) {
      if (err instanceof MessageCodecError || err instanceof EventContractError) {
        await this.undecodable({ ctx, error: err, rawValue: message.value?.toString("utf8") ?? null });
        return; // returning resolves the offset: the message is skipped on purpose
      }
      throw err;
    }

    const log = this.log.child({ eventId: event.id, type: event.type, key: event.key, partition, offset: message.offset });
    if (ctx.recordKey !== event.key) {
      log.warn(
        { recordKey: ctx.recordKey, expectedPartition: partitionFor(event.key) },
        "record key differs from the event key: this event was partitioned by the wrong key and may be out of order with the rest of its aggregate",
      );
    }
    try {
      await handler(event, ctx);
      log.debug("event handled");
    } catch (err) {
      log.error({ err }, "handler failed; the message will be redelivered");
      throw err;
    }
  }

  private async undecodable(bad: UndecodableMessage): Promise<void> {
    if (this.opts.onUndecodable) {
      await this.opts.onUndecodable(bad);
      return;
    }
    this.log.error(
      { err: bad.error, code: "code" in bad.error ? bad.error.code : undefined, ...bad.ctx, rawValue: bad.rawValue?.slice(0, 500) },
      "skipping a message that is not a valid FoodFlow event",
    );
  }
}
