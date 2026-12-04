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
