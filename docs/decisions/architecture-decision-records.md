# Architecture Decision Records (ADRs)

Format: **Context → Options → Decision → Consequences**. Newest at the bottom. Never delete an ADR; supersede it.

---

## ADR-001: Microservices over modular monolith

**Context.** Learning goal is distributed systems. A monolith would hide exactly the problems we want to practise.
**Options.** Modular monolith; microservices; "distributed monolith" (services sharing a DB).
**Decision.** Microservices with strict database-per-service.
**Consequences.** We must build sagas, outbox, idempotency, tracing. Operational cost is high. We accept this because
it is the curriculum. We will keep the service count at 11 and resist further splitting.

## ADR-002: Node.js + TypeScript + Express

**Context.** Existing MERN skills; want to go deep, not wide.
**Options.** Express; Fastify (faster, schema-first); NestJS (opinionated, heavy DI).
**Decision.** Express with TypeScript, strict mode, and a thin shared `common` package.
**Consequences.** We hand-roll structure (routes/controllers/services/repositories). We learn *why* frameworks exist.
Fastify would be ~2× throughput on hello-world; irrelevant at our scale where DB and network dominate.

## ADR-003: PostgreSQL as the default database

**Context.** Orders, payments, menus are relational, need constraints, transactions, and joins.
**Options.** PostgreSQL; MongoDB (familiar); MySQL.
**Decision.** PostgreSQL for every service except Notification.
**Why not MongoDB.** Multi-document transactions exist but are slower and awkward; no foreign keys; schema drift is
the default failure mode. `payments.order_id UNIQUE` is a one-line idempotency guarantee in PostgreSQL. Also:
`tsvector` full-text search, `jsonb` for snapshots, mature CDC via Debezium (logical replication).
**Consequences.** We must learn SQL properly: indexes, EXPLAIN ANALYZE, connection pooling, migrations.

## ADR-004: MongoDB only for the Notification log

**Context.** Notification records are heterogeneous, append-only, high-volume, TTL-expiring, never joined.
**Decision.** MongoDB with a TTL index.
**Consequences.** One more container. A clean example of "right tool for the data shape" rather than tribalism.

## ADR-005: Prisma ORM

**Options.** Prisma (schema-first, generated types, great migrations, familiar to Mongoose users); Drizzle
(SQL-first, lighter, closer to raw SQL); Knex/raw `pg`.
**Decision.** Prisma. Migrations and type safety matter more than the thin runtime overhead.
**Consequences.** For hot paths and tricky queries (search, outbox polling with `FOR UPDATE SKIP LOCKED`) we will
drop to `prisma.$queryRaw`. That is intentional: you learn when ORMs stop helping.
**Update (Phase 3.1).** Prisma 7: datasource URL lives in `prisma.config.ts`, the client uses a driver adapter
(`@prisma/adapter-pg`, no Rust engine), generated code in `src/generated` is git-ignored. Dev roles get CREATEDB
for the shadow database used by `migrate dev`; production runs `migrate deploy`, which needs none.

## ADR-006: Zod for validation

**Options.** Zod; Joi; class-validator.
**Decision.** Zod. Schemas double as TypeScript types; the same schemas validate env vars, HTTP bodies, and Kafka
event payloads (`packages/event-contracts`).

## ADR-007: Apache Kafka over RabbitMQ

**Context.** Events must be durable, replayable, ordered per order, consumed by multiple independent groups.
**Options.** Kafka; RabbitMQ; Redis Streams; NATS JetStream.
**Decision.** Kafka (KRaft mode, no ZooKeeper).
**Why not RabbitMQ.** RabbitMQ is a smart broker / dumb consumer queue: once a message is acked it is gone, and
fan-out to N consumers means N queues. Kafka is a dumb broker / smart consumer log: the same event is read by Order,
Restaurant, Notification independently, offsets let a crashed consumer resume, and we can *replay* history to rebuild
the Search read model. RabbitMQ wins for complex routing and per-message TTL/priority; we do not need those.
**Consequences.** Heavier to run; partitions and consumer groups must be understood, not ignored. Exactly what we want.

## ADR-008: Redis for cache, carts, rate limits, locks, pub/sub, geo

**Options.** In-process memory cache; Redis; Memcached.
**Decision.** Redis.
**Why not in-memory.** With N gateway instances, an in-memory rate limiter lets a client do N× the limit. Carts in
memory die with the process. Pub/Sub across instances needs a shared broker. Redis gives shared state with sub-ms
latency. Memcached has no data structures (no sorted sets for sliding windows, no GEO).
**Consequences.** Redis becomes a dependency to protect: every usage documents its "Redis is down" behaviour.

## ADR-009: Nginx at the edge, custom Express API Gateway behind it

**Options.** Nginx only (with Lua/njs for JWT); Kong/Traefik/Envoy; Node reverse proxy only; both layers.
**Decision.** Both. Nginx does L7 routing, TLS, load balancing, WebSocket upgrade, request limits. Gateway does
JWT, RBAC, rate limiting, header enrichment, WebSocket hub.
**Why not Node for the edge.** Nginx is C, event-driven, handles tens of thousands of connections per core, and has
battle-tested TLS and buffering. A Node proxy would be the first thing to fall over in a spike.
**Why not Kong.** It would hide the logic we want to learn. We may compare with Kong in Phase 12.
**Consequences.** Two hops before any service. ~1 ms extra. Acceptable.
**Update (Milestone 3.4).** Implemented as `services/api-gateway`. Nginx now has a single upstream (the gateway);
the gateway owns the route table (`src/routes.ts`) with a per-route auth mode (`public` / `optional` /
`required`). The proxy itself is ~80 lines on `node:http` rather than `http-proxy-middleware`: v4 requires Node ≥
22.15 and v3 sits on the unmaintained `http-proxy` 1.x. Swap to a library later if WebSocket proxying (8.6) makes
the hand-rolled version grow.

## ADR-010: JWT with RS256, short access tokens, rotating refresh tokens in HTTP-only cookies

**Options.** Sessions in Redis; HS256 JWT (shared secret); RS256 JWT (public/private key).
**Decision.** RS256. Auth Service holds the private key; gateway fetches the public key (JWKS) and verifies locally.
**Consequences.** Auth Service downtime does not break existing sessions. Revocation needs a Redis denylist of
`jti` for the access-token lifetime (15 min). Refresh tokens are opaque, stored hashed, rotated on use, with reuse
detection.

## ADR-018: Identity propagation by trusted headers, not per-service JWT verification

**Context.** Once the gateway has verified an access token, services need to know who is calling.
**Options.** (a) Forward the JWT and have every service verify it again (zero trust inside the network).
(b) Gateway verifies once and forwards `x-user-id` / `x-user-role`; services trust those headers.
(c) Gateway signs its own short-lived internal token.
**Decision.** (b). The gateway strips any client-sent `x-user-*` and `Authorization` headers, verifies, then
stamps the headers from the verified claims. Services read them via `userContext()` in `@foodflow/common`.
**Why.** One verifier to get right and to rotate keys in; no crypto per hop; services stay simple. (a) is safer
but repeats JWKS caching and error mapping in 10 services; (c) is (a) with extra steps.
**Precondition.** Services must be unreachable except through the gateway (compose `expose:` only, never
`ports:`). This is a stated invariant; violating it makes the headers forgeable.
**Consequences.** Fine for one private network. If a second ingress, a service mesh, or a third-party caller ever
appears, revisit: move to (c) or mTLS. RBAC (3.5) builds on `req.user.role` from these headers.

## ADR-019: Coarse RBAC at the gateway, repeated in services; ownership only in services

