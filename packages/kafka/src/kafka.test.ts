import { randomUUID } from "node:crypto";
import { createEvent, EventContractError, type FoodFlowEvent } from "@foodflow/event-contracts";
import { createLogger } from "@foodflow/logger";
import { Partitioners } from "kafkajs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTopics, deleteGroups, deleteTopics } from "./admin.js";
import { createKafka } from "./client.js";
import { EventConsumer, type ConsumeContext, type UndecodableMessage } from "./consumer.js";
import { EventProducer } from "./producer.js";

/**
 * These tests use the REAL broker (localhost:29092 from .env.test). Each
 * describe owns a throwaway topic (test.<name>.<random>, 3 partitions) and
 * throwaway groups, deleted at the end. The real foodflow.* topics are never
 * written: the producer is given a topicFor override that points at the
 * throwaway topic.
 */
const logger = createLogger({ serviceName: "kafka-tests", level: process.env["LOG_LEVEL"] ?? "silent", pretty: false });
const brokers = (process.env["KAFKA_BROKERS"] ?? "localhost:29092").split(",");
const kafka = createKafka({ clientId: "kafka-tests", brokers, logger });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function accepted(orderId: string): FoodFlowEvent {
  return createEvent("order.accepted", {
    data: { orderId, customerId: randomUUID(), restaurantId: randomUUID(), actor: "RESTAURANT_OWNER" },
    source: "kafka-tests",
  });
}

type Seen = { event: FoodFlowEvent; ctx: ConsumeContext };

/** A handler that records what it saw and resolves once `count` events arrived. */
function collector(count: number, onEach?: (e: FoodFlowEvent) => Promise<void>, only?: (e: FoodFlowEvent) => boolean) {
  const seen: Seen[] = [];
  let resolve!: () => void;
  const done = new Promise<void>((r) => (resolve = r));
  const handler = async (event: FoodFlowEvent, ctx: ConsumeContext) => {
    if (only && !only(event)) return; // other tests' events on the shared topic
    if (onEach) await onEach(event);
    seen.push({ event, ctx });
    if (seen.length >= count) resolve();
  };
  const wait = (ms = 25_000) =>
    Promise.race([
      done,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`only ${seen.length}/${count} events arrived in ${ms} ms`)), ms)),
    ]);
  return { seen, handler, wait };
}

/** One throwaway topic + producer per describe block. */
function harness(name: string) {
  const topic = `test.${name}.${randomUUID().slice(0, 8)}`;
  const groups: string[] = [];
  const consumers: EventConsumer[] = [];
  const producer = new EventProducer(kafka, { logger, topicFor: () => topic });

  const group = () => {
    const id = `test.${name}.${randomUUID().slice(0, 8)}`;
    groups.push(id);
    return id;
  };
  const consumer = (groupId: string, extra: { fromBeginning?: boolean; onUndecodable?: (b: UndecodableMessage) => Promise<void> } = {}) => {
    const c = new EventConsumer(kafka, { groupId, topics: [topic], logger, fromBeginning: true, ...extra });
    consumers.push(c);
    return c;
  };

  beforeAll(async () => {
    await createTopics(kafka, [{ topic, numPartitions: 3 }]);
    await producer.connect();
  });
  afterAll(async () => {
    await producer.disconnect();
    await Promise.all(consumers.map((c) => c.stop()));
    await deleteGroups(kafka, groups).catch(() => undefined);
    await deleteTopics(kafka, [topic]);
  });

  return { topic, producer, group, consumer };
}

describe("partitioner", () => {
  it("hashes keys exactly like the Java console producer did in the 6.1 lab (order-A -> 2, order-B -> 0, order-C -> 0)", () => {
    const partition = Partitioners.DefaultPartitioner();
    const partitionMetadata = [0, 1, 2].map((partitionId) => ({ partitionId, leader: 1, replicas: [1], isr: [1], partitionErrorCode: 0 }));
    const of = (key: string) => partition({ topic: "lab.orders", partitionMetadata, message: { key, value: "" } });
    expect([of("order-A"), of("order-B"), of("order-C")]).toEqual([2, 0, 0]);
  });
});

describe("publish and consume", () => {
  const h = harness("pubsub");

  it("same key -> same partition, in publish order; every group sees every event", async () => {
    const orderX = randomUUID();
    const orderY = randomUUID();
    const published: FoodFlowEvent[] = [];
    for (let i = 0; i < 5; i++) published.push(accepted(orderX));
    for (let i = 0; i < 3; i++) published.push(accepted(orderY));

    const receipts = [];
    for (const e of published) receipts.push(await h.producer.publish(e));
    expect(receipts.every((r) => r.topic === h.topic)).toBe(true);
    const xPartitions = new Set(receipts.slice(0, 5).map((r) => r.partition));
    expect(xPartitions.size).toBe(1);

    const a = collector(8);
    const b = collector(8);
    await h.consumer(h.group()).start(a.handler);
    await h.consumer(h.group()).start(b.handler);
    await Promise.all([a.wait(), b.wait()]);

    for (const seen of [a.seen, b.seen]) {
      const xs = seen.filter((s) => s.event.key === orderX);
      expect(xs.map((s) => s.event.id)).toEqual(published.slice(0, 5).map((e) => e.id));
      expect(new Set(xs.map((s) => s.ctx.partition)).size).toBe(1);
      const offsets = xs.map((s) => Number(s.ctx.offset));
      expect(offsets).toEqual([...offsets].sort((p, q) => p - q));
      expect(xs[0]?.ctx.headers["event-type"]).toBe("order.accepted");
    }
  });

  it("refuses an event that breaks its contract and sends nothing", async () => {
    const tampered = { ...accepted(randomUUID()), key: "some-other-id" } as FoodFlowEvent;
    await expect(h.producer.publish(tampered)).rejects.toMatchObject({ name: "EventContractError", code: "KEY_MISMATCH" });
    await expect(
      h.producer.publish({ ...accepted(randomUUID()), type: "order.teleported" } as unknown as FoodFlowEvent),
    ).rejects.toBeInstanceOf(EventContractError);
  });
});

