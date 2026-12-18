import { TOPIC_PARTITIONS } from "@foodflow/event-contracts";
import { Partitioners } from "kafkajs";

const partitioner = Partitioners.DefaultPartitioner();

/**
 * The partition a key lands on, computed exactly as the producer computes it
 * (Java-compatible murmur2, ADR-035), without touching the broker.
 *
 * Why anyone would want to know: ordering in Kafka is per partition, so "all
 * events of order X are in order" is only true because every one of them
 * hashes to the same partition. This lets a test, a drill or a support tool
 * answer "which partition holds order X?" and "will foodflow.orders and
 * foodflow.payments put X in the same slot?" (yes, iff both topics have the
 * same partition count: that is what "co-partitioned" means).
 *
 * The answer changes if the partition count changes, which is why
 * TOPIC_PARTITIONS is a contract and not a tuning knob (ADR-037).
 */
export function partitionFor(key: string, numPartitions: number = TOPIC_PARTITIONS): number {
  const partitionMetadata = Array.from({ length: numPartitions }, (_, partitionId) => ({
    partitionId,
    leader: 1,
    replicas: [1],
    isr: [1],
    partitionErrorCode: 0,
  }));
  return partitioner({ topic: "", partitionMetadata, message: { key, value: null } });
}