**Context.** Who may call what, once the gateway knows who is calling (ADR-018).
**Options.** (a) Roles checked only at the gateway. (b) Only in services. (c) Both, with ownership rules only
in services. (d) A policy engine (OPA/OpenFGA) called per request.
**Decision.** (c). The gateway route table declares `methods` and `roles` per prefix and answers 403 before any
upstream is touched. Services re-check with `requireRole()`; ownership checks live next to the data. Roles are a
flat list (`ROLES` in `@foodflow/common`), no hierarchy, mirrored by the Prisma enum.
**Why.** (a) alone makes every service's correctness depend on a config file it cannot see. (b) alone lets junk
reach the network and scatters the policy across ten repos. (d) is the right answer at Zanzibar scale and the
wrong one for learning what it replaces.
**Consequences.** Role changes take effect on the next token (≤ 15 min). Actions that cannot tolerate that must
re-read the role or use a `jti` denylist (ADR-010). Revisit (d) if ownership rules start to repeat across services.

## ADR-020: Rate limiting at the gateway in Redis: token bucket by default, sliding window for credentials, fail open

**Context.** Brute force on login, runaway clients, and fairness across callers; several gateway instances later.
**Options.** In-memory fixed window; Redis sliding-window log; Redis token bucket; nginx `limit_req`; a managed
edge (Cloudflare) later.
**Decision.** Redis-backed, at the gateway, after authentication. Token bucket (burst 60, 2/s) per user id or IP
as the default; sliding-window log (10 per 60 s per IP) on `/auth/login` and `/auth/register`. Check-and-update
runs in Lua for atomicity. Redis unreachable → fail open, logged, readiness degraded (`RATE_LIMIT_FAIL_OPEN`).
**Why.** In-memory limits break with the second instance and have the boundary burst. nginx `limit_req` only
knows IPs, not users. The token bucket expresses "bursts fine, sustained not" which windows cannot; the sliding
log is exact where exactness matters and cheap because those limits are small.
**Consequences.** One Redis round trip per request (~0.3 ms on the private network). Per-IP limits mis-treat shared
NATs; Phase 7/9 may add per-route cost weights and backend-aware load shedding. Keys carry TTLs; `noeviction`
stays.

## ADR-021: Browser security at the gateway: explicit headers, CORS allowlist with credentials, Origin-check CSRF posture, JSON-only envelope

**Context.** A SPA (Phase 10) will call the API from another origin with a `SameSite=Strict` refresh cookie;
responses must be safe if a browser ever renders them; the gateway is the one place every request passes.
**Options.** Helmet defaults vs an explicit header set; `cors` package vs hand-rolled; CSRF via synchroniser
tokens, double-submit cookie, `Origin` check, or SameSite alone; body validation at the gateway vs services only.
**Decision.** Explicit Helmet config for an API (`default-src 'none'`, `nosniff`, `DENY`, HSTS, `no-referrer`,
CORP). Hand-rolled CORS: exact-origin allowlist (`CORS_ALLOWED_ORIGINS`), credentials on, `Vary: Origin`,
preflights answered at the gateway, rate-limit headers exposed. CSRF: header-borne access token +
`SameSite=Strict` cookie + gateway refusal of unsafe methods whose `Origin` is not ours or allowed; no CSRF
tokens. Envelope guard: allowed methods, URL length, dot-segment-free paths, `Content-Length` cap, JSON-only
bodies, plus a streaming byte cap in the proxy; nginx returns the same JSON shape for its own `413`.
**Why.** Helmet defaults assume HTML; naming each header makes each one a decision. The CORS logic is 40 lines
and every line is a browser rule worth knowing. Synchroniser tokens add server state and SPA plumbing to defend
against a request class our token placement already excludes. Envelope checks at the edge are cheaper than in
every service and make path-confusion impossible by construction.
**Consequences.** Non-JSON endpoints (file uploads) will need a per-route opt-out of the `415` rule. A SPA on a
different *site* would need `SameSite=None` cookies and would then rely on the Origin check as the primary CSRF
defence. HSTS is inert until TLS (Phase 11); `includeSubDomains` must be reviewed before any non-TLS subdomain
goes live.

## ADR-022: Profiles in a separate user-service, created lazily, keyed by the auth user id

**Context.** Profile data (name, phone, addresses) is needed by order and delivery, changes often, and must not
live beside password hashes. Something has to create the profile row after registration.
**Options.** Profile columns in auth_db; a synchronous call from auth-service at registration; a
`UserRegistered` event (Phase 6); lazy creation on first authenticated touch.
**Decision.** Separate `user-service` owning `user_db` (`profiles`, `addresses`), primary key = token `sub`, no
cross-database foreign key. Lazy creation by upsert now; the same upsert will serve the Phase 6 event consumer.
Ownership is expressed in WHERE clauses (404, never 403, for someone else's row). Per-user invariants (address
limit, single default) run in a transaction under `SELECT ... FOR UPDATE` on the profile row. `PUT` is full
replacement; all input schemas are `.strict()`. `GET /users/:id` is ADMIN-only at the gateway and in the service.
**Why.** Separate blast radius and change rate; no availability coupling between registration and profiles;
the upsert is idempotent so switching to events later costs nothing; the row lock gives per-user serialisation
without a global lock or a partial index Prisma cannot express.
**Consequences.** A profile can exist for a deleted user until Phase 6 adds a `UserDeleted` consumer. Admin reads
do not lazily create, so a never-logged-in user is a 404 there. Orders will copy the address at checkout rather
than reference it, so later edits never rewrite history.

## ADR-023: Restaurant lifecycle by role, visibility and ownership in queries, compare-and-set status changes

**Context.** The restaurant-service placeholder had to become real CRUD. Open questions: who may create, edit,
publish, suspend and delete a restaurant; how a draft stays invisible; how to page a public list; how to keep
slugs unique; how status changes behave under concurrency.
**Options.** Ownership checked in the gateway (it has no data) or in the service; load-compare-act or ownership in
the WHERE clause; booleans (`isPublished`, `isSuspended`) or one status enum with a transition table; row locks
(as in 4.1) or compare-and-set for status; OFFSET or keyset pagination; pre-checking slugs or relying on the index;
hard delete, soft delete, or delete-drafts-only.
**Decision.** `restaurant-service` owns `restaurant_db` (`restaurants`, `owner_id` = token `sub`, no cross-database
FK). Only RESTAURANT_OWNER creates (an admin-owned restaurant is not a state we want); owner writes carry
`owner_id` in the WHERE clause (404, never 403). Reads carry visibility in the WHERE clause: ACTIVE to all, any
status to the owner and to admins. One `status` enum (DRAFT, ACTIVE, SUSPENDED) with a transition table keyed by
role: owner DRAFT→ACTIVE; admin DRAFT/ACTIVE→SUSPENDED and SUSPENDED→ACTIVE. Status changes are compare-and-set
(`UPDATE ... WHERE id AND status = expected`, 409 on zero rows). Public list is keyset-paginated by uuid v7 id with
`limit + 1` lookahead and an opaque cursor. Slugs are name + 6-hex suffix, unique index, P2002 retried once.
`DELETE` only for drafts; live restaurants are retired by status. Gateway: `/restaurants/mine` RESTAURANT_OWNER
only; writes under `/restaurants` RESTAURANT_OWNER or ADMIN; reads optional auth.
**Why.** The service has the data ownership needs; WHERE-clause ownership has no race and leaks nothing; the
transition table is the whole policy in one place and respects flat roles; compare-and-set fits rare conflicts
with a single-row rule and holds no lock; keyset is O(1) per page and stable under inserts; the index is the
only reliable uniqueness check; dangling ids across databases are worse than a 409.
**Consequences.** No jump-to-page-N. A renamed restaurant keeps its slug. Other services will learn about
suspensions through events (Phase 6); until then they must tolerate a 404 from this service. Hours are plain
"HH:MM" strings; "is it open now" needs the restaurant's timezone and is deferred.

## ADR-024: Menu-service with cache-aside reads, an internal restaurant lookup, and `/menus` as its own prefix

