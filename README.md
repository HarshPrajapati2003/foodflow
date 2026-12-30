# FoodFlow

A production-grade, event-driven food delivery platform (think Swiggy / Zomato / Uber Eats) built as a
learning vehicle for backend engineering and distributed systems.

> Status: **Phase 1 – Architecture & Planning** (no implementation code yet)

## Why this project exists

The goal is not "an app". The goal is to understand, by building:

- **WHY** we introduce each component (Kafka, Redis, Nginx, API Gateway, Saga, Outbox, ...)
- **HOW** it works internally
- **WHEN** it is the right tool (and when it is not)
- **WHAT HAPPENS WHEN IT FAILS** and how the system recovers

## Documentation map

| Document | Purpose |
|---|---|
| [docs/architecture/system-overview.md](docs/architecture/system-overview.md) | Requirements, actors, NFRs, capacity estimation, high-level design |
| [docs/architecture/service-responsibilities.md](docs/architecture/service-responsibilities.md) | One section per microservice: responsibility, DB, APIs, events, Redis, failures, scaling |
| [docs/architecture/order-lifecycle.md](docs/architecture/order-lifecycle.md) | The complete order state machine and the event flow behind it |
| [docs/architecture/communication.md](docs/architecture/communication.md) | Sync vs async rules, who talks to whom, and why |
| [docs/decisions/architecture-decision-records.md](docs/decisions/architecture-decision-records.md) | Every technology choice with the alternatives and trade-offs |
| [docs/roadmap.md](docs/roadmap.md) | The 12-phase development roadmap with milestones |
| [docs/diagrams/](docs/diagrams/) | Mermaid diagrams (render in VS Code with a Mermaid preview extension or on GitHub) |
| [docs/learning-notes/concepts.md](docs/learning-notes/concepts.md) | Running glossary of concepts as we implement them |

## Planned repository layout

```
foodflow/
  apps/frontend/                 React + TypeScript + Vite
  services/
    api-gateway/                 Auth verification, rate limiting, routing
    auth-service/                Credentials, JWT issuing, refresh tokens, RBAC
    user-service/                Profiles, addresses
    restaurant-service/          Restaurants, ownership, lifecycle status, public browsing
    menu-service/                Categories, items, availability, cache-aside menu reads
    cart-service/                Carts in Redis (hash per user, Lua invariants, sliding TTL)
    order-service/               Checkout, order state machine, status history (saga + outbox from Phase 6)
    payment-service/             One payment per order, mock PSP behind a provider interface, refunds (5.6)
    delivery-service/            Partner assignment, location tracking
    notification-service/        Email / simulated push, notification log (MongoDB)
    search-service/              Read-optimised search index (CQRS read model)
  packages/
    common/                      Errors, middleware, http client, utils
    config/                      Env parsing & validation (zod)
    logger/                      Pino logger with trace-id correlation
    event-contracts/             Versioned Kafka event schemas (zod), envelope, topic names, key rules (6.2)
    kafka/                       Typed EventProducer / EventConsumer over kafkajs, at-least-once (6.2)
    shared-types/                DTOs shared between frontend and gateway
  infrastructure/
    docker/  nginx/  kafka/  redis/  postgres/  monitoring/
  docs/
  scripts/
  docker-compose.yml
```

## Tech stack (summary)

Node.js 22 · TypeScript · Express · Zod · PostgreSQL · Prisma · MongoDB (notification log only) · Redis ·
Apache Kafka (KRaft) · Docker Compose · Nginx · Pino · Prometheus · Grafana · OpenTelemetry · Vitest ·
Supertest · k6 · React · Vite · TanStack Query · Tailwind · GitHub Actions

See the ADRs for *why* each one.

## Running locally (Phase 4 state)

