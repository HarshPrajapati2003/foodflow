# 03 – Order Lifecycle

## State machine

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> PAYMENT_PENDING
  PAYMENT_PENDING --> PAID : payment.succeeded
  PAYMENT_PENDING --> PAYMENT_FAILED : payment.failed
  PAID --> ACCEPTED : order.accepted
  PAID --> REJECTED : order.rejected / timeout
  REJECTED --> REFUNDED : payment.refunded
  ACCEPTED --> PREPARING
  PREPARING --> READY_FOR_PICKUP
  READY_FOR_PICKUP --> PICKED_UP : delivery.picked_up
  PICKED_UP --> DELIVERED : delivery.delivered
  CREATED --> CANCELLED
  PAYMENT_PENDING --> CANCELLED
  PAID --> CANCELLED
  ACCEPTED --> CANCELLED
  CANCELLED --> REFUNDED : if paid
  DELIVERED --> [*]
  REFUNDED --> [*]
  PAYMENT_FAILED --> [*]
```

## Event flow

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer
  participant G as Gateway
  participant O as Order
  participant K as Kafka
  participant P as Payment
  participant R as Restaurant
  participant D as Delivery
  participant N as Notification

  C->>G: POST /orders (Idempotency-Key)
  G->>O: POST /orders (x-user-id)
  O->>O: validate cart via Menu, save order + outbox (1 tx)
  O-->>C: 202 { orderId }
  O->>K: order.created
  K->>P: order.created
  P->>P: charge via mock PSP
  P->>K: payment.succeeded
  K->>O: → PAID
  K->>R: show to restaurant
  K->>N: "Order confirmed"
  R->>K: order.accepted
  K->>O: → ACCEPTED
  K->>D: assign partner
  K->>N: "Restaurant accepted"
  D->>K: delivery.assigned
  R->>K: order.ready_for_pickup
  D->>K: delivery.picked_up
  D->>K: delivery.delivered
  K->>O: → DELIVERED
  K->>N: "Delivered"
```