**Context.** Menus are read far more than written and are needed by the browse flow, the cart and the order.
Menu-service must also answer "may this caller edit this restaurant's menu?" and "is this restaurant listed?",
facts owned by restaurant-service in another database.
**Options.** For reads: no cache; cache-aside in Redis; read-through/write-through layer; HTTP caching only. For
the cross-service facts: a synchronous internal HTTP call; replicating owner/status into menu_db via events
(Phase 6); trusting a client-supplied owner id. For URLs: `/restaurants/:id/menu` with pattern routing at the
gateway, or `/menus/:restaurantId` with prefix routing.
**Decision.** `menu-service` owns `menu_db` (`menu_categories` unique per restaurant+name, `menu_items` with
integer `price_minor`, cascade on category delete). Public `GET /menus/:restaurantId` is cache-aside in Redis
(`menu:<id>`, TTL 60 s); every write deletes the key after the database commit. The restaurant summary
(id, owner, status) comes from `GET /internal/restaurants/:id` on restaurant-service with a 2 s timeout, 404→null,
anything else→503, request id forwarded; it is cached for 30 s, never when absent. Writes require
RESTAURANT_OWNER and the restaurant's owner id to equal the caller's (else 404). Visibility mirrors 4.2. Redis
failures degrade to the database; `X-Cache: HIT|MISS` exposes the outcome. `/internal` has no gateway route.
**Why.** Cache-aside is the pattern you can build from GET/SET/DEL and whose failure modes (stale window,
invalidation race) are explicit and bounded by the TTL; the synchronous lookup is the minimum that makes
ownership real today and will be replaced, not rewritten, by events; prefix-only routing keeps the gateway
simple; negative caching would turn transient errors into pinned "not found".
**Consequences.** A suspended restaurant's menu can stay visible for up to 30 s; a menu can be stale for up to
60 s after a lost invalidation race. Menu reads depend on restaurant-service being reachable (a 503 when it is
not) until Phase 6 replicates the summary locally. No retries or circuit breaker yet (Milestone 4.5).

## ADR-025: Cart-service on Redis only: one hash per user, Lua for invariants, sliding TTL, idempotent PUT

**Context.** ADR-005 decided carts live in Redis. 4.4 had to choose the data structure, how to keep "one
restaurant per cart" and "at most N lines" correct under concurrent requests, how carts expire, what the cart
stores about an item, and how the API addresses a cart.
**Options.** JSON string per cart vs hash per cart vs a key per line; read-modify-write vs `WATCH`/`MULTI` vs
Lua; expiry by sweeper vs TTL; store item ids only vs snapshot name and price; `/carts/:id` vs `/cart`;
POST "add one" vs PUT absolute quantity; swallow Redis errors (as the cache does) vs surface them.
**Decision.** Hash `cart:<userId>` with cart-level fields and `q:`/`l:` fields per item. One Lua script performs
"set line": restaurant mismatch → 409 `CART_RESTAURANT_MISMATCH` (client clears explicitly), line limit → 422,
quantity 0 removes the line, last removal deletes the key, every write `EXPIRE`s to `CART_TTL_SECONDS`
(7 days). Snapshot of name, price and currency taken from menu-service's `GET /internal/items/:id` (bypasses the
menu cache; 2 s timeout; 503 on failure; unavailable item → 422). Totals computed on read. `PUT
/cart/items/:itemId { quantity }` is the only write shape; `DELETE /cart` clears. Redis errors become 503 and
Redis is a required readiness check. Gateway: `/cart` requires any authenticated role.
**Why.** A hash gives per-line updates and one-round-trip reads; Lua makes check-then-act atomic without client
retries; a sliding TTL implements the business rule with no sweeper; idempotent PUT makes retries safe; snapshots
make the cart page honest while checkout stays authoritative; the store must fail loudly where the cache fails
quietly; no id in the URL means no ownership bug is possible.
**Consequences.** A reprice after adding is not reflected until checkout re-validates. The single-restaurant
rule is enforced by the cart, so a multi-restaurant order needs a product decision, not a code change. Carts
share `maxmemory` with the caches until Phase 7 splits Redis instances.

## ADR-026: One internal HTTP client: timeout, GET-only retries with jittered backoff, retry budget, circuit breaker

**Context.** 4.3 and 4.4 each hand-wrote a `fetch` with a timeout. Every later service will call others too.
A transient fault deserved a retry; a dead dependency must not be hammered or waited on.
**Options.** Keep per-service copies vs one client in `@foodflow/common`; retry everything vs GET only; fixed
vs exponential vs jittered backoff; per-request attempt cap only vs a global retry budget; no breaker vs
consecutive-failure breaker vs rolling failure-rate breaker; report the breaker in readiness or not; a library
(cockatiel, opossum) vs ~150 lines we understand.
**Decision.** `InternalClient` in `@foodflow/common` (`get<T>(path, { requestId })`): per-attempt
`AbortSignal.timeout`; up to `INTERNAL_CALL_MAX_ATTEMPTS` (3) attempts for GET only; backoff
`random(0, min(1000, 50·2^(n-1)))` ms; a `RetryBudget` of 10 + 20 % of the last 10 s of requests; a
`CircuitBreaker` that opens after `INTERNAL_BREAKER_FAILURE_THRESHOLD` (5) consecutive failed calls for
`INTERNAL_BREAKER_COOLDOWN_MS` (10 s), then allows one probe. 404 → null; other 4xx → 503, not retried, not a
failure, logged at error; 5xx/timeout/network/bad JSON → failure, retried, then 503. Breaker transitions are
logged; the state is not a readiness check. Both existing lookups became thin adapters over the client. Seams
(`fetch`, `sleep`, `random`, `now`) are injectable, so the behaviour is unit-tested without sockets.
**Why.** Identical behaviour for every cross-service call, written once; retries fix blips without amplifying
outages; the breaker turns waiting into failing fast and gives the dependency quiet time; readiness stays
about this instance so one upstream outage cannot cascade through health checks. Hand-written over a library
because the point of this phase is to understand the mechanisms; swapping in a library later is an adapter.
**Consequences.** No POST client until Phase 5 defines idempotency keys. The breaker is per process, so each
replica trips independently (fine; a shared breaker needs shared state and is not worth it). Consecutive-failure
tripping can open on a short burst; a rate-based trip is a later refinement. Worst-case latency for a dead
dependency before the breaker opens is attempts × timeout plus backoff, documented in the config comments.

## ADR-027: Migration discipline: forward-only Prisma migrations, applied by a job, expand/contract, drift checked

**Context.** Four services own PostgreSQL schemas (more coming). Until 4.6 each was migrated by hand from the
host with four separate commands, nothing checked that `schema.prisma` and the migrations folder agreed, and
there was no way to migrate inside the compose network.
**Options.** Migrate on service boot vs a separate job; service images carrying the Prisma CLI vs a dedicated
migrator image; `db push` vs migration files; down migrations vs forward-only; drift via shadow database vs
via the live database; SQL seeds vs seeding through the API.
**Decision.** Migrations are forward-only files committed with the code and immutable once merged. They are
applied by a job, never on boot: `infrastructure/migrate/` builds a small image (Prisma CLI + each service's
`prisma/` folder and config) and `docker compose run --rm migrate [deploy|status]` runs every database in
turn (profile `tools`, so `up` never starts it). From the host, `pnpm db:migrate:deploy` / `db:migrate:test`
/ `db:migrate:status` fan out over the services. `pnpm db:check` = `migrate status` plus
`migrate diff --from-config-datasource --to-schema --exit-code` per service, exit 2 on drift, for CI (Phase 11).
Schema changes follow expand/contract (add nullable → dual-write/backfill → contract later). Demo data is created
through the API by `pnpm seed:demo`, idempotently.
**Why.** One process, once per release, before the new version starts: no replica races, no CLI in runtime
images, a path to DDL-free service roles. Forward-only because production data cannot be un-happened. Live
database diffing needs no shadow database and tests the database that will be deployed to. API seeding keeps
every invariant and cross-database ownership rule intact.
**Consequences.** A rename is three releases. `db:check` needs a reachable database (CI will start Postgres).
The migrator image must be rebuilt when a migration is added (compose does this on `run` when the context
changed). Service roles still have DDL rights until Phase 11 separates a migration role from a runtime role.

## ADR-028: Order-service checkout: menu as price authority, snapshots, single-transaction aggregate, table-driven state machine

