# Service Responsibilities

Rule of thumb used to draw boundaries: **a service owns one business capability, one database, and one team's worth
of change velocity.** If two "services" always change together and always deploy together, they are one service.

## Microservices vs modular monolith (honest trade-off)

| | Modular monolith | Microservices (what we build) |
|---|---|---|
| Deploy | One artifact | 11 artifacts |
| Transactions | ACID across modules, free | Sagas, outbox, idempotency: you must build them |
| Debugging | One stack trace | Distributed tracing required |
| Scaling | Whole app scales together | Scale Menu reads ×10 without touching Payment |
| Team autonomy | Shared release train | Independent releases |
| Failure blast radius | A memory leak kills everything | Isolated |
| Operational cost | Low | High (Kafka, N databases, observability stack) |

**Verdict for a real 5-person startup:** start with a modular monolith. **Verdict for this project:** microservices,
because the whole point is to learn the hard parts. We keep the *number* of services honest (no "Address Service").

## Borderline splits and why we kept them

- **Auth vs User**: Auth owns credentials, tokens, roles (security-critical, changes rarely, login bursts). User owns
  profile & addresses (product-driven, changes often). Different data sensitivity justifies the split.
- **Restaurant vs Menu**: Restaurant is low-write metadata. Menu is the hottest read path *and* the most frequently
  edited data (availability toggles at peak). They scale and cache differently. Kept separate.
- **Order vs Payment**: Never merge. Money needs its own ledger, audit trail, and blast radius.
- **Search**: exists to teach CQRS and read models. Without it, every search hits the Restaurant/Menu write DBs.

---

## 1. API Gateway

| | |
|---|---|
| **Responsibility** | Single entry point: JWT verification, RBAC pre-check, rate limiting, request routing, header enrichment, WebSocket hub for live tracking |
| **Why independent** | Cross-cutting concerns belong in one place; services stay focused on business logic |
| **Database** | None (stateless) |
| **Redis** | Rate-limit counters (sliding window / token bucket), JWT revocation list check, Pub/Sub subscriber for order updates |
| **Kafka** | None |
| **Talks to** | All public-facing services via HTTP |
| **Failure modes** | Redis down → fail-open on rate limits (log + allow) but fail-closed on revoked-token check? We will decide and document (Phase 3). Service down → 503 with retry-after |
| **Scales** | Horizontally behind Nginx; N instances share Redis state |

## 2. Auth Service

| | |
|---|---|
| **Responsibility** | Register, login, logout, refresh tokens, password hashing, roles |
| **Why independent** | Highest security sensitivity; smallest attack surface; different release cadence |
| **Database** | PostgreSQL `auth_db`: `users(id, email, password_hash, role, status)`, `refresh_tokens(id, user_id, token_hash, expires_at, revoked_at, replaced_by)` |
| **Redis** | Brute-force counters per email/IP; short-lived revoked access-token jti set |
| **Kafka** | Produces `user.registered` (User Service creates profile, Notification sends welcome) |
| **APIs** | `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/.well-known/jwks.json` |
| **Failure modes** | Down → no new logins, but **existing sessions keep working** because the gateway verifies JWTs locally. This is the whole reason for RS256 + public key. |
| **Scales** | Stateless; bcrypt/argon2 is CPU-bound → more instances, not bigger ones |

## 3. User Service

| | |
|---|---|
| **Responsibility** | Customer/partner/owner profiles, delivery addresses |
| **Database** | PostgreSQL `user_db`: `profiles(user_id, name, phone, ...)`, `addresses(id, user_id, label, lat, lng, line1, ...)` |
| **Redis** | Cache-aside for `profile:{id}` |
| **Kafka** | Consumes `user.registered` → creates profile. Produces `user.address.updated` |
| **APIs** | `GET/PUT /users/me`, `GET/POST/PUT/DELETE /users/me/addresses` |
| **Failure modes** | Down → checkout cannot resolve an address → Order Service uses an address *snapshot* stored in the cart (graceful degradation) |

## 4. Restaurant Service

