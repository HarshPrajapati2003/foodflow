# 06 – How one order's events flow through Kafka partitions (keyed by orderId)

Built in 6.4 (ADR-037) and fed by the outbox since 6.5 (ADR-038). The values below are real: the two
orderIds come from the 6.5 drill and the partition numbers were computed with `partitionFor` from
`@foodflow/kafka`, which runs the same Java-compatible murmur2 hash the producer uses.

| orderId (the record key)                 | murmur2 mod 3 (TOPIC_PARTITIONS) | if the topic had 4 partitions |
|------------------------------------------|----------------------------------|-------------------------------|
| `01a29725-3706-747c-9e1b-b54cdda6a940`   | **0**                            | 2                             |
| `01a29724-8944-767a-b2b4-6f5baabb64d0`   | **2**                            | 0                             |

The last column is why `TOPIC_PARTITIONS = 3` is a contract and not a tuning knob: change it and every
order moves to a different slot, and the orders and payments topics stop agreeing.

## The flow, one order (`01a29725-3706…`, partition 0)

```mermaid
flowchart TB
  subgraph OS["order-service — one transaction"]
    req["POST /orders"]
    row["orders row<br/>id 01a29725-3706…"]
    ob1["outbox row<br/>type order.created<br/>key 01a29725-3706…<br/>topic foodflow.orders"]
    req --> row --> ob1
  end

  subgraph relay1["OutboxRelay tick (500 ms, oldest first)"]
    pub1["EventProducer.publish<br/>record.key = utf8(key)<br/>partition = murmur2(key) mod 3 = 0"]
  end
  ob1 --> pub1

  subgraph TO["topic foodflow.orders (3 partitions)"]
    p0["p0 — offset 40 order.created 01a29725…<br/>offset 41 order.paid 01a29725…<br/>offset 42 order.rejected 01a29725…"]
    p1["p1 — other orders"]
    p2["p2 — offset 57 order.created 01a29724-8944…<br/>offset 58 order.paid 01a29724-8944…"]
  end
  pub1 --> p0

  subgraph G1["consumer group payment-service.orders"]
    ps1["payment-service-1 owns p0, p1"]
    ps2["payment-service-2 owns p2"]
  end
  p0 --> ps1
  p1 --> ps1
  p2 --> ps2

  subgraph PS["payment-service — one transaction per step"]
    chk["EventConsumer.handle:<br/>ctx.recordKey == event.key ? yes → handler"]
    pay["payments row + outbox rows<br/>payment.initiated key 01a29725-3706…<br/>payment.succeeded key 01a29725-3706…"]
    chk --> pay
  end
  ps1 --> chk

  subgraph relay2["OutboxRelay tick"]
    pub2["EventProducer.publish<br/>same bytes → murmur2 mod 3 = 0"]
  end
  pay --> pub2

  subgraph TP["topic foodflow.payments (3 partitions, co-partitioned)"]
    q0["p0 — offset 31 payment.initiated 01a29725…<br/>offset 32 payment.succeeded 01a29725…<br/>offset 33 payment.refunded 01a29725…"]
    q1["p1 — other orders"]
    q2["p2 — offset 44 payment.initiated 01a29724-8944…<br/>offset 45 payment.succeeded 01a29724-8944…"]
  end
  pub2 --> q0

  subgraph G2["consumer group order-service.payments"]
    os1["order-service-1 owns p0, p1, p2 (single instance)"]
  end
  q0 --> os1
  q1 --> os1
  q2 --> os1
  os1 -->|"order.paid, order.refunded… back into order-service's outbox"| ob1
```

## How to read it

1. **The key is chosen at creation.** `createEvent` derives `key` from `data.orderId` (the registry's key
   function). The string is stored in the outbox row, so a republish after a crash hashes to the same
   partition.
2. **The client hashes, not the broker.** `EventProducer` uses kafkajs's Java-compatible murmur2
   partitioner: `partition = murmur2(keyBytes) mod 3`. Both services run the same code on the same bytes,
   so `foodflow.orders` and `foodflow.payments` put the same orderId in the same slot: *co-partitioned*.
3. **Order lives inside a partition.** Offsets only grow. created (40), paid (41), rejected (42) can never
   be read in another order. Partition 2 is an independent line; order `01a29724-8944…` never waits for
   `01a29725…`.
4. **One group owns each partition once.** The `01a29725…` facts always reach whichever instance owns p0,
   so one process sees one order's whole story in sequence. Kill that instance and p0 moves to a survivor
   (a rebalance), which continues from the committed offset.
5. **The guard.** `EventConsumer.handle` compares the record key with `event.key`. A record keyed
   differently was placed by the wrong hash and may be out of order with the rest of its aggregate, so the
   consumer handles it but warns.

## See it live

```powershell
# every record on the orders topic: key, partition, offset (no payload)
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 --topic foodflow.orders --from-beginning --property print.key=true --property print.partition=true --property print.offset=true --property print.value=false --timeout-ms 8000

# who owns which partition right now, and the lag per partition
docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --describe --group payment-service.orders
```

Git Bash: prefix both with `MSYS_NO_PATHCONV=1` so `/opt/kafka` is not rewritten. Kafka UI
(http://localhost:8080) shows the same under Topics → foodflow.orders → Messages (filter by key) and
Consumers → payment-service.orders.
