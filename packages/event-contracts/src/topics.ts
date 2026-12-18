/**
 * The topics FoodFlow publishes to. One per publishing aggregate (ADR-034).
 *
 * This list and infrastructure/kafka/topics.sh must agree: the script creates
 * them (topics are code, auto-create is off), this file is how services name
 * them. A typo here is a compile error, not a topic that silently never gets
 * read.
 */
export const TOPICS = {
  orders: "foodflow.orders",
  payments: "foodflow.payments",
  deliveries: "foodflow.deliveries",
  restaurants: "foodflow.restaurants",
  menu: "foodflow.menu",
  users: "foodflow.users",
} as const;

export type Topic = (typeof TOPICS)[keyof typeof TOPICS];

/**
 * Partitions per topic. Every FoodFlow topic has the same count, on purpose:
 * topics that share a key (orders and payments are both keyed by orderId)
 * then put the same key in the same partition index, so one consumer that
 * reads both sees one order's whole story in one ordered lane. That property
 * is called co-partitioning and it dies the moment the counts differ.
 *
 * Changing this number is a migration, not a config change: murmur2(key) mod
 * N moves most keys to other partitions, and during the move "before" and
 * "after" records of one order live in two lanes that two consumers may read
 * in either order. infrastructure/kafka/topics.sh reads the same value from
 * KAFKA_TOPIC_PARTITIONS; keep them equal (ADR-037).
 */
export const TOPIC_PARTITIONS = 3;

export const ALL_TOPICS: readonly Topic[] = Object.values(TOPICS);