**Context.** 5.1 turns a cart into an order, synchronously (Kafka arrives in Phase 6). It had to decide where
prices come from, what the order stores, how it is written, and how status changes are governed.
**Options.** Trust cart prices vs re-validate against menu-service; reject on price change vs silently use the
new price; store item/address ids vs snapshots; one transaction vs several writes; clear the cart inside
checkout's failure path vs best effort; ifs in the service vs a transition table; DELETE /orders/:id vs POST
/orders/:id/cancel; order-service calling `/cart` with a borrowed identity header vs a dedicated internal
endpoint.
**Decision.** `POST /orders { addressId }` (CUSTOMER only): read `GET /internal/carts/:userId`, snapshot
`GET /internal/users/:userId/addresses/:id`, require the restaurant ACTIVE via restaurant-service, re-fetch
every line from `GET /internal/items/:id` (422 for missing/unavailable/foreign/currency mismatch, 409
`PRICE_CHANGED` with per-line details), compute totals with a flat `DELIVERY_FEE_MINOR`, write order + lines +
first history row in one transaction, then `DELETE /internal/carts/:userId` best effort. Reads are
ownership-scoped (admin excepted); `GET /orders` is keyset by uuid v7 id descending. `POST /orders/:id/cancel`
is read-decide-CAS with a history row, governed by one transition table covering the whole lifecycle with the
actor allowed for each edge. One `InternalClient` per upstream. New internal endpoints on cart-service and
user-service; gateway prefix `/orders` (auth required).
**Why.** Money correctness: the menu is the only price authority and the client supplies none. History: an
order must describe the past when the menu and address book have moved on. Atomicity where it is possible,
honesty where it is not. A table makes the lifecycle reviewable and testable as a graph. Per-upstream clients
keep one dead dependency from tripping the breaker to a healthy one.
**Consequences.** Checkout fans out four internal calls (latency adds up; items are validated in parallel).
No idempotency yet: a retried POST creates two orders (5.2). No `version` column yet: CAS on status alone
(5.3). Restaurant owners cannot see their orders yet (5.5). 404 from cart-service is treated as an empty cart.

## ADR-029: Idempotency-Key on checkout, stored in Postgres and completed inside the order transaction

**Context.** A client that times out on `POST /orders` cannot know whether the order was created. Retrying
blindly doubles the order; not retrying loses it. 5.2 makes the retry safe.
**Options.** Key in Redis (SET NX + TTL) vs a Postgres row with a unique index; complete the key after the
handler (middleware only) vs inside the order's transaction; replay the original response vs re-run checkout
and hope; store 4xx outcomes vs only 2xx; treat an in-flight duplicate as 409 vs block until the first
finishes; a fixed "in progress" state vs a lease that a retry can take over; header optional vs required.
**Decision.** `Idempotency-Key` is REQUIRED on `POST /orders` (400 without it). Table `idempotency_keys`
with UNIQUE (customer_id, key), a SHA-256 fingerprint of method + path + canonical body, state
IN_PROGRESS/COMPLETED, a `lease_token`, the stored response, and `expires_at` (24 h). The middleware
reserves the key (INSERT; on conflict: expired → delete and retry, fingerprint differs → 422
`IDEMPOTENCY_KEY_REUSED`, COMPLETED → replay with `Idempotency-Replayed: true`, IN_PROGRESS within the
lease → 409 `IDEMPOTENCY_REQUEST_IN_PROGRESS` + `Retry-After`, IN_PROGRESS past the lease → take it over
by compare-and-set on the lease token). Checkout completes the key INSIDE the order transaction with a
compare-and-set on the lease token (0 rows → roll back, `IDEMPOTENCY_LEASE_LOST`). A 4xx is stored and
replayed; a 5xx releases the reservation. Expired rows are swept every 10 minutes. Gateway CORS allows the
request header and exposes `Idempotency-Replayed`.
**Why.** Postgres, not Redis: the key and the order must commit together, which only works in one database,
and the unique index is already the exactly-once referee; a replay is a primary-key read. Required, not
optional: a checkout that can be doubled is a bug the client can forget to avoid. Stored 4xx: "your cart was
empty" is the answer to THAT attempt; the client mints a new key for a new attempt. Released 5xx: the server
never gave an answer, so the retry deserves a real attempt. Lease takeover: a crashed attempt must not block
the key for 24 hours; the lease-token CAS guarantees the slow original cannot commit after a takeover.
**Consequences.** Clients must mint a key per attempt (the Postman request does). The replayed body carries
the original `requestId`. Two customers may share a key (scoped per customer). The lease (30 s) must exceed
the slowest honest checkout; a shorter lease risks a rollback on a slow but alive attempt. The middleware is
service-local for now; payment-service (5.4) is the second user and the moment it moves to `@foodflow/common`.

## ADR-030: Optimistic locking on orders with a version column, surfaced as ETag / If-Match, shipped as expand-and-contract

**Context.** 5.1's compare-and-set named the status only. 5.4 and 5.5 add writes that leave the status alone
(payment id, restaurant decision, partner assignment), and two such writers could both succeed and silently
overwrite each other. The column also had to be added to a table that, in production, is live and large.
**Options.** `SELECT ... FOR UPDATE` around every write (pessimistic) vs a version column (optimistic);
version checked server-side only vs also offered to clients as an HTTP validator; `updated_at` as the
validator vs an integer; one migration `ADD COLUMN ... NOT NULL DEFAULT 0` vs expand/backfill/contract;
`SET NOT NULL` directly vs via a `NOT VALID` CHECK constraint.
**Decision.** `orders.version INTEGER NOT NULL DEFAULT 0`. Every write is `UPDATE ... WHERE id = ? AND
status = ? AND version = ?` and bumps the version; zero rows → 409 `ORDER_MODIFIED`. `GET /orders/:id`
(and the 201 / cancel responses) send `ETag: "<version>"`; `POST /orders/:id/cancel` accepts an optional
`If-Match` (`*`, one tag, or a list; weak markers tolerated) and answers 412 `PRECONDITION_FAILED` when it
does not match the current version, 400 `INVALID_IF_MATCH` when unparseable. Three migrations: expand
(`ADD COLUMN version INTEGER DEFAULT 0`, catalog default, no rewrite), backfill (`UPDATE ... WHERE version
IS NULL`, batched by a script at scale), contract (`CHECK (version IS NOT NULL) NOT VALID` → `VALIDATE
CONSTRAINT` → `SET NOT NULL` → drop the CHECK). Gateway CORS allows `If-Match` and exposes `ETag`.
**Why.** Optimistic because conflicts are rare and the row is read before every decision anyway; a row lock
would hold a connection across four upstream calls. An integer because it is exact and cheap to compare;
timestamps collide and depend on clocks. Offered as ETag because the client's own read is a fact the server
cannot know otherwise: the server-side CAS protects against lost updates between read and write inside ONE
request, If-Match protects the client's decision made from an EARLIER read. Expand/contract because a single
`ADD COLUMN NOT NULL` without a default rewrites the table under an exclusive lock, and a plain
`SET NOT NULL` scans it under the same lock; the NOT VALID route keeps reads and writes flowing.
**Consequences.** Every repository write must carry the expected version (the type system enforces it on
`transition`). Clients that ignore ETags lose nothing; clients that use them get 412 instead of acting on a
stale view. The three-step migration ships in one release here but is designed to ship across three in
production; `pnpm db:check` confirms the final state matches `schema.prisma`. nginx gzip downgrades the ETag to
weak (`W/"n"`) on the wire; `parseIfMatch` compares versions and ignores the marker, a documented deviation
from RFC 9110's strong-comparison rule for `If-Match`.

## ADR-031: Payment-service with one payment per order, a PSP behind an interface, our id as its idempotency key, order updates idempotent by state