```powershell
Copy-Item .env.example .env        # once; dev placeholders only
pnpm install
pnpm --filter @foodflow/auth-service keys:generate   # once; RS256 signing key (git-ignored)
pnpm infra:up                      # docker compose up -d --build
pnpm db:migrate:deploy             # all four Prisma services from the host; once per schema change, never on container boot
# Topics are created by the kafka-topics job, which "docker compose up" runs once before order-service and
# payment-service start (auto-create is off); "pnpm kafka:topics" runs it by hand after a broker volume reset.
docker compose run --rm migrate    # the same, as a one-shot job inside the compose network (no host .env needed)
pnpm db:check                      # drift check: pending migrations, or schema.prisma edited without a migration
pnpm seed:demo                     # demo owner + two published restaurants with menus, created through nginx
```

| What | Where |
|---|---|
| Public entry point (nginx → api-gateway) | http://localhost:8000 (try `/restaurants`, `/auth/register`, `/auth/login`, `/auth/me` with a Bearer token, `/.well-known/jwks.json`, `/users/me`, `/users/me/addresses`, `/restaurants?city=Pune`, `/restaurants/mine`, `PATCH /restaurants/:id/status`, `/menus/:restaurantId` (watch `X-Cache`), `PUT /cart/items/:itemId`, `/cart`, `POST /orders { addressId }` with an `Idempotency-Key` header, `/orders`, `POST /orders/:id/cancel`, `POST /payments { orderId, paymentMethod: "pm_card_ok" }` with an `Idempotency-Key`, `/payments/:id`, `/orders/restaurant/:restaurantId?status=PAID` and `POST /orders/:id/accept|reject` with an owner token, `/nginx/health`) |
| Kafka UI | http://localhost:8080 |
| PostgreSQL / Redis / Kafka from the host | localhost:5433 / localhost:6379 / localhost:29092 |
| Services | **not** published to the host; reachable only through nginx → api-gateway |

Request path: `nginx :8000` → `api-gateway :4000` (verifies the JWT against auth-service's JWKS, stamps
`x-user-id` / `x-user-role`, routes by path prefix) → `auth-service :4001`, `user-service :4002`,
`restaurant-service :4003`, `menu-service :4004`, `cart-service :4005`, `order-service :4006` or `payment-service :4007`. The user-service (Phase 4.1) owns profiles and delivery addresses under `/users/me`;
the profile row is created lazily on first touch and keyed by the id auth-service minted, with no cross-database
foreign key. Ownership is in every WHERE clause (another user's address is a 404), per-user invariants (max
addresses, one default) run under a row lock on the profile, and `GET /users/:id` is ADMIN-only.
The restaurant-service (Phase 4.2) owns `restaurant_db`: RESTAURANT_OWNERs register restaurants (DRAFT), publish
them (ACTIVE), and edit or delete only their own (ownership and visibility are WHERE clauses, so another owner's
draft is a 404). Only an ADMIN suspends or reinstates; status changes are compare-and-set (409 if the state moved).
The public list shows ACTIVE restaurants, filtered by city, keyset-paginated with an opaque `cursor`.
The menu-service (Phase 4.3, `:4004`) owns `menu_db`: categories and items (integer prices in paise) under
`/menus/:restaurantId`. Public menu reads are cache-aside in Redis (60 s TTL, `X-Cache: HIT|MISS`, every write
deletes the key; Redis down = slower, not broken). "Is this your restaurant?" is asked of restaurant-service at
`GET /internal/restaurants/:id`, a private-network endpoint with no gateway route, with a 2 s timeout and 503 on
failure (never a false 404). Since Phase 4.5 that call, and cart-service's item lookup, go through one
`InternalClient` in `@foodflow/common`: GET-only retries with jittered backoff, a 20 % retry budget, and a
circuit breaker (5 consecutive failures → fail fast for 10 s → one probe). Breaker state is logged, not a
readiness check, so one upstream outage cannot cascade through health checks.
The cart-service (Phase 4.4, `:4005`) has no PostgreSQL: each user's cart is one Redis hash with a sliding 7-day
TTL, written by a Lua script that enforces one restaurant per cart and a line limit atomically. `PUT
/cart/items/:itemId { quantity }` is idempotent (absolute quantity, 0 removes), snapshots name and price from
menu-service's internal item endpoint, and refuses sold-out items. Redis errors are 503s here, not misses.
The order-service (Phase 5.1, `:4006`) owns `order_db`: `POST /orders { addressId }` reads the cart, snapshots the
address from user-service, requires the restaurant to be ACTIVE, re-validates every line against menu-service (sold out
→ 422, repriced → 409 with details), and writes order, lines and the first status-history row in one transaction, then
clears the cart best effort. The full lifecycle is one transition table (who may move an order from which state to
which); 5.1 uses CREATED and customer cancel (compare-and-set + history row). Synchronous for now; Kafka is Phase 6.

