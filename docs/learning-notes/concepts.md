# Learning Notes – Concepts

A running glossary. Each entry is added the day the concept is implemented, with a pointer to the code.

## Phase 1

### Capacity estimation
Back-of-envelope math to find the *shape* of a system before designing it. For FoodFlow: ~25 orders/s peak,
~1,200 reads/s peak, 50:1 read/write ratio → caching matters more than write scaling.
See [system-overview.md §5](../architecture/system-overview.md#5-capacity-estimation-back-of-envelope).

### Database-per-service
Each service owns its tables and nobody else may read them. Cross-service data is obtained via API or events.
Why: independent deployability and schema evolution. Cost: no cross-service joins or transactions → sagas.

### Questions vs facts (sync vs async)
HTTP for things that need an answer now; Kafka for things that happened. See [communication.md](../architecture/communication.md).

### Dual-write problem
Writing to a DB and publishing to a broker are two systems; one can succeed while the other fails. Solved by the
Transactional Outbox pattern (Phase 6).

### Saga
A sequence of local transactions across services, each publishing an event that triggers the next, with compensating
actions to undo earlier steps on failure. Choreography = event-driven, no central brain. Orchestration = one
coordinator issues commands.

### CQRS
Command Query Responsibility Segregation: write model (Restaurant/Menu DBs) and read model (Search DB) are
different, kept in sync by events. Reads scale and shape independently of writes; cost is eventual consistency.

## Phase 2

### Monorepo with pnpm workspaces (Milestone 2.1)
One git repo, many packages, each with its own `package.json`. `pnpm-workspace.yaml` declares the globs
(`apps/*`, `services/*`, `packages/*`). Shared code in `packages/*` is consumed as `workspace:*` dependencies, which
pnpm symlinks instead of downloading. Trade-off vs polyrepo: atomic cross-package changes and one CI, at the cost of
one big repo and the discipline to keep services independently buildable.

### Why pnpm (vs npm / yarn)
pnpm stores every package version once on disk in a content-addressable store and hard-links it into projects. With
11 services sharing Express, Pino, Prisma, that is a large disk and install-time saving. More importantly,
`hoist: false` means a service can only import what it declares, so a Dockerfile that copies one service's
`node_modules` works. npm hoists everything to the root, which hides missing dependencies until the container breaks.

### pnpm 11 build-script gate (`allowBuilds`)
pnpm refuses to run dependency `postinstall` scripts unless allowed in `pnpm-workspace.yaml`. This is supply-chain
defence: a compromised transitive package cannot execute code on install. We allow `esbuild` only.

### TypeScript base config (`tsconfig.base.json`)
Every package `extends` the base and only overrides `rootDir`/`outDir`. Key choices: `module: NodeNext` (native ESM
on Node 22), full `strict` plus `noUncheckedIndexedAccess` (array/record access returns `T | undefined`, which
catches real bugs in event handlers), `verbatimModuleSyntax` (forces `import type`, so type-only imports are erased
and never cause runtime circular imports), `isolatedModules` (each file compiles alone, required by esbuild/tsx).

### Toolchain
`tsc` type-checks and emits for production images. `tsx` runs TypeScript directly in dev with watch mode (it is
esbuild underneath; no type-checking, so `typecheck` is a separate script). `vitest` for tests.

### Shared packages (Milestone 2.2)
`packages/config`, `packages/logger`, `packages/common`. Services consume them as `workspace:*` dependencies. They
contain *cross-cutting* code only (env loading, logging, HTTP plumbing). Business logic never goes here; a shared
"orders" module would turn the system into a distributed monolith.

### Fail-fast configuration
`loadEnv(schema)` validates `process.env` with Zod at startup and throws listing every issue. A service that cannot
be configured must crash immediately rather than report healthy and fail on the first real request.
Code: `packages/config/src/index.ts`.

### Structured logging
Pino emits one JSON object per line with stable field names (`service`, `requestId`, `level`, `durationMs`). Logs
are queried by machines in production, not read by humans. Sensitive paths (`password`, `authorization`, tokens) are
redacted before serialisation. Child loggers carry the request id automatically. Code: `packages/logger/src/index.ts`.

### Correlation id (request id)
Gateway generates `x-request-id` (or honours the caller's), every service forwards it, every log line carries it,
and it is echoed in the response. This is how you find all log lines of one request across six services.
OpenTelemetry trace ids replace it in Phase 10 with the same idea. Code: `packages/common/src/http/request-context.ts`.

### Error hierarchy and the error contract
`AppError(statusCode, code, message, details, isOperational)`. Every error response has the shape
`{ error: { code, message, details?, requestId } }`. Operational errors (4xx, known 5xx) are returned as-is; unknown
errors are logged with stack and returned as a generic 500 so internals never leak. Code: `packages/common/src/errors.ts`.

### Liveness vs readiness
`/health/live` answers "is the process alive" and never touches dependencies; a failure restarts the container.
`/health/ready` runs dependency checks with a timeout; a failure removes the instance from the load balancer but
leaves it running. Mixing them up causes restart storms when a database blips. Code: `packages/common/src/http/health.ts`.

### Express 5 and async errors
Express 5 forwards rejected promises from async handlers to the error middleware automatically. No `asyncHandler`
wrapper needed. `req.query` is a read-only getter in Express 5, which is why validated input lives on `req.validated`.

### TypeScript module augmentation
`declare module "express-serve-static-core" { interface Request { id: string; log: Logger } }` adds typed fields to
every `req`. Augment the package that *defines* the interface, not the one that re-exports it.
Code: `packages/common/src/http/express-augment.ts`.

### Debugging story: hoist: false bites
`@types/node` at the root was invisible to `packages/config` (TS2591 "Cannot find name process"). With hoisting off,
each package declares its own `@types/node`, and `tsconfig.base.json` sets `"types": ["node"]`. The same rule caught
the augmentation: `express-serve-static-core` types had to be an explicit devDependency of `common`.

### Service skeleton: app.ts vs server.ts (Milestone 2.3)
`createApp(deps)` builds the Express app and never listens. `server.ts` loads config, creates the logger, wires
readiness checks, listens, and handles signals. Tests import `createApp` and drive it in memory with Supertest.
Dependencies are passed in (`logger`, `readinessChecks`), not imported as globals, so tests can substitute them.
Code: `services/restaurant-service/src/{app,server}.ts`.

### Middleware order
Request context → request logger → health probes → body parser (with size limit) → routes → 404 → error handler.
Health before body parsing keeps probes cheap. Error handler always last. `trust proxy = 1` so `req.ip` comes from
Nginx's `X-Forwarded-For` (exactly one hop; never `true`).

### Graceful shutdown (SIGTERM)
Docker/Kubernetes send SIGTERM, wait a grace period (10 s default), then SIGKILL. In that window: flip readiness to
503 so the load balancer stops routing, `server.close()` to stop accepting new connections and wait for in-flight
ones, a force-exit timer as a safety net, exit 0. Later: close DB pools and Kafka consumers before exiting.
Node 19+ closes idle keep-alive sockets itself inside `close()`. The `unref()` on the timer stops it from keeping the
event loop alive on its own. Windows note: `kill` on Windows terminates immediately; graceful drain is verified
inside the Linux container in 2.4.

### Keep-alive timeouts behind a proxy
Node's default `keepAliveTimeout` is 5 s; Nginx/ALB keep idle upstream connections ~60 s. If Node closes first, the
proxy may write to a dead socket and return a spurious 502. Rule: `keepAliveTimeout` > proxy idle timeout, and
`headersTimeout` > `keepAliveTimeout`. We use 65 s / 66 s.

### Crash on programmer errors
`uncaughtException` / `unhandledRejection` → log fatal, `process.exit(1)`. The process is in an unknown state; let
the orchestrator restart it. Never swallow these to "keep running".

### Tests catching real bugs
The 413 test failed because the error handler mapped every body-parser error to 400. Fix: honour the parser's own
`status` (413 too large, 400 malformed). The rule now lives as a test in `packages/common`.

### Docker images, containers, layers (Milestone 2.4)
An **image** is a read-only stack of layers (one per Dockerfile instruction) plus metadata (CMD, ENV, USER,
HEALTHCHECK). A **container** is a running process started from an image with a thin writable layer on top. Layers
are cached by their inputs: order instructions from least-changing (base image, manifests) to most-changing (source)
so a code edit rebuilds only the last few layers. Code: `services/restaurant-service/Dockerfile`.

### Multi-stage builds
`base → deps → build → runtime`. Build tools (pnpm, TypeScript, devDependencies, source) live in intermediate
stages; only `/prod/app` is copied into the final stage. Result: a 179 MB image of which ~15 MB is ours and the rest
is `node:22-alpine`. Without multi-stage the image would carry the full workspace and devDependencies (hundreds of MB)
and a larger attack surface.

### pnpm in Docker: `--filter "pkg..."` and `pnpm deploy`
`--filter "@foodflow/restaurant-service..."` selects the service plus every workspace package it depends on, so
`pnpm install` and `pnpm run build` touch only what this image needs. `pnpm deploy --prod <dir>` then copies the
service, its `dist`, and a production-only `node_modules` (with `@foodflow/*` dist folders) into one self-contained
directory. `forceLegacyDeploy: true` in `pnpm-workspace.yaml` is required by pnpm 10+. Each package declares its
own `typescript` so it can build alone inside the filter.

### .dockerignore and the build context
The build context is the repo root (so Dockerfiles can see `packages/*`). `.dockerignore` keeps `node_modules`,
`dist`, `.env`, `.git`, docs and tests out of the context: faster uploads, no secrets in layers, no stale host
builds leaking in.

### Non-root user, PID 1, and signals
`USER app` so a compromised process is unprivileged. `CMD ["node", "dist/server.js"]` in exec form makes node PID 1,
which receives SIGTERM directly. Shell form (`CMD node dist/server.js`) makes `/bin/sh` PID 1, and sh does not
forward signals, so graceful shutdown would never run and every `docker stop` would wait 10 s then SIGKILL.
Verified: `docker stop` → "shutdown requested" → "all connections drained" → exit 0 in 0.7 s.

### Docker HEALTHCHECK
Docker runs the command on an interval; after `retries` failures the container is marked unhealthy. Compose can
gate `depends_on` on health. We probe `/health/live` only: a dependency outage must not make Docker restart us
(that is readiness's job, consumed by the load balancer).

### Docker Compose: networks, volumes, health-gated startup (Milestone 2.5)
Compose declares the whole local environment in one file. All containers join the `foodflow` bridge network and
reach each other by **service name** (`postgres`, `redis`, `kafka:9092`); Docker's embedded DNS resolves them. That
is our service discovery until Kubernetes. **Named volumes** (`pg_data`, `redis_data`, `kafka_data`) survive
`docker compose down`; only `down -v` deletes them. `depends_on: condition: service_healthy` gates a container on
another's HEALTHCHECK, not merely on it having started. Code: `docker-compose.yml`.

### Database-per-service, enforced by the database
`infrastructure/postgres/init/01-init-databases.sh` runs once on an empty volume and creates one database and one
login role per service, revoking PUBLIC access. `restaurant_svc` connecting to `order_db` fails with "permission
denied for database". An architecture rule became a hard constraint. In production the eight databases would be
separate instances; the roles and URLs stay identical.

### Redis as a primary store: AOF and noeviction
Cart Service treats Redis as its database, so `appendonly yes` + `appendfsync everysec` (≤1 s of writes lost on a
crash) instead of relying on RDB snapshots (minutes lost). `maxmemory-policy noeviction` makes writes fail loudly
when full rather than silently evicting a cart to make room for a menu cache entry. Mixing cache and store in one
Redis is a trade-off revisited in Phase 7. Code: `infrastructure/redis/redis.conf`.

### Kafka in KRaft mode
No ZooKeeper. One node runs both roles: **controller** (cluster metadata, leader election via Raft) and **broker**
(stores partitions, serves producers/consumers). Three listeners: `PLAINTEXT` for containers (`kafka:9092`),
`PLAINTEXT_HOST` for the Windows host (`localhost:29092`), `CONTROLLER` for Raft. The advertised listener is what a
client is *told* to connect to after bootstrap, which is why containers and host need different ones.
Single broker ⇒ replication factor 1; production uses 3 brokers and RF 3. `auto.create.topics.enable=false` so a
typo in a topic name fails fast instead of creating junk. Verified: created `smoke.test` with 3 partitions, produced
and consumed two messages, deleted it. Kafka UI at http://localhost:8080.

### Git Bash path mangling
`docker exec kafka /opt/kafka/bin/x.sh` from Git Bash becomes `C:/Program Files/Git/opt/kafka/...`. Fix:
`MSYS_NO_PATHCONV=1`, or run from PowerShell (no conversion).

### Reverse proxy vs load balancer vs API gateway (Milestone 2.6)
Three names, three jobs, often one box. A **reverse proxy** sits in front of servers and forwards requests on
their behalf (the client never sees the servers). A **load balancer** is a reverse proxy that spreads traffic over
several copies of the same server. An **API gateway** is a reverse proxy that understands the application: it
verifies tokens, applies per-user limits, rewrites paths, aggregates. FoodFlow uses Nginx for the first two
(edge, TLS later, routing, keep-alive pools, body caps) and a custom Express gateway for the third (Phase 3),
per ADR-009. Rule of thumb: the edge should be dumb and fast; application logic lives one hop in.

### Nginx as the only entry point
`services.restaurant-service.ports` is gone; the service is reachable only on the `foodflow` network and only
through nginx on http://localhost:8000. `expose:` publishes nothing, it is documentation. Public health probes
are a leak (topology + cheap probing), so nginx answers 404 for `/health/*`; Docker still probes the container
from inside. Nginx has its own `/nginx/health` that never touches an upstream, so it tells you about nginx only.
Code: `infrastructure/nginx/nginx.conf`, `docker-compose.yml`.

### What the proxy adds to every request
`X-Request-ID` (honoured if the client sent one, else minted by nginx) so the nginx access log and the service
log share one id. `X-Forwarded-For` and `X-Forwarded-Proto` so the service knows the real client IP and scheme;
Express only believes them because `trust proxy 1` was set in 2.3. `Connection ""` + `proxy_http_version 1.1`
+ `keepalive 32` in the upstream block reuse TCP connections to the service instead of a new handshake per request.
Service keep-alive timeout (65 s) is longer than the proxy idle timeout for exactly this reason.

### Nginx error contract and upstream failures
`error_page 502 503 504 @upstream_error` turns the HTML error page into the same JSON shape the services use,
`{ error: { code, message, requestId } }`. Verified by stopping the service: nginx answered 504 with code
`GATEWAY_TIMEOUT` after `proxy_connect_timeout 2s`; after `docker compose start` the next request was 200 with no
nginx restart. Trade-off: nginx resolves `restaurant-service` once at startup, so compose gates nginx on the
service being healthy. In Kubernetes an Ingress controller re-resolves dynamically; the config shape stays.
(Revisited in 5.1: the upstream now uses `resolve`, so nginx follows a recreated container without a restart.)

### Timeouts are a security feature
`client_body_timeout` / `client_header_timeout` (10 s) cut off slow senders (slowloris). `client_max_body_size 1m`
is the outer wall; the service keeps its own 100 kb JSON limit. `server_tokens off` hides the nginx version.
Defence in depth: each layer assumes the one in front of it can be bypassed.


## Phase 3: Auth & Security

### Prisma 7: schema, migrations, generated client (Milestone 3.1a)
`prisma/schema.prisma` declares models; `prisma migrate dev --name init` diffs it against the database, writes
`prisma/migrations/<timestamp>_init/migration.sql` (plain SQL, committed, reviewed like code) and applies it.
`prisma migrate deploy` applies pending migrations without diffing (production, CI, test DB). Prisma 7 moved the
datasource URL out of the schema into `prisma.config.ts` and dropped the Rust query engine: the generated client
talks to PostgreSQL through a **driver adapter** (`@prisma/adapter-pg` over node-postgres). Generated code lands in
`src/generated/prisma` (git-ignored; `pnpm db:generate` rebuilds it, `build` runs it first). Why not write SQL by
hand? We will, for hot paths (Phase 7). Prisma buys typed queries and a migration workflow on day one.

### Shadow database and CREATEDB
`migrate dev` creates a temporary *shadow* database to detect drift between migrations and the live schema, so the
dev role needs `CREATEDB`. The init script grants it. Production roles never get it: production runs
`migrate deploy`, which needs no shadow database. Isolation is unchanged: CREATEDB does not grant access to
databases owned by other roles.

### Integration tests against a real database
`user-repository.test.ts` runs against `auth_test_db`, a second database per service created by the init script
and wiped with `deleteMany()` before each test. A mocked repository test only proves you called the mock; the
unique-email test here is proved by a real `users_email_key` index. `vitest.config.ts` loads `.env.test` with the
built-in `process.loadEnvFile` and sets `fileParallelism: false` because test files share one table. Setup once:
`pnpm db:migrate:test`.

### Password hashing: argon2id
Never store a password; store a slow, salted hash. argon2id is memory-hard (costs RAM, not just CPU), which is what
makes GPU cracking expensive. OWASP minimum parameters: 19 MiB, 2 iterations, 1 lane; ~50 ms per hash. The PHC
string (`$argon2id$v=19$m=19456,t=2,p=1$salt$hash`) carries its own parameters, so they can be raised later and
old hashes still verify. `verifyPassword` returns false for a corrupt hash instead of throwing: a login route must
not leak *why* it failed. `@node-rs/argon2` ships prebuilt binaries for Windows and Alpine (no node-gyp).

### Uniqueness belongs to the database
"Check if the email exists, then insert" has a race: two registrations in the same millisecond both pass the
check. The unique index cannot be raced; the repository catches Prisma error `P2002` and maps it to a 409
`EMAIL_TAKEN`. Rule: invariants that must hold under concurrency live in constraints, not in application checks.

### Connection pools and shutdown
`PrismaClient` owns a pool (default 10 connections) that opens lazily on the first query, so readiness, not
startup, proves the database is reachable (`SELECT 1` check in `/health/ready`). On SIGTERM the pool is closed
*after* `server.close()` resolves, because in-flight requests may still need it. Pool size x instances must stay
under `max_connections` (100 by default); PgBouncer in Phase 7.

### A port clash you will meet again
A locally installed PostgreSQL service also listened on 5432, and `localhost:5432` from the host reached *it*,
not the container, so `auth_svc` got "authentication failed". Diagnosis: `netstat -ano | findstr :5432` showed two
PIDs. Fix: publish the container on 5433 (`POSTGRES_PORT`). Lesson: when credentials "stop working", first prove
which server you are actually talking to.

### Layers: router -> service -> repository (Milestone 3.1b)
`auth-router.ts` knows HTTP (status codes, `req.validated`). `auth-service.ts` knows the use case (hash, create,
verify) and throws AppErrors. `user-repository.ts` knows Prisma. `app.ts` is the composition root that wires
db -> repository -> service -> router once. No layer imports the one above it, and each can be tested alone:
the router with a stubbed service, the service with an in-memory repository, the repository against a real DB.

### Input contracts with Zod
`schemas.ts` is the only definition of what a request may contain. `.strict()` rejects unknown keys. Email is
trimmed and lower-cased *in the schema*, so the database and the application agree on identity (the unique index
then catches `ADA@example.com` vs `ada@example.com`). Password rules are length-only (NIST 800-63B); composition
rules push people toward `Password1!`. Self-registration can never yield ADMIN: the enum simply does not include it.

### Login without an oracle
Two leaks to close. **Message**: "no such email" vs "wrong password" tells an attacker which emails have accounts,
so both return 401 `UNAUTHORIZED` "Invalid email or password". **Timing**: skipping the hash check for unknown
emails would answer in ~1 ms instead of ~50 ms, and response time becomes the oracle. `AuthService.login` always
verifies against a real hash (a dummy one when the user is missing). Measured through nginx: 43 ms vs 51 ms.
The test asserts both responses have the same code and message.

### Migrations are a deployment step, not a startup step
The image contains the generated client but not the Prisma CLI. If the service ran `migrate deploy` on boot, N
replicas starting together would race to migrate. Dev: run `pnpm --filter @foodflow/auth-service db:migrate:deploy`
from the host (host 5433 and container `postgres:5432` are the same database). Prod (Phase 11): a one-shot job in
the pipeline before the rollout.

### Optional peer dependencies can bloat production images
`@prisma/client` declares `prisma` and `typescript` as optional peers; pnpm resolved them to our devDependencies
and `pnpm deploy --prod` shipped the whole CLI (React, Prisma Studio, mysql2, pglite): 501 MB. Overrides and
`pnpm remove` in the build stage did not change the resolution. Fix: `scripts/docker/prune-deploy.mjs` walks
pnpm's `.pnpm/<id>/node_modules/<name>` layout from the app's direct deps, following only `dependencies` and
`optionalDependencies`, and deletes unreachable store entries: 257 MB. Lesson: always look inside the image
(`du -sm node_modules/.pnpm/* | sort -n`), never trust the manifest alone.

### JWT, RS256 and JWKS (Milestone 3.2)
A JWT is `base64url(header).base64url(payload).signature`. Anyone can READ it (it is not encrypted); the signature
proves who WROTE it and that nothing changed. HS256 uses one shared secret for signing and verifying, so every
verifier could also forge. RS256 splits that: Auth Service signs with a private key; everyone else verifies with
the public key fetched from `GET /.well-known/jwks.json` (a JWK Set, RFC 7517, at the well-known path, RFC 8615).
Consequence (ADR-010): the gateway verifies locally, with zero calls to Auth per request, and keeps working while
Auth is down. Code: `src/tokens/token-service.ts`, `src/tokens/jwks-router.ts`.

### Claims and what each one defends against
`iss` (issuer) rejects tokens minted by another system. `aud` (audience) rejects a valid FoodFlow token being
replayed against a different API. `sub` is the user id. `exp` bounds the damage of a stolen token (15 min). `jti`
gives each token an id so one token can be deny-listed. `kid` in the header names the key, so verifiers can hold
two keys during rotation. `role` is our custom claim: RBAC at the gateway without a database call. The test file
proves each: wrong key -> `JWKSNoMatchingKey`, wrong audience -> `JWTClaimValidationFailed`.

### Why the access token is short and the refresh token is separate
An access token cannot be revoked without a lookup on every request (which is what we wanted to avoid). So it is
short-lived and the long-lived credential is the refresh token (3.3), which is opaque, stored hashed, and CAN be
revoked. Login responses carry `Cache-Control: no-store`: tokens are credentials, no shared cache may keep them.

### Secrets are files, mounted at runtime
The private key is a PKCS#8 PEM file generated locally (`pnpm --filter @foodflow/auth-service keys:generate`),
git-ignored and docker-ignored. Compose `secrets:` mounts it at `/run/secrets/jwt_private_key` (verified: present
there, absent from the image). Kubernetes secret volumes and most secret managers present the same file shape, so
`JWT_PRIVATE_KEY_FILE` is the only contract the code has. Why not an env var? Multi-line PEMs get mangled, env vars
leak into `docker inspect`, child processes and crash dumps. `kid` is the RFC 7638 thumbprint of the public key:
deterministic, so rotation = publish two kids, switch signing, retire the old one after 15 minutes.

### WebCrypto keys are non-extractable by default
`importPKCS8` returns a key that cannot be exported unless `{ extractable: true }` is passed; deriving the public
JWK needs that. "Extractable" governs the export API only; the private key never leaves the process either way.

### Refresh tokens: opaque, hashed, rotated (Milestone 3.3)
The access token is short-lived and unrevocable; the refresh token is the long-lived credential and must be
revocable, so it is a database row. It is OPAQUE (32 random bytes, no claims) and stored as SHA-256: a leaked
table gives nothing. SHA-256, not argon2, because 256 random bits cannot be brute-forced; slow hashing is for
low-entropy human passwords. Code: `src/tokens/refresh-token-repository.ts`, `src/auth/auth-service.ts`.

### Rotation and reuse detection
Every `POST /auth/refresh` consumes the presented token and issues a successor in the same *family* (one login on
one device). Presenting a token that was already consumed means two parties hold it, and we cannot tell which one
is the attacker, so the whole family is revoked and both must sign in again (OAuth 2.0 Security BCP 4.14).
Verified through nginx: login, refresh (200, new cookie), replay old cookie (401 "Session revoked"), then the
legitimate new cookie is also 401, table shows 0 live rows. The reuse event is logged at warn with userId and
familyId: that is a security signal, not noise.

### Optimistic concurrency instead of row locks
Two concurrent refreshes with the same token both read "unused". `rotate()` claims the row with
`updateMany({ where: { id, replacedById: null, revokedAt: null } })` inside a transaction; exactly one UPDATE
matches, the other gets count 0 and is treated as reuse. No `SELECT ... FOR UPDATE`, no lock wait. `replacedById`
is a plain uuid rather than a foreign key because it is written before the successor row exists.

### Where tokens live in the browser
Access token: JSON body, kept in memory by the SPA, sent as `Authorization: Bearer`. Refresh token: cookie with
`HttpOnly` (JavaScript cannot read it, so XSS cannot steal it), `SameSite=Strict` (never sent on cross-site
requests, which neutralises CSRF for these routes), `Path=/auth` (never sent anywhere else), `Secure` in
production. `COOKIE_SECURE=false` exists only because the compose stack speaks plain http until Phase 11.
Logout clears the cookie and revokes the family; it is idempotent (204 twice).

### API Gateway: one place that verifies tokens (Milestone 3.4)
`services/api-gateway` is a plain Express service and the only upstream nginx knows. It owns the route table
(`src/routes.ts`): prefix → service URL → auth mode. Everything not in the table is a 404 at the gateway, so the
table *is* the public API surface. Nginx stays a dumb edge (TLS, request ids, buffering, body caps); the gateway
does the work that needs code: verify JWTs, decide per-route policy, stamp identity, later RBAC and rate limits.
Alternatives: nginx `auth_request` to a verify endpoint (one extra round trip per request), Lua/njs in nginx
(logic hidden in a config language), Kong/Envoy/Traefik (hide exactly what we want to learn).

### Verification is local, keys are remote
The gateway never calls auth-service to check a token. It fetches `/.well-known/jwks.json` once (jose
`createRemoteJWKSet`), caches the keys in memory, and verifies signatures itself. It refetches only on an unknown
`kid` (key rotation) with a cooldown, and after `cacheMaxAge`. Verified in the outage drill: with auth-service
stopped, `/restaurants` with a valid token still answered 200, because the keys were cached; `/auth/me` answered
502 because *that* upstream was down, not because verification failed. The checks, in order: `algorithms:
["RS256"]` (kills `alg: none` and HS256 confusion attacks), signature against the `kid`, `exp`/`nbf` with 5 s
tolerance, exact `iss` and `aud`, then the claims we need (`sub`, `role`) exist with the right type.

### 401 vs 503, and why the error code matters
"Your token is bad" and "I cannot check right now" are different situations: the client should re-login for the
first and retry for the second. So a JWKS timeout or fetch failure maps to 503 SERVICE_UNAVAILABLE, an expired
token to 401 TOKEN_EXPIRED, everything else bad to one generic 401 INVALID_TOKEN (details would only help an
attacker tune a forgery). `WWW-Authenticate: Bearer realm="foodflow"` on 401 per RFC 6750, with
`error="invalid_token"` only when credentials were actually sent.

### Three auth modes per route
`public` ignores the Authorization header entirely. Reason: SPAs attach a stale Bearer to *every* request; if
`/auth/refresh` verified it, the call meant to fix an expired token would fail with TOKEN_EXPIRED. `optional`
allows anonymous callers but a token that *is* sent must be valid; silently downgrading an invalid token to
"anonymous" hides bugs and attacks. `required` is the obvious one. Longest prefix wins, so `/auth/me`
(required) beats `/auth` (public).

### Identity propagation: trusted headers, not re-verified tokens
After verifying, the gateway deletes any client-sent `x-user-id` / `x-user-role` (always, even on public routes),
sets them from the verified claims, and deletes `Authorization` so services never see a token. Services read the
headers with `userContext()` from `@foodflow/common` and get `req.user`. This is safe only because services are
never reachable except through the gateway (compose `expose`, never `ports`). If that boundary ever weakens, the
gateway must sign what it forwards (or the mesh must use mTLS). Verified: a request carrying a valid token plus a
spoofed `x-user-role: ADMIN` reached auth-service with the role from the token.

### A reverse proxy in 80 lines
`src/proxy.ts` is hand-rolled on `node:http` because the maintained proxy library needs Node ≥ 22.15 (host has
22.14) and the older one sits on an abandoned upstream; and because every line is a concept: request and response
bodies are *piped*, never buffered (no `express.json()` in the gateway; a parser would cap uploads and
re-serialise); hop-by-hop headers (`Connection`, `Transfer-Encoding`, `Upgrade`...) describe one TCP hop and
must be dropped on each side; `Host` is rewritten to the upstream and the original kept in `X-Forwarded-Host`;
a keep-alive `http.Agent` pools connections to all upstreams with an idle timeout (60 s) *below* the services'
`keepAliveTimeout` (65 s) so we never write into a socket the service just closed. Errors: ECONNREFUSED,
ENOTFOUND, EAI_AGAIN (a stopped container disappears from Docker DNS) → 502 BAD_GATEWAY; idle timeout → 504
GATEWAY_TIMEOUT (Node only *emits* `timeout`; the request must be destroyed by hand). Upstream host and socket
error code go to the log, never into the client body. If the client disconnects, the upstream request is
destroyed so nobody works for a reader that left.

### Node resolves per connection, nginx once at startup
Restarting auth-service needed no gateway restart and no nginx restart: Node's `http.request` resolves the upstream
name for each new connection, so it picks up a recreated container's new IP. Nginx resolves `upstream` names once
at startup (the stale-IP problem from 2.6), which is why nginx now has exactly one upstream (the gateway) and the
gateway owns the service-level routing.

### Readiness that includes a dependency
The gateway's `/health/ready` fetches the JWKS. While auth-service was down it answered 503 even though cached keys
kept verification working; liveness stayed 200 so Docker did not restart it. Trade-off: strict readiness is
honest about "I could not verify a token signed with a *new* key", but a load balancer that polls readiness would
drain a gateway that is 95% functional. Revisited in 8.3 (health checks and upstream removal).

### Authentication vs authorisation (Milestone 3.5)
3.4 answered "who are you?" (authentication). 3.5 answers "may you do this?" (authorisation). They are different
questions with different failure codes: 401 means "I do not know who you are, go authenticate"; 403 means "I know
exactly who you are and the answer is no". Retrying a 403 with the same credentials can never succeed, so clients
should not. A 403 carries no `WWW-Authenticate` header: it is not an authentication problem.

### RBAC, and what it is not
Role-based access control is the coarse question "may this KIND of user call this endpoint at all?". Our roles
are one flat list in `@foodflow/common` (`ROLES`): CUSTOMER, RESTAURANT_OWNER, DELIVERY_PARTNER, ADMIN. No
hierarchy: ADMIN is listed explicitly where it is allowed, because "admin can do everything an owner can" breaks
the first time an admin must *not* be able to do something (accept an order on a restaurant's behalf). What RBAC
cannot express is ownership: "may THIS owner edit THAT restaurant?" needs the row, so it lives in the service next
to the data (Phase 4). Alternatives for later: ABAC (attributes such as time, region, plan) and ReBAC (relationship
graphs, Google Zanzibar / OpenFGA) when roles stop being enough.

### Enforce at the gateway AND in the service
The gateway's route table carries `roles` (and `methods`, so `GET /restaurants` is open while `POST` needs an
owner); a wrong role is a 403 before any upstream is touched. The service re-checks with `requireRole()` from
`@foodflow/common`. Why twice? The gateway check keeps junk off the network and is the one place to read the whole
policy. The service check keeps the service correct if the route table is ever misconfigured, or if a second
ingress appears. Verified: a customer's `POST /restaurants` was refused at the gateway (log line "role denied at
gateway" with userId, role, required), and the same headers sent straight to the service in tests were refused
there too.

### The role claim is a snapshot
The role travels inside the access token, so a role change in the database is invisible until the token is
reissued. Verified: after `UPDATE users SET role='ADMIN'`, the user's existing token still got 403 on
`/auth/admin/users`; a fresh login got 200. That is the cost of stateless verification, and the reason the
access token lives 15 minutes: a demotion takes at most 15 minutes to bite. If that is too long for some action
(an admin being fired), the service must re-read the role from the database for that action, or the token must
be denylisted by `jti` in Redis (ADR-010).

### Unknown roles are rejected, not guessed
The gateway accepts only roles in `ROLES`: a genuinely signed token with `role: "SUPERUSER"` is 401
INVALID_TOKEN. Services do the same with the header (`userContext()` logs a warning and treats the caller as
anonymous). A role nobody understands must never be interpreted as "probably fine".

### The first admin is created out of band
Self-registration can never yield ADMIN (`selfServiceRoles` in the schema). The first admin is promoted by SQL or
a seed script run by an operator, never through the public API. The admin list endpoint is hard-capped at 100
rows so it can never become `SELECT * FROM users` on a production table.

### Rate limiting: what it protects (Milestone 3.6)
Three different things, and the algorithm should match: (1) brute force and enumeration on credential endpoints,
where the count must be exact and small; (2) fairness and cost control on the general API, where short bursts are
normal (a page load fires 20 calls) but sustained hammering is not; (3) overload protection for the backends,
which is really a bulkhead/load-shedding problem (Phase 9). The gateway is where (1) and (2) live: it already
knows who the caller is, and one place sees all the traffic.

### Fixed window: the one you outgrow
"100 per minute" as a counter per clock minute. Cheapest possible (one map lookup), but a client can send 100
at 12:00:59 and 100 at 12:01:00: 200 in one second. The test `has the boundary-burst flaw` proves it with
numbers. Also per process when in memory: two gateways double the limit, a restart forgets everything. Kept in
`fixed-window.ts` for tests and as the baseline to compare against.

### Sliding window log: exact, O(limit) memory
A Redis sorted set per key, one member per request scored by timestamp. "10 per minute" means at most 10 in
*any* 60 s span. Verified: 3 allowed at :59.0, :59.5, :59.9, the 4th at :01.0 refused, allowed again 60 s after
the first. Memory grows with the limit, so this is for small strict limits (login, register, password reset),
never for "10 000 per minute". Used per IP on `/auth/login` and `/auth/register` (10 per 60 s).

### Token bucket: bursts yes, sustained no
A bucket of `capacity` tokens refilled at `refillPerSecond`; each request takes one. Burst up to the capacity,
average capped by the refill. O(1) memory per key (two numbers). Refill is *lazy*: no timers, each call computes
how many tokens accrued since the last one. Verified with 70 concurrent requests from one IP: 61 passed (60 +
one refilled during the burst), 9 got 429; after 3 s idle, 7 tokens were back. Used as the gateway-wide default
(60 burst, 2/s sustained), keyed by user id when authenticated and by IP otherwise.

### Why the check runs inside a Lua script
Check-then-increment is a race. Two concurrent requests both run ZCARD, both see 9, both ZADD: 11 in a window of
10. A Lua script runs on the Redis server with nothing interleaved: it is Redis's transaction *with branching*
(MULTI/EXEC cannot act on a value it just read). The test `50 concurrent callers on a capacity of 10 get exactly
10 passes` is the proof; no mock can prove atomicity, which is why those tests need a real Redis. Scripts are
loaded once and called by SHA (`EVALSHA`); `NOSCRIPT` after a Redis restart falls back to `EVAL` once.

### Keying: who is "one caller"?
Authenticated: the user id, so 200 people behind one office NAT are 200 callers. Anonymous: the IP, the only
handle there is, with the known weaknesses (shared NATs look like one abuser, an attacker with many IPs looks
like many users). Rate limiting therefore runs *after* authentication. `req.ip` is correct only because nginx
sets `X-Forwarded-For` and the gateway trusts exactly one hop (`trust proxy 1`).

### Headers and the 429 contract
Every proxied response carries `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (IETF RateLimit header
fields draft, the three-header form most SDKs parse). A refusal is 429 `RATE_LIMITED` in the standard error
shape with `Retry-After` in seconds, which browsers, axios-retry and most SDKs honour automatically. Clients
should back off on 429, never retry immediately: that only burns their remaining budget.

### Fail open or fail closed when Redis is down
Verified: with Redis stopped, requests still passed (no RateLimit headers), readiness reported the redis check
failed, the log shouted "rate limiter unavailable, allowing request", and limits resumed when Redis returned.
That is fail-open, chosen because a limiter outage that takes the whole API down is a self-inflicted DoS. The
cost: during the outage, brute force on login is unthrottled. `RATE_LIMIT_FAIL_OPEN=false` flips it. The Redis
client is tuned to fail *fast* (no offline queue, 250 ms command timeout): a limiter that hangs for 30 s is worse
than either choice. Redis runs with `maxmemory-policy noeviction`; limiter keys carry a TTL so they cannot fill
it, and if something else did, writes would fail and the gateway would fail open rather than silently drop limits.

### Security headers: telling the browser what NOT to do (Milestone 3.7)
Every response from the gateway now carries a short set of headers that only browsers act on. For a JSON API most
of Helmet's defaults are noise (they protect HTML pages), so each one is explicit in
`services/api-gateway/src/hardening/security-headers.ts`. The one that closes a real hole is
`X-Content-Type-Options: nosniff`: without it, a browser may "sniff" a JSON body that contains `<script>` and run
it as HTML. `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` and `X-Frame-Options: DENY`
say an API response may load nothing and may not be framed. `Strict-Transport-Security` is ignored over plain
HTTP, so it is harmless today and switches itself on the day nginx terminates TLS. The headers are set with
`setHeader()` before the proxy runs; Node merges them into the `writeHead()` the proxy issues, which is why they
appear on streamed upstream responses without the services knowing.

### CORS: the browser enforces it, the server only describes the policy
Same-origin policy stops `https://evil.example` from *reading* a response from our API. CORS is the mechanism
by which our API grants exceptions, one exact origin at a time. Two facts that matter for a credentialed API:
`Access-Control-Allow-Origin: *` is forbidden together with `Allow-Credentials: true`, and we need credentials
because the refresh cookie must travel on `/auth/refresh`. So the gateway echoes the request's `Origin` back only
if it is in `CORS_ALLOWED_ORIGINS`, and adds `Vary: Origin` so no cache ever serves origin A's grant to origin B.
Preflights (`OPTIONS` + `Access-Control-Request-Method`) are answered at the gateway and never proxied: they carry
no credentials, so they must not meet auth, and they are policy, which the gateway owns. A preflight from an
unknown origin gets `204` with no CORS headers; the browser does the refusing. `Access-Control-Expose-Headers`
is the list of response headers JavaScript may read: by default everything but a few basics is hidden, which is
why the `RateLimit-*` headers and `X-Request-ID` are named there explicitly.

### Same-origin vs same-site, and why the Strict cookie still works
Origin = scheme + host + port. Site = registrable domain (`foodflow.com`) plus scheme. `localhost:5173` and
`localhost:8000` are different *origins* but the same *site*, exactly like `app.foodflow.com` and
`api.foodflow.com` will be. `SameSite=Strict` is a *site* rule, so the refresh cookie flows from the SPA to the
API, while CORS, an *origin* rule, still needs the allowlist. Keep those two words apart and most CORS/cookie
confusion disappears.

### CSRF posture: why there is no CSRF token
CSRF works when a browser attaches credentials automatically to a request a hostile page triggered. Our design
has three layers, none of them a synchroniser token. (1) The access token is sent in an `Authorization` header;
a cross-site page cannot set that header without a CORS grant, so every normal API write is immune by
construction. (2) The only cookie-authenticated endpoints, `/auth/refresh` and `/auth/logout`, use a
`SameSite=Strict` cookie, which the browser withholds on cross-site requests. (3) The gateway refuses any unsafe
method whose `Origin` header is neither our own origin nor an allowed SPA origin (`origin-check.ts`,
`403 CROSS_SITE_REQUEST`). Browsers always send `Origin` on cross-origin writes, so this catches the cases a
future `SameSite=Lax` relaxation would open. Requests with no `Origin` (curl, mobile apps, servers) pass: they
carry no ambient cookies, so CSRF does not apply to them. Finally, bodies must be `application/json`
(`415` otherwise); an HTML `<form>` can only send urlencoded, multipart or text/plain, which kills form-based
CSRF as a side effect.

### Validating the envelope, not the body
The gateway never parses a body, so its validation is about the *envelope*: method, path, size, media type.
`request-guard.ts` rejects methods we never route (`405` with `Allow`), URLs over 2 k (`414`), paths containing
dot-segments raw or percent-encoded (`400 INVALID_PATH`), declared `Content-Length` over the cap (`413`, before
a single body byte is read) and non-JSON bodies (`415`). The dot-segment rule exists because the route decision
and the upstream must see the *same* path: nginx passes the request URI unnormalised when `proxy_pass` has no
URI part (verified with `curl --path-as-is`), and a framework that normalised `/restaurants/../auth/admin/users`
differently from our matcher would let a public-route decision reach an admin handler. Refusing ambiguity is
cheaper than resolving it. Browsers normalise dot-segments before sending, so these tests use a raw TCP socket.

### Content-Length lies; count the bytes
A `Content-Length` check is bypassed by `Transfer-Encoding: chunked`, which declares no length. The proxy pipes
the body through a 20-line `Transform` that counts bytes and destroys the pipeline past `MAX_BODY_BYTES`; the
upstream sees a truncated body and discards it, the client gets `413`. In the compose stack nginx's
`client_max_body_size 1m` fires first (now with the JSON error shape); the gateway's cap is for host dev, tests,
and any future path that bypasses nginx. Same number in both places, on purpose.

## Phase 4: Core Services

### Identity is not profile (Milestone 4.1)
auth-service answers "who are you and may you call this?": credentials, sessions, roles. user-service answers
"what do we know about you?": display name, phone, delivery addresses. They change at different rates, are read
by different services (order and delivery need addresses, never password hashes), and have different blast
radii when breached. Keeping them apart means a profile feature never touches the code that signs tokens. The
join between them is one value: the user id in the token's `sub` claim, which becomes the profile's primary key.
There is no foreign key to `users`: that table lives in another database, and database-per-service (ADR-004)
means no service may reach into another's tables, even for referential integrity.

### Lazy creation beats a synchronous call
How does a profile come to exist? Option one: auth-service calls user-service at registration. That couples
registration's availability to a second service and raises the question of what to do when the call fails after
the user row is committed. Option two: publish a `UserRegistered` event and let user-service consume it, which is
Phase 6. Option three, used now: the first authenticated request creates the row. When events arrive in Phase 6
the same idempotent insert makes the consumer safe to replay, so nothing here is thrown away.

### Prisma's upsert is not atomic; ON CONFLICT is
The first version used `profile.upsert`. The concurrency test failed one run in three with `P2002`, a unique
violation: when the row is missing, Prisma's upsert runs a SELECT and then an INSERT, and two transactions
both pass the SELECT. The fix is six lines of SQL, `INSERT ... ON CONFLICT (user_id) DO NOTHING`, which
PostgreSQL decides inside the index insert itself, with no window. Lesson: an ORM method's name describes
intent, not the SQL it emits; when correctness under concurrency matters, read the query log or write the SQL.
A flaky test is a bug report, not noise, and this one was right.

### Ownership in the WHERE clause
"Load the address, compare its owner to the caller, then update" has a race between the compare and the act and
needs a 403 branch. `updateMany({ where: { id, userId } })` has neither: if the row is not the caller's, zero
rows change and the caller gets a 404, the same answer they would get for an id that never existed. That is
deliberate. A 403 confirms the id exists, which lets an attacker enumerate other people's addresses; a 404
reveals nothing. Prisma's `update` only accepts a primary key in its WHERE, which is why `updateMany` and
`deleteMany` are used even for one row.

### A row lock is a per-user mutex
"At most ten addresses" and "exactly one default" are both read-then-write rules. Under concurrency two inserts
each count nine and both succeed. Two fixes exist: a partial unique index for the default (which Prisma's schema
language cannot express) and serialisation. `SELECT ... FOR UPDATE` on the profile row inside the transaction
is the serialisation: writers for the same user queue behind the lock, writers for other users proceed. The test
fires six concurrent inserts at a limit of three and gets exactly three. Note the cost: the lock is held for the
whole transaction, so keep that transaction short and never call another service inside it.

### PUT means the whole thing
`PUT /users/me` with `{ "displayName": "Alice" }` sets the phone to null. That is PUT by definition: the body is
the complete new representation. The alternative, treating omitted fields as unchanged, is PATCH, and mixing
the two in one endpoint is how clients end up unable to clear a field. One rule, documented in the schema, and
Zod's `.default(null)` makes the output type carry no `undefined`, which `exactOptionalPropertyTypes` would
otherwise refuse to hand to Prisma.

### Unknown keys are refused, not ignored
`{ "displayName": "x", "role": "ADMIN" }` gets a 400 naming the key. Silently dropping unknown keys is how
mass-assignment bugs begin: a later schema change adds `role` to the model, the spread into the ORM call picks
it up, and the old client payload becomes a privilege escalation. `.strict()` on every input schema turns that
future bug into a present-day validation error.

### Visibility is a WHERE clause too (Milestone 4.2)
4.1 put ownership in the WHERE clause for writes. 4.2 does the same for reads. `GET /restaurants/:id` runs
`WHERE id = $1 AND (status = 'ACTIVE' OR owner_id = $caller)`, or just `WHERE id = $1` for an admin. A draft
is a 404 to the public, a 200 to its owner, from one query, with no "load, then decide whether to show" branch
that could be forgotten on the next endpoint. The public list is the same idea: `WHERE status = 'ACTIVE'`
is part of the query, not a filter applied in JavaScript after fetching everything.

### A lifecycle is a transition table keyed by role
DRAFT, ACTIVE and SUSPENDED are not three booleans; they are one state and a table of allowed moves. The owner
may publish a draft. Only an admin may suspend, and only an admin may lift a suspension. ADMIN cannot publish
someone's draft: that is the owner's business decision, and the flat-roles rule from 3.5 ("ADMIN is not a
superset") pays off here. The table is a dozen lines and is the entire policy; a wrong move is a 409
`INVALID_STATUS_TRANSITION` carrying `from` and `to`, so the client can explain it.

### Compare-and-set, the optimistic cousin of the row lock
4.1 serialised writers with `SELECT ... FOR UPDATE`: pessimistic, writers queue. 4.2 changes status with
`UPDATE ... WHERE id = $1 AND status = $expected`: optimistic, nobody waits. The caller reads the row, decides
the move is legal from that state, and writes with the WHERE insisting the state is still what it read. If a
concurrent change got there first, zero rows match and the caller gets a 409 `STATUS_CHANGED` and reloads. The
test fires six publishes at once and exactly one wins. Rule of thumb: lock when conflicts are common or the
invariant spans several rows (address count); compare-and-set when conflicts are rare and the rule is "from
THIS state to THAT", which a WHERE can express exactly. Version columns generalise this to any update.

### Keyset pagination: "after this id", not "skip N rows"
`OFFSET 1000 LIMIT 20` makes PostgreSQL fetch and discard a thousand rows, and if a row is inserted between
two page requests every later item shifts by one, so page 2 repeats the last item of page 1. Keyset
pagination asks for "rows with id > the last id I saw, limit 20": constant cost, an index-only seek on
`(status, city, id)`, and inserts cannot shift the window. It works because uuid v7 ids are time-ordered.
The service fetches `limit + 1` rows: the extra one answers "is there a next page?" without a COUNT. The cursor
is opaque to clients; they pass back what they were given. The cost is that you cannot jump to page 37.

### Let the unique index be the referee
The slug is derived from the name plus a six-hex-digit suffix and declared `@unique`. The code does not check
whether a slug is free before inserting: a pre-check can pass for two concurrent inserts and both would then
fail on the index anyway. Instead it inserts, catches Prisma's `P2002`, and retries once with a new suffix.
Same lesson as the 4.1 ON CONFLICT fix: a uniqueness rule is only real when the database enforces it.

### Delete only what nothing else references
A published restaurant may be referenced by menus, carts and orders in other databases, where no foreign key
can stop a delete. So `DELETE` is allowed only for drafts; a live restaurant is retired by status. The service
answers 409 `RESTAURANT_NOT_DRAFT` rather than deleting and leaving dangling ids across the platform. Phase 6
adds a `RestaurantSuspended` event so dependent services can react instead of discovering a hole.

### Cache-Control is per response, not per route
The public catalogue is identical for everyone, so it carries `public, max-age=30`: nginx or a CDN may keep it
and the database sees one query per half minute per city. A draft or suspended restaurant is shown only to its
owner or an admin, so that response carries `no-store`: a shared cache must never serve it to the next caller.
Same endpoint, different header, decided from the row that was actually returned.

### Cache-aside: the application owns both sides (Milestone 4.3)
Read: look in Redis; on a hit return it; on a miss read PostgreSQL, write the result to Redis with a TTL, return
it. Write: change PostgreSQL, then delete the Redis key. Redis knows nothing about the database and the database
nothing about Redis; the service code is the only thing that keeps them related. A hot menu costs one GET
instead of a two-table join, and the `X-Cache: HIT` header makes the effect visible in curl. Compare
read-through (the cache itself fetches on a miss) and write-through (every write updates the cache): both move
the logic into a cache layer, which Redis does not provide out of the box. Cache-aside is the one you can build
with GET, SET EX and DEL.

### The stale window, and why the TTL is short
"Write to the database, then delete the key" is not atomic. A reader that misses just before the write and
sets just after the delete puts the OLD menu back in the cache. Nothing in 4.3 prevents that race; the TTL
bounds the damage to sixty seconds, which is why the TTL is sixty seconds and not an hour. Known refinements:
delete the key twice with a short delay, store a version number and include it in the key, or cache only
through events (Phase 6). Phase 7 measures whether the race ever happens before anything is added.

### A cache is an optimisation, never a dependency
Every cache method swallows Redis errors. A failed read is a miss, a failed write is a no-op, and the only
visible effect is a warn log and a slower response. The test starts the app against a dead Redis port and
still gets a 200 with `X-Cache: MISS`. The connection is configured to fail fast (no offline queue, 250 ms
command timeout): a cache that blocks for thirty seconds is worse than no cache. One exception in log level: a
failed DELETE is logged as an error, because the database already changed and readers may see stale data
until the TTL clears it. Readiness lists Redis so an operator can see it is down, but the service stays up.

### The first service-to-service call
Menu-service must know who owns a restaurant and whether it is listed, and that fact lives in another database.
No foreign key can cross that boundary, so it asks over HTTP: `GET /internal/restaurants/:id` on
restaurant-service, answering only id, owner and status. Three rules make the call safe. A timeout, so a slow
dependency is treated as a down one instead of hanging every menu request with it. A 5xx or a timeout becomes
a 503 for the caller, never a 404: "I don't know" must not be mistaken for "no", or an outage would get cached
as "this restaurant does not exist". And the request id travels in the `x-request-id` header, so one id in the
logs tells the story across both services. Retries and a circuit breaker arrived in Milestone 4.5.

### "/internal" is unreachable by construction
The gateway's route table has no `/internal` prefix, so from outside those endpoints are a 404 before any
proxying happens. There is no deny rule to misconfigure and nothing to forget when a new internal endpoint is
added; the public surface is the list of prefixes and nothing else. Inside the private network any service may
call it, which is the same trust boundary the identity headers already rely on.

### The first path segment names the owning service
`/restaurants/:id/menu` reads nicely but would be routed, by prefix, to restaurant-service. The menu lives
under `/menus/:restaurantId` instead, so the gateway stays a list of prefixes with no pattern matching. A URL
convention that mirrors ownership keeps routing trivial and makes it obvious, from the path alone, which
service to look in when something breaks.

### Never cache a negative answer you did not verify
The restaurant summary is cached for thirty seconds, which also means a suspension takes up to thirty seconds
to hide a menu. That is accepted. What is not cached is "not found": a transient wrong answer would become a
thirty-second one, and someone could pin "does not exist" onto a restaurant about to be published by
requesting its menu first. Cache the facts you got; do not cache the absence of facts.

### Money is an integer
Prices are stored and transported as integers in minor units (24900 paise, never 249.00 rupees). Floating
point cannot represent most decimal fractions, so a menu of floats sums to the wrong paisa and every order
becomes a reconciliation ticket. Clients format for display; servers only ever add, compare and multiply whole
numbers. The schema rejects a non-integer price with a 400 before it reaches the database.

### Redis as a primary store changes the error handling (Milestone 4.4)
Same client library, same fail-fast settings as the menu cache, opposite posture on failure. The cache swallowed
Redis errors because a miss is harmless. The cart turns every Redis error into a 503, because "your cart was
not saved" must never look like success and 503 tells the client to retry. Readiness lists Redis as required
here, where menu-service only reported it. The durability settings in `redis.conf` (AOF with fsync every
second) exist for this service: a crash loses at most a second of cart writes, not the minutes an RDB
snapshot would.

### One hash per cart, and why not one JSON string
`cart:<userId>` is a hash: `restaurantId`, `currency`, `updatedAt`, then `q:<itemId>` for the quantity and
`l:<itemId>` for the snapshot of name and price. A single JSON string would force read-modify-write on every
change, and two tabs editing the same cart would overwrite each other. With a hash one line changes without
touching the rest, `HGETALL` returns the whole cart in one round trip, and Redis stores small hashes in a
compact listpack, cheaper than the JSON would be. The data structure is the design decision in a Redis-backed
service; everything else follows from it.

### Lua is the transaction
"Set a line" is several commands with rules between them: one restaurant per cart, at most N lines, delete
the key when the last line goes. Each rule is check-then-act, and two requests from the same user could
interleave between the check and the act. Redis executes a script atomically on its single thread, so the
whole operation happens or none of it does, and nothing else runs in between. The test fires six adds at a
limit of three and exactly three succeed. ioredis' `defineCommand` loads the script once and calls it by
hash, falling back to the full script if Redis restarted and forgot it. `MULTI`/`EXEC` would batch the
commands but cannot branch on an intermediate result; Lua can.

### The TTL is a business rule, and it slides
"An idle cart is forgotten after a week" is implemented as `EXPIRE` on every write. Activity resets the
clock; silence lets it run out. Nothing has to sweep abandoned carts, and the API can report `expiresAt`
from the remaining TTL. Removing the last line deletes the key outright rather than leaving an empty hash
to expire, so memory is returned immediately. Remember from the Redis memory discussion: the TTL is also the
only per-user bound; the instance-wide `maxmemory` is shared by every key.

### PUT an absolute quantity, never POST "add one"
A mobile client that times out and retries a "set quantity to 2" ends with 2. A retried "add 1" ends with 3.
Idempotent writes are what make retries safe, and retries are how unreliable networks work. The same idea
returns in Phase 5 as idempotency keys on order creation, where the stakes are money rather than a cart line.

### Snapshot at add time, re-validate at checkout
The cart stores the name and price the user saw when they added the item, so the cart page shows what they
expect even if the owner reprices a minute later. The snapshot is never trusted for payment: checkout (Phase
5) re-reads every line from menu-service and reports differences. Reading and removing never call another
service, so a menu-service outage cannot stop someone from viewing or emptying their cart; only adding
needs the menu, and then it is a 503.

### No id in the URL
`/cart`, not `/carts/:id`. The cart is the token's `sub`, stamped by the gateway, and the URL has no place to
name anyone else's. Authorisation by construction: there is no ownership check to write because there is no
parameter to get wrong.

### One client for every internal call (Milestone 4.5)
Milestones 4.3 and 4.4 each hand-wrote "fetch with a timeout". Two copies of a minimum is already a smell, and
the minimum was not enough. `InternalClient` in `@foodflow/common` now owns the four rules every
service-to-service GET follows: a per-attempt timeout, retries with backoff, a retry budget and a circuit
breaker. The adapters in each service (`HttpRestaurantLookup`, `HttpItemLookup`) shrank to "the path and the
body shape", which is all a caller should know about a dependency. Behaviour that must be identical everywhere
belongs in one place; the next service that calls another gets it for free and cannot get it subtly wrong.

### Retry only what is safe to repeat
A retried request may execute twice: the first attempt could have succeeded while its response was lost. For a
GET that is harmless. For "create order" or "charge card" it is a duplicate. So the client retries GET only, and
there is no POST method on it yet: a POST client arrives with the idempotency-key convention in Phase 5, where
the server can recognise "this is the same request again" and answer the same way. Retrying what is not
idempotent is not resilience, it is a bug generator with a delay.

### Backoff with full jitter
Immediate retries hit a dependency while it is still struggling; fixed-interval retries from a thousand callers
arrive together as a wave. The delay before attempt *n* is a random number between 0 and
`min(max, base * 2^(n-1))`: exponential, so the pressure eases quickly, and fully random inside the cap, so
callers spread out instead of synchronising. The AWS Architecture blog's "exponential backoff and jitter" post
is the reference; full jitter has the best total-work and completion-time curves of the variants it measures.

### The retry budget: retries as a fraction of traffic
"Three attempts per request" bounds one request, not the system. If the dependency is truly down, every request
retries, and three attempts triple its load exactly when it can least take it: the retry storm, the most common
way one slow service takes a platform down. A budget caps retries globally: over the last ten seconds, retries
may not exceed ten plus twenty percent of requests. A blip is still retried (budget available), an outage sees
at most about 1.2x load (budget spent). The minimum keeps a low-traffic caller from being starved. The idea is
from Finagle and gRPC; the implementation is a per-second counter pair, nothing more.

### The circuit breaker: fail fast, probe later
Even with a budget, a dead dependency costs a full timeout per call: sockets, memory and a waiting user, for an
answer that will not come. After five consecutive failed calls the breaker opens and every call fails
immediately, for ten seconds. Then it goes half-open and lets exactly one probe through; success closes it,
failure re-opens it for another cooldown. The dependency gets quiet time to recover and a gentle test, instead
of a wall of queued calls the moment it comes back. "Consecutive failures" is the simplest trip condition; a
failure rate over a rolling window (resilience4j, Envoy outlier detection) is the refinement, and a Phase 7
exercise. The breaker counts calls, not requests: with three attempts, two bad requests open it.

### What is a failure, and what is an answer
The breaker only counts what it is told, and the client is careful about what it tells. A timeout, a connection
error, a 5xx and an unparseable body are failures: the dependency did not answer. A 404 is an answer ("no such
thing") and is returned as null, never retried, never counted. Any other 4xx is also an answer, and a bad sign
about *us*: the dependency is healthy and rejected our call, so it is logged at error as a contract bug, not
retried, and not held against the breaker. Get this classification wrong in either direction and the breaker
trips on healthy dependencies or stays closed on dead ones.

### An open circuit must not fail readiness
It is tempting to report "restaurant-service circuit open" as a failed readiness check. Do not. Readiness
failing makes nginx stop sending menu-service any traffic, including cached menus and every owner's writes,
because one upstream is down. That is how a partial outage becomes a total one, through the health checks
themselves. The breaker's state is logged on every transition and exposed by `snapshot()` for a metrics page;
readiness keeps asking only "can this instance serve *something*?".

### Migrations are code (Milestone 4.6)
A migration is a SQL file committed next to the code that needs it, reviewed in the same pull request, and
applied in the same order everywhere: laptop, test database, CI, production. Prisma records each applied
file with a checksum in `_prisma_migrations`, so an edited file is detected, not silently re-run. Two rules
follow. Forward-only: there is no "down"; a mistake is fixed by a new migration, because production data
has moved on and a reversal is a new change with its own risks. Immutable once merged: edit a migration
only while it exists solely on your branch.

### Expand and contract
During a rolling deploy, the old version and the new version run at the same time against one database. A
change that only the new code understands (rename a column, make it NOT NULL, drop it) breaks the old
replicas mid-deploy. So every change is split: expand (add the nullable column, the new table, the new
index) in one release, with code that writes both shapes; migrate data; contract (drop the old column, add
the constraint) in a later release, after no running code needs the old shape. Slower, boring, and the only
way to change a schema with zero downtime. A rename is therefore three releases, never one.

### Who runs migrate deploy, and when
Never the service on boot. Three reasons: N replicas starting together would race on DDL (Prisma holds an
advisory lock, but the losers still wait, and a failed migration leaves a half-started fleet); the service
image should not carry the CLI; and the role the service connects with should eventually have no DDL rights
at all. Migrations are a job: `docker compose run --rm migrate` here, a CI step or a Kubernetes Job in
Phase 11. It runs once, before the new version starts, with its own image that holds nothing but the schema,
the migrations and the Prisma CLI. If it fails, the deploy stops and the old version keeps serving.

### Drift: two questions, two checks
"Is the database at the migrations I committed?" is `prisma migrate status`: it compares the migrations
folder with `_prisma_migrations` and fails on pending or missing entries. "Did someone edit schema.prisma
without writing a migration?" is `prisma migrate diff --from-config-datasource --to-schema --exit-code`:
it compares the live database with the schema file and exits 2 on any difference, which also catches a
column someone added by hand. `pnpm db:check` runs both for every service; Phase 11 puts it in CI so a
schema edit without a migration cannot merge. Diffing the folder directly needs a shadow database; the
live-database route avoids that and tests what matters, the database that will actually be deployed to.

### Shadow and test databases
`prisma migrate dev` builds a throwaway shadow database from the migrations folder to detect drift and
generate the next file, which is why every service role was granted CREATEDB in the init script. The
`<svc>_test_db` databases are different: real schemas, wiped by tests, migrated with `db:migrate:test`,
never the dev data. Three databases per service (dev, test, shadow) is the price of keeping "what I am
developing", "what tests destroy" and "what Prisma compares against" from ever touching each other.

### Seed data goes through the API
The demo data script registers accounts, creates restaurants, publishes them and adds menu items by
calling nginx, not by inserting rows. Ids are minted by auth-service, so a SQL seed into `restaurant_db`
could not know an owner id without reaching across databases, which no service may do. Every validation
rule, ownership check, state transition and cache invalidation runs exactly as for a real client, so the
seed can never create a state the API could not. It is also re-runnable: existing accounts are logged into,
existing restaurants reused. Slower than SQL, and that is the point.

## Phase 5: Order Management

### The cart is a hint, the menu is the authority (Milestone 5.1)
Checkout reads the cart (what the customer saw), then asks menu-service for every line again (what it costs
now). A sold-out item is a 422, a changed price is a 409 that lists each difference, a draft or suspended
restaurant is a 422. Nothing is silently corrected: the customer who added a 249 dal is not charged 329 because
the owner repriced it in between. Prices in the order come from the menu's answer, not the cart's, so even a
tampered cart cannot name its own price. The only client input is an address id; everything else is derived.

### An order is a record, not a view
The order copies in item names, prices, quantities and the delivery address. Not for speed: for truth. Next
month the item may be renamed, repriced or deleted, and the customer may edit the address; the order must
still say what was bought, for how much, and where it went. Foreign keys across services are impossible anyway
(different databases), but the deeper reason is that an order is a historical fact and the menu is a mutable
present. The address is a JSON column because the order never queries by street and the shape belongs to
user-service.

### One transaction for the aggregate
Order, lines and the first history row are written in one database transaction. An order without lines, or
lines without an order, must be impossible to observe, even for a millisecond, even if the process dies
between inserts. Phase 6 adds the outbox row to this same transaction; that is the whole trick of the outbox
pattern, and the reason the repository already has one method that does "everything about creating an order".

### What cannot be in the transaction is best effort
Clearing the cart lives in Redis, in another service. It cannot join the order's transaction, so it runs after
commit and its failure is logged, not propagated. The customer has an order and a stale cart that expires on
its own: annoying, not wrong. The alternative, failing the checkout because a courtesy failed, would throw away
a committed order. The rule: decide what the transaction must guarantee, and treat everything outside it as
something that may need a retry or a human.

### The state machine is a table, and it already knows the future
Every transition the lifecycle document draws is declared now, with who may cause it: customers cancel early,
owners accept and prepare, SYSTEM (events, jobs) moves money and delivery states. Only two edges are used in
5.1; the rest are rules waiting for callers. A test proves the graph's shape: three terminal states, every
state reaches one, no self loops. A transition is read-decide-compare-and-set, as in 4.2, and every move
appends a history row in the same transaction, so audit and state can never disagree.

### An internal endpoint names the user; a public one never does
`/cart` has no user id because the cart is the token's `sub`. `/internal/carts/:userId` names the user
because order-service is calling on the customer's behalf, and the gateway's identity headers belong to the
end user's request, not to a service forwarding its own judgement. The trust boundary stays explicit:
internal endpoints trust the private network, public ones trust the gateway, and no service ever borrows
another's identity header to get through a public route.

### A cached IP is a cached decision (nginx must follow Docker DNS)
Rebuilding the gateway image recreated its container with a new IP. nginx had resolved `api-gateway` once
at startup and kept the old address, so every request through port 8000 was a 502 with `connect() failed
(111: Connection refused)` in the nginx error log, while the gateway itself was healthy and idle. Nothing in
FoodFlow was broken; the proxy was simply holding a stale fact. Fix in `infrastructure/nginx/nginx.conf`:
`resolver 127.0.0.11 valid=10s` (Docker's embedded DNS), a shared-memory `zone` on the upstream, and the
`resolve` parameter on the `server` line (open source nginx 1.27.3+). Verified by parking a throwaway
container on the old IP, starting the gateway on a new one, and watching the access log switch upstream
addresses within one TTL with no nginx restart. The general rule: any address a process learns at startup
is a cache, and a cache without a TTL is a future outage. The JWKS cache (3.4) and the restaurant summary
cache (4.3) follow the same rule for the same reason.

### A timeout is not an answer (Milestone 5.2)
The client sends `POST /orders`, the connection drops after 3 s, and the response never arrives. Was the
order created? The client cannot know: the request may have died in nginx, in the gateway, in order-service
before the commit, or AFTER the commit on the way back. Retrying blindly can double the order; giving up can
lose it. Every "create" endpoint that costs money needs a way for the client to say "this is the same attempt
as before". That is the Idempotency-Key protocol (Stripe's design, now an IETF draft): the client mints a key
per ATTEMPT, resends the same key on retry, and the server stores the first outcome and replays it.
Code: `services/order-service/src/idempotency/`.

### Reserve first, then act, then complete inside the same transaction
The key row is INSERTed (state IN_PROGRESS) before checkout runs; the UNIQUE index on (customer_id, key) is
the referee that lets exactly one of N concurrent retries through. The row is marked COMPLETED, with the
response body, INSIDE the transaction that writes the order. Two facts, "order exists" and "key knows about
it", commit or roll back together. Do it after the handler instead and there is a window where the order is
committed but the key is not; a crash there and the retry creates a second order. This is the same move as
the outbox pattern in Phase 6: whatever must be true together is written together.

### Lease, not lock: a crashed attempt must not poison the key
If the process dies mid-checkout the row stays IN_PROGRESS. Returning 409 "in progress" for 24 hours would be
honest and useless. So an IN_PROGRESS row older than the lease (30 s, longer than the slowest honest checkout)
can be taken over by a retry, by compare-and-set on a `lease_token` that every reservation rotates. The slow
original, if it is in fact alive, completes its key with the SAME compare-and-set, matches 0 rows, and rolls
its order back: one order, never two. Note what the lease length trades: too short and a slow-but-alive
attempt gets rolled back for nothing; too long and a real crash blocks the customer that long.

### Which outcomes are answers
A 2xx is an answer: replay it. A 4xx is an answer too: "your cart was empty" was the truth about THAT attempt,
and a client that wants another attempt mints another key. A 5xx (menu-service down, timeout, our own bug) is
NOT an answer: the reservation is released so the retry gets a real attempt. Storing 5xx would turn a 10-second
outage into "this customer can never place this order". Same key with a different body is a client bug and
gets 422, never a guess about which body was meant.

### Why Postgres and not Redis for the keys
Redis `SET NX EX` is the textbook idempotency store, and it would have been fine for the reservation alone.
It fails the second requirement: the completion must commit WITH the order, and a transaction cannot span
Redis and Postgres. The replay path is a primary-key read, which Postgres serves in well under a millisecond,
so there is nothing to cache. Rule of thumb from this milestone: put the idempotency record where the thing it
protects lives. (Phase 6's idempotent consumers will do the same: the processed-message table sits in the
consumer's own database.)

### Three ways to stop a lost update (Milestone 5.3)
Two writers read the same order and both write. Without protection the second write silently erases the
first. FoodFlow has now used all three defences, each where it fits. Pessimistic: `SELECT ... FOR UPDATE`
(4.1 addresses) blocks the second reader until the first commits; right when a decision needs several rows
and the critical section is short and local. Compare-and-set on the field you are changing (4.2 restaurant
status, 5.1 order status) costs nothing extra but only notices concurrent changes to THAT field. Optimistic
locking with a version column (5.3) is the general form: every write names the version it read and bumps
it, so any concurrent write, to any column, makes the stale one match zero rows. Order writes now go through
four upstream calls; holding a row lock across those would pin a connection for seconds, so optimistic it is.
Code: `services/order-service/src/orders/order-repository.ts` (`transition`).

### A version is an ETag the client can hold
The server-side compare-and-set protects the window between the service's read and its write inside one
request. It cannot know what the CLIENT saw. A support agent looks at an order, walks away, comes back after
the customer already cancelled it, and clicks "reject". `GET /orders/:id` therefore returns the version as
`ETag: "3"`, and the client may send it back as `If-Match: "3"`. If the order has moved on the answer is
412 before any decision is made. This is plain HTTP (RFC 9110 conditional requests): no custom field, no
custom status, and proxies and caches already understand it. An unparseable `If-Match` is a 400, because a
precondition we silently ignore is worse than none: the client believes it is protected.

### Expand, backfill, contract, with the locks in mind
`ALTER TABLE orders ADD COLUMN version INTEGER NOT NULL DEFAULT 0` looks like one harmless line. On a large
live table it is not: NOT NULL without a catalog default forces a rewrite under ACCESS EXCLUSIVE, and
nothing reads or writes orders until it finishes. The safe shape is three steps, each deployable on its own.
Expand: add the column nullable with a default (since PostgreSQL 11 the default lives in the catalog, so no
rewrite; new rows get 0, old rows read NULL, code must tolerate both). Backfill: update old rows, in batches
by primary-key range when the table is big, each batch its own transaction. Contract: forbid NULL. Even that
last step has a trap: `SET NOT NULL` scans the table under an exclusive lock. The trick is a `CHECK (version
IS NOT NULL) NOT VALID` (instant), then `VALIDATE CONSTRAINT` (scans under SHARE UPDATE EXCLUSIVE, which
blocks neither reads nor writes), then `SET NOT NULL` (PostgreSQL 12+ sees the validated CHECK and skips the
scan), then drop the CHECK. The three files live in `services/order-service/prisma/migrations/`;
`pnpm db:check` proves the final state equals `schema.prisma`.

### A strong ETag does not survive gzip
The service sends `ETag: "1"`. Through nginx the client receives `ETag: W/"1"`. Not a bug: nginx
compresses the JSON, the bytes on the wire are no longer the bytes the service produced, and RFC 9110 says a
strong validator promises byte equality, so nginx honestly downgrades it to weak. The RFC also says
`If-Match` uses strong comparison, under which a weak tag never matches, which would make the feature
unusable behind any compressing proxy. FoodFlow's `parseIfMatch` therefore compares the VERSION inside the
tag and ignores the `W/` marker: the validator means "same version of the order", not "same bytes", and
that is what the client is really asserting. A documented, deliberate deviation. Found only because the
end-to-end drill runs through nginx and the unit tests do not.

### Lift the protocol, not the persistence (Milestone 5.4)
The idempotency middleware was born in order-service. Payment-service needed exactly the same thing, and a
second copy is the moment an abstraction is proven: it has two callers and no service-specific line. So the
middleware, the fingerprint and the store INTERFACE moved to `@foodflow/common`, with an in-memory store
for tests. What did not move is the Postgres store: it is bound to each service's generated Prisma client
and database, and order-service completes its key inside the order transaction while payment-service does
not. Shared code should be the part that is identical by nature, not the part that happens to look alike.

### Two kinds of idempotency: the key you mint and the key the domain already has
Checkout has no natural key: two orders from the same cart are legal, so only the client's Idempotency-Key
can say "this is the same attempt", and it had to be completed inside the order's transaction (5.2).
Payment has a natural key: one payment per order, because PAYMENT_FAILED is terminal and a second attempt is
a new order. `payments.order_id UNIQUE` is then the referee, stronger than any client key, and the
Idempotency-Key is demoted to a convenience that replays the answer. That is why payment-service's handler
never touches its key: the middleware completes it after the response, and a crash in between cannot create
a second payment, only a second reply.

### Your id is the PSP's idempotency key
Every real PSP accepts an idempotency key on a charge, for the reason 5.2 taught: a timed-out charge is an
unknown outcome, and the only safe retry is one the PSP can recognise. FoodFlow sends its payment id. So
however many times the charge line runs for one payment (a retry after a timeout, two concurrent attempts,
a resumed row after a crash), the card moves once and the PSP replays the same answer. The mock imitates
precisely this, and the drill proves it with `pm_psp_flaky`: one 503, one retry, one payment, one charge.

### Tell the order before you charge, and after
The sequence is: row, report PENDING, charge, settle, report the outcome. PENDING goes BEFORE the charge on
purpose. If the process dies between the two, the order already names the payment that may hold its money,
so nobody starts a second one, and the next attempt resumes from the row. Every step is either a no-op the
second time (unique insert, by-state report, PSP key) or a compare-and-set (settle), so the sequence can be
re-entered from any point. A payment is a small state machine that drives itself to completion; the
client's retry is merely what turns the crank.

### Idempotent by state: the same report twice is one answer
`POST /internal/orders/:id/payment` reads the order and asks "has this report, for this payment, been
applied?" If yes it answers with the order and writes nothing; if the report contradicts the order (PAID but
"it failed", CANCELLED but "it succeeded") it is a 409; otherwise it transitions with the version
compare-and-set and re-reads on a lost race. No key table, no stored response: the order's own state is the
memory. This is the shape every event consumer will need in Phase 6, where delivery is at least once and
"twice" is Tuesday. The two reports of 5.4 are those events, delivered by HTTP for now.

### A POST may be retried only when the retry is provably safe
`InternalClient` retried GET and DELETE because they are idempotent by definition. A POST is not, so a
timeout on one gets a single attempt: the outcome is unknown and a second attempt could do the thing twice.
It is retried only when the caller supplies an idempotency key, which is the caller's statement that the
callee either stores the first outcome under it or converges on repeat. Any 4xx on a POST is an answer the
caller must interpret (`UpstreamRejectedError` carries the callee's envelope), not a contract bug as it is
for a GET: "that order cannot be paid" is a legitimate thing for a command to hear.

### A declined card is an answer; a silent PSP is not
Declined → 402 with the reason, the payment FAILED, the order PAYMENT_FAILED, the Idempotency-Key completed
so the retry replays the 402: the customer orders again. PSP silent → 503, the key released, the payment
left INITIATED, the order left PAYMENT_PENDING: the retry resumes and the PSP, seeing the same key, charges
at most once. Same rule as 5.2 ("which outcomes are answers"), now with money on the line, and the same
rule for a dead order-service: nobody said anything, so nothing is final.

### The pain we signed up for
The roadmap promised a synchronous saga "to feel the pain", and here it is. If the customer cancels while
the PSP is charging, the money is taken and the order is CANCELLED; nothing in 5.4 can undo that, only
log it loudly and leave the row un-acknowledged for a refund (5.6). If order-service is down when the
outcome is reported, the payment says SUCCEEDED and the order says PAYMENT_PENDING until the client happens
to retry; nothing reconciles on its own yet. Two services, one PSP, four network calls, and already two
places where the truth is split. Phase 6 exists because of this paragraph.

### A queue is read from the front (Milestone 5.5)
The customer's order list is newest first: it is a history. The restaurant's queue is oldest first: it is
work, and the order that has waited longest is the one to look at. Same table, same keyset technique on
the time-ordered uuid v7 id, opposite direction (`id > cursor`, ascending), one status at a time, served by
the (restaurant_id, status) index declared in 5.1 for exactly this moment.

### Ownership is another service's fact
"Is this your restaurant?" is restaurant-service's to answer, so order-service asks it on every owner
request, through the same internal lookup checkout uses. A restaurant the caller does not own does not
exist for them: 404, never 403, so the API leaks nothing about other people's restaurants. That one extra
call per request is the price of not caching a decision; if traces show it matters, Phase 7 caches it with
a TTL and an invalidation, which is a different thing from trusting a claim forever.

### A saga is a sequence of local transactions with compensations
There is no transaction across order_db, payment_db and the PSP. What FoodFlow has instead, since 5.4, is a
SAGA: a sequence of local transactions, each committed on its own, where every step that cannot be undone
by a rollback needs a COMPENSATING step that undoes its effect. Place (order_db), pay (payment_db + PSP),
mark paid (order_db), accept or reject (order_db). The compensations: cancel the order; refund the money;
and, for reject-after-pay, refund again. 5.4 and 5.5 built the forward steps; 5.6 builds the first
compensation (refund). The pattern has a name because the failure modes repeat in every system that
splits a business transaction across stores.

### The failures of this saga, enumerated
Where the chain can break, and what the system does today:
- Checkout dies after the order commits: the client's Idempotency-Key replays the order. Fine.
- PSP times out: payment INITIATED, order PAYMENT_PENDING; the retry resumes with the same PSP key. Fine.
- order-service down when the outcome is reported: payment SUCCEEDED, order PAYMENT_PENDING; heals only
  when the client retries. Nothing reconciles on its own.
- Customer cancels while the PSP is charging: money taken, order CANCELLED; logged, un-acknowledged row.
  Refund owed.
- Restaurant rejects a PAID order, or the acceptance window elapses: order REJECTED, money taken. Refund
  owed.
- Customer cancels an ACCEPTED order: money taken, kitchen may have started. Refund owed, policy needed.
- Restaurant never sees the order because its screen is closed: the acceptance timeout rejects for it.
Three of seven end with "refund owed". That is 5.6.

### Timeouts are how a saga stops waiting
A participant that may never answer (a restaurant that closed, a PSP that hangs) must not hold the saga
open forever, because the customer and the money are waiting too. The acceptance sweep is the saga's
timeout for the restaurant: after the window, SYSTEM decides "rejected", one compare-and-set per order,
so an owner clicking accept in the same instant wins or loses cleanly. The sweep's query needed its own
index, (status, updated_at): the existing (restaurant_id, status) one cannot serve a status-only predicate,
and a job that scans the table every 15 seconds is load the service inflicts on itself.

### Why the synchronous saga hurts
Four network calls sit inside one customer request: cart, address, restaurant, menu for checkout; order,
PSP, order again for payment; restaurant for every owner click. Availability multiplies: five services at
99.9 % give the request 99.5 %, and a slow one makes every caller slow (temporal coupling). Retries at one
layer amplify at the next. The orchestration is hidden inside request handlers, so the only record of
"where is this saga" is whatever each row happens to say. And when a step fails after money moved, the
caller gets a 503 or 409 and a log line, while the truth is split across two databases. Phase 6 replaces
the calls between services with events written in the same transaction as the state (the outbox), consumed
at least once by handlers that are already idempotent by state. The handlers do not change; what changes
is that no request waits for them.

## Phase 5.6: Compensation (the refund)

### A compensation is a forward action, not a rollback
A database transaction can be rolled back because nothing outside it has seen the writes. A charge at
a PSP has been seen by the bank. There is no undo; there is a second, opposite transaction, the refund,
with its own reference (`re_mock_...` next to `ch_mock_...`). So the order does not "go back" to anything:
it goes FORWARD through REFUND_PENDING to REFUNDED, and its history keeps the charge, the rejection and
the refund as three facts. That is what a saga's compensating action is: a new step that semantically
undoes an earlier one, recorded as a step.

### Intent before action: why REFUND_PENDING exists
Compensation has two writes with a network call between them: (1) "this order is owed a refund", (2) the
refund call, (3) "the refund happened". If only (3) were written, a crash between (2) and (3) would leave
an order that looks REJECTED and a payment that is REFUNDED, with nothing anywhere saying the two should
be reconciled. Writing the intent first (REJECTED → REFUND_PENDING) puts the debt on record BEFORE anyone
tries to pay it. Whatever fails afterwards, a query for REFUND_PENDING finds the work. This is the same idea
as 5.2's idempotency reservation and Phase 6's outbox: write down what you are about to do, locally, then
do it, then write down that you did.

### The retry loop is the saga's conscience
Reject, cancel and the acceptance sweep try the refund inline, so a customer whose order was rejected sees
REFUNDED in the same response when everything is up. The inline attempt already contains one layer of
retry: payment-service answers 503 when the PSP ignores a refund, and `InternalClient.post` retries under
the key within the same request, in milliseconds (`pm_card_ok_refund_flaky` shows it: attempt 1 silent,
attempt 2 refunded, one refund at the PSP). But the inline attempt is the fast path, not the guarantee. The guarantee is the refund sweep: every 15 seconds, every order still owed money is tried again,
until it is REFUNDED. The inline attempt is also not allowed to fail the owner's decision: the rejection
is committed before the refund is tried, and a failure is a log line plus "the sweep will do it". The owner
pressed reject; a PSP being slow is not their problem.

### The refund's idempotency key
The order asks `POST /internal/payments/:id/refund` with `Idempotency-Key: refund:<paymentId>`, so
`InternalClient.post` may retry a timeout; payment-service uses the same string as the PSP's key, so the PSP
refunds once however many times it is asked; and payment-service's own handler is idempotent BY STATE (a
REFUNDED payment answers REFUNDED without calling anyone). Three layers, one key, one refund. Note which
layer does what: the client's key makes a retry safe to SEND, the PSP's key makes it safe to EXECUTE, the
by-state rule makes it safe to ANSWER.

### What "nothing to refund" means
A customer can cancel while the PSP is still deciding (PAYMENT_PENDING, payment INITIATED). The order
cannot know whether money will move, so it records the intent and asks; payment-service answers 409
PAYMENT_UNSETTLED, "not yet", and the sweep asks again. If the PSP then declines, the answer is a FAILED
payment: nothing to refund, and the order closes as REFUNDED with that reason in its history. REFUNDED
therefore means "the money question is closed", not "money moved": the history row is the ledger line.
The alternative, a separate terminal state for "cancelled, nothing was taken", is a fair design; we chose
fewer states and a precise reason.

### The 5.4 orphan heals
5.4 left one case with only a log line: money arriving after the customer cancelled (payment-service's
SUCCEEDED report answered 409, "REFUND REQUIRED"). Now the cancel itself recorded the intent (the payment
id was attached by the PENDING report, so the cancel moved the order to REFUND_PENDING), and the sweep asks
until the payment is settled, then refunds it. The sweep's query also covers REJECTED and CANCELLED rows
with a payment attached and no intent row, so orders decided before 5.6 shipped, and a crash between the
two writes, are picked up as well. A compensation that can never succeed (payment-service says 404: our
data is wrong) stays REFUND_PENDING and warns on every sweep; that is the dead-letter problem, and it gets
a real answer with Kafka.

## Phase 6.1: Kafka concepts, hands-on

### A log, not a queue
A queue hands a message to one consumer and forgets it. A Kafka topic is an append-only LOG: a message is
written once at a position (its offset) and stays there until retention deletes it, whoever has read it.
Consumers do not take messages out; they move a bookmark along. That one difference is why three services
can read the same `payment.succeeded` (fan-out), why a crashed consumer resumes where it was, and why a
bug can be fixed and the last week REPLAYED. Everything else in Phase 6 is built on "it is still there".

### Partition: the unit of ordering and of parallelism
A topic is split into partitions. Within one partition, messages are strictly ordered and read by at most
one consumer of a group at a time. Across partitions there is no order at all. So partitions are both the
ordering guarantee and the parallelism limit: a topic with 3 partitions can be read by at most 3 consumers of
one group in parallel, and the fourth sits idle. Adding partitions later is allowed, but it re-maps keys, so
the number is chosen with the key in mind.

### The key decides the partition, so the key is a design decision
A message with a key always goes to the same partition (hash of the key modulo partitions). Key every
order event by `orderId` and all of one order's events line up on one partition, in the order they were
produced, and arrive at one consumer. That is the entire ordering story of this system; nothing else orders
anything. A message without a key is spread round-robin: fine for logs, wrong for an order's history. A
badly chosen key (all orders of one big restaurant on one partition) is a hot partition.

### Consumer group: one cursor per partition
A consumer group is a named set of readers that share a topic: Kafka assigns each partition to exactly one
member and keeps one committed offset per (group, partition). Two services that must each see every event
use two groups (`payment-service`, `notification-service`); two instances of one service that must share
the work join one group. Add a member and partitions move (a rebalance, during which nobody reads); remove
one and its partitions go to the others. The group's offsets live in Kafka itself (`__consumer_offsets`).

### Offsets are the bookmark, and committing is a choice
The consumer reads from its committed offset; after handling, it commits a new one. Commit AFTER handling
and a crash in between redelivers the message: at-least-once, and the handler must cope (idempotent by
state, which Phase 5 already built). Commit BEFORE handling and a crash loses the message: at-most-once,
never for money. Exactly-once between Kafka and a database does not exist as a setting; it is at-least-once
plus idempotent handlers, which is ADR-011.

### Lag is the health metric
Lag = end offset of the partition minus the group's committed offset: how far behind a consumer is, in
messages. A dead consumer shows as lag growing while nothing errors; a slow one as lag that never reaches
zero. It is the first number to graph in Phase 10, because every "the restaurant never saw the order" is lag
somewhere.

### Retention and compaction are two different promises
`cleanup.policy=delete` keeps every message for a time or a size (7 days here): a history, replayable.
`cleanup.policy=compact` keeps the LATEST message per key forever and drops older ones: a table, not a
history, where a key's last value is its current state (a changelog of restaurants, for example). Compaction
is lazy, so right after writing you still see the old versions; it is a guarantee about what survives, not
about when.

### Replay is the superpower and the danger
Because the log is still there, a consumer group can be reset to an earlier offset and re-read a day. New
service that needs history: point its group at the beginning. Bug in a handler: fix, reset, replay. The
danger is the same fact: replay delivers every message again, so every handler must treat "seen before"
as normal, not as an error. Idempotency is not a nicety in an event system; it is what makes replay a tool.

### Topics are code
The broker has auto-create off, so a producer with a typo fails instead of inventing a topic. Topics are
created by a committed script through a tools service, like migrations: reviewable, idempotent, run before
a release. Partition count and retention are decisions, and decisions live in the repository.

## Phase 6.2: Event contracts, a producer and a consumer

### A contract is code both sides compile against
An HTTP API has a route, a validator and a client; the compiler and the tests tell you when they disagree.
An event has none of that by default: the producer writes JSON, the consumer hopes. `@foodflow/event-contracts`
is the shared place where each event is defined once (type, topic, schema, key rule) and both sides import
it. A producer that sends the wrong shape fails in `createEvent` before the bytes leave; a consumer that
receives a shape it does not know fails in `parseEvent` with a code that says which rule broke. The package
depends on zod only, so a tool or a test can use it without a broker.

### The envelope: what a consumer needs before it reads `data`
Routing and bookkeeping must not require understanding the payload. `type` says which handler; `id` says
"seen before?" (the dedup key for 6.6 and the reason a resend keeps the same id); `key` says which
aggregate and therefore which partition; `occurredAt` is the producer's clock; `version` says which shape
`data` follows; `source` and `correlationId` make a log line in a consumer traceable back to the request
that started the chain. The same fields are copied into Kafka headers so a tool can route or count without
parsing the body.

### Versioning: additive only, tolerant reader, breaking means a new type
Producers and consumers deploy on different days, in either order. The only change that survives both
orders is an additive one: a new optional field. The consumer parses with the schema it was built with and
strips what it does not know (zod's default), and accepts a higher `version` as long as its own fields are
there. A removed or renamed field would break a consumer that has not deployed yet, so that is a new event
type (`order.created_v2` or a better name) that the old one keeps flowing beside until no consumer reads it.
The test "is forward compatible" in the package is the rule, executable.

### The key is derived, not chosen
ADR-034's rule ("payments keyed by orderId") is only worth something if it cannot be broken. Each definition
carries `key: (data) => data.orderId`; `createEvent` applies it, `parseEvent` checks it and rejects a
mismatch. The producer has no parameter to get wrong. Many production incidents are "someone keyed by the
wrong id and ordering silently broke"; a type system that has no slot for the wrong id prevents the class.

### Same key, same partition, in any language
Kafka does not choose the partition; the PRODUCER does, by hashing the key bytes with murmur2 and taking the
remainder. Any client that uses the same hash places the same key on the same partition, which is why the
6.1 lab's console producer (Java) put `order-A` on partition 2 and the package's test proves kafkajs's
DefaultPartitioner does too. The partitioner is named explicitly in the producer: kafkajs changed its
default once (v2) and a silent change would re-map every key.

### What the producer promises
`acks=all`: publish resolves after every in-sync replica has the record (one replica in dev, three in
production). Idempotent producer: the broker assigns the producer a sequence per partition and drops a
record it already has, so a retry after a lost ack does not duplicate. One in-flight request: with
retries, two in flight could land out of order. Bounded retries: kafkajs warns that this "may invalidate
EoS guarantees" because its idempotent mode assumes unlimited retries; we take the warning, because an
unbounded publish to a dead broker never settles and the caller could not act. Dedup across a retry above
this layer comes from reusing the event id. No auto-create: a typo'd topic is a failed publish, not a new
topic. What it does not promise: that an event is published at all if the process dies between the
database commit and the publish. That is the outbox's job (6.5).

### What the consumer promises: at least once
The offset is committed after the handler returns (kafkajs commits at the end of each fetched batch and on
a clean stop). A crash in between means the same event is delivered again after restart: nothing is lost,
some things are seen twice. The test "a restarted group resumes after the last committed offset" shows the
clean case; the comment in it names the dirty one. The alternative, commit before handling, is at most once:
a crash loses the event. Nobody who handles money picks that. "Exactly once" is a property of the whole
system (Kafka transactions cover Kafka-to-Kafka only), and it is achieved by idempotent handlers, not by the
transport.

### A handler that throws blocks its partition
When the handler throws, the offset is not advanced: kafkajs retries with backoff, then crashes and restarts
the consumer at the same offset. Correct (nothing skipped) and dangerous (every order that hashed to that
partition waits behind the poison message). The test "a handler that throws gets the same event again" shows
both halves: the failing event comes back, and the next event waits. 6.7's retry topic and DLQ turn "halt"
into "park and continue". A message that is not even an event (bad JSON, unknown type, bad data) is
different: retrying it can never succeed, so the consumer reports it through a hook and skips it. The default
hook logs at error; 6.7's replaces it with "write to the dead-letter topic".

### Why the client is wrapped
Nothing outside `@foodflow/kafka` imports kafkajs. Services see `EventProducer.publish(event)` and
`EventConsumer.start(handler)` with FoodFlow's types. If kafkajs (no release since 2023) has to be replaced
by the Confluent client, one package changes and its tests say whether the behaviour held. The same reason
the PSP sits behind an interface (5.4).

### Testing against the real broker
The package's tests create a throwaway topic per block, publish into it through a `topicFor` override, and
delete it after. The real `foodflow.*` topics are never written by tests. Two things cost seconds and are
worth knowing: a brand-new consumer group waits for the broker's initial rebalance delay (3 s by default)
before it is assigned partitions, and a group that is told `fromBeginning: false` sees only what is
published after that assignment, so the test sleeps past the delay before publishing.

## Phase 6.3: The saga over events

### Choreography: nobody is in charge, everybody is responsible
The synchronous saga had order-service calling payment-service and payment-service calling order-service.
Now each service publishes facts about its own rows and reacts to facts about the other's. There is no
coordinator; the sequence emerges: order.created makes payment possible, payment.succeeded makes PAID,
order.rejected makes a refund, payment.refunded makes REFUNDED. The trade: no single place shows "where the
saga is" (the order's history comes close), in exchange for no single place that can be down.

### A projection replaces a question
payment-service used to ask order-service "how much, for whom, in what state?" on every payment. Now it
keeps its own copy, `order_charges`, built from order events, and asks nobody. This is the CQRS idea in its
smallest form: a read model fed by events, owned by the reader. The copy is eventually consistent, and the
code says so out loud: an order placed a moment ago can answer 409 ORDER_NOT_READY, and the payment row is
consulted before the projection's status because the row is the truth about money.

### Publish after commit, and the gap that leaves
A fact about a row must leave after the row is committed: an event about something that then rolled back
cannot be taken back. But "after commit" means a crash or a dead broker between the two leaves a committed
row the world never hears of. order-service logs that at error and the request still succeeds, because the
order IS placed. The 6.3 drill shows the consequence: stop the broker, place an order, restart order-service while the broker
is still down, and payments will never know the order. (Without the restart, kafkajs's still-pending send
lands once the broker returns: a short outage delays the fact, only a crash loses it. Both are the same
problem; the crash just makes it visible.) Money-carrying facts are covered by sweeps (refund requests and payment outcomes are
republished); order.created is not, on purpose, so the outbox in 6.5 has a problem to solve that you have seen.

### Intent, fact, outcome
The refund is three writes in two services: order-service writes REFUND_PENDING (intent) and publishes
order.rejected with the payment id (fact); payment-service refunds and publishes payment.refunded; order-
service writes REFUNDED (outcome). Each step is safe to repeat: the fact is republished by the sweep until
the outcome arrives, payment-service refunds by state (twice is once), and the outcome handler finds
REFUNDED and does nothing. Compare 5.6, where the same three steps were one HTTP call inside the reject
request: the owner's response now says REFUND_PENDING and the customer sees REFUNDED a moment later.

### "No" versus "not yet" in a handler
A handler that throws gets the event again. That is right for "not yet" (database down, PSP silent, broker
unreachable) and wrong for "no" (a second payment id for an order, an outcome for an order that has moved
on, a refund for a payment that does not exist): redelivering a "no" produces the same "no" forever and
blocks the partition. So the services' handlers absorb contract-level conflicts with an error log and
return, and throw only for infrastructure. Two conflicts are neither: money that succeeded for a cancelled
order is late, not wrong, and opens a refund; a charge that failed for an order waiting on a refund closes
it with "nothing to refund".

### The event waits in the log
In 5.6, with payment-service down, the refund request lived in order-service's sweep and was retried every
15 s. In 6.3 the request is a record on foodflow.orders: payment-service's group shows lag with no members,
and when the container comes back it reads the record and refunds. Nothing had to retry; the log held it.
That is the practical difference between a queue of calls and a log of facts.

### What got slower, what got faster
Faster: reject answers without touching a PSP; checkout no longer depends on payment-service being up;
pay no longer depends on order-service being up. Slower: the order learns PAID a few milliseconds after
the customer does, and a request that publishes while the broker is down waits for the producer's
deadline (10 s) before giving up; without that deadline kafkajs would keep reconnecting for about a minute,
the gateway would answer 504 at 30 s, and the customer would see a failure for an order that exists. The second one is the cost of publishing on the request
path, and the outbox moves it off.

### Testing without a broker
Both services' tests feed events straight to the consumer's handler (`applyOrderEvent`,
`applyPaymentEvent`) and record what the service publishes in an in-memory bus. The real broker is tested
once, in @foodflow/kafka. The services' tests assert the facts, not the transport: "reject publishes
order.rejected with the payment id", "a redelivered outcome publishes nothing more".

## Phase 6.4: Partitioning by orderId

### The partition is the unit of ordering and the unit of parallelism
Kafka promises order inside one partition and nothing across partitions. Everything else in this milestone
follows from that one sentence. A consumer group hands each partition to exactly one member, so the most
members that can do work is the number of partitions; the fourth instance of a 3-partition topic sits idle.
"How many partitions" is therefore both "how many orders can be processed side by side" and "how finely do
I promise order"; the two cannot be tuned separately.

### Why orderId, and why the same key on both topics
The saga reasons per order: "paid, then refunded", "created, then cancelled". So the key is the orderId on
every event about an order, including payment events (a paymentId key would put a refund of order X in a
different lane from its charge). Because every FoodFlow topic has the same partition count and both services
use the same Java-compatible murmur2 partitioner, order X lands on the same partition index on
`foodflow.orders` and `foodflow.payments`. That is co-partitioning, and the drill proves it for every order:
one index on both topics, predicted offline by `partitionFor(orderId)`. It matters the moment one consumer
reads two topics by the same key (a delivery-service listening to orders and payments, a stream join later).

### The partition count is a contract, not a knob
`murmur2(key) mod N`: change N and most keys move. During the change, order X's old records sit in lane 2
and its new ones in lane 0, two members read them, and "paid before refunded" is no longer guaranteed. So
`TOPIC_PARTITIONS` lives in event-contracts next to the topic names, `topics.sh` must match it, and growing
it is a migration (drain the groups, re-create, replay), never a quick env edit. Pick the count for the
load you can foresee; 3 is already more than this project's throughput needs.

### Consumer groups: who owns what, and the rebalance
Start a second payment-service and the broker's group coordinator notices a new member, pauses the group,
and hands out partitions again (one member gets 2, the other 1). Kill one and the coordinator waits up to
the session timeout (15 s) for a heartbeat that never comes, then gives its partitions to the survivor,
which resumes from the last committed offset. Nothing is lost, some things are late: an order placed during
the pause whose `order.created` hashed to the dead member's partition answers `409 ORDER_NOT_READY` to a
payment attempt until the survivor owns that partition (the drill measures the wait), then it is paid. Every rebalance pauses every member briefly (kafkajs's eager
protocol); the Java client's cooperative protocol only pauses the partitions that move. The consumer now
logs "joined consumer group" with its assignment and exposes it, because "the consumer is up but nothing
happens" is almost always "it owns no partition" or "it is stuck in a rebalance".

### Idle instances and hot keys
Partitions are assigned, not load-balanced. A uuid key spreads evenly over time (the drill prints the end
offsets per partition), but a key like restaurantId would make one busy restaurant one hot partition that
no number of instances can split. That is the trade-off of keys: you get order on exactly the thing you key
by, and you pay with skew on exactly that thing.

### Parallelism inside one instance
A single consumer can also run its partitions side by side: `concurrency: TOPIC_PARTITIONS` lets payment-
service refund order X while it is still charging order Y, because they are in different lanes. Inside one
lane events still run one at a time. The kafka test times it: three 500 ms handlers on three partitions
finish in under 1.2 s with concurrency 3 and take 1.5 s with concurrency 1.

### A wrong key is a silent bug, so the consumer says so
The contract derives the key, so our producer cannot get it wrong. A foreign or buggy producer can, and the
record then sits on the wrong partition, out of order with the rest of its order, without any error. The
consumer compares the Kafka record key with the event's key and warns with the partition the event should
have been on; the handler still gets the event (dropping a true fact is worse than reading it late) and can
see `ctx.recordKey`. The drill sends one such record with the console producer and reads the warning.

### What we changed, and the drill
`TOPIC_PARTITIONS` and `partitionFor` (predict a partition without a broker), `partitionCounts` (assert
co-partitioning), consumer `concurrency` + assignment logging + record-key check, no `container_name` on
the two consumers so `docker compose up -d --scale payment-service=2 --no-recreate payment-service`
works. The drill: 6 orders on both topics (same index, predicted), 2 instances splitting 2+1, 15 orders
through both, `docker kill` one instance with 3 orders in flight (all PAID after the rebalance), a wrong-key
record (warned, no stall), scale back to 1.

## Phase 6.5: The transactional outbox

### The dual write, named
A request that changes the database and then publishes to Kafka does two writes that cannot be one. Whatever
order you pick, there is a moment where one has happened and the other has not, and a crash in that moment
leaves a lie: an order that exists and that nobody will ever charge (6.3's drill), or an event about an order
that rolled back. Retries, sweeps and deadlines only move the moment; they do not remove it.

### Make the second write a database write
The outbox pattern turns the publish into an INSERT: the event goes into an `outbox` table in the same
transaction as the order. Now there is one write, and it is atomic. Something else, the relay, reads that
table later and does the Kafka write, and if it crashes it simply reads the table again. "Committed" and
"will be heard" have become the same fact. In code this is a `facts` callback on the repository's
transactions: build the events from the row as committed, insert them, commit everything.

### Why the facts come from the committed row
The event is built from what the transaction wrote (the created order, the transitioned status), not from
what the caller thought it was writing. A reject that lost its compare-and-set throws before any fact is
built; a checkout whose idempotency lease was taken over rolls back its fact with its order (there is a
test for exactly that). The history row, the status and the event cannot disagree.

### One tick at a time per database, and why
Two instances polling the same table would both publish the same rows (harmless, at-least-once) but could
also publish them in a different order (one order's "paid" after its "refunded"). The relay therefore runs
its tick inside a transaction that first takes a Postgres advisory lock. Whichever instance's tick gets it
does that batch; a tick that collides gets `false` at once and skips. The lock lasts one tick, so with two
instances they simply take turns, and when one dies its lock dies with its connection: no leader, no
heartbeat, nothing to take over. (A long-lived leader lease would need all three.) ADR-011 sketched
`FOR UPDATE SKIP LOCKED` instead; that allows N relays in parallel but lets a skipped row be overtaken, so
ordering loses.

### Order, failure and poison
The relay reads the oldest unpublished rows, publishes one by one, and STOPS at the first failure: the row
behind the failed one may be about the same order, and publishing it first would reorder that order's
story. The rest waits for the next tick. A row that does not even parse as an event (which would mean a bug
in our own write) is logged at error and skipped, because an outbox that halts forever on one row halts
every fact behind it. Marks are written after the publish, so a crash in between republishes with the same
event ids: at-least-once, which 6.6's inbox turns into effectively-once.

### What the request path lost and gained
Requests no longer talk to the broker. Checkout with Kafka down answers in milliseconds, not after a 10 s
deadline; payment-service never answers 503 for the broker; both services' constructors lost their
`EventPublisher`. A fact gains up to one poll interval (500 ms) on its way out. Both sweeps are gone,
together with the columns and queries that fed them, because the thing they approximated is now exact.
The reject/cancel compensation became one transaction with two history rows, so the "crash between the
two writes" case the sweep used to heal cannot happen.

### Seeing it
`select type, key, published_at from outbox order by id desc limit 5` in `order_db` or `payment_db` shows the
facts with their publish time. Stop Kafka and place an order: the row has `published_at` NULL and the
relay logs "outbox publish failed; the rest of the batch waits in order". Start Kafka: the row is marked
within a tick and payments hears the order. Restart order-service while Kafka is down (the 6.3 loss
scenario): the row is still there when it comes back, and the order is payable. Scale order-service to 2:
both log "outbox relay active" and share the work in turns; kill one and nothing changes for the other.

### What the drill found on the consuming side
One run of the drill left an order CREATED for two minutes after Kafka came back, although payment-service's
outbox had drained in 13 s. The facts were on the topic; order-service was not reading. Its log had
"consumer crashed" with `restart: false`: kafkajs restarts a crashed consumer only for errors it calls
retriable, and a broker restart can surface a non-retriable one ("Failed to find group coordinator", because
the group's coordinator moved while the broker was down). Then the consumer stays stopped for the life of the
process while HTTP keeps answering and `/health/live` keeps passing. The outbox cannot help with that: it
guarantees the fact leaves, not that the other side listens. So `EventConsumer` now treats that CRASH as its
own job: reconnect, resubscribe, rerun, with backoff 1 s, 2 s, 4 s up to 30 s, until `stop()`. Offsets live in
the broker, so the revived consumer continues where the dead one stopped. The lesson generalises: a library's
"I give up" is a signal to you, not the end of the story, and a process whose consumer is dead is not healthy
(a readiness check that includes the consumer is an exercise below).

### Testing the outbox without a broker
The services' tests tick the real `OutboxRelay` against the real test-database table into an in-memory
recorder (`drained()`). A test asserts what the table holds and what left it, in order, including "broker
down: rows stay, relay fails, broker back: rows leave once". The relay's own rules (order, stop at
failure, lease, poison, prune, start/stop) are tested in @foodflow/kafka against an in-memory store.

## Phase 6.6: Idempotent consumers (the inbox)

### Why "idempotent by state" was not the whole answer
Since 6.3 every handler was safe to run twice because the order state machine says "already PAID -> do
nothing". That is real idempotency, but it is idempotency the handler had to EARN, branch by branch, and only
for state changes. Look at what else a handler does: payment-service answering order.rejected again
re-announced payment.refunded (a second fact for one refund); a future handler that counts, emails or charges
has no "already there" to check. And 6.5 made duplicates a certainty rather than an accident: the relay marks
after publishing, the consumer commits after handling, and an operator can rewind a group. The same event id
WILL arrive twice. The inbox makes that a non-event without asking every handler to be clever.

### The inbox row, in the handler's transaction
`processed_events(event_id primary key, type, key, handled_at)` in each consuming service's database.
`PrismaInbox.once(event, effect)` is one transaction: `INSERT ... ON CONFLICT (event_id) DO NOTHING`; zero rows
means "seen before", return without touching anything; one row means run the effect WITH THIS TRANSACTION'S
CLIENT, then commit. The row and the effect are atomic. Compare the two ways that look simpler and are
wrong: check-then-act (read the table, skip if present, do the work, insert) lets two concurrent deliveries
both read "absent", and a crash after the work but before the insert redoes the work on redelivery; insert
in its own transaction after the work has the same crash window. Only "same transaction" closes both.

### Two deliveries at the same instant
Two instances can receive the same event (after a rebalance the old owner may still be mid-handler while the
new owner starts). Both INSERT the same primary key. Postgres makes the second wait on the unique index until
the first commits, then reports a conflict: zero rows, skip. No lock you have to take, no race you have to
think about; it is the unique constraint doing what unique constraints do. The test
"two deliveries of one event at the same instant" runs exactly that with Promise.all.

### Putting the whole reaction inside the transaction
The hard part was not the table; it was getting a handler's every write onto the inbox's transaction. The
repositories used to open their own `$transaction` (transitionAll, compareAndSet). Now each repository accepts
either the pool or a transaction client (the `Writer` type from 6.5), and a private `tx()` opens a transaction
only when it holds the pool; `bind(tx)` returns the same repository over a transaction, and
`service.within(tx)` returns the same service over bound repositories. A consumer does
`inbox.once(event, tx => service.within(tx).recordPayment(...))`. Prisma has no nested transactions, so a
bound repository must never open one: that is what the `"$transaction" in this.db` check decides.

### What the inbox cannot do: effects outside the database
payment-service's order.rejected handler calls the PSP. Postgres cannot roll back a refund. It is still safe,
because the PSP call carries its own idempotency key (refund:<paymentId>, from 5.6): a redo after a crash gets
the SAME answer, not a second refund. The general rule: the inbox makes database effects effectively-once;
every external effect needs its own idempotency key; the two compose when the key is derived from state that
is inside the transaction (the payment id is). The test "the PSP not answering the refund" shows the
composition: the handler throws, the inbox row AND the projection write roll back, the redelivery (same id)
runs the whole thing again and the PSP replays its answer.

### Retention, and why 7 days is not arbitrary
The inbox must remember an id for as long as something can redeliver it. The furthest-back redelivery is a
consumer-group rewind to the earliest offset, and that can only reach what the topic still holds: Kafka's
default log retention is 7 days. So processed_events keeps 7 days and an hourly prune deletes older rows. If
topic retention is ever raised, the inbox retention must follow, or an old replay would be "new" again.

### Logical repeats are not duplicates
A redelivery carries the SAME event id and is skipped. order-service asking for a refund again (because it
never heard the outcome) is a NEW event with a new id, and payment-service must answer it again. The by-state
idempotency from 6.3 handles those, unchanged: the inbox dedupes deliveries, the state machine dedupes
intentions. Both are needed; the tests check both ("a NEW id for the same request still re-announces").

### Seeing it
`select type, key, handled_at from processed_events order by handled_at desc limit 5` in either database. Force
a republish: `update outbox set published_at = null where event_id = '<id>'` in payment_db; within a tick the
relay sends the same id again and order-service logs "duplicate delivery skipped by the inbox" with that id;
the order's version does not move. Rewind a group:
`kafka-consumer-groups.sh --group order-service.payments --topic foodflow.payments --reset-offsets
--to-datetime <when> --execute` with the service stopped, start it, and watch one skip line per record while
nothing in the database changes. The drill does both and compares a snapshot of every table before and after.

### Testing it
The app tests deliver the SAME event object twice (`deliver(ev)`) next to the existing "fresh id each time"
helper (`heard`), so a redelivery and a logical repeat are different tests. The inbox is the real class over
the real test database; a failing effect is simulated by handing `once` an effect that throws, then checking
that no row exists and that the real delivery still works.

*(entries continue as we build)*
