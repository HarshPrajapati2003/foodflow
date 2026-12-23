# 05 – Docker Compose Infrastructure (target state)

```mermaid
flowchart TB
  subgraph host["Windows host (Docker Desktop)"]
    subgraph net["docker network: foodflow"]
      NGX[nginx :80/:443]
      GW1[api-gateway-1]
      GW2[api-gateway-2]
      SVC[11 service containers<br/>each with HEALTHCHECK]
      PSP[mock-psp<br/>configurable latency/failure]
      PG[(postgres)]
      MONGO[(mongodb)]
      REDIS[(redis, AOF)]
      KAFKA[(kafka, KRaft)]
      KUI[kafka-ui]
      DBZ[debezium connect]
      OTEL[otel-collector]
      PROM[prometheus]
      GRAF[grafana]
      JAEG[jaeger]
    end
    VOL[(named volumes:<br/>pg_data, mongo_data, redis_data, kafka_data, grafana_data)]
  end

  Browser --> NGX --> GW1 & GW2 --> SVC
  SVC --> PG & MONGO & REDIS & KAFKA
  SVC --> PSP
  PG --> DBZ --> KAFKA
  SVC -.-> OTEL --> PROM & JAEG
  PROM --> GRAF
  PG & MONGO & REDIS & KAFKA & GRAF --- VOL
```

Only Nginx (and dev tools like Kafka UI / Grafana) publish ports to the host. Services are reachable only inside the
network. That is our first security boundary.

## Current state (Milestone 3.4)

```mermaid
flowchart LR
  Client["curl / browser<br/>localhost:8000"] --> NGX["nginx :80<br/>request-id, keep-alive, JSON errors"]
  subgraph net["docker network: foodflow (no host ports for services)"]
    NGX --> GW["api-gateway :4000<br/>JWT verify (JWKS cache), route table,<br/>x-user-id / x-user-role"]
    GW -->|/auth/*  /.well-known/jwks.json| AUTH["auth-service :4001<br/>argon2id, RS256 sign, refresh rotation"]
    GW -->|/users/*| US["user-service :4002<br/>profiles, addresses"]
    GW -->|/restaurants/*| RS["restaurant-service :4003<br/>lifecycle, ownership, catalogue"]
    GW -->|/menus/*| MS["menu-service :4004<br/>categories, items, cache-aside"]
    US --> PG
    RS --> PG
    MS --> PG
    MS -->|menu:&lt;id&gt; 60s| REDIS
    MS -->|GET /internal/restaurants/:id<br/>2s timeout ×3, budget, breaker| RS
    GW -->|/cart/*| CS["cart-service :4005<br/>no SQL; hash per user, Lua, TTL"]
    CS -->|cart:&lt;userId&gt; 7d sliding| REDIS
    CS -->|GET /internal/items/:id<br/>2s timeout ×3, budget, breaker| MS
    GW -->|/orders/*| OS["order-service :4006<br/>checkout, state machine, history,<br/>owner queue, acceptance timeout,<br/>compensation intent + refund sweep,<br/>consumer group order-service.payments"]
    OS --> PG
    OS -->|GET+DELETE /internal/carts/:userId| CS
    OS -->|GET /internal/users/:id/addresses/:id| US
    OS -->|GET /internal/restaurants/:id| RS
    OS -->|GET /internal/items/:id| MS
    OS -.->|foodflow.orders via the outbox relay (6.5)<br/>order.created / paid / accepted /<br/>rejected / cancelled / refunded| KAFKA
    KAFKA -.->|foodflow.payments<br/>payment.initiated / succeeded /<br/>failed / refunded| OS
    GW -->|/payments/*| PS["payment-service :4007<br/>one payment per order, refunds,<br/>mock PSP in-process, order_charges projection,<br/>consumer group payment-service.orders"]
    PS --> PG
    PS -.->|foodflow.payments via the outbox relay (6.5)| KAFKA
    KAFKA -.->|foodflow.orders| PS
    TOPICS["kafka-topics job<br/>topics.sh, --if-not-exists<br/>3 partitions per topic = TOPIC_PARTITIONS (6.4)"] -.->|runs once before OS and PS start| KAFKA
    PS2["payment-service (replica)<br/>docker compose up -d --scale payment-service=2"] -.->|same group: partitions split 2+1| KAFKA
    MIG["migrate job (profile tools)<br/>prisma migrate deploy ×6"] -.->|on demand, before a release| PG
    GW -.->|GET jwks, cached| AUTH
    AUTH --> PG[(postgres:17<br/>auth_db · user_db · restaurant_db · menu_db · order_db · payment_db)]
    AUTH -.->|secret file| KEY[/"/run/secrets/jwt_private_key"/]
    RS -.->|Phase 7| REDIS[(redis:7 AOF everysec<br/>cache + cart store)]
    RS -.->|Phase 6.x| KAFKA[(kafka 3.9 KRaft<br/>auto-create off, 3 partitions, 7 days)]
    KAFKA --> KUI["kafka-ui :8080"]
  end
```

Dev-only host ports: nginx 8000, kafka-ui 8080, postgres 5433, redis 6379, kafka 29092.
Services and the gateway publish nothing; nginx has exactly one upstream (the gateway).
