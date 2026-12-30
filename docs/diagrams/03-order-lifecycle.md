# 03 – Order Lifecycle

## State machine (as built through Phase 5.6)

Every edge is a row in `TRANSITIONS` (services/order-service/src/orders/transitions.ts) and a row in
`order_status_history` when taken. Labels name the actor and, in Phase 6, the event that carries the fact.

```mermaid
stateDiagram-v2
  [*] --> CREATED : customer checkout
  CREATED --> PAYMENT_PENDING : SYSTEM, payment attached
  PAYMENT_PENDING --> PAID : SYSTEM, payment.succeeded
  PAYMENT_PENDING --> PAYMENT_FAILED : SYSTEM, payment.failed
  PAID --> ACCEPTED : owner
  PAID --> REJECTED : owner, or SYSTEM after the acceptance timeout
  REJECTED --> REFUND_PENDING : SYSTEM, refund owed (intent)
  CANCELLED --> REFUND_PENDING : SYSTEM, if a payment is attached
  REFUND_PENDING --> REFUNDED : SYSTEM, payment.refunded (or nothing to refund)
  ACCEPTED --> PREPARING : owner (Phase 7)
  PREPARING --> READY_FOR_PICKUP : owner (Phase 7)
  ACCEPTED --> PARTNER_ASSIGNED : SYSTEM, delivery.assigned (Phase 8)
  PREPARING --> PARTNER_ASSIGNED : SYSTEM, delivery.assigned
  READY_FOR_PICKUP --> PARTNER_ASSIGNED : SYSTEM, delivery.assigned
  PARTNER_ASSIGNED --> PICKED_UP : SYSTEM, delivery.picked_up
  PICKED_UP --> DELIVERED : SYSTEM, delivery.delivered
  CREATED --> CANCELLED : customer / admin
  PAYMENT_PENDING --> CANCELLED : customer / admin (race with the PSP)
  PAID --> CANCELLED : customer / admin
  ACCEPTED --> CANCELLED : customer / admin
  DELIVERED --> [*]
  REFUNDED --> [*]
  PAYMENT_FAILED --> [*]
```

Terminal states: `PAYMENT_FAILED`, `REFUNDED`, `DELIVERED`. `CANCELLED` without a payment attached is terminal
in practice (no exit is ever taken); with one attached it always continues to `REFUND_PENDING`.

## Event flow (as built in 6.3, outbox since 6.5, inbox since 6.6; delivery and notification still target)

Phase 5 built this flow with synchronous HTTP calls between the services. Since 6.3 every call between
order-service and payment-service is an event on `foodflow.orders` or `foodflow.payments`, keyed by `orderId`,
so one order's events stay ordered on one partition; delivery and notification (`foodflow.deliveries`) are
still to come. The charge itself is still an HTTP request from the customer (they choose how to pay);
payment-service knows the order from its projection, fed by `order.created`. Since 6.5 every "publish" below
is an outbox row written in the publisher's own transaction and sent by its relay a moment later, so the
step and the state change cannot disagree (ADR-038).

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer
  participant G as Gateway
  participant O as Order
  participant K as Kafka
  participant P as Payment
  participant R as Restaurant (owner, via Order)
  participant D as Delivery
  participant N as Notification

  C->>G: POST /orders (Idempotency-Key)
  G->>O: POST /orders (x-user-id)
  O->>O: validate cart via Menu, save order + history (1 tx)
  O->>K: foodflow.orders · order.created (key orderId), after the commit
  O-->>C: 201 { orderId, status: CREATED }
  K->>P: order.created → order_charges projection (upsert)
  C->>G: POST /payments { orderId, paymentMethod } (Idempotency-Key)
  G->>P: POST /payments
  P->>P: read the projection (409 ORDER_NOT_READY if not heard yet), find-or-create the payment row
  P->>K: foodflow.payments · payment.initiated (before the charge)
  P->>P: charge via PSP (key = payment id), record the answer
  P->>K: foodflow.payments · payment.succeeded / payment.failed, then mark published
  P-->>C: 201 SUCCEEDED | 402 PAYMENT_DECLINED
  K->>O: payment.initiated → PAYMENT_PENDING; payment.succeeded → PAID (publishes order.paid)
  K->>N: "Order confirmed" (target)
  R->>O: POST /orders/:id/accept | reject (or acceptance timeout)
  O->>K: foodflow.orders · order.accepted, or order.rejected { paymentId } after writing REFUND_PENDING
  K->>D: assign partner (target)
  K->>P: order.rejected / order.cancelled with a paymentId → refund via PSP (key refund:paymentId), by state
  P->>K: foodflow.payments · payment.refunded
  K->>O: → REFUNDED (publishes order.refunded)
  K->>P: order.paid / accepted / refunded → projection status
  D->>K: foodflow.deliveries · delivery.assigned / picked_up / delivered
  K->>O: → PARTNER_ASSIGNED / PICKED_UP / DELIVERED
  K->>N: "Delivered"
```
