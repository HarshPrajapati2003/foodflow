# The Complete Order Lifecycle

## 1. Order state machine

Owned by **Order Service**. Every transition is recorded in `order_status_history` and guarded by optimistic
locking (`version` column) so two concurrent events cannot both win.

```mermaid
stateDiagram-v2
  [*] --> CREATED : POST /orders (idempotent)
  CREATED --> PAYMENT_PENDING : order.created published
  PAYMENT_PENDING --> PAID : payment.succeeded
  PAYMENT_PENDING --> PAYMENT_FAILED : payment.failed
  PAYMENT_FAILED --> [*]

  PAID --> ACCEPTED : order.accepted (restaurant)
  PAID --> REJECTED : order.rejected / acceptance timeout
  REJECTED --> REFUND_PENDING : compensation
  REFUND_PENDING --> REFUNDED : payment.refunded
  REFUNDED --> [*]

  ACCEPTED --> PREPARING : restaurant marks preparing
  PREPARING --> READY_FOR_PICKUP : restaurant marks ready
  ACCEPTED --> PARTNER_ASSIGNED : delivery.assigned (can happen in parallel with preparing)
  PREPARING --> PARTNER_ASSIGNED : delivery.assigned
  READY_FOR_PICKUP --> PARTNER_ASSIGNED : delivery.assigned
  PARTNER_ASSIGNED --> PICKED_UP : delivery.picked_up
  PICKED_UP --> DELIVERED : delivery.delivered
  DELIVERED --> [*]

  CREATED --> CANCELLED : customer cancel
  PAYMENT_PENDING --> CANCELLED : customer cancel (race with payment!)
  PAID --> CANCELLED : customer cancel → refund
  ACCEPTED --> CANCELLED : customer cancel (restaurant policy) → refund
  CANCELLED --> REFUND_PENDING : if money was taken
```

Where we are (Milestone 6.3): the payment edges are live and driven by events (payment-service publishes
`payment.initiated` before charging and `payment.succeeded` / `payment.failed` after; order-service applies them
as the SYSTEM actor, idempotent by state, and publishes `order.paid` / `order.payment_failed`), so are
PAID → ACCEPTED / REJECTED by the restaurant owner and the acceptance timeout (SYSTEM rejects after
`ACCEPT_TIMEOUT_SECONDS`), and so is the compensation: REJECTED → REFUND_PENDING and CANCELLED → REFUND_PENDING
are written by SYSTEM as the intent, the fact (`order.rejected` / `order.cancelled` carrying the payment id) is
published, payment-service refunds on hearing it and publishes `payment.refunded`, and REFUND_PENDING → REFUNDED
records the outcome (amount and refund reference, or "nothing to refund" when `payment.failed` arrives instead).
Since 6.5 the intent, its history rows and the request are one transaction, the request being a row in the
outbox table that the relay publishes; no sweep remains. Since 6.6 every event a service consumes is recorded in
its `processed_events` inbox inside the handler's own transaction, so a redelivered event (same id) is skipped and
the by-state idempotency only has to cover logical repeats. Every state the diagram draws before the
kitchen (PREPARING onwards) is now reachable. Since 6.4 the ordering these edges rely on is explicit: every
event about one order is keyed by its orderId, `foodflow.orders` and `foodflow.payments` have the same partition
count (co-partitioned), so one consumer instance sees one order's whole story in one ordered lane even when the
service runs as several instances (ADR-037).

Note: `PARTNER_ASSIGNED` and `PREPARING`/`READY_FOR_PICKUP` are really two parallel sub-states (kitchen progress
and logistics progress). We model a single primary `status` for the customer plus a separate `delivery_status`
column. That avoids a combinatorial explosion of states.

