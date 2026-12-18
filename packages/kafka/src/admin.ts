import type { Kafka } from "kafkajs";

export interface TopicSpec {
  topic: string;
  numPartitions?: number;
  configEntries?: { name: string; value: string }[];
}

/**
 * For TESTS and tools only. Production topics are created by
 * infrastructure/kafka/topics.sh (ADR-034); a service that creates its own
 * topics at startup is a service that can create a typo'd topic at startup.
 */
export async function createTopics(kafka: Kafka, specs: TopicSpec[]): Promise<void> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    await admin.createTopics({
      waitForLeaders: true,
      topics: specs.map((s) => ({
        topic: s.topic,
        numPartitions: s.numPartitions ?? 3,
        replicationFactor: 1,
        configEntries: s.configEntries ?? [],
      })),
    });
  } finally {
    await admin.disconnect();
  }
}

/**
 * How many partitions each topic has, straight from the broker. A consumer
 * that joins two topics by one key (order-service reads payments, payment-
 * service reads orders; later delivery too) can assert they are co-partitioned
 * at startup instead of discovering a silent ordering bug in production.
 */
export async function partitionCounts(kafka: Kafka, topics: readonly string[]): Promise<Record<string, number>> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const meta = await admin.fetchTopicMetadata({ topics: [...topics] });
    return Object.fromEntries(meta.topics.map((t) => [t.name, t.partitions.length]));
  } finally {
    await admin.disconnect();
  }
}

export async function deleteTopics(kafka: Kafka, topics: string[]): Promise<void> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    await admin.deleteTopics({ topics });
  } finally {
    await admin.disconnect();
  }
}

export async function deleteGroups(kafka: Kafka, groupIds: string[]): Promise<void> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    await admin.deleteGroups(groupIds);
  } finally {
    await admin.disconnect();
  }
}
