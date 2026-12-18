/**
 * Publish three real events for one order and read them back.
 *
 *   pnpm --filter @foodflow/kafka example
 *
 * Writes to the REAL foodflow.orders topic of the dev broker (retention 7 days),
 * so after running it, open Kafka UI (http://localhost:8080) -> Topics ->
 * foodflow.orders and find the three records, all on one partition, with the
 * headers the codec adds. Consumer group "example-reader" shows under
 * Consumers with lag 0 once this exits.
 */
import { randomUUID } from "node:crypto";
import { createEvent, TOPICS } from "@foodflow/event-contracts";
import { createLogger } from "@foodflow/logger";
import { createKafka, EventConsumer, EventProducer } from "../src/index.js";

const logger = createLogger({ serviceName: "kafka-example", level: process.env["LOG_LEVEL"] ?? "warn" }); // LOG_LEVEL=debug shows every kafkajs step
const kafka = createKafka({ clientId: "kafka-example", brokers: (process.env["KAFKA_BROKERS"] ?? "localhost:29092").split(","), logger });

const orderId = randomUUID();
const customerId = randomUUID();
const restaurantId = randomUUID();
const paymentId = randomUUID();
const source = "kafka-example";
const correlationId = `example-${Date.now()}`;

const events = [
  createEvent("order.created", {
    source,
    correlationId,
    data: {
      orderId,
      customerId,
      restaurantId,
      currency: "INR",
      subtotalMinor: 45000,
      deliveryFeeMinor: 3000,
      totalMinor: 48000,
      items: [{ itemId: randomUUID(), name: "Paneer tikka", priceMinor: 22500, quantity: 2, lineTotalMinor: 45000 }],
    },
  }),
  createEvent("order.paid", { source, correlationId, data: { orderId, customerId, restaurantId, paymentId, totalMinor: 48000, currency: "INR" } }),
  createEvent("order.accepted", { source, correlationId, data: { orderId, customerId, restaurantId, actor: "RESTAURANT_OWNER" } }),
];

const producer = new EventProducer(kafka, { logger });
await producer.connect();
for (const event of events) {
  const receipt = await producer.publish(event);
  console.log(`published ${event.type.padEnd(16)} key=${event.key} -> partition ${receipt.partition} offset ${receipt.offset}`);
}
await producer.disconnect();

const consumer = new EventConsumer(kafka, { groupId: "example-reader", topics: [TOPICS.orders], logger, fromBeginning: true });
const wanted = new Set(events.map((e) => e.id));
await new Promise<void>((resolve) => {
  const timer = setTimeout(() => {
    console.log("timed out waiting; the events are on the topic, check Kafka UI");
    resolve();
  }, 20_000);
  void consumer.start(async (event, ctx) => {
    if (!wanted.has(event.id)) return; // older runs' events, read because fromBeginning on a group that may be new
    console.log(`consumed  ${event.type.padEnd(16)} partition ${ctx.partition} offset ${ctx.offset} occurredAt ${event.occurredAt}`);
    wanted.delete(event.id);
    if (wanted.size === 0) {
      clearTimeout(timer);
      resolve();
    }
  });
});
await consumer.stop();