## 2. Happy path, step by step

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer (React)
  participant N as Nginx
  participant G as API Gateway
  participant CART as Cart Svc (Redis)
  participant MENU as Menu Svc
  participant O as Order Svc
  participant ODB as order_db
  participant K as Kafka
  participant P as Payment Svc
  participant PSP as Mock PSP
  participant R as Restaurant Svc
  participant D as Delivery Svc
  participant NT as Notification Svc

  C->>N: POST /api/orders  (Idempotency-Key: uuid)
  N->>G: proxy (round-robin)
  G->>G: verify JWT, rate-limit, add x-user-id
  G->>O: POST /orders
  O->>O: idem key seen? → return existing order
  O->>CART: GET cart snapshot
  O->>MENU: POST /menu/validate (prices, availability) [timeout 500ms, circuit breaker]
  MENU-->>O: validated line items + authoritative prices
  O->>ODB: BEGIN; INSERT order (CREATED); INSERT items; INSERT outbox(order.created); COMMIT
  O-->>G: 202 Accepted { orderId, status: PAYMENT_PENDING }
  G-->>C: 202 (UI shows "Processing payment…")
  O->>CART: DELETE cart (best-effort)

  Note over O,K: Outbox relay (polling or CDC/Debezium) publishes
  O->>K: order.created  (key = orderId)

  K->>P: order.created
  P->>P: already processed? (processed_events) → skip
  P->>PSP: charge(amount, idempotencyKey = orderId) [timeout, retry, breaker]
  PSP-->>P: success
  P->>P: INSERT payment + outbox(payment.succeeded) in one tx
  P->>K: payment.succeeded

  par fan-out
    K->>O: payment.succeeded → status PAID, publish via Redis Pub/Sub to WebSocket
    K->>R: payment.succeeded → show in restaurant dashboard, start 5-min acceptance timer
    K->>NT: payment.succeeded → email "Order confirmed"
  end

  R->>K: order.accepted
  par
    K->>O: → ACCEPTED
    K->>D: → find nearest online partner (Redis GEO), lock, assign
    K->>NT: → "Restaurant accepted"
  end
  D->>K: delivery.assigned
  R->>K: order.ready_for_pickup
  D->>K: delivery.picked_up
  D->>K: delivery.delivered
  K->>O: → DELIVERED, order.completed
  K->>NT: → "Enjoy your meal"
```

## 3. Where it can break (and what we build for each)

| Step | Failure | Mechanism | Phase |
|---|---|---|---|
| 1 | Double-click → two POSTs | `Idempotency-Key` header + unique index + Redis short-circuit | 5 |
| 7 | Menu Service slow/down | Timeout + circuit breaker; fail fast with 503 | 9 |
| 8 | Order DB commit OK, then crash before Kafka publish | Transactional Outbox: event is in the same transaction as the order | 6 |
| 12 | Kafka unavailable | Outbox keeps rows; relay retries; API still returns 202 | 6 |
| 14 | Same `order.created` delivered twice | `processed_events` table + `payments.order_id UNIQUE` | 6 |
| 15 | PSP takes 30 s | Per-call timeout (3 s), retry with exponential backoff + jitter, breaker | 9 |
| 15 | PSP charged but Payment Svc crashed before writing | On restart: query PSP by idempotency key, reconcile | 9 |
| 18 | Payment succeeded but Order Service never receives it | Consumer group offsets: event is still in Kafka; Order Svc consumes on restart | 6 |
| 18 | Customer cancels while PAYMENT_PENDING | Saga race: Order marks CANCELLED; if `payment.succeeded` arrives later → compensate with refund | 5/9 |
| 20 | Restaurant never responds | Acceptance timeout job → `order.rejected` → refund | 5 |
| 22 | No partner available | Expanding radius retries → `delivery.unassignable` → cancel + refund | 9 |
| any | Notification Svc down | Events wait in Kafka; retry topic; DLQ | 6 |
| any | Consumer processes slowly | Consumer lag metric → alert → add partitions/consumers | 10 |
| any | Events out of order | Partition by `orderId` (ordering guaranteed per key); state machine rejects impossible transitions | 6 |

## 4. Saga style: choreography, with Order Service as the state keeper

- **Choreography** (what we use): each service reacts to events and emits new ones. No central brain. Simple,
  loosely coupled, matches the Kafka-first flow above.
- **Orchestration** (alternative): Order Service explicitly commands "charge", "accept", "assign" and waits for
  replies. Easier to see the whole flow in one place; harder to keep the orchestrator from becoming a god service.

We use choreography for the forward path and implement **compensation** (refund on reject/cancel/unassignable) the
same way. In Phase 9 we will discuss where orchestration would have been cleaner, so you can argue both sides in an
interview.
