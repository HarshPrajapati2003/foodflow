# Inter-service Communication Strategy

## The one rule

> **Synchronous (HTTP) for questions. Asynchronous (Kafka) for facts.**

- A *question* needs an answer now: "What is the current price of item 42?", "Is this JWT valid?"
- A *fact* is something that happened: "Order 123 was created", "Payment for order 123 succeeded".
  Nobody needs to answer a fact; they need to *react* to it, and they can do that in their own time.

If a service blocks on another service to publish a fact, we have coupled their uptime. That is the root cause of
most cascading failures in microservice systems.

## Communication matrix

| From → To | Style | Why |
|---|---|---|
| Client → Nginx → Gateway | HTTP / WebSocket | Edge entry |
| Gateway → any service | HTTP (REST) | Request/response; gateway adds identity headers |
| Gateway → Auth Service | **None at runtime** for JWT verification | Gateway verifies JWT locally with the public key (RS256). Auth Service is only called for login/refresh/logout. |
| Order → Menu | HTTP (with timeout + circuit breaker) | At checkout, Order must verify prices & availability *now* (question) |
| Order → Cart | HTTP | Read cart snapshot at checkout, then clear it |
| Order → Payment | **Kafka** (`order.created`) | Payment is a reaction. Customer gets `202 Accepted` + order id immediately |
| Payment → Order / Restaurant / Notification | **Kafka** (`payment.succeeded` / `payment.failed`) | Fan-out: three consumers, one event |
| Restaurant → Order / Delivery / Notification | **Kafka** (`order.accepted` / `order.rejected` / `order.ready`) | Same fan-out pattern |
| Delivery → Order / Notification | **Kafka** (`delivery.assigned` / `delivery.picked_up` / `delivery.delivered`) | |
| Menu / Restaurant → Search | **Kafka** (`menu.item.updated`, `restaurant.updated`) | Search keeps its own read model (CQRS) |
| Order → Clients (live tracking) | Redis Pub/Sub → WebSocket (via Gateway) | Fan-out to many connections across gateway instances |
| Any service → Notification | **Kafka only** | Notification is never on the critical path |

## Why not everything over HTTP?

Imagine Place Order implemented as a chain of HTTP calls:

```
Gateway → Order → Payment → Restaurant → Delivery → Notification
```

- Latency = sum of all hops. 5 × 200 ms = 1 s *minimum*.
- Availability = product of all availabilities. 99.9% ^ 5 = **99.5%** (≈ 44 h/yr downtime).
- If Notification is slow, the *customer's checkout* is slow. Absurd.
- If Delivery is down, orders cannot be placed. Absurd. Delivery assignment can wait 30 s.

With Kafka in between, Order Service's availability depends only on itself + PostgreSQL + Kafka, and Kafka is replicated.

## Why not everything over Kafka?

- You cannot "ask" Kafka a question and wait for a reply without building request/reply plumbing on top (correlation
  ids, reply topics, timeouts). That is heavier and slower than an HTTP call for a simple lookup.
- Reads that need to be *fresh and immediate* (price check at checkout) are questions, not facts.

## Service discovery

Phase 2–9: **Docker Compose DNS**. Each service is reachable at `http://<service-name>:<port>` on the compose network.
Nginx and the Gateway use these names in config. This *is* service discovery: static, DNS-based.

Phase 11 (optional Kubernetes): Kubernetes Services provide the same DNS-based discovery with built-in load balancing.
We deliberately do **not** introduce Consul/Eureka; they solve a problem Compose and Kubernetes already solve.

## Identity propagation

```
Client --Authorization: Bearer <jwt>--> Gateway
Gateway verifies JWT (RS256 public key, cached)
Gateway --x-user-id, x-user-roles, x-trace-id--> Service
```

Services **never parse JWTs** themselves. They trust the gateway headers because:
1. Services are not exposed outside the Docker network (Nginx only routes to the gateway).
2. In production, this trust boundary is enforced by network policy / mTLS (service mesh territory, out of scope).

Trade-off: if someone gets inside the network, they can forge headers. That is why "defence in depth" later adds an
internal shared-secret header or mTLS.
