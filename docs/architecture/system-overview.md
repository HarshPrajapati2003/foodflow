# FoodFlow – System Overview

## 1. What are we building?

A three-sided marketplace:

| Side | Who | What they want |
|---|---|---|
| Demand | **Customers** | Find food fast, order in a few taps, pay safely, know where their food is |
| Supply | **Restaurants** | Receive orders reliably, control menu & availability, accept/reject, get paid |
| Logistics | **Delivery partners** | Get assigned nearby orders, navigate, mark pickup/delivery |
| Operations | **Admins** | Observe the platform, resolve disputes, see analytics |

The hard part is not CRUD. The hard part is that **one customer action (Place Order) triggers work in 5+ independent
systems, money moves, and every one of those systems can fail independently** while the customer is staring at a
spinner. That is exactly the distributed-systems problem we want to learn.

## 2. Actors and use cases

```mermaid
flowchart LR
  C((Customer)) --> UC1[Register / Login]
  C --> UC2[Browse & search restaurants]
  C --> UC3[Manage cart]
  C --> UC4[Place order & pay]
  C --> UC5[Track order live]
  C --> UC6[Cancel order]

  R((Restaurant owner)) --> UC7[Register restaurant]
  R --> UC8[Manage menu & availability]
  R --> UC9[Accept / reject order]
  R --> UC10[Mark order ready]

  D((Delivery partner)) --> UC11[Go online / offline]
  D --> UC12[Accept assignment]
  D --> UC13[Update location, pickup, deliver]

  A((Admin)) --> UC14[Dashboard & analytics]
  A --> UC15[Manage users / restaurants]
```

## 3. Functional requirements

### Customer
- FR-1 Register with email + password; login; logout; refresh session.
- FR-2 Maintain profile and multiple delivery addresses.
- FR-3 Browse restaurants near an address; search by name, cuisine, dish.
- FR-4 View a restaurant's menu with real-time availability and prices.
- FR-5 Add/remove/update items in a cart (one active cart per customer, single restaurant per cart).
- FR-6 Place an order from the cart, choosing an address and a payment method.
- FR-7 Pay via a (mock) payment provider; see success/failure.
- FR-8 Track order status in near-real-time (status timeline + partner location).
- FR-9 Cancel an order (rules depend on current state).
- FR-10 Receive notifications (email / simulated push) on every state change.

### Restaurant
- FR-11 Register a restaurant; set operating hours; go open/closed.
- FR-12 CRUD menu categories and items; toggle item availability; change prices.
- FR-13 Receive new paid orders; accept or reject within a time window.
- FR-14 Progress an order: PREPARING → READY_FOR_PICKUP.

### Delivery partner
- FR-15 Toggle availability; stream current location.
- FR-16 Receive an assignment; accept/decline; mark PICKED_UP and DELIVERED.

### Admin
- FR-17 View platform metrics: orders/hour, GMV, acceptance rate, delivery times, failure rates.
- FR-18 Manage users and restaurants (suspend, verify).

## 4. Non-functional requirements (NFRs)

These are what make it "production-grade". Every later phase maps back to one of these.

| # | NFR | Target | How we will achieve it |
|---|---|---|---|
| NFR-1 | **Availability** | Core order path 99.9% (≈ 8.7 h downtime/yr) | No single point of failure in the order path; multiple instances; graceful degradation |
| NFR-2 | **Latency** | p95 < 300 ms for reads, < 1 s for Place Order ack | Redis cache-aside, indexes, async processing after ack |
| NFR-3 | **Consistency** | Money & order state: strongly consistent within a service; eventually consistent across services (seconds) | ACID per service, Saga + Outbox across services |
| NFR-4 | **Durability** | No lost orders, no lost payments, ever | Outbox pattern, Kafka replication, at-least-once + idempotent consumers |
| NFR-5 | **Scalability** | 10× traffic spike without redesign | Stateless services, horizontal scaling behind Nginx, Kafka partitions |
| NFR-6 | **Security** | OWASP top-10 covered; no credential leaks | JWT + refresh rotation, RBAC, rate limiting, Helmet, validation, secrets via env |
| NFR-7 | **Observability** | Any request traceable end-to-end across services | OpenTelemetry trace-id propagation, Pino JSON logs, Prometheus metrics, Grafana |
| NFR-8 | **Maintainability** | A service can be changed & deployed alone | Database-per-service, event contracts, contract tests |
| NFR-9 | **Testability** | Every failure scenario reproducible locally | Docker Compose + chaos scripts (kill containers, inject latency) |

