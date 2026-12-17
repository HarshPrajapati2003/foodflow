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

export const ALL_TOPICS: readonly Topic[] = Object.values(TOPICS);
