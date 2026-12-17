import { EventContractError, parseEvent, type FoodFlowEvent } from "@foodflow/event-contracts";
import type { Logger } from "@foodflow/logger";
import type { Consumer, EachMessagePayload, Kafka } from "kafkajs";
import { decodeHeaders, decodeValue, MessageCodecError } from "./codec.js";

export interface ConsumeContext {
  topic: string;
  partition: number;
  offset: string;
  /** Broker timestamp of the record, epoch ms. Not the producer's occurredAt. */
  timestamp: number;
  headers: Record<string, string>;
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
}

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
 */
export class EventConsumer {
  private readonly consumer: Consumer;
  private readonly log: Logger;
  private readonly opts: EventConsumerOptions;
  private running = false;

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
  }

  async start(handler: EventHandler): Promise<void> {
    if (this.running) throw new Error("consumer already started");
    this.running = true;
    await this.consumer.connect();
    await this.consumer.subscribe({ topics: [...this.opts.topics], fromBeginning: this.opts.fromBeginning ?? false });
    await this.consumer.run({
      eachMessage: (payload) => this.handle(payload, handler),
    });
    this.log.info({ topics: this.opts.topics }, "consumer started");
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await this.consumer.disconnect();
    this.log.info("consumer stopped");
  }

  private async handle({ topic, partition, message }: EachMessagePayload, handler: EventHandler): Promise<void> {
    const ctx: ConsumeContext = {
      topic,
      partition,
      offset: message.offset,
      timestamp: Number(message.timestamp),
      headers: decodeHeaders(message.headers),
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