## 5. Capacity estimation (back-of-envelope)

We design for a mid-size regional platform. Numbers are deliberately round; the point is the *method*.

**Assumptions**
- 1,000,000 registered users, 200,000 DAU
- 10% of DAU order per day → **200,000 orders/day**
- Each order preceded by ~50 read requests (browse, search, menu, cart) → **10,000,000 reads/day**
- Peak = 10× average (lunch/dinner spikes)
- Each order fires ~10 Kafka events through its lifecycle

**Traffic**

| Metric | Average | Peak (10×) |
|---|---|---|
| Orders / sec | 200,000 / 86,400 ≈ **2.3** | **~25** |
| Read requests / sec | 10,000,000 / 86,400 ≈ **115** | **~1,200** |
| Kafka events / sec | 2,000,000 / 86,400 ≈ **23** | **~250** |
| Read : Write ratio | ≈ **50 : 1** | |

**Insight 1:** This is a **read-heavy** system. Caching restaurant/menu data in Redis is not optional; it is the
difference between 1,200 rps hitting PostgreSQL and ~50 rps hitting it (assuming ~95% cache hit rate).

**Insight 2:** Write throughput is low (25 orders/sec at peak). A single well-indexed PostgreSQL instance handles
this with headroom. We shard **conceptually**, not physically, in this project, but we will design keys so that
sharding by `customer_id` or `region` is possible later.

**Storage**

| Data | Size estimate | Per year |
|---|---|---|
| Order + items + status history | ~5 KB | 200k × 5 KB × 365 ≈ **365 GB** |
| Payment records | ~1 KB | ~73 GB |
| Notification log (MongoDB) | ~1 KB × 10 per order | ~730 GB (use TTL/archival) |
| Kafka retention (7 days) | 2M events × 1 KB × 7 | ~14 GB |
| Redis (hot cache) | 20k restaurants × 50 KB menu | ~1 GB |

**Insight 3:** Notification logs are the largest, least valuable data. That is a strong argument for a cheap,
schema-flexible, TTL-capable store (MongoDB with TTL index) rather than bloating PostgreSQL.

**Bandwidth:** 1,200 rps × ~5 KB avg response ≈ 6 MB/s. Trivial. Network is not our bottleneck; **database
connections and tail latency** are.

## 6. High-level architecture

