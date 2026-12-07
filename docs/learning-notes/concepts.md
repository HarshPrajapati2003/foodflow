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

*(entries continue as we build)*
