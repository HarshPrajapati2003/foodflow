# 01 – High-Level Architecture

```mermaid
flowchart TB
  subgraph Clients
    WEB[React Web App]
    RAPP[Restaurant Dashboard]
    DAPP[Delivery Partner App]
    ADM[Admin Dashboard]
  end

  NGX[Nginx<br/>TLS · reverse proxy · load balancer · WebSocket]

  subgraph Gateway["API Gateway (N instances)"]
    GW1[Gateway 1]
    GW2[Gateway 2]
  end

  subgraph Services
    AUTH[Auth]
    USER[User]
    REST[Restaurant]
    MENU[Menu]
    CART[Cart]
    ORDER[Order]
    PAY[Payment]
    DELV[Delivery]
    NOTIF[Notification]
    SRCH[Search]
  end

  subgraph Data
    PG[(PostgreSQL<br/>one DB per service)]
    MONGO[(MongoDB<br/>notification log)]
    REDIS[(Redis)]
  end

  KAFKA{{Kafka}}

  WEB & RAPP & DAPP & ADM --> NGX --> GW1 & GW2
  GW1 & GW2 --> AUTH & USER & REST & MENU & CART & ORDER & DELV & SRCH
  AUTH & USER & REST & MENU & ORDER & PAY & DELV & SRCH --> PG
  NOTIF --> MONGO
  CART & GW1 & GW2 & MENU & DELV & ORDER -.-> REDIS
  ORDER & PAY & REST & DELV & NOTIF & SRCH & MENU & USER <--> KAFKA
```
