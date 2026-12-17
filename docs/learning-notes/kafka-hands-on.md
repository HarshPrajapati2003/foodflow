# Kafka hands-on (Phase 6.1)

A lab you run at the command line against the broker in `docker compose`. Every experiment below was run and
the output shown is real (trimmed). Concepts are in [concepts.md](concepts.md#phase-61-kafka-concepts-hands-on);
this file is the "do it" side.

All commands run **inside the broker container**, so they look the same on Windows and Linux:

```powershell
# PowerShell (recommended on Windows: no path mangling)
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list
```

```bash
# Git Bash: MSYS rewrites /opt/... into a Windows path; turn that off for the call
MSYS_NO_PATHCONV=1 docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list
# Linux / macOS: as PowerShell, no prefix needed
```

To save typing, open one shell in the container and stay there for the whole lab:

```powershell
docker compose exec kafka sh
cd /opt/kafka/bin
```

Everything below assumes that shell (`./kafka-topics.sh ...`). Kafka UI at http://localhost:8080 shows the same
facts with pictures; use it to check yourself after each step.

## 0. FoodFlow's topics are code

```sh
# from the host, once:  pnpm kafka:topics        (= docker compose run --rm kafka-topics)
./kafka-topics.sh --bootstrap-server localhost:9092 --describe --topic 'foodflow\..*' | grep '^Topic:'
```

```
Topic: foodflow.deliveries   PartitionCount: 3  ReplicationFactor: 1  Configs: cleanup.policy=delete,retention.ms=604800000
Topic: foodflow.menu         ...
Topic: foodflow.orders       ...
Topic: foodflow.payments     ...
Topic: foodflow.restaurants  ...
Topic: foodflow.users        ...
```

Run `pnpm kafka:topics` twice: the second run prints the same six lines and creates nothing (`--if-not-exists`).
The broker also warns that names mixing `.` and `_` can collide in metric names; ours use only `.`.

The lab uses throwaway `lab.*` topics so the real ones stay empty.

## 1. Keys decide partitions; order is kept per key

```sh
./kafka-topics.sh --bootstrap-server localhost:9092 --create --topic lab.orders --partitions 3 --replication-factor 1

printf 'order-A:created\norder-B:created\norder-C:created\norder-A:paid\norder-B:paid\norder-A:accepted\norder-C:paid\norder-B:rejected\norder-A:delivered\n' \
 | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic lab.orders --property parse.key=true --property key.separator=:

./kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic lab.orders --from-beginning \
  --property print.key=true --property print.partition=true --property print.offset=true --timeout-ms 4000
```

```
Partition:0  Offset:0  order-B  created
Partition:0  Offset:1  order-C  created
Partition:0  Offset:2  order-B  paid
Partition:0  Offset:3  order-C  paid
Partition:0  Offset:4  order-B  rejected
Partition:2  Offset:0  order-A  created
Partition:2  Offset:1  order-A  paid
Partition:2  Offset:2  order-A  accepted
Partition:2  Offset:3  order-A  delivered
```

What to see: every `order-A` message is on partition 2, in the order produced, with consecutive offsets. Offsets
are per partition (both start at 0). Three keys landed on only two partitions: the partition is a hash of the key,
not a round-robin, so partition 1 is empty. With real UUIDs the spread evens out; with three keys it does not.

## 2. No key: not round-robin either

```sh
./kafka-topics.sh --bootstrap-server localhost:9092 --create --topic lab.nokey --partitions 3 --replication-factor 1
for i in 1 2 3 4 5 6; do printf "event-$i\n" | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic lab.nokey; done
./kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic lab.nokey --from-beginning --property print.partition=true --timeout-ms 4000
```

```
Partition:0  event-4
Partition:1  event-3
Partition:1  event-6
Partition:2  event-1
Partition:2  event-2
Partition:2  event-5
```

The default partitioner for keyless messages is *sticky*: it fills a batch on one partition, then moves. Fine
for logs and metrics; wrong for anything whose order matters. In FoodFlow every event has a key.

## 3. A consumer group with two members

Open **two more** container shells (`docker compose exec kafka sh`) and start one consumer in each:

```sh
./kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic lab.orders --group lab-group --property print.key=true --property print.partition=true
```

Back in the first shell, after a few seconds:

```sh
./kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group lab-group
```

```
TOPIC       PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG  CONSUMER-ID
lab.orders  0          5               5               0    console-consumer-d007f28d-...
lab.orders  1          0               0               0    console-consumer-d007f28d-...
lab.orders  2          4               4               0    console-consumer-d51b96d0-...
```

One member owns partitions 0 and 1, the other owns 2. Now produce and watch which shell prints what:

```sh
printf 'order-A:refund_requested\norder-B:refund_requested\norder-C:accepted\norder-A:refunded\n' \
 | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic lab.orders --property parse.key=true --property key.separator=:
```

```
consumer 1:  Partition:2  order-A  refund_requested      consumer 2:  Partition:0  order-B  refund_requested
             Partition:2  order-A  refunded                           Partition:0  order-C  accepted
```

Every event for `order-A` reaches the same member. Start a third consumer in the group and describe again: it
gets partition 1 (currently empty), and a fourth would get nothing. Partitions are the parallelism limit.

Note the group started at the END of the topic (`CURRENT-OFFSET 5` on partition 0 before anything new was
produced): a new group's default is `auto.offset.reset=latest`. A service that must see history sets
`earliest` on its first start.

## 4. Consumers dead, producer alive: lag

Stop both consumers (Ctrl+C), then produce five more messages and describe the group:

```sh
printf 'order-A:x1\norder-B:x2\norder-C:x3\norder-A:x4\norder-B:x5\n' | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic lab.orders --property parse.key=true --property key.separator=:
./kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group lab-group
```

```
TOPIC       PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG
lab.orders  0          7               10              3
lab.orders  1          0               0               0
lab.orders  2          6               8               2
```

Nothing failed, nothing was lost, no producer noticed: the messages sit in the log and `LAG` counts them. This
number is the first thing to graph in Phase 10. (The `CONSUMER-ID` column is empty: the group has no members.)

## 5. One consumer back: it resumes from the committed offset

```sh
./kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic lab.orders --group lab-group --property print.key=true --property print.partition=true --timeout-ms 5000
./kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group lab-group
```

```
Partition:0  order-B  x2          ...then LAG 0 on every partition
Partition:0  order-C  x3
Partition:0  order-B  x5
Partition:2  order-A  x1
Partition:2  order-A  x4
```

Exactly the five it missed, not the history before them. The bookmark is per group and per partition, and it
lives in Kafka (`__consumer_offsets`), not in the consumer.

## 6. Replay: reset the group's bookmark

The group must have no active members.

```sh
./kafka-consumer-groups.sh --bootstrap-server localhost:9092 --group lab-group --topic lab.orders --reset-offsets --to-earliest --execute
./kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic lab.orders --group lab-group --property print.key=true --timeout-ms 5000 | wc -l
```

```
18        (10 on partition 0 + 8 on partition 2: the entire history, delivered again)
```

`--to-earliest`, `--to-offset`, `--to-datetime 2026-12-17T06:00:00.000`, `--shift-by -5`: every form of "read it
again". It is the superpower of a log, and it is why every handler in FoodFlow is idempotent by state: a replay
must be boring.

## 7. Compaction: a table, not a history

```sh
./kafka-topics.sh --bootstrap-server localhost:9092 --create --topic lab.compact --partitions 1 --replication-factor 1 \
  --config cleanup.policy=compact --config segment.ms=100 --config min.cleanable.dirty.ratio=0.01 --config delete.retention.ms=100 --config min.compaction.lag.ms=0
printf 'r1:open\nr2:open\n'          | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic lab.compact --property parse.key=true --property key.separator=:
printf 'r1:closed\n'                 | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic lab.compact --property parse.key=true --property key.separator=:
printf 'r1:open-again\nr2:closed\n'  | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic lab.compact --property parse.key=true --property key.separator=:
printf 'r3:open\n'                   | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic lab.compact --property parse.key=true --property key.separator=:
./kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic lab.compact --from-beginning --property print.key=true --timeout-ms 3000
```

Immediately: all six writes are there. Wait 20 seconds (the cleaner wakes every 15 s), write one more message so
the active segment rolls, and read again:

```
r1  open-again
r2  closed
r3  open
r3  open        <- the active segment is never compacted; the duplicate is "not yet", not "never"
```

Older values per key are gone; the latest survives forever. That is a changelog of current state (a restaurant's
open/closed, a menu item's price for the search read model), and it is the wrong policy for an order's history,
where every step matters. Those tiny `segment.ms` / `dirty.ratio` settings exist only to make the cleaner act within
the lab; never set them in anger.

## 8. Auto-create is off

```sh
printf 'order-Z:created\n' | ./kafka-console-producer.sh --bootstrap-server localhost:9092 --topic foodflow.ordres --producer-property max.block.ms=3000 --property parse.key=true --property key.separator=:
./kafka-topics.sh --bootstrap-server localhost:9092 --list | grep ordres
```

```
WARN ... {foodflow.ordres=UNKNOWN_TOPIC_OR_PARTITION}
... TimeoutException: Topic foodflow.ordres not present in metadata after 3000 ms
(nothing listed)
```

With auto-create on, that typo would have become a real topic with 3 partitions and no readers, and the producer
would have been happy. Off, the producer fails and the typo is found in the first test.

## 9. Clean up

```sh
./kafka-consumer-groups.sh --bootstrap-server localhost:9092 --delete --group lab-group
./kafka-topics.sh --bootstrap-server localhost:9092 --delete --topic 'lab\..*'
./kafka-get-offsets.sh --bootstrap-server localhost:9092 --topic-partitions 'foodflow\..*'     # every real partition still at 0
```

## Questions to answer before 6.2

1. `foodflow.payments` is keyed by `orderId`, not `paymentId`. Using experiment 1, explain what could go wrong if
   it were keyed by `paymentId` and one order had two payment attempts.
2. In experiment 3, the group started at the end of the topic. Which FoodFlow consumer must start at `earliest` on
   its very first deployment, and which may start at `latest`?
3. After experiment 6, every handler received every message twice. Pick one handler from Phase 5 (payment report,
   refund) and explain, line by line, why the second delivery is harmless.