| | |
|---|---|
| **Responsibility** | Restaurant registration, ownership, operating hours, open/closed state, **order acceptance/rejection** |
| **Database** | PostgreSQL `restaurant_db`: `restaurants(id, owner_user_id, name, cuisine[], lat, lng, status, ...)`, `operating_hours`, `restaurant_orders(order_id, restaurant_id, status, accepted_at, ...)` (its own view of orders, not the Order Service table) |
| **Redis** | Cache-aside for `restaurant:{id}`; `restaurant:open:{id}` flag |
| **Kafka** | Consumes `payment.succeeded`. Produces `restaurant.updated`, `order.accepted`, `order.rejected`, `order.preparing`, `order.ready_for_pickup` |
| **APIs** | `POST /restaurants`, `GET /restaurants/:id`, `PATCH /restaurants/:id`, `POST /restaurants/:id/orders/:orderId/accept|reject|ready` |
| **Failure modes** | Restaurant does not respond within N minutes → scheduled job auto-rejects → compensation (refund). Teaches timeouts in sagas. |

## 5. Menu Service

| | |
|---|---|
| **Responsibility** | Categories, items, prices, availability. Price authority at checkout. |
| **Database** | PostgreSQL `menu_db`: `categories(id, restaurant_id, name, sort)`, `items(id, restaurant_id, category_id, name, price_cents, is_available, version)` |
| **Redis** | `menu:{restaurantId}` full-menu cache (JSON, TTL + explicit invalidation); stampede protection with a lock; negative caching for unknown ids |
| **Kafka** | Produces `menu.item.updated`, `menu.item.availability.changed` (Search consumes) |
| **APIs** | `GET /restaurants/:id/menu`, `POST/PATCH/DELETE /restaurants/:id/menu/items`, `POST /menu/validate` (internal: batch price/availability check used by Order) |
| **Failure modes** | Down at checkout → Order Service circuit breaker opens → checkout returns 503 fast rather than hanging. Cache stale → eventual consistency, bounded by TTL. |
| **Scales** | The most-read service; scales on cache hit ratio more than on instance count |

## 6. Cart Service

| | |
|---|---|
| **Responsibility** | One active cart per customer; add/update/remove items; snapshot for checkout |
| **Database** | **Redis only** (hash per `cart:{userId}`, TTL 7 days). Why not PostgreSQL? Carts are ephemeral, high-write, never joined, and losing one is annoying but not catastrophic. Redis gives sub-ms writes and free expiry. We enable AOF so a restart does not wipe carts. |
| **Kafka** | None (deliberately: carts are not business facts) |
| **APIs** | `GET /cart`, `POST /cart/items`, `PATCH /cart/items/:itemId`, `DELETE /cart/items/:itemId`, `DELETE /cart` |
| **Failure modes** | Redis down → carts unavailable → clear user-facing error; demonstrates the trade-off we accepted |

## 7. Order Service (the heart)

| | |
|---|---|
| **Responsibility** | Create orders, own the order state machine, coordinate the saga, expose tracking, enforce idempotency on Place Order |
| **Database** | PostgreSQL `order_db`: `orders(id, customer_id, restaurant_id, status, total_cents, address_snapshot jsonb, idempotency_key, version)`, `order_items(...)`, `order_status_history(order_id, from, to, at, reason)`, `outbox(id, aggregate_id, event_type, payload, created_at, published_at)`, `processed_events(event_id, processed_at)` |
| **Redis** | Idempotency-key short-circuit (`idem:{key}` → order id), distributed lock on `order:{id}` for concurrent state transitions, Pub/Sub publish `order:{id}:status` |
| **Kafka** | Produces `order.created`, `order.cancelled`, `order.completed` via **outbox**. Consumes `payment.succeeded`, `payment.failed`, `order.accepted`, `order.rejected`, `order.ready_for_pickup`, `delivery.*` |
| **APIs** | `POST /orders` (Idempotency-Key header required), `GET /orders/:id`, `GET /orders`, `POST /orders/:id/cancel` |
| **Failure modes** | Crash after DB commit but before publish → outbox relay publishes later (no lost events). Duplicate event → `processed_events` table rejects. Out-of-order → state machine rejects invalid transitions and the event is parked/retried. |
| **Scales** | Partition Kafka topics by `order_id` so all events for one order are ordered and land on the same consumer |

## 8. Payment Service

