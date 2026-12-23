export { createKafka, type Kafka, type KafkaConnectionOptions } from "./client.js";
export { EventProducer, PublishTimeoutError, type EventProducerOptions, type EventPublisher, type PublishReceipt } from "./producer.js";
export {
  EventConsumer,
  type Assignment,
  type ConsumeContext,
  type EventConsumerOptions,
  type EventHandler,
  type UndecodableMessage,
} from "./consumer.js";
export { encodeEvent, decodeValue, decodeHeaders, HEADER, MessageCodecError } from "./codec.js";
export { createTopics, deleteTopics, deleteGroups, partitionCounts, type TopicSpec } from "./admin.js";
export { partitionFor } from "./partition.js";
export { OutboxRelay, type OutboxBatch, type OutboxRelayOptions, type OutboxRow, type OutboxStore, type RelayTick } from "./outbox.js";