`POST /orders` requires an `Idempotency-Key` header (Phase 5.2): mint a UUID per attempt and resend the same one
on retry. The first outcome is stored in `order_db.idempotency_keys` (completed inside the order's own
transaction) and replayed with `Idempotency-Replayed: true`; same key with a different body is 422
`IDEMPOTENCY_KEY_REUSED`; a duplicate still in flight is 409 with `Retry-After`; keys expire after 24 h.

Orders carry a `version` (Phase 5.3): every write is a compare-and-set on `(id, status, version)` and bumps it, so
a concurrent write is 409 `ORDER_MODIFIED` instead of a lost update. `GET /orders/:id` returns it as `ETag: "<n>"`;
send it back as `If-Match` on `POST /orders/:id/cancel` to get 412 `PRECONDITION_FAILED` if the order changed
since you looked. The column was added as three migrations (expand, backfill, contract) to practise a zero-downtime
schema change.

The payment-service (Phase 5.4, `:4007`) owns `payment_db` and takes the money: `POST /payments { orderId,
paymentMethod }` (customer, `Idempotency-Key` required) reads the order from order-service's internal endpoint
(the amount is never the client's to say), claims the one payment the order may have (`order_id UNIQUE`), tells
order-service PAYMENT_PENDING, charges the provider with the payment id as the provider's idempotency key, records
the answer by compare-and-set, and tells order-service PAID or PAYMENT_FAILED. Every step is safe to repeat, so a
retry after a 503 resumes the same payment instead of starting a second one. The provider is an in-process mock
behind a `PaymentProvider` interface, driven by the method token: `pm_card_ok`, `pm_card_declined` (402),
`pm_card_insufficient_funds`, `pm_psp_unavailable` (503, resumable), `pm_psp_flaky` (fails once). The
idempotency middleware now lives in `@foodflow/common`; order-service's `POST /internal/orders/:id/payment` is
idempotent by state (SYSTEM actor), which is what makes it safe for `InternalClient.post` to retry with a key.

The restaurant's side (Phase 5.5) is on order-service too: `GET /orders/restaurant/:restaurantId?status=PAID` is
the owner's queue (oldest first, keyset paged; restaurant-service is asked whether the caller owns it, else 404),
`POST /orders/:id/accept` and `POST /orders/:id/reject { reason? }` move a PAID order with the same ETag /
If-Match and compare-and-set rules as cancel, and owners may read their restaurants' orders. A sweep rejects PAID
orders nobody decided on within `ACCEPT_TIMEOUT_SECONDS` (90 s in compose, minutes in life) as the SYSTEM actor:
a saga's timeout for a participant that may never answer. With that, place → pay → accept runs end to end,
synchronously, and its failure modes are listed in the learning notes; three of them end in "refund owed",
which is Phase 5.6.

Compensation (Phase 5.6) closes those three: payment-service refunds through the provider
(`POST /internal/payments/:id/refund`, idempotent by state, PSP key `refund:<paymentId>`, status `REFUNDED`
with the refund reference), and order-service moves a rejected or cancelled-after-payment order through
`REFUND_PENDING` (the intent, written first) to `REFUNDED` (the outcome, with the amount and reference in its
history). Reject, cancel and the acceptance sweep write the intent and the request together (one transaction
since 6.5; a refund sweep retried the request until then). Try: reject a paid order
and read it back (REFUNDED in the same response); pay with `pm_card_ok_refund_flaky` and reject (the PSP ignores the
first refund attempt, payment-service answers 503, the keyed retry inside the same request gets the second: see both
logs); `docker compose stop payment-service`, reject (REFUND_PENDING), `start`, watch the refund land.

Phase 6 turns those calls into events. 6.1 is the hands-on: FoodFlow's topics are code
([infrastructure/kafka/topics.sh](infrastructure/kafka/topics.sh), run with `pnpm kafka:topics`, idempotent, one topic
per publishing aggregate keyed by the id the consumer orders by, ADR-034), and
[docs/learning-notes/kafka-hands-on.md](docs/learning-notes/kafka-hands-on.md) is a lab you run at the CLI: keys and
partitions, a two-member consumer group, lag with a dead consumer, replay by resetting offsets, compaction, and what
auto-create-off does to a typo. Kafka UI at http://localhost:8080 shows the same things with pictures.
6.2 adds the code: [packages/event-contracts](packages/event-contracts) defines every event once (envelope
`id, type, occurredAt, key, version, source, correlationId?, data`, a zod schema per event, the topic it
travels on, and the key DERIVED from the data so ADR-034 cannot be broken by a producer), and
[packages/kafka](packages/kafka) wraps kafkajs in an `EventProducer` (idempotent, acks=all, validates before
sending, no auto-create) and an `EventConsumer` (one group, typed handler, at-least-once, undecodable messages
reported and skipped). Its tests run against the real broker on throwaway topics; ADR-035 has the choices.
Try: `pnpm --filter @foodflow/kafka example` publishes three events for one order to `foodflow.orders` and reads
them back; then look at the records and the `example-reader` group in Kafka UI.
6.3 converts the saga: order-service publishes its facts after each commit (`order.created`, `order.paid`,
`order.accepted`, `order.rejected`, `order.cancelled`, `order.refunded`, ...) and payment-service reacts, keeping a
projection of orders in `payment_db` (`order_charges`, fed by `order.created`) so `POST /payments` never asks
order-service anything, and publishing `payment.initiated` / `payment.succeeded` / `payment.failed` / `payment.refunded`
that order-service applies as SYSTEM, idempotent by state. Both `/internal` routers are gone. Reject now answers
REFUND_PENDING and the order becomes REFUNDED when `payment.refunded` arrives; a payment attempt for an order
payments has not heard of yet is `409 ORDER_NOT_READY` (retry). Try: `docker compose stop payment-service`, reject a
paid order, watch the group `payment-service.orders` show lag in Kafka UI, `start` it and see the refund land with no
sweep; then `docker compose stop kafka`, place an order (201 after the 10 s publish deadline, "event not published" at error),
try to pay (ORDER_NOT_READY), `restart order-service` while the broker is still down, then `start kafka`: the order
can never be paid, because the fact died with the process. (Bring the broker back WITHOUT the restart and the
pending publish lands late instead.) That lost `order.created` was the gap the outbox closes in 6.5 (the drill above
now ends with the order payable). ADR-036 has the choices.
6.4 is about the lanes: every event about one order is keyed by its orderId, every topic has the same partition
count (`TOPIC_PARTITIONS` in event-contracts, matched by topics.sh), so one order sits on the same partition index of
`foodflow.orders` and `foodflow.payments` and one consumer sees its whole story in order; `partitionFor(orderId)`
predicts the index without a broker. A consumer group gives each partition to exactly one instance, so scaling is
`docker compose up -d --scale payment-service=2 --no-recreate payment-service` (the two consumers have no fixed
`container_name` any more); the consumer logs "joined consumer group" with its assignment, processes its partitions
side by side (`concurrency`), and warns when a record's Kafka key is not the event's key. Try: scale to 2, run
`docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --describe --group payment-service.orders`
(2 members, partitions 2+1), `docker kill foodflow-payment-service-2` while placing orders, describe again after ~15 s
(the survivor owns 0,1,2, the orders are PAID late, not lost), then scale back to 1. ADR-037 has the choices.
6.5 is the transactional outbox: every event a transaction produces is a row in that service's `outbox` table,
inserted in the same transaction as the order or payment it describes, and the `OutboxRelay` (in `@foodflow/kafka`)
publishes those rows oldest first, one relay tick at a time per database (a transaction-scoped Postgres advisory
lock: two instances take turns, a colliding tick skips, a dead instance's lock dies with it), stopping at the first
failure so one order's facts never overtake each other. Requests no longer touch the broker (checkout with Kafka down answers at once),
both sweeps and the "notified" column are gone, and reject/cancel with money attached is one transaction with
two history rows and the refund request. Try: `docker compose stop kafka`, place an order, read
`docker compose exec postgres psql -U postgres -d order_db -c "select type, key, published_at from outbox order by id desc limit 3"`
(published_at NULL), `docker compose restart order-service`, `start kafka`: the row is published and the order is payable;
`docker compose up -d --scale order-service=2 --no-recreate order-service`, place orders and see both instances log "outbox
relay active" while every order still flows in order. ADR-038 has the choices. The same drill showed that kafkajs
abandons a consumer after some broker restarts ("Failed to find group coordinator", restart=false); `EventConsumer`
now restarts itself with backoff in that case, because a delivered fact is worth nothing to a service that stopped listening.
6.6 is the inbox: each consuming service has a `processed_events` table, and `PrismaInbox.once` inserts the
event id (ON CONFLICT DO NOTHING) in the same transaction as the handler's effect, so a redelivered event (relay
republish, group rewind, crash before the offset commit) is skipped before any service method runs, and a handler
that throws leaves no row. Repositories accept a transaction client (`bind`) and services a `within(tx)`, so the
whole reaction rides that one transaction; PSP calls stay safe by their own idempotency keys. Rows live 7 days,
Kafka's default retention. Try: `docker compose exec postgres psql -U postgres -d payment_db -c "update outbox set
published_at = null where type = 'payment.succeeded' and key = '<orderId>'"` and watch order-service log
"duplicate delivery skipped by the inbox" while the order's version stays put. ADR-039 has the choices.
Schema changes (Phase 4.6) are forward-only Prisma migrations committed next to the code, applied by a job
(`docker compose run --rm migrate`, image in [infrastructure/migrate/](infrastructure/migrate/)) before the
new version starts, and checked for drift with `pnpm db:check`; see ADR-027 for the expand/contract rules.
The route table lives in [services/api-gateway/src/routes.ts](services/api-gateway/src/routes.ts): each prefix
declares an auth mode (`public` / `optional` / `required`) and, for writes and admin paths, the allowed roles.
Services re-check roles themselves (`requireRole` in `@foodflow/common`). The first ADMIN is promoted by SQL,
never through the API. The gateway also rate-limits in Redis: 60-burst / 2 per second token bucket per user or
IP, and 10 per minute per IP on login and register (429 with `Retry-After`; fail-open if Redis is down).
Browser hardening lives in [services/api-gateway/src/hardening/](services/api-gateway/src/hardening/): security
headers on every response, CORS for the origins in `CORS_ALLOWED_ORIGINS` (credentials on, preflights answered
at the gateway), a `403 CROSS_SITE_REQUEST` for writes from any other browser origin, and an envelope guard
(JSON-only bodies, 1 MiB cap, no dot-segment paths, `405` for unrouted methods).

`pnpm test` runs every package and service test. `pnpm infra:down` stops containers and keeps data;
`docker compose down -v` wipes the volumes and re-runs the database init script.
