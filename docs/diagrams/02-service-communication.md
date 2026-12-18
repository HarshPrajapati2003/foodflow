# 02 – Service Communication (sync vs async)

Solid = HTTP (question). Dashed = Kafka event (fact). Built so far (6.3): the Order ↔ Payment edges; the rest is target.

```mermaid
flowchart LR
  GW[API Gateway]
  AUTH[Auth]
  USER[User]
  REST[Restaurant]
  MENU[Menu]
  CART[Cart]
  ORDER[Order]
  PAY[Payment]
  DELV[Delivery]
  NOTIF[Notification]
  SRCH[Search]

  GW --> AUTH
  GW --> USER
  GW --> REST
  GW --> MENU
  GW --> CART
  GW --> ORDER
  GW --> DELV
  GW --> SRCH

  ORDER -->|validate prices| MENU
  ORDER -->|snapshot and clear| CART

  ORDER -.->|order.created → projection| PAY
  ORDER -.->|order.rejected / cancelled + paymentId → refund| PAY
  PAY -.->|payment.initiated / succeeded / failed / refunded| ORDER
  PAY -.->|payment.succeeded| REST
  PAY -.->|payment.*| NOTIF

  REST -.->|order.accepted / rejected / ready| ORDER
  REST -.->|order.accepted| DELV
  REST -.->|order.*| NOTIF

  DELV -.->|delivery.assigned / picked_up / delivered| ORDER
  DELV -.->|delivery.*| NOTIF

  ORDER -.->|order.*| NOTIF

  AUTH -.->|user.registered| USER
  AUTH -.->|user.registered| NOTIF

  REST -.->|restaurant.updated| SRCH
  MENU -.->|menu.item.updated| SRCH

  ORDER -.->|Redis Pub/Sub order status| GW
```
