# syntax=docker/dockerfile:1.7
# The migration JOB. Build from the repo root:
#   docker compose run --rm migrate            # prisma migrate deploy, every service DB in turn
#   docker compose run --rm migrate status     # report only
#
# Why a separate image and not the service images:
#   - the service images ship the generated client only, never the prisma CLI (190 MB vs 500 MB)
#   - migrations run ONCE per release, by one process, before the new version starts;
#     N replicas booting at the same time must never race each other on DDL
#   - the job can run with a role that owns the schema, while the service role will
#     later be reduced to DML only (Phase 11 secrets/roles)
FROM node:22-alpine
RUN apk add --no-cache openssl
WORKDIR /migrate
# Exact versions, same as the services, so the CLI that writes the _prisma_migrations
# rows is the one that validated the migration files in development.
RUN npm init -y >/dev/null \
 && npm install --no-audit --no-fund --save-exact prisma@7.10.1 dotenv@18.0.10
# Only the schema, the migrations and the config: no application code in this image.
COPY services/auth-service/prisma.config.ts       services/auth-service/
COPY services/auth-service/prisma                 services/auth-service/prisma
COPY services/user-service/prisma.config.ts       services/user-service/
COPY services/user-service/prisma                 services/user-service/prisma
COPY services/restaurant-service/prisma.config.ts services/restaurant-service/
COPY services/restaurant-service/prisma           services/restaurant-service/prisma
COPY services/menu-service/prisma.config.ts       services/menu-service/
COPY services/menu-service/prisma                 services/menu-service/prisma
COPY services/order-service/prisma.config.ts      services/order-service/
COPY services/order-service/prisma                services/order-service/prisma
COPY services/payment-service/prisma.config.ts    services/payment-service/
COPY services/payment-service/prisma              services/payment-service/prisma
COPY infrastructure/migrate/run.sh ./run.sh
RUN addgroup -S app && adduser -S app -G app && chown -R app:app /migrate
USER app
ENTRYPOINT ["sh", "/migrate/run.sh"]
CMD ["deploy"]