**Context.** Phase 5's goal is "place → pay → accept, synchronously, with idempotency". 5.4 takes the money: a
second service, a provider we do not control, and the first cross-service WRITE (order-service must learn the
outcome). Every step can fail or time out, and with money "do it twice" is the worst outcome of all.
**Options.** Payment logic inside order-service vs its own service; the mock PSP as a separate container vs an
in-process adapter behind an interface; order-service orchestrating (`POST /orders/:id/pay`) vs payment-service
driving the order through internal endpoints; one payment row per order (unique) vs a row per attempt; the
Idempotency-Key completed inside a transaction (as checkout does) vs by the middleware; a declined card as 201 with
status FAILED vs 402; `InternalClient` retrying POSTs never vs always vs only with a key; the idempotency
middleware copied into payment-service vs lifted to `@foodflow/common`.
**Decision.** `payment-service :4007` owns `payment_db`. `POST /payments { orderId, paymentMethod }` (CUSTOMER,
`Idempotency-Key` required) runs a RESUMABLE sequence: read the order via `GET /internal/orders/:id` (amount,
currency, owner and state are the order's, never the client's); find-or-create the payment (`payments.order_id`
UNIQUE); report PENDING to `POST /internal/orders/:id/payment` (CREATED → PAYMENT_PENDING, actor SYSTEM, attaches
`orders.payment_id`); charge the `PaymentProvider` with the payment id as the PSP's idempotency key; settle by
compare-and-set on (INITIATED, version); report SUCCEEDED / FAILED (→ PAID / PAYMENT_FAILED); stamp
`order_notified_at`. Declined → 402 `PAYMENT_DECLINED` (stored, replayed). PSP silent → 503 `PSP_UNAVAILABLE`
(the client's key is released, the row stays INITIATED, the retry resumes with the same PSP key). order-service
down → 503. The order refusing a SUCCEEDED report → 409 `ORDER_NOT_PAYABLE`, logged at error as refund-required,
row left un-acknowledged. The internal report is idempotent BY STATE: the same report again is the same answer
and no write; a contradicting one is 409. `InternalClient.post` retries only when given an idempotency key and
surfaces any 4xx as `UpstreamRejectedError`. The middleware, fingerprint, store interface and an in-memory store
moved to `@foodflow/common`; each service keeps its own Prisma store. `MockPsp` is in-process, decides from the
method token (`pm_card_ok`, `pm_card_declined`, `pm_card_insufficient_funds`, `pm_psp_unavailable`,
`pm_psp_flaky`) and is idempotent on its key. Gateway: `/payments` POST is CUSTOMER-only; `PAYMENT_SERVICE_URL`.
The migrator covers six databases; `orders.payment_id` arrived as one nullable migration.
**Why.** Its own service because money needs its own ledger, audit trail and blast radius (ADR-001). Payment-service
drives the order because it is the party that learns the outcome: in Phase 6 its two reports become
`payment.pending` / `payment.succeeded` / `payment.failed` events and nothing else moves. One row per order because
PAYMENT_FAILED is terminal in the state machine, so a second attempt is a new order; that unique index is a
referee stronger than any client key, which is why the Idempotency-Key can be completed by the middleware here: a
crash between row and response cannot create a second payment. PENDING before charging so a crash between the two
leaves the order naming the payment that may hold its money. 402 because a declined card is THE answer to that
attempt. POST retried only with a key because a blind retry of a command is how cards get charged twice. In-process
mock because the boundary that teaches is the interface, not the socket, and the token-driven behaviour gives the
drills chaos without a chaos container. Lifted now because a second copy is the moment an abstraction is proven,
and only the protocol because the persistence is bound to each service's generated client.
**Consequences.** Gaps left on purpose for 5.5, 5.6 and Phase 6: money taken for an order cancelled during the charge is
only logged (refund = 5.6); a settled payment whose order never acknowledged it heals only through the client's
retry (a reconciliation job is Phase 6/11); the mock PSP forgets its keys on restart. A late duplicate with a NEW key
on a paid order is 409, not a replay: replays belong to the same key. Switching payment method while an attempt is
unsettled is 409 `PAYMENT_IN_PROGRESS`. `GET /payments?orderId=` is a list of at most one.

## ADR-032: The restaurant's queue and decision live on order-service; an acceptance timeout rejects as SYSTEM; the chain is a synchronous saga

**Context.** After 5.4 an order is PAID and nobody is looking at it. The restaurant must see its queue and
accept or reject, the customer must see the decision, and a kitchen that never answers must not hold a
customer's money forever. This closes the "place → pay → accept" chain the phase set out to build, and makes
the chain's nature visible: a saga, run synchronously.
**Options.** The queue on restaurant-service with its own `restaurant_orders` view (fed by events, the
Phase 6 shape) vs on order-service reading its own table; the path as `/restaurants/:id/orders` vs
`/orders/restaurant/:id`; ownership checked from a cached claim vs asked of restaurant-service per request;
newest-first vs oldest-first; an acceptance timeout now vs later; the sweep's query on the existing
(restaurant_id, status) index vs a new (status, updated_at) index; owner reads of single orders allowed vs not.
**Decision.** order-service serves `GET /orders/restaurant/:restaurantId?status=PAID&limit&cursor`
(RESTAURANT_OWNER; oldest first, keyset on the uuid v7 id, 404 `RESTAURANT_NOT_FOUND` unless
restaurant-service says the caller owns it), `POST /orders/:id/accept` and `POST /orders/:id/reject
{ reason? }` (PAID → ACCEPTED / REJECTED by the owner, If-Match honoured, compare-and-set on version, history
row with the owner as actor), and owners may `GET /orders/:id` for their restaurants' orders. A sweep every
`ACCEPT_SWEEP_INTERVAL_MS` rejects PAID orders older than `ACCEPT_TIMEOUT_SECONDS` as SYSTEM with reason
"not accepted within the acceptance window", one compare-and-set per row, served by a new
(status, updated_at) index (expand-only migration). Compose uses a 90 s window for the demo.
**Why.** On order-service because the orders are there and the synchronous phase should not grow a second
copy of them; the event-fed view on restaurant-service is Phase 6's reason to exist, not 5.5's. The path
keeps the first segment naming the owning service (ADR-024). Ownership is asked each time because it is
another service's fact and can change (ADR-028's "cached decision" lesson). Oldest first because a queue is
read from the front. The timeout now because a saga must not wait forever for a participant, and SYSTEM
because no human decided; it needs its own index because `(restaurant_id, status)` cannot serve a
status-only predicate and a 15-second full scan is self-inflicted load.
**Consequences.** Every owner request costs one internal call to restaurant-service (cached in Phase 7 if it
shows up in traces). REJECTED and CANCELLED-after-PAID now exist with money taken and no refund: 5.6. The
sweep runs per instance (harmless, each row is a CAS) until Phase 11 makes it a job. Customers may still
cancel an ACCEPTED order; the restaurant's policy for that is a Phase 7+ rule.

## ADR-033: Compensation is a forward action: intent first (REFUND_PENDING), refund by state in payment-service, a sweep as the guarantee

