#!/bin/sh
# FoodFlow's Kafka topics, as code (Phase 6.1). Runs inside the broker image:
#   docker compose run --rm kafka-topics          (pnpm kafka:topics)
# Idempotent: --if-not-exists makes a second run a no-op, so it is safe before
# every release, like the migrate job. Auto-create is OFF on the broker (a typo
# in a producer would otherwise create a junk topic silently); this file is
# the only place a topic is born.
#
# One topic per PUBLISHING AGGREGATE, not per event type (ADR-034): every event
# about one order must sit in one ordered stream, so "order.created" and
# "order.cancelled" share foodflow.orders, keyed by orderId. The event type
# travels inside the message (envelope + header), defined in 6.2.
#
#   topic                 key            partitions  who writes          who reads
#   foodflow.orders       orderId        3           order-service       payment, delivery, notification, search
#   foodflow.payments     orderId (!)    3           payment-service     order, notification
#   foodflow.deliveries   orderId        3           delivery-service    order, notification
#   foodflow.restaurants  restaurantId   3           restaurant-service  search, menu
#   foodflow.menu         restaurantId   3           menu-service        search, cart
#   foodflow.users        userId         3           auth/user-service   notification
#
# payments is keyed by ORDER id, not payment id: order-service consumes it and
# must see "succeeded" and "refunded" for one order in the order they happened.
# Retry and dead-letter topics (<topic>.retry.<group>, <topic>.dlq.<group>)
# are 6.7's and are created there.
set -eu
BOOTSTRAP="${KAFKA_BOOTSTRAP:-kafka:9092}"
PARTITIONS="${KAFKA_TOPIC_PARTITIONS:-3}"   # must equal TOPIC_PARTITIONS in event-contracts (co-partitioning, ADR-037)
RETENTION_MS="${KAFKA_TOPIC_RETENTION_MS:-604800000}"   # 7 days: enough to replay a bad week
BIN=/opt/kafka/bin

for topic in foodflow.orders foodflow.payments foodflow.deliveries foodflow.restaurants foodflow.menu foodflow.users; do
  echo "== $topic"
  "$BIN/kafka-topics.sh" --bootstrap-server "$BOOTSTRAP" --create --if-not-exists \
    --topic "$topic" --partitions "$PARTITIONS" --replication-factor 1 \
    --config "retention.ms=$RETENTION_MS" --config cleanup.policy=delete
done

echo "== describe"
"$BIN/kafka-topics.sh" --bootstrap-server "$BOOTSTRAP" --describe --topic 'foodflow\..*' \
  | grep -E '^Topic: ' | sort
