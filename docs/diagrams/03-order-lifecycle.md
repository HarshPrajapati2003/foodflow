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

## Event flow (Phase 6 target)

Phase 5 built this flow with synchronous HTTP calls between the services (payment-service calls
`POST /internal/orders/:id/payment`; order-service calls `POST /internal/payments/:id/refund`). Phase 6 replaces
each call with an event on one of the topics in [infrastructure/kafka/topics.sh](../../infrastructure/kafka/topics.sh):
`foodflow.orders`, `foodflow.payments`, `foodflow.deliveries`, all keyed by `orderId`, so one order's events stay
ordered on one partition. The handlers that apply them are already idempotent by state (Phase 5.4, 5.6).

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
  O->>O: validate cart via Menu, save order + outbox row (1 tx)
  O-->>C: 201 { orderId, status: CREATED }
  O->>K: foodflow.orders · order.created (key orderId)
  K->>P: order.created
  P->>P: processed before? skip · charge via PSP (key = payment id)
  P->>K: foodflow.payments · payment.succeeded / payment.failed
  K->>O: → PAID / PAYMENT_FAILED
  K->>N: "Order confirmed"
  R->>O: POST /orders/:id/accept | reject (or acceptance timeout)
  O->>K: foodflow.orders · order.accepted / order.rejected
  K->>D: assign partner
  K->>N: "Restaurant accepted"
  O->>K: foodflow.orders · order.refund_requested (on reject / cancel after payment)
  K->>P: refund via PSP (key refund:paymentId)
  P->>K: foodflow.payments · payment.refunded
  K->>O: → REFUNDED
  D->>K: foodflow.deliveries · delivery.assigned / picked_up / delivered
  K->>O: → PARTNER_ASSIGNED / PICKED_UP / DELIVERED
  K->>N: "Delivered"
```
