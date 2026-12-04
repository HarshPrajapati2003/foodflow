# FoodFlow Development Roadmap

Each phase ends with a milestone review: 3 conceptual questions, 2 coding tasks, 1 debugging scenario, and you
explaining the architecture in your own words. We do not move on until the milestone is understood.

| Phase | Theme | Milestones | Key deliverable |
|---|---|---|---|
| **1** | Architecture & Planning | 1.1 Requirements & NFRs · 1.2 Capacity estimation · 1.3 HLD · 1.4 Service boundaries · 1.5 ADRs | This docs set (done) |
| **2** | Foundation & Infrastructure | 2.1 pnpm monorepo + TS config · 2.2 `packages/common`, `logger`, `config` · 2.3 First service skeleton with health checks · 2.4 Docker multi-stage build · 2.5 Compose: Postgres, Redis, Kafka (KRaft), Kafka UI · 2.6 Nginx reverse proxy in front of one service | `docker compose up` brings up infra + one healthy service behind Nginx |
| **3** | Auth & Security | 3.1 Auth Service: register/login, argon2 · 3.2 RS256 JWT + JWKS · 3.3 Refresh rotation, HTTP-only cookies · 3.4 API Gateway: JWT verify, header enrichment · 3.5 RBAC middleware · 3.6 Rate limiting: fixed → sliding → token bucket in Redis · 3.7 Helmet, CORS, CSRF, validation | Login flow through Nginx → Gateway → Auth; rate-limited |
| **4** | Core Services | 4.1 User Service · 4.2 Restaurant Service · 4.3 Menu Service + cache-aside · 4.4 Cart Service on Redis · 4.5 Internal HTTP client with timeouts · 4.6 Prisma migrations per service | Browse restaurant → view menu → build cart |
| **5** | Order Management | 5.1 Order Service + state machine · 5.2 Idempotency-Key · 5.3 Transactions & optimistic locking · 5.4 Payment Service + mock PSP · 5.5 Saga (sync version first, to feel the pain) · 5.6 Compensation (refund) | Place order → pay → accept, synchronously, with idempotency |
| **6** | Kafka & Event-Driven | 6.1 Kafka concepts hands-on (CLI) · 6.2 Producer/consumer in `event-contracts` · 6.3 Convert saga to events · 6.4 Partitioning by orderId · 6.5 Outbox (poll) · 6.6 Idempotent consumers · 6.7 Retry topic + DLQ · 6.8 Chaos: duplicate, crash, out-of-order · 6.9 Debezium CDC | Full async order flow; all 7 failure simulations pass |
| **7** | Redis & Performance | 7.1 Cache stampede, penetration, breakdown · 7.2 Distributed locks (Redlock discussion) · 7.3 Session store · 7.4 Pub/Sub for live order status · 7.5 GEO for delivery · 7.6 Indexing + EXPLAIN · 7.7 Connection pooling (PgBouncer) · 7.8 First k6 baseline | p95 targets met under k6 at 10× load |
| **8** | Load Balancing & Scaling | 8.1 N instances per service · 8.2 Nginx round-robin / least-conn / weighted · 8.3 Health checks & upstream removal · 8.4 Graceful shutdown (SIGTERM, drain) · 8.5 Stateless audit · 8.6 WebSocket proxying + sticky vs Pub/Sub | Kill an instance under load; zero failed requests |
| **9** | Advanced Reliability | 9.1 Circuit breaker (opossum) · 9.2 Retry + backoff + jitter · 9.3 Timeouts everywhere · 9.4 Bulkheads · 9.5 Graceful degradation · 9.6 All 14 real-world scenarios simulated and documented | Scenario playbook in docs |
| **10** | Observability & Testing | 10.1 Pino + trace-id · 10.2 OpenTelemetry + Jaeger · 10.3 Prometheus metrics · 10.4 Grafana dashboards + alerts · 10.5 Unit/integration/contract tests · 10.6 k6 scenarios in CI | One trace across 6 services in Jaeger |
| **11** | Deployment & DevOps | 11.1 Prod Dockerfiles · 11.2 GitHub Actions CI · 11.3 Image publishing · 11.4 TLS · 11.5 Secrets · 11.6 Blue/green & rolling · 11.7 (Optional) Kubernetes | Pipeline builds, tests, publishes |
| **12** | Final Review | 12.1 Bottleneck analysis · 12.2 SPOF audit · 12.3 Failure drills · 12.4 Architecture document · 12.5 Interview Q&A bank | Final architecture doc + interview prep |

## Guiding principles

- Build the **simplest** thing that teaches the correct production concept.
- Every concept lands in `docs/learning-notes/concepts.md` the day it is implemented.
- Every failure mode we talk about gets a reproducible script in `scripts/chaos/`.
- Windows + VS Code + PowerShell first; Linux commands explained when they appear.
