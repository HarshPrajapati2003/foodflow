# syntax=docker/dockerfile:1.7
#
# Build from the REPO ROOT so the image can see packages/*:
#   docker build -f services/restaurant-service/Dockerfile -t foodflow/restaurant-service .
#
# Multi-stage build. Only the last stage ends up in the image you ship.
#
#   base    → node + pnpm (shared by the next two stages, cached)
#   deps    → install dependencies from the lockfile only (cached until a package.json changes)
#   build   → copy source, compile TypeScript, pnpm deploy → /prod/app (self-contained, prod deps only)
#   runtime → tiny image: node + /prod/app, non-root user, healthcheck

# ---------- base ----------
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# corepack reads "packageManager" from package.json and installs that exact pnpm.
RUN corepack enable && corepack prepare pnpm@11.10.0 --activate
WORKDIR /repo

# ---------- deps ----------
FROM base AS deps
# Copy ONLY the manifests first. Docker caches each layer by its inputs; as long
# as these files do not change, `pnpm install` below is skipped on rebuilds.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/config/package.json   packages/config/
COPY packages/logger/package.json   packages/logger/
COPY packages/common/package.json   packages/common/
COPY services/restaurant-service/package.json services/restaurant-service/
# --filter "<pkg>..." = this package AND everything it depends on in the workspace.
# The cache mount keeps pnpm's content-addressable store between builds.
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@foodflow/restaurant-service..."

# ---------- build ----------
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/config   packages/config
COPY packages/logger   packages/logger
COPY packages/common   packages/common
COPY services/restaurant-service services/restaurant-service
# Build in topological order (deps first) using each package's own tsc.
RUN pnpm --filter "@foodflow/restaurant-service..." run build
# Produce a self-contained folder: dist + package.json + PRODUCTION node_modules
# (including @foodflow/* workspace packages, dist only). No devDependencies, no src.
RUN pnpm --filter @foodflow/restaurant-service --prod deploy /prod/app

# ---------- runtime ----------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
ENV PORT=4003
WORKDIR /app

# Never run as root inside a container. If the process is compromised, the
# attacker gets an unprivileged user, not root on the container (and possibly host).
RUN addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /prod/app ./
USER app

EXPOSE 4003

# Docker/Compose mark the container "unhealthy" after 3 failed probes.
# Liveness only: a dependency outage must not make Docker restart us.
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health/live" || exit 1

# Exec form (JSON array): node becomes PID 1 and receives SIGTERM directly.
# Shell form ("node dist/server.js") would make /bin/sh PID 1, and sh does NOT
# forward signals, so graceful shutdown would never run.
CMD ["node", "dist/server.js"]