```mermaid
flowchart TB
  subgraph Clients
    WEB[React Web App]
    RAPP[Restaurant Dashboard]
    DAPP[Delivery Partner App]
    ADM[Admin Dashboard]
  end

  subgraph Edge["Edge (infrastructure/nginx)"]
    NGX[Nginx<br/>TLS termination · reverse proxy · L7 load balancer · WebSocket proxy]
  end

  subgraph GatewayTier["Gateway tier (stateless, N instances)"]
    GW1[API Gateway #1]
    GW2[API Gateway #2]
  end

  subgraph Services["Microservices (each stateless, independently deployable)"]
    AUTH[Auth Service]
    USER[User Service]
    REST[Restaurant Service]
    MENU[Menu Service]
    CART[Cart Service]
    ORDER[Order Service]
    PAY[Payment Service]
    DELV[Delivery Service]
    NOTIF[Notification Service]
    SRCH[Search Service]
  end

  subgraph Data["Data layer (database-per-service)"]
    PG_AUTH[(PG auth_db)]
    PG_USER[(PG user_db)]
    PG_REST[(PG restaurant_db)]
    PG_MENU[(PG menu_db)]
    PG_ORDER[(PG order_db)]
    PG_PAY[(PG payment_db)]
    PG_DELV[(PG delivery_db)]
    PG_SRCH[(PG search_db<br/>read model)]
    MONGO[(MongoDB<br/>notification_log)]
    REDIS[(Redis<br/>cache · carts · rate limits · locks · pub/sub · geo)]
  end

  subgraph Messaging
    KAFKA{{Apache Kafka<br/>orders · payments · restaurants · deliveries · notifications}}
  end

  subgraph Observability
    OTEL[OTel Collector]
    PROM[Prometheus]
    GRAF[Grafana]
    JAEG[Jaeger / Tempo]
  end

  WEB & RAPP & DAPP & ADM --> NGX
  NGX --> GW1 & GW2
  GW1 & GW2 --> AUTH & USER & REST & MENU & CART & ORDER & DELV & SRCH

  AUTH --> PG_AUTH
  USER --> PG_USER
  REST --> PG_REST
  MENU --> PG_MENU
  ORDER --> PG_ORDER
  PAY --> PG_PAY
  DELV --> PG_DELV
  SRCH --> PG_SRCH
  NOTIF --> MONGO

  CART --> REDIS
  GW1 & GW2 -.->|rate limits| REDIS
  AUTH -.->|sessions| REDIS
  MENU -.->|cache| REDIS
  REST -.->|cache| REDIS
  DELV -.->|geo| REDIS
  ORDER -.->|locks| REDIS

  ORDER <--> KAFKA
  PAY <--> KAFKA
  REST <--> KAFKA
  MENU --> KAFKA
  DELV <--> KAFKA
  NOTIF --> KAFKA
  SRCH --> KAFKA
  USER --> KAFKA

  Services -.->|traces, metrics, logs| OTEL --> PROM & JAEG
  PROM --> GRAF
```

### Reading the diagram

1. **Clients never talk to services directly.** Everything enters via Nginx → API Gateway.
2. **Nginx** is dumb and fast: TLS, routing by path prefix, load balancing across gateway instances, WebSocket upgrade.
3. **API Gateway** is smart and application-aware: verifies JWT, enforces rate limits (Redis), attaches `user-id` /
   `roles` / `trace-id` headers, and forwards to the right service. Services trust the gateway's headers *only*
   because the network isolates them (Docker network; in prod, a private subnet / mTLS).
4. **Solid arrows** = synchronous HTTP. **Dashed arrows** = Redis usage. **Kafka** = asynchronous events.
5. **Payment Service and Notification Service have no inbound HTTP from the gateway** (except webhooks/admin). They
   are driven by events. This is deliberate: the customer should never wait on them.

## 7. Why this project teaches distributed systems well

| Distributed-systems problem | Where it appears in FoodFlow |
|---|---|
| Partial failure | Payment succeeds, Order Service crashes before recording it |
| Idempotency | Customer double-clicks Place Order; Kafka redelivers PaymentSucceeded |
| Ordering | `OrderCancelled` arrives before `OrderCreated` on a different partition |
| Distributed transactions | Order + Payment + Restaurant acceptance = Saga with compensation (refund) |
| Dual-write problem | Save order to DB **and** publish to Kafka atomically → Outbox pattern |
| Consistency models | Menu price in cache vs DB (eventual) vs payment ledger (strong) |
| Backpressure | Notification Service consumes slowly during a spike; lag grows |
| Cascading failure | Payment provider takes 30 s; without timeouts/circuit breakers, Order Service threads pile up |
| Hot keys / stampede | Popular restaurant's menu cache expires at lunch peak |
| Real-time fan-out | 10k customers tracking orders → WebSocket + Redis Pub/Sub |
| Geo queries | Nearest available delivery partner → Redis GEO |
| Read vs write models | Search index (CQRS) built from events, not shared tables |

Every one of these is a real incident category at Swiggy/Uber-scale companies. We will *simulate* each one locally.