**Status.** Accepted (Phase 5.6).
**Context.** Three endings of the 5.5 saga leave money taken for an order nobody will cook: the owner
rejects, the acceptance timeout rejects, the customer cancels after paying. 5.4 could only log
"REFUND REQUIRED" when money arrived after a cancel. A refund crosses a service boundary (the payment
row is payment-service's) and a company boundary (the PSP), so it can fail or time out at either.
**Decision.** payment-service gains `REFUNDED` and `POST /internal/payments/:id/refund`, idempotent BY STATE:
SUCCEEDED refunds at the PSP under the key `refund:<paymentId>` and becomes REFUNDED; REFUNDED answers the
same again without a PSP call; FAILED answers "nothing to refund"; INITIATED answers 409 PAYMENT_UNSETTLED
("ask again"). order-service compensates in three steps: write the intent (REJECTED|CANCELLED →
REFUND_PENDING, SYSTEM), call the refund with that key, write the outcome (REFUND_PENDING → REFUNDED with the
amount and refund ref in the history row; "nothing to refund" when the charge never succeeded). Reject,
cancel and the acceptance sweep run it inline but never fail because of it (the decision is already
committed; a failure is logged and deferred). A refund sweep retries every order still owed money: those in
REFUND_PENDING, and REJECTED / CANCELLED rows with a payment attached (a crash between the two writes, or
rows from before 5.6). order-service does not list payment-service in `depends_on` (compose refuses the
cycle); both tolerate the other's absence.
**Alternatives.** Rolling back the charge (there is no such thing once the PSP answered: a refund is a
second, opposite transaction with its own reference). Refunding from payment-service when order-service
answers 409 to a late success (payment-service would then be deciding the order's fate; the order is the
saga's record). Marking REFUNDED in one write after the refund returns (a crash between the PSP call and
the write leaves no trace of the debt; writing REFUND_PENDING first means the debt is on record before
anyone tries to pay it). A retry queue instead of a sweep (Phase 6's Kafka gives one; the sweep is the
version that needs nothing new).
**Consequences.** Every rejection and paid cancel ends in REFUNDED, which means "the money question is
closed": the history row says whether money moved. An order can be REFUNDED with "nothing to refund" (the
PSP declined after the customer cancelled). payment-service's own "REFUND REQUIRED" log is now informational;
the order side heals it. A refund that 404s at payment-service (our data is wrong) stays REFUND_PENDING and
warns every sweep: a dead-letter for compensations is Phase 6/7 work. Refund policy (does a customer who
cancels an ACCEPTED order get everything back?) is a Phase 7+ rule; today it is full.

## ADR-034: One topic per publishing aggregate, keyed by the aggregate the consumer orders by; topics are code

**Status.** Accepted (Phase 6.1).
**Context.** Kafka orders messages within a partition only, and a key always lands on the same partition.
The architecture docs name events (`order.created`, `payment.succeeded`) and say "partition by orderId",
but do not say how events map to topics. A topic per event type would spread one order's story over several
topics, where no ordering exists between them.
**Decision.** Six topics, one per publishing aggregate: `foodflow.orders`, `foodflow.payments`,
`foodflow.deliveries` (all keyed by `orderId`), `foodflow.restaurants`, `foodflow.menu` (keyed by
`restaurantId`), `foodflow.users` (keyed by `userId`). The event type travels in the message (envelope
`type` field plus a `type` header, 6.2). `foodflow.payments` is keyed by ORDER id even though its aggregate
is the payment, because the consumer that cares about order (order-service) reasons per order. Three
partitions each on the single dev broker, 7-day retention, `cleanup.policy=delete`. Topics are created by
`infrastructure/kafka/topics.sh` through the `kafka-topics` tools service (`pnpm kafka:topics`), idempotent,
with broker auto-create off. Retry and dead-letter topics are per consumer group and come with 6.7.
**Alternatives.** One topic per event type (ordering lost across an aggregate's events; consumers subscribe
to many topics). One topic for everything (every consumer reads every byte; partition count becomes a
global fight). Keying payments by paymentId (one order with a retried payment would have two keys, and its
succeeded/refunded could cross). Auto-create on (a typo becomes a topic nobody reads; a producer never
notices).
**Consequences.** Ordering holds within one order's events on one topic, not across topics: payment.succeeded
on `foodflow.payments` and order.cancelled on `foodflow.orders` can be seen in either order, and the state
machine's "impossible transition is a 409" rule is what makes that safe (5.4). Consumers filter by `type`
and ignore what they do not handle. Partition count is a one-way door for key placement (adding partitions
re-maps keys), so 3 is a demo number chosen knowingly; production picks for peak throughput per consumer.

## ADR-035: Event contracts are one shared package (envelope + a zod schema per event, keys derived, never chosen); kafkajs behind our own producer and consumer; at-least-once

**Status.** Accepted (Phase 6.2).
**Context.** 6.3 replaces the saga's HTTP calls with events. A producer and its consumers are different
services with different deploy days, so "what is in the message" has to be agreed somewhere both sides are
compiled against, not in a doc. ADR-034 decided topics and keys; nothing yet made a producer obey it. A
Kafka client had to be chosen for Node, and a delivery guarantee had to be chosen before the first handler
is written, because every handler is shaped by it.
**Decision.**
1. `@foodflow/event-contracts` holds the contracts and depends on zod only. Every event is one
   `defineEvent({ type, topic, version, schema, key })`: the topic it travels on, the schema of `data`, and a
   function that DERIVES the key from the data. `createEvent()` builds the envelope
   (`id, type, occurredAt, key, version, source, correlationId?, data`), validates and fills the key;
   `parseEvent()` validates an incoming message and rejects a key that does not match the data
   (`KEY_MISMATCH`). A producer cannot key `payment.succeeded` by paymentId even by mistake.
   Type names are `<aggregate>.<fact_in_past_tense>` (`order.created`, `payment.refunded`); the
   architecture doc's `menu.item.updated` style becomes `menu.item_updated` when those events arrive.
   Versioning: a change that only adds optional fields bumps `version`; consumers parse with the schema they
   were built with and strip what they do not know (tolerant reader). Removing, renaming or re-typing a field
   is a new event type, never a version bump.
2. `@foodflow/kafka` wraps kafkajs 2.2.4 and is the only package that imports it. `EventProducer`:
   idempotent, `acks=all`, one in-flight request, bounded retries and a publish deadline (10 s by default, so a
   caller gets a failure it can act on while kafkajs keeps reconnecting underneath), no auto-create, the Java-compatible murmur2 partitioner named explicitly,
   and `parseEvent` on the way out so a hand-built object never reaches the wire. `EventConsumer`: a
   consumer group over named topics, decodes and validates each record, hands a typed `FoodFlowEvent` to one
   handler, commits after the handler returns (end of batch, and on a clean stop). A message that cannot be
   decoded or matches no contract is reported through a hook and skipped (default: error log); a handler that
   throws is retried with backoff and then the consumer restarts at the same offset.
3. JSON on the wire, with the routing fields copied into record headers (`event-type`, `event-id`,
   `event-version`, `event-source`, `content-type`).
**Alternatives considered.** A schema registry with Avro or Protobuf (smaller records, central compatibility
checks; one more service to run and a binary format nobody can read in Kafka UI or at the CLI; worth
revisiting in Phase 12 with the compatibility rules above already in place). `@confluentinc/kafka-javascript`
(librdkafka, actively maintained, supports the new consumer protocol; a native binary that must build or
download per platform, which fights pnpm's build allow-list and Windows; the wrapper keeps that swap to
one package). Contracts as documentation (AsyncAPI): not compile-checked, drifts. At-most-once (commit before
handling: a crash loses the event) and "exactly once" via Kafka transactions (covers Kafka-to-Kafka only;
a database write plus a Kafka write is never one transaction, which is why the outbox and idempotent
consumers exist). Unlimited producer retries, as kafkajs recommends for its idempotent mode (a publish to a
dead broker would never settle; dedup across a higher-level retry comes from reusing the event id instead).
**Consequences.** Every handler must be idempotent: the state machine's "already there, no-op" covers most
of order-service, 6.6 adds an inbox for the rest. One poison message halts its partition until 6.7's retry
topic and DLQ. Publishing after a database commit leaves a crash window in which the fact is stored but never
published; 6.5's outbox closes it. Adding an event is one definition, one registry line and a package build
before dependents see it. Consumers get `switch (event.type)` narrowing for free. The package's tests need
the broker, like the services' tests need Postgres.

## ADR-036: The saga runs on events (choreography): facts published after commit, a projection instead of a question, intent-then-fact for the refund, sweeps as the interim outbox

**Status.** Accepted (Phase 6.3).
**Context.** Phase 5 built checkout, payment, acceptance and refund as a synchronous saga: payment-service
asked order-service what to charge and told it the outcome over `/internal`; order-service asked
payment-service for refunds. Each call coupled the two services' availability and latency, and
"where is this saga" lived in no one place (ADR-032, ADR-033). The contracts (ADR-035) and the topics
(ADR-034) exist; the question was how the two services use them.
**Decision.**
1. **Choreography, not orchestration.** No saga coordinator. order-service publishes what happened to its
   aggregate (`order.created`, `order.paid`, `order.payment_failed`, `order.accepted`, `order.rejected`,
   `order.cancelled`, `order.refunded`); payment-service reacts and publishes what happened to its own
   (`payment.initiated`, `payment.succeeded`, `payment.failed`, `payment.refunded`). Each service decides only
   about its own rows. The policy "a paid order that will not be fulfilled is refunded" stays where it was:
   order-service writes the intent (REFUND_PENDING) and publishes the fact carrying the payment id;
   payment-service's reaction to that fact is the refund.