| | |
|---|---|
| **Responsibility** | Charge via mock provider, record ledger, refunds (compensation), webhook handling |
| **Database** | PostgreSQL `payment_db`: `payments(id, order_id UNIQUE, amount_cents, status, provider_ref, attempts)`, `refunds`, `outbox`, `processed_events` |
| **Redis** | None initially (idempotency is enforced by the `order_id` UNIQUE constraint, which is stronger) |
| **Kafka** | Consumes `order.created`, `order.cancelled`. Produces `payment.succeeded`, `payment.failed`, `payment.refunded` |
| **APIs** | `POST /payments { orderId, paymentMethod }` (Idempotency-Key required, customer), `GET /payments/:id`, `GET /payments?orderId=`; calls order-service's `GET /internal/orders/:id` and `POST /internal/orders/:id/payment` (5.4). `POST /payments/webhook` when a real provider arrives |
| **Failure modes** | Provider takes 30 s → timeout + retry with backoff + circuit breaker. Provider succeeds but we crash → on restart, reconcile by querying provider with our idempotency key. Same `order.created` twice → UNIQUE violation → treated as success. |
| **Mock provider** | Since 5.4: an in-process `MockPsp` behind the `PaymentProvider` interface, idempotent on its key, behaviour chosen by the method token (`pm_card_ok`, `pm_card_declined`, `pm_psp_unavailable`, `pm_psp_flaky`). A separate chaos container stays an option for Phase 10 load tests |

## 9. Delivery Service

| | |
|---|---|
| **Responsibility** | Partner availability, location ingestion, assignment (nearest available), pickup/delivery progression |
| **Database** | PostgreSQL `delivery_db`: `partners(user_id, status, vehicle)`, `assignments(id, order_id UNIQUE, partner_id, status, assigned_at, ...)` |
| **Redis** | `GEOADD partners:online` for nearest-partner queries; `partner:{id}:location`; lock on `assign:{orderId}` so two instances do not double-assign |
| **Kafka** | Consumes `order.accepted` (start looking for a partner), `order.ready_for_pickup`. Produces `delivery.assigned`, `delivery.picked_up`, `delivery.delivered`, `delivery.unassignable` |
| **APIs** | `POST /delivery/partners/me/status`, `POST /delivery/partners/me/location`, `POST /delivery/assignments/:id/accept|pickup|deliver` |
| **Failure modes** | No partner within radius → retry with expanding radius, then `delivery.unassignable` → Order may cancel + refund |

## 10. Notification Service

| | |
|---|---|
| **Responsibility** | Turn events into emails / simulated push; keep a delivery log |
| **Database** | **MongoDB** `notification_log`. Genuine reason: each notification is a heterogeneous document (email has subject/body/html, push has title/payload/device), it is append-only, never joined, high-volume, and needs TTL expiry. A relational schema here is all nulls and migrations for no benefit. |
| **Redis** | Dedup set `notif:sent:{eventId}` (short TTL) |
| **Kafka** | Consumes *everything* relevant: `user.registered`, `order.*`, `payment.*`, `delivery.*`. Dedicated consumer group with retry topic + DLQ |
| **APIs** | `GET /notifications` (customer inbox), admin resend |
| **Failure modes** | Down → events pile up in Kafka; on restart it catches up. Email provider down → retry topic with backoff → DLQ after N attempts. **Nothing else in the system notices.** |

## 11. Search Service

| | |
|---|---|
| **Responsibility** | Search restaurants & dishes by text, cuisine, distance; "open now" filter |
| **Database** | PostgreSQL `search_db` as a **denormalised read model** (`restaurant_search(restaurant_id, name, cuisines, dish_names, lat, lng, is_open, rating, tsv tsvector)`) with GIN index. Phase 12 optional: swap for Elasticsearch/OpenSearch and discuss when that is worth it. |
| **Redis** | Cache popular query results with short TTL |
| **Kafka** | Consumes `restaurant.updated`, `menu.item.updated`, `restaurant.open_state.changed` → rebuilds its row. This is CQRS: writes go to Restaurant/Menu; reads come here. |
| **APIs** | `GET /search?q=&lat=&lng=&cuisine=&openNow=` |
| **Failure modes** | Lags behind writes by seconds (eventual consistency, visible and measurable). Down → browse by direct restaurant id still works. |
