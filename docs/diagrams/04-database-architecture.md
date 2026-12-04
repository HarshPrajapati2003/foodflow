# 04 – Database Architecture (database-per-service)

Development: one PostgreSQL container, one *database* per service, one *role* per service so a service literally
cannot read another's tables. Production: separate instances or clusters per service.

```mermaid
flowchart LR
  subgraph PostgreSQL
    auth_db[(auth_db<br/>users, refresh_tokens)]
    user_db[(user_db<br/>profiles, addresses)]
    restaurant_db[(restaurant_db<br/>restaurants, hours, restaurant_orders)]
    menu_db[(menu_db<br/>categories, items)]
    order_db[(order_db<br/>orders, order_items, status_history, outbox, processed_events)]
    payment_db[(payment_db<br/>payments, refunds, outbox, processed_events)]
    delivery_db[(delivery_db<br/>partners, assignments)]
    search_db[(search_db<br/>restaurant_search read model)]
  end
  subgraph MongoDB
    notif[(notification_log<br/>TTL index)]
  end
  subgraph Redis
    cache[cache: menu:*, restaurant:*, profile:*]
    carts["carts: cart:{userId} hash"]
    rl[rate limits: sorted sets / counters]
    locks[locks: order:*, assign:*]
    geo[GEO: partners:online]
    pubsub["Pub/Sub: order:{id}:status"]
    idem["idempotency: idem:{key}"]
  end

  AUTH[Auth] --> auth_db
  USER[User] --> user_db
  REST[Restaurant] --> restaurant_db
  MENU[Menu] --> menu_db
  ORDER[Order] --> order_db
  PAY[Payment] --> payment_db
  DELV[Delivery] --> delivery_db
  SRCH[Search] --> search_db
  NOTIF[Notification] --> notif
```

## Rules

1. No service queries another service's database. Ever. Not even "just for reporting".
2. Shared data is duplicated via events (e.g. Restaurant Service keeps its own `restaurant_orders` view).
3. Every service with Kafka producers has an `outbox` table; every consumer has a `processed_events` table.
4. Snapshots over references: an order stores the address and item prices *as they were*, not foreign keys into
   other services.