2. **A projection instead of a question.** payment-service keeps `order_charges` (order id, customer,
   amount, currency, status as last heard), fed by order events. `POST /payments` reads it and never calls
   order-service. The price is eventual consistency made visible: an order placed a moment ago may answer
   `409 ORDER_NOT_READY` (retry), and the projection's status can lag; the payment row outranks it for
   "is this already paid". Amount and currency never change after checkout, so the copy cannot be wrong
   where money is concerned.
3. **Publish after commit, never inside the transaction, never failing the request.** A fact about a
   committed row leaves after the commit. If the publish fails, the HTTP request still succeeds (the row is
   true), the failure is logged at error, and: refund requests are republished by order-service's refund
   sweep (orders still owed money), payment outcomes by payment-service's outcome sweep (settled rows not
   yet marked published). `order.created` has no sweep: an order whose creation event was lost (the process died while the
   publish was pending; a short broker outage only delays it) cannot be paid for. That gap is deliberate,
   demonstrated in the 6.3 drill, and is what the outbox (6.5) closes.
4. **Every handler idempotent by state, every contract-level "no" final.** A handler throws only for
   infrastructure (database, PSP silent, broker) so the event is redelivered; an answer the state machine
   refuses (a second payment id, an outcome for an order that moved on, a refund for an unknown payment) is
   logged and dropped, because redelivery cannot change it. Two refusals are not "no" but "late", and are
   handled: `payment.succeeded` for a CANCELLED/REJECTED order opens the refund (attach, REFUND_PENDING,
   republish the fact), `payment.failed` for a REFUND_PENDING order closes it ("nothing to refund").
5. **The `/internal` routers are gone** from both services, with the `InternalClient` and config that
   served them. payment-service has no HTTP upstream at all. compose: both depend on the broker and on the
   topics job having completed (the job left the `tools` profile for that); payment-service no longer
   depends on order-service.
**Alternatives considered.** An orchestrator service (one place to read the saga's state, one more service
and one more single point; the state machine already records each order's progress). Keeping
`GET /internal/orders/:id` as "a question is fine over HTTP" (true in general, but this question is on the
payment path, and the whole point was to take order-service off it). Reacting to `order.created` by charging
automatically (the architecture doc's original picture; FoodFlow's customer chooses a payment method, so
the charge stays an HTTP request and the event only makes it possible). Publishing inside the transaction
(a Kafka write cannot join a Postgres transaction; the outbox is the honest version and comes next).
**Consequences.** Checkout and reject no longer wait on the other service; a dead payment-service leaves
the request in the log, not in a sweep. Status is eventually consistent: the pay response says SUCCEEDED
before the order says PAID, by milliseconds. With the broker down, a request that publishes waits for the
producer's deadline (10 s) before answering; 6.5 moves publishing off the request path entirely.
Tests drive handlers with events and assert what was published; no test needs a broker. Operators have two
poor-man's outboxes to retire in 6.5.

## ADR-037: Partition by the aggregate id, every topic with the same partition count; the count is a contract; consumers scale by partition, not by instance

**Context.** 6.3 made the saga depend on ordering: order-service must see `payment.succeeded` before
`payment.refunded` for one order, payment-service must see `order.created` before `order.cancelled`.
Kafka orders records only inside one partition, so that dependency is really a dependency on the key, on
the partitioner and on the partition count of every topic involved, none of which was written down as such.
We also had exactly one instance of each consumer and no way to run two.
**Decision.** (1) The key of every event is the id of the aggregate the consumer orders by (ADR-034), derived
from the data by the contract, never chosen by the publisher. For orders AND payments that is `orderId`.
(2) Every FoodFlow topic has the same partition count, `TOPIC_PARTITIONS` in event-contracts, which
`topics.sh` must match. Equal counts plus the same (Java-compatible murmur2) partitioner make the topics
co-partitioned: one order's records sit in the same partition index on `foodflow.orders` and
`foodflow.payments`, so one member of a group that reads both sees the whole story of that order in one lane.
`partitionCounts()` lets a consumer assert that at startup. (3) Changing the count is a migration with a
documented procedure (drain, stop consumers, re-create, replay), never an env tweak: murmur2 mod N moves
most keys, and during the move one order lives in two lanes. (4) A consumer instance may process its
assigned partitions side by side (`concurrency` = `TOPIC_PARTITIONS`): ordering is per partition, so this is
free parallelism; two orders no longer wait for each other's PSP call. (5) Scaling out is adding members to
the group (`docker compose up -d --scale payment-service=2`); the group hands each partition to exactly
one member, and takes it back when the member dies. The consumer logs every join with its assignment and
exposes it, because membership is the first thing to look at when "the consumer is up but idle". A fixed
`container_name` on the two consumers was dropped so compose can scale them. (6) A record whose Kafka key
is not the event key is handed to the handler (dropping a true fact is worse than reading it late) with a
warning naming the partition it should have been on; `ctx.recordKey` tells the handler the truth.
**Alternatives.** Keying payments by paymentId (one payment per order today, but refund-after-succeed would
cross partitions the day that changes, and co-partitioning with orders would be lost). More partitions "for
later" (each partition costs memory and file handles on the broker and a lane in every consumer; 3 is
plenty for this load, and growing later is the migration above either way). A single partition for perfect
global order (one consumer, forever; ordering across orders is never needed). Sticky/cooperative rebalancing
(kafkajs only has the eager protocol: every rebalance pauses every member for a moment; acceptable here,
noted for the Java-client comparison in Phase 8).
**Consequences.** Max parallelism per group is 3 until the migration in (3); a 4th instance idles and the drill
shows it would. Every rebalance pauses consumption for up to the session timeout (15 s) when a member dies
without a goodbye, and for well under a second when it leaves cleanly; an order placed meanwhile whose
`order.created` sits in the orphaned partition is `ORDER_NOT_READY` until the survivor takes it, then paid:
delayed, never lost (drill: 3 orders during a kill, all PAID; the wait is measured). Sweeps run on every instance: harmless because they are
idempotent, wasteful at scale, and on the list for the outbox (6.5). Tests can say which partition a key
lands on without a broker (`partitionFor`).

## ADR-038: The transactional outbox, polled: facts are rows in the state change's own transaction; one relay tick at a time per database under an advisory lock; sweeps retired

