# syntax=docker/dockerfile:1.7
# Build from the REPO ROOT:
#   docker build -f services/payment-service/Dockerfile -t foodflow/payment-service .
# Same stages as order-service (see auth-service for the why):
#   - "pnpm run build" runs "prisma generate" first, so the schema must be in the build stage
#   - the generated client is compiled into dist/generated and shipped; the prisma CLI is NOT
#   - migrations are applied by a separate step (`pnpm db:migrate:deploy`), never by the
#     running service: N replicas starting at once must not all try to migrate.

# ---------- base ----------
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@11.10.0 --activate
WORKDIR /repo

# ---------- deps ----------
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/config/package.json   packages/config/
COPY packages/logger/package.json   packages/logger/
COPY packages/common/package.json   packages/common/
COPY packages/event-contracts/package.json packages/event-contracts/
COPY packages/kafka/package.json    packages/kafka/
COPY services/payment-service/package.json services/payment-service/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@foodflow/payment-service..."

# ---------- build ----------
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/config   packages/config
COPY packages/logger   packages/logger
COPY packages/common   packages/common
COPY packages/event-contracts packages/event-contracts
COPY packages/kafka    packages/kafka
COPY services/payment-service services/payment-service
# prisma.config.ts resolves DATABASE_URL eagerly, even for "prisma generate", which
# never connects. Build-stage only: the runtime stage gets the real URL from compose.
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
RUN pnpm --filter "@foodflow/payment-service..." run build
RUN pnpm --filter @foodflow/payment-service --prod deploy /prod/app
# @prisma/client lists "prisma" and "typescript" as OPTIONAL peer dependencies.
# pnpm resolves them to our devDependencies and "deploy --prod" ships the whole
# CLI (React, Prisma Studio, mysql2, pglite...): ~500 MB instead of ~190 MB.
# The compiled client never imports them. Keep only what is reachable through
# runtime dependencies (see the script for how pnpm's layout makes this safe).
COPY scripts/docker/prune-deploy.mjs scripts/docker/
RUN node scripts/docker/prune-deploy.mjs /prod/app

# ---------- runtime ----------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
ENV PORT=4007
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /prod/app ./
USER app
EXPOSE 4007
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health/live" || exit 1
CMD ["node", "dist/server.js"]