describe("offsets", () => {
  const h = harness("offsets");

  it("a restarted group resumes after the last committed offset: nothing lost, nothing re-read", async () => {
    const groupId = h.group();
    const first = [accepted(randomUUID()), accepted(randomUUID()), accepted(randomUUID())];
    for (const e of first) await h.producer.publish(e);

    const c1 = collector(3);
    const consumer1 = h.consumer(groupId);
    await consumer1.start(c1.handler);
    await c1.wait();
    await consumer1.stop(); // a clean stop commits; a crash would not, and the 3 would come again (at-least-once)

    const later = [accepted(randomUUID()), accepted(randomUUID())];
    for (const e of later) await h.producer.publish(e);

    const c2 = collector(2);
    await h.consumer(groupId).start(c2.handler);
    await c2.wait();
    await sleep(1_500); // give any wrongly re-read event time to show up
    expect(c2.seen.map((s) => s.event.id).sort()).toEqual(later.map((e) => e.id).sort());
  });

  it("a brand-new group with fromBeginning=false sees only what is published after it joined", async () => {
    await h.producer.publish(accepted(randomUUID()));
    const c = collector(1);
    await h.consumer(h.group(), { fromBeginning: false }).start(c.handler);
    await sleep(4_000); // wait out the broker's initial rebalance delay so the group is really assigned
    const fresh = accepted(randomUUID());
    await h.producer.publish(fresh);
    await c.wait();
    expect(c.seen.map((s) => s.event.id)).toEqual([fresh.id]);
  });
});

describe("failure modes", () => {
  const h = harness("failures");

  it("skips a message that is not an event, reports it, and keeps going", async () => {
    const raw = kafka.producer({ allowAutoTopicCreation: false, createPartitioner: Partitioners.DefaultPartitioner });
    await raw.connect();
    const key = randomUUID();
    const unknownType = { ...accepted(key), type: "order.teleported" };
    await raw.send({
      topic: h.topic,
      acks: -1,
      messages: [
        { key, value: "this is not json" },
        { key, value: JSON.stringify(unknownType) },
      ],
    });
    await raw.disconnect();
    const good = accepted(key);
    await h.producer.publish(good);

    const bad: UndecodableMessage[] = [];
    const c = collector(1);
    await h.consumer(h.group(), { onUndecodable: async (b) => void bad.push(b) }).start(c.handler);
    await c.wait();

    expect(c.seen[0]?.event.id).toBe(good.id);
    expect(bad.map((b) => b.error.name)).toEqual(["MessageCodecError", "EventContractError"]);
    expect(bad[1]?.error).toMatchObject({ code: "UNKNOWN_EVENT_TYPE" });
    expect(bad[0]?.rawValue).toBe("this is not json");
    // all three share a key, so they share a partition and were seen in order
    expect(new Set([...bad.map((b) => b.ctx.partition), c.seen[0]?.ctx.partition]).size).toBe(1);
  });

  it("a handler that throws gets the same event again (at-least-once), and the next event waits behind it", async () => {
    const key = randomUUID();
    const first = accepted(key);
    const second = accepted(key);
    await h.producer.publish(first);
    await h.producer.publish(second);

    const attempts: string[] = [];
    const c = collector(
      2,
      async (e) => {
        attempts.push(e.id);
        if (e.id === first.id && attempts.filter((id) => id === first.id).length === 1) {
          throw new Error("simulated handler crash on first attempt");
        }
      },
      (e) => e.key === key,
    );
    await h.consumer(h.group()).start(c.handler);
    await c.wait();

    expect(attempts).toEqual([first.id, first.id, second.id]);
    expect(c.seen.map((s) => s.event.id)).toEqual([first.id, second.id]);
  });

  it("does not create a topic that topics.sh did not: publishing to an unknown topic fails", async () => {
    const impatient = createKafka({ clientId: "kafka-tests-impatient", brokers, logger, retry: { retries: 1, initialRetryTime: 100 } });
    const producer = new EventProducer(impatient, { logger, topicFor: () => "test.does.not.exist", publishTimeoutMs: 2_000 });
    await producer.connect();
    try {
      // kafkajs retries the unknown topic (it might appear) until the publish deadline cuts it off.
      await expect(producer.publish(accepted(randomUUID()))).rejects.toThrow(/topic|did not settle/i);
    } finally {
      await producer.disconnect();
    }
    const admin = kafka.admin();
    await admin.connect();
    try {
      expect(await admin.listTopics()).not.toContain("test.does.not.exist");
    } finally {
      await admin.disconnect();
    }
  });
});