**Context.** 6.3 published after the commit and could lose a fact (process death while the publish was
pending, shown by the 6.3 drill) or delay a request by the publish deadline; two sweeps republished the facts
that carried money and nothing covered `order.created`. 6.4 added a second instance per service, so every
sweep now ran twice. ADR-011 had already named the fix: the dual write (database, then broker) cannot be
atomic, so make the broker write a database write.
**Decision.** (1) Each service gets an `outbox` table in its own database (BIGSERIAL id = publish order,
unique event id, type, key, topic, the whole envelope as JSONB, published_at NULL while owed). (2) The
repository's transactions take a `facts` callback: the events are built from the row AS COMMITTED and
inserted in the same transaction (`create`, `transition`/`transitionAll`, `findOrCreate`, `settle`,
`markRefunded`). A lost compare-and-set writes none; a rolled-back checkout leaves none. (3) A reject or
cancel with money attached is now ONE transaction with two history rows (REJECTED/CANCELLED, then
REFUND_PENDING) and the refund request: there is no instant where the order is rejected and nobody will
ask for the money. (4) `OutboxRelay` in @foodflow/kafka polls (500 ms idle), publishes oldest first with the
producer, stops the batch at the first failure (the next row may be the same order), marks after
publishing (at-least-once, same event ids), skips a row that does not parse (our own bug, logged at error)
so it cannot block the rest, prunes published rows after a day, warns when the oldest owed row is older
than 30 s. (5) One tick at a time per database: the tick runs inside a transaction that first takes
`pg_try_advisory_xact_lock`; an instance whose tick collides gets false and skips it, so N instances take
turns rather than racing, and a dead instance's lock dies with its connection. No leader, no takeover. (6) Requests never touch the broker: no 10 s deadline on the request path, no 503 for the
broker, and `EventPublisher` leaves the services' constructors. (7) The refund sweep, the outcome sweep,
`findRefundOwed`, `findSettledUnpublished` and `markOrderNotified` are deleted; `order_notified_at` is no
longer written and is dropped in a later contract migration (ADR-027 rules).
**Alternatives.** `FOR UPDATE SKIP LOCKED` with N relays (ADR-011's first sketch): parallel, but a skipped
row is overtaken by its successor and one order's facts reorder; rejected for ordering. Change data capture
(Debezium, 6.9): no polling, lower latency, one more system to run; the table and the facts stay the same,
only the relay is replaced. Kafka transactions: they span Kafka writes, not Postgres. A session-level
advisory lock on a dedicated connection (a real leader): a long-lived lease with a heartbeat and a
takeover delay; serializing ticks is simpler, self-healing, and costs only one cheap query per instance per
poll.
**Consequences.** A fact gains up to one poll interval (plus a relay tick) on its way out; the drill measures
PAID after pay at about the same time as 6.3. The outbox is at-least-once: a crash between publish and mark
republishes a batch with the same ids, which the state machines absorb today and the inbox dedupes in
6.6. The acceptance-timeout sweep still runs on every instance (each row is a compare-and-set; harmless);
the lease pattern is there for it when it matters. Tests observe events by ticking the real relay against
the real table into a recorder: what a test asserts is exactly what the table holds. The drill also showed
the other half of delivery: kafkajs leaves a consumer stopped after a crash it calls non-retriable (a broker
restart moving the group coordinator does it), so `EventConsumer` restarts itself with backoff on such a
crash; an outbox guarantees the fact leaves, not that anyone is listening.

## ADR-039: Idempotent consumers: the inbox row is written in the handler's own transaction

**Context.** 6.5 made delivery at-least-once on purpose: the relay marks an outbox row after publishing it
(a crash in between republishes the same event id), the consumer commits its offset after the handler (a
crash in between redelivers), and an operator can rewind a consumer group. Until now every handler was
"idempotent by state": the order state machine's "already there -> no-op" absorbed repeats. That holds for
status changes, but not for everything a handler does: payment-service answering an order.rejected a second
time re-announced payment.refunded (a second fact for one refund), and any future handler without a natural
no-op (counting, notifying, charging) would simply do its work twice. ADR-011 planned a processed_events
table for exactly this; 6.6 builds it.

**Options.**
1. *Rely on by-state idempotency everywhere.* Works for state machines; every other handler has to invent its
   own, and a forgotten one is a silent double effect.
2. *Check-then-act: read processed_events, skip if present, do the work, insert.* Two deliveries at once both
   read "absent" and both act; a crash after the work and before the insert redoes the work.
3. *The inbox row in the handler's transaction: INSERT ... ON CONFLICT DO NOTHING first, then the effect with
   the same transaction client, commit both or neither.* The unique key makes the second concurrent delivery
   wait and then conflict; a crash rolls the row back together with the half-done work.
4. *Kafka's own exactly-once (transactions, read-process-write).* Only covers Kafka-to-Kafka; our effects
   are Postgres rows and a PSP call.

**Decision.** Option 3. `PrismaInbox.once(event, effect)` in each consuming service opens one transaction,
inserts the event id (type and key alongside, for support queries), returns "duplicate" on 0 rows, else
runs the effect with that transaction's client and returns "handled". To put the WHOLE reaction inside it,
the repositories became bindable: `OrderRepository`, `PaymentRepository` and `OrderChargeRepository` accept a
transaction client as well as the pool, open a transaction of their own only when they have the pool, and
`service.within(tx)` hands a service a bound repository. The consumers call that inside `once`. The
by-state idempotency stays, for LOGICAL repeats that carry a new id (payment-service announcing an outcome
again because order-service asked again). Rows are kept 7 days, Kafka's default log retention: the inbox
must remember at least as long as the broker can replay, or an old replay becomes "new". An hourly prune
deletes older rows.

**What the inbox does not cover.** Effects outside the database. The PSP refund a handler makes is not rolled
back by Postgres. It is safe because the PSP call carries its own idempotency key (refund:<paymentId>, 5.6):
a redo after a crash gets the same answer, not a second refund. Every external effect needs a key like that.
The rule of thumb: the inbox makes database effects exactly-once; external effects are made exactly-once by
their own keys; the two compose because the key is derived from state that is inside the transaction.

**Consequences.** One extra INSERT per consumed event and a slightly longer transaction (the PSP call now
sits inside it, with a 15 s timeout instead of Prisma's 5 s default). A redelivered event costs one
conflicting INSERT and a log line ("duplicate delivery skipped by the inbox"). The drill rewinds both
consumer groups to the start of the run and redelivers everything: orders, history, payments, projection
and both outboxes are byte-for-byte unchanged, every record logged as skipped. A handler that throws (PSP
silent) leaves no row, so the redelivery completes it once. ADR-011's "effectively once" is now built on
both sides. 6.7 adds the retry topic and DLQ for the handler that keeps failing.

## ADR-011: Transactional Outbox + idempotent consumers for at-least-once delivery

**Context.** The dual-write problem: writing to PostgreSQL and publishing to Kafka cannot be made atomic directly.
**Options.** Publish-then-write; write-then-publish; outbox (poll); outbox (CDC/Debezium); Kafka transactions.
**Decision.** Outbox table written in the same DB transaction; a relay publishes it. Start with polling
(`FOR UPDATE SKIP LOCKED`), upgrade to Debezium CDC in Phase 6. Consumers are idempotent via a `processed_events`
table. (Built in 6.5 as ADR-038, with one change: an advisory-lock lease instead of SKIP LOCKED, which
would let one order's facts overtake each other. The consumer half, processed_events, built in 6.6 as
ADR-039: the row is inserted in the handler's own transaction.)
**Consequences.** Delivery guarantee is at-least-once; effectively-once is achieved by idempotent consumers.
Exactly-once is discussed but not pursued (Kafka EOS only covers Kafka→Kafka).

## ADR-012: Choreography saga with compensation

See [order-lifecycle.md](../architecture/order-lifecycle.md#4-saga-style). Decision: choreography. Revisit in Phase 9.

## ADR-013: Pino over Winston

**Decision.** Pino: JSON by default, ~5× faster, child loggers for trace-id binding, pretty-print only in dev.

## ADR-014: Vitest + Supertest; k6 for load

**Decision.** Vitest (native ESM/TS, fast watch). Supertest for HTTP integration. k6 for load tests because it
scripts in JS and reports p95/p99 cleanly.

## ADR-015: pnpm workspaces monorepo

**Options.** npm workspaces; pnpm workspaces; Turborepo/Nx on top.
**Decision.** pnpm workspaces (strict, fast, disk-efficient). Add Turborepo only if build times hurt.
**Consequences.** Each service has its own `package.json` and Dockerfile; shared code lives in `packages/*` and is
built into each image (no runtime coupling between services).

## ADR-016: PostgreSQL full-text search first, Elasticsearch later (optional)

**Decision.** Search Service uses its own PostgreSQL read model with `tsvector` + GIN + `earthdistance`. This
teaches CQRS without another heavy cluster. Elasticsearch/OpenSearch is a Phase 12 discussion: when relevance ranking,
fuzzy matching, and facets outgrow PostgreSQL.

## ADR-017: Frontend stack

**Decision.** React + TypeScript + Vite + React Router + TanStack Query + Tailwind. TanStack Query over Redux
Toolkit because 90% of frontend state here is server state (orders, menus) and Query handles caching, polling, and
invalidation natively. ~15% of effort goes here.
