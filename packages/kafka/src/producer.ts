import { EventContractError, parseEvent, topicFor, type EventType, type FoodFlowEvent } from "@foodflow/event-contracts";
import type { Logger } from "@foodflow/logger";
import { Partitioners, type Kafka, type Producer } from "kafkajs";
import { encodeEvent } from "./codec.js";

export interface PublishReceipt {
  topic: string;
  partition: number;
  offset: string;
}

/**
 * What a service depends on to publish: the one method, so tests can record
 * events in memory and the service never imports kafkajs.
 */
export interface EventPublisher {
  publish(event: FoodFlowEvent): Promise<PublishReceipt>;
}

export class PublishTimeoutError extends Error {
  constructor(readonly eventId: string, readonly type: string, readonly timeoutMs: number) {
    super(`publish of ${type} ${eventId} did not settle within ${timeoutMs} ms`);
    this.name = "PublishTimeoutError";
  }
}

export interface EventProducerOptions {
  logger: Logger;
  /**
   * How long publish() waits for the broker before giving up with a
   * PublishTimeoutError. kafkajs keeps reconnecting for about a minute on its
   * own, which a request path cannot afford (the gateway answers 504 at 30 s
   * and the customer sees a failure for an order that exists). Default 10 s.
   * The send itself is not cancelled: if the broker returns later the record
   * may still land, which at-least-once consumers already tolerate.
   */
  publishTimeoutMs?: number;
  /**
   * Where an event type goes. Defaults to the contract's topic (topicFor) and
   * services must leave it so; tests use it to publish into a throwaway topic.
   */
  topicFor?: (type: EventType) => string;
}

/**
 * Publishes FoodFlow events. One instance per process, connected at startup.
 *
 * Guarantees and their price:
 *   acks=all      publish() resolves only after the broker has written the
 *                 record to every in-sync replica (one, in dev). A resolved
 *                 publish is a durable publish.
 *   idempotent    the broker drops a record the producer resent after a lost
 *                 ack, so a network blip cannot double a message. Requires
 *                 one in-flight request per connection, which costs
 *                 throughput we do not have yet and keeps per-key order
 *                 strict even under retries.
 *   no auto-create the broker refuses a topic that topics.sh did not create.
 *
 * What it does NOT guarantee: that the event is published at all if the
 * process dies between the database commit and publish(). That gap is the
 * outbox's job (6.5). Until then a caller publishes after commit and accepts
 * the window.
 */
export class EventProducer implements EventPublisher {
  private readonly producer: Producer;
  private readonly log: Logger;
  private readonly topicFor: (type: EventType) => string;
  private readonly publishTimeoutMs: number;

  constructor(kafka: Kafka, opts: EventProducerOptions) {
    this.log = opts.logger.child({ component: "event-producer" });
    this.topicFor = opts.topicFor ?? topicFor;
    this.publishTimeoutMs = opts.publishTimeoutMs ?? 10_000;
    this.producer = kafka.producer({
      idempotent: true,
      maxInFlightRequests: 1,
      allowAutoTopicCreation: false,
      // Bounded retries, on purpose. kafkajs warns at startup that this "may
      // invalidate EoS guarantees": with unlimited retries a publish to a dead
      // broker would never settle, and a caller (an HTTP request in 6.3, the
      // outbox sweep in 6.5) must get a failure it can act on. The dedup the
      // idempotent producer gives us within those attempts still holds; a
      // retry ABOVE this layer reuses the event id, so consumers can dedupe.
      // These bound the SEND retries; connecting to a dead broker is retried
      // by the client for about a minute, which is why publish() also has a
      // deadline (publishTimeoutMs).
      retry: { initialRetryTime: 300, maxRetryTime: 10_000, retries: 10 },
      // The Java-compatible murmur2 partitioner (kafkajs's "Default" since v2):
      // the same key lands on the same partition whether it came from this
      // process, the console producer, or a Java service. Named explicitly so
      // a future kafkajs default change cannot silently re-map every key.
      createPartitioner: Partitioners.DefaultPartitioner,
    });
  }

  async connect(): Promise<void> {
    await this.producer.connect();
    this.log.info("producer connected");
  }

  async disconnect(): Promise<void> {
    await this.producer.disconnect();
    this.log.info("producer disconnected");
  }

  /**
   * Validate and publish one event; resolve with where it landed.
   * Throws EventContractError for a bad event (caller's bug, nothing sent)
   * and kafkajs errors when the broker could not take it (caller decides:
   * fail the request, or in 6.5 leave it in the outbox for the next sweep).
   */
  private withDeadline<T>(event: FoodFlowEvent, send: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PublishTimeoutError(event.id, event.type, this.publishTimeoutMs)), this.publishTimeoutMs);
    });
    return Promise.race([send, deadline]).finally(() => clearTimeout(timer));
  }

  async publish(event: FoodFlowEvent): Promise<PublishReceipt> {
    // Re-parse rather than trust the type: a cast or a hand-built object
    // must not reach the wire. Cheap compared with a network round trip.
    let checked: FoodFlowEvent;
    try {
      checked = parseEvent(event);
    } catch (err) {
      if (err instanceof EventContractError) {
        this.log.error({ err, type: (event as { type?: unknown })?.type }, "refused to publish an event that breaks its contract");
      }
      throw err;
    }
    const topic = this.topicFor(checked.type);
    const [meta] = await this.withDeadline(checked, this.producer.send({ topic, acks: -1, messages: [encodeEvent(checked)] }));
    const receipt: PublishReceipt = {
      topic,
      partition: meta?.partition ?? -1,
      offset: meta?.baseOffset ?? "-1",
    };
    this.log.debug({ eventId: checked.id, type: checked.type, key: checked.key, ...receipt }, "event published");
    return receipt;
  }
}
